"use strict";

const http = require("node:http");

const { expect } = require("chai");
const { ethers } = require("ethers");
const proxyquire = require("proxyquire");

const smoke = require("../scripts/base-testnet-smoke");
const rerun = require("../scripts/rerun-dropped-request");

const SIGNING_KEY = "0x" + "11".repeat(32);
const AGENT = "0x" + "bb".repeat(20);
const CHAIN_ID = 31337;
// More than the three calls a provider that limits batch size may allow in one request.
const CALLS = 8;

/** A JSON-RPC endpoint on this machine that records the methods each HTTP request carried. */
async function startEndpoint() {
  const requests = [];
  const results = { eth_chainId: "0x" + CHAIN_ID.toString(16), eth_getBalance: "0x1" };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const calls = [].concat(parsed);
      requests.push(calls.map(({ method }) => method));
      const answers = calls.map(({ id, method }) => ({
        jsonrpc: "2.0",
        id,
        result: results[method] ?? null,
      }));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(Array.isArray(parsed) ? answers : answers[0]));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The oracle's own set-up, pointed at `url`, with RPC_BATCH_MAX_COUNT as given. */
function oracleOn(network, rpcSetting, url, cap) {
  // An empty value, not a deleted one: dotenv would fill a missing one from a local env file.
  const values = { [rpcSetting]: url, RPC_BATCH_MAX_COUNT: cap ?? "" };
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  try {
    const { initializeOracle } = proxyquire("../src/contractUtility", {});
    return initializeOracle(network, SIGNING_KEY, AGENT).provider;
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("calls in one RPC request", () => {
  let endpoint;
  let provider;

  beforeEach(async () => {
    provider = undefined;
    endpoint = await startEndpoint();
  });

  afterEach(async () => {
    provider?.destroy();
    await endpoint.close();
  });

  /** CALLS reads in one tick, each of another address, so ethers answers none from its cache. */
  async function readAtOnce() {
    const addresses = Array.from({ length: CALLS }, (_, i) =>
      ethers.zeroPadValue(ethers.toBeHex(i + 1), 20),
    );
    const balances = await Promise.all(addresses.map((address) => provider.getBalance(address)));

    expect(balances).to.deep.equal(Array(CALLS).fill(1n));
    return endpoint.requests.map((methods) => methods.length);
  }

  for (const [network, rpcSetting] of [
    ["base-localnet", "BASE_LOCALNET_RPC"],
    ["sapphire-localnet", "SAPPHIRE_LOCALNET_RPC"],
  ]) {
    describe(`the oracle on ${network}`, () => {
      it("sends every call in a request of its own when RPC_BATCH_MAX_COUNT is unset", async () => {
        provider = oracleOn(network, rpcSetting, endpoint.url);

        const sizes = await readAtOnce();

        // The eight reads and the one eth_chainId that detects the network: 8 + 1 = 9 requests.
        expect(sizes).to.deep.equal(Array(CALLS + 1).fill(1));
        expect(endpoint.requests.flat().filter((m) => m === "eth_chainId")).to.have.lengthOf(1);
      });

      it("puts no more calls in a request than RPC_BATCH_MAX_COUNT", async () => {
        provider = oracleOn(network, rpcSetting, endpoint.url, "3");

        const sizes = await readAtOnce();

        // The network detection waits in the same queue as the eight reads, so 9 calls go out by
        // threes: 3 + 3 + 3.
        expect(sizes).to.deep.equal([3, 3, 3]);
      });

      it("keeps the polling interval", () => {
        provider = oracleOn(network, rpcSetting, endpoint.url, "3");

        // The 4 seconds initializeOracle sets.
        expect(provider.pollingInterval).to.equal(4000);
      });
    });
  }

  it("holds for the smoke script's provider", async () => {
    provider = smoke.createProvider({ rpcUrl: endpoint.url, rpcBatchMaxCount: 1 });

    expect(Math.max(...(await readAtOnce()))).to.equal(1);
  });

  for (const chainId of [undefined, CHAIN_ID]) {
    it(`holds for the rerun script's provider, chain id ${chainId ? "known" : "asked for"}`, async () => {
      provider = rerun.defaultDeps().createProvider(endpoint.url, chainId, 1);

      expect(Math.max(...(await readAtOnce()))).to.equal(1);
    });
  }
});
