#!/usr/bin/env node
"use strict";

/**
 * Ask the oracle to run a dropped branch, rename or delete again.
 *
 * A branch, a rename and a delete are paid straight to the treasury when they are requested, so
 * when the oracle gives one up (it raises "CRITICAL: Paid branch dropped" or "CRITICAL: Paid
 * rename or delete dropped") no timeout refunds it. This script is the operator's way to have it
 * done after the cause is fixed: docs/BASE_TESTNET_DEPLOY_RUNBOOK.md, "A dropped branch, rename
 * or delete".
 *
 * The operator names only the event: its transaction hash and log index, both in the alert. The
 * script:
 *  1. reads that transaction's receipt from the chain and takes the log at that index;
 *  2. refuses unless the log was emitted by this agent and decodes as a BranchRequested or a
 *     MetadataUpdateRequested (the event name and block come from the chain, never from the
 *     command line);
 *  3. reads the oracle's record of applied branches and metadata updates, by the oracle's own
 *     rules (oracleState/branchRecord.js), and queues nothing when the request is already done
 *     or a later update of the same conversation was applied (a rename or delete). A branch the
 *     records do not show done is looked up on the chain: its ConversationBranched event means
 *     done. The lookup is bounded (MAX_BRANCH_LOOKUP_CALLS); over it the script cannot tell and
 *     refuses, unless the operator checked by hand and gives --branch-not-submitted, whose word
 *     the queued row carries. The flag is refused wherever the code can check itself;
 *  4. otherwise puts a pointer to the event in the oracle's retry queue (the oracle_state tables
 *     in the oracle's own database), or puts it back there when it had run out of retries. A
 *     pointer already waiting is marked, so its outcome is told too.
 *
 * The oracle's retry pass, when it next runs and the row is due, reads the event from the chain
 * again, checks again that it is this agent's event of that kind at that exact position and that
 * it was not done already, and handles it. It then sends one "RESOLVED:" notice saying whether
 * anything was done. If it fails, a notice says so at its first failure, and an alert when the
 * oracle gives it up. Nothing else reaches the oracle from here: the row is only a pointer, and
 * the contracts stay the only source of work.
 *
 * Usage (from oracle/; the settings come from the environment only):
 *   ENV_FILE=<the oracle's env file> node scripts/rerun-dropped-request.js --tx <hash> --log <n> --dry-run
 *   ENV_FILE=<the oracle's env file> node scripts/rerun-dropped-request.js --tx <hash> --log <n>
 *   ... --branch-not-submitted   (a branch over the lookup's bound, after the check by hand)
 *
 * ENV_FILE is required and must name a file that can be read. Before it reads the event, the
 * script prints the network, its chain id, the agent address and the database's name. Any client
 * certificate or key the POSTGRES_* settings give inline is written to a fresh directory of this
 * run, readable by the owner only, and removed when the run ends, also on SIGINT, SIGTERM or
 * SIGHUP.
 *
 * Settings: NETWORK_NAME, that network's RPC setting (BASE_MAINNET_RPC, BASE_SEPOLIA_TESTNET_RPC
 * or BASE_LOCALNET_RPC), AI_AGENT_CONTRACT_ADDRESS, and the oracle's own database: either
 * POSTGRES_AGENT_DATABASE with the POSTGRES_* settings the oracle connects with, or POSTGRES_URL
 * naming that database. EVENT_BATCH_SIZE, when set, bounds the block range of one log query, as
 * for the oracle, and RPC_BATCH_MAX_COUNT the calls in one RPC request (default 1). No secret, host
 * or connection string is printed, and an error is printed as its description (no address of a
 * service).
 *
 * Exit codes: 0 = done (queued, or nothing to do and said so); 1 = a read or write failed (of the
 * chain or of the database); 2 = refused (bad arguments, missing or unusable settings, or not an
 * event this remedy is for).
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("ethers");

const {
  BYTES32_HEX,
  DIRECT_FEE_EVENTS,
  conversationIdOf,
  withinTime,
} = require("../src/droppedRequestAlert");
// Requiring contractUtility loads ENV_FILE and then .env.oracle into process.env, as the oracle
// does, and learns the secret parts of the configured addresses, so that describeError removes
// them. That happens here, when this file is loaded.
const {
  RPC_SETTING_NAMES,
  isSapphireNetwork,
  loadContractArtifact,
} = require("../src/contractUtility");
const { describeError } = require("../src/errorDescription");
const { rpcBatchMaxCount } = require("../src/oracleProvider");
const {
  confirmationBlocksProblem,
  resolveConfirmationDepth,
} = require("../src/confirmationDepth");
const {
  BranchLookupTooLongError,
  anyLogInRange,
  branchStanding,
  metadataStanding,
  settledLookupEnd,
} = require("../src/oracleState/branchRecord");
const { CERT_KEY_PAIRS, REQUIRED_BASE_KEYS } = require("../src/postgresBootstrap");

/** A request this script will not act on, or a run it cannot start; said in plain words. */
class RerunRefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = "RerunRefusedError";
  }
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WHOLE_NUMBER = /^(0|[1-9][0-9]*)$/;

