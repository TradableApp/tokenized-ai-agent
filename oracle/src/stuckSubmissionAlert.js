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
 * one notice when it ends. The reminder runs on its own timer (unref'd, cancelled when the
 * stretch ends), not on further stuck submissions: a later send can fail before it has a hash
 * (the stuck nonce taken again), and then nothing would note it.
 *
 * Every send is tied to its stretch. The alert and the reminder each wait up to 5 s for the
 * nonce reads, and a submission mined meanwhile ends the stretch: then the alert or reminder is
 * not sent. The ending notice goes only for a stretch whose alert was sent, so a stretch that
 * ends while its alert waits sends nothing at all. Sends go out one at a time, in the order
 * they were raised, so a notice does not arrive before the alert it ends (a send that has not
 * returned after 30 s is no longer waited for). The alert carries what kind of submission it was, how long it was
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
// How long the next send waits for the one before it. The alert sender sets no time limit of its
// own, and a send that never returns must not hold every later alert back.
const SEND_TIMEOUT_MS = 30 * 1000;

// The contract calls the oracle submits through. Anything else is named "unknown", so text that
// is not a call name never reaches an alert or a report tag.
const CALLS = new Set(["submitAnswer", "submitBranch", "submitConversationMetadata"]);

const minutes = (ms) => Math.max(1, Math.round(ms / 60000));

// What happens to a prompt left unanswered: the escrow does not pay it back by itself.
const REFUND_TEXT =
  "A user whose prompt goes unanswered can claim a refund once it is an hour old.";

/** A timer that does not keep the process alive. */
function unrefTimeout(fn, ms) {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return timer;
}

function plural(n, unit) {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** What the nonce gap says, as a sentence. A gap that is not a whole number of 0 or more is unread. */
function gapText(gap) {
  if (!Number.isSafeInteger(gap) || gap < 0) {
    return "The signer's pending and latest nonces could not be read.";
  }
  if (gap === 0) {
    return "The provider reports the signer's pending nonce equal to its latest. That is inconclusive: some providers do not count transactions waiting in the pool.";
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
 *   sendTimeoutMs?: number,
 *   schedule?: (fn: () => any, ms: number) => any,
 *   cancel?: (timer: any) => void,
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
  sendTimeoutMs = SEND_TIMEOUT_MS,
  schedule = unrefTimeout,
  cancel = clearTimeout,
}) {
  // { since, stuck, alerted, timer } while submissions are stuck; null otherwise. Each stretch is
  // its own object, so a send can tell whether the stretch it was raised for is still open.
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

  // Sends go out one at a time, in the order they were raised: a notice raised while the alert
  // before it is still being delivered waits for it, so it cannot arrive first. A send that fails
  // is logged and does not hold the next one back, and neither does one that has not returned
  // after sendTimeoutMs: the next goes then, and only in that case can the two arrive out of order.
  let lastSend = Promise.resolve();

  function send(title, message) {
    lastSend = lastSend.then(async () => {
      let timer;
      try {
        const sent = Promise.resolve()
          .then(() => alert(title, message))
          .then(() => "sent");
        // A send that fails after its time limit has passed is still logged, never unhandled.
        sent.catch(() => {});
        const outcome = await Promise.race([
          sent,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve("slow"), sendTimeoutMs);
            timer.unref?.();
          }),
        ]);
        if (outcome === "slow") {
          console.error(
            `[StuckSubmission] An alert had not returned after ${Math.round(sendTimeoutMs / 1000)} s; the next one is not held back for it.`,
          );
        }
      } catch (error) {
        console.error(`[StuckSubmission] The alert was not sent: ${describeError(error)}`);
      } finally {
        clearTimeout(timer);
      }
    });
    return lastSend;
  }

  function signer() {
    const address = signerAddress();
    return typeof address === "string" && address !== "" ? `oracle ${address}` : "the oracle";
  }

  function scheduleReminder(mine) {
    mine.timer = schedule(
      () =>
        remind(mine).catch((error) => {
          console.error(`[StuckSubmission] ${describeError(error)}`);
        }),
      remindEveryMs,
    );
  }

  async function remind(mine) {
    if (stretch !== mine) return;
    const gap = await nonceGap();
    // Ended while the nonce reads were made: its notice is sent, and nothing more is.
    if (stretch !== mine) return;
    scheduleReminder(mine);
    await send(
      "CRITICAL: Oracle submissions still not mined",
      `${mine.stuck} submission(s) from ${signer()} have been sent and not mined over ${minutes(now() - mine.since)} minutes. ${gapText(gap)} Answers stay stalled until the stuck transaction is mined or replaced. ${REFUND_TEXT}`,
    );
  }

  async function noteStuck({ call, waitedMs }) {
    const kind = CALLS.has(call) ? call : "unknown";
    if (stretch !== null) {
      stretch.stuck += 1;
      return;
    }
    // Taken before any await, so submissions stuck at the same moment send one alert.
    const mine = { since: now(), stuck: 1, alerted: false, timer: null };
    stretch = mine;
    const gap = await nonceGap();
    // A submission mined while the nonce reads were made ended the stretch: nothing is sent.
    if (stretch !== mine) return;
    mine.alerted = true;
    scheduleReminder(mine);
    try {
      report(kind);
    } catch (error) {
      console.error(`[StuckSubmission] The report was not sent: ${describeError(error)}`);
    }
    await send(
      "CRITICAL: Oracle submission not mined",
      `A ${kind} transaction from ${signer()} was sent and is still not mined after ${plural(minutes(waitedMs), "minute")} of waiting for its receipt. ${gapText(gap)} The event goes to the retry queue as usual. While submissions are not mined, answers stall. ${REFUND_TEXT} Look at the signer's pending transactions on a block explorer: a transaction stuck at a low fee holds every later one behind it until it is mined or replaced at the same nonce with a higher fee. Once it is, this alert ends with the next submission the oracle has mined, not with the replacement itself, so a reminder can still come before the notice. No further alert is sent for stuck submissions until one is mined, apart from a reminder each hour.`,
    );
  }

  async function noteMined() {
    if (stretch === null) return;
    const mine = stretch;
    stretch = null;
    cancel(mine.timer);
    // Its alert was never sent (the stretch ended while the alert waited): nothing to resolve.
    if (!mine.alerted) return;
    await send(
      "RESOLVED: Oracle submissions are being mined again",
      `A submission from ${signer()} was mined after ${minutes(now() - mine.since)} minutes in which ${mine.stuck} submission(s) were not mined.`,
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
