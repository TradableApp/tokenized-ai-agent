"use strict";

const { reconcileCursor } = require("./blockCursor");
const { settledHead } = require("./confirmationDepth");
const { describeError } = require("./errorDescription");
const { retryAfterMs } = require("./pollBackoff");

/**
 * One pass of the poll loop, as a function the caller runs and then sleeps after.
 *
 * A pass reads the chain head and, when the settled head (the head less `confirmationBlocks`,
 * see confirmationDepth.js) is ahead of the cursor, scans the next range of blocks up to it with
 * one log query, hands every event to its handler, waits for all of them, and only then moves
 * and saves the cursor. Nothing past the settled head is read or saved: the head and the logs
 * can come from different backends, and one that has not seen a block answers an empty list
 * for it. Anything that fails before that point leaves the cursor
 * where it was, so the same range is scanned again on the next pass: a refused request can
 * delay an event but cannot skip it. A repeat costs at most a read for the handlers that check
 * first: a prompt or regeneration whose answer is finalized on the agent (`isJobFinalized`), and
 * a metadata update or branch at or before the position recorded as applied for its
 * conversation, are skipped before anything is read from storage or uploaded. The record is what
 * makes a repeat a skip: a metadata update or branch with no record is handled as new.
 *
 * `tick()` resolves with the milliseconds to wait before the next pass and never rejects:
 *   - the base interval when the pass reached the head;
 *   - a short wait when more ranges are waiting, unless a failure is still being paid off;
 *   - a longer and longer wait while passes fail (see pollBackoff);
 *   - null once the process no longer holds its process lock (`holdsLock`, or a pass that failed
 *     with a ProcessLockLostError): no further pass may run. That is not a failed pass, so it
 *     raises no outage failure and logs no error.
 *
 * @param {{
 *   startBlock: number,
 *   batchSize: number,
 *   confirmationBlocks?: number,
 *   warnWhenHeld?: boolean,
 *   holdsLock?: () => boolean,
 *   getHead: () => Promise<number>,
 *   roleReady: () => Promise<void>,
 *   queryEvents: (fromBlock: number, toBlock: number) => Promise<any[]>,
 *   handleEvent: (event: any) => Promise<void>,
 *   persistCursor: (block: number) => Promise<void>,
 *   rewindCursor: (block: number) => Promise<void>,
 *   onReorg?: (info: { head: number, cursor: number, rewoundTo: number }) => any,
 *   outage: { success: () => void, failure: (error: Error) => void },
 *   backoff: { success: () => number, failure: (error: Error) => number, isRaised: () => boolean },
 *   settle?: (tasks: Promise<void>[]) => Promise<void>,
 *   catchUpDelayMs?: number,
 *   log?: { log: Function, warn: Function, error: Function },
 * }} options
 */
