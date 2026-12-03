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

// About 2 s of chain on each deployed network, one ordinary lag of a backend behind a load
// balancer: Base produces a block every 2 s, Base Sepolia every 200 ms (10 x 0.2 s = 2 s),
// Sapphire about every 6 s (one block is the least). The local networks mine a block only when a
// transaction arrives, so a depth there would leave the newest block unread until the next
// transaction, and the oracle's own answer is that transaction: 0.
const DEFAULT_CONFIRMATION_BLOCKS = Object.freeze({
  base: 1,
  baseSepolia: 10,
  sapphire: 1,
  "sapphire-testnet": 1,
  "base-localnet": 0,
  "sapphire-localnet": 0,
});

// A network not in the table gets the largest deployed-network default, never 0.
const UNKNOWN_NETWORK_CONFIRMATION_BLOCKS = Math.max(...Object.values(DEFAULT_CONFIRMATION_BLOCKS));

// 300 blocks of Sapphire's ~6 s is ~30 min, half the escrow's one-hour refund window; on Base,
// 10 min. A deeper setting would leave most prompts to the refund, so it stops start-up.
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
 * The depth to use: the setting when it is set and usable, otherwise the network's default.
 * Start-up validation (startupConfig.js) has already refused a set value that is not usable.
 */
function confirmationBlocksFromEnv(env = process.env) {
  const value = env[SETTING];
  if (!isBlank(value) && confirmationBlocksProblem(value) === null) {
    return Number(String(value).trim());
  }

  return defaultConfirmationBlocks(env.NETWORK_NAME);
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
  defaultConfirmationBlocks,
  settledHead,
};
