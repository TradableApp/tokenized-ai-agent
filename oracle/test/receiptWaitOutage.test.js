"use strict";

const http = require("node:http");

const { expect } = require("chai");
const { ethers } = require("ethers");
const proxyquire = require("proxyquire");
const sinon = require("sinon");

const SIGNING_KEY = "0x" + "11".repeat(32);
const ADDRESS = new ethers.Wallet(SIGNING_KEY).address;
const BLOCK_HASH = "0x" + "aa".repeat(32);
const MINED_AT = 100;
const POLL_MS = 100;
// Longer than the 250 ms for which ethers answers a repeated read from its own cache.
const SLOW_MS = 350;

const hex = (value) => "0x" + value.toString(16);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A JSON-RPC endpoint on this machine whose chain moves one block per 50 ms, unless a test gives its
 * own `head`. `refuses(methods)` is asked for each HTTP request (ethers puts several calls in one)
 * and answers whether it gets a 503. `status` is what the transaction's receipt says once mined.
 */
async function startChain() {
  const startedAt = Date.now();
  const chain = {
    sent: null,
    mined: false,
    status: "0x1",
    delays: {},
    refuses: () => false,
    head: () => MINED_AT + Math.floor((Date.now() - startedAt) / 50),
  };

  const results = {
    eth_chainId: () => hex(84532),
    eth_blockNumber: () => hex(chain.head()),
    // Below the nonce sent (1), so the wait does not look for a transaction that replaced it.
    eth_getTransactionCount: () => "0x0",
    eth_sendRawTransaction: ([raw]) => {
      chain.sent = ethers.Transaction.from(raw);
      return chain.sent.hash;
    },
    eth_getTransactionReceipt: () => (chain.mined ? receiptOf(chain.sent, chain.status) : null),
  };

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
      const parsed = JSON.parse(body);
      const calls = [].concat(parsed);
      const methods = calls.map(({ method }) => method);
      if (chain.refuses(methods)) {
        res.statusCode = 503;
        res.end();
        return;
      }
      const answers = calls.map(({ id, method, params }) => ({
        jsonrpc: "2.0",
        id,
        // An own method of the table only: the name comes from the request.
        ...(Object.hasOwn(results, method)
          ? { result: results[method](params) }
          : { error: { code: -32601, message: `the test chain has no ${method}` } }),
      }));
      await pause(Math.max(0, ...methods.map((method) => chain.delays[method] ?? 0)));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(Array.isArray(parsed) ? answers : answers[0]));
      chain.onAnswered?.(answers, methods);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  chain.url = `http://127.0.0.1:${server.address().port}`;
  chain.close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  return chain;
}

function receiptOf(tx, status) {
  return {
    transactionHash: tx.hash,
    transactionIndex: "0x0",
    blockHash: BLOCK_HASH,
    blockNumber: hex(MINED_AT),
    from: ADDRESS,
    to: ADDRESS,
    cumulativeGasUsed: "0x5208",
    gasUsed: "0x5208",
    effectiveGasPrice: "0x1",
    contractAddress: null,
    logs: [],
    logsBloom: "0x" + "00".repeat(256),
    status,
    type: "0x2",
  };
}

/** The provider and signer exactly as the oracle builds them, pointed at the local endpoint. */
function oracleOn(url) {
  const saved = process.env.BASE_LOCALNET_RPC;
  process.env.BASE_LOCALNET_RPC = url;
  try {
    const { initializeOracle } = proxyquire("../src/contractUtility", {});
    return initializeOracle("base-localnet", SIGNING_KEY, ADDRESS);
  } finally {
    if (saved === undefined) delete process.env.BASE_LOCALNET_RPC;
    else process.env.BASE_LOCALNET_RPC = saved;
  }
}

