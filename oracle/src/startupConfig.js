/**
 * Refuses to start on a configuration that cannot possibly work, naming the variable.
 *
 * WHY BOOT AND NOT FIRST USE. Two failures on base-testnet motivated this, and both were
 * knowable before the oracle accepted a single event:
 *
 *   AI_AGENT_CONTRACT_ADDRESS left at its placeholder. `new ethers.Contract(addr, abi, runner)`
 *   does NOT reject a bad address — it constructs happily and defers resolution, treating
 *   anything not address-shaped as an ENS name. The first call then fails with "contract runner
 *   does not support name resolution", which names no variable, no file and no value, and reads
 *   like a provider bug rather than a typo in a compose file.
 *
 *   AUTONOMYS_API_KEY / IRYS_PAYMENT_PRIVATE_KEY are read lazily inside the storage layer at
 *   upload time. A missing one therefore fails AFTER the prompt has been decrypted, answered and
 *   charged for on-chain — the user is debited and there is no MessageFile. That is the
 *   expensive shape: config mistakes should cost a restart, never a user's money.
 *
 * Everything is reported in one pass. A guard that surfaces one variable per restart turns a
 * five-variable misconfiguration into five deploy cycles, and in a TEE each cycle is an image
 * build, an on-chain update and a restart.
 */

const { confirmationBlocksProblem } = require("./confirmationDepth");
const { SUPPORTED_NETWORKS } = require("./contractUtility");
const { keyModeFor } = require("./oracleKeys");
const { parseRpcBatchMaxCount } = require("./oracleProvider");
const { DEFAULT_POLL_BACKOFF_CAP_MS, DEFAULT_POLL_INTERVAL_MS } = require("./pollBackoff");
const { REQUIRED_BASE_KEYS, CERT_KEY_PAIRS } = require("./postgresBootstrap");
const { streamConfigProblems } = require("./stream/streamConfig");
const { storageMode, SUPPORTED_STORAGE_PROVIDERS } = require("./storage/storageMode");

/**
 * Thrown when the process must not continue. Typed so callers can distinguish it from bugs.
 * Each problem names the setting and never its value: a value pasted into the wrong setting can
 * be a key or an address that carries one, and this message is printed to the TEE's log.
 */
class ConfigError extends Error {
  constructor(problems) {
    super(
      `Refusing to start — ${problems.length} configuration problem(s):\n` +
        problems.map((p) => `  - ${p}`).join("\n"),
    );
    this.name = "ConfigError";
    this.problems = problems;
  }
}

/** Values that exist but say nothing. A quoted empty string in a compose file is the usual shape. */
function isBlank(value) {
  return typeof value !== "string" || !value.trim();
}

/**
 * Placeholders shipped in the example env files. These are the values most likely to reach a
 * real deployment, because they look filled in.
 */
const PLACEHOLDER = /^0x(your|example|replace|todo)/i;

/**
 * The non-hex placeholder style `.env.oracle.example` uses for credentials, e.g.
 * `your_funding_wallet_private_key_here`, `your_actual_api_key_from_ai3_storage`.
 *
 * These are non-empty, so a blank check waves them through — and copying the example without
 * filling it in is the single most likely way to reach production with a bad credential. Since
 * these are read at upload time, that lands as an auth failure AFTER the user has paid, which is
 * this module's whole reason for existing.
 */
const PLAIN_PLACEHOLDER = /^(your|example|replace|todo|changeme|xxx)(?:[_-]|$)/i;

