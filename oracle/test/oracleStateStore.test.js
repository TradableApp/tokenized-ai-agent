const { expect } = require("chai");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { sql } = require("drizzle-orm");

const { createOracleStateDb } = require("./helpers/oracleStateDb");

// The oracle's durable state (tokenized-ai-agent #114). Before this, the chain cursor and the
// failed-job queue were two JSON files on the ROFL volume: a restart or a storage-wiping deploy
// lost both, the oracle resumed from a six-minute lookback, and any older prompt went
// unanswered. The store has two backends behind one interface — Postgres for real deployments
// and files for localnet — so the same behaviour suite runs against both.

const CHAIN_ID = 84532;
const CONTRACT = "0x4a0C7e5807f9174499a8F56F2C69c61b39a4c64D";
const OTHER_CONTRACT = "0x36ec08471f2b995024967204d7542713cfaf5fa4";
const TX_A = `0x${"a".repeat(64)}`;
const TX_B = `0x${"b".repeat(64)}`;
const MINUTE = 60 * 1000;

function loadStore() {
  return require("../src/oracleState/store");
}

function job(overrides = {}) {
  return {
    transactionHash: TX_A,
    logIndex: 3,
    eventName: "PromptSubmitted",
    blockNumber: 100,
    delayMs: 0,
    ...overrides,
  };
}

