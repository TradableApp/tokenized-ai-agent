const { expect } = require("chai");

const {
  anyLogInRange,
  branchNeedsChainCheck,
  branchRecordKey,
  branchStanding,
  isBranchRecorded,
  metadataStanding,
} = require("../src/oracleState/branchRecord");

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

  it("is not done on its own record at another position", () => {
    expect(isBranchRecorded({ own: at(9, 0), plain: null, position: at(10, 0) })).to.equal(false);
  });

  // A branch recorded by an older version only under the new conversation's id, whose
  // conversation was then renamed, has no record at its position any more. Only that case asks
  // the chain.
  describe("when the chain is asked", () => {
    it("asks only with no own record and a later record of the new conversation", () => {
      expect(branchNeedsChainCheck({ own: null, plain: at(11, 0), position: at(10, 3) })).to.equal(
        true,
      );
      for (const records of [
        { own: null, plain: null, position: at(10, 3) },
        { own: null, plain: at(10, 3), position: at(10, 3) },
        { own: null, plain: at(9, 0), position: at(10, 3) },
        { own: at(9, 0), plain: at(11, 0), position: at(10, 3) },
        { own: at(10, 3), plain: at(11, 0), position: at(10, 3) },
      ]) {
        expect(branchNeedsChainCheck(records), JSON.stringify(records)).to.equal(false);
      }
    });

    const readerOf = (records) => async (key) => records[key] ?? null;

    it("is done from the chain when its event is there, and says so", async () => {
      const asked = [];
      const standing = await branchStanding({
        readRecord: readerOf({ 13: at(11, 0) }),
        newConversationId: "13",
        position: at(10, 3),
        findBranchOnChain: async (fromBlock) => {
          asked.push(fromBlock);
          return true;
        },
      });

      expect(standing).to.deep.equal({ done: true, fromChain: true });
      expect(asked).to.deep.equal([10]);
    });

    it("is not done when the chain has no event for it", async () => {
      const standing = await branchStanding({
        readRecord: readerOf({ 13: at(11, 0) }),
        newConversationId: "13",
        position: at(10, 3),
        findBranchOnChain: async () => false,
      });

      expect(standing).to.deep.equal({ done: false, fromChain: false });
    });

    it("lets a failed chain read through", async () => {
      const error = await branchStanding({
        readRecord: readerOf({ 13: at(11, 0) }),
        newConversationId: "13",
        position: at(10, 3),
        findBranchOnChain: async () => {
          throw new Error("read failed");
        },
      }).then(
        () => null,
        (e) => e,
      );

      expect(error?.message).to.equal("read failed");
    });

    it("does not ask the chain in any other case", async () => {
      const cases = [
        [{}, false],
        [{ 13: at(10, 3) }, true],
        [{ [branchRecordKey("13")]: at(10, 3), 13: at(11, 0) }, true],
        [{ [branchRecordKey("13")]: at(9, 0), 13: at(11, 0) }, false],
      ];
      for (const [records, done] of cases) {
        const standing = await branchStanding({
          readRecord: readerOf(records),
          newConversationId: "13",
          position: at(10, 3),
          findBranchOnChain: async () => {
            throw new Error("the chain was asked");
          },
        });
        expect(standing, JSON.stringify(records)).to.deep.equal({ done, fromChain: false });
      }
    });

    it("does not ask the chain when no reader is given", async () => {
      const standing = await branchStanding({
        readRecord: readerOf({ 13: at(11, 0) }),
        newConversationId: "13",
        position: at(10, 3),
      });

      expect(standing).to.deep.equal({ done: false, fromChain: false });
    });
  });

  describe("anyLogInRange", () => {
    it("reads the range in batches and stops at the first log", async () => {
      const ranges = [];
      const found = await anyLogInRange({
        fromBlock: 10,
        toBlock: 30,
        batchSize: 5,
        readLogs: async (from, to) => {
          ranges.push([from, to]);
          return from === 20 ? [{}] : [];
        },
      });

      expect(found).to.equal(true);
      expect(ranges).to.deep.equal([
        [10, 14],
        [15, 19],
        [20, 24],
      ]);
    });

    it("reads to the end of the range and finds nothing", async () => {
      const ranges = [];
      const found = await anyLogInRange({
        fromBlock: 10,
        toBlock: 12,
        batchSize: 5,
        readLogs: async (from, to) => {
          ranges.push([from, to]);
          return [];
        },
      });

      expect(found).to.equal(false);
      expect(ranges).to.deep.equal([[10, 12]]);
    });

    it("refuses an answer that is not a list", async () => {
      const error = await anyLogInRange({
        fromBlock: 1,
        toBlock: 1,
        batchSize: 5,
        readLogs: async () => undefined,
      }).then(
        () => null,
        (e) => e,
      );

      expect(error).to.be.instanceOf(Error);
    });
  });

  describe("metadataStanding", () => {
    it("is false with no record or an earlier one", () => {
      expect(metadataStanding(null, at(10, 3))).to.equal(false);
      expect(metadataStanding(at(10, 2), at(10, 3))).to.equal(false);
    });

    it("is already-applied at the same position and superseded after a later one", () => {
      expect(metadataStanding(at(10, 3), at(10, 3))).to.equal("already-applied");
      expect(metadataStanding(at(10, 4), at(10, 3))).to.equal("superseded");
      expect(metadataStanding(at(11, 0), at(10, 3))).to.equal("superseded");
    });
  });
});
