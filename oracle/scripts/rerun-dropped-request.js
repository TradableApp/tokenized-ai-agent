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
 *  3. reads the oracle's record of applied branches and metadata updates, and queues nothing
 *     when the request is already done (a branch: its own record says it was submitted) or a
 *     later update of the same conversation was applied (a rename or delete);
 *  4. otherwise puts a pointer to the event in the oracle's retry queue (the oracle_state tables
 *     in the oracle's own database), or puts it back there when it had run out of retries.
 *
 * Within a minute the oracle's retry pass reads the event from the chain again, checks again that
 * it is this agent's event of that kind at that position and that it was not done already, and
 * handles it. It then sends one "RESOLVED:" notice saying whether anything was done. Nothing
 * else reaches the oracle from here: the row is only a pointer, and the contracts stay the only
 * source of work.
 *
 * Usage (from oracle/; the settings come from the environment only):
 *   ENV_FILE=<the oracle's env file> node scripts/rerun-dropped-request.js --tx <hash> --log <n> --dry-run
 *   ENV_FILE=<the oracle's env file> node scripts/rerun-dropped-request.js --tx <hash> --log <n>
 *
 * Settings: NETWORK_NAME, that network's RPC setting (BASE_MAINNET_RPC, BASE_SEPOLIA_TESTNET_RPC
 * or BASE_LOCALNET_RPC), AI_AGENT_CONTRACT_ADDRESS, and the oracle's own database: either
 * POSTGRES_AGENT_DATABASE with the POSTGRES_* settings the oracle connects with, or POSTGRES_URL
 * naming that database. No setting's value is printed, and an error is printed as its
 * description (no address of a service).
 *
 * Exit codes: 0 = done (queued, or nothing to do and said so); 1 = a read or write failed;
 * 2 = refused (bad arguments, missing settings, or not an event this remedy is for).
 */

const { ethers } = require("ethers");

const { DIRECT_FEE_EVENTS, conversationIdOf } = require("../src/droppedRequestAlert");
const { RPC_SETTING_NAMES, SAPPHIRE_NETWORKS } = require("../src/contractUtility");
const { describeError } = require("../src/errorDescription");
const { isLaterPosition } = require("../src/oracleState/store");
const { branchRecordKey, isBranchRecorded } = require("../src/oracleState/branchRecord");

/** A request this script will not act on, or a run it cannot start; said in plain words. */
class RerunRefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = "RerunRefusedError";
  }
}

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WHOLE_NUMBER = /^(0|[1-9][0-9]*)$/;

const USAGE =
  "Usage: node scripts/rerun-dropped-request.js --tx <transaction hash> --log <log index> [--dry-run]";

/**
 * @param {string[]} argv The arguments after the script's name.
 * @returns {{ transactionHash: string, logIndex: number, dryRun: boolean }}
 */
function parseArgs(argv) {
  let transactionHash;
  let logIndex;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--tx" && i + 1 < argv.length) {
      transactionHash = argv[++i];
    } else if (arg === "--log" && i + 1 < argv.length) {
      logIndex = argv[++i];
    } else {
      throw new RerunRefusedError(`Unexpected argument. ${USAGE}`);
    }
  }
  if (typeof transactionHash !== "string" || !TX_HASH.test(transactionHash)) {
    throw new RerunRefusedError(`--tx must be a transaction hash (0x and 64 hex digits). ${USAGE}`);
  }
  if (
    typeof logIndex !== "string" ||
    !WHOLE_NUMBER.test(logIndex) ||
    !Number.isSafeInteger(Number(logIndex))
  ) {
    throw new RerunRefusedError(`--log must be a whole number. ${USAGE}`);
  }
  return { transactionHash: transactionHash.toLowerCase(), logIndex: Number(logIndex), dryRun };
}

