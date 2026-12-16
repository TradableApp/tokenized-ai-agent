"use strict";

/**
 * Tells an operator when the oracle's own submissions stop being mined.
 *
 * Each submission (an answer, a branch, a metadata update) waits at most RECEIPT_WAIT_TIMEOUT_MS
 * for its receipt and is then read once by its hash (aiAgentOracle.js). One that is still not
 * mined goes to the retry queue like any transient failure, and the retry is not changed by this
 * module. What was missing is a signal: a transaction stuck at a fee too low to be included holds
 * every later transaction from the same signer behind it (they share one nonce sequence), so every
 * answer stalls, and nothing said why.
 *
 * The trigger is chosen in aiAgentOracle.js (minedDespiteFailedWait): the wait reached its time
 * limit, and the read by hash then found no receipt. Only then is the submission known to be
 * sent and not mined. A read that fails says nothing either way, and a wait that failed for
 * another reason (a dropped connection) is not a stuck submission.
 *
 * One alert per stretch: a stretch starts with the first stuck submission and ends when any
 * submission is next mined. A stuck nonce makes every submission and every retry in the stretch
 * stuck too, so those are counted and not alerted, with one reminder an hour while it lasts and
 * one notice when it ends. The alert carries what kind of submission it was, how long it was
 * waited for, the signer's public address and the gap between its pending and latest nonce as the
 * provider reports them; never a transaction hash, an RPC address, a payload or a prompt.
 *
 *   noteStuck({ call, waitedMs }) — a submission was still not mined after its wait
 *   noteMined()                   — a submission was mined (its receipt was read, either status)
 *
 * Neither throws or rejects; an alert or report that fails is logged by its description only.
 */

const { describeError } = require("./errorDescription");
const { monotonicNow } = require("./alertThrottle");

// A stretch that goes on is reported again once an hour, as the role gate reminds.
const REMIND_EVERY_MS = 60 * 60 * 1000;
// The nonce gap is a nicety; an alert never waits longer than this for it.
const NONCE_READ_TIMEOUT_MS = 5 * 1000;

// The contract calls the oracle submits through. Anything else is named "unknown", so text that
// is not a call name never reaches an alert or a report tag.
const CALLS = new Set(["submitAnswer", "submitBranch", "submitConversationMetadata"]);

const minutes = (ms) => Math.max(1, Math.round(ms / 60000));

function plural(n, unit) {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** What the nonce gap says, as a sentence. A gap that is not a whole number of 0 or more is unread. */
function gapText(gap) {
  if (!Number.isSafeInteger(gap) || gap < 0) {
    return "The signer's pending and latest nonces could not be read.";
  }
  if (gap === 0) {
    return "The provider reports no transaction from this signer waiting (its pending nonce equals its latest): the transaction may have been dropped, and the retry sends a new one.";
  }
  return `The provider reports ${gap} transaction(s) from this signer sent and not mined (its pending nonce is ahead of its latest by ${gap}).`;
}

/**
 * @param {{
 *   alert: (title: string, message: string) => any,
 *   report?: (call: string) => any,
 *   readNonceGap?: () => Promise<number>,
 *   signerAddress?: () => string,
 *   now?: () => number,
 *   remindEveryMs?: number,
 *   nonceReadTimeoutMs?: number,
 * }} options
 */
function createStuckSubmissionAlert({
  alert,
  report = () => {},
  readNonceGap = async () => null,
  signerAddress = () => "",
  now = monotonicNow,
  remindEveryMs = REMIND_EVERY_MS,
  nonceReadTimeoutMs = NONCE_READ_TIMEOUT_MS,
}) {
  // { since, remindedAt, stuck } while submissions are stuck; null otherwise.
  let stretch = null;

  async function nonceGap() {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(readNonceGap),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), nonceReadTimeoutMs);
        }),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function send(title, message) {
    try {
      await alert(title, message);
    } catch (error) {
      console.error(`[StuckSubmission] The alert was not sent: ${describeError(error)}`);
    }
  }

  function signer() {
    const address = signerAddress();
    return typeof address === "string" && address !== "" ? `oracle ${address}` : "the oracle";
  }

  async function noteStuck({ call, waitedMs }) {
    const kind = CALLS.has(call) ? call : "unknown";
    const at = now();
    if (stretch !== null) {
      stretch.stuck += 1;
      if (at - stretch.remindedAt < remindEveryMs) return;
      // Taken before the await below, so a reminder is sent once however many arrive meanwhile.
      stretch.remindedAt = at;
      const { since, stuck } = stretch;
      const gap = await nonceGap();
      await send(
        "CRITICAL: Oracle submissions still not mined",
        `${stuck} submission(s) from ${signer()} have been sent and not mined over ${minutes(at - since)} minutes; the last was a ${kind} transaction. ${gapText(gap)} Answers stay stalled until the stuck transaction is mined or replaced, and unanswered prompts are refunded by the escrow after one hour.`,
      );
      return;
    }
    // Taken before any await, so submissions stuck at the same moment send one alert.
    stretch = { since: at, remindedAt: at, stuck: 1 };
    try {
      report(kind);
    } catch (error) {
      console.error(`[StuckSubmission] The report was not sent: ${describeError(error)}`);
    }
    const gap = await nonceGap();
    await send(
      "CRITICAL: Oracle submission not mined",
      `A ${kind} transaction from ${signer()} was sent and is still not mined after ${plural(minutes(waitedMs), "minute")} of waiting for its receipt. ${gapText(gap)} The event goes to the retry queue as usual. While submissions are not mined, answers stall and unanswered prompts are refunded by the escrow after one hour. Look at the signer's pending transactions on a block explorer: a transaction stuck at a low fee holds every later one behind it until it is mined or replaced at the same nonce with a higher fee. No further alert is sent for stuck submissions until one is mined, apart from a reminder each hour.`,
    );
  }

  async function noteMined() {
    if (stretch === null) return;
    const { since, stuck } = stretch;
    stretch = null;
    await send(
      "RESOLVED: Oracle submissions are being mined again",
      `A submission from ${signer()} was mined after ${minutes(now() - since)} minutes in which ${stuck} submission(s) were not mined.`,
    );
  }

  return {
    noteStuck: (details) =>
      noteStuck(details ?? {}).catch((error) => {
        console.error(`[StuckSubmission] ${describeError(error)}`);
      }),
    noteMined: () =>
      noteMined().catch((error) => {
        console.error(`[StuckSubmission] ${describeError(error)}`);
      }),
    isStuck: () => stretch !== null,
  };
}

module.exports = { REMIND_EVERY_MS, createStuckSubmissionAlert };
