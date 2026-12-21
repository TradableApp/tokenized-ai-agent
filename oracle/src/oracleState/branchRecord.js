"use strict";

/**
 * The oracle's record that a branch was submitted.
 *
 * Nothing on the chain marks a branch as done, and the agent accepts a second `submitBranch` for
 * one request, so the oracle keeps its own record. It lives in the record of applied metadata
 * positions (`oracle_metadata_updates`), under a key of its own: the new conversation's id plus
 * 2^256. Every conversation id is a uint256, so no conversation's metadata record ever has this
 * key, and the table's decimal check still holds. No schema change.
 *
 * A branch is done only on evidence of the branch itself:
 *  - its own record at the branch request's position (written once the branch is mined); or
 *  - the new conversation's metadata record at exactly the branch request's position, which is
 *    how a branch was recorded before it had a record of its own. A rename has its own position,
 *    so an equal position is the branch's.
 * A record of the new conversation strictly after the branch's position is a rename, which the
 * agent accepts as soon as the branch is requested, before the branch is submitted. It is never
 * proof on its own.
 *
 * It is also what an older version left for a branch it submitted and whose new conversation was
 * renamed since: that version kept no record of the branch's own, and the rename moved the new
 * conversation's record on. Only in that case (no own record, and a later record of the new
 * conversation) is the chain asked: the agent's ConversationBranched event for the new
 * conversation, from the request's block on (`branchStanding`). Its new conversation id is
 * indexed and belongs to this one request, so any such event is this branch's. A re-run asks the
 * chain whatever the records say (`askChainAlways`): a branch mined whose record was never
 * written looks, to the records, like one never submitted.
 *
 * The lookup is bounded (`anyLogInRange`): a range that needs more than MAX_BRANCH_LOOKUP_CALLS
 * queries is not read at all, and the answer is BranchLookupTooLongError, "cannot tell". That is
 * never taken as done and never as not done.
 *
 * The oracle (aiAgentOracle.js) and the rerun script use the same rules from here, for a branch
 * and for a rename or delete (`metadataStanding`).
 */

const { settledHead } = require("../confirmationDepth");
const { isLaterPosition } = require("./store");

const UINT256_LIMIT = 2n ** 256n;
const DECIMAL = /^(0|[1-9][0-9]*)$/;

function toUint256(value) {
  let id;
  if (typeof value === "bigint") id = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) id = BigInt(value);
  else if (typeof value === "string" && DECIMAL.test(value)) id = BigInt(value);
  if (id === undefined || id < 0n || id >= UINT256_LIMIT) {
    throw new TypeError("branchRecordKey: expected a conversation id (a uint256)");
  }
  return id;
}

/** The key of the branch's own record, for the branch that creates this conversation. */
function branchRecordKey(newConversationId) {
  return (UINT256_LIMIT + toUint256(newConversationId)).toString();
}

function samePosition(a, b) {
  return a.blockNumber === b.blockNumber && a.logIndex === b.logIndex;
}

/**
 * @param {{ own: object|null, plain: object|null, position: { blockNumber: number, logIndex: number } }} records
 *   `own` the branch's own record, `plain` the new conversation's metadata record, `position` the
 *   branch request's.
 */
function isBranchRecorded({ own, plain, position }) {
  return [own, plain].some((record) => Boolean(record) && samePosition(record, position));
}

/**
 * The one case the records cannot settle: no own record, and the new conversation's record after
 * the branch's position. An older version's branch renamed since, or a branch never submitted
 * whose new conversation was renamed first.
 */
function branchNeedsChainCheck({ own, plain, position }) {
  return !own && Boolean(plain) && isLaterPosition(plain, position);
}

/**
 * Is this branch done? The records first; the chain only in the case they cannot settle (or,
 * with `askChainAlways`, whenever they do not show it done), and only when `findBranchOnChain`
 * is given. Read errors, and BranchLookupTooLongError, are let through.
 *
 * @param {{ readRecord: (key: string) => Promise<object|null>, newConversationId: string,
 *   position: { blockNumber: number, logIndex: number },
 *   findBranchOnChain?: (fromBlock: number) => Promise<boolean>, askChainAlways?: boolean }} options
 * @returns {Promise<{ done: boolean, fromChain: boolean }>}
 */