const USAGE =
  "Usage: ENV_FILE=<the oracle's env file> node scripts/rerun-dropped-request.js --tx <transaction hash> --log <log index> [--dry-run] [--branch-not-submitted]";

/**
 * @param {string[]} argv The arguments after the script's name.
 * @returns {{ transactionHash: string, logIndex: number, dryRun: boolean,
 *   branchNotSubmitted: boolean }}
 */
function parseArgs(argv) {
  let transactionHash;
  let logIndex;
  let dryRun = false;
  let branchNotSubmitted = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--branch-not-submitted") {
      branchNotSubmitted = true;
    } else if (arg === "--tx" && i + 1 < argv.length) {
      transactionHash = argv[++i];
    } else if (arg === "--log" && i + 1 < argv.length) {
      logIndex = argv[++i];
    } else {
      throw new RerunRefusedError(`Unexpected argument. ${USAGE}`);
    }
  }
  if (typeof transactionHash !== "string" || !BYTES32_HEX.test(transactionHash)) {
    throw new RerunRefusedError(`--tx must be a transaction hash (0x and 64 hex digits). ${USAGE}`);
  }
  if (
    typeof logIndex !== "string" ||
    !WHOLE_NUMBER.test(logIndex) ||
    !Number.isSafeInteger(Number(logIndex))
  ) {
    throw new RerunRefusedError(`--log must be a whole number. ${USAGE}`);
  }
  return {
    transactionHash: transactionHash.toLowerCase(),
    logIndex: Number(logIndex),
    dryRun,
    branchNotSubmitted,
  };
}

function present(value) {
  return typeof value === "string" && value.trim().length > 0;
}

// The oracle's own default for EVENT_BATCH_SIZE (aiAgentOracle.js).
const DEFAULT_EVENT_BATCH_SIZE = 2000;

function batchSizeFrom(value) {
  const size = Number(value);
  return Number.isInteger(size) && size > 0 ? size : DEFAULT_EVENT_BATCH_SIZE;
}

/**
 * The POSTGRES_* settings the oracle needs to connect, as postgresBootstrap.js names them, that
 * are missing from `env`.
 */
function missingPostgresSettings(env) {
  const missing = REQUIRED_BASE_KEYS.filter((key) => !present(env[key]));
  for (const [inlineKey, pathKey] of CERT_KEY_PAIRS) {
    if (!present(env[inlineKey]) && !present(env[pathKey]))
      missing.push(`${inlineKey} or ${pathKey}`);
  }
  return missing;
}

/**
 * What the script needs, read from `env`, each value trimmed. A missing or malformed setting is
 * refused by its name, never its value.
 *
 * @returns {{ networkName: string, rpcUrl: string, agentAddress: string, batchSize: number,
 *   rpcBatchMaxCount: number, confirmationBlocks: number, postgresUrl?: string,
 *   agentDatabase?: string }}
 */
