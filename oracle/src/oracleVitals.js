const os = require("node:os");

/**
 * Vitals snapshot for the oracle heartbeat (CU-86d438hwt).
 *
 * WHY THIS EXISTS. `daily_activity` could already say the oracle ANSWERED, but not that it is
 * ALIVE: a silent oracle and a healthy-but-idle one both produce zero answer rows, and
 * `oasis rofl machine logs` surfaces warn/error only, so a healthy oracle was indistinguishable
 * from a dead one. These vitals are the payload of the heartbeat that closes that gap.
 *
 * THE INVARIANT: no PROBE can throw out of here.
 *
 * Stated precisely, because "this never throws" would be a lie — the `process`/`os` reads below
 * are deliberately outside `safe()`, and in principle they can throw. Every probe that touches
 * the network, the filesystem or the database degrades to `null` INDEPENDENTLY; the in-process
 * reads do not, on the grounds that if `process.memoryUsage()` is failing, a null in a Slack
 * field is the least of it and silently nulling would hide a fault in the runtime itself.
 *
 * Why it matters: this feeds a background timer whose entire purpose is to prove liveness. An
 * exception escaping kills the beat, core sees staleness, and reports the oracle DEAD — a false
 * alarm manufactured by the monitoring, which is worse than none because it teaches you to
 * ignore the alert. The heartbeat loop wraps this call too, so even the in-process case cannot
 * stop the chain.
 *
 * Field names deliberately mirror core's `ProcessHealth` so the Slack block reads the same for
 * both bodies.
 */

/** Run one probe, converting any failure into `null`. The whole file's safety rests here. */
async function safe(fn) {
  try {
    const value = await fn();

    return value === undefined ? null : value;
  } catch {
    return null;
  }
}

function humaniseUptime(totalSeconds) {
  const s = Math.floor(totalSeconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);

  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;

  return `${m}m`;
}

const BYTES_PER_MB = 1024 * 1024;
const toMB = (bytes) => Math.round(bytes / BYTES_PER_MB);
/** wei -> ETH as a Number. Precision is fine for a dashboard figure; this is not accounting. */
const WEI_PER_ETH = 1e18;

/**
 * Free/total disk for `diskPath`.
 *
 * NOT keyed off PGLITE_DATA_DIR, which core's `storageStats` still uses: PGLite is not used
 * anywhere in this stack (only `@elizaos/plugin-sql`'s default fallback, which both bodies
 * avoid by configuring Postgres), so that variable is never set and the helper silently
 * measures the process cwd. The caller passes a real path instead.
 */
async function probeDisk(diskPath) {
  const { statfs } = require("node:fs/promises");
  const stats = await statfs(diskPath);
  const total = stats.blocks * stats.bsize;
  const free = stats.bavail * stats.bsize;

  return { diskTotalMB: toMB(total), diskFreeMB: toMB(free) };
}

/**
 * @param {object} deps - injected so every network/fs probe is substitutable in tests
 * @param {object} [deps.provider] - ethers provider (chain head + wallet balance)
 * @param {string} [deps.walletAddress] - the oracle signer that pays gas to submit answers
 * @param {object} [deps.queue] - the p-queue instance (`pending` / `size`)
 * @param {Function} [deps.getLastProcessedBlock] - returns the IN-MEMORY chain cursor.
 *   Deliberately not a file read: the poll loop rewrites oracle-state.json every few seconds
 *   with fs.writeFile, which truncates first, so a read landing in that window returns "" and
 *   the field silently blanks. Seen in production 2026-08-22 — beat 1 null, beat 2 fine.
 * @param {Function} [deps.countFailedJobs] - resolves how many failed jobs the oracle is carrying
 *   (waiting for a retry plus given up on); a throw is reported as unknown, never as 0
 * @param {Function} [deps.fetchAccountInfo] - Auto-Drive account info (upload/download credits)
 * @param {object} [deps.providerTally] - AI tier counters (`snapshot()`); see providerTally.js
 * @param {Function} [deps.mirrorSnapshot] - payload-mirror counters; see storage/mirror.js
 * @param {Function} [deps.observeToolServers] - tool servers' state and call counts; see
 *   elizaos/toolServerWatch.js
 * @param {Function} [deps.streamSnapshot] - live reasoning stream counts; see
 *   stream/answerStream.js
 * @param {string} [deps.diskPath] - a real path to measure
 * @param {number} [deps.confirmationBlocks] - the confirmation depth in force (see
 *   confirmationDepth.js): the poll loop stops that many blocks below the head, so a healthy
 *   blockLag is at least this
 * @returns {Promise<object>} vitals, every field either a value or null
 */
