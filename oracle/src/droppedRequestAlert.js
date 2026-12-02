"use strict";

/**
 * What the operator is told when the oracle gives up on a branch, a rename or a delete, and when
 * one it was asked to run again is done.
 *
 * These two kinds are paid straight to the treasury when they are requested
 * (`_processDirectPayment` in EVMAIAgentEscrow): nothing is escrowed, so no timeout refunds them.
 * A prompt and a regeneration are escrowed and refunded after the timeout, so they get nothing
 * here. The operator's remedy is to run the request again (scripts/rerun-dropped-request.js) or
 * to refund the fee by hand: docs/BASE_TESTNET_DEPLOY_RUNBOOK.md, "A dropped branch, rename or
 * delete".
 *
 * An alert carries only what is public on the chain and needed to act: the kind, the transaction
 * hash, the log index, the conversation id and a reason category. Never an error's text, a
 * payload, a key or an address of a service. A value of the wrong shape is written as `unknown`,
 * so nothing a caller passes by mistake reaches the alert.
 */

const RUNBOOK_SECTION = `docs/BASE_TESTNET_DEPLOY_RUNBOOK.md, "A dropped branch, rename or delete"`;

const DIRECT_FEE_EVENTS = Object.freeze({
  BranchRequested: Object.freeze({
    kind: "branch",
    conversationRole: "the conversation branched from",
  }),
  MetadataUpdateRequested: Object.freeze({
    kind: "rename or delete",
    conversationRole: "the conversation renamed or deleted",
  }),
});

/** Why the oracle gave a request up, and what that means for running it again. */
const DROP_REASONS = Object.freeze({
  "bad-input":
    "its payload could not be opened or did not pass validation. Running it again fails the same way: refund it.",
  "not-retryable":
    "it failed with an error the oracle does not retry. Find the cause in the oracle's log, then run it again or refund it.",
  "retries-exhausted":
    "it failed on every retry. Find the cause in the oracle's log, then run it again or refund it.",
  undecodable:
    "its log could not be decoded with the ABI in this build. Deploy a build whose ABI matches the agent, then run it again, or refund it.",
  "branch-unclear":
    "the oracle cannot tell whether this branch was already submitted (a record of its new conversation, or a re-run, makes it unclear), and the blocks since its request are too many to check automatically. It was neither submitted nor skipped. Look on a block explorer for the agent's ConversationBranched event whose new conversation id is the fourth field of this BranchRequested event. If it is there, the branch is done. If not, run the script with --branch-not-submitted.",
});

/**
 * What a request run again came to: what the handlers give back. Anything else is shown as
 * UNKNOWN_OUTCOME, never as done.
 */
const RERUN_OUTCOMES = Object.freeze({
  applied: "done",
  "already-applied": "already done, nothing changed",
  superseded:
    "not applied, a later update of the same conversation was applied already; refund it if the user asks",
});
const UNKNOWN_OUTCOME = "unknown, see the oracle's log";

// 32 bytes in hex: a transaction hash, or an indexed uint256 topic.
const BYTES32_HEX = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;

/** Is this one of the two paid kinds nothing refunds? */
function isDirectFeeEvent(eventName) {
  return typeof eventName === "string" && Object.hasOwn(DIRECT_FEE_EVENTS, eventName);
}

function shownTxHash(value) {
  return typeof value === "string" && BYTES32_HEX.test(value) ? value.toLowerCase() : "unknown";
}

function shownLogIndex(value) {
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : "unknown";
}

function shownConversation(value) {
  let text;
  if (typeof value === "bigint" && value >= 0n) text = value.toString();
  else if (Number.isSafeInteger(value) && value >= 0) text = String(value);
  else if (typeof value === "string") text = value;
  return text !== undefined && DECIMAL.test(text) ? text : "unknown";
}

/**
 * The conversation an event of either kind names: its second argument
 * (`BranchRequested(user, originalConversationId, …)`, `MetadataUpdateRequested(user,
 * conversationId, …)`, which the contract tests pin), in decimal, or `unknown`.
 */
function conversationIdOf(args) {
  if (!args || typeof args !== "object") return "unknown";
  return shownConversation(args[1]);
}

function identityLines({ eventName, transactionHash, logIndex, conversationId }) {
  const { kind, conversationRole } = DIRECT_FEE_EVENTS[eventName];
  return [
    `Kind: ${kind}`,
    `Transaction: ${shownTxHash(transactionHash)}`,
    `Log index: ${shownLogIndex(logIndex)}`,
    `Conversation: ${shownConversation(conversationId)} (${conversationRole})`,
  ];
}

