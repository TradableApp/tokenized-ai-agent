/**
 * Smoke configuration: per-environment default tables plus the SMOKE_* overrides.
 *
 * One script serves Base Sepolia and Base mainnet, so the per-chain facts live in a table keyed
 * by SMOKE_ENV, and every explicit SMOKE_* variable wins over the table. No table carries a pair's
 * addresses or the oracle's key: a pair is deployed fresh, and a committed default would point a
 * funded wallet at the old one. Each table names its RPC and chain id, and the resolver fails once,
 * listing every missing SMOKE_* variable BY NAME. No value — RPC URLs carry API keys and private
 * keys are private — ever appears in an error message.
 */

const { DEFAULT_RPC_BATCH_MAX_COUNT } = require("../../src/oracleProvider");

const SMOKE_ENVS = Object.freeze({
  // Addresses and the oracle's key come from SMOKE_ESCROW_ADDRESS / SMOKE_AGENT_ADDRESS /
  // SMOKE_TOKEN_ADDRESS / SMOKE_ORACLE_PUBLIC_KEY on every network.
  "base-testnet": Object.freeze({
    rpcUrl: "https://sepolia.base.org",
    chainId: 84532,
  }),
  "base-mainnet": Object.freeze({
    rpcUrl: "https://mainnet.base.org",
    chainId: 8453,
  }),
});

const DEFAULT_PROMPT = "What is the latest news on Bitcoin?";
const DEFAULT_METRICS_FILE = "smoke-metrics.json";

/** Which SMOKE_* variable fills each table slot, so a missing one is reported by name. */
const REQUIRED = [
  ["escrow", "SMOKE_ESCROW_ADDRESS"],
  ["agent", "SMOKE_AGENT_ADDRESS"],
  ["token", "SMOKE_TOKEN_ADDRESS"],
  ["oraclePublicKey", "SMOKE_ORACLE_PUBLIC_KEY"],
];

const pick = (env, name, fallback) => {
  const v = env[name];
  return v !== undefined && v !== "" ? v : fallback;
};

function resolvePrivateKeys(env) {
  const list = env.SMOKE_PRIVATE_KEYS
    ? env.SMOKE_PRIVATE_KEYS.split(",")
        .map((k) => k.trim())
        .filter(Boolean)
    : [];
  if (list.length) return list;
  if (env.SMOKE_PRIVATE_KEY) return [env.SMOKE_PRIVATE_KEY.trim()];
  throw new Error(
    "SMOKE_PRIVATE_KEY is required (or SMOKE_PRIVATE_KEYS, a comma-separated list, for SMOKE_BURST)",
  );
}

function resolveBurst(env, keyCount) {
  if (env.SMOKE_BURST === undefined || env.SMOKE_BURST === "") return 1;
  // No value in the message: a misplaced paste into the wrong variable must not reach the logs.
  if (!/^[1-9]\d*$/.test(env.SMOKE_BURST))
    throw new Error("SMOKE_BURST must be a positive integer (1, 2, 3 …)");
  const burst = Number(env.SMOKE_BURST);
  if (burst > keyCount)
    throw new Error(
      `SMOKE_BURST=${burst} needs ${burst} private keys in SMOKE_PRIVATE_KEYS (one account per ` +
        `concurrent prompt — the escrow serialises a single user's prompts), got ${keyCount} key(s)`,
    );
  return burst;
}

/**
 * The asset the answer must actually be about — the check that catches a fluent, well-sourced
 * answer on the wrong subject, which structure alone never can.
 *
 * ABSENT AND EMPTY MEAN DIFFERENT THINGS, because in a compose file they are different things:
 * `SMOKE_ASSET=` is an empty string in process.env, not an absent key, while `# SMOKE_ASSET=` is
 * absent. An operator adding the former to switch the check off would, under a plain `||`, get
 * "Bitcoin" back — the variable would look set and do nothing. A custom SMOKE_PROMPT with no
 * SMOKE_ASSET means we cannot know what to assert, so the check is skipped rather than failing a
 * correct answer to the question that was actually asked.
 */
function resolveAsset(env) {
  if ("SMOKE_ASSET" in env) return env.SMOKE_ASSET.trim() || undefined;
  return env.SMOKE_PROMPT ? undefined : "Bitcoin";
}

const isTruthy = (v) => ["1", "true", "yes"].includes(String(v ?? "").toLowerCase());

/**
 * Milliseconds from the environment. `Number("abc")` is NaN, and NaN is silent in every place
 * these are used — a NaN deadline never arrives, a NaN setTimeout fires at once — so a value that
 * is not a positive number fails here, by variable name only.
 */
function parseMs(env, name, fallback) {
  const raw = pick(env, name, undefined);
  if (raw === undefined) return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v) || v <= 0)
    throw new Error(`${name} must be a positive number of milliseconds`);
  return v;
}

/**
 * Whole milliseconds, optionally allowing zero. A restart check budgets minutes, so a fractional
 * or exponent form ("2e5") is refused by name rather than silently read as something else.
 */
