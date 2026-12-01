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
 * proof.
 */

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

module.exports = { branchRecordKey, isBranchRecorded };