/**
 * The alert for a branch, rename or delete the oracle gave up on, or null for any other event.
 *
 * @param {{ eventName: string, transactionHash: string, logIndex: number,
 *   conversationId: string|number|bigint, reason: keyof DROP_REASONS }} request
 * @returns {{ title: string, message: string } | null}
 */
function droppedRequestAlert({ eventName, transactionHash, logIndex, conversationId, reason }) {
  if (!isDirectFeeEvent(eventName)) return null;
  if (!Object.hasOwn(DROP_REASONS, reason)) {
    throw new TypeError(`droppedRequestAlert: unknown reason ${String(reason)}`);
  }
  const { kind } = DIRECT_FEE_EVENTS[eventName];
  const message = [
    `The oracle gave up on a paid ${kind} request. Its fee went to the treasury when it was requested, and no timeout refunds it.`,
    "",
    ...identityLines({ eventName, transactionHash, logIndex, conversationId }),
    `Reason: ${reason}: ${DROP_REASONS[reason]}`,
    "",
    `Next: ${RUNBOOK_SECTION}.`,
  ].join("\n");
  return { title: `CRITICAL: Paid ${kind} dropped`, message };
}

/**
 * The notice for a branch, rename or delete the oracle handled on a retry (the retry queue, where
 * the operator's script puts a request to be run again), or null for any other event.
 *
 * @param {{ eventName: string, transactionHash: string, logIndex: number,
 *   conversationId: string|number|bigint, outcome: keyof RERUN_OUTCOMES }} request
 * @returns {{ title: string, message: string } | null}
 */
function resolvedRequestNotice({ eventName, transactionHash, logIndex, conversationId, outcome }) {
  if (!isDirectFeeEvent(eventName)) return null;
  const { kind } = DIRECT_FEE_EVENTS[eventName];
  const shownOutcome =
    typeof outcome === "string" && Object.hasOwn(RERUN_OUTCOMES, outcome)
      ? RERUN_OUTCOMES[outcome]
      : UNKNOWN_OUTCOME;
  const message = [
    `A paid ${kind} request the oracle had queued for a retry was handled.`,
    "",
    ...identityLines({ eventName, transactionHash, logIndex, conversationId }),
    `Outcome: ${shownOutcome}`,
  ].join("\n");
  return { title: `RESOLVED: Paid ${kind} handled on a retry`, message };
}

/**
 * The notice for a branch, rename or delete queued to run again that failed its first attempt in
 * a way the oracle retries, or null for any other event. Sent once: the request is retried with a
 * growing wait, and its RESOLVED notice or its alert follows.
 *
 * @param {{ eventName: string, transactionHash: string, logIndex: number,
 *   conversationId: string|number|bigint }} request
 * @returns {{ title: string, message: string } | null}
 */
function rerunFailingNotice({ eventName, transactionHash, logIndex, conversationId }) {
  if (!isDirectFeeEvent(eventName)) return null;
  const { kind } = DIRECT_FEE_EVENTS[eventName];
  const message = [
    `A paid ${kind} request queued to run again failed its first attempt. The oracle retries it, waiting longer each time. A RESOLVED notice follows when it is handled, and a CRITICAL alert if it runs out of retries. The cause is in the oracle's log, on the line "[Retry] Attempt #1 failed".`,
    "",
    ...identityLines({ eventName, transactionHash, logIndex, conversationId }),
    "",
    `Next: ${RUNBOOK_SECTION}.`,
  ].join("\n");
  return { title: `WARNING: Paid ${kind} re-run failed once, retrying`, message };
}

// --- Bad input, bounded in rate ---

// Bad-input alerts are bounded: the first ones of an hour are sent singly, the rest in one digest
// an hour. Each is paid, so each is named by its transaction hash and log index, for a refund, and
// every drop is logged.
const BAD_INPUT_ALERTS_PER_WINDOW = 10;
const BAD_INPUT_WINDOW_MS = 60 * 60 * 1000;
// The most requests a digest lists. Every dropped request is also logged by the oracle, one line
// each ("[Dropped]"), so one left out of a digest is still in the oracle's log.
const DIGEST_MAX_LISTED = 50;

