const { expect } = require("chai");

const {
  FALLBACK_BLOCK_TIME_MS,
  REFUND_WINDOW_MS,
  measureBlockTimeMs,
  refundWindowBlocks,
  resumeFrom,
} = require("../src/catchUpWindow");

// Where a starting oracle begins its catch-up scan. With no stored cursor it looks back the
// escrow's refund window; a stored cursor resumes at the next block, however old it is: a
// branch or a metadata update is paid for when it is sent and holds no escrow, so none may be
// skipped. The window is a time; the number of blocks it spans is
// measured from the chain.

/** getBlock for a chain whose block n was made at second n * seconds. */
const chainOf = (seconds) => async (n) => ({ number: n, timestamp: n * seconds });

const quiet = { warn() {} };

describe("catch-up window — the scan covers the refund window, measured in blocks", () => {
  it("is the escrow's one-hour refund timeout", () => {
    // EVMAIAgentEscrow.REFUND_TIMEOUT = 1 hours.
    expect(REFUND_WINDOW_MS).to.equal(60 * 60 * 1000);
  });

  describe("measureBlockTimeMs", () => {
    it("measures 2-second blocks from the head and an earlier block", async () => {
      // (10,000 × 2 − 9,000 × 2) s over 1,000 blocks = 2 s a block.
      expect(await measureBlockTimeMs({ getBlock: chainOf(2), head: 10000 })).to.equal(2000);
    });

    it("measures a chain younger than the sample from block 0", async () => {
      const asked = [];
      const getBlock = async (n) => {
        asked.push(n);
        return { timestamp: n * 3 };
      };

      // (500 × 3 − 0) s over 500 blocks = 3 s a block.
      expect(await measureBlockTimeMs({ getBlock, head: 500 })).to.equal(3000);
      expect(asked).to.have.members([500, 0]);
    });

    it("gives null when a block cannot be read", async () => {
      const getBlock = async () => {
        throw new Error("header not found");
      };

      expect(await measureBlockTimeMs({ getBlock, head: 10000 })).to.equal(null);
    });

    it("gives null when the provider has no such block", async () => {
      expect(await measureBlockTimeMs({ getBlock: async () => null, head: 10000 })).to.equal(null);
    });

    it("gives null when the timestamps do not move forward", async () => {
      // Automined local blocks made in the same second.
      const getBlock = async () => ({ timestamp: 1700000000 });

      expect(await measureBlockTimeMs({ getBlock, head: 10000 })).to.equal(null);
    });

    it("gives null when a timestamp is not a number", async () => {
      const getBlock = async (n) => ({ timestamp: n === 10000 ? "soon" : 0 });

      expect(await measureBlockTimeMs({ getBlock, head: 10000 })).to.equal(null);
    });

    it("gives null at block 0, where there is no earlier block", async () => {
      expect(await measureBlockTimeMs({ getBlock: chainOf(2), head: 0 })).to.equal(null);
    });
  });

  describe("refundWindowBlocks", () => {
    it("spans 1,800 blocks of 2 seconds", async () => {
      // 3,600 s / 2 s = 1,800.
      expect(await refundWindowBlocks({ getBlock: chainOf(2), head: 10000, log: quiet })).to.equal(
        1800,
      );
    });

    it("rounds up, so the window is never shorter than the refund timeout", async () => {
      // 3,600 s / 7 s = 514.29, so 515 blocks.
      expect(await refundWindowBlocks({ getBlock: chainOf(7), head: 10000, log: quiet })).to.equal(
        515,
      );
    });

    it("falls back to the shortest block time when the measurement fails, and says so", async () => {
      const warnings = [];
      const getBlock = async () => {
        throw new Error("header not found");
      };

      const blocks = await refundWindowBlocks({
        getBlock,
        head: 10000,
        log: { warn: (line) => warnings.push(line) },
      });

      // 3,600,000 ms / 200 ms = 18,000 blocks.
      expect(FALLBACK_BLOCK_TIME_MS).to.equal(200);
      expect(blocks).to.equal(18000);
      expect(warnings).to.have.lengthOf(1);
      expect(warnings[0]).to.include("18000");
    });
  });

  describe("resumeFrom", () => {
    it("resumes the block after a cursor inside the window", () => {
      expect(resumeFrom({ cursor: 9000, windowStart: 8200 })).to.equal(9001);
    });

    it("resumes the block after a cursor older than the window, skipping nothing", () => {
      expect(resumeFrom({ cursor: 5000, windowStart: 8200 })).to.equal(5001);
    });

    it("starts at the window's first block with no cursor", () => {
      expect(resumeFrom({ cursor: null, windowStart: 8200 })).to.equal(8200);
    });
  });
  describe("resumeFrom with nothing to resume from", () => {
    it("throws when there is neither a cursor nor a window", () => {
      expect(() => resumeFrom({ cursor: null, windowStart: null })).to.throw(/window/);
    });
  });
});
