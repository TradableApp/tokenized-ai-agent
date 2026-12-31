const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { expect } = require("chai");
const { ethers } = require("ethers");

const { loadContractArtifact } = require("../src/contractUtility");
const { createTempStateStore } = require("./helpers/tempStateStore");
const { createOracleStateDb } = require("./helpers/oracleStateDb");
const {
  RerunRefusedError,
  exitCodeFor,
  formatOutcome,
  main,
  makeCertDir,
  parseArgs,
  removeCertDir,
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

function providerWith(logs, { status = 1, branchedLogs = [], getLogs } = {}) {
  // The head is 9000 when first asked and one block more on each read after it, as a live chain
  // moves on while a lookup waits for its newest blocks to settle.
  let head = 9000;
  return {
    getTransactionReceipt: async (hash) =>
      hash.toLowerCase() === TX ? { status, blockNumber: 500, logs } : null,
    getBlockNumber: async () => head++,
    // The agent's ConversationBranched logs, for the one case the script asks the chain.
    getLogs: getLogs ?? (async () => branchedLogs),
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
      sleep: async () => {},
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
        branchNotSubmitted: false,
      });
      expect(parseArgs(["--tx", TX, "--log", "0", "--dry-run"]).dryRun).to.equal(true);
    });

    it("takes the operator's word that a branch was not submitted, as one flag", () => {
      expect(
        parseArgs(["--tx", TX, "--log", "2", "--branch-not-submitted"]).branchNotSubmitted,
      ).to.equal(true);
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

    it("reads the confirmation depth as the oracle does: the network's default, or the setting", () => {
      expect(settingsFromEnv(base).confirmationBlocks).to.equal(10);
      expect(
        settingsFromEnv({ ...base, NETWORK_NAME: "base", BASE_MAINNET_RPC: "https://rpc.example/k" })
          .confirmationBlocks,
      ).to.equal(10);
      expect(settingsFromEnv({ ...base, EVENT_CONFIRMATION_BLOCKS: "0" }).confirmationBlocks).to.equal(0);
    });

    it("refuses a confirmation depth the oracle would refuse, naming the setting, never the value", () => {
      let error;
      try {
        settingsFromEnv({ ...base, EVENT_CONFIRMATION_BLOCKS: "SECRETKEY" });
      } catch (e) {
        error = e;
      }
      expect(error).to.be.instanceOf(RerunRefusedError);
      expect(error.message).to.include("EVENT_CONFIRMATION_BLOCKS");
      expect(error.message).to.not.include("SECRET");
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

    it("marks a request already waiting, so the operator is told when it is handled", async () => {
      const { isRerunJob } = require("../src/oracleState/store");
      await store.enqueueFailedJob({
        transactionHash: TX,
        logIndex: 2,
        eventName: "BranchRequested",
        blockNumber: 500,
        delayMs: 0,
      });

      const second = await run(providerWith([branchLog()]));

      expect(second.outcome).to.equal("already-queued");
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      const [claimed] = await store.claimDueJobs({ limit: 1, leaseMs: 1000 });
      expect(isRerunJob(claimed)).to.equal(true);
      expect(formatOutcome(second)).to.include("RESOLVED");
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

    // An older version recorded a branch only under its new conversation's id; a later rename
    // moved that record on. Then the chain decides: the branch's ConversationBranched event.
    describe("a branch whose new conversation was renamed later, with no record of its own", () => {
      beforeEach(async () => {
        await store.recordMetadataUpdate({ conversationId: "13", blockNumber: 501, logIndex: 0 });
      });

      it("queues it when the chain has no ConversationBranched event for it", async () => {
        const asked = [];
        const provider = providerWith([branchLog()], {
          getLogs: async (filter) => {
            asked.push(filter);
            return [];
          },
        });

        const result = await run(provider, { batchSize: 5000 });

        expect(result.outcome).to.equal("queued");
        const topics = agentInterface.encodeFilterTopics("ConversationBranched", [null, 13n]);
        expect(asked.map(({ fromBlock, toBlock }) => [fromBlock, toBlock])).to.deep.equal([
          [500, 5499],
          [5500, 9000],
        ]);
        for (const filter of asked) {
          expect(filter.address).to.equal(AGENT);
          expect(filter.topics).to.deep.equal(topics);
        }
      });

      it("queues nothing when the chain has its ConversationBranched event", async () => {
        const result = await run(providerWith([branchLog()], { branchedLogs: [{}] }));

        expect(result.outcome).to.equal("already-done");
        expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });

      it("fails as a read, not a refusal, when the chain cannot be read", async () => {
        const provider = providerWith([branchLog()], {
          getLogs: async () => {
            throw new Error("request to https://rpc.example/v2/SECRETKEY failed");
          },
        });

        const error = await refusal(run(provider));

        expect(exitCodeFor(error)).to.equal(1);
        expect(error.message).to.not.include("SECRETKEY");
        expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });
    });

    // A branch mined whose record was never written looks, to the records, like one never
    // submitted. So every branch the records do not show done is looked up on the chain.
    it("asks the chain for a branch with no record at all, and queues nothing when its event is there", async () => {
      const asked = [];
      const provider = providerWith([branchLog()], {
        getLogs: async (filter) => {
          asked.push(filter);
          return [{}];
        },
      });

      const result = await run(provider);

      expect(result.outcome).to.equal("already-done");
      expect(asked).to.have.lengthOf(1);
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("does not ask the chain for a branch its own record shows done", async () => {
      const { branchRecordKey } = require("../src/oracleState/branchRecord");
      await store.recordMetadataUpdate({
        conversationId: branchRecordKey("13"),
        blockNumber: 500,
        logIndex: 2,
      });
      const provider = providerWith([branchLog()], {
        getLogs: async () => {
          throw new Error("the chain was asked");
        },
      });

      expect((await run(provider)).outcome).to.equal("already-done");
    });

    // As the oracle's own lookup: only settled blocks (head less the confirmation depth) are
    // read, and a branch mined in the blocks unsettled when the lookup began is still found.
    describe("with a confirmation depth: only settled blocks are read", () => {
      const DEPTH = 3;

      function recordingProvider(minedAt) {
        const heads = [];
        const ranges = [];
        let head = 9000;
        const provider = {
          ...providerWith([branchLog()]),
          getBlockNumber: async () => {
            heads.push(head);
            return head++;
          },
          getLogs: async ({ fromBlock, toBlock }) => {
            ranges.push({ fromBlock, toBlock, newestHead: heads[heads.length - 1] });
            return minedAt !== undefined && fromBlock <= minedAt && minedAt <= toBlock ? [{}] : [];
          },
        };
        return { provider, heads, ranges };
      }

      it("finds a branch mined inside the depth of the first head seen, so queues nothing", async () => {
        // 8,999 is above the first settled head (9,000 - 3 = 8,997).
        const { provider, heads, ranges } = recordingProvider(8_999);

        const result = await run(provider, { batchSize: 5000, confirmationBlocks: DEPTH });

        expect(result.outcome).to.equal("already-done");
        // 9,000 first, then three more blocks until the settled head (9,003 - 3) reaches 9,000.
        expect(heads).to.deep.equal([9000, 9001, 9002, 9003]);
        for (const { toBlock, newestHead } of ranges) {
          expect(toBlock).to.be.at.most(newestHead - DEPTH);
        }
        expect(ranges[ranges.length - 1].toBlock).to.equal(9000);
        expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });

      it("queues a branch not found once every block up to the first head seen is settled", async () => {
        const { provider, ranges } = recordingProvider();

        const result = await run(provider, { batchSize: 5000, confirmationBlocks: DEPTH });

        expect(result.outcome).to.equal("queued");
        expect(ranges.map(({ fromBlock, toBlock }) => [fromBlock, toBlock])).to.deep.equal([
          [500, 5499],
          [5500, 9000],
        ]);
      });

      it("fails as a read, queuing nothing, when the head stops moving before it settles", async () => {
        const provider = { ...providerWith([branchLog()]), getBlockNumber: async () => 9000 };

        const error = await refusal(run(provider, { confirmationBlocks: DEPTH }));

        expect(exitCodeFor(error)).to.equal(1);
        expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });
    });

    it("fails as a read when the node's head is below the request's block", async () => {
      const provider = { ...providerWith([branchLog()]), getBlockNumber: async () => 499 };

      const error = await refusal(run(provider));

      expect(exitCodeFor(error)).to.equal(1);
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    // Too many blocks since the request to look up: the script cannot tell, and says so. The
    // operator checks by hand, and asserts the answer with one flag.
    describe("a branch whose range is too long to check", () => {
      const tooLong = { batchSize: 1 };

      it("is refused, with what to check by hand, and nothing is read or queued", async () => {
        let reads = 0;
        const provider = providerWith([branchLog()], {
          getLogs: async () => {
            reads += 1;
            return [];
          },
        });

        const error = await refusal(run(provider, tooLong));

        expect(error).to.be.instanceOf(RerunRefusedError);
        expect(error.message).to.include("ConversationBranched");
        expect(error.message).to.include("--branch-not-submitted");
        expect(reads).to.equal(0);
        expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });

      it("is queued with the operator's word when the flag is given", async () => {
        const { isBranchAsserted } = require("../src/oracleState/store");

        const result = await run(providerWith([branchLog()]), {
          ...tooLong,
          branchNotSubmitted: true,
        });

        expect(result.outcome).to.equal("queued");
        const [claimed] = await store.claimDueJobs({ limit: 1, leaseMs: 1000 });
        expect(isBranchAsserted(claimed)).to.equal(true);
      });
    });

    describe("the flag where the code can check for itself", () => {
      it("is refused for a branch the chain can be asked about", async () => {
        const error = await refusal(run(providerWith([branchLog()]), { branchNotSubmitted: true }));

        expect(error).to.be.instanceOf(RerunRefusedError);
        expect(error.message).to.include("--branch-not-submitted");
        expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });

      it("is refused for a rename or delete", async () => {
        const error = await refusal(
          run(providerWith([metadataLog()]), { batchSize: 1, branchNotSubmitted: true }),
        );

        expect(error).to.be.instanceOf(RerunRefusedError);
      });

      it("is refused for a branch the records show done", async () => {
        await store.recordMetadataUpdate({ conversationId: "13", blockNumber: 500, logIndex: 2 });

        const error = await refusal(
          run(providerWith([branchLog()]), { batchSize: 1, branchNotSubmitted: true }),
        );

        expect(error).to.be.instanceOf(RerunRefusedError);
        expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });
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

  describe("what the operator is told", () => {
    // A request queued here is handled by the oracle's retry pass when it next runs. The text
    // promises the notices that follow, not a time.
    it("promises a RESOLVED notice or an alert, and no time", () => {
      for (const outcome of ["queued", "requeued", "already-queued"]) {
        const text = formatOutcome({
          outcome,
          eventName: "BranchRequested",
          transactionHash: TX,
          logIndex: 2,
          blockNumber: 500,
          conversationId: "12",
        });

        expect(text, outcome).to.include("RESOLVED");
        expect(text, outcome).to.include("alert");
        expect(text, outcome).to.not.match(/within a minute/);
      }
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

  // main(): which database and which scope the script writes to, and what it prints and exits
  // with. A row written anywhere else would be reported as queued and never claimed.
  describe("main", () => {
    const CERTS = {
      POSTGRES_CLIENT_CERT_PATH: "/certs/client.crt",
      POSTGRES_CLIENT_KEY_PATH: "/certs/client.key",
      POSTGRES_SERVER_CA_CERT_PATH: "/certs/server-ca.crt",
    };
    const POSTGRES = {
      POSTGRES_HOST: "10.1.2.3",
      POSTGRES_PORT: "5432",
      POSTGRES_DATABASE: "senseai",
      POSTGRES_USER: "oracle",
      POSTGRES_PASSWORD: "SECRETPASS",
      ...CERTS,
    };
    const ENV = {
      ENV_FILE: "/oracle/.env.oracle.base-testnet",
      NETWORK_NAME: "baseSepolia",
      BASE_SEPOLIA_TESTNET_RPC: " https://rpc.example/v2/SECRETKEY ",
      AI_AGENT_CONTRACT_ADDRESS: AGENT,
      POSTGRES_AGENT_DATABASE: "oracle_agent",
      ...POSTGRES,
    };
    const ARGV = ["--tx", TX, "--log", "2"];

    function harness({ provider = providerWith([branchLog()]), storeFor, bootstrap } = {}) {
      const calls = {
        createProvider: [],
        bootstrap: [],
        createStateStore: [],
        certDirs: [],
        signalHandlers: [],
        signalsReleased: 0,
      };
      const printed = { out: [], err: [] };
      const deps = {
        createProvider: (...args) => {
          calls.createProvider.push(args);
          return provider;
        },
        bootstrapPostgresFromEnv: (options) => {
          calls.bootstrap.push(options);
          // As the helper does with an inline client key: the key is written into certDir.
          if (options.certDir) fs.writeFileSync(path.join(options.certDir, "client.key"), "KEY");
          if (bootstrap) return bootstrap(options);
          return "postgresql://oracle@10.1.2.3:5432/oracle_agent";
        },
        makeCertDir: () => {
          const dir = makeCertDir();
          calls.certDirs.push(dir);
          return dir;
        },
        removeCertDir,
        onExitSignal: (handler) => {
          calls.signalHandlers.push(handler);
          return () => {
            calls.signalsReleased += 1;
          };
        },
        createStateStore: (options) => {
          calls.createStateStore.push(options);
          return { store: storeFor ? storeFor(options) : store };
        },
        loadContractArtifact,
        networkTimeoutMs: 50,
        isReadableFile: (file) => file === ENV.ENV_FILE,
        sleep: async () => {},
      };
      const runMain = (env = ENV, argv = ARGV) =>
        main({
          argv,
          env,
          deps,
          out: (line) => printed.out.push(String(line)),
          err: (line) => printed.err.push(String(line)),
        });
      return { calls, printed, runMain };
    }

    it("opens the oracle's own database, scoped to the network's chain id and the agent", async () => {
      const { calls, runMain } = harness();

      const code = await runMain();

      expect(code).to.equal(0);
      expect(calls.bootstrap).to.deep.equal([
        { database: "oracle_agent", writeEnv: false, certDir: calls.certDirs[0] },
      ]);
      expect(calls.createStateStore).to.have.lengthOf(1);
      expect(calls.createStateStore[0]).to.include({
        postgresUrl: "postgresql://oracle@10.1.2.3:5432/oracle_agent",
        chainId: 84532,
        contractAddress: AGENT,
      });
      expect(calls.createProvider[0][0]).to.equal("https://rpc.example/v2/SECRETKEY");
    });

    it("puts as many calls in an RPC request as the oracle does: one, or RPC_BATCH_MAX_COUNT", async () => {
      const { calls, runMain } = harness();

      await runMain();
      await runMain({ ...ENV, RPC_BATCH_MAX_COUNT: "3" });

      // The oracle's own default (oracleProvider.js) is 1: no batching.
      expect(calls.createProvider.map(([, , batchMaxCount]) => batchMaxCount)).to.deep.equal([1, 3]);
    });

    it("reads the branch lookup only to the settled head, by the network's confirmation depth", async () => {
      // Base Sepolia's default depth is 10 blocks.
      const heads = [];
      const ranges = [];
      let head = 9000;
      const provider = {
        ...providerWith([branchLog()]),
        getBlockNumber: async () => {
          heads.push(head);
          return head++;
        },
        getLogs: async ({ toBlock }) => {
          ranges.push({ toBlock, newestHead: heads[heads.length - 1] });
          return [];
        },
      };
      const { runMain } = harness({ provider });

      expect(await runMain()).to.equal(0);

      // Heads 9,000 to 9,010: the settled head (9,010 - 10) reaches the first head seen.
      expect(heads).to.have.lengthOf(11);
      for (const { toBlock, newestHead } of ranges) {
        expect(toBlock).to.be.at.most(newestHead - 10);
      }
    });

    it("uses POSTGRES_URL as given, trimmed, when no agent database is named", async () => {
      const { calls, runMain } = harness();
      const env = {
        ENV_FILE: ENV.ENV_FILE,
        NETWORK_NAME: "baseSepolia",
        BASE_SEPOLIA_TESTNET_RPC: "https://rpc.example/v2/SECRETKEY",
        AI_AGENT_CONTRACT_ADDRESS: AGENT,
        POSTGRES_URL: " postgresql://oracle:SECRETPASS@10.1.2.3:5432/oracle_agent ",
      };

      expect(await runMain(env)).to.equal(0);

      expect(calls.bootstrap).to.deep.equal([]);
      expect(calls.createStateStore[0].postgresUrl).to.equal(
        "postgresql://oracle:SECRETPASS@10.1.2.3:5432/oracle_agent",
      );
    });

    it("writes a row the oracle claims, in the oracle's own scope", async () => {
      const { createPostgresStateStore, isRerunJob } = require("../src/oracleState/store");
      const realRuntime = require("../src/oracleState/runtime");
      const { db, close } = await createOracleStateDb();
      try {
        const { runMain } = harness({
          storeFor: (options) =>
            realRuntime.createStateStore({ ...options, createDb: () => db }).store,
        });

        expect(await runMain()).to.equal(0);

        // As aiAgentOracle.start builds it: the chain id from the provider (a bigint) and the
        // contract's own address.
        const oracleStore = createPostgresStateStore({
          db,
          chainId: 84532n,
          contractAddress: ethers.getAddress(AGENT),
        });
        const [claimed] = await oracleStore.claimDueJobs({ limit: 10, leaseMs: 1000 });
        expect(claimed).to.include({
          transactionHash: TX,
          logIndex: 2,
          eventName: "BranchRequested",
        });
        expect(isRerunJob(claimed)).to.equal(true);
      } finally {
        await close();
      }
    });

    // Without ENV_FILE the oracle's own loader fills the settings from a default file in the
    // repository, which may name another network or database than the oracle's.
    it("refuses to run without an ENV_FILE it can read", async () => {
      const { ENV_FILE, ...withoutFile } = ENV;
      for (const env of [withoutFile, { ...ENV, ENV_FILE: "/nowhere/.env.oracle.x" }]) {
        const { calls, printed, runMain } = harness();

        expect(await runMain(env)).to.equal(2);
        expect(calls.createProvider).to.deep.equal([]);
        expect(printed.err.join("\n")).to.include("ENV_FILE");
      }
    });

    it("says which network, chain, agent and database it acts on, and no address of a service", async () => {
      const { printed, runMain } = harness();

      expect(await runMain()).to.equal(0);

      const text = printed.out.join("\n");
      expect(text).to.include("baseSepolia");
      expect(text).to.include("84532");
      expect(text).to.include(AGENT);
      expect(text).to.include("oracle_agent");
      for (const secret of ["10.1.2.3", "SECRETPASS", "SECRETKEY", "postgresql://", "oracle@"]) {
        expect(text, secret).to.not.include(secret);
      }
    });

    it("names the database of POSTGRES_URL, never the URL", async () => {
      const { printed, runMain } = harness();
      const env = {
        ENV_FILE: ENV.ENV_FILE,
        NETWORK_NAME: "baseSepolia",
        BASE_SEPOLIA_TESTNET_RPC: "https://rpc.example/v2/SECRETKEY",
        AI_AGENT_CONTRACT_ADDRESS: AGENT,
        POSTGRES_URL: "postgresql://oracle:SECRETPASS@10.1.2.3:5432/oracle_agent",
      };

      expect(await runMain(env)).to.equal(0);

      const text = printed.out.join("\n");
      expect(text).to.include("oracle_agent");
      expect(text).to.not.include("SECRETPASS");
      expect(text).to.not.include("10.1.2.3");
    });

    // The client key the helper writes goes into a directory of this run's own, readable by the
    // owner only, and the directory is removed however the run ends.
    describe("the Postgres client key's directory", () => {
      const gone = (dir) => {
        expect(dir, "a directory was made").to.be.a("string");
        return !fs.existsSync(dir);
      };

      it("is fresh, owner-only, under the system temp directory, and passed to the helper", async () => {
        let seen;
        const { calls, runMain } = harness({
          bootstrap: (options) => {
            seen = { mode: fs.statSync(options.certDir).mode & 0o777 };
            return "postgresql://oracle@10.1.2.3:5432/oracle_agent";
          },
        });

        expect(await runMain()).to.equal(0);

        expect(calls.certDirs).to.have.lengthOf(1);
        const [dir] = calls.certDirs;
        expect(path.dirname(dir)).to.equal(fs.realpathSync(os.tmpdir()));
        expect(path.basename(dir)).to.not.equal("senseai-oracle-postgres-certs");
        expect(seen.mode).to.equal(0o700);
        expect(calls.bootstrap[0].certDir).to.equal(dir);
      });

      it("is removed after a run that queued", async () => {
        const { calls, runMain } = harness();
        expect(await runMain()).to.equal(0);
        expect(gone(calls.certDirs[0])).to.equal(true);
      });

      it("is removed after a refusal", async () => {
        const { calls, runMain } = harness({ provider: providerWith([promptLog()]) });
        expect(await runMain()).to.equal(2);
        expect(gone(calls.certDirs[0])).to.equal(true);
      });

      it("is removed when the helper refuses the settings", async () => {
        const { calls, runMain } = harness({
          bootstrap: () => {
            throw new Error("POSTGRES_PORT is not a port");
          },
        });
        expect(await runMain()).to.equal(2);
        expect(gone(calls.certDirs[0])).to.equal(true);
      });

      it("is removed after a read that failed", async () => {
        const failing = {
          lastMetadataUpdate: async () => {
            throw new Error("connect ECONNREFUSED");
          },
        };
        const { calls, runMain } = harness({ storeFor: () => failing });
        expect(await runMain()).to.equal(1);
        expect(gone(calls.certDirs[0])).to.equal(true);
      });

      it("is removed by the signal handler while the run is still going, which is then released", async () => {
        let release;
        const held = new Promise((resolve) => {
          release = resolve;
        });
        const base = providerWith([branchLog()]);
        const provider = {
          ...base,
          getTransactionReceipt: async (hash) => {
            await held;
            return base.getTransactionReceipt(hash);
          },
        };
        const { calls, runMain } = harness({ provider });

        const running = runMain();
        while (calls.certDirs.length === 0 || calls.signalHandlers.length === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        const [dir] = calls.certDirs;
        expect(gone(dir)).to.equal(false);

        calls.signalHandlers.forEach((handler) => handler());
        expect(gone(dir)).to.equal(true);

        release();
        await running;
        expect(calls.signalsReleased).to.equal(calls.signalHandlers.length);
      });

      it("is not made when POSTGRES_URL is given", async () => {
        const { calls, runMain } = harness();
        const env = {
          ENV_FILE: ENV.ENV_FILE,
          NETWORK_NAME: "baseSepolia",
          BASE_SEPOLIA_TESTNET_RPC: "https://rpc.example/v2/SECRETKEY",
          AI_AGENT_CONTRACT_ADDRESS: AGENT,
          POSTGRES_URL: "postgresql://oracle:SECRETPASS@10.1.2.3:5432/oracle_agent",
        };
        expect(await runMain(env)).to.equal(0);
        expect(calls.certDirs).to.deep.equal([]);
      });

      it("removeCertDir removes the directory and its files, and never throws", () => {
        const dir = makeCertDir();
        fs.writeFileSync(path.join(dir, "client.key"), "KEY");
        removeCertDir(dir);
        expect(gone(dir)).to.equal(true);
        expect(() => removeCertDir(dir)).to.not.throw();
        expect(() => removeCertDir(undefined)).to.not.throw();
      });
    });

    it("writes nothing and exits 0 on a dry run", async () => {
      const { printed, runMain } = harness();

      expect(await runMain(ENV, [...ARGV, "--dry-run"])).to.equal(0);

      expect(printed.out.join("\n")).to.include("dry run");
      expect(await store.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("exits 2 on bad arguments and on a request it refuses", async () => {
      expect(await harness().runMain(ENV, ["--tx", "0x12"])).to.equal(2);
      expect(await harness({ provider: providerWith([promptLog()]) }).runMain()).to.equal(2);
    });

    it("exits 2 and names the setting when a POSTGRES_* setting is missing", async () => {
      const { calls, printed, runMain } = harness();

      const code = await runMain({ ...ENV, POSTGRES_HOST: "" });

      expect(code).to.equal(2);
      expect(calls.bootstrap).to.deep.equal([]);
      expect(printed.err.join("\n")).to.include("POSTGRES_HOST");
      expect(printed.err.join("\n")).to.not.include("SECRETPASS");
    });

    it("exits 2 when the POSTGRES_* settings cannot be used", async () => {
      const { printed, runMain } = harness({
        bootstrap: () => {
          throw new Error("POSTGRES_PORT is not a port");
        },
      });

      expect(await runMain()).to.equal(2);
      expect(printed.err.join("\n")).to.include("POSTGRES_PORT");
    });

    it("exits 1 with no address printed when the database cannot be reached", async () => {
      const failing = {
        lastMetadataUpdate: async () => {
          throw new Error("connect ECONNREFUSED 10.1.2.3:5432");
        },
      };
      const { printed, runMain } = harness({ storeFor: () => failing });

      expect(await runMain()).to.equal(1);
      const text = printed.err.join("\n");
      expect(text).to.not.include("10.1.2.3");
      expect(text).to.not.include("SECRETPASS");
    });

    // A network with no known chain id asks the node for it; a node that never answers must
    // not hold the script for ever.
    it("exits 1 with no address printed when the node does not give its chain id in time", async () => {
      const provider = { ...providerWith([branchLog()]), getNetwork: () => new Promise(() => {}) };
      const { calls, printed, runMain } = harness({ provider });
      const env = {
        ...ENV,
        NETWORK_NAME: "base-localnet",
        BASE_LOCALNET_RPC: "http://10.1.2.3:8545/SECRETKEY",
      };

      expect(await runMain(env)).to.equal(1);
      expect(calls.createStateStore).to.deep.equal([]);
      const text = printed.err.join("\n");
      expect(text).to.not.include("SECRETKEY");
      expect(text).to.not.include("10.1.2.3");
    });

    it("reads the chain id from the node on a network with none known", async () => {
      const provider = {
        ...providerWith([branchLog()]),
        getNetwork: async () => ({ chainId: 31337n }),
      };
      const { calls, runMain } = harness({ provider });
      const env = {
        ...ENV,
        NETWORK_NAME: "base-localnet",
        BASE_LOCALNET_RPC: "http://127.0.0.1:8545",
      };

      expect(await runMain(env)).to.equal(0);
      expect(calls.createStateStore[0].chainId).to.equal(31337);
    });
  });
});