function settingsFromEnv(env) {
  const networkName = env.NETWORK_NAME;
  if (!present(networkName) || !Object.hasOwn(RPC_SETTING_NAMES, networkName)) {
    throw new RerunRefusedError("NETWORK_NAME is missing or is not a network the oracle runs on.");
  }
  if (isSapphireNetwork(networkName)) {
    throw new RerunRefusedError(
      "NETWORK_NAME names a Sapphire network: this remedy is for the EVM agent only.",
    );
  }
  const rpcSetting = RPC_SETTING_NAMES[networkName];
  if (!present(env[rpcSetting])) {
    throw new RerunRefusedError(`${rpcSetting} is not set.`);
  }
  const agentAddress = env.AI_AGENT_CONTRACT_ADDRESS;
  if (!present(agentAddress) || !ADDRESS.test(agentAddress.trim())) {
    throw new RerunRefusedError("AI_AGENT_CONTRACT_ADDRESS is missing or is not an address.");
  }
  // The oracle's own depth for this network, read the oracle's way (confirmationDepth.js), so the
  // branch lookup reads the blocks the oracle would. A value the oracle refuses is refused here.
  const depthProblem = confirmationBlocksProblem(env.EVENT_CONFIRMATION_BLOCKS);
  if (depthProblem !== null) throw new RerunRefusedError(`${depthProblem}.`);
  const settings = {
    networkName,
    rpcUrl: env[rpcSetting].trim(),
    agentAddress: agentAddress.trim(),
    batchSize: batchSizeFrom(env.EVENT_BATCH_SIZE),
    rpcBatchMaxCount: rpcBatchMaxCount(env),
    confirmationBlocks: resolveConfirmationDepth({
      value: env.EVENT_CONFIRMATION_BLOCKS,
      networkName,
    }).blocks,
  };
  if (present(env.POSTGRES_AGENT_DATABASE)) {
    const missing = missingPostgresSettings(env);
    if (missing.length > 0) {
      throw new RerunRefusedError(
        `POSTGRES_AGENT_DATABASE is set, but these settings the oracle connects with are not: ${missing.join(", ")}.`,
      );
    }
    return { ...settings, agentDatabase: env.POSTGRES_AGENT_DATABASE.trim() };
  }
  if (present(env.POSTGRES_URL)) {
    return { ...settings, postgresUrl: env.POSTGRES_URL.trim() };
  }
  throw new RerunRefusedError(
    "No database is set: set POSTGRES_AGENT_DATABASE with the POSTGRES_* settings the oracle connects with, or POSTGRES_URL for the oracle's own database.",
  );
}

function decoded(agentInterface, log) {
  try {
    return agentInterface.parseLog({ topics: log.topics, data: log.data });
  } catch {
    return null;
  }
}

/**
 * Reads the event from the chain, checks it, and queues it unless it is done already.
 *
 * @returns {Promise<{ outcome: "queued"|"requeued"|"already-queued"|"already-done"|"superseded"|"would-queue",
 *   eventName: string, transactionHash: string, logIndex: number, blockNumber: number,
 *   conversationId: string }>}
 */
