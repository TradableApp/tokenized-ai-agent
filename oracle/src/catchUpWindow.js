"use strict";

/**
 * How far back a starting oracle scans: the escrow's refund window, and no further.
 *
 * A prompt or regeneration older than the window can be refunded by its user (`processRefund`),
 * and a refunded one is finalized on the agent, which the oracle checks before it spends anything
 * on it (`isJobFinalized` in the prompt and regeneration handlers). So the catch-up covers the
 * window and a stored cursor older than it is moved up to the window's first block. A branch or
 * a metadata update is paid for when it is sent and holds no escrow, so one older than the window
 * that the oracle had not reached is not answered and is not refunded either; the start-up
 * warning names the blocks skipped.
 *
 * The window is a time. How many blocks it spans is measured from the chain at start-up, so the
 * same code holds on chains with different block times.
 *
 * Kept out of aiAgentOracle.js so the decisions can be tested without booting the oracle.
 */

const { describeError } = require("./errorDescription");

// Mirrors EVMAIAgentEscrow.REFUND_TIMEOUT (1 hours), and SapphireAIAgentEscrow's. A change there
// is a change here.
const REFUND_WINDOW_MS = 60 * 60 * 1000;

// How many blocks back the block time is measured over. Timestamps are whole seconds, so a
// longer span is a finer measurement: 1,000 blocks of 200 ms are 200 s, read to within 1 s.
const BLOCK_TIME_SAMPLE_BLOCKS = 1000;

// The block time assumed when it cannot be measured: the shortest of the chains the oracle runs
// on (Base Sepolia, measured at 200 ms). A shorter block time means more blocks for the same
// hour, so on any slower chain the fallback looks back further than the window, never less. A
// longer scan costs log queries; a shorter one could leave a prompt inside the window unanswered.
const FALLBACK_BLOCK_TIME_MS = 200;

/**
 * The chain's average block time in milliseconds, from the timestamps of the head and of a block
 * up to BLOCK_TIME_SAMPLE_BLOCKS before it; null when it cannot be measured (a block that cannot
 * be read, timestamps that do not move forward, a chain with no earlier block).
 *
 * @param {{ getBlock: (n: number) => Promise<{ timestamp: number } | null>, head: number }} options
 * @returns {Promise<number | null>}
 */
async function measureBlockTimeMs({ getBlock, head }) {
  try {
    return await blockTimeOrNull({ getBlock, head });
  } catch {
    return null;
  }
}

/** measureBlockTimeMs, but a block read that fails throws, so the caller can say why. */
async function blockTimeOrNull({ getBlock, head }) {
  const earlier = Math.max(0, head - BLOCK_TIME_SAMPLE_BLOCKS);
  const blocks = head - earlier;
  if (!(blocks > 0)) return null;

  const [last, first] = await Promise.all([getBlock(head), getBlock(earlier)]);
  const seconds = Number(last?.timestamp) - Number(first?.timestamp);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;

  return (seconds * 1000) / blocks;
}

/**
 * How many blocks the refund window spans at the head, rounded up so it is never shorter than
 * the window. Never throws: a measurement that fails uses FALLBACK_BLOCK_TIME_MS, and says so.
 *
 * @param {{
 *   getBlock: (n: number) => Promise<{ timestamp: number } | null>,
 *   head: number,
 *   log?: { warn: Function },
 * }} options
 * @returns {Promise<number>}
 */
async function refundWindowBlocks({ getBlock, head, log = console }) {
  let blockTimeMs = null;
  let failure = null;
  try {
    blockTimeMs = await blockTimeOrNull({ getBlock, head });
  } catch (error) {
    failure = error;
  }

  if (blockTimeMs === null) {
    const blocks = Math.ceil(REFUND_WINDOW_MS / FALLBACK_BLOCK_TIME_MS);
    const why = failure ? `: ${describeError(failure)}` : "";
    log.warn(
      `[CatchUp] Could not measure the block time${why}. Assuming ${FALLBACK_BLOCK_TIME_MS} ms blocks: the one-hour refund window is ${blocks} blocks.`,
    );
    return blocks;
  }

  return Math.ceil(REFUND_WINDOW_MS / blockTimeMs);
}

/**
 * The first block to scan, and how many blocks after a stored cursor are skipped to reach it.
 * A cursor inside the window resumes at the next block; one older than the window resumes at
 * the window's first block; with no cursor the scan starts there too.
 *
 * @param {{ cursor: number | null, windowStart: number }} options
 * @returns {{ fromBlock: number, skippedBlocks: number }}
 */
function resumeFrom({ cursor, windowStart }) {
  if (cursor === null) return { fromBlock: windowStart, skippedBlocks: 0 };

  const next = cursor + 1;
  if (next >= windowStart) return { fromBlock: next, skippedBlocks: 0 };

  return { fromBlock: windowStart, skippedBlocks: windowStart - next };
}

module.exports = {
  BLOCK_TIME_SAMPLE_BLOCKS,
  FALLBACK_BLOCK_TIME_MS,
  REFUND_WINDOW_MS,
  measureBlockTimeMs,
  refundWindowBlocks,
  resumeFrom,
};
