const { expect } = require("chai");

const {
  BranchLookupTooLongError,
  MAX_BRANCH_LOOKUP_CALLS,
  anyLogInRange,
  branchNeedsChainCheck,
  branchRecordKey,
  branchStanding,
  isBranchRecorded,
  metadataStanding,
  settledLookupEnd,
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
        sleep: async () => {},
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
        sleep: async () => {},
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
        sleep: async () => {},
        readLogs: async () => undefined,
      }).then(
        () => null,
        (e) => e,
      );

      expect(error).to.be.instanceOf(Error);
    });
  });

  // The lookup is bounded: a range that needs more queries than the cap is not read at all, and
  // the caller cannot tell (BranchLookupTooLongError). Never done, never not done.
  describe("the bound on a lookup", () => {
    const noSleep = async () => {};

    it("reads nothing and cannot tell when the range needs more queries than the cap", async () => {
      let reads = 0;
      const error = await anyLogInRange({
        fromBlock: 0,
        toBlock: 10 * (MAX_BRANCH_LOOKUP_CALLS + 1) - 1,
        batchSize: 10,
        sleep: noSleep,
        readLogs: async () => {
          reads += 1;
          return [];
        },
      }).then(
        () => null,
        (e) => e,
      );

      expect(error).to.be.instanceOf(BranchLookupTooLongError);
      expect(reads).to.equal(0);
    });

    it("reads a range of exactly the cap", async () => {
      let reads = 0;
      const found = await anyLogInRange({
        fromBlock: 0,
        toBlock: 10 * MAX_BRANCH_LOOKUP_CALLS - 1,
        batchSize: 10,
        sleep: noSleep,
        readLogs: async () => {
          reads += 1;
          return [];
        },
      });

      expect(found).to.equal(false);
      expect(reads).to.equal(MAX_BRANCH_LOOKUP_CALLS);
    });

    it("keeps the cap small enough to finish well under a minute", () => {
      expect(MAX_BRANCH_LOOKUP_CALLS).to.be.at.least(1);
      expect(MAX_BRANCH_LOOKUP_CALLS).to.be.at.most(200);
    });

    it("fails, never answers not found, when the head is below the request's block", async () => {
      const error = await anyLogInRange({
        fromBlock: 100,
        toBlock: 99,
        batchSize: 10,
        sleep: noSleep,
        readLogs: async () => [],
      }).then(
        () => null,
        (e) => e,
      );

      expect(error).to.be.instanceOf(Error);
      expect(error).to.not.be.instanceOf(BranchLookupTooLongError);
    });

    it("waits between queries", async () => {
      const waits = [];
      await anyLogInRange({
        fromBlock: 0,
        toBlock: 29,
        batchSize: 10,
        sleep: async (ms) => waits.push(ms),
        readLogs: async () => [],
      });

      expect(waits).to.have.lengthOf(2);
      for (const ms of waits) expect(ms).to.be.above(0);
    });

    it("waits once, not also the gap between queries, before reading a failed chunk again", async () => {
      const waits = [];
      let failures = 1;
      await anyLogInRange({
        fromBlock: 0,
        toBlock: 9,
        batchSize: 10,
        sleep: async (ms) => waits.push(ms),
        readLogs: async () => {
          if (failures > 0) {
            failures -= 1;
            throw new Error("node busy");
          }
          return [];
        },
      });

      // One chunk, read twice: the retry's wait and nothing else.
      expect(waits).to.have.lengthOf(1);
    });

    it("reads a chunk that failed again, not the whole range", async () => {
      const ranges = [];
      let failures = 2;
      const found = await anyLogInRange({
        fromBlock: 0,
        toBlock: 29,
        batchSize: 10,
        sleep: noSleep,
        readLogs: async (from, to) => {
          ranges.push([from, to]);
          if (from === 10 && failures > 0) {
            failures -= 1;
            throw new Error("429 Too Many Requests");
          }
          return [];
        },
      });

      expect(found).to.equal(false);
      expect(ranges).to.deep.equal([
        [0, 9],
        [10, 19],
        [10, 19],
        [10, 19],
        [20, 29],
      ]);
    });

    it("fails once its retries are spent", async () => {
      let reads = 0;
      const error = await anyLogInRange({
        fromBlock: 0,
        toBlock: 9,
        batchSize: 10,
        sleep: noSleep,
        readLogs: async () => {
          reads += 1;
          throw new Error("429 Too Many Requests");
        },
      }).then(
        () => null,
        (e) => e,
      );

      expect(error?.message).to.include("429");
      expect(reads).to.be.above(1);
      expect(reads).to.be.at.most(10);
    });
  });

  describe("a re-run always asks the chain", () => {
    it("asks for a branch with no record at all when told to always ask", async () => {
      const standing = await branchStanding({
        readRecord: async () => null,
        newConversationId: "13",
        position: at(10, 3),
        findBranchOnChain: async () => true,
        askChainAlways: true,
      });

      expect(standing).to.deep.equal({ done: true, fromChain: true });
    });

    it("still takes the records first", async () => {
      const standing = await branchStanding({
        readRecord: async (key) => (key === branchRecordKey("13") ? at(10, 3) : null),
        newConversationId: "13",
        position: at(10, 3),
        findBranchOnChain: async () => {
          throw new Error("the chain was asked");
        },
        askChainAlways: true,
      });

      expect(standing).to.deep.equal({ done: true, fromChain: false });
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

  // Where a branch lookup stops: the settled head, once it has reached the head first seen.
  describe("settledLookupEnd", () => {
    const noSleep = async () => {};

    /** A head that answers each value in turn, then the last one for ever. */
    function headsOf(...values) {
      const asked = [];
      return {
        asked,
        getHead: async () => {
          const value = values[Math.min(asked.length, values.length - 1)];
          asked.push(value);
          return value;
        },
      };
    }

    it("asks the head once and waits for nothing at depth 0", async () => {
      const { asked, getHead } = headsOf(500);

      expect(await settledLookupEnd({ getHead, confirmationBlocks: 0, sleep: noSleep })).to.equal(
        500,
      );
      expect(asked).to.deep.equal([500]);
    });

    it("waits for the head to move the depth past the first head seen, then gives the settled head", async () => {
      const { asked, getHead } = headsOf(500, 501, 502, 503, 504);

      // Depth 3: settled 497 at 500; 503 is the first head whose settled head (503 - 3) is 500.
      expect(await settledLookupEnd({ getHead, confirmationBlocks: 3, sleep: noSleep })).to.equal(
        500,
      );
      expect(asked).to.deep.equal([500, 501, 502, 503]);
    });

    it("takes a lower head, from a backend behind, as no progress", async () => {
      const { asked, getHead } = headsOf(500, 498, 499, 501, 502, 503);

      expect(await settledLookupEnd({ getHead, confirmationBlocks: 3, sleep: noSleep })).to.equal(
        500,
      );
      expect(asked).to.have.lengthOf(6);
    });

    it("reads a bigint head as a number", async () => {
      const { getHead } = headsOf(500n);

      expect(await settledLookupEnd({ getHead, confirmationBlocks: 0, sleep: noSleep })).to.equal(
        500,
      );
    });

    it("fails as a read, never an answer, when the head stops moving", async () => {
      const { asked, getHead } = headsOf(500);
      const slept = [];

      const error = await settledLookupEnd({
        getHead,
        confirmationBlocks: 3,
        sleep: async (ms) => slept.push(ms),
        stallPolls: 4,
      }).then(
        () => undefined,
        (e) => e,
      );

      expect(error).to.be.instanceOf(Error);
      expect(error.message).to.match(/did not move/);
      // The first ask, then four asks with no higher head, each after a 1 s pause.
      expect(asked).to.have.lengthOf(5);
      expect(slept).to.deep.equal([1000, 1000, 1000, 1000]);
    });

    // A head read that throws is no progress, not the end of the lookup: only a head that cannot
    // be read, or does not move, for the whole stall window fails it.
    it("rides out a head read that throws, while it waits or at the start", async () => {
      const answers = [new Error("503"), 500, 501, new Error("reset"), 502, 503];
      let asked = 0;
      const getHead = async () => {
        const answer = answers[Math.min(asked++, answers.length - 1)];
        if (answer instanceof Error) throw answer;
        return answer;
      };

      // Depth 3: the first head read is 500; 503 settles it (503 - 3 = 500).
      expect(await settledLookupEnd({ getHead, confirmationBlocks: 3, sleep: noSleep })).to.equal(
        500,
      );
      expect(asked).to.equal(6);
    });

    it("fails as a read when the head cannot be read for the whole stall window", async () => {
      let asked = 0;
      const getHead = async () => {
        asked += 1;
        throw new Error("https://rpc.example/v2/SECRETKEY refused");
      };

      const error = await settledLookupEnd({
        getHead,
        confirmationBlocks: 3,
        sleep: noSleep,
        stallPolls: 4,
      }).then(
        () => undefined,
        (e) => e,
      );

      expect(error).to.be.instanceOf(Error);
      expect(error.message).not.to.include("SECRETKEY");
      // Every ask fails, so every ask is one without progress: stallPolls (4) asks in all. (A
      // first ask that reads a head is progress, so a head that never moves takes one ask more.)
      expect(asked).to.equal(4);
    });

    it("fails as a read when the head is not a whole number", async () => {
      for (const value of [undefined, null, "lots", -1, 1.5]) {
        const error = await settledLookupEnd({
          getHead: async () => value,
          confirmationBlocks: 0,
          sleep: noSleep,
        }).then(
          () => undefined,
          (e) => e,
        );
        expect(error, String(value)).to.be.instanceOf(TypeError);
      }
    });

    it("refuses a depth that is not a whole number of 0 or more", async () => {
      for (const depth of [-1, 1.5, "3", undefined]) {
        const error = await settledLookupEnd({
          getHead: async () => 500,
          confirmationBlocks: depth,
          sleep: noSleep,
        }).then(
          () => undefined,
          (e) => e,
        );
        expect(error, String(depth)).to.be.instanceOf(TypeError);
      }
    });
  });
});
