const { expect } = require("chai");
const { ethers } = require("ethers");

const { loadContractArtifact } = require("../src/contractUtility");
const { createTempStateStore } = require("./helpers/tempStateStore");
const {
  RerunRefusedError,
  exitCodeFor,
  formatOutcome,
  parseArgs,
  rerunDroppedRequest,
  settingsFromEnv,
} = require("../scripts/rerun-dropped-request");

// The operator's half of the remedy for a dropped branch, rename or delete. The operator names
// only the event (transaction hash and log index); the script reads it from the chain, checks it
// is this agent's request of a paid kind, checks whether it was done already, and only then puts
// a pointer to it in the oracle's retry queue. The oracle reads the event from the chain again
// and checks it again before doing anything.

const AGENT = "0x5FbDB2315678afecb367f032d93F642f64180aa3";
const OTHER = "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0";
const USER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TX = `0x${"cd".repeat(32)}`;

const agentInterface = new ethers.Interface(loadContractArtifact("EVMAIAgent").abi);

function encodedLog(eventName, args, { index = 2, address = AGENT, blockNumber = 500 } = {}) {
  const { topics, data } = agentInterface.encodeEventLog(eventName, args);
  return { address, topics, data, index, blockNumber, transactionHash: TX };
}

const branchLog = (options) =>
  encodedLog("BranchRequested", [USER, 12n, 40n, 13n, "0x1234", "0x5678"], options);
const metadataLog = (options) =>
  encodedLog("MetadataUpdateRequested", [USER, 12n, "0x1234", "0x5678"], options);
const promptLog = (options) =>
  encodedLog("PromptSubmitted", [USER, 12n, 40n, 41n, "0x1234", "0x5678"], options);

function providerWith(logs, { status = 1 } = {}) {
  return {
    getTransactionReceipt: async (hash) =>
      hash.toLowerCase() === TX ? { status, blockNumber: 500, logs } : null,
  };
}

