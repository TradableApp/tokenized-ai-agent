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
 * indexed and belongs to this one request, so any such event is this branch's.
 *
 * The oracle (aiAgentOracle.js) and the rerun script use the same rules from here, for a branch
 * and for a rename or delete (`metadataStanding`).
 */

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
 * Is this branch done? The records first; the chain only in the case they cannot settle, and only
 * when `findBranchOnChain` is given. Read errors are let through.
 *
 * @param {{ readRecord: (key: string) => Promise<object|null>, newConversationId: string,
 *   position: { blockNumber: number, logIndex: number },
 *   findBranchOnChain?: (fromBlock: number) => Promise<boolean> }} options
 * @returns {Promise<{ done: boolean, fromChain: boolean }>}
 */
async function branchStanding({ readRecord, newConversationId, position, findBranchOnChain }) {
  const key = String(newConversationId);
  const [own, plain] = await Promise.all([readRecord(branchRecordKey(key)), readRecord(key)]);
  const records = { own, plain, position };
  if (isBranchRecorded(records)) return { done: true, fromChain: false };
  if (!findBranchOnChain || !branchNeedsChainCheck(records)) {
    return { done: false, fromChain: false };
  }
  const found = (await findBranchOnChain(position.blockNumber)) === true;
  return { done: found, fromChain: found };
}

/**
 * Whether any log is in the block range, read `batchSize` blocks at a time (a provider caps the
 * range of one log query). Stops at the first log found.
 *
 * @param {{ fromBlock: number, toBlock: number, batchSize: number,
 *   readLogs: (fromBlock: number, toBlock: number) => Promise<unknown[]> }} options
 */
async function anyLogInRange({ fromBlock, toBlock, batchSize, readLogs }) {
  for (let from = fromBlock; from <= toBlock; from += batchSize) {
    const to = Math.min(from + batchSize - 1, toBlock);
    const logs = await readLogs(from, to);
    if (!Array.isArray(logs)) throw new TypeError("A log query gave back no list of logs.");
    if (logs.length > 0) return true;
  }
  return false;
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
  anyLogInRange,
  branchNeedsChainCheck,
  branchRecordKey,
  branchStanding,
  isBranchRecorded,
  metadataStanding,
};
