const { expect } = require("chai");
const proxyquire = require("proxyquire").noCallThru();

// Vitals for the oracle heartbeat (CU-86d438hwt).
//
// `daily_activity` could already say the oracle ANSWERED, but not that it is ALIVE — a silent
// oracle and a healthy-but-idle one both produce zero answer rows, and `oasis rofl machine logs`
// surfaces warn/error only. These vitals are the payload of the heartbeat that closes that gap.
//
// THE PROPERTY THAT MATTERS MOST IS THAT THIS NEVER THROWS.
//
// It runs on a background timer whose whole job is to prove the oracle is alive. An exception
// escaping the collector kills the beat, core sees staleness, and reports the oracle as DEAD —
// a false alarm caused by the monitoring, and strictly worse than no monitoring, because it
// trains you to distrust the alert. So every probe degrades to null INDEPENDENTLY: one broken
// RPC must not blank the memory figures sitting next to it.

const OK_DEPS = () => ({
  provider: {
    getBlockNumber: async () => 45714325,
    getBalance: async () => 49928663198858384n, // 0.0499… ETH in wei
  },
  walletAddress: "0x0DECafC0ffee00000000000000000000000009a12",
  queue: { pending: 2, size: 7 },
  getLastProcessedBlock: () => 45714300,
  countFailedJobs: async () => 3,
  fetchAccountInfo: async () => ({
    pendingUploadCredits: 52428800,
    pendingDownloadCredits: 104857600,
  }),
  diskPath: "/",
});

function load() {
  return proxyquire("../src/oracleVitals", {});
}