describe("rerun-dropped-request script", () => {
  let temp;
  let store;

  beforeEach(() => {
    temp = createTempStateStore();
    store = temp.store;
  });

  afterEach(() => temp.cleanup());

  const run = (provider, overrides = {}) =>
    rerunDroppedRequest({
      transactionHash: TX,
      logIndex: 2,
      dryRun: false,
      provider,
      agentAddress: AGENT,
      agentInterface,
      store,
      ...overrides,
    });

  async function refusal(promise) {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error("expected a refusal");
  }

  describe("parseArgs", () => {
    it("takes a transaction hash, a log index and an optional dry run", () => {
      expect(parseArgs(["--tx", TX, "--log", "2"])).to.deep.equal({
        transactionHash: TX,
        logIndex: 2,
        dryRun: false,
      });
      expect(parseArgs(["--tx", TX, "--log", "0", "--dry-run"]).dryRun).to.equal(true);
    });

    it("refuses a malformed hash or log index, or anything else on the line", () => {
      for (const argv of [
        ["--tx", "0x1234", "--log", "2"],
        ["--tx", TX, "--log", "-1"],
        ["--tx", TX, "--log", "2.5"],
        ["--tx", TX, "--log", "x"],
        ["--tx", TX],
        ["--log", "2"],
        ["--tx", TX, "--log", "2", "--event", "BranchRequested"],
      ]) {
        expect(() => parseArgs(argv), argv.join(" ")).to.throw(RerunRefusedError);
      }
    });
  });

  describe("settingsFromEnv", () => {
    const base = {
      NETWORK_NAME: "baseSepolia",
      BASE_SEPOLIA_TESTNET_RPC: "https://rpc.example/v2/SECRETKEY",
      AI_AGENT_CONTRACT_ADDRESS: AGENT,
      POSTGRES_URL: "postgresql://user:SECRETPASS@db.example:5432/oracle_agent",
    };

    it("reads the network, its RPC, the agent and the database from the environment", () => {
      const settings = settingsFromEnv(base);

      expect(settings.rpcUrl).to.equal(base.BASE_SEPOLIA_TESTNET_RPC);
      expect(settings.agentAddress).to.equal(AGENT);
      expect(settings.postgresUrl).to.equal(base.POSTGRES_URL);
    });

    it("names a missing or malformed setting, never its value", () => {
      for (const [env, setting] of [
        [{ ...base, NETWORK_NAME: undefined }, "NETWORK_NAME"],
        [{ ...base, BASE_SEPOLIA_TESTNET_RPC: "" }, "BASE_SEPOLIA_TESTNET_RPC"],
        [{ ...base, AI_AGENT_CONTRACT_ADDRESS: "SECRETKEY" }, "AI_AGENT_CONTRACT_ADDRESS"],
        [{ ...base, POSTGRES_URL: undefined }, "POSTGRES_URL"],
      ]) {
        let error;
        try {
          settingsFromEnv(env);
        } catch (e) {
          error = e;
        }
        expect(error, setting).to.be.instanceOf(RerunRefusedError);
        expect(error.message).to.include(setting);
        expect(error.message).to.not.include("SECRET");
        expect(error.message).to.not.include("https://");
      }
    });

    it("refuses a Sapphire network: the remedy is for the EVM agent", () => {
      expect(() => settingsFromEnv({ ...base, NETWORK_NAME: "sapphire-testnet" })).to.throw(
        RerunRefusedError,
      );
    });
  });

  describe("queuing", () => {
    it("queues a dropped branch, its kind and block taken from the chain", async () => {
      const result = await run(providerWith([metadataLog({ index: 1 }), branchLog()]));

      expect(result).to.include({
        outcome: "queued",
        eventName: "BranchRequested",
        blockNumber: 500,
        conversationId: "12",
      });
      const [queued] = await store.claimDueJobs({ limit: 10, leaseMs: 1000 });
      expect(queued).to.include({
        transactionHash: TX,
        logIndex: 2,
        eventName: "BranchRequested",
        blockNumber: 500,
        attempts: 0,
      });
    });

    it("queues a dropped rename or delete", async () => {
      const result = await run(providerWith([metadataLog()]));

      expect(result).to.include({ outcome: "queued", eventName: "MetadataUpdateRequested" });
    });

    it("puts an exhausted request back in the queue", async () => {
      await store.enqueueFailedJob({
        transactionHash: TX,
        logIndex: 2,
        eventName: "BranchRequested",
        blockNumber: 500,
      });
      const [claimed] = await store.claimDueJobs({ limit: 1, leaseMs: 0 });
      await store.exhaustJob(claimed.id, { error: "gave up" });

      const result = await run(providerWith([branchLog()]));

      expect(result.outcome).to.equal("requeued");
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
    });

    it("says so and changes nothing when the request is already waiting", async () => {
      await run(providerWith([branchLog()]));

      const second = await run(providerWith([branchLog()]));

      expect(second.outcome).to.equal("already-queued");
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
    });

    it("writes nothing on a dry run", async () => {
      const result = await run(providerWith([branchLog()]), { dryRun: true });

      expect(result.outcome).to.equal("would-queue");
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });
  });

  describe("already done", () => {
    it("queues nothing for a branch already submitted", async () => {
      await store.recordMetadataUpdate({ conversationId: "13", blockNumber: 500, logIndex: 2 });

      const result = await run(providerWith([branchLog()]));

      expect(result.outcome).to.equal("already-done");
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("queues nothing for a branch its own record shows submitted", async () => {
      const { branchRecordKey } = require("../src/oracleState/branchRecord");
      await store.recordMetadataUpdate({
        conversationId: branchRecordKey("13"),
        blockNumber: 500,
        logIndex: 2,
      });
      // A later rename of the new conversation moved its metadata record on.
      await store.recordMetadataUpdate({ conversationId: "13", blockNumber: 600, logIndex: 0 });

      const result = await run(providerWith([branchLog()]));

      expect(result.outcome).to.equal("already-done");
    });

    it("queues a branch when only a later rename of its new conversation was applied", async () => {
      await store.recordMetadataUpdate({ conversationId: "13", blockNumber: 501, logIndex: 0 });

      const result = await run(providerWith([branchLog()]));

      expect(result.outcome).to.equal("queued");
    });

    it("queues nothing for a rename or delete already applied", async () => {
      await store.recordMetadataUpdate({ conversationId: "12", blockNumber: 500, logIndex: 2 });

      const result = await run(providerWith([metadataLog()]));

      expect(result.outcome).to.equal("already-done");
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("queues nothing for a rename or delete a later one of the same conversation replaced", async () => {
      await store.recordMetadataUpdate({ conversationId: "12", blockNumber: 501, logIndex: 0 });

      const result = await run(providerWith([metadataLog()]));

      expect(result.outcome).to.equal("superseded");
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("queues a rename or delete when only an earlier one was applied", async () => {
      await store.recordMetadataUpdate({ conversationId: "12", blockNumber: 499, logIndex: 9 });

      const result = await run(providerWith([metadataLog()]));

      expect(result.outcome).to.equal("queued");
    });
  });

  describe("refusals", () => {
    it("refuses a transaction the chain does not know", async () => {
      const error = await refusal(
        run(providerWith([]), { transactionHash: `0x${"ee".repeat(32)}` }),
      );

      expect(error).to.be.instanceOf(RerunRefusedError);
    });

    it("refuses a transaction that reverted", async () => {
      const error = await refusal(run(providerWith([branchLog()], { status: 0 })));

      expect(error).to.be.instanceOf(RerunRefusedError);
    });

    it("refuses when there is no log at that index", async () => {
      const error = await refusal(run(providerWith([branchLog({ index: 1 })])));

      expect(error).to.be.instanceOf(RerunRefusedError);
    });

    it("refuses a log another contract emitted, even one that decodes as a branch", async () => {
      const error = await refusal(run(providerWith([branchLog({ address: OTHER })])));

      expect(error).to.be.instanceOf(RerunRefusedError);
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("refuses a prompt, which the escrow refunds after its timeout", async () => {
      const error = await refusal(run(providerWith([promptLog()])));

      expect(error).to.be.instanceOf(RerunRefusedError);
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("refuses a log this build's ABI cannot decode", async () => {
      const log = { ...branchLog(), topics: [`0x${"11".repeat(32)}`], data: "0x" };

      const error = await refusal(run(providerWith([log])));

      expect(error).to.be.instanceOf(RerunRefusedError);
    });

    it("reports a failed chain read without the address it was sent to", async () => {
      const provider = {
        getTransactionReceipt: async () => {
          throw new Error("request to https://rpc.example/v2/SECRETKEY failed, reason: timeout");
        },
      };

      const error = await refusal(run(provider));

      expect(error.message).to.not.include("SECRETKEY");
      expect(error.message).to.not.include("https://");
    });

    // Exit 2 says the request is not one this remedy is for; a read that failed says nothing of
    // the kind, so it exits 1 (run it again), as the header and the runbook say.
    it("exits 1 when the receipt could not be read, and 2 when the request is refused", async () => {
      const failing = {
        getTransactionReceipt: async () => {
          throw new Error("timeout");
        },
      };

      const readError = await refusal(run(failing));
      const refused = await refusal(run(providerWith([promptLog()])));

      expect(readError).to.not.be.instanceOf(RerunRefusedError);
      expect(exitCodeFor(readError)).to.equal(1);
      expect(exitCodeFor(refused)).to.equal(2);
    });

    // The block is compared with the oracle's records, so it must be exact.
    it("refuses a block number that is not a safe integer, and queues nothing", async () => {
      for (const blockNumber of [2n ** 60n, 2 ** 53, -1, 1.5]) {
        const error = await refusal(run(providerWith([branchLog({ blockNumber })])));

        expect(error, String(blockNumber)).to.be.instanceOf(RerunRefusedError);
        expect(error.message).to.include("block number");
      }
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });
  });

  describe("formatOutcome", () => {
    it("says what was done in one line per fact, with no setting in it", () => {
      const text = formatOutcome({
        outcome: "already-done",
        eventName: "BranchRequested",
        transactionHash: TX,
        logIndex: 2,
        blockNumber: 500,
        conversationId: "12",
      });

      expect(text).to.include("branch");
      expect(text).to.include(TX);
      expect(text).to.include("already done");
      expect(text).to.include("nothing was queued");
    });
  });
});