async function rerunDroppedRequest({
  transactionHash,
  logIndex,
  dryRun,
  provider,
  agentAddress,
  agentInterface,
  store,
  batchSize = DEFAULT_EVENT_BATCH_SIZE,
  // How far below the head the branch lookup reads; main passes the network's (settingsFromEnv).
  confirmationBlocks = 0,
  branchNotSubmitted = false,
  sleep,
}) {
  let receipt;
  try {
    receipt = await provider.getTransactionReceipt(transactionHash);
  } catch (error) {
    // Not a refusal: the read failed, so it says nothing about the request. Exit 1, run it again.
    throw new Error(`Could not read the transaction's receipt: ${describeError(error)}`);
  }
  if (!receipt) {
    throw new RerunRefusedError("The chain has no receipt for that transaction.");
  }
  if (Number(receipt.status) !== 1) {
    throw new RerunRefusedError("That transaction reverted, so it requested nothing.");
  }
  const log = (receipt.logs ?? []).find((entry) => entry.index === logIndex);
  if (!log) {
    throw new RerunRefusedError(`That transaction has no log at index ${logIndex}.`);
  }
  if (String(log.address).toLowerCase() !== agentAddress.toLowerCase()) {
    throw new RerunRefusedError("The log at that index was not emitted by this agent.");
  }
  const parsed = decoded(agentInterface, log);
  if (!parsed) {
    throw new RerunRefusedError(
      "The log at that index cannot be decoded with this build's ABI: run the script from a build whose ABI matches the agent.",
    );
  }
  if (!Object.hasOwn(DIRECT_FEE_EVENTS, parsed.name)) {
    throw new RerunRefusedError(
      `The log at that index is a ${parsed.name}, not a branch, rename or delete. A prompt or a regeneration is refunded by the escrow after its timeout.`,
    );
  }

  const eventName = parsed.name;
  if (branchNotSubmitted && eventName !== "BranchRequested") {
    throw new RerunRefusedError(
      `--branch-not-submitted is only for a branch. This is a ${eventName}; run again without it.`,
    );
  }
  const rawBlock = log.blockNumber ?? receipt.blockNumber;
  const blockNumber =
    typeof rawBlock === "bigint" && rawBlock <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(rawBlock)
      : rawBlock;
  // Compared with the oracle's records, so it must be exact.
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
    throw new RerunRefusedError(
      "The chain's answer has no usable block number for that log; check the RPC's response.",
    );
  }
  const conversationId = conversationIdOf(parsed.args);
  const result = { eventName, transactionHash, logIndex, blockNumber, conversationId };

  // The oracle's record of what it applied, read by the oracle's own rules
  // (oracleState/branchRecord.js).
  const position = { blockNumber, logIndex };
  let asserted = false;
  if (eventName === "BranchRequested") {
    const newConversation = parsed.args[3].toString();
    // A branch mined whose record was never written looks, to the records, like one never
    // submitted, so every branch the records do not show done is looked up on the chain.
    let done;
    try {
      ({ done } = await branchStanding({
        readRecord: (key) => store.lastMetadataUpdate(key),
        newConversationId: newConversation,
        position,
        askChainAlways: true,
        findBranchOnChain: (fromBlock) =>
          branchMinedSince({
            provider,
            agentAddress,
            agentInterface,
            newConversation,
            fromBlock,
            batchSize,
            confirmationBlocks,
            sleep,
          }),
      }));
    } catch (error) {
      if (!(error instanceof BranchLookupTooLongError)) throw error;
      // Cannot tell. Never taken as done or as not done: the operator checks by hand.
      if (!branchNotSubmitted) throw new RerunRefusedError(branchUnclearText(newConversation));
      asserted = true;
    }
    if (done) {
      if (branchNotSubmitted) {
        throw new RerunRefusedError(
          "--branch-not-submitted refused: this branch is already done; nothing was queued.",
        );
      }
      return { ...result, outcome: "already-done" };
    }
    if (branchNotSubmitted && !asserted) {
      throw new RerunRefusedError(
        "--branch-not-submitted refused: the chain was checked and has no ConversationBranched event for this branch, so the flag is not needed. Run again without it.",
      );
    }
  } else {
    const standing = metadataStanding(await store.lastMetadataUpdate(conversationId), position);
    if (standing) {
      return { ...result, outcome: standing === "superseded" ? "superseded" : "already-done" };
    }
  }

  if (dryRun) return { ...result, outcome: "would-queue" };

  const outcome = await store.requeueForRerun({
    transactionHash,
    logIndex,
    eventName,
    blockNumber,
    ...(asserted ? { branchNotSubmitted: true } : {}),
  });
  return { ...result, outcome };
}

/** What the operator is told when the range is too long to look up: check by hand, then the flag. */
function branchUnclearText(newConversation) {
  return [
    "Cannot tell whether this branch was already submitted: the blocks since the request are too many to check automatically. Nothing was queued.",
    `Look on a block explorer for this agent's ConversationBranched event whose new conversation id is ${newConversation}.`,
    "If it is there, the branch is done: do not run it again.",
    "If it is not, run this again with --branch-not-submitted.",
  ].join(" ");
}

/**
 * Is there a ConversationBranched event of this agent for the new conversation, from `fromBlock`
 * to the head? Read as the oracle reads it: only settled blocks, once every block up to the head
 * seen at the start is settled (settledLookupEnd), so a branch mined in the newest blocks is not
 * missed. A read that fails, or a head that stops moving meanwhile, is an Error (exit 1),
 * described with no address.
 */
async function branchMinedSince({
  provider,
  agentAddress,
  agentInterface,
  newConversation,
  fromBlock,
  batchSize,
  confirmationBlocks,
  sleep,
}) {
  try {
    const toBlock = await settledLookupEnd({
      getHead: () => provider.getBlockNumber(),
      confirmationBlocks,
      ...(sleep ? { sleep } : {}),
    });
    const topics = agentInterface.encodeFilterTopics("ConversationBranched", [
      null,
      BigInt(newConversation),
    ]);
    return await anyLogInRange({
      fromBlock,
      toBlock,
      batchSize,
      ...(sleep ? { sleep } : {}),
      readLogs: (from, to) =>
        provider.getLogs({ address: agentAddress, topics, fromBlock: from, toBlock: to }),
    });
  } catch (error) {
    if (error instanceof BranchLookupTooLongError) throw error;
    throw new Error(
      `Could not read the chain for the branch's ConversationBranched event: ${describeError(error)}`,
    );
  }
}

