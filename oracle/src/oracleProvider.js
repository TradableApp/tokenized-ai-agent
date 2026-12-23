"use strict";

const { ethers } = require("ethers");

const { describeError } = require("./errorDescription");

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

        // Read here, so that the listener's own call has nothing left to ask the provider.
        const confirmations = await receipt.confirmations();
        receipt.confirmations = async () => confirmations;
        await this.emit(hash, receipt);
      } catch (error) {
        if (isFailureLogged) return;
        isFailureLogged = true;
        console.warn(
          `[Receipt] Reading the receipt of ${hash} failed; it is read again on each new block. ${describeError(error)}`,
        );
      }
    };
    return subscriber;
  }
}

module.exports = { OracleProvider };
