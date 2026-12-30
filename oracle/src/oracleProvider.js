"use strict";

const { ethers } = require("ethers");

const { describeError } = require("./errorDescription");

/**
 * The most calls ethers may put in one JSON-RPC request when RPC_BATCH_MAX_COUNT is unset: one, so
 * no batching. ethers' own default is 100, and calls made within about 10 ms of each other share a
 * request. A provider that limits batch size refuses the whole request once it holds too many, so
 * every call in it fails, and which calls meet in one request is a matter of timing.
 */
const DEFAULT_RPC_BATCH_MAX_COUNT = 1;

/**
 * The one rule for a value of RPC_BATCH_MAX_COUNT. Spaces around it aside, it is digits only, above
 * zero and small enough to be exact; unset, empty or blank is the default. Null for anything else.
 */
function parseRpcBatchMaxCount(value) {
  const text = String(value ?? "").trim();
  if (text === "") return DEFAULT_RPC_BATCH_MAX_COUNT;
  const count = Number(text);

  return /^\d+$/.test(text) && Number.isSafeInteger(count) && count > 0 ? count : null;
}

/**
 * RPC_BATCH_MAX_COUNT as a number for ethers' `batchMaxCount`. A value the rule does not accept
 * stops the oracle's start-up (startupConfig.js); here it gives the default.
 */
function rpcBatchMaxCount(env = process.env) {
  return parseRpcBatchMaxCount(env.RPC_BATCH_MAX_COUNT) ?? DEFAULT_RPC_BATCH_MAX_COUNT;
}

/**
 * ethers' JSON-RPC provider, with the reads behind `tx.wait` handled.
 *
 * `tx.wait` subscribes to the transaction's hash, and ethers reads the receipt once on subscribing
 * and again on each new block. In ethers 6.15.0 nothing handles a failure of two of its requests:
 * that read (OnBlockSubscriber calls `_poll` and drops its promise), and the block number that the
 * wait's own listener asks for through `receipt.confirmations()` (its promise is dropped by
 * `emit`). A provider that refuses either one raises an unhandled rejection in this process,
 * although the wait itself carries on and reads again on the next block.
 *
 * Here both requests are made in one place, which handles a failure of either: it is logged once
 * per subscription and the next block asks again, as before. How long a wait lasts, and what it
 * ends with, stay the wait's own: a provider that never answers ends it in its TIMEOUT.
 *
 * The line is not an outage signal: in a total outage ethers' own block polling fails without a
 * word, so after the one read on subscribing `_poll` is not called again, and the wait ends in its
 * TIMEOUT.
 */
class OracleProvider extends ethers.JsonRpcProvider {
  _getSubscriber(subscription) {
    const subscriber = super._getSubscriber(subscription);
    if (subscription.type !== "transaction") return subscriber;

    const { hash } = subscription;
    let isFailureLogged = false;
    subscriber._poll = async () => {
      try {
        const receipt = await this.getTransactionReceipt(hash);
        if (!receipt) return;

        // Read here, so that the listener's own call has nothing left to ask the provider. The
        // receipt the wait resolves with keeps this count: it is the depth at this read, not a
        // live one, so code that needs the depth later reads the block number itself.
        const confirmations = await receipt.confirmations();
        receipt.confirmations = async () => confirmations;
        await this.emit(hash, receipt);
      } catch (error) {
        if (isFailureLogged) return;
        isFailureLogged = true;
        console.warn(
          `[Receipt] A read for the receipt of ${hash} failed; it is read again on each new block. ${describeError(error)}`,
        );
      }
    };
    return subscriber;
  }
}

module.exports = { OracleProvider, parseRpcBatchMaxCount, rpcBatchMaxCount };