function present(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * What the script needs, read from `env`. A missing or malformed setting is refused by its name,
 * never its value.
 *
 * @returns {{ networkName: string, rpcUrl: string, agentAddress: string,
 *   postgresUrl?: string, agentDatabase?: string }}
 */
function settingsFromEnv(env) {
  const networkName = env.NETWORK_NAME;
  if (!present(networkName) || !Object.hasOwn(RPC_SETTING_NAMES, networkName)) {
    throw new RerunRefusedError("NETWORK_NAME is missing or is not a network the oracle runs on.");
  }
  if (SAPPHIRE_NETWORKS.has(networkName)) {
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
  const settings = {
    networkName,
    rpcUrl: env[rpcSetting],
    agentAddress: agentAddress.trim(),
  };
  if (present(env.POSTGRES_AGENT_DATABASE)) {
    return { ...settings, agentDatabase: env.POSTGRES_AGENT_DATABASE.trim() };
  }
  if (present(env.POSTGRES_URL)) {
    return { ...settings, postgresUrl: env.POSTGRES_URL };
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

  // The oracle's record of what it applied, read by the same rules as the oracle
  // (isAppliedBranch and isSupersededMetadataUpdate in aiAgentOracle.js).
  const position = { blockNumber, logIndex };
  if (eventName === "BranchRequested") {
    const newConversation = parsed.args[3].toString();
    const own = await store.lastMetadataUpdate(branchRecordKey(newConversation));
    const plain = await store.lastMetadataUpdate(newConversation);
    if (isBranchRecorded({ own, plain, position })) return { ...result, outcome: "already-done" };
  } else {
    const applied = await store.lastMetadataUpdate(conversationId);
    if (applied && !isLaterPosition(position, applied)) {
      const replaced = isLaterPosition(applied, position);
      return { ...result, outcome: replaced ? "superseded" : "already-done" };
    }
  }

  if (dryRun) return { ...result, outcome: "would-queue" };

  const outcome = await store.requeueForRerun({
    transactionHash,
    logIndex,
    eventName,
    blockNumber,
  });
  return { ...result, outcome };
}

const OUTCOME_TEXT = Object.freeze({
  queued: "queued. The oracle's retry pass handles it within a minute and sends a RESOLVED notice.",
  requeued:
    "queued again after it had run out of retries. The oracle's retry pass handles it within a minute and sends a RESOLVED notice.",
  "already-queued": "already waiting in the retry queue; nothing was changed.",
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

/** 2 for a refusal, 1 for anything else (a read or write that failed). */
function exitCodeFor(error) {
  return error instanceof RerunRefusedError ? 2 : 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // Loads ENV_FILE as the oracle does, and learns the secret parts of the configured addresses so
  // that describeError removes them.
  const { loadContractArtifact } = require("../src/contractUtility");
  const { bootstrapPostgresFromEnv } = require("../src/postgresBootstrap");
  const { CHAIN_IDS } = require("../src/oracleKeys");
  const { createStateStore } = require("../src/oracleState/runtime");

  const settings = settingsFromEnv(process.env);
  const knownChainId = CHAIN_IDS[settings.networkName];
  const provider = new ethers.JsonRpcProvider(
    settings.rpcUrl,
    knownChainId === undefined ? undefined : knownChainId,
    knownChainId === undefined ? undefined : { staticNetwork: true },
  );
  const chainId = knownChainId ?? Number((await provider.getNetwork()).chainId);
  const agentInterface = new ethers.Interface(loadContractArtifact("EVMAIAgent").abi);
  const postgresUrl =
    settings.postgresUrl ??
    bootstrapPostgresFromEnv({ database: settings.agentDatabase, writeEnv: false });
  const { store } = createStateStore({
    postgresUrl,
    chainId,
    contractAddress: settings.agentAddress,
  });

  const result = await rerunDroppedRequest({
    ...args,
    provider,
    agentAddress: settings.agentAddress,
    agentInterface,
    store,
  });
  console.log(formatOutcome(result));
}

if (require.main === module) {
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(describeError(error));
      process.exit(exitCodeFor(error));
    },
  );
}

module.exports = {
  RerunRefusedError,
  exitCodeFor,
  formatOutcome,
  parseArgs,
  rerunDroppedRequest,
  settingsFromEnv,
};