// What follows a row in the queue. No time is promised: the oracle handles it on its next retry
// pass once the row is due.
const WHAT_FOLLOWS =
  "A RESOLVED notice follows when the oracle has handled it, and an alert if it fails.";

const OUTCOME_TEXT = Object.freeze({
  queued: `queued. The oracle's retry pass handles it on its next run. ${WHAT_FOLLOWS}`,
  requeued: `queued again after it had run out of retries. The oracle's retry pass handles it on its next run. ${WHAT_FOLLOWS}`,
  "already-queued": `already waiting in the retry queue, and now marked as asked to run again. It keeps its own schedule, which can be hours away after several failed attempts. ${WHAT_FOLLOWS}`,
  "already-done": "already done; nothing was queued.",
  superseded:
    "a later update of this conversation was applied, so this one is not; nothing was queued. Refund it if the user asks.",
  "would-queue": "dry run: it would be queued; nothing was written.",
});

/** What the script prints: no setting, only the event and what was done. */
function formatOutcome({
  outcome,
  eventName,
  transactionHash,
  logIndex,
  blockNumber,
  conversationId,
}) {
  const kind = DIRECT_FEE_EVENTS[eventName]?.kind ?? eventName;
  const lines = [
    `Request: ${kind} (${eventName})`,
    `Transaction: ${transactionHash}`,
    `Log index: ${logIndex}`,
    `Block: ${blockNumber}`,
    `Conversation: ${conversationId}`,
    `Outcome: ${OUTCOME_TEXT[outcome] ?? outcome}`,
  ];
  return lines.join("\n");
}

/**
 * What the script acts on, printed before it reads anything: the network, its chain id, the agent
 * and the database's name. Never a host, a user, a password or a connection string.
 */
function formatTarget({ settings, chainId }) {
  return [
    `Network: ${settings.networkName} (chain id ${chainId})`,
    `Agent: ${settings.agentAddress}`,
    `Database: ${databaseNameOf(settings)}`,
  ].join("\n");
}

/** The database's name: POSTGRES_AGENT_DATABASE, or the path of POSTGRES_URL; else "unknown". */
function databaseNameOf({ agentDatabase, postgresUrl }) {
  if (typeof agentDatabase === "string" && agentDatabase !== "") return agentDatabase;
  try {
    const name = decodeURIComponent(new URL(postgresUrl).pathname.replace(/^\//, ""));
    return name !== "" && !name.includes("/") ? name : "unknown";
  } catch {
    return "unknown";
  }
}

/** 2 for a refusal, 1 for anything else (a read or write that failed). */
function exitCodeFor(error) {
  return error instanceof RerunRefusedError ? 2 : 1;
}

// How long the node is given to say its chain id, on a network with none known. ethers keeps
// asking a node that does not answer, so the wait is bounded here.
const NETWORK_TIMEOUT_MS = 15 * 1000;

/**
 * A fresh directory for the Postgres client certificates of this run: under the system temp
 * directory, readable by the owner only (mkdtemp makes it 0700; set again in case of a umask).
 */
function makeCertDir() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "senseai-rerun-certs-"));
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** Removes the run's certificate directory and what is in it. Never throws. */
function removeCertDir(dir) {
  if (typeof dir !== "string" || dir === "") return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Nothing more can be done here; the directory is the run's own and readable by the owner only.
  }
}

// The exit code a shell gives a process ended by each signal.
const EXIT_SIGNALS = Object.freeze({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 });

/**
 * Runs `cleanup` and exits when the process is asked to stop, so the certificate directory is
 * removed then too. Gives back a function that stops listening.
 */
function onExitSignal(cleanup) {
  const listeners = Object.entries(EXIT_SIGNALS).map(([signal, code]) => {
    const listener = () => {
      cleanup();
      process.exit(code);
    };
    process.once(signal, listener);
    return [signal, listener];
  });
  return () => {
    for (const [signal, listener] of listeners) process.off(signal, listener);
  };
}