describe("collectVitals", () => {
  it("reports process, chain, queue and storage vitals in one snapshot", async () => {
    const { collectVitals } = load();
    const v = await collectVitals(OK_DEPS());

    // Process — mirrors core's ProcessHealth so the Slack block reads consistently.
    expect(v.uptimeSeconds).to.be.a("number").and.to.be.at.least(0);
    expect(v.uptimeHuman).to.be.a("string");
    expect(v.memoryRssMB).to.be.a("number").and.to.be.greaterThan(0);
    expect(v.memoryHeapUsedMB).to.be.a("number").and.to.be.greaterThan(0);
    expect(v.memoryTotalMB).to.be.a("number").and.to.be.greaterThan(0);
    expect(v.memoryPctUsed).to.be.a("number").and.to.be.within(0, 100);
    expect(v.loadAvg1m).to.be.a("number");

    // Chain — the highest-value pair. A stalled listener means paid prompts go unanswered.
    expect(v.lastProcessedBlock).to.equal(45714300);
    expect(v.chainHead).to.equal(45714325);
    expect(v.blockLag).to.equal(25);

    // Wallet — it pays gas to submit answers; empty wallet stops answers silently.
    expect(v.walletBalanceEth).to.be.a("number").and.to.be.closeTo(0.049928, 0.000001);

    expect(v.failedJobsCount).to.equal(3);
    expect(v.queuePending).to.equal(2);
    expect(v.queueSize).to.equal(7);

    expect(v.autoDriveUploadCredits).to.equal(52428800);
    expect(v.autoDriveDownloadCredits).to.equal(104857600);
  });

  it("carries the payload-mirror counters, and null when no mirror snapshot is injected", async () => {
    const { collectVitals } = load();
    const deps = OK_DEPS();
    deps.mirrorSnapshot = () => ({ mirrored: 12, failed: 1, skipped: 0 });

    const withMirror = await collectVitals(deps);
    expect(withMirror.payloadMirror).to.deep.equal({ mirrored: 12, failed: 1, skipped: 0 });

    const withoutMirror = await collectVitals(OK_DEPS());
    expect(withoutMirror.payloadMirror).to.equal(null);
  });

  it("carries the tool servers' state, and null when none is observed or the observer throws", async () => {
    const { collectVitals } = load();
    const observed = {
      servers: { coingecko_mcp_local: { status: "connected", tools: 49 } },
      calls: { ok: 7, failed: 1 },
    };

    const withWatch = await collectVitals({ ...OK_DEPS(), observeToolServers: () => observed });
    expect(withWatch.toolServers).to.deep.equal(observed);

    const withoutWatch = await collectVitals(OK_DEPS());
    expect(withoutWatch.toolServers).to.equal(null);

    const broken = await collectVitals({
      ...OK_DEPS(),
      observeToolServers: () => {
        throw new Error("watch is gone");
      },
    });
    expect(broken.toolServers).to.equal(null);
  });

  it("carries the live stream's counts, with no ids, and null when none is observed or it throws", async () => {
    const { collectVitals } = load();
    const counts = { framesBuilt: 12, sinkFailures: 1 };

    const withCounts = await collectVitals({ ...OK_DEPS(), streamSnapshot: () => counts });
    expect(withCounts.stream).to.deep.equal(counts);

    expect((await collectVitals(OK_DEPS())).stream).to.equal(null);

    const broken = await collectVitals({
      ...OK_DEPS(),
      streamSnapshot: () => {
        throw new Error("gone");
      },
    });
    expect(broken.stream).to.equal(null);
  });

  it("carries the cumulative AI tier mix, and null when no tally is injected", async () => {
    const { collectVitals } = load();
    const deps = OK_DEPS();
    deps.providerTally = { snapshot: () => ({ elizaos: 40, chaingpt: 2, none: 0 }) };

    const withTally = await collectVitals(deps);
    // The signature of the silent Gemini failover is elizaos collapsing into chaingpt, so the
    // per-tier split has to survive into the heartbeat rather than being summed away.
    expect(withTally.providers).to.deep.equal({ elizaos: 40, chaingpt: 2, none: 0 });

    const withoutTally = await collectVitals(OK_DEPS());
    expect(withoutTally.providers).to.equal(null);
  });

  it("reads the chain cursor from MEMORY, never from the state file", async () => {
    // THE BUG THIS PINS, observed in production on 2026-08-22. The heartbeat used to read
    // oracle-state.json, which the poll loop rewrites every ~4s with fs.writeFile — and
    // writeFile TRUNCATES before writing. Beat 1 hit that window, got "", JSON.parse threw,
    // safe() returned null, and blockLag — the most actionable field in the payload — was
    // blank. Beat 2 won the race and reported lag=2. Intermittent, and it reads as "unknown"
    // rather than "broken", which is the worse failure.
    //
    // Atomic writes would only narrow the window. Not touching the filesystem removes it.
    const { collectVitals } = load();
    const deps = OK_DEPS();
    deps.getLastProcessedBlock = () => 45714300;

    const v = await collectVitals(deps);
    expect(v.lastProcessedBlock).to.equal(45714300);
    expect(v.blockLag).to.equal(25);
  });

  it("still reports null lag when the in-memory cursor is not set yet", async () => {
    const { collectVitals } = load();
    const deps = OK_DEPS();
    deps.getLastProcessedBlock = () => null;

    const v = await collectVitals(deps);
    expect(v.lastProcessedBlock).to.equal(null);
    expect(v.blockLag).to.equal(null);
  });

  it("never throws when EVERY probe fails, and reports nulls instead", async () => {
    const { collectVitals } = load();
    const boom = () => {
      throw new Error("probe exploded");
    };
    const v = await collectVitals({
      provider: { getBlockNumber: boom, getBalance: boom },
      walletAddress: "0xdead",
      queue: null,
      getLastProcessedBlock: boom,
      countFailedJobs: boom,
      fetchAccountInfo: boom,
      diskPath: "/definitely/not/a/real/path/xyzzy",
    });

    expect(v).to.be.an("object");
    expect(v.chainHead).to.equal(null);
    expect(v.lastProcessedBlock).to.equal(null);
    expect(v.blockLag).to.equal(null);
    expect(v.walletBalanceEth).to.equal(null);
    expect(v.failedJobsCount).to.equal(null);
    expect(v.autoDriveUploadCredits).to.equal(null);

    // Process vitals come from `process`/`os` and cannot fail — they must still be present,
    // which is the whole point of degrading per-probe rather than per-snapshot.
    expect(v.memoryRssMB).to.be.a("number").and.to.be.greaterThan(0);
    expect(v.uptimeSeconds).to.be.a("number");
  });

  it("degrades ONE failing probe without blanking its neighbours", async () => {
    const { collectVitals } = load();
    const deps = OK_DEPS();
    deps.provider.getBalance = async () => {
      throw new Error("rpc down");
    };

    const v = await collectVitals(deps);

    expect(v.walletBalanceEth).to.equal(null);
    // Same provider object, different call — must survive.
    expect(v.chainHead).to.equal(45714325);
    expect(v.blockLag).to.equal(25);
    expect(v.failedJobsCount).to.equal(3);
  });

  it("reports failedJobsCount as null — not 0 — when the store cannot be read", async () => {
    // "No failures" and "cannot tell" must never look the same: a confident 0 from a probe that
    // never ran would hide a backlog of unanswered paid prompts.
    const { collectVitals } = load();
    const deps = OK_DEPS();
    deps.countFailedJobs = async () => {
      throw new Error("connection refused");
    };

    const v = await collectVitals(deps);

    expect(v.failedJobsCount).to.equal(null);
    expect(v.chainHead).to.equal(45714325);
    expect(v.queuePending).to.equal(2);
  });

  it("reports a non-integer failed-jobs count as null rather than passing it through", async () => {
    const { collectVitals } = load();
    for (const bogus of [undefined, "3", 2.5, Number.NaN, { pending: 1, exhausted: 0 }]) {
      const deps = OK_DEPS();
      deps.countFailedJobs = async () => bogus;

      const v = await collectVitals(deps);

      expect(v.failedJobsCount, `for ${String(bogus)}`).to.equal(null);
    }
  });

  it("reports a real 0 failed jobs as 0", async () => {
    const { collectVitals } = load();
    const deps = OK_DEPS();
    deps.countFailedJobs = async () => 0;

    expect((await collectVitals(deps)).failedJobsCount).to.equal(0);
  });

  it("returns a null blockLag rather than a bogus number when either side is unknown", async () => {
    const { collectVitals } = load();
    const deps = OK_DEPS();
    deps.getLastProcessedBlock = () => null; // cursor not persisted yet (fresh deploy)

    const v = await collectVitals(deps);

    expect(v.lastProcessedBlock).to.equal(null);
    expect(v.chainHead).to.equal(45714325);
    // Not 45714325, which would read as "catastrophically behind" on a fresh deploy and page
    // someone at 3am for a cursor that simply has not been written yet.
    expect(v.blockLag).to.equal(null);
  });

  it("never reports a negative blockLag when the cursor is ahead of a lagging RPC read", async () => {
    const { collectVitals } = load();
    const deps = OK_DEPS();
    deps.getLastProcessedBlock = () => 45714330; // ahead of head
    const v = await collectVitals(deps);
    // Load-balanced RPCs legitimately serve a slightly stale head. A negative lag is noise,
    // not a signal — clamp it, but do not pretend the cursor is unknown.
    expect(v.blockLag).to.equal(0);
  });

  it("carries the confirmation depth beside blockLag, so a healthy lag can be told from a backlog", async () => {
    const { collectVitals } = load();
    const deps = { ...OK_DEPS(), confirmationBlocks: 10 };

    const v = await collectVitals(deps);

    // Head 45714325 less cursor 45714300 = 25 blocks behind, of which 10 are the depth.
    expect(v.blockLag).to.equal(25);
    expect(v.confirmationBlocks).to.equal(10);
  });

  it("reports the depth as unknown when it was not given, never as 0", async () => {
    const { collectVitals } = load();

    const v = await collectVitals(OK_DEPS());

    expect(v.confirmationBlocks).to.equal(null);
  });
});