/** A line in a digest: the same checked fields as an alert, on one line. */
function digestLine({ eventName, transactionHash, logIndex, conversationId }) {
  const kind = DIRECT_FEE_EVENTS[eventName]?.kind ?? "unknown";
  return `- ${kind}: tx ${shownTxHash(transactionHash)} log ${shownLogIndex(logIndex)} conversation ${shownConversation(conversationId)}`;
}

/**
 * Counts bad-input drops of a branch, rename or delete in windows of an hour. Pure: the caller
 * sends what it is told to.
 *
 * @param {{ perWindow?: number, intervalMs?: number, maxListed?: number, now: () => number }} options
 * Holds at most `maxListed` requests (the ones the digest lists) and a count of the rest. They are
 * held in memory only: a restart loses them, and each is then only in its "[Dropped]" log line.
 *
 * @returns {{ admit: (request: object) => boolean, held: () => number,
 *   takeDigest: () => ({ title: string, message: string, restore: () => void } | null) }}
 */
function createBadInputAlertBudget({
  perWindow = BAD_INPUT_ALERTS_PER_WINDOW,
  intervalMs = BAD_INPUT_WINDOW_MS,
  maxListed = DIGEST_MAX_LISTED,
  now,
}) {
  let windowStart = null;
  let sent = 0;
  // Private to this closure, so it is appended to in place.
  let listed = [];
  let leftOut = 0;
  const collectedCount = () => listed.length + leftOut;

  const windowOver = (at) => windowStart !== null && at - windowStart >= intervalMs;

  return {
    /** True: send this request's own alert now. False: it is kept for the window's digest. */
    admit(request) {
      const at = now();
      // A window that ended with nothing collected simply ends; one with a digest due ends when
      // the digest is taken.
      if (windowOver(at) && collectedCount() === 0) windowStart = null;
      if (windowStart === null) {
        windowStart = at;
        sent = 0;
      }
      if (sent < perWindow) {
        sent += 1;
        return true;
      }
      if (listed.length < maxListed) listed.push(request);
      else leftOut += 1;
      return false;
    },

    /** How many requests are held for the digest. */
    held() {
      return listed.length;
    },

    /**
     * The digest of the window just ended, once; null when none is due. Its requests leave the
     * budget with it. `restore()` gives them back, when the send failed or was not confirmed in
     * time, for the next digest: one window later, within the same cap. A send that settles after
     * it was given up on can make that next digest list them a second time.
     */
    takeDigest() {
      if (collectedCount() === 0 || !windowOver(now())) return null;
      const taken = listed;
      const takenLeftOut = leftOut;
      const message = [
        `${taken.length + takenLeftOut} more paid branch, rename or delete requests were dropped since the last digest because their payload could not be read. Their fees went to the treasury, and no timeout refunds them. A re-run fails the same way: refund each one.`,
        "",
        ...taken.map(digestLine),
        ...(takenLeftOut > 0
          ? [
              `${takenLeftOut} not listed here. Every one is in the oracle's log, one line each starting "[Dropped]".`,
            ]
          : []),
        "",
        `Next: ${RUNBOOK_SECTION}.`,
      ].join("\n");
      listed = [];
      leftOut = 0;
      windowStart = null;
      sent = 0;
      let restored = false;
      const restore = () => {
        if (restored) return;
        restored = true;
        const back = [...taken, ...listed];
        listed = back.slice(0, maxListed);
        leftOut += takenLeftOut + (back.length - listed.length);
        // Sent again with the next digest, a window from now, not at once.
        if (windowStart === null) windowStart = now();
      };
      return { title: "CRITICAL: Paid requests dropped (hourly digest)", message, restore };
    },
  };
}

/** A send that did not settle in time. The send may still finish; nothing waits for it. */
class AlertTimeoutError extends Error {
  constructor() {
    super("The alert's send did not settle in time.");
    this.name = "AlertTimeoutError";
  }
}

/**
 * The promise's own outcome if it settles within `ms`, otherwise an AlertTimeoutError. The timer
 * does not keep the process alive.
 */
function withinTime(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new AlertTimeoutError()), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

module.exports = {
  AlertTimeoutError,
  BAD_INPUT_ALERTS_PER_WINDOW,
  BYTES32_HEX,
  DIRECT_FEE_EVENTS,
  DROP_REASONS,
  RERUN_OUTCOMES,
  RUNBOOK_SECTION,
  conversationIdOf,
  createBadInputAlertBudget,
  digestLine,
  droppedRequestAlert,
  isDirectFeeEvent,
  rerunFailingNotice,
  resolvedRequestNotice,
  withinTime,
};
