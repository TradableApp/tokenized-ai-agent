"use strict";

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const { expect } = require("chai");
const { ethers } = require("ethers");
const proxyquire = require("proxyquire");

const smoke = require("../scripts/base-testnet-smoke");
const rerun = require("../scripts/rerun-dropped-request");
const { resolveSmokeConfig } = require("../scripts/smoke/env");
const { validateConfig } = require("../src/startupConfig");

const SMOKE_SCRIPT = path.join(__dirname, "..", "scripts", "base-testnet-smoke.js");

const SIGNING_KEY = "0x" + "11".repeat(32);
const AGENT = "0x" + "bb".repeat(20);
const CHAIN_ID = 31337;
// More than the three calls a provider that limits batch size may allow in one request.
const CALLS = 8;

// What the smoke needs to start: any key and any pair, since no test here gets to a transaction.
const SMOKE_ENV = Object.freeze({
  SMOKE_PRIVATE_KEY: SIGNING_KEY,
  SMOKE_ESCROW_ADDRESS: AGENT,
  SMOKE_AGENT_ADDRESS: AGENT,
  SMOKE_TOKEN_ADDRESS: AGENT,
  SMOKE_ORACLE_PUBLIC_KEY: "0x04" + "cd".repeat(64),
});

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

  for (const cap of [1, 3]) {
    // Eight reads are more than either cap, so the largest request is exactly the cap: smaller
    // would mean the setting is not passed on, larger that it is not a cap.
    it(`holds for the smoke script's provider at ${cap}`, async () => {
      provider = smoke.createProvider({ rpcUrl: endpoint.url, rpcBatchMaxCount: cap });

      expect(Math.max(...(await readAtOnce()))).to.equal(cap);
    });

    for (const chainId of [undefined, CHAIN_ID]) {
      const known = chainId === undefined ? "asked for" : "known";
      it(`holds for the rerun script's provider at ${cap}, chain id ${known}`, async () => {
        provider = rerun.defaultDeps().createProvider(endpoint.url, chainId, cap);

        expect(Math.max(...(await readAtOnce()))).to.equal(cap);
      });
    }
  }

  it("is the smoke script's only way to a provider", () => {
    // Read from the source: main needs funded wallets and a live oracle to run past its first read.
    const source = fs.readFileSync(SMOKE_SCRIPT, "utf8");
    const bodyOf = (declaration) => {
      const start = source.indexOf(declaration);
      expect(start, declaration).to.be.at.least(0);
      return source.slice(start, source.indexOf("\n}\n", start));
    };

    expect(source.match(/JsonRpcProvider/g)).to.have.lengthOf(1);
    expect(bodyOf("function createProvider(")).to.include("new ethers.JsonRpcProvider(");
    expect(bodyOf("async function main(")).to.include("const provider = createProvider(cfg);");
  });
});

describe("RPC_BATCH_MAX_COUNT, read by one rule everywhere", () => {
  const REFUSED = "refused";

  /** Start-up refuses a value or lets it through; the oracle then reads it as the rerun does. */
  function startUp(env) {
    try {
      validateConfig(env);
    } catch (error) {
      const own = error.problems.filter((problem) => problem.includes("RPC_BATCH_MAX_COUNT"));
      if (own.length === 0) return "accepted";
      // The whole text, so the value is not in it.
      expect(own).to.deep.equal(["RPC_BATCH_MAX_COUNT is not a positive whole number"]);
      return REFUSED;
    }
    return "accepted";
  }

  function smokeReads(env) {
    try {
      return resolveSmokeConfig({ ...SMOKE_ENV, ...env }).rpcBatchMaxCount;
    } catch (error) {
      expect(error.message).to.equal(
        "RPC_BATCH_MAX_COUNT must be a positive whole number of calls",
      );
      return REFUSED;
    }
  }

  function rerunReads(env) {
    return rerun.settingsFromEnv({
      NETWORK_NAME: "baseSepolia",
      BASE_SEPOLIA_TESTNET_RPC: "https://rpc.example",
      AI_AGENT_CONTRACT_ADDRESS: AGENT,
      POSTGRES_URL: "postgresql://db.example/oracle_agent",
      ...env,
    }).rpcBatchMaxCount;
  }

  // The rule: spaces around it aside, digits only, above zero and small enough to be exact. A value
  // that follows it is that number everywhere. Nothing set (unset, empty, blank) is the default, 1.
  // Anything else is refused at start-up and by the smoke; the rerun takes the default, 1, as it
  // does for EVENT_BATCH_SIZE, and never a large cap.
  const UNSET = [undefined, "", " "];
  const THREE = ["3", " 3 "];
  const UNUSABLE = ["0", "-5", "2.5", "1e2", "0x10", "lots", "9".repeat(400)];
  const table = [
    ...UNSET.map((value) => [value, { startUp: "accepted", smoke: 1, rerun: 1 }]),
    ...THREE.map((value) => [value, { startUp: "accepted", smoke: 3, rerun: 3 }]),
    ...UNUSABLE.map((value) => [value, { startUp: REFUSED, smoke: REFUSED, rerun: 1 }]),
  ];

  for (const [value, expected] of table) {
    const shown = value?.length > 10 ? `${value.length} digits` : JSON.stringify(value);
    it(`${shown ?? "unset"}: start-up ${expected.startUp}, smoke ${expected.smoke}, rerun ${expected.rerun}`, () => {
      const env = value === undefined ? {} : { RPC_BATCH_MAX_COUNT: value };

      expect({
        startUp: startUp(env),
        smoke: smokeReads(env),
        rerun: rerunReads(env),
      }).to.deep.equal(expected);
    });
  }
});

describe("the smoke script when the provider refuses a request", () => {
  it("says what failed and exits 1, without the provider's address", async () => {
    const server = http.createServer((req, res) => {
      res.statusCode = 400;
      res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const host = `127.0.0.1:${server.address().port}`;

    try {
      const { code, output } = await new Promise((resolve) => {
        // Only these settings, on purpose: nothing set in the shell that runs the tests (a real
        // key, another endpoint) reaches the script. Node needs none of the shell's own to run it.
        execFile(
          process.execPath,
          [SMOKE_SCRIPT],
          { env: { ...SMOKE_ENV, SMOKE_RPC_URL: `http://${host}/v2/ACCESSKEY` } },
          (error, stdout, stderr) => resolve({ code: error?.code, output: stdout + stderr }),
        );
      });

      expect(output).to.include("SMOKE ERROR");
      expect(output).to.include("400");
      expect(output).to.not.include("ACCESSKEY");
      expect(output).to.not.include(host);
      expect(code).to.equal(1);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
