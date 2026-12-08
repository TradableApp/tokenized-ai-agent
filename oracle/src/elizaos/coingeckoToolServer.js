"use strict";

/**
 * How the oracle starts the CoinGecko tool server.
 *
 * The server is a dependency at one exact version, so it is in the lockfile and in the image, and
 * the oracle's own node runs its entry file from there. Nothing is fetched from a registry when
 * the oracle runs: what answers a tool call is the code that was reviewed and built.
 *
 * The version and the options matter beyond that:
 *
 * - This release offers fixed tools (a price, a market chart), each a read from CoinGecko. Later
 *   major releases replace them with one tool that runs code written by the model.
 * - This release has such a tool too, off unless asked for. It sends the model's code, and the
 *   CoinGecko key with it, to a third party to be run. Never pass an option that turns it on.
 * - The documentation search is on unless turned off. It sends text chosen by the model, which
 *   can carry a user's prompt, to a third party. It is turned off here.
 * - Unless told which tools to offer it offers all 49, and the framework's MCP plugin writes each
 *   tool's name and whole description into every prompt it composes: 131,108 characters, on every
 *   model call a user's prompt makes. It is told to offer only the tools below.
 */

// The package's main entry. Resolved once, at load: a missing dependency stops the oracle at
// start-up, not at the first market question.
const SERVER_ENTRY = require.resolve("@coingecko/coingecko-mcp");

/**
 * The tools the server offers, one line each, so one can be added or removed on its own.
 *
 * Each is a read from CoinGecko. A name the installed release does not have makes the server exit
 * before it offers any tool (the watch then raises its alert). With no tool named the server would
 * offer every tool, so an empty list, or a name that is not a plain tool name, is refused below
 * when this module loads, and the oracle stops at start-up. The test holds each name to the
 * installed package and the whole list's descriptions to a budget.
 *
 * Left out, with their reasons: on-chain and DEX tools (pools, tokens on a network, trades,
 * holders; nothing in the oracle's prompts or actions asks for them), exchanges, NFTs, public
 * treasuries, the full coin and platform lists and the supported currencies (whole lists, each a
 * large answer; `get_search` finds an id), OHLC, a single day's history and the chart by contract
 * address (the market chart covers a range), top gainers and losers, and token prices by contract
 * address (`get_coins_contract` gives a coin's market data from its address).
 */
const OFFERED_TOOLS = Object.freeze([
  // The current price of one or more coins by id, in any currency: the most asked question.
  "get_simple_price",
  // Coins ranked by market cap with price, volume and change: top-coins and market questions.
  "get_coins_markets",
  // One coin's page: market data (ATH, supply, change) and what the project is.
  "get_id_coins",
  // The same page found by a token's contract address, which users paste instead of a name.
  "get_coins_contract",
  // A coin's price, market cap and volume over a time range: history and trend questions.
  "get_range_coins_market_chart",
  // Finds a coin's id from its name or symbol, which the other tools take.
  "get_search",
  // The list of categories (AI, layer 2, meme...), whose ids `get_coins_markets` takes to rank a
  // category's coins.
  "get_list_coins_categories",
  // The coins, NFTs and categories trending on CoinGecko now: sentiment questions.
  "get_search_trending",
  // Total market cap, volume and dominance: questions about the market as a whole.
  "get_global",
]);

// A tool name as the package spells them: no space, no other option's syntax.
const TOOL_NAME = /^get_[a-z][a-z_]*$/;

/**
 * Refuses a list that would not name the tools offered: the server reads no `--tool` as "offer
 * every tool".
 *
 * @param {unknown} list
 */
function checkOfferedTools(list) {
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(
      "The CoinGecko tool list is empty or not a list: the server would offer every tool.",
    );
  }
  const bad = list.filter((name) => typeof name !== "string" || !TOOL_NAME.test(name));
  if (bad.length > 0) {
    throw new Error(
      `The CoinGecko tool list holds a value that is not a tool name (${bad.length} in all).`,
    );
  }
  if (new Set(list).size !== list.length) {
    throw new Error("The CoinGecko tool list names a tool more than once.");
  }
}

checkOfferedTools(OFFERED_TOOLS);

// The `=` is needed: with a space the server fails to start.
const SERVER_OPTIONS = ["--no-tools=docs", ...OFFERED_TOOLS.map((name) => `--tool=${name}`)];

/**
 * The launch settings for the framework's MCP plugin.
 *
 * The plugin starts the child with `env` below plus PATH, and the MCP library adds a few defaults
 * of its own (HOME, USER, SHELL and the like). Nothing else of the oracle's environment is passed.
 *
 * @param {Record<string, string | undefined>} env The oracle's environment. Only the CoinGecko
 *   key is read from it.
 * @returns {{ type: "stdio", command: string, args: string[], env: Record<string, string> }}
 */
function coingeckoToolServer(env) {
  const apiKey = env.COINGECKO_API_KEY || "";

  return {
    type: "stdio",
    command: process.execPath,
    args: [SERVER_ENTRY, ...SERVER_OPTIONS],
    env: {
      COINGECKO_PRO_API_KEY: apiKey,
      // The server picks its base address and header from this, so it follows the key.
      COINGECKO_ENVIRONMENT: apiKey ? "pro" : "demo",
    },
  };
}

module.exports = { coingeckoToolServer, OFFERED_TOOLS, checkOfferedTools };