function defaultDeps() {
  return {
    createProvider: (rpcUrl, chainId, batchMaxCount) =>
      chainId === undefined
        ? new ethers.JsonRpcProvider(rpcUrl, undefined, { batchMaxCount })
        : new ethers.JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true, batchMaxCount }),
    bootstrapPostgresFromEnv: (options) =>
      require("../src/postgresBootstrap").bootstrapPostgresFromEnv(options),
    createStateStore: (options) => require("../src/oracleState/runtime").createStateStore(options),
    loadContractArtifact,
    networkTimeoutMs: NETWORK_TIMEOUT_MS,
    // Whether the file can be opened for reading; its content is not read here.
    isReadableFile: (file) => {
      try {
        fs.accessSync(file, fs.constants.R_OK);
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    },
    sleep: undefined,
    makeCertDir,
    removeCertDir,
    onExitSignal,
  };
}

/**
 * The chain, the agent and the oracle's own state store, as the oracle reaches them: the store in
 * the database the oracle keeps its state in (POSTGRES_AGENT_DATABASE through the POSTGRES_*
 * settings, or POSTGRES_URL), scoped to the network's chain id and the agent's address.
 * `bootstrapPostgresFromEnv` reads process.env, so `env` is process.env outside tests.
 */
async function contextFromEnv(env, deps, onCertDir = () => {}) {
  // Without ENV_FILE the oracle's loader takes a default file from the repository, which may name
  // another network or database than the oracle's own. So the file is named, every time.
  const envFile = typeof env.ENV_FILE === "string" ? env.ENV_FILE.trim() : "";
  if (envFile === "" || !deps.isReadableFile(envFile)) {
    throw new RerunRefusedError(
      `ENV_FILE must name the oracle's env file, readable from here. ${USAGE}`,
    );
  }
  const { CHAIN_IDS } = require("../src/oracleKeys");
  const settings = settingsFromEnv(env);

  const knownChainId = CHAIN_IDS[settings.networkName];
  const provider = deps.createProvider(settings.rpcUrl, knownChainId, settings.rpcBatchMaxCount);
  let chainId = knownChainId;
  if (chainId === undefined) {
    let network;
    try {
      network = await withinTime(Promise.resolve(provider.getNetwork()), deps.networkTimeoutMs);
    } catch (error) {
      throw new Error(`Could not read the chain id from the node: ${describeError(error)}`);
    }
    chainId = Number(network.chainId);
  }

  let postgresUrl = settings.postgresUrl;
  if (postgresUrl === undefined) {
    // The helper writes an inline client key to a file. It goes in this run's own directory,
    // which main removes however the run ends.
    const certDir = deps.makeCertDir();
    onCertDir(certDir);
    try {
      postgresUrl = deps.bootstrapPostgresFromEnv({
        database: settings.agentDatabase,
        writeEnv: false,
        certDir,
      });
    } catch (error) {
      throw new RerunRefusedError(
        `The POSTGRES_* settings could not be used to connect: ${describeError(error)}`,
      );
    }
  }
  const { store } = deps.createStateStore({
    postgresUrl,
    chainId,
    contractAddress: settings.agentAddress,
  });

  return {
    settings,
    chainId,
    provider,
    store,
    agentInterface: new ethers.Interface(deps.loadContractArtifact("EVMAIAgent").abi),
  };
}

/**
 * Runs the script. Gives back its exit code and never throws; prints only the outcome, or an
 * error's description.
 */
async function main({
  argv = process.argv.slice(2),
  env = process.env,
  deps = defaultDeps(),
  out = console.log,
  err = console.error,
} = {}) {
  let certDir;
  const removeOwnCertDir = () => {
    if (certDir !== undefined) deps.removeCertDir(certDir);
  };
  const stopListening = deps.onExitSignal(removeOwnCertDir);
  try {
    const args = parseArgs(argv);
    const { settings, chainId, provider, store, agentInterface } = await contextFromEnv(
      env,
      deps,
      (dir) => {
        certDir = dir;
      },
    );
    out(formatTarget({ settings, chainId }));
    const result = await rerunDroppedRequest({
      ...args,
      provider,
      agentAddress: settings.agentAddress,
      agentInterface,
      store,
      batchSize: settings.batchSize,
      confirmationBlocks: settings.confirmationBlocks,
      sleep: deps.sleep,
    });
    out(formatOutcome(result));
    return 0;
  } catch (error) {
    err(describeError(error));
    return exitCodeFor(error);
  } finally {
    removeOwnCertDir();
    stopListening();
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code));
}

module.exports = {
  RerunRefusedError,
  contextFromEnv,
  defaultDeps,
  exitCodeFor,
  formatOutcome,
  main,
  makeCertDir,
  parseArgs,
  removeCertDir,
  rerunDroppedRequest,
  settingsFromEnv,
};