function createRangePoller({
  startBlock,
  batchSize,
  confirmationBlocks = 0,
  // For a network that makes a block only when a transaction arrives: say once when the depth is
  // all that holds a new block back, since there it waits for the next transaction.
  warnWhenHeld = false,
  // Whether this process still holds its process lock; without one, always true.
  holdsLock = () => true,
  getHead,
  roleReady,
  queryEvents,
  handleEvent,
  persistCursor,
  rewindCursor,
  onReorg = () => {},
  outage,
  backoff,
  settle,
  catchUpDelayMs = 500,
  log = console,
}) {
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`eventPoller: batchSize must be a positive whole number, got ${batchSize}`);
  }
  if (!Number.isInteger(confirmationBlocks) || confirmationBlocks < 0) {
    throw new Error(
      `eventPoller: confirmationBlocks must be a whole number of 0 or more, got ${confirmationBlocks}`,
    );
  }

  let cursor = startBlock;
  let saidHeld = false;
  let saidStopped = false;
  const settleTasks = settle ?? ((tasks) => settleAll(tasks, log));

  function sayHeldOnce(head) {
    if (!warnWhenHeld || saidHeld || head <= cursor) return;
    saidHeld = true;
    log.warn(
      `  ⏸ Head ${head} is past cursor ${cursor} but within the confirmation depth of ${confirmationBlocks}: waiting for those blocks to settle. This network makes a block only when a transaction arrives, so they are read after the next one; EVENT_CONFIRMATION_BLOCKS=0 reads them at once.`,
    );
  }

  function stopForLostLock() {
    if (!saidStopped) {
      saidStopped = true;
      log.warn("[ProcessLock] Poll loop stopped: this process no longer holds the lock.");
    }
    return null;
  }

  async function reconcileWithHead(head) {
    const rewoundTo = reconcileCursor(cursor, head, confirmationBlocks);
    if (rewoundTo === cursor) return;

    log.warn(
      `  ↩ Chain head ${head} dropped below cursor ${cursor} (reorg/revert) — rewinding cursor to ${rewoundTo}.`,
    );
    // Reporting must not stall or fail the rewind, whether it throws or rejects later.
    const reportFailed = (error) => log.error(`Reorg report failed: ${describeError(error)}`);
    try {
      Promise.resolve(onReorg({ head, cursor, rewoundTo })).catch(reportFailed);
    } catch (error) {
      reportFailed(error);
    }
    cursor = rewoundTo;
    await rewindCursor(cursor);
  }

  async function pass() {
    // Without the role nothing can be submitted: hold here, cursor where it is, until it is back.
    await roleReady();

    const head = await getHead();
    await reconcileWithHead(head);
    const settled = settledHead(head, confirmationBlocks);
    if (settled <= cursor) {
      sayHeldOnce(head);
      return { reachedHead: true };
    }

    const fromBlock = cursor + 1;
    const toBlock = Math.min(cursor + batchSize, settled);

    const events = await queryEvents(fromBlock, toBlock);
    await settleTasks(events.map((event) => handleEvent(event)));

    // Saved even when the range held no events, so an idle chain still moves the cursor (up to
    // the settled head, never past it).
    cursor = toBlock;
    await persistCursor(cursor);
    outage.success();

    log.log(
      events.length > 0
        ? `  ✓ Polled ${fromBlock} to ${toBlock} -> Processed ${events.length} events.`
        : `  ✓ Polled ${fromBlock} to ${toBlock}`,
    );

    return { reachedHead: toBlock >= settled };
  }

  return {
    async tick() {
      if (!holdsLock()) return stopForLostLock();
      try {
        const { reachedHead } = await pass();
        if (!holdsLock()) return stopForLostLock();
        const stillRaised = backoff.isRaised();
        const waitMs = backoff.success();

        if (reachedHead) return waitMs;

        // Behind the head: come straight back. After a failure, a little less eagerly until
        // the backoff has recovered, but never at the full backed-off wait: with a narrow log
        // range the chain would pull further ahead on every pass.
        return stillRaised
          ? Math.min(waitMs, catchUpDelayMs * RECOVERING_CATCH_UP_FACTOR)
          : catchUpDelayMs;
      } catch (error) {
        // The lock is gone and the process is stopping: not a failed pass.
        if (isLockLost(error) || !holdsLock()) return stopForLostLock();
        // Described, not passed on as it is: a provider error's own message carries the
        // request's address. The same text is what the outage alert quotes.
        const described = new Error(describeError(error));
        log.error(`Error in polling loop: ${described.message}`);
        // One failed pass is routine. A loop that keeps failing is stuck on the same range and
        // answering nothing; the outage tracker alerts on that once.
        outage.failure(described);

        const waitMs = backoff.failure(error);
        const askedMs = retryAfterMs(error);
        if (askedMs > waitMs) {
          log.warn(
            `  The provider asked for a ${askedMs / 1000} s wait; the longest wait is ${waitMs / 1000} s, so the next pass may be refused again.`,
          );
        }

        return waitMs;
      }
    },

    /** The last block fully handled. */
    cursor() {
      return cursor;
    },
  };
}

/** Whether a failure says this process no longer holds its process lock (processLock.js). */
function isLockLost(error) {
  return error?.name === "ProcessLockLostError";
}

/**
 * Wait for every task, then fail if any failed. Not Promise.all: that rejects on the first
 * failure while the other events are still being answered, and the rescan would start each of
 * them a second time. A lost process lock is thrown when one is among the failures, and is
 * otherwise the first failure; the other failures are logged so they do not vanish, except
 * further lost-lock ones, which are not failures of their events.
 */
async function settleAll(tasks, log) {
  const results = await Promise.allSettled(tasks);
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length === 0) return;
  const thrown = failures.find(({ reason }) => isLockLost(reason)) ?? failures[0];
  for (const failure of failures) {
    if (failure === thrown || isLockLost(failure.reason)) continue;
    log.error(
      `[Poll] Another event of the same pass also failed: ${describeError(failure.reason)}`,
    );
  }
  throw thrown.reason;
}

// While recovering from a failure and behind the head, wait this many catch-up waits per pass.
// 4 × 500 ms = 2 s: with a 10-block range that is 5 blocks a second, the rate at which Base
// produces them (200 ms blocks), so the oracle holds its distance until the backoff has gone.
const RECOVERING_CATCH_UP_FACTOR = 4;

module.exports = { createRangePoller };