/** True when the value is absent, empty, or still an example-file placeholder. */
function isMissingOrPlaceholder(value) {
  return isBlank(value) || PLAIN_PLACEHOLDER.test(value.trim());
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * A 32-byte hex private key. Checked for the same reason as the address: a mnemonic, a UUID or a
 * truncated key otherwise reaches `new ethers.Wallet(...)` and fails there — and that happens at
 * MODULE LOAD in aiAgentOracle.js, so without validating here the caller sees an ethers stack
 * trace instead of a named variable. See the note on where this guard must be invoked.
 *
 * THE `0x` PREFIX IS OPTIONAL, because ethers accepts a bare 64-hex key and the deployed
 * base-testnet env uses exactly that form. Requiring the prefix made this guard reject a
 * configuration that works — caught during pre-deploy checks, one step before it would have
 * refused to boot the TEE. A guard that blocks a valid config is worse than no guard: it is an
 * outage of its own making, and it is how guards get deleted rather than fixed.
 *
 * The rule stays "validate exactly what the consumer accepts" — the same rule that made this
 * check test the RAW value rather than a trimmed copy. Here it cuts the other way: looser, not
 * stricter. Verified against ethers directly, not assumed.
 */
const PRIVATE_KEY_HEX = /^(?:0x)?[0-9a-fA-F]{64}$/;

/**
 * Which credentials a storage mode needs. The mode is read by `storage/storageMode.js`, the same
 * function `storage/storage.js::initializeStorage` branches on, so the two cannot drift apart.
 *
 * That function has two early returns before any credential is touched — `USE_MOCK_STORAGE` and
 * `USE_LOCAL_IPFS` — handled by the caller, then a three-way branch:
 *
 *   "irys"                   → Irys ONLY          → IRYS_PAYMENT_PRIVATE_KEY
 *   "autonomys-only"         → Autonomys ONLY     → AUTONOMYS_API_KEY (Irys is never started)
 *   unset or empty           → Irys AND Autonomys → both credentials
 *
 * Unset is the normal case, not an error: `.env.oracle.example` ships `STORAGE_PROVIDER=` empty
 * — both are initialised so old Arweave data stays readable while new writes go to Autonomys.
 * Any other value (`null` here) is refused by the caller, and its credentials are checked as for
 * unset, the stricter requirement, so every problem is still reported in one pass.
 *
 * A first version of this guard invented a three-key provider map and demanded only the matching
 * credential. It let a deployment with NO storage credentials at all start cleanly — the exact
 * failure this module exists to prevent, since the credentials are read at upload time and would
 * therefore have failed after the user had paid.
 *
 * @param {string|null} mode what `storageMode` read
 * @returns {string[]} env var names that must be present
 */
function requiredStorageCredentials(mode) {
  if (mode === "irys") return ["IRYS_PAYMENT_PRIVATE_KEY"];
  if (mode === "autonomys-only") return ["AUTONOMYS_API_KEY"];
  return ["IRYS_PAYMENT_PRIVATE_KEY", "AUTONOMYS_API_KEY"];
}

// How far a typed name may be from a supported one and still be taken for a slip.
const MAX_SLIP = 2;

/** Letters added, dropped or changed to turn `a` into `b`, or MAX_SLIP + 1 when it is more. */
function slipsBetween(a, b) {
  if (Math.abs(a.length - b.length) > MAX_SLIP || a.length > 64) return MAX_SLIP + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const changed = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(Math.min(previous[j] + 1, current[j - 1] + 1, changed));
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * The one supported name `value` is a slip away from (at most MAX_SLIP letters added, dropped or
 * changed, case aside), or null. A refusal can then point at the name that was meant without
 * printing the value, which may be a key pasted into the wrong setting.
 *
 * @param {string} value
 * @param {readonly string[]} names
 * @returns {string | null}
 */
function closestSupported(value, names) {
  const typed = value.trim().toLowerCase();
  const near = names.filter((name) => {
    const slips = slipsBetween(typed, name.toLowerCase());
    return slips > 0 && slips <= MAX_SLIP;
  });
  return near.length === 1 ? near[0] : null;
}

const didYouMean = (name) => (name ? ` (did you mean "${name}"?)` : "");

/** Required regardless of network, storage provider, or mode. */
const ALWAYS_REQUIRED = ["NETWORK_NAME", "AI_AGENT_CONTRACT_ADDRESS"];

/**
 * Validates the oracle's configuration, or throws naming every problem found.
 *
 * @param {Record<string, string | undefined>} [env] defaults to `process.env`
 * @throws {ConfigError}
 */
function validateConfig(env = process.env) {
  const problems = [];

  for (const name of ALWAYS_REQUIRED) {
    if (isBlank(env[name])) problems.push(`${name} is missing or empty`);
  }

  // A typo'd network name is the same class of bug as the placeholder address: accepted here,
  // rejected somewhere downstream. contractUtility does already throw a readable error for it,
  // but one at a time and at module load — so it costs a restart per typo instead of joining the
  // single report. The list is IMPORTED rather than restated so the two cannot drift.
  const network = env.NETWORK_NAME;
  // Raw, like the key and the address: everything after this reads the name as written, so a
  // padded name accepted here would be a different network there.
  if (!isBlank(network) && network !== network.trim()) {
    problems.push("NETWORK_NAME has spaces around it");
  } else if (!isBlank(network) && !SUPPORTED_NETWORKS.includes(network.trim())) {
    problems.push(
      `NETWORK_NAME is not a supported network${didYouMean(closestSupported(network, SUPPORTED_NETWORKS))}` +
        ` — expected one of: ${SUPPORTED_NETWORKS.join(", ")}`,
    );
  }

  // Shape-check the key for the same reason as the address, and with the same "only if present"
  // rule so one mistake never produces two problems.
  //
  // TESTED RAW, NOT TRIMMED — deliberately, and this is the whole point of the check.
  // `contractUtility.initializeOracle` passes `process.env.PRIVATE_KEY` straight into
  // `new ethers.Wallet(privateKey, provider)` with no trim of its own. Validating a trimmed copy
  // would therefore approve " 0x59c6…" — a leading space from a compose-file quoting mistake —
  // and hand ethers a value it rejects, producing exactly the opaque error this guard exists to
  // replace. The guard must validate the bytes the consumer actually receives.
  const privateKey = env.PRIVATE_KEY;
  // Where the oracle's own key comes from depends on the network alone (see oracleKeys.js).
  // On a local network it is PRIVATE_KEY. Everywhere else it is made inside the TEE, and a
  // PRIVATE_KEY in the secrets would be a copy of a key held outside it: nothing would read
  // it, and nothing would say it was there. So it stops the boot until it is removed.
  const keyIsOperators = !isBlank(network) && keyModeFor(network.trim()) === "env";
  if (keyIsOperators && isBlank(privateKey)) {
    problems.push("PRIVATE_KEY is missing or empty");
  } else if (!keyIsOperators && !isBlank(network) && !isBlank(privateKey)) {
    problems.push(
      "PRIVATE_KEY is set, but on this network the oracle takes its keys from the ROFL key " +
        "service; remove the secret",
    );
  } else if (!isBlank(privateKey)) {
    // Placeholder FIRST, same as the address. Both are "you forgot to fill this in", and telling
    // an operator their copied example value "is not a 32-byte hex key" describes the symptom
    // while hiding the cause — they read it as a formatting problem and go looking for the wrong
    // thing.
    if (PLAIN_PLACEHOLDER.test(privateKey.trim())) {
      problems.push(
        `PRIVATE_KEY is still the example-file placeholder — replace it ` +
          `with a real 32-byte hex private key`,
      );
    } else if (!PRIVATE_KEY_HEX.test(privateKey)) {
      problems.push(
        "PRIVATE_KEY is not a 32-byte hex key (0x + 64 hex characters, no surrounding " +
          "whitespace) — ethers rejects it at Wallet construction, which happens at module load " +
          "and so cannot name the variable",
      );
    }
  }

  // Only shape-check the address once we know something is there — otherwise a missing value
  // would produce two problems for one mistake, which makes the report harder to act on.
  // Raw, for the same reason as the key above: `new ethers.Contract(contractAddress, …)` receives
  // process.env verbatim, so a padded value must fail HERE rather than downstream. The
  // placeholder check trims only to keep its message readable, never to decide validity.
  const address = env.AI_AGENT_CONTRACT_ADDRESS;
  if (!isBlank(address)) {
    if (PLACEHOLDER.test(address.trim())) {
      problems.push(
        `AI_AGENT_CONTRACT_ADDRESS is still the placeholder — ethers would ` +
          `accept this and fail later with "contract runner does not support name resolution"`,
      );
    } else if (!ADDRESS.test(address)) {
      problems.push(
        `AI_AGENT_CONTRACT_ADDRESS is not a valid address (0x + 40 hex characters, ` +
          `no surrounding whitespace) — ethers treats a non-address as an ENS name and fails ` +
          `asynchronously on first call`,
      );
    }
  }

  // Postgres is MANDATORY for the ElizaOS agent runtime, and this is the only place that
  // can enforce it. The wiring in aiAgentOracle.js cannot: it runs inside initializeEliza,
  // which the prompt path re-enters behind the ElizaOS→ChainGPT failover, so a throw there
  // is caught and silently downgrades every answer to the fallback provider instead of
  // stopping the process.
  //
  // What the missing config actually costs: plugin-sql falls through to PGLite, the
  // programmatic boot skips its server-level migration, and the runtime dies ~30s later on
  // `relation "agents" does not exist` while every service registration times out — far from
  // the variable that caused it. ADR-0001 chose managed Postgres and rejected PGLite as
  // brittle; this is that decision enforced rather than assumed.
  const agentDb = env.POSTGRES_AGENT_DATABASE;
  // A directly-supplied POSTGRES_URL is the legacy alternative, and initializeEliza still
  // implements it: it migrates against that url and derives its expectDatabase guard from the
  // url's own path. Rejecting it here would make that branch unreachable through index.js —
  // a guard contradicting a path the same change documents as supported. What matters is that
  // SOME Postgres is named; PGLite is what must be impossible.
  //
  // Runtime only: rofl-preflight.sh requires POSTGRES_AGENT_DATABASE as a plaintext compose
  // value and does not accept a url in its place, because an injected secret is invisible to
  // a build-time reader of the compose. A legacy-path config starts but cannot be bundled.
  // Placeholder-checked rather than merely blank-checked, like every other credential here: a
  // guard whose purpose is catching config copied but never filled must not exempt one key.
  const legacyUrl = env.POSTGRES_URL;
  // Branched on the NAME first, because that is the order the runtime resolves them in:
  // wireAgentDbForPluginSql bootstraps against POSTGRES_AGENT_DATABASE the moment it is
  // non-blank and only leaves the url to initializeEliza when it is not. A guard that let a
  // url excuse a bad name would approve a configuration the runtime resolves differently.
  if (!isBlank(agentDb)) {
    // Same shape as the address check above, and for the same reason: a placeholder is one
    // mistake, an incomplete connection is another, and reporting both for a single edit makes
    // the report harder to act on. A placeholder name is not "unset with a hint" — it is a
    // live connection attempt against a database that does not exist.
    if (PLAIN_PLACEHOLDER.test(agentDb.trim())) {
      problems.push(
        `POSTGRES_AGENT_DATABASE is still the placeholder — plugin-sql ` +
          `would be pointed at a database nobody created, and the boot fails on connect`,
      );
    } else {
      // The lists come from postgresBootstrap so this cannot approve a configuration that
      // module would then reject.
      const missing = REQUIRED_BASE_KEYS.filter((key) => isBlank(env[key]));
      for (const [inlineKey, pathKey] of CERT_KEY_PAIRS) {
        if (isBlank(env[inlineKey]) && isBlank(env[pathKey]))
          missing.push(`${inlineKey} (or ${pathKey})`);
      }
      if (missing.length > 0) {
        problems.push(
          `POSTGRES_AGENT_DATABASE is set but the Postgres connection ` +
            `config is incomplete — missing: ${missing.join(", ")}. A database name alone is not ` +
            `enough to connect, and the oracle will not fall back`,
        );
      }
    }
  } else if (isMissingOrPlaceholder(legacyUrl)) {
    problems.push(
      "POSTGRES_AGENT_DATABASE is missing or empty — the oracle needs a dedicated Postgres " +
        'agent database (e.g. "oracle_agent"), or a POSTGRES_URL naming one directly. There is ' +
        "no working fallback: plugin-sql would use PGLite, whose schema is never created on " +
        'this boot path, and the runtime would die on `relation "agents" does not exist` about ' +
        "thirty seconds in",
    );
  } else {
    // Legacy path: the connection config above is bootstrapped from the url itself, so the
    // per-key checks do not apply. initializeEliza warns about the missing isolation at boot.
  }

  const isDeployedNetwork =
    !isBlank(network) && SUPPORTED_NETWORKS.includes(network) && !keyIsOperators;
  if (isDeployedNetwork) problems.push(...mockSettingProblems(env));

  // Both of storage.js's early returns, mirrored. Mock storage never touches a credential
  // (localnet e2e runs with none configured), and LOCAL_IPFS mode returns before Irys or
  // Autonomys is initialised — so demanding credentials there would make the guard refuse a
  // configuration storage.js handles perfectly well. Missing that second branch is what made the
  // "derived from the real branch" claim above overstated.
  const usesRemoteStorage = env.USE_MOCK_STORAGE !== "true" && isBlank(env.LOCAL_IPFS_API_URL);
  if (usesRemoteStorage) {
    const mode = storageMode(env);
    // Only a value this module knows is named; anything else is described, not quoted.
    let describe = "STORAGE_PROVIDER is unset";
    if (mode === "irys") describe = 'STORAGE_PROVIDER is "irys"';
    else if (mode === "autonomys-only") {
      describe = 'STORAGE_PROVIDER is "autonomys-only" (IRYS_PAYMENT_PRIVATE_KEY is not used)';
    } else if (mode === null) {
      const typed = env.STORAGE_PROVIDER.trim().toLowerCase();
      describe = "STORAGE_PROVIDER is not a supported value";
      problems.push(
        `${describe}${didYouMean(closestSupported(typed, SUPPORTED_STORAGE_PROVIDERS))} — set ` +
          `${SUPPORTED_STORAGE_PROVIDERS.join(" or ")}, or leave it unset for Irys and Autonomys`,
      );
    }
    for (const credential of requiredStorageCredentials(mode)) {
      if (isMissingOrPlaceholder(env[credential])) {
        const state = isBlank(env[credential])
          ? "is missing or empty"
          : "is still the example-file placeholder";
        problems.push(
          `${credential} ${state}, but ${describe} — this is read at upload time, so it would ` +
            `fail AFTER the user has paid for the answer`,
        );
      }
    }
  }

  validatePayloadMirror(env, problems);
  validatePollSettings(env, problems);
  // The live reasoning stream's STREAM_* settings: all optional, each named and never printed
  // when it cannot work. The rules live with the server (stream/streamConfig.js).
  problems.push(...streamConfigProblems(env));

  // The agent's market data comes through a tool server that needs this key. Without it the
  // server still starts and lists its tools, and then fails every call, so the gap shows only in
  // the answers. A local network runs without market data and is not asked for it.
  // A network whose key is the operator's own is a local one.
  if (!isBlank(network) && !keyIsOperators && isMissingOrPlaceholder(env.COINGECKO_API_KEY)) {
    // The value is not printed: a real key pasted with a placeholder's prefix would be in the log.
    const state = isBlank(env.COINGECKO_API_KEY)
      ? "is missing or empty"
      : "is still the example-file placeholder";
    problems.push(`COINGECKO_API_KEY ${state}`);
  }

  if (problems.length) throw new ConfigError(problems);
}

/**
 * The settings that make the oracle stand in for its model or its storage, each read as its
 * consumer reads it (aiAgentOracle.js, storage/storage.js). They exist for a local network and
 * its e2e runs. A deployed network's keys come from the ROFL key service and its users pay real
 * fees, so there they would charge for a mock answer, or for a file the dApp cannot fetch.
 */
const MOCK_SETTINGS = [
  {
    name: "MOCK_AI",
    isOn: (env) => env.MOCK_AI === "true",
    effect: "every answer would be a mock answer, paid for by the user",
  },
  {
    name: "USE_MOCK_STORAGE",
    isOn: (env) => env.USE_MOCK_STORAGE === "true",
    effect: "files would be kept in memory only and lost, after the user has paid",
  },
  {
    name: "LOCAL_IPFS_API_URL",
    isOn: (env) => Boolean(env.LOCAL_IPFS_API_URL),
    effect: "files would go to a local IPFS node the dApp cannot fetch from",
  },
];

/** One problem per mock setting that is on, by name, never with its value. */
function mockSettingProblems(env) {
  return MOCK_SETTINGS.filter((setting) => setting.isOn(env)).map(
    ({ name, effect }) =>
      `${name} is set, but NETWORK_NAME is a deployed network (a testnet is one) — ${effect}; remove it`,
  );
}

/**
 * The poll loop's numbers, and the most calls in one RPC request (oracleProvider.js).
 * Each is optional, but a set value that is not a positive whole number used to be replaced by the
 * default without a word (`POLL_INTERVAL_MS=3s` ran at the default),
 * and a cap below the interval is only discovered when the loop is built, after the catch-up
 * has already run. Both are knowable here.
 */
function validatePollSettings(env, problems) {
  const read = (name, fallback) => {
    if (isBlank(env[name])) return fallback;
    const value = env[name].trim();
    if (/^\d+$/.test(value) && Number(value) > 0) return Number(value);
    problems.push(`${name} is not a positive whole number`);

    return null;
  };

  read("EVENT_BATCH_SIZE", null);
  // Its rule is the provider's own, shared with the scripts that read it (oracleProvider.js).
  if (parseRpcBatchMaxCount(env.RPC_BATCH_MAX_COUNT) === null) {
    problems.push("RPC_BATCH_MAX_COUNT is not a positive whole number");
  }
  const intervalMs = read("POLL_INTERVAL_MS", DEFAULT_POLL_INTERVAL_MS);
  const capMs = read("POLL_BACKOFF_CAP_MS", DEFAULT_POLL_BACKOFF_CAP_MS);
  if (intervalMs !== null && capMs !== null && capMs < intervalMs) {
    const capIs = isBlank(env.POLL_BACKOFF_CAP_MS) ? `its default ${capMs}` : capMs;
    problems.push(
      `POLL_BACKOFF_CAP_MS (${capIs}) is below POLL_INTERVAL_MS (${intervalMs}) — the longest ` +
        `wait cannot be shorter than the normal one`,
    );
  }

  // 0 is a valid depth, so it is not one of the positive numbers above (confirmationDepth.js).
  const depthProblem = confirmationBlocksProblem(env.EVENT_CONFIRMATION_BLOCKS);
  if (depthProblem) problems.push(depthProblem);
}

/**
 * The write-through payload mirror (storage/mirror.js) is OPTIONAL — an unset bucket disables
 * it — but half-configured is the worst state: the oracle would boot, answer, then fail every
 * mirror write in the background (one alert, then counters), while the dApp quietly falls back
 * to the flaky gateway the mirror exists to shield it from. Boot-time-knowable, so refuse here.
 *
 * A key with no bucket is deliberately NOT a problem: that is just "mirror off" with a secret
 * still provisioned, which is how a deployment looks between `rofl:set` and the Terraform apply.
 */
function validatePayloadMirror(env, problems) {
  if (isBlank(env.PAYLOAD_MIRROR_BUCKET)) return;

  const rawKey = env.PAYLOAD_MIRROR_SA_KEY;
  if (isBlank(rawKey)) {
    problems.push(
      "PAYLOAD_MIRROR_SA_KEY is missing or empty, but PAYLOAD_MIRROR_BUCKET is set — every " +
        "payload mirror write would fail in the background. Set the service-account JSON key " +
        "(single line) or unset the bucket to run without the mirror",
    );

    return;
  }

  let key;
  try {
    key = JSON.parse(rawKey);
  } catch {
    problems.push(
      "PAYLOAD_MIRROR_SA_KEY is not valid JSON — it must be the service-account key file " +
        "compacted to a single line (jq -c . key.json), not a bare PEM",
    );

    return;
  }

  if (!key || isBlank(key.client_email) || isBlank(key.private_key)) {
    problems.push(
      "PAYLOAD_MIRROR_SA_KEY is JSON but lacks client_email and/or private_key — it must be a " +
        "Google service-account key file",
    );
  }
}

module.exports = { validateConfig, ConfigError };