function behavesLikeAStateStore(setup) {
  let ctx;
  let clock;

  beforeEach(async () => {
    clock = { ms: Date.parse("2026-11-13T00:00:00Z") };
    ctx = await setup(() => new Date(clock.ms));
  });

  afterEach(async () => {
    await ctx.close();
  });

  describe("cursor", () => {
    it("has no cursor before the first advance", async () => {
      expect(await ctx.store.loadCursor()).to.equal(null);
    });

    it("stores and reloads the cursor", async () => {
      expect(await ctx.store.advanceCursor(120)).to.equal(true);

      expect(await ctx.store.loadCursor()).to.equal(120);
    });

    it("refuses to move backwards on advance, without throwing", async () => {
      await ctx.store.advanceCursor(120);

      const moved = await ctx.store.advanceCursor(90);

      expect(moved).to.equal(false);
      expect(await ctx.store.loadCursor()).to.equal(120);
    });

    it("moves backwards only through an explicit rewind", async () => {
      await ctx.store.advanceCursor(120);

      await ctx.store.rewindCursor(80);

      expect(await ctx.store.loadCursor()).to.equal(80);
    });

    it("rejects a block number that is not a non-negative integer", async () => {
      for (const bad of [Number.NaN, -1, 1.5, undefined, "abc"]) {
        let error;
        try {
          await ctx.store.advanceCursor(bad);
        } catch (e) {
          error = e;
        }
        expect(error, `advanceCursor(${String(bad)})`).to.be.instanceOf(TypeError);
      }
      expect(await ctx.store.loadCursor()).to.equal(null);
    });

    it("accepts the BigInt block numbers ethers can hand back", async () => {
      await ctx.store.advanceCursor(150n);

      expect(await ctx.store.loadCursor()).to.equal(150);
    });
  });

  describe("failed jobs", () => {
    it("queues an event once, however often it is enqueued", async () => {
      const first = await ctx.store.enqueueFailedJob(job());
      const second = await ctx.store.enqueueFailedJob(job({ eventName: "BranchRequested" }));

      expect(first).to.equal(true);
      expect(second).to.equal(false);
      expect(await ctx.store.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
    });

    it("treats the same transaction hash in different letter case as the same event", async () => {
      await ctx.store.enqueueFailedJob(job());

      const again = await ctx.store.enqueueFailedJob(
        job({ transactionHash: TX_A.toUpperCase().replace("0X", "0x") }),
      );

      expect(again).to.equal(false);
    });

    it("keeps two events of one transaction apart by log index", async () => {
      await ctx.store.enqueueFailedJob(job({ logIndex: 3 }));
      await ctx.store.enqueueFailedJob(job({ logIndex: 4 }));

      expect((await ctx.store.countFailedJobs()).pending).to.equal(2);
    });

    it("hands out only the jobs that are due", async () => {
      await ctx.store.enqueueFailedJob(job({ delayMs: 0 }));
      await ctx.store.enqueueFailedJob(job({ transactionHash: TX_B, delayMs: 5 * MINUTE }));

      const claimed = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      expect(claimed.map((j) => j.transactionHash)).to.deep.equal([TX_A]);
      expect(claimed[0]).to.include({
        logIndex: 3,
        eventName: "PromptSubmitted",
        blockNumber: 100,
        attempts: 0,
      });
      expect(claimed[0].id).to.be.a("string");
    });

    it("leases a claimed job so a second claim cannot take it too", async () => {
      await ctx.store.enqueueFailedJob(job());

      const first = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      const second = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      expect(first).to.have.length(1);
      expect(second).to.have.length(0);
    });

    it("offers a claimed job again once its lease has run out", async () => {
      await ctx.store.enqueueFailedJob(job());
      await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      clock.ms += 2 * MINUTE;
      const again = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      expect(again).to.have.length(1);
    });

    it("respects the claim limit, oldest due first", async () => {
      await ctx.store.enqueueFailedJob(job({ transactionHash: TX_B, delayMs: 2000 }));
      await ctx.store.enqueueFailedJob(job({ transactionHash: TX_A, delayMs: 1000 }));
      clock.ms += MINUTE;

      const claimed = await ctx.store.claimDueJobs({ limit: 1, leaseMs: MINUTE });

      expect(claimed.map((j) => j.transactionHash)).to.deep.equal([TX_A]);
    });

    it("removes a completed job", async () => {
      await ctx.store.enqueueFailedJob(job());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      await ctx.store.completeJob(claimed.id);

      expect(await ctx.store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("reschedules a failed attempt, counting it and keeping the error", async () => {
      await ctx.store.enqueueFailedJob(job());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      await ctx.store.rescheduleJob(claimed.id, {
        delayMs: 10 * MINUTE,
        error: "503 from storage",
      });

      expect(await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE })).to.have.length(0);
      clock.ms += 11 * MINUTE;
      const [retried] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(retried.attempts).to.equal(1);
      expect(retried.lastError).to.equal("503 from storage");
    });

    it("keeps the error of a failed attempt without the address of the request", async () => {
      await ctx.store.enqueueFailedJob(job());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      await ctx.store.rescheduleJob(claimed.id, {
        delayMs: 10 * MINUTE,
        error: new Error("missing response from https://rpc.example/v2/not-a-real-key"),
      });

      clock.ms += 11 * MINUTE;
      const [retried] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(retried.lastError).to.equal("missing response from [address removed]");
    });

    it("keeps an exhausted job on record but never hands it out again", async () => {
      await ctx.store.enqueueFailedJob(job());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      await ctx.store.exhaustJob(claimed.id, { error: "gave up" });

      clock.ms += 24 * 60 * MINUTE;
      expect(await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE })).to.have.length(0);
      expect(await ctx.store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 1 });
    });

    it("does not let a stray completion erase an exhausted job's record", async () => {
      await ctx.store.enqueueFailedJob(job());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      await ctx.store.exhaustJob(claimed.id, { error: "gave up" });

      await ctx.store.completeJob(claimed.id);

      expect(await ctx.store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 1 });
    });

    it("does not let a stray reschedule alter an exhausted job's record", async () => {
      await ctx.store.enqueueFailedJob(job());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      await ctx.store.exhaustJob(claimed.id, { error: "gave up" });

      await ctx.store.rescheduleJob(claimed.id, { delayMs: 0, error: "stray" });
      await ctx.store.exhaustJob(claimed.id, { error: "stray again" });

      const [record] = await ctx.store.listExhaustedJobs();
      expect(record).to.include({ attempts: 1, lastError: "gave up" });
    });

    it("does not queue an exhausted event again if the scan meets it a second time", async () => {
      await ctx.store.enqueueFailedJob(job());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      await ctx.store.exhaustJob(claimed.id, { error: "gave up" });

      const again = await ctx.store.enqueueFailedJob(job());

      expect(again).to.equal(false);
      expect(await ctx.store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 1 });
    });

    it("rejects a job that does not identify an on-chain event", async () => {
      for (const bad of [
        { transactionHash: "0x1234" },
        { transactionHash: undefined },
        { logIndex: -1 },
        { logIndex: undefined },
        { eventName: "" },
        { blockNumber: Number.NaN },
      ]) {
        let error;
        try {
          await ctx.store.enqueueFailedJob(job(bad));
        } catch (e) {
          error = e;
        }
        expect(error, JSON.stringify(bad)).to.be.instanceOf(TypeError);
      }
      expect((await ctx.store.countFailedJobs()).pending).to.equal(0);
    });
  });

  describe("an event queued to run again (requeueForRerun)", () => {
    // An operator asks for a dropped branch, rename or delete to be done again. The row is the
    // same pointer the retry pass already reads: the oracle re-reads the event from the chain.
    const rerun = (overrides = {}) =>
      job({ eventName: "BranchRequested", delayMs: undefined, ...overrides });

    it("queues an event with no row, due at once and with no attempts", async () => {
      const outcome = await ctx.store.requeueForRerun(rerun());

      expect(outcome).to.equal("queued");
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(claimed).to.include({
        transactionHash: TX_A,
        logIndex: 3,
        eventName: "BranchRequested",
        blockNumber: 100,
        attempts: 0,
      });
    });

    it("puts an exhausted event back to waiting, its attempts and error cleared, due at once", async () => {
      await ctx.store.enqueueFailedJob(rerun());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      await ctx.store.exhaustJob(claimed.id, { error: "gave up" });

      const outcome = await ctx.store.requeueForRerun(rerun());

      expect(outcome).to.equal("requeued");
      expect(await ctx.store.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      const [again] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(again).to.include({ transactionHash: TX_A, logIndex: 3, attempts: 0 });
      expect(again.lastError).to.not.include("gave up");
    });

    // The operator who asked is told when it is handled, so a waiting row is marked; its
    // schedule and attempts are left as they are.
    it("marks an event already waiting, and leaves its schedule and attempts as they are", async () => {
      const { isRerunJob } = loadStore();
      await ctx.store.enqueueFailedJob(rerun({ delayMs: 0 }));
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      await ctx.store.rescheduleJob(claimed.id, { delayMs: 10 * MINUTE, error: "503" });

      const outcome = await ctx.store.requeueForRerun(rerun());

      expect(outcome).to.equal("already-queued");
      expect(await ctx.store.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      expect(await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE })).to.have.length(0);
      clock.ms += 10 * MINUTE;
      const [again] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(isRerunJob(again)).to.equal(true);
      expect(again.attempts).to.equal(1);
    });

    it("takes the event's name and block from the request when it puts an exhausted row back", async () => {
      await ctx.store.enqueueFailedJob(rerun({ eventName: "MetadataUpdateRequested" }));
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      await ctx.store.exhaustJob(claimed.id, { error: "gave up" });

      await ctx.store.requeueForRerun(rerun({ blockNumber: 101 }));

      const [again] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(again).to.include({ eventName: "BranchRequested", blockNumber: 101 });
    });

    it("keeps one row when the same event is asked for twice at once", async () => {
      const outcomes = await Promise.all([
        ctx.store.requeueForRerun(rerun()),
        ctx.store.requeueForRerun(rerun()),
      ]);

      expect([...outcomes].sort()).to.deep.equal(["already-queued", "queued"]);
      expect(await ctx.store.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
    });

    it("tells a re-run not yet attempted from one that failed an attempt", async () => {
      const { isUnattemptedRerun } = loadStore();
      await ctx.store.requeueForRerun(rerun());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(isUnattemptedRerun(claimed)).to.equal(true);

      await ctx.store.rescheduleJob(claimed.id, { delayMs: 0, error: "503" });

      const [again] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(isUnattemptedRerun(again)).to.equal(false);
      expect(isUnattemptedRerun({ lastError: null })).to.equal(false);
    });

    it("keeps the bare mark through an attempt rescheduled with no error", async () => {
      const { RERUN_MARK } = loadStore();
      await ctx.store.requeueForRerun(rerun());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      await ctx.store.rescheduleJob(claimed.id, { delayMs: 0, error: null });

      const [again] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(again.lastError).to.equal(RERUN_MARK);
    });

    // The operator asserts a branch was never submitted when the range is too long for the
    // oracle to check: the row carries that, and keeps it through a failed attempt.
    it("carries the operator's word that a branch was not submitted", async () => {
      const { isBranchAsserted, isRerunJob, isUnattemptedRerun } = loadStore();
      await ctx.store.requeueForRerun(rerun({ branchNotSubmitted: true }));
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(isRerunJob(claimed)).to.equal(true);
      expect(isBranchAsserted(claimed)).to.equal(true);
      expect(isUnattemptedRerun(claimed)).to.equal(true);

      await ctx.store.rescheduleJob(claimed.id, { delayMs: 0, error: "503" });

      const [again] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(isBranchAsserted(again)).to.equal(true);
      expect(isUnattemptedRerun(again)).to.equal(false);
      expect(again.lastError).to.include("503");
    });

    it("does not carry that word on an ordinary re-run, or on any other event", async () => {
      const { isBranchAsserted } = loadStore();
      await ctx.store.requeueForRerun(rerun());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(isBranchAsserted(claimed)).to.equal(false);

      const error = await ctx.store
        .requeueForRerun(
          rerun({
            transactionHash: TX_B,
            eventName: "MetadataUpdateRequested",
            branchNotSubmitted: true,
          }),
        )
        .then(
          () => null,
          (e) => e,
        );
      expect(error).to.be.instanceOf(TypeError);
    });

    // The notice is decided by the row as it is removed, so a mark made while a retry of the
    // row is under way still counts.
    it("gives back the error text of the row it removes, and null when none is removed", async () => {
      const { isRerunJob } = loadStore();
      await ctx.store.enqueueFailedJob(rerun({ delayMs: 0 }));
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(isRerunJob(claimed)).to.equal(false);
      await ctx.store.requeueForRerun(rerun());

      const removed = await ctx.store.completeJob(claimed.id);

      expect(isRerunJob({ lastError: removed })).to.equal(true);
      expect(await ctx.store.completeJob(claimed.id)).to.equal(null);
    });

    it("drops the mark when a re-run is exhausted", async () => {
      const { isRerunJob } = loadStore();
      await ctx.store.requeueForRerun(rerun());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      await ctx.store.exhaustJob(claimed.id, { error: "gave up" });

      const [exhausted] = await ctx.store.listExhaustedJobs();
      expect(isRerunJob(exhausted)).to.equal(false);
    });

    it("treats the same transaction hash in another letter case as the same event", async () => {
      await ctx.store.requeueForRerun(rerun());

      const outcome = await ctx.store.requeueForRerun(
        rerun({ transactionHash: TX_A.toUpperCase().replace("0X", "0x") }),
      );

      expect(outcome).to.equal("already-queued");
      expect(await ctx.store.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
    });

    it("rejects what does not identify an on-chain event, as a queued failure does", async () => {
      for (const bad of [{ transactionHash: "0x1234" }, { logIndex: -1 }, { eventName: "" }]) {
        let error;
        try {
          await ctx.store.requeueForRerun(rerun(bad));
        } catch (e) {
          error = e;
        }
        expect(error, JSON.stringify(bad)).to.be.instanceOf(TypeError);
      }
      expect(await ctx.store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    // The oracle tells the operator a request is done only when the operator asked for it to be
    // run again, so a row queued here must read differently from an ordinary failed attempt.
    it("marks an event queued to run again, and not an ordinary failed one", async () => {
      const { isRerunJob } = loadStore();
      await ctx.store.requeueForRerun(rerun());
      await ctx.store.enqueueFailedJob(rerun({ transactionHash: TX_B, delayMs: 0 }));

      const claimed = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      const byTx = Object.fromEntries(claimed.map((j) => [j.transactionHash, isRerunJob(j)]));
      expect(byTx).to.deep.equal({ [TX_A]: true, [TX_B]: false });
    });

    it("marks an exhausted event put back to waiting", async () => {
      const { isRerunJob } = loadStore();
      await ctx.store.enqueueFailedJob(rerun());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      await ctx.store.exhaustJob(claimed.id, { error: "gave up" });

      await ctx.store.requeueForRerun(rerun());

      const [again] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(isRerunJob(again)).to.equal(true);
    });

    it("keeps the mark through a failed attempt, with that attempt's error", async () => {
      const { isRerunJob } = loadStore();
      await ctx.store.requeueForRerun(rerun());
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      await ctx.store.rescheduleJob(claimed.id, { delayMs: 0, error: "503 from storage" });

      const [again] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(isRerunJob(again)).to.equal(true);
      expect(again.attempts).to.equal(1);
      expect(again.lastError).to.include("503 from storage");
    });

    it("does not mark an ordinary failed attempt whose error text starts like the mark", async () => {
      const { isRerunJob, RERUN_MARK } = loadStore();
      await ctx.store.enqueueFailedJob(rerun({ delayMs: 0 }));
      const [claimed] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });

      await ctx.store.rescheduleJob(claimed.id, { delayMs: 0, error: `${RERUN_MARK} 503` });

      const [again] = await ctx.store.claimDueJobs({ limit: 10, leaseMs: MINUTE });
      expect(isRerunJob(again)).to.equal(false);
      expect(again.lastError).to.include("503");
    });
  });

  describe("metadata updates", () => {
    const at = (blockNumber, logIndex, conversationId = "7") => ({
      conversationId,
      blockNumber,
      logIndex,
    });

    it("has nothing recorded for a conversation before its first update", async () => {
      expect(await ctx.store.lastMetadataUpdate("7")).to.equal(null);
    });

    it("records the position of the update applied and reads it back", async () => {
      expect(await ctx.store.recordMetadataUpdate(at(120, 4))).to.equal(true);

      expect(await ctx.store.lastMetadataUpdate("7")).to.deep.equal({
        blockNumber: 120,
        logIndex: 4,
      });
    });

    it("moves forward by block, and by log index within a block", async () => {
      await ctx.store.recordMetadataUpdate(at(120, 4));

      expect(await ctx.store.recordMetadataUpdate(at(120, 5))).to.equal(true);
      expect(await ctx.store.recordMetadataUpdate(at(121, 0))).to.equal(true);

      expect(await ctx.store.lastMetadataUpdate("7")).to.deep.equal({
        blockNumber: 121,
        logIndex: 0,
      });
    });

    it("refuses an older or the same position, without throwing, and keeps the newer", async () => {
      await ctx.store.recordMetadataUpdate(at(120, 4));

      expect(await ctx.store.recordMetadataUpdate(at(120, 3)), "earlier log").to.equal(false);
      expect(await ctx.store.recordMetadataUpdate(at(119, 9)), "earlier block").to.equal(false);
      expect(await ctx.store.recordMetadataUpdate(at(120, 4)), "the same").to.equal(false);

      expect(await ctx.store.lastMetadataUpdate("7")).to.deep.equal({
        blockNumber: 120,
        logIndex: 4,
      });
    });

    it("keeps each conversation's position apart", async () => {
      await ctx.store.recordMetadataUpdate(at(120, 4, "7"));
      await ctx.store.recordMetadataUpdate(at(90, 1, "8"));

      expect(await ctx.store.lastMetadataUpdate("8")).to.deep.equal({
        blockNumber: 90,
        logIndex: 1,
      });
      expect(await ctx.store.lastMetadataUpdate("9")).to.equal(null);
    });

    it("takes a conversation id as a bigint, a safe integer or a decimal string alike", async () => {
      await ctx.store.recordMetadataUpdate(at(120, 4, 7n));

      expect(await ctx.store.lastMetadataUpdate(7)).to.deep.equal({
        blockNumber: 120,
        logIndex: 4,
      });
      expect(await ctx.store.lastMetadataUpdate("7")).to.deep.equal({
        blockNumber: 120,
        logIndex: 4,
      });
    });

    it("keeps a conversation id larger than a safe integer whole", async () => {
      const big = 2n ** 200n + 1n;
      await ctx.store.recordMetadataUpdate(at(5, 0, big));

      expect(await ctx.store.lastMetadataUpdate(big.toString())).to.deep.equal({
        blockNumber: 5,
        logIndex: 0,
      });
      expect(await ctx.store.lastMetadataUpdate((big - 1n).toString())).to.equal(null);
    });

    // A branch's own record is kept under the new conversation's id plus 2^256: 78 decimal
    // digits at most, which the Postgres column must keep whole and its check must accept.
    it("keeps a branch's own record apart from its conversation's, up to the largest id", async () => {
      const { branchRecordKey } = require("../src/oracleState/branchRecord");
      for (const id of [0n, 2n ** 256n - 1n]) {
        const key = branchRecordKey(id);
        expect(await ctx.store.recordMetadataUpdate(at(9, 1, key))).to.equal(true);

        expect(await ctx.store.lastMetadataUpdate(key)).to.deep.equal({
          blockNumber: 9,
          logIndex: 1,
        });
        expect(await ctx.store.lastMetadataUpdate(id.toString())).to.equal(null);
      }
      expect(branchRecordKey(2n ** 256n - 1n)).to.have.lengthOf(78);
    });

    it("rejects a malformed conversation id or position", async () => {
      // A TypeError from a missing method would pass the loop below for the wrong reason.
      expect(ctx.store.recordMetadataUpdate).to.be.a("function");
      expect(ctx.store.lastMetadataUpdate).to.be.a("function");
      for (const bad of [
        at(1, 0, "abc"),
        at(1, 0, "-1"),
        at(1, 0, "07"),
        at(1, 0, 1.5),
        // Not at(1, 0, undefined): the default would give it a conversation.
        { conversationId: undefined, blockNumber: 1, logIndex: 0 },
        at(-1, 0),
        at(1, -1),
        at(1, 1.5),
        at(undefined, 0),
        at(1, undefined),
      ]) {
        let error;
        try {
          await ctx.store.recordMetadataUpdate(bad);
        } catch (e) {
          error = e;
        }
        expect(
          error,
          JSON.stringify(bad, (_k, v) => (v === undefined ? "undefined" : v)),
        ).to.be.instanceOf(TypeError);
      }
      let readError;
      try {
        await ctx.store.lastMetadataUpdate("x");
      } catch (e) {
        readError = e;
      }
      expect(readError).to.be.instanceOf(TypeError);
    });
  });
}

describe("oracle state store", () => {
  describe("Postgres backend", () => {
    behavesLikeAStateStore(async (now) => {
      const { createPostgresStateStore } = loadStore();
      const { db, close } = await createOracleStateDb();
      const store = createPostgresStateStore({
        db,
        chainId: CHAIN_ID,
        contractAddress: CONTRACT,
        now,
      });
      return { store, db, close };
    });

    describe("isolation and database guarantees", () => {
      let db;
      let close;

      beforeEach(async () => {
        ({ db, close } = await createOracleStateDb());
      });

      afterEach(async () => {
        await close();
      });

      it("keeps a separate cursor and queue per contract", async () => {
        const { createPostgresStateStore } = loadStore();
        const one = createPostgresStateStore({ db, chainId: CHAIN_ID, contractAddress: CONTRACT });
        const two = createPostgresStateStore({
          db,
          chainId: CHAIN_ID,
          contractAddress: OTHER_CONTRACT,
        });

        await one.advanceCursor(500);
        await one.enqueueFailedJob(job());

        expect(await two.loadCursor()).to.equal(null);
        expect(await two.claimDueJobs({ limit: 10, leaseMs: MINUTE })).to.have.length(0);
        expect(await two.enqueueFailedJob(job())).to.equal(true);
      });

      it("keeps a separate metadata position per contract", async () => {
        const { createPostgresStateStore } = loadStore();
        const one = createPostgresStateStore({ db, chainId: CHAIN_ID, contractAddress: CONTRACT });
        const two = createPostgresStateStore({
          db,
          chainId: CHAIN_ID,
          contractAddress: OTHER_CONTRACT,
        });

        await one.recordMetadataUpdate({ conversationId: "7", blockNumber: 500, logIndex: 2 });

        expect(await two.lastMetadataUpdate("7")).to.equal(null);
        expect(
          await two.recordMetadataUpdate({ conversationId: "7", blockNumber: 1, logIndex: 0 }),
        ).to.equal(true);
      });

      it("stores the contract address in lower case whatever case it was given in", async () => {
        const { createPostgresStateStore } = loadStore();
        const mixed = createPostgresStateStore({
          db,
          chainId: CHAIN_ID,
          contractAddress: CONTRACT,
        });
        const lower = createPostgresStateStore({
          db,
          chainId: CHAIN_ID,
          contractAddress: CONTRACT.toLowerCase(),
        });

        await mixed.advanceCursor(77);

        expect(await lower.loadCursor()).to.equal(77);
      });

      it("refuses a contract address that is not an address", () => {
        const { createPostgresStateStore } = loadStore();

        expect(() =>
          createPostgresStateStore({ db, chainId: CHAIN_ID, contractAddress: "0xabc" }),
        ).to.throw(TypeError);
      });

      it("has the database itself refuse a status outside the known list", async () => {
        let error;
        try {
          await db.execute(sql`
            insert into oracle_state.oracle_failed_jobs
              (chain_id, contract_address, transaction_hash, log_index, event_name, block_number, status, next_attempt_at)
            values (${CHAIN_ID}, ${CONTRACT.toLowerCase()}, ${TX_A}, 0, 'PromptSubmitted', 1, 'processing', now())`);
        } catch (e) {
          error = e;
        }

        expect(String(error?.cause?.message ?? error?.message)).to.include(
          "oracle_failed_jobs_status_known",
        );
      });

      it("has the database itself refuse a mixed-case address", async () => {
        let error;
        try {
          await db.execute(sql`
            insert into oracle_state.oracle_cursors (chain_id, contract_address, last_processed_block)
            values (${CHAIN_ID}, ${CONTRACT}, 1)`);
        } catch (e) {
          error = e;
        }

        expect(String(error?.cause?.message ?? error?.message)).to.include(
          "oracle_cursors_address_hex",
        );
      });

      // One statement, so two re-runs of one event at once cannot both read it as exhausted, or
      // both miss it, between an insert and an update.
      it("queues an event to run again in one statement, and says which of the three it did", async () => {
        const { createPostgresStateStore } = loadStore();
        const statements = [];
        const counted = new Proxy(db, {
          get(target, prop) {
            const value = Reflect.get(target, prop);
            if (typeof value !== "function") return value;
            return (...args) => {
              if (["insert", "update", "delete", "execute", "transaction"].includes(prop)) {
                statements.push(prop);
              }
              return value.apply(target, args);
            };
          },
        });
        const store = createPostgresStateStore({
          db: counted,
          chainId: CHAIN_ID,
          contractAddress: CONTRACT,
        });
        const event = {
          transactionHash: TX_A,
          logIndex: 3,
          eventName: "BranchRequested",
          blockNumber: 100,
        };
        const outcomeIn = async (step) => {
          statements.length = 0;
          const outcome = await step();
          return { outcome, statements: [...statements] };
        };

        const queued = await outcomeIn(() => store.requeueForRerun(event));
        const waiting = await outcomeIn(() => store.requeueForRerun(event));
        const [claimed] = await store.claimDueJobs({ limit: 1, leaseMs: MINUTE });
        await store.exhaustJob(claimed.id, { error: "gave up" });
        const requeued = await outcomeIn(() => store.requeueForRerun(event));

        expect(queued).to.deep.equal({ outcome: "queued", statements: ["insert"] });
        expect(waiting).to.deep.equal({ outcome: "already-queued", statements: ["insert"] });
        expect(requeued).to.deep.equal({ outcome: "requeued", statements: ["insert"] });
        expect(await store.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      });

      it("the status list in code is the one the database enforces", () => {
        const { ORACLE_JOB_STATUSES } = require("../src/oracleState/schema");

        expect([...ORACLE_JOB_STATUSES]).to.deep.equal(["pending", "exhausted"]);
      });
    });
  });

  describe("file backend", () => {
    behavesLikeAStateStore(async (now) => {
      const { createFileStateStore } = loadStore();
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-state-"));
      const store = createFileStateStore({
        statePath: path.join(dir, "oracle-state.json"),
        jobsPath: path.join(dir, "failed-jobs.json"),
        metadataPath: path.join(dir, "metadata-updates.json"),
        now,
      });
      return { store, close: () => fs.rm(dir, { recursive: true, force: true }) };
    });

    // A jobs file that cannot be read is not taken as empty and written over.
    it("refuses to queue a re-run over a jobs file it cannot parse, and leaves the file", async () => {
      const { createFileStateStore } = loadStore();
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-state-"));
      const jobsPath = path.join(dir, "failed-jobs.json");
      await fs.writeFile(jobsPath, '[{"id": "half-writ');
      const store = createFileStateStore({
        statePath: path.join(dir, "oracle-state.json"),
        jobsPath,
      });

      const error = await store
        .requeueForRerun({
          transactionHash: TX_A,
          logIndex: 3,
          eventName: "BranchRequested",
          blockNumber: 100,
        })
        .then(
          () => null,
          (e) => e,
        );

      expect(error).to.be.instanceOf(Error);
      expect(await fs.readFile(jobsPath, "utf-8")).to.equal('[{"id": "half-writ');
      await fs.rm(dir, { recursive: true, force: true });
    });

    it("queues a re-run when the jobs file does not exist yet", async () => {
      const { createFileStateStore } = loadStore();
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-state-"));
      const store = createFileStateStore({
        statePath: path.join(dir, "oracle-state.json"),
        jobsPath: path.join(dir, "failed-jobs.json"),
      });

      const outcome = await store.requeueForRerun({
        transactionHash: TX_A,
        logIndex: 3,
        eventName: "BranchRequested",
        blockNumber: 100,
      });

      expect(outcome).to.equal("queued");
      await fs.rm(dir, { recursive: true, force: true });
    });

    it("keeps metadata positions through a restart (a new store on the same file)", async () => {
      const { createFileStateStore } = loadStore();
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-state-"));
      const paths = {
        statePath: path.join(dir, "oracle-state.json"),
        jobsPath: path.join(dir, "failed-jobs.json"),
        metadataPath: path.join(dir, "metadata-updates.json"),
      };
      await createFileStateStore(paths).recordMetadataUpdate({
        conversationId: "7",
        blockNumber: 120,
        logIndex: 4,
      });

      const again = createFileStateStore(paths);

      expect(await again.lastMetadataUpdate("7")).to.deep.equal({ blockNumber: 120, logIndex: 4 });
      expect(
        await again.recordMetadataUpdate({ conversationId: "7", blockNumber: 119, logIndex: 0 }),
      ).to.equal(false);
      await fs.rm(dir, { recursive: true, force: true });
    });

    it("keeps metadata positions in memory when it is given no file for them", async () => {
      const { createFileStateStore } = loadStore();
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-state-"));
      const store = createFileStateStore({
        statePath: path.join(dir, "oracle-state.json"),
        jobsPath: path.join(dir, "failed-jobs.json"),
      });

      await store.recordMetadataUpdate({ conversationId: "7", blockNumber: 3, logIndex: 1 });

      expect(await store.lastMetadataUpdate("7")).to.deep.equal({ blockNumber: 3, logIndex: 1 });
      expect(await fs.readdir(dir)).to.deep.equal([]);
      await fs.rm(dir, { recursive: true, force: true });
    });

    it("reads a cursor file written by the previous oracle version", async () => {
      const { createFileStateStore } = loadStore();
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-state-"));
      await fs.writeFile(
        path.join(dir, "oracle-state.json"),
        JSON.stringify({ lastProcessedBlock: 4242 }),
      );
      const store = createFileStateStore({
        statePath: path.join(dir, "oracle-state.json"),
        jobsPath: path.join(dir, "failed-jobs.json"),
      });

      expect(await store.loadCursor()).to.equal(4242);
      await fs.rm(dir, { recursive: true, force: true });
    });

    it("treats a missing or corrupt file as empty rather than failing", async () => {
      const { createFileStateStore } = loadStore();
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-state-"));
      await fs.writeFile(path.join(dir, "oracle-state.json"), "");
      await fs.writeFile(path.join(dir, "failed-jobs.json"), "{}");
      const store = createFileStateStore({
        statePath: path.join(dir, "oracle-state.json"),
        jobsPath: path.join(dir, "failed-jobs.json"),
      });

      expect(await store.loadCursor()).to.equal(null);
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      await fs.rm(dir, { recursive: true, force: true });
    });
  });
});
