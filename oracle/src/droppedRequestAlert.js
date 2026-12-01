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
});

/** What a request run again came to. */
const RERUN_OUTCOMES = Object.freeze({
  applied: "done",
  "already-applied": "already done, nothing changed",
  superseded:
    "not applied, a later update of the same conversation was applied already; refund it if the user asks",
});

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;

/** Is this one of the two paid kinds nothing refunds? */
function isDirectFeeEvent(eventName) {
  return typeof eventName === "string" && Object.hasOwn(DIRECT_FEE_EVENTS, eventName);
}

function shownTxHash(value) {
  return typeof value === "string" && TX_HASH.test(value) ? value.toLowerCase() : "unknown";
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
  const shownOutcome = Object.hasOwn(RERUN_OUTCOMES, outcome) ? RERUN_OUTCOMES[outcome] : "done";
  const message = [
    `A paid ${kind} request the oracle had queued for a retry was handled.`,
    "",
    ...identityLines({ eventName, transactionHash, logIndex, conversationId }),
    `Outcome: ${shownOutcome}`,
  ].join("\n");
  return { title: `RESOLVED: Paid ${kind} handled on a retry`, message };
}

module.exports = {
  DIRECT_FEE_EVENTS,
  DROP_REASONS,
  RERUN_OUTCOMES,
  RUNBOOK_SECTION,
  conversationIdOf,
  droppedRequestAlert,
  isDirectFeeEvent,
  resolvedRequestNotice,
};