describe("waiting for a receipt while the provider refuses requests", () => {
  let chain;
  let provider;
  let signer;
  let unhandled;
  let warn;
  let othersListeners;
  // Only what this test's endpoint refused: requests an earlier test file left running can be
  // rejected during these tests, and the test runner lets those pass.
  const note = (reason) => {
    if (reason?.info?.requestUrl === chain.url) unhandled.push(reason);
  };

  beforeEach(async () => {
    provider = undefined;
    chain = undefined;
    othersListeners = undefined;
    chain = await startChain();
    unhandled = [];
    // The test runner's own listener would end the test before it could say what happened.
    othersListeners = process.listeners("unhandledRejection");
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", note);
    warn = sinon.stub(console, "warn");

    ({ provider, signer } = oracleOn(chain.url));
    provider.pollingInterval = POLL_MS;
  });

  afterEach(async () => {
    // A set-up that stopped part way leaves some of these unset; what was started is still ended.
    try {
      provider?.destroy();
    } finally {
      warn?.restore();
      process.removeListener("unhandledRejection", note);
      othersListeners?.forEach((listener) => process.on("unhandledRejection", listener));
      await chain?.close();
    }
  });

  function send() {
    return signer.sendTransaction({
      to: ADDRESS,
      value: 0,
      nonce: 1,
      gasLimit: 21000,
      maxFeePerGas: 1,
      maxPriorityFeePerGas: 1,
    });
  }

  /** Refuses the requests that carry the nth to the last-th read of the receipt, counted from 1. */
  function refuseReceiptReads(first, last = first) {
    let reads = 0;
    chain.refuses = (methods) => {
      if (!methods.includes("eth_getTransactionReceipt")) return false;
      reads += 1;
      if (reads >= last) chain.mined = true;
      return reads >= first && reads <= last;
    };
  }

  it("takes the receipt from a later block when the first read after subscribing is refused", async () => {
    const tx = await send();
    // The first read is the wait's own, before it subscribes. The slow answer after it puts the
    // subscription's first read past ethers' cache, so it is a request of its own.
    chain.delays = { eth_getTransactionCount: SLOW_MS };
    refuseReceiptReads(2);

    const receipt = await tx.wait(1, 4000);
    await pause(20);

    expect(receipt.hash).to.equal(tx.hash);
    expect(unhandled).to.deep.equal([]);
  });

  it("takes the receipt from a later block when the reads made on new blocks are refused", async () => {
    const tx = await send();
    refuseReceiptReads(3, 5);

    const receipt = await tx.wait(1, 4000);
    await pause(20);

    expect(receipt.hash).to.equal(tx.hash);
    expect(unhandled).to.deep.equal([]);
  });

  it("asks again when the receipt is read but the block number for its confirmations is refused", async () => {
    // No block poll falls between the receipt and the block number asked for after it.
    provider.pollingInterval = 1000;
    const tx = await send();
    let refused = 0;
    let armed = false;
    chain.delays = { eth_getTransactionReceipt: SLOW_MS };
    chain.onAnswered = (answers, methods) => {
      const at = methods.indexOf("eth_getTransactionReceipt");
      if (at === -1) return;
      if (answers[at].result && refused === 0) armed = true;
      chain.mined = true;
    };
    chain.refuses = (methods) => {
      if (!armed || !methods.includes("eth_blockNumber")) return false;
      armed = false;
      refused += 1;
      return true;
    };

    const receipt = await tx.wait(1, 4000);
    await pause(20);

    expect(refused).to.equal(1);
    expect(receipt.hash).to.equal(tx.hash);
    expect(await receipt.confirmations()).to.be.at.least(1);
    expect(unhandled).to.deep.equal([]);
  });

  /** What a wait ends in when it is expected to fail. */
  const failureOf = (wait) =>
    wait.then(
      () => null,
      (reason) => reason,
    );

  it("rejects with ethers' CALL_EXCEPTION when the receipt read on a later block says reverted", async () => {
    const tx = await send();
    chain.status = "0x0";
    // Not mined at the wait's own read, so the receipt comes through the subscription.
    chain.onAnswered = (answers, methods) => {
      if (methods.includes("eth_getTransactionReceipt")) chain.mined = true;
    };

    const error = await failureOf(tx.wait(1, 4000));
    await pause(20);

    expect(error?.code).to.equal("CALL_EXCEPTION");
    expect(error.receipt.hash).to.equal(tx.hash);
    expect(unhandled).to.deep.equal([]);
  });

  it("rejects with CALL_EXCEPTION when a read is refused and the next one says reverted", async () => {
    const tx = await send();
    chain.status = "0x0";
    chain.delays = { eth_getTransactionCount: SLOW_MS };
    refuseReceiptReads(2);

    const error = await failureOf(tx.wait(1, 4000));
    await pause(20);

    expect(error?.code).to.equal("CALL_EXCEPTION");
    expect(error.receipt.hash).to.equal(tx.hash);
    expect(unhandled).to.deep.equal([]);
  });

  it("waits for the depth asked for, past a refused read of the confirmations", async () => {
    // Every block poll and every read of the confirmations is a request of its own: the receipt is
    // slower than ethers' cache, and the next poll comes later than the cache after that.
    provider.pollingInterval = 2 * SLOW_MS;
    const tx = await send();
    chain.delays = { eth_getTransactionReceipt: SLOW_MS };
    // The chain gains one block after each read of the confirmations, the refused one included.
    let head = MINED_AT;
    chain.head = () => head;
    let isDepthReadNext = false;
    const depths = [];
    chain.onAnswered = (answers, methods) => {
      const at = methods.indexOf("eth_getTransactionReceipt");
      if (at === -1) return;
      isDepthReadNext = Boolean(answers[at].result);
      chain.mined = true;
    };
    chain.refuses = (methods) => {
      if (!isDepthReadNext || !methods.includes("eth_blockNumber")) return false;
      isDepthReadNext = false;
      const depth = head - MINED_AT + 1;
      const isRefused = depths.length === 1;
      depths.push(isRefused ? "refused" : depth);
      // Once this request's answer is made up.
      setImmediate(() => (head += 1));
      return isRefused;
    };

    const receipt = await tx.wait(4, 8000);
    await pause(20);

    expect(depths).to.deep.equal([1, "refused", 3, 4]);
    expect(receipt.hash).to.equal(tx.hash);
    expect(unhandled).to.deep.equal([]);
  }).timeout(10000);

  it("leaves a refusal of the polling loop's own request to the polling loop", async () => {
    const tx = await send();
    let reads = 0;
    let isOut = false;
    let outage;
    chain.refuses = (methods) => {
      if (methods.includes("eth_getTransactionReceipt") && ++reads === 2) {
        isOut = true;
        outage = setTimeout(() => {
          isOut = false;
          chain.mined = true;
        }, 300);
      }
      return isOut;
    };
    const pollErrors = [];
    let isPolling = true;
    const polling = (async () => {
      while (isPolling) {
        await provider.getBlockNumber().catch((error) => pollErrors.push(error.code));
        await pause(20);
      }
    })();

    let receipt;
    try {
      receipt = await tx.wait(1, 4000);
    } finally {
      isPolling = false;
      clearTimeout(outage);
      await polling;
    }

    expect(receipt.hash).to.equal(tx.hash);
    expect(pollErrors).to.include("SERVER_ERROR");
    expect(unhandled).to.deep.equal([]);
  });

  it("ends in the wait's own timeout, with one line logged, when the refusals do not stop", async () => {
    const tx = await send();
    refuseReceiptReads(2, Infinity);

    const error = await failureOf(tx.wait(1, 600));
    await pause(20);

    expect(error?.code).to.equal("TIMEOUT");
    expect(unhandled).to.deep.equal([]);
    const lines = warn.args.map((args) => args.join(" ")).filter((line) => line.includes(tx.hash));
    expect(lines).to.have.length(1);
    expect(lines[0]).to.include(`A read for the receipt of ${tx.hash} failed`);
    expect(lines[0]).to.include("503");
    expect(lines[0]).to.not.include(chain.url);
  });
});