async function collectVitals(deps = {}) {
  const {
    provider,
    walletAddress,
    queue,
    getLastProcessedBlock,
    confirmationBlocks,
    countFailedJobs,
    fetchAccountInfo,
    providerTally,
    mirrorSnapshot,
    observeToolServers,
    streamSnapshot,
    diskPath,
  } = deps;

  // Process vitals come from `process`/`os` and cannot realistically fail. They are collected
  // OUTSIDE `safe()` on purpose: if these ever throw, the snapshot is meaningless anyway, and
  // silently nulling them would hide a genuine fault in the runtime itself.
  const mem = process.memoryUsage();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const [loadAvg1m, loadAvg5m, loadAvg15m] = os.loadavg();
  const uptimeSeconds = Math.floor(process.uptime());

  // Probes run concurrently — a slow RPC should not serialise behind a slow disk when the whole
  // snapshot is meant to be a cheap periodic sample.
  const [chainHead, walletBalanceWei, failedJobsCount, accountInfo, disk] = await Promise.all([
    safe(() => (provider ? provider.getBlockNumber() : null)),
    safe(() => (provider && walletAddress ? provider.getBalance(walletAddress) : null)),
    safe(() => (countFailedJobs ? countFailedJobs() : null)),
    safe(() => (fetchAccountInfo ? fetchAccountInfo() : null)),
    safe(() => (diskPath ? probeDisk(diskPath) : null)),
  ]);

  // Synchronous in-memory read — nothing to race. Still guarded, because the getter is supplied
  // by the caller and this collector's contract is that it NEVER throws: an exception escaping
  // here kills the beat, core sees staleness, and a healthy oracle gets reported dead.
  let cursor = null;
  try {
    if (typeof getLastProcessedBlock === "function") cursor = getLastProcessedBlock();
  } catch {
    cursor = null;
  }
  const lastProcessedBlock = typeof cursor === "number" ? cursor : null;

  // Null when EITHER side is unknown, rather than substituting 0 for the missing one. On a fresh
  // deploy the cursor is unwritten, and `chainHead - 0` reads as catastrophically behind — a
  // page-worthy number for a non-event. Clamped at 0 because a load-balanced RPC legitimately
  // serves a slightly stale head, making a small negative lag noise rather than signal.
  const blockLag =
    chainHead === null || lastProcessedBlock === null
      ? null
      : Math.max(0, chainHead - lastProcessedBlock);

  return {
    uptimeSeconds,
    uptimeHuman: humaniseUptime(uptimeSeconds),
    memoryRssMB: toMB(mem.rss),
    memoryHeapUsedMB: toMB(mem.heapUsed),
    memoryTotalMB: toMB(totalMem),
    memoryFreeMB: toMB(freeMem),
    memoryPctUsed: Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10,
    loadAvg1m: Math.round(loadAvg1m * 100) / 100,
    loadAvg5m: Math.round(loadAvg5m * 100) / 100,
    loadAvg15m: Math.round(loadAvg15m * 100) / 100,

    diskTotalMB: disk?.diskTotalMB ?? null,
    diskFreeMB: disk?.diskFreeMB ?? null,

    lastProcessedBlock,
    chainHead,
    blockLag,
    // Read blockLag against this: while healthy it is at least the depth, not 0.
    confirmationBlocks: Number.isInteger(confirmationBlocks) ? confirmationBlocks : null,

    walletBalanceEth: walletBalanceWei === null ? null : Number(walletBalanceWei) / WEI_PER_ETH,

    failedJobsCount: Number.isInteger(failedJobsCount) ? failedJobsCount : null,
    queuePending: typeof queue?.pending === "number" ? queue.pending : null,
    queueSize: typeof queue?.size === "number" ? queue.size : null,

    autoDriveUploadCredits:
      typeof accountInfo?.pendingUploadCredits === "number"
        ? accountInfo.pendingUploadCredits
        : null,
    autoDriveDownloadCredits:
      typeof accountInfo?.pendingDownloadCredits === "number"
        ? accountInfo.pendingDownloadCredits
        : null,

    // Cumulative per-tier answer counts. Core diffs consecutive beats to get the mix; a sudden
    // collapse of `elizaos` into `chaingpt` is the signature of the silent Gemini failover that
    // queryAIModel's comment warns about.
    providers: typeof providerTally?.snapshot === "function" ? providerTally.snapshot() : null,

    // Cumulative write-through mirror counters ({ mirrored, failed, skipped }). The mirror
    // alerts only on its FIRST failure per process; a climbing `failed` here is how the
    // hundredth one stays visible without a hundred alerts.
    payloadMirror: readSnapshot(mirrorSnapshot),

    // Each tool server's status, tool count and whether the agent can use it; cumulative call
    // counts ({ ok, failed, refused, unclear }); and `rejectedRuns`, the runs thrown away because
    // a tool step failed and nothing answered without it, by what went wrong. A server that is
    // not `usable`, or `failed` or `rejectedRuns.toolError` climbing while `ok` stands still,
    // means answers are being written without live market data.
    toolServers: readSnapshot(observeToolServers),

    // Cumulative live reasoning stream counts ({ framesBuilt, sinkFailures, server }), never an
    // id. `sinkFailures` climbing means frames are built and stored but not reaching viewers;
    // `server` is the stream server's stats (readers, refused sockets, failures, refused
    // frames and opens), null when no server runs.
    stream: readSnapshot(streamSnapshot),
  };
}

/** Synchronous caller-supplied getter, guarded like the chain cursor: this collector never throws. */
function readSnapshot(takeSnapshot) {
  if (typeof takeSnapshot !== "function") return null;
  try {
    const value = takeSnapshot();

    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

module.exports = { collectVitals };