async function branchStanding({
  readRecord,
  newConversationId,
  position,
  findBranchOnChain,
  askChainAlways = false,
}) {
  const key = String(newConversationId);
  const [own, plain] = await Promise.all([readRecord(branchRecordKey(key)), readRecord(key)]);
  const records = { own, plain, position };
  if (isBranchRecorded(records)) return { done: true, fromChain: false };
  if (!findBranchOnChain || !(askChainAlways || branchNeedsChainCheck(records))) {
    return { done: false, fromChain: false };
  }
  const found = (await findBranchOnChain(position.blockNumber)) === true;
  return { done: found, fromChain: found };
}

// The most log queries one lookup makes. With the pause below and a node that answers in a few
// hundred milliseconds, 120 queries take about half a minute, and the retry waits at most 15 s
// more, so a lookup ends well within a minute and holds a work slot no longer. At the oracle's
// default EVENT_BATCH_SIZE (2000) that is 240,000 blocks; at 10 blocks per query, 1,200.
const MAX_BRANCH_LOOKUP_CALLS = 120;
// The pause between two queries of one lookup, so a lookup does not take the RPC's whole rate.
const BRANCH_LOOKUP_GAP_MS = 100;
// How many times one lookup reads a failed query again, waiting 1 s, then 2, 4 and 8 s. Spent,
// the lookup fails as a read.
const BRANCH_LOOKUP_RETRIES = 4;
const BRANCH_LOOKUP_RETRY_BASE_MS = 1000;

// While a lookup waits for the newest blocks to settle (settledLookupEnd): how often it asks the
// head, and how many asks in a row may find the head no higher before the wait fails as a read.
// 30 asks 1 s apart is 30 s with no new block: five Sapphire blocks (~6 s), 150 on the Base
// networks (200 ms). Expressed in time, so it holds whatever the block time. It tells a chain
// that has stopped; it does not bound the whole wait, which lasts the depth in time. So with a
// large configured depth on a slow chain, a pause of 30 s during the wait fails the lookup as a
// read and it is tried again, rather than waited through.
const SETTLE_POLL_MS = 1000;
const SETTLE_STALL_POLLS = 30;

