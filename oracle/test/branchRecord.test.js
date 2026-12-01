const { expect } = require("chai");

const { branchRecordKey, isBranchRecorded } = require("../src/oracleState/branchRecord");

// A branch is done only on evidence of the branch itself: its own record, or, from before it had
// one, the new conversation's metadata record at exactly the branch request's position. A later
// rename of the new conversation is never proof that the branch was submitted.

describe("branchRecord", () => {
  const UINT256_LIMIT = 2n ** 256n;

  it("keys a branch's own record apart from every conversation id", () => {
    for (const id of ["0", "13", (UINT256_LIMIT - 1n).toString()]) {
      const key = branchRecordKey(id);
      expect(key).to.match(/^[1-9][0-9]*$/);
      expect(BigInt(key) >= UINT256_LIMIT, `${id} keyed above any uint256`).to.equal(true);
    }
    expect(branchRecordKey(13n)).to.equal(branchRecordKey("13"));
    expect(branchRecordKey("13")).to.not.equal(branchRecordKey("14"));
  });

  it("refuses an id that is not a uint256", () => {
    for (const bad of ["-1", "x", "", UINT256_LIMIT.toString(), undefined]) {
      expect(() => branchRecordKey(bad), String(bad)).to.throw(TypeError);
    }
  });

  const at = (blockNumber, logIndex) => ({ blockNumber, logIndex });

  it("is done on its own record, whatever the conversation's metadata record says", () => {
    expect(isBranchRecorded({ own: at(10, 0), plain: at(20, 0), position: at(10, 0) })).to.equal(
      true,
    );
    expect(isBranchRecorded({ own: at(10, 0), plain: null, position: at(10, 0) })).to.equal(true);
  });

  it("is done on a metadata record at exactly its position, from before it had its own", () => {
    expect(isBranchRecorded({ own: null, plain: at(10, 3), position: at(10, 3) })).to.equal(true);
  });

  it("is not done on a later metadata record alone", () => {
    expect(isBranchRecorded({ own: null, plain: at(11, 0), position: at(10, 3) })).to.equal(false);
    expect(isBranchRecorded({ own: null, plain: at(10, 4), position: at(10, 3) })).to.equal(false);
  });

  it("is not done with no record", () => {
    expect(isBranchRecorded({ own: null, plain: null, position: at(10, 3) })).to.equal(false);
  });
});
