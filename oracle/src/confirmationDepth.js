"use strict";

/**
 * How many blocks below the chain head the oracle stops reading: the confirmation depth.
 *
 * The head and a log query can be answered by different backends behind one RPC URL. A backend
 * that has not yet seen a block answers a log query for it with an empty list, not an error, so a
 * scan that went up to the head could save its cursor past a block it was never shown. The poll
 * loop and the start-up scan therefore read, and save their cursor, only up to the settled head,
 * `head - depth`. A backend at most `depth` blocks behind the one that answered the head has every
 * block it is asked for; one further behind is not covered by this.
 *
 * The cost is the time the depth spans: each event is read that much later.
 *
 * Kept out of aiAgentOracle.js so start-up validation and the oracle read the setting one way.
 */

const SETTING = "EVENT_CONFIRMATION_BLOCKS";

// Both Base networks hold back about 2 s of chain. Both make a block every 200 ms (Base Sepolia
// measured earlier; Base mainnet measured on 2026-12-16 on two public endpoints, 50,000 blocks
// in 10,000 s), so 2 s is 10 blocks. That covers a backend up to 2 s behind the one that answered
// the head, an ordinary lag behind a load balancer, and a reorg that replaces no more than the
// newest 2 s of blocks. A deeper reorg can put an event in a block behind the cursor, where it
// is never read: a prompt then waits for its one-hour refund, and a branch, rename or delete,
// whose fee is already paid, is not done. The cost is the same 2 s before each answer starts.
// (Base mainnet used to hold back 1 block, on the belief that it made a block every 2 s; at
// 200 ms that was 0.2 s.)
// Sapphire makes a block about every 6 s, so its default is one block, the least, about 6 s.
// The local networks mine a block only when a transaction arrives, so a depth there would leave
// the newest block unread until the next transaction, and the oracle's own answer is that
// transaction: 0.
const DEFAULT_CONFIRMATION_BLOCKS = Object.freeze({
  base: 10,
  baseSepolia: 10,
  sapphire: 1,
  "sapphire-testnet": 1,
  "base-localnet": 0,
  "sapphire-localnet": 0,
});

// A network not in the table gets the largest deployed-network default, never 0.
const UNKNOWN_NETWORK_CONFIRMATION_BLOCKS = Math.max(...Object.values(DEFAULT_CONFIRMATION_BLOCKS));

// 300 blocks of Sapphire's ~6 s is ~30 min, half the escrow's one-hour refund window; on the
// Base networks (200 ms blocks), 60 s. A deeper setting would leave most prompts to the refund,
// so it stops start-up. A branch lookup waits the depth in time too (settledLookupEnd), holding
// a work slot meanwhile: at the cap, up to 60 s on Base and about 30 min on Sapphire.
const MAX_CONFIRMATION_BLOCKS = 300;

/** The depth a network holds back when EVENT_CONFIRMATION_BLOCKS is not set. */
function defaultConfirmationBlocks(networkName) {
  return Object.hasOwn(DEFAULT_CONFIRMATION_BLOCKS, networkName)
    ? DEFAULT_CONFIRMATION_BLOCKS[networkName]
    : UNKNOWN_NETWORK_CONFIRMATION_BLOCKS;
}

function isBlank(value) {
  return value === undefined || value === null || String(value).trim() === "";
}

/**
 * Why a set value cannot be used, or null when it can (blank included). Names the setting and
 * never repeats the value: an address or a key pasted into the wrong setting is not printed.
 */
function confirmationBlocksProblem(value) {
  if (isBlank(value)) return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return `${SETTING} is not a whole number of 0 or more`;
  if (Number(text) > MAX_CONFIRMATION_BLOCKS) {
    return `${SETTING} is above the most allowed (${MAX_CONFIRMATION_BLOCKS} blocks)`;
  }

  return null;
}

/**
 * The depth to use and where it came from: the setting when it is set, otherwise the network's
 * default. A set value that cannot be used throws, naming the setting and not the value, rather
 * than falling back to the default: start-up validation (startupConfig.js) refuses it first, and
 * this holds for a caller that did not run it.
 *
 * @param {{ value: string | undefined, networkName: string | undefined }} options
 * @returns {{ blocks: number, fromSetting: boolean }}
 */
function resolveConfirmationDepth({ value, networkName }) {
  if (isBlank(value)) {
    return { blocks: defaultConfirmationBlocks(networkName), fromSetting: false };
  }
  const problem = confirmationBlocksProblem(value);
  if (problem !== null) throw new Error(problem);

  return { blocks: Number(String(value).trim()), fromSetting: true };
}

/** The depth to use, from the environment (see resolveConfirmationDepth). */
function confirmationBlocksFromEnv(env = process.env) {
  return resolveConfirmationDepth({ value: env[SETTING], networkName: env.NETWORK_NAME }).blocks;
}

/**
 * The one log line that says which depth is in force and why, so the heartbeat's blockLag, which
 * is at least the depth while healthy, can be read against it. Names a network only from the
 * table, never a value it was handed.
 */
function confirmationDepthLine({ blocks, fromSetting }, networkName) {
  const unit = blocks === 1 ? "block" : "blocks";
  let source = SETTING;
  if (!fromSetting) {
    source = Object.hasOwn(DEFAULT_CONFIRMATION_BLOCKS, networkName)
      ? `default for ${networkName}`
      : "default for an unlisted network";
  }

  return `[Poll] Confirmation depth: ${blocks} ${unit} (${source})`;
}

// The networks whose chain makes a block only when a transaction arrives.
const MINED_ON_DEMAND = new Set(["base-localnet", "sapphire-localnet"]);

/**
 * Whether the network makes a block only when a transaction arrives. There a depth above 0
 * leaves the newest blocks unread until another transaction, so the poll loop says so once.
 */
function isMinedOnDemand(networkName) {
  return MINED_ON_DEMAND.has(networkName);
}

/** The newest block the oracle reads: the head less the depth, never below block 0. */
function settledHead(head, confirmationBlocks) {
  return Math.max(0, head - confirmationBlocks);
}

module.exports = {
  DEFAULT_CONFIRMATION_BLOCKS,
  MAX_CONFIRMATION_BLOCKS,
  confirmationBlocksFromEnv,
  confirmationBlocksProblem,
  confirmationDepthLine,
  defaultConfirmationBlocks,
  isMinedOnDemand,
  resolveConfirmationDepth,
  settledHead,
};