/** The range is too long to look up within MAX_BRANCH_LOOKUP_CALLS queries: cannot tell. */
class BranchLookupTooLongError extends Error {
  constructor(calls) {
    super(
      `Looking for the branch's ConversationBranched event would take ${calls} log queries, more than the ${MAX_BRANCH_LOOKUP_CALLS} one lookup may make, so whether it was submitted cannot be told automatically.`,
    );
    this.name = "BranchLookupTooLongError";
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Whether any log is in the block range, read `batchSize` blocks at a time (a provider caps the
 * range of one log query), with a pause between queries. Stops at the first log found.
 *
 * Throws BranchLookupTooLongError, reading nothing, when the range needs more than `maxCalls`
 * queries. A range that ends before it starts (a head below the request's block) and an answer
 * that is not a list are failed reads, never "not found". A failed query is read again, the same
 * range, up to `retries` times for the whole lookup; then the last error is thrown.
 *
 * @param {{ fromBlock: number, toBlock: number, batchSize: number,
 *   readLogs: (fromBlock: number, toBlock: number) => Promise<unknown[]>,
 *   maxCalls?: number, sleep?: (ms: number) => Promise<void> }} options
 */
async function anyLogInRange({
  fromBlock,
  toBlock,
  batchSize,
  readLogs,
  maxCalls = MAX_BRANCH_LOOKUP_CALLS,
  sleep = defaultSleep,
}) {
  for (const [name, value] of [
    ["fromBlock", fromBlock],
    ["toBlock", toBlock],
    ["batchSize", batchSize],
  ]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`A log lookup needs a whole ${name}.`);
    }
  }
  if (batchSize < 1) throw new TypeError("A log lookup needs a batch size of at least 1.");
  if (toBlock < fromBlock) {
    throw new Error("The node's head is below the block the lookup starts from.");
  }
  const calls = Math.ceil((toBlock - fromBlock + 1) / batchSize);
  if (calls > maxCalls) throw new BranchLookupTooLongError(calls);

  let retriesLeft = BRANCH_LOOKUP_RETRIES;
  // The pause is between one range and the next; a range read again has waited already.
  let pause = false;
  for (let from = fromBlock; from <= toBlock;) {
    if (pause) await sleep(BRANCH_LOOKUP_GAP_MS);
    pause = false;
    const to = Math.min(from + batchSize - 1, toBlock);
    let logs;
    try {
      logs = await readLogs(from, to);
      if (!Array.isArray(logs)) throw new TypeError("A log query gave back no list of logs.");
    } catch (error) {
      if (retriesLeft === 0) throw error;
      await sleep(BRANCH_LOOKUP_RETRY_BASE_MS * 2 ** (BRANCH_LOOKUP_RETRIES - retriesLeft));
      retriesLeft -= 1;
      continue;
    }
    if (logs.length > 0) return true;
    from += batchSize;
    pause = true;
  }
  return false;
}

/**
 * The newest block a branch lookup reads: the settled head (`head - confirmationBlocks`, the
 * helper the poller and the catch-up use), once it has reached the head first seen.
 *
 * The lookup reads only settled blocks, as the scan does: a backend behind the one that answered
 * the head answers a log query for a block it has not seen with an empty list, which would read
 * as "not mined" and send the branch a second time. But a branch can be mined in the newest
 * blocks too (this oracle's own submission, mined just before its record could be written), and
 * reading only up to the settled head of the moment would miss it the same way. So "not found"
 * must cover every block up to the head seen when the lookup began, each read once it is settled:
 * this waits for the head to move `confirmationBlocks` past it (no wait at depth 0, the local
 * networks), and gives back the settled head then. A hit in the unsettled blocks is never taken
 * on its own, so a reorg within the depth cannot make a branch look done that is not.
 *
 * The wait follows the head as long as it keeps moving; asked `stallPolls` times in a row with no
 * higher head, or no head at all (a read that throws counts as no progress, at the start too),
 * it fails as a read (never "not found"). A head that is not a whole number fails at once. At the defaults the wait is the depth in time: about 2 s on both Base networks
 * (10 blocks of 200 ms) and 6 s on Sapphire (1 block).
 *
 * @param {{ getHead: () => Promise<number|bigint>, confirmationBlocks: number,
 *   sleep?: (ms: number) => Promise<void>, pollMs?: number, stallPolls?: number }} options
 * @returns {Promise<number>}
 */
async function settledLookupEnd({
  getHead,
  confirmationBlocks,
  sleep = defaultSleep,
  pollMs = SETTLE_POLL_MS,
  stallPolls = SETTLE_STALL_POLLS,
}) {
  if (!Number.isSafeInteger(confirmationBlocks) || confirmationBlocks < 0) {
    throw new TypeError("A log lookup needs a whole confirmation depth.");
  }
  // A head read that throws counts as no progress, like a head that did not move: one failed
  // read does not end the lookup. An answer that is not a whole number is not a failed read but
  // a wrong one, and fails the lookup at once.
  const readHead = async () => {
    let answer;
    try {
      answer = await getHead();
    } catch {
      return null;
    }
    const head = typeof answer === "number" || typeof answer === "bigint" ? Number(answer) : NaN;
    if (!Number.isSafeInteger(head) || head < 0) {
      throw new TypeError("The node gave back no usable head block.");
    }
    return head;
  };
  // The first head read: every block up to it must be read, each once settled.
  let firstHead = null;
  // The highest head seen: a backend behind answers a lower one, which is no progress.
  let highest = null;
  let stillFor = 0;
  for (;;) {
    const head = await readHead();
    if (head !== null && (highest === null || head > highest)) {
      highest = head;
      firstHead ??= head;
      stillFor = 0;
    } else {
      stillFor += 1;
    }
    if (firstHead !== null && settledHead(highest, confirmationBlocks) >= firstHead) {
      return settledHead(highest, confirmationBlocks);
    }
    if (stillFor >= stallPolls) {
      throw new Error(
        `The chain head could not be read, or did not move, in ${stallPolls} asks while the lookup waited for the newest blocks to settle.`,
      );
    }
    await sleep(pollMs);
  }
}

/**
 * A rename or delete against the newest update applied for its conversation: false when it is
 * after that one (or none is applied), "already-applied" at the same position, "superseded" when
 * a later one was applied.
 *
 * @returns {false | "already-applied" | "superseded"}
 */
function metadataStanding(applied, position) {
  if (!applied || isLaterPosition(position, applied)) return false;
  return isLaterPosition(applied, position) ? "superseded" : "already-applied";
}

module.exports = {
  BranchLookupTooLongError,
  MAX_BRANCH_LOOKUP_CALLS,
  anyLogInRange,
  branchNeedsChainCheck,
  branchRecordKey,
  branchStanding,
  isBranchRecorded,
  metadataStanding,
  settledLookupEnd,
};