function parseWholeMs(env, name, fallback, { allowZero = false } = {}) {
  const raw = pick(env, name, undefined);
  if (raw === undefined) return fallback;
  const v = Number(raw);
  const floor = allowZero ? 0 : 1;
  if (!/^\d+$/.test(String(raw).trim()) || !Number.isInteger(v) || v < floor)
    throw new Error(
      allowZero
        ? `${name} must be a whole number of milliseconds (0 disables it)`
        : `${name} must be a positive whole number of milliseconds`,
    );
  return v;
}

/**
 * Blocks per eth_getLogs request. Providers cap this per call — Alchemy's free tier at 10, the
 * public Base Sepolia node at a few hundred — and a request over the cap is refused outright, so
 * the default is the smallest cap among the endpoints a run day may be handed. Same NaN reasoning
 * as parseMs, and whole blocks only.
 */
function parseBlocks(env, name, fallback) {
  const raw = pick(env, name, undefined);
  if (raw === undefined) return fallback;
  const v = Number(raw);
  if (!Number.isInteger(v) || v <= 0)
    throw new Error(`${name} must be a positive whole number of blocks`);
  return v;
}

/**
 * The most calls in one RPC request: the oracle's own setting, name and default, since both are
 * usually pointed at the same provider (oracleProvider.js says why there is a cap).
 */
function parseRpcBatchMaxCount(env) {
  const raw = pick(env, "RPC_BATCH_MAX_COUNT", undefined);
  if (raw === undefined) return DEFAULT_RPC_BATCH_MAX_COUNT;
  const v = Number(raw);
  if (!Number.isInteger(v) || v <= 0)
    throw new Error("RPC_BATCH_MAX_COUNT must be a positive whole number of calls");
  return v;
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @returns {{
 *   envName: string, rpcUrl: string, rpcBatchMaxCount: number, chainId: number,
 *   escrow: string, agent: string, token: string, oraclePublicKey: string,
 *   privateKeys: string[], burst: number, injection: boolean,
 *   prompt: string, asset: string | undefined, metricsFile: string,
 *   timeoutMs: number, pollMs: number, fetchTimeoutMs: number, logsBlockRange: number,
 *   storageGatewayUrl: string | undefined, settleMs: number, submittedFile: string | undefined,
 * }}
 */
function resolveSmokeConfig(env = process.env) {
  const envName = pick(env, "SMOKE_ENV", "base-testnet");
  const table = SMOKE_ENVS[envName];
  if (!table)
    throw new Error(
      `unknown SMOKE_ENV '${envName}' — known environments: ${Object.keys(SMOKE_ENVS).join(", ")}`,
    );

  const resolved = {
    escrow: pick(env, "SMOKE_ESCROW_ADDRESS", table.escrow),
    agent: pick(env, "SMOKE_AGENT_ADDRESS", table.agent),
    token: pick(env, "SMOKE_TOKEN_ADDRESS", table.token),
    oraclePublicKey: pick(env, "SMOKE_ORACLE_PUBLIC_KEY", table.oraclePublicKey),
  };
  const missing = REQUIRED.filter(([slot]) => !resolved[slot]).map(([, name]) => name);
  if (missing.length)
    throw new Error(
      `SMOKE_ENV=${envName} has no committed defaults for: ${missing.join(", ")} — set them explicitly`,
    );

  const privateKeys = resolvePrivateKeys(env);

  return {
    envName,
    rpcUrl: pick(env, "SMOKE_RPC_URL", table.rpcUrl),
    rpcBatchMaxCount: parseRpcBatchMaxCount(env),
    chainId: Number(pick(env, "SMOKE_CHAIN_ID", table.chainId)),
    ...resolved,
    privateKeys,
    burst: resolveBurst(env, privateKeys.length),
    injection: isTruthy(env.SMOKE_INJECTION),
    prompt: pick(env, "SMOKE_PROMPT", DEFAULT_PROMPT),
    asset: resolveAsset(env),
    metricsFile: pick(env, "SMOKE_METRICS_FILE", DEFAULT_METRICS_FILE),
    timeoutMs: parseWholeMs(env, "SMOKE_TIMEOUT_MS", 300_000),
    pollMs: parseMs(env, "SMOKE_POLL_MS", 6_000),
    fetchTimeoutMs: parseMs(env, "SMOKE_FETCH_TIMEOUT_MS", 30_000),
    logsBlockRange: parseBlocks(env, "SMOKE_LOGS_BLOCK_RANGE", 10),
    storageGatewayUrl: pick(env, "SMOKE_STORAGE_GATEWAY_URL", undefined),
    settleMs: parseWholeMs(env, "SMOKE_SETTLE_MS", 0, { allowZero: true }),
    submittedFile: pick(env, "SMOKE_SUBMITTED_FILE", undefined),
  };
}

module.exports = { SMOKE_ENVS, resolveSmokeConfig, DEFAULT_PROMPT };
