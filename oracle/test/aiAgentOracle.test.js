const chai = require("chai");
const { withTestKeys } = require("./helpers/oracleTestKeys");
const sinon = require("sinon");
const { expect } = chai;
const proxyquire = require("proxyquire").noCallThru();
const util = require("node:util");
const { refusedByProvider } = require("./helpers/refusedByProvider");
const { RetryableError, isRetryableError } = require("../src/errors");
const crypto = require("crypto");
const { ethers } = require("ethers");
const realStateStore = require("../src/oracleState/store");
const realStateRuntime = require("../src/oracleState/runtime");
const { createTempStateStore, txHash, failJobAttempts } = require("./helpers/tempStateStore");

describe("aiAgentOracle", function () {
  let aiAgentOracle;
  let stubs;
  // This test's state store (a real file store in a temp dir) and its clock.
  let tempState;
  let stateStore;
  let resumeCursorOverride;
  let storeClock;
  const FAKE_SESSION_KEY = crypto.randomBytes(32);
  const FAKE_ENCRYPTED_KEY = Buffer.from("fake-ecies-cipher-blob");

  // Helper function to create the encrypted string format our app uses.
  const createEncryptedString = (dataObject, key) => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.from(JSON.stringify(dataObject));
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    const tag = cipher.getAuthTag();
    const combined = Buffer.concat([encrypted, tag]);
    return `${iv.toString("base64")}.${combined.toString("base64")}`;
  };

  // Helper to decrypt test data for assertions.
  const decryptSymmetrically = (encryptedString, key) => {
    const parts = encryptedString.split(".");
    const iv = Buffer.from(parts[0], "base64");
    const combinedBuffer = Buffer.from(parts[1], "base64");
    const authTag = combinedBuffer.slice(-16);
    const encryptedData = combinedBuffer.slice(0, -16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encryptedData), decipher.final()]);
    return JSON.parse(decrypted.toString("utf-8"));
  };

  let originalAgentAddress;

  beforeEach(() => {
    // Create a real, valid wallet for testing
    const randomWallet = ethers.Wallet.createRandom();
    // Override the placeholder environment variable with a valid key.
    process.env.PRIVATE_KEY = randomWallet.privateKey;
    // Likewise the contract address: .env.oracle.example ships "0xYourAIAgentAddressHere", and
    // start()'s config guard now rejects exactly that — deliberately, since ethers would accept
    // it and fail later as an unrelated-looking ENS error. Keeping the placeholder in the
    // example file is what makes the guard useful to a new developer, so the fixture patches it
    // here rather than the example being weakened to a valid-but-wrong address.
    originalAgentAddress = process.env.AI_AGENT_CONTRACT_ADDRESS;
    process.env.AI_AGENT_CONTRACT_ADDRESS = randomWallet.address;

    // Define mocked oracle components once for easy reference across tests.
    const mockedOracleComponents = {
      provider: {
        getNetwork: sinon.stub().resolves({ chainId: 1 }),
        getTransactionReceipt: sinon.stub(),
        getBlock: sinon.stub(),
        getBlockNumber: sinon.stub().resolves(10000), // Default latest block
      },
      signer: { address: "0xOracleAddress" },
      contract: {
        target: "0x000000000000000000000000000000000000C0dE",
        submitAnswer: sinon.stub().resolves({ wait: () => Promise.resolve({ hash: "0xTxHash" }) }),
        submitBranch: sinon.stub().resolves({ wait: () => Promise.resolve({ hash: "0xTxHash" }) }),
        submitConversationMetadata: sinon
          .stub()
          .resolves({ wait: () => Promise.resolve({ hash: "0xTxHash" }) }),
        isJobFinalized: sinon.stub().resolves(false),
        isOracle: sinon.stub(),
        addOracle: sinon.stub().resolves({ wait: () => Promise.resolve() }),
        // The encryption key slot, empty until the oracle publishes.
        oracleEncryptionKey: sinon.stub().resolves("0x"),
        oracleEncryptionKeyPublisher: sinon.stub().resolves(ethers.ZeroAddress),
        setOracleEncryptionKey: sinon.stub().resolves({
          hash: "0xKeyTx",
          wait: () => Promise.resolve({ status: 1, hash: "0xKeyTx" }),
        }),
        queryFilter: sinon.stub(),
        // Add stub for event listener attachment, required by start().
        on: sinon.stub(),
        // Mocked filters are needed for processPastEvents to query specific event types.
        filters: {
          PromptSubmitted: sinon.stub(),
          RegenerationRequested: sinon.stub(),
          BranchRequested: sinon.stub(),
          MetadataUpdateRequested: sinon.stub(),
          // The one chain read a branch can need (isAppliedBranch).
          ConversationBranched: sinon
            .stub()
            .callsFake((...args) => ({ event: "ConversationBranched", args })),
        },
        // The interface is needed for retryFailedJobs to parse logs from receipts.
        interface: {
          parseLog: sinon.stub(),
          // The poll and catch-up build one topic filter from the four event signatures.
          getEvent: (name) => ({ topicHash: `topic:${name}` }),
        },
      },
      isSapphire: false,
      // The branch lookup's pause between queries and its retry waits.
      lookupSleep: () => Promise.resolve(),
    };

    // Prevent the terminal from hanging after tests by stubbing the global setInterval.
    sinon.stub(global, "setInterval");

    // The oracle points both its default store and the one start() builds at
    // oracle/oracle-state.json. Redirect both into a temp dir — every proxyquire load below
    // spreads `stubs`, so the extra loads in this file are covered too — and assert through the
    // store rather than on fs calls.
    storeClock = { ms: Date.now() };
    tempState = createTempStateStore({ now: () => new Date(storeClock.ms) });
    stateStore = tempState.store;

    // Mock all external dependencies using a stubs object.
    stubs = {
      "./storage/storage": {
        initializeStorage: sinon.stub().resolves(),
        uploadData: sinon.stub().callsFake((buffer, tags) => {
          const hash = crypto.createHash("sha256").update(buffer).digest("hex");
          return Promise.resolve(`fake_cid_${hash.substring(0, 10)}`);
        }),
        fetchData: sinon.stub().resolves(createEncryptedString({}, FAKE_SESSION_KEY)),
        queryTransactionByTags: sinon.stub().resolves(null),
      },
      "./contractUtility": {
        initializeOracle: sinon.stub().returns(mockedOracleComponents),
      },
      "./roflUtility": {
        submitTx: sinon.stub().resolves("0xRoflTxHash"),
      },
      "./oracleHeartbeat": {
        startOracleHeartbeat: sinon.stub().resolves({ stop: () => {} }),
      },
      "./alerting": {
        sendAlert: sinon.stub().resolves(),
      },
      "node-fetch": sinon.stub().resolves({
        ok: true,
        // One generic "any AI provider answered" body: `message.content` is the ChainGPT-style
        // shape, `candidates` is Gemini's generateContent shape (direct routing + fallback tier).
        json: () =>
          Promise.resolve({
            message: { content: "Mocked AI Response" },
            candidates: [{ content: { parts: [{ text: "Mocked AI Response" }] } }],
          }),
        text: () => Promise.resolve("Mocked AI Response"),
      }),
      "./oracleState/store": { ...realStateStore, createFileStateStore: () => stateStore },
      "./oracleState/runtime": {
        ...realStateRuntime,
        // A test can stand in for the cursor read (the real one retries for about a minute).
        resolveResumeCursor: (options) =>
          (resumeCursorOverride ?? realStateRuntime.resolveResumeCursor)(options),
        createStateStore: (options) =>
          realStateRuntime.createStateStore({
            ...options,
            statePath: tempState.statePath,
            jobsPath: tempState.jobsPath,
            metadataPath: tempState.metadataPath,
          }),
      },
      "./ecies": {
        eciesDecrypt: sinon.stub().resolves(FAKE_SESSION_KEY),
        eciesEncrypt: sinon.stub().resolves(FAKE_ENCRYPTED_KEY),
        publicKeyFromPrivateKey: sinon.stub().returns("04" + "0f".repeat(64)),
      },
      "@elizaos/core": {
        setAllowedEnvVars() {},
        ElizaOS: class {
          async addAgents() {
            return ["fake-agent-id"];
          }
          async startAgents() {}
          // The runtime's own logger, which the oracle replaces with a cleaned one.
          getAgent() {
            return { logger: { warn() {}, error() {}, info() {}, debug() {}, child() { return this; } } };
          }
        },
        elizaLogger: {
          info: () => {},
          log: () => {},
          error: () => {},
          warn: () => {},
          debug: () => {},
        },
        stringToUuid: (s) => s,
        createUniqueUuid: (_ns, s) => s,
        ChannelType: { DM: "DM", WORLD: "WORLD" },
      },
      "./elizaos/plugins/plugin-senseai/dist/index.js": {
        default: {},
        setErrorDescriber: sinon.stub(),
      },
      "./elizaos/character.js": {},
      "@sentry/node": {
        init: sinon.stub(),
        captureException: sinon.stub(),
        captureMessage: sinon.stub(),
        withScope: sinon.stub(),
        configureScope: sinon.stub(),
        setTag: sinon.stub(),
        setUser: sinon.stub(),
        startSpan: sinon.stub().callsFake((_opts, fn) => fn && fn({})),
        getCurrentScope: sinon.stub().returns({ setTag: sinon.stub(), setUser: sinon.stub() }),
      },
      "./formatters": {
        createConversationFile: sinon.stub().callsFake((data) => data),
        createConversationMetadataFile: sinon.stub().callsFake((data) => data),
        createMessageFile: sinon.stub().callsFake((data) => data),
        createSearchIndexDeltaFile: sinon.stub().callsFake((data) => data),
        generateKeywords: sinon.stub().returns([]),
      },
    };

    // Use proxyquire to load the module with our mocks.
    aiAgentOracle = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);

    // Initialize the module's internal state with our mocks before running any tests.
    aiAgentOracle.initForTest({ ...mockedOracleComponents, stateStore });

    // Wire global.fetch (used by oracle) through to the node-fetch stub so test
    // assertions on stubs["node-fetch"] reflect actual fetch calls made by the oracle.
    sinon.stub(global, "fetch").callsFake((...args) => stubs["node-fetch"](...args));

    // The example env file sets CHAIN_GPT_API_KEY to a placeholder which causes ChainGPT
    // to succeed via the stub, bypassing the direct-Gemini tier. Clear it so tests that need it
    // can set their own explicit value.
    delete process.env.CHAIN_GPT_API_KEY;
  });

  afterEach(() => {
    sinon.restore();
    tempState.cleanup();
    // Clean up environment variables to ensure test isolation
    delete process.env.AI_PROVIDER;
    delete process.env.PRIVATE_KEY;
    delete process.env.CHAIN_GPT_API_KEY;
    delete process.env.ORACLE_ROLE_RECHECK_MS;
    // RESTORED, not deleted — contractUtility reads this at MODULE LOAD, so clearing it starves
    // any later file that requires aiAgentOracle fresh. Same pattern as e2e/helpers.js.
    if (originalAgentAddress === undefined) delete process.env.AI_AGENT_CONTRACT_ADDRESS;
    else process.env.AI_AGENT_CONTRACT_ADDRESS = originalAgentAddress;
  });

  it("hands the plugin the oracle's error describer when it is loaded", () => {
    const { describeError } = require("../src/errorDescription");

    sinon.assert.calledOnceWithExactly(
      stubs["./elizaos/plugins/plugin-senseai/dist/index.js"].setErrorDescriber,
      describeError,
    );
  });

  describe("the catch-up scan's pace", () => {
    let contract;
    let sleeps;

    beforeEach(() => {
      ({ contract } = stubs["./contractUtility"].initializeOracle());
      contract.queryFilter.resolves([]);
      sleeps = [];
      aiAgentOracle.initForTest({
        ...stubs["./contractUtility"].initializeOracle(),
        stateStore,
        catchUpSleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      process.env.EVENT_BATCH_SIZE = "10";
    });

    afterEach(() => {
      delete process.env.EVENT_BATCH_SIZE;
    });

    const ranges = () => contract.queryFilter.getCalls().map((c) => [c.args[1], c.args[2]]);

    it("makes no pause between batches while the provider answers", async () => {
      const timers = sinon.spy(global, "setTimeout");

      await aiAgentOracle.processPastEvents(1, 30);

      // Three batches of 10: 1-10, 11-20, 21-30.
      expect(ranges()).to.deep.equal([
        [1, 10],
        [11, 20],
        [21, 30],
      ]);
      expect(sleeps, "no wait asked for").to.deep.equal([]);
      const timed = timers.getCalls().filter((c) => Number(c.args[1]) > 0);
      expect(timed, "no timer set between batches").to.have.lengthOf(0);
      expect(await stateStore.loadCursor()).to.equal(30);
    });

    it("waits and asks again for a batch the provider refused as too many requests", async () => {
      contract.queryFilter.onCall(1).rejects(refusedByProvider(429, "Too Many Requests"));
      contract.queryFilter.onCall(2).rejects(refusedByProvider(429, "Too Many Requests"));

      await aiAgentOracle.processPastEvents(1, 30);

      // The refused range 11-20 is asked three times; no block is left out.
      expect(ranges()).to.deep.equal([
        [1, 10],
        [11, 20],
        [11, 20],
        [11, 20],
        [21, 30],
      ]);
      // The poll backoff from a 1 s base: 1,000 × 2 = 2,000, then 2,000 × 2 = 4,000.
      expect(sleeps).to.deep.equal([2000, 4000]);
      expect(await stateStore.loadCursor()).to.equal(30);
      expect(stubs["./alerting"].sendAlert.called, "a rate limit is not a failed catch-up").to.equal(
        false,
      );
    });

    it("alerts once the same batch has been refused ten times in a row, and keeps asking", async () => {
      // Refused 12 times, then answered: the tenth refusal alerts; the eleventh and twelfth do not.
      for (let i = 0; i < 12; i += 1) {
        contract.queryFilter.onCall(i).rejects(refusedByProvider(429, "Too Many Requests"));
      }

      await aiAgentOracle.processPastEvents(1, 10);

      // 12 refusals and the answer: 13 queries of the one range, so no block is left out.
      expect(ranges()).to.have.lengthOf(13);
      expect(ranges().every(([from, to]) => from === 1 && to === 10)).to.equal(true);
      sinon.assert.calledOnce(stubs["./alerting"].sendAlert);
      const [title, message] = stubs["./alerting"].sendAlert.firstCall.args;
      expect(title).to.equal("Oracle Catch-up Rate-Limited");
      expect(message).to.include("1-10").and.to.include("10 times in a row");
      expect(await stateStore.loadCursor()).to.equal(10);
    });

    it("keeps asking when that alert cannot be sent", async () => {
      for (let i = 0; i < 10; i += 1) {
        contract.queryFilter.onCall(i).rejects(refusedByProvider(429, "Too Many Requests"));
      }
      stubs["./alerting"].sendAlert.rejects(new Error("alert channel down"));

      await aiAgentOracle.processPastEvents(1, 10);

      expect(await stateStore.loadCursor()).to.equal(10);
    });

    it("waits as long as the provider asked when that is longer", async () => {
      contract.queryFilter
        .onCall(0)
        .rejects(refusedByProvider(429, "Too Many Requests", { "retry-after": "7" }));

      await aiAgentOracle.processPastEvents(1, 10);

      // Retry-After: 7 s is above the doubled 2 s.
      expect(sleeps).to.deep.equal([7000]);
      expect(ranges()).to.deep.equal([
        [1, 10],
        [1, 10],
      ]);
    });

    it("still stops the start on a failure that is not a rate limit", async () => {
      contract.queryFilter.onCall(1).rejects(refusedByProvider(503, "Service Unavailable"));

      const thrown = await aiAgentOracle.processPastEvents(1, 30).then(
        () => null,
        (error) => error,
      );

      expect(thrown).to.be.an("error");
      expect(sleeps).to.deep.equal([]);
      // The cursor is where the last good batch left it.
      expect(await stateStore.loadCursor()).to.equal(10);
    });
  });

  describe("the process lock at start", () => {
    // A url that is never dialled: the migration, the agent start and the state store are all
    // stood in for below, and the lock module is too.
    const LOCK_DB_URL = "postgresql://oracle:secret@127.0.0.1:1/oracle_agent";
    const { ProcessLockLostError } = require("../src/oracleState/processLock");
    let order;
    let lockOptions;
    let acquire;
    let lockHeld;
    // What the lock's own check before a send says; null: the same as lockHeld.
    let confirmAnswer;
    let confirmCalls;
    let recordAnswerActivity;
    let savedPostgresUrl;

    function loadOracle({ postgresUrl, mockAi = false, pollSleep }) {
      if (postgresUrl) process.env.POSTGRES_URL = postgresUrl;
      else delete process.env.POSTGRES_URL;
      if (mockAi) process.env.MOCK_AI = "true";
      const { contract, provider } = stubs["./contractUtility"].initializeOracle();
      contract.isOracle.callsFake(async () => {
        order.push("role");
        return true;
      });
      contract.queryFilter.callsFake(async () => {
        order.push("scan");
        return [];
      });
      contract.oracleEncryptionKey.callsFake(async () => {
        order.push("key-publish");
        return "0x";
      });
      // Block n made at second 2n, so the look-back can be measured.
      provider.getBlock.callsFake(async (n) => ({ timestamp: n * 2 }));
      stubs["./oracleHeartbeat"].startOracleHeartbeat.callsFake(async () => {
        order.push("heartbeat");
        return { stop: () => {} };
      });
      const claim = stateStore.claimDueJobs.bind(stateStore);
      stateStore.claimDueJobs = async (...args) => {
        order.push("retry");
        return claim(...args);
      };
      recordAnswerActivity = sinon.stub().resolves();
      const realProcessLock = require("../src/oracleState/processLock");
      const realAgentMemory = require("../src/elizaos/agentMemory");
      const oracle = proxyquire("../src/aiAgentOracle", {
        ...stubs,
        // The developer's own env file is not read: a POSTGRES_URL in it would change which
        // backend these tests run on.
        dotenv: { config: () => ({}) },
        "./answerActivity": { recordAnswerActivity },
        "./oracleState/processLock": {
          ...realProcessLock,
          createProcessLock: (options) => {
            lockOptions = options;
            return {
              acquire,
              isHeld: () => lockHeld,
              confirmHeld: async () => {
                confirmCalls += 1;
                return confirmAnswer ?? lockHeld;
              },
              close: async () => {},
            };
          },
        },
        "./agentSchemaMigrator": {
          runServerLevelMigrations: async () => {
            order.push("migrate");
          },
        },
        "./elizaos/agentSettings": {
          startAgentWithCleanSettings: async () => {
            order.push("agent-start");
          },
        },
        "./elizaos/agentMemory": {
          ...realAgentMemory,
          createAgentMemoryGate: () => async () => {
            order.push("sweep");
          },
        },
        "./oracleState/runtime": {
          ...stubs["./oracleState/runtime"],
          createStateStore: () => {
            order.push("state-store");
            return { store: stateStore };
          },
        },
      });
      oracle.initForTest({ ...stubs["./contractUtility"].initializeOracle(), stateStore, pollSleep });
      return withTestKeys(oracle, stubs["./ecies"]);
    }

    const promptArgs = (text = "hello") => [
      "0x00000000000000000000000000000000000000a1",
      123,
      456,
      457,
      ethers.toUtf8Bytes(
        createEncryptedString(
          { promptText: text, isNewConversation: true, previousMessageId: null, previousMessageCID: null },
          FAKE_SESSION_KEY,
        ),
      ),
      "0x6b6579",
    ];
    const promptEvent = (tx = txHash("lock-lost-prompt")) => ({
      blockNumber: 10001,
      transactionHash: tx,
      index: 0,
      getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
    });
    // The lock goes while the answer is being stored, after the model has run and before the
    // answer is submitted.
    const loseLockWhileStoring = () => {
      stubs["./storage/storage"].uploadData.callsFake(async (buffer) => {
        lockHeld = false;
        const hash = crypto.createHash("sha256").update(buffer).digest("hex");
        return `fake_cid_${hash.substring(0, 10)}`;
      });
    };
    const settle = async () => {
      for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    const criticalAlerts = () =>
      stubs["./alerting"].sendAlert
        .getCalls()
        .map((call) => String(call.args[0]))
        .filter((title) => title.includes("CRITICAL") || title.includes("Catch-up"));

    beforeEach(() => {
      order = [];
      lockOptions = undefined;
      lockHeld = true;
      confirmAnswer = null;
      confirmCalls = 0;
      acquire = async () => {
        order.push("lock");
      };
      savedPostgresUrl = process.env.POSTGRES_URL;
      process.env.EVENT_BATCH_SIZE = "10000";
    });

    afterEach(() => {
      if (savedPostgresUrl === undefined) delete process.env.POSTGRES_URL;
      else process.env.POSTGRES_URL = savedPostgresUrl;
      delete process.env.EVENT_BATCH_SIZE;
      delete process.env.MOCK_AI;
    });

    it("takes the lock before the agent is started or swept, and before any read, write, beat, send or scan", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL });

      await oracle.start();

      expect(order[0]).to.equal("lock");
      expect(order).to.include.members([
        "migrate",
        "agent-start",
        "sweep",
        "role",
        "state-store",
        "heartbeat",
        "key-publish",
        "retry",
        "scan",
      ]);
      expect(order.filter((step) => step === "lock")).to.have.lengthOf(1);
      // For the chain the RPC is on (the provider stub answers chain 1) and this agent, on the
      // database the migration and the state store use.
      expect(Number(lockOptions.chainId)).to.equal(1);
      expect(lockOptions.agentAddress).to.equal(
        stubs["./contractUtility"].initializeOracle().contract.target,
      );
      expect(lockOptions.connectionString).to.equal(LOCK_DB_URL);
      // Its alerts go out through the oracle's alert path.
      expect(lockOptions.alert).to.equal(stubs["./alerting"].sendAlert);
    });

    it("does nothing else while another process holds the lock", async () => {
      acquire = () => {
        order.push("lock");
        return new Promise(() => {});
      };
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL });

      void oracle.start();
      await settle();

      expect(order).to.deep.equal(["lock"]);
      sinon.assert.notCalled(stubs["./oracleHeartbeat"].startOracleHeartbeat);
    });

    it("takes no lock where there is no database (the file state backend)", async () => {
      const oracle = loadOracle({ postgresUrl: null });

      await oracle.start();

      expect(lockOptions).to.equal(undefined);
      expect(order).to.not.include("lock");
      expect(order).to.include.members(["agent-start", "role", "heartbeat", "scan"]);
    });

    it("stops the start when the chain cannot be read, before the lock or anything else", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL });
      stubs["./contractUtility"].initializeOracle().provider.getNetwork.rejects(
        new Error("could not detect network"),
      );

      const thrown = await oracle.start().then(
        () => null,
        (error) => error,
      );

      expect(thrown).to.be.an("error");
      expect(lockOptions).to.equal(undefined);
      expect(order).to.deep.equal([]);
    });

    it("exits with status 1 when the lock is lost", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL });
      await oracle.start();
      const exit = sinon.stub(process, "exit");

      await lockOptions.onLost("57P01");

      sinon.assert.calledOnceWithExactly(exit, 1);
    });

    it("still exits with status 1 when reporting the loss fails", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL });
      await oracle.start();
      const exit = sinon.stub(process, "exit");
      stubs["@sentry/node"].flush = sinon.stub().rejects(new Error("flush failed"));

      try {
        await lockOptions.drain();
        await lockOptions.onLost("57P01");
      } finally {
        delete stubs["@sentry/node"].flush;
      }

      sinon.assert.calledOnceWithExactly(exit, 1);
    });

    it("waits for a transaction already inside the transaction lock before it exits", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL, mockAi: true });
      await oracle.start();
      const { contract } = stubs["./contractUtility"].initializeOracle();
      let mine;
      contract.submitAnswer.callsFake(
        () =>
          new Promise((resolve) => {
            mine = () => resolve({ hash: "0xA", wait: () => Promise.resolve({ hash: "0xA" }) });
          }),
      );
      const answering = oracle.handlePrompt(...promptArgs(), promptEvent());
      for (let i = 0; i < 200 && !mine; i += 1) await new Promise((r) => setImmediate(r));
      expect(mine, "the answer is being sent").to.be.a("function");
      const exit = sinon.stub(process, "exit");

      // The lock module runs the drain (bounded by its own 5 s) and then onLost.
      let drained = false;
      const draining = lockOptions.drain().then(() => {
        drained = true;
      });
      await settle();
      expect(drained, "the send under way is waited for").to.equal(false);

      mine();
      await answering;
      await draining;
      sinon.assert.notCalled(exit);
      await lockOptions.onLost("57P01");
      sinon.assert.calledOnceWithExactly(exit, 1);
    });

    it("leaves no trace of an answer refused because the lock went while it was being made", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL, mockAi: true });
      await oracle.start();
      // What the start itself alerted (the key publish on these stubs) is not under test here.
      stubs["./alerting"].sendAlert.resetHistory();
      const cursorBefore = await stateStore.loadCursor();
      loseLockWhileStoring();
      const { contract } = stubs["./contractUtility"].initializeOracle();
      const sentry = stubs["@sentry/node"].captureException;
      sentry.resetHistory();

      const thrown = await oracle
        .handleAndRecord("PromptSubmitted", oracle.handlePrompt, ...promptArgs(), promptEvent())
        .then(
          () => null,
          (error) => error,
        );

      expect(thrown).to.be.instanceOf(ProcessLockLostError);
      expect(contract.submitAnswer.called, "nothing is sent").to.equal(false);
      expect(criticalAlerts(), "no fatal or dropped alert").to.deep.equal([]);
      expect(await stateStore.countFailedJobs(), "nothing queued").to.deep.equal({
        pending: 0,
        exhausted: 0,
      });
      expect(
        recordAnswerActivity.getCalls().filter((call) => call.args[0].kind === "answer_failed"),
        "no failed answer recorded",
      ).to.deep.equal([]);
      const sites = sentry.getCalls().map((call) => call.args[1]?.tags?.site);
      expect(sites).to.not.include("handle_prompt").and.to.not.include("handle_and_record_fatal");
      expect(await stateStore.loadCursor()).to.equal(cursorBefore);
    });

    it("refuses new work at once once the lock is gone, before any model runs", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL, mockAi: true });
      await oracle.start();
      // What the start itself alerted (the key publish on these stubs) is not under test here.
      stubs["./alerting"].sendAlert.resetHistory();
      lockHeld = false;
      const upload = stubs["./storage/storage"].uploadData;
      upload.resetHistory();

      const thrown = await oracle
        .handleAndRecord("PromptSubmitted", oracle.handlePrompt, ...promptArgs(), promptEvent())
        .then(
          () => null,
          (error) => error,
        );

      expect(thrown).to.be.instanceOf(ProcessLockLostError);
      expect(upload.called).to.equal(false);
      expect(criticalAlerts()).to.deep.equal([]);
    });

    it("leaves a re-run job as it was when the lock goes during its attempt", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL, mockAi: true });
      await oracle.start();
      // What the start itself alerted (the key publish on these stubs) is not under test here.
      stubs["./alerting"].sendAlert.resetHistory();
      const tx = txHash("rerun-lock-lost");
      await stateStore.requeueForRerun({
        transactionHash: tx,
        logIndex: 0,
        eventName: "PromptSubmitted",
        blockNumber: 101,
      });
      const { provider, contract } = stubs["./contractUtility"].initializeOracle();
      provider.getTransactionReceipt.resolves({
        logs: [{ address: contract.target, index: 0, transactionHash: tx }],
        blockNumber: 101,
        transactionHash: tx,
      });
      contract.interface.parseLog.returns({ name: "PromptSubmitted", args: promptArgs() });
      provider.getBlock.resolves({ timestamp: Math.floor(Date.now() / 1000) });
      loseLockWhileStoring();

      await oracle.retryFailedJobs();

      expect(contract.submitAnswer.called).to.equal(false);
      expect(criticalAlerts()).to.deep.equal([]);
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      // Past its lease (15 min), it is offered again with no attempt counted and its mark kept.
      storeClock.ms += 16 * 60 * 1000;
      const [job] = await stateStore.claimDueJobs({ limit: 1, leaseMs: 0 });
      expect(job.attempts).to.equal(0);
      expect(job.lastError).to.match(/^\[rerun requested\]/);
    });

    it("claims no retry once the lock is gone", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL });
      await oracle.start();
      await stateStore.enqueueFailedJob({
        transactionHash: txHash("not-claimed"),
        logIndex: 0,
        eventName: "PromptSubmitted",
        blockNumber: 101,
        delayMs: 0,
      });
      lockHeld = false;
      order.length = 0;

      await oracle.retryFailedJobs();

      expect(order).to.not.include("retry");
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
    });

    it("sends nothing when the lock's check before the send finds it gone", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL, mockAi: true });
      await oracle.start();
      // What the start itself alerted (the key publish on these stubs) is not under test here.
      stubs["./alerting"].sendAlert.resetHistory();
      // The process still thinks it holds the lock; the check made before the send says not.
      confirmAnswer = false;
      confirmCalls = 0;
      const { contract } = stubs["./contractUtility"].initializeOracle();

      const thrown = await oracle
        .handleAndRecord("PromptSubmitted", oracle.handlePrompt, ...promptArgs(), promptEvent())
        .then(
          () => null,
          (error) => error,
        );

      expect(thrown).to.be.instanceOf(ProcessLockLostError);
      expect(confirmCalls, "the send asked first").to.be.at.least(1);
      expect(contract.submitAnswer.called, "nothing is sent").to.equal(false);
      expect(criticalAlerts()).to.deep.equal([]);
    });

    it("sends nothing when the lock goes after the work began and before its send", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL, mockAi: true });
      await oracle.start();
      // What the start itself alerted (the key publish on these stubs) is not under test here.
      stubs["./alerting"].sendAlert.resetHistory();
      const { contract } = stubs["./contractUtility"].initializeOracle();
      const upload = stubs["./storage/storage"].uploadData;
      upload.resetHistory();
      let readsUnderTheMutex = 0;
      // The lock's session ends while the work, its answer stored, reads the chain a last time
      // under the transaction mutex.
      contract.isJobFinalized.callsFake(async () => {
        if (upload.called) {
          readsUnderTheMutex += 1;
          confirmAnswer = false;
        }
        return false;
      });

      const thrown = await oracle
        .handleAndRecord("PromptSubmitted", oracle.handlePrompt, ...promptArgs(), promptEvent())
        .then(
          () => null,
          (error) => error,
        );

      expect(readsUnderTheMutex, "the work had begun under the mutex").to.equal(1);
      expect(thrown).to.be.instanceOf(ProcessLockLostError);
      expect(contract.submitAnswer.called, "nothing is sent").to.equal(false);
      expect(criticalAlerts()).to.deep.equal([]);
    });

    it("asks the lock right before every answer, branch and metadata transaction", () => {
      const source = require("node:fs").readFileSync(
        require("node:path").join(__dirname, "../src/aiAgentOracle.js"),
        "utf8",
      );
      const code = source.split("\n").filter((line) => {
        const text = line.trim();
        return text !== "" && !text.startsWith("//") && !text.startsWith("*");
      });
      const sends = code
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => /contract\.submit[A-Za-z]+\(/.test(line));

      expect(sends).to.have.length(4);
      for (const { line, index } of sends) {
        expect(code[index - 1].trim(), line.trim()).to.equal("await requireLockBeforeSend();");
      }
    });

    it("asks the lock right before the oracle's own registration, under the transaction mutex", () => {
      const source = require("node:fs").readFileSync(
        require("node:path").join(__dirname, "../src/aiAgentOracle.js"),
        "utf8",
      );
      const start = source.indexOf("async function ensureOracleAuthorized(");
      const end = source.indexOf("\n}\n", start);
      const body = source.slice(start, end);
      const code = body.split("\n").filter((line) => {
        const text = line.trim();
        return text !== "" && !text.startsWith("//") && !text.startsWith("*");
      });
      const sends = code
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => /contract\.addOracle\(|submitTx\(/.test(line));

      expect(sends).to.have.length(2);
      for (const { line, index } of sends) {
        expect(code[index - 1].trim(), line.trim()).to.equal("await requireLockBeforeSend();");
      }
      expect(body).to.include("txMutex.runExclusive(");
    });

    it("sends no registration and raises no setup alert when the lock's check before it finds it gone", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL });
      await oracle.start();
      stubs["./alerting"].sendAlert.resetHistory();
      const components = stubs["./contractUtility"].initializeOracle();
      oracle.initForTest({ ...components, stateStore, isSapphire: true });
      const { contract } = components;
      contract.isOracle.resolves(false);
      contract.addOracle.resetHistory();
      contract.addOracle.populateTransaction = sinon.stub().resolves({ data: "0xdata" });
      stubs["./roflUtility"].submitTx.resetHistory();
      confirmAnswer = false;
      confirmCalls = 0;

      void oracle.ensureOracleAuthorized().catch(() => {});
      await settle();

      expect(confirmCalls, "the send asked first").to.be.at.least(1);
      expect(contract.addOracle.called, "nothing is sent").to.equal(false);
      expect(stubs["./roflUtility"].submitTx.called, "nothing is sent").to.equal(false);
      expect(criticalAlerts()).to.deep.equal([]);
    });

    it("surfaces the lost lock from a batch, and reports none of its lost-lock failures", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL });
      const sentry = stubs["@sentry/node"].captureException;
      sentry.resetHistory();
      const errorLines = [];
      sinon.stub(console, "error").callsFake((...args) => {
        errorLines.push(args.join(" "));
      });
      let thrown;
      try {
        thrown = await oracle
          .settleBatch([
            Promise.reject(new Error("model refused")),
            Promise.reject(new ProcessLockLostError()),
            Promise.reject(new ProcessLockLostError()),
          ])
          .then(
            () => null,
            (error) => error,
          );
      } finally {
        console.error.restore();
      }

      expect(thrown).to.be.instanceOf(ProcessLockLostError);
      const reported = sentry
        .getCalls()
        .filter((call) => call.args[1]?.tags?.site === "settle_batch_secondary")
        .map((call) => call.args[0]);
      expect(reported.some((error) => error instanceof ProcessLockLostError)).to.equal(false);
      expect(reported.map((error) => error.message)).to.deep.equal(["model refused"]);
      expect(errorLines.filter((line) => line.includes("process lock"))).to.deep.equal([]);
    });

    it("stops the poll loop once the lock is gone, with no outage failure or error line", async () => {
      const waits = [];
      let waitArrived = () => {};
      const oracle = loadOracle({
        postgresUrl: LOCK_DB_URL,
        pollSleep: () =>
          new Promise((release) => {
            waits.push(release);
            waitArrived();
          }),
      });
      await oracle.start();
      await new Promise((resolve) => {
        waitArrived = resolve;
        if (waits.length > 0) resolve();
      });
      // What the start itself alerted (the key publish on these stubs) is not under test here.
      stubs["./alerting"].sendAlert.resetHistory();
      const { provider } = stubs["./contractUtility"].initializeOracle();
      provider.getBlockNumber.resetHistory();
      const errorLines = [];
      sinon.stub(console, "error").callsFake((...args) => {
        errorLines.push(args.join(" "));
      });
      try {
        lockHeld = false;
        waits[0]();
        await settle();
      } finally {
        console.error.restore();
      }

      expect(waits, "no further pass is scheduled").to.have.lengthOf(1);
      expect(provider.getBlockNumber.called, "no pass runs").to.equal(false);
      expect(errorLines.filter((line) => line.includes("Error in polling loop"))).to.deep.equal([]);
      expect(criticalAlerts()).to.deep.equal([]);
    });

    it("saves no cursor when the lock's check before the save finds it gone", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL });
      await oracle.start();
      expect(await stateStore.loadCursor()).to.equal(9999);
      confirmAnswer = false;
      confirmCalls = 0;

      await oracle.persistCursor(20000);
      await oracle.rewindCursor(5000);

      expect(confirmCalls).to.equal(2);
      expect(await stateStore.loadCursor()).to.equal(9999);
    });

    it("saves no cursor once the lock is gone, from the scan or anywhere else", async () => {
      const oracle = loadOracle({ postgresUrl: LOCK_DB_URL });
      await oracle.start();
      // What the start itself alerted (the key publish on these stubs) is not under test here.
      stubs["./alerting"].sendAlert.resetHistory();
      // The start's catch-up ends one block behind the head the provider stub gives (10,000): 9,999.
      expect(await stateStore.loadCursor()).to.equal(9999);
      lockHeld = false;

      await oracle.persistCursor(20000);
      await oracle.rewindCursor(5000);
      await oracle.processPastEvents(10001, 10010);

      expect(await stateStore.loadCursor()).to.equal(9999);
      expect(oracle.getLastProcessedBlock()).to.equal(9999);
      expect(criticalAlerts()).to.deep.equal([]);
    });
  });

  describe("start", () => {
    let depthBefore;

    beforeEach(() => {
      process.env.EVENT_BATCH_SIZE = "10000";
      // These cases pin where the scan starts, not where it stops: no confirmation depth, so the
      // scan reaches the head (this suite's network would otherwise hold back its default). Set
      // here, so neither the network nor a developer's own settings file decides it.
      depthBefore = process.env.EVENT_CONFIRMATION_BLOCKS;
      process.env.EVENT_CONFIRMATION_BLOCKS = "0";
      // The start function calls ensureOracleAuthorized and processPastEvents, which need these stubs.
      stubs["./contractUtility"].initializeOracle().contract.isOracle.resolves(true);
      stubs["./contractUtility"].initializeOracle().contract.queryFilter.resolves([]);
    });

    afterEach(() => {
      delete process.env.EVENT_BATCH_SIZE;
      if (depthBefore === undefined) delete process.env.EVENT_CONFIRMATION_BLOCKS;
      else process.env.EVENT_CONFIRMATION_BLOCKS = depthBefore;
    });

    it("should start from a recent block if no cursor is stored", async () => {
      // Setup: Nothing stored, latest block is 10000.
      expect(await stateStore.loadCursor()).to.equal(null);
      const mockedProvider = stubs["./contractUtility"].initializeOracle().provider;
      mockedProvider.getBlockNumber.resolves(10000);
      // Block n made at second 2n: 2-second blocks.
      mockedProvider.getBlock.callsFake(async (n) => ({ timestamp: n * 2 }));
      const queryFilterStub = stubs["./contractUtility"].initializeOracle().contract.queryFilter;

      await aiAgentOracle.start();

      // Assert: processPastEvents was called with the refund window's look-back: one hour of
      // 2-second blocks is 1,800 blocks, so 8200 to 10000.
      // We verify this by checking the arguments of its dependency, queryFilter.
      expect(queryFilterStub.firstCall.args[1]).to.equal(8200);
      expect(queryFilterStub.firstCall.args[2]).to.equal(10000);
    });

    describe("where the catch-up starts: the escrow's one-hour refund window", () => {
      let provider;
      let queryFilter;
      let warnings;

      beforeEach(() => {
        ({ provider, contract: { queryFilter } } = stubs["./contractUtility"].initializeOracle());
        provider.getBlockNumber.resolves(10000);
        // Block n made at second n: 1-second blocks, so the hour is 3,600 blocks and its first
        // block at head 10,000 is 10,000 - 3,600 = 6,400.
        provider.getBlock.callsFake(async (n) => ({ timestamp: n }));
        warnings = [];
        const realWarn = console.warn;
        sinon.stub(console, "warn").callsFake((...args) => {
          warnings.push(args.join(" "));
          return realWarn.apply(console, args);
        });
      });

      const skipWarnings = () => warnings.filter((line) => line.includes("refund window"));

      it("looks back the window's measured length with no stored cursor", async () => {
        await aiAgentOracle.start();

        expect(queryFilter.firstCall.args[1]).to.equal(6400);
        expect(queryFilter.firstCall.args[2]).to.equal(10000);
      });

      it("resumes the block after a cursor older than the window, skipping nothing", async () => {
        // A branch or a metadata update holds no escrow and has no refund, so a stored cursor
        // older than the window (first block 6,400) is not moved up to it.
        await stateStore.advanceCursor(5000);
        let cursorAtFirstScan;
        queryFilter.callsFake(async () => {
          cursorAtFirstScan ??= await stateStore.loadCursor();
          return [];
        });

        await aiAgentOracle.start();

        expect(queryFilter.firstCall.args[1]).to.equal(5001);
        expect(cursorAtFirstScan, "the stored cursor is not moved before the scan").to.equal(5000);
        expect(skipWarnings()).to.have.lengthOf(0);
        expect(await stateStore.loadCursor()).to.equal(10000);
      });

      it("resumes the block after a cursor inside the window", async () => {
        await stateStore.advanceCursor(9000);

        await aiAgentOracle.start();

        expect(queryFilter.firstCall.args[1]).to.equal(9001);
        expect(skipWarnings()).to.have.lengthOf(0);
      });

      it("resumes at the window's first block from the cursor just before it, with no warning", async () => {
        await stateStore.advanceCursor(6399);

        await aiAgentOracle.start();

        expect(queryFilter.firstCall.args[1]).to.equal(6400);
        expect(skipWarnings()).to.have.lengthOf(0);
      });

      it("still rewinds a cursor ahead of the head, and does not clamp it", async () => {
        await stateStore.advanceCursor(12000);

        await aiAgentOracle.start();

        expect(await stateStore.loadCursor()).to.equal(10000);
        expect(skipWarnings()).to.have.lengthOf(0);
      });

      it("looks back the window when the cursor cannot be read, and writes nothing over it", async () => {
        await stateStore.advanceCursor(5000);
        resumeCursorOverride = async ({ onUnavailable }) => {
          await onUnavailable(new Error("read timed out"));
          return { cursor: null, source: "unavailable" };
        };
        let cursorAtFirstScan;
        queryFilter.callsFake(async () => {
          cursorAtFirstScan ??= await stateStore.loadCursor();
          return [];
        });

        try {
          await aiAgentOracle.start();
        } finally {
          resumeCursorOverride = undefined;
        }

        expect(queryFilter.firstCall.args[1]).to.equal(6400);
        expect(cursorAtFirstScan).to.equal(5000);
      });

      it("says in its alert that branches, renames and deletes before the window are lost too, and not refunded", async () => {
        resumeCursorOverride = async ({ onUnavailable }) => {
          await onUnavailable(new Error("read timed out"));
          return { cursor: null, source: "unavailable" };
        };
        queryFilter.resolves([]);

        try {
          await aiAgentOracle.start();
        } finally {
          resumeCursorOverride = undefined;
        }

        const call = stubs["./alerting"].sendAlert
          .getCalls()
          .find((c) => c.args[0] === "Oracle could not read its stored cursor");
        expect(call, "the cursor alert").to.not.equal(undefined);
        const message = call.args[1];
        expect(message).to.include("branches, renames and deletes");
        expect(message).to.include("no timeout refunds");
        expect(message).to.include("A dropped branch, rename or delete");
      });

      it("falls back to 200 ms blocks when the block time cannot be measured", async () => {
        provider.getBlockNumber.resolves(30000);
        provider.getBlock.rejects(new Error("header not found"));

        await aiAgentOracle.start();

        // 3,600,000 ms / 200 ms = 18,000 blocks: 30,000 - 18,000 = 12,000.
        expect(queryFilter.firstCall.args[1]).to.equal(12000);
      });
    });

    describe("with a confirmation depth: the start-up scan stops at the settled head", () => {
      let provider;
      let queryFilter;
      let warnings;
      let logLines;
      // The poll loop's waits, held until the test releases them, so each poll pass runs only
      // when the test says. A pass is over once the loop asks for its next wait.
      let pollWaits;
      let waitArrived;

      const untilPollWaits = (count) =>
        new Promise((resolve) => {
          const check = () => {
            if (pollWaits.length >= count) resolve();
            else waitArrived = check;
          };
          check();
        });

      beforeEach(() => {
        process.env.EVENT_CONFIRMATION_BLOCKS = "20";
        ({ provider, contract: { queryFilter } } = stubs["./contractUtility"].initializeOracle());
        pollWaits = [];
        waitArrived = () => {};
        aiAgentOracle.initForTest({
          ...stubs["./contractUtility"].initializeOracle(),
          stateStore,
          pollSleep: () =>
            new Promise((release) => {
              pollWaits.push(release);
              waitArrived();
            }),
        });
        // Head 10,000; settled head 10,000 - 20 = 9,980. Block n made at second n: 1-second
        // blocks, so the one-hour look-back starts at 10,000 - 3,600 = 6,400.
        provider.getBlockNumber.resolves(10000);
        provider.getBlock.callsFake(async (n) => ({ timestamp: n }));
        warnings = [];
        const realWarn = console.warn;
        sinon.stub(console, "warn").callsFake((...args) => {
          warnings.push(args.join(" "));
          return realWarn.apply(console, args);
        });
        logLines = [];
        const realLog = console.log;
        sinon.stub(console, "log").callsFake((...args) => {
          logLines.push(args.join(" "));
          return realLog.apply(console, args);
        });
      });

      /** Lets one more poll pass run with the head at `head`, and waits for it to end. */
      async function pollOnceAt(head) {
        const passes = pollWaits.length;
        provider.getBlockNumber.resolves(head);
        queryFilter.resetHistory();
        pollWaits[passes - 1]();
        await untilPollWaits(passes + 1);
      }

      it("scans the look-back only up to the settled head and stores the cursor there", async () => {
        await aiAgentOracle.start();
        // The poll loop's first pass, at head 10,000, has ended: nothing past 9,980 to read.
        await untilPollWaits(1);

        // One query (batch 10,000 covers 6,400..9,980), ending at the settled head, not 10,000.
        expect(queryFilter.firstCall.args[1]).to.equal(6400);
        expect(queryFilter.firstCall.args[2]).to.equal(9980);
        expect(queryFilter.callCount).to.equal(1);
        expect(await stateStore.loadCursor()).to.equal(9980);
        expect(aiAgentOracle.getLastProcessedBlock()).to.equal(9980);
      });

      it("starts the poll loop where the scan stopped, and the loop keeps the depth", async () => {
        await aiAgentOracle.start();
        await untilPollWaits(1);

        // Head 10,030: settled 10,030 - 20 = 10,010. The loop starts after the scan's 9,980, so
        // its first range is 9,981..10,010; a loop started at the raw head would ask 10,001..,
        // and one with no depth would end at 10,030.
        await pollOnceAt(10030);

        expect(queryFilter.callCount).to.equal(1);
        expect(queryFilter.firstCall.args[1]).to.equal(9981);
        expect(queryFilter.firstCall.args[2]).to.equal(10010);
        expect(await stateStore.loadCursor()).to.equal(10010);
        expect(aiAgentOracle.getLastProcessedBlock()).to.equal(10010);
      });

      it("says once at start which depth is in force and why", async () => {
        await aiAgentOracle.start();
        await untilPollWaits(1);

        expect(logLines.filter((line) => line.includes("Confirmation depth"))).to.deep.equal([
          "[Poll] Confirmation depth: 20 blocks (EVENT_CONFIRMATION_BLOCKS)",
        ]);
      });

      it("rewinds a cursor past the head to the settled head", async () => {
        // 12,000 is not a block yet: rewound to 9,980, so blocks 9,981..10,000 are read once
        // they are settled.
        await stateStore.advanceCursor(12000);

        await aiAgentOracle.start();
        await untilPollWaits(1);

        expect(await stateStore.loadCursor()).to.equal(9980);
        expect(aiAgentOracle.getLastProcessedBlock()).to.equal(9980);
        // From 9,981 to the settled head 9,980 is an empty scan, and the first poll pass at head
        // 10,000 has nothing past 9,980 either.
        expect(queryFilter.called).to.equal(false);
        expect(warnings.filter((line) => line.includes("ahead of chain head"))).to.have.lengthOf(1);

        // Head 10,030: the loop reads 9,981..10,010 (settled 10,030 - 20).
        await pollOnceAt(10030);
        expect(queryFilter.firstCall.args.slice(1, 3)).to.deep.equal([9981, 10010]);
      });

      it("keeps a stored cursor inside the depth as it is: no rewind, no warning, nothing read", async () => {
        // 9,990 lies between the settled head 9,980 and the head 10,000, as a cursor saved by a
        // version with no depth can. It is kept, and nothing is read until the settled head
        // passes it.
        await stateStore.advanceCursor(9990);

        await aiAgentOracle.start();
        await untilPollWaits(1);

        expect(await stateStore.loadCursor()).to.equal(9990);
        expect(aiAgentOracle.getLastProcessedBlock()).to.equal(9990);
        expect(queryFilter.called).to.equal(false);
        expect(warnings.filter((line) => line.includes("ahead of chain head"))).to.deep.equal([]);
      });

      it("starts the poll loop at a stored cursor inside the depth, never below it", async () => {
        await stateStore.advanceCursor(9990);

        await aiAgentOracle.start();
        await untilPollWaits(1);

        // Head 10,030, settled 10,010: the loop reads from the kept 9,990, so 9,991..10,010; a
        // loop started at the settled boot head 9,980 would read 9,981..10,010 again.
        await pollOnceAt(10030);

        expect(queryFilter.callCount).to.equal(1);
        expect(queryFilter.firstCall.args[1]).to.equal(9991);
        expect(queryFilter.firstCall.args[2]).to.equal(10010);
        expect(await stateStore.loadCursor()).to.equal(10010);
      });
    });

    describe("with keys made by the ROFL key service", () => {
      // NETWORK_NAME in this suite is sapphire-testnet, chain 23295.
      const roflKeys = () => ({
        mode: "rofl",
        signingKeyHex: () => process.env.PRIVATE_KEY,
        decryptor: { publicKey: "0x04", decrypt: async () => Buffer.alloc(0), proveKey: () => "0x" },
      });

      it("refuses to start when the RPC is on another chain than the keys were made for", async () => {
        const { provider, contract } = stubs["./contractUtility"].initializeOracle();
        provider.getNetwork.resolves({ chainId: 84532n });
        aiAgentOracle.configure(roflKeys());

        let failure;
        try {
          await aiAgentOracle.start();
        } catch (error) {
          failure = error;
        }

        expect(failure?.message).to.equal(
          'The RPC for network "sapphire-testnet" is on chain 84532, not 23295; refusing to start',
        );
        expect(contract.queryFilter.called, "nothing was scanned").to.equal(false);
        expect(contract.isOracle.called, "the role was not read on that chain").to.equal(false);
      });

      it("starts when the RPC is on the chain of the network name", async () => {
        const { provider, contract } = stubs["./contractUtility"].initializeOracle();
        provider.getNetwork.resolves({ chainId: 23295n });
        provider.getBlockNumber.resolves(10000);
        aiAgentOracle.configure(roflKeys());

        await aiAgentOracle.start();

        expect(contract.queryFilter.called).to.equal(true);
      });
    });

    it("does not check the chain for a local network's own key", async () => {
      const { provider } = stubs["./contractUtility"].initializeOracle();
      provider.getNetwork.resolves({ chainId: 31337n });
      provider.getBlockNumber.resolves(10000);

      await aiAgentOracle.start();
    });

    describe("publishing the encryption key", () => {
      const keyAlerts = () =>
        stubs["./alerting"].sendAlert
          .getCalls()
          .filter((c) => c.args[0] === "CRITICAL: Oracle Encryption Key Not Published");

      beforeEach(() => {
        // The proof names the agent and the sender, so both must be real addresses here.
        const { contract, signer } = stubs["./contractUtility"].initializeOracle();
        contract.target = "0x1111111111111111111111111111111111111111";
        signer.address = "0x2222222222222222222222222222222222222222";
      });

      it("publishes its key before it handles any event, when the chain shows none", async () => {
        const { contract } = stubs["./contractUtility"].initializeOracle();

        await aiAgentOracle.start();

        sinon.assert.calledOnce(contract.setOracleEncryptionKey);
        const [key] = contract.setOracleEncryptionKey.firstCall.args;
        expect(key).to.equal(new ethers.SigningKey(process.env.PRIVATE_KEY).publicKey);
        sinon.assert.callOrder(contract.setOracleEncryptionKey, contract.queryFilter);
      });

      it("sends nothing when the chain already shows its key", async () => {
        const { contract } = stubs["./contractUtility"].initializeOracle();
        contract.oracleEncryptionKey.resolves(
          new ethers.SigningKey(process.env.PRIVATE_KEY).publicKey,
        );

        await aiAgentOracle.start();

        sinon.assert.notCalled(contract.setOracleEncryptionKey);
      });

      it("starts answering all the same when the key cannot be published, and alerts", async () => {
        const { contract } = stubs["./contractUtility"].initializeOracle();
        contract.setOracleEncryptionKey.rejects(
          Object.assign(new Error("missing response"), { code: "SERVER_ERROR" }),
        );

        await aiAgentOracle.start();

        expect(keyAlerts()).to.have.lengthOf(1);
        expect(contract.queryFilter.called, "events are still scanned").to.equal(true);
      });

      it("checks again on a five-minute timer", async () => {
        await aiAgentOracle.start();

        const timers = global.setInterval.getCalls().map((c) => c.args[1]);
        expect(timers).to.include(5 * 60 * 1000);
      });

      it("does not publish on Sapphire, where the agent's setter is the TEE's alone", async () => {
        aiAgentOracle.initForTest({
          ...stubs["./contractUtility"].initializeOracle(),
          isSapphire: true,
        });
        const { contract } = stubs["./contractUtility"].initializeOracle();

        await aiAgentOracle.start();

        sinon.assert.notCalled(contract.oracleEncryptionKey);
        sinon.assert.notCalled(contract.setOracleEncryptionKey);
      });

      it("publishes once the oracle role is granted, not before", async () => {
        process.env.ORACLE_ROLE_RECHECK_MS = "1";
        const { contract } = stubs["./contractUtility"].initializeOracle();
        // Start-up check and one recheck find no role; then it is granted.
        contract.isOracle.onCall(0).resolves(false);
        contract.isOracle.onCall(1).resolves(false);
        contract.isOracle.resolves(true);

        await aiAgentOracle.start();
        // The publish on the role's return is not awaited by the gate.
        for (let tick = 0; tick < 20 && !contract.setOracleEncryptionKey.called; tick++) {
          await new Promise((resolve) => setImmediate(resolve));
        }

        sinon.assert.calledOnce(contract.setOracleEncryptionKey);
        expect(contract.setOracleEncryptionKey.firstCall.calledAfter(contract.isOracle.getCall(2)))
          .to.be.true;
        expect(keyAlerts(), "no page from the key path while the role is missing").to.have.lengthOf(
          0,
        );
      });
    });

    describe("the thought sanitiser's warm-up", () => {
      const outbound = require("../src/outboundSanitizer");

      afterEach(() => {
        outbound._resetForTests();
      });

      it("loads the sanitiser at start-up, so the first prompt does not wait for the load", async () => {
        const loader = sinon.stub().resolves({ sanitizeOutboundText: (text) => text });
        outbound._setSanitizerForTests(null, { loader });

        await aiAgentOracle.start();
        await new Promise((resolve) => setImmediate(resolve));

        expect(loader.callCount).to.equal(1);
      });

      it("starts all the same when the warm-up cannot load the sanitiser", async () => {
        outbound._setSanitizerForTests(null, { loadFails: true });
        sinon.stub(console, "error");
        const warn = sinon.stub(console, "warn");
        const queryFilterStub = stubs["./contractUtility"].initializeOracle().contract.queryFilter;

        await aiAgentOracle.start();
        await new Promise((resolve) => setImmediate(resolve));

        expect(queryFilterStub.called, "start-up went on to the catch-up").to.equal(true);
        const lines = warn.getCalls().map((c) => c.args.join(" "));
        expect(
          lines.some((line) => /sanitiser warm-up/i.test(line) && /unavailable/.test(line)),
        ).to.equal(true);
      });
    });

    it("should start from the last processed block if a cursor is stored", async () => {
      // Setup: Cursor stored at 8500, latest block is 10000.
      await stateStore.advanceCursor(8500);
      const mockedProvider = stubs["./contractUtility"].initializeOracle().provider;
      mockedProvider.getBlockNumber.resolves(10000);
      const queryFilterStub = stubs["./contractUtility"].initializeOracle().contract.queryFilter;

      await aiAgentOracle.start();

      // Assert: It should start from the block *after* the stored one (8501 to 10000).
      expect(queryFilterStub.firstCall.args[1]).to.equal(8501);
      expect(queryFilterStub.firstCall.args[2]).to.equal(10000);
    });
  });

  describe("queryAIModel Dispatcher", () => {
    // Define clear, named constants for test arguments
    const FAKE_USER_ADDRESS = "0x00000000000000000000000000000000000000a1";
    const FAKE_CONVERSATION_ID = 1;
    const FAKE_PROMPT_MESSAGE_ID = 2;
    const FAKE_ANSWER_MESSAGE_ID = 3;
    const FAKE_ROFL_KEY = "0x6b6579";

    it("falls through to the direct Gemini tier when AI_PROVIDER is unset and the upper tiers fail", async () => {
      // Routing: the generic stub's text is not JSON, so classification defaults to MARKET.
      // ElizaOS has no agent and ChainGPT has no key, so the dispatcher must land on the direct
      // Gemini call.
      const clientPayload = { promptText: "test", isNewConversation: false };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );
      const fakeEvent = { getBlock: () => Promise.resolve({ timestamp: 1 }), blockNumber: 1 };

      await aiAgentOracle.handlePrompt(
        FAKE_USER_ADDRESS,
        FAKE_CONVERSATION_ID,
        FAKE_PROMPT_MESSAGE_ID,
        FAKE_ANSWER_MESSAGE_ID,
        payloadBytes,
        FAKE_ROFL_KEY,
        fakeEvent,
      );

      const geminiCalls = stubs["node-fetch"]
        .getCalls()
        .filter((c) => String(c.args[0]).startsWith("https://generativelanguage.googleapis.com/"));
      // One routing call (small model) + one answer call (large model), in that order.
      expect(geminiCalls.map((c) => c.args[0])).to.deep.equal([
        `https://generativelanguage.googleapis.com/v1beta/models/${process.env.GOOGLE_SMALL_MODEL}:generateContent`,
        `https://generativelanguage.googleapis.com/v1beta/models/${process.env.GOOGLE_LARGE_MODEL}:generateContent`,
      ]);
      for (const call of geminiCalls) {
        expect(call.args[1].headers["x-goog-api-key"]).to.equal(
          process.env.GOOGLE_GENERATIVE_AI_API_KEY,
        );
        expect(String(call.args[0])).to.not.include(process.env.GOOGLE_GENERATIVE_AI_API_KEY);
      }
      // Nothing may still try to reach an Ollama sidecar.
      expect(stubs["node-fetch"].getCalls().some((c) => String(c.args[0]).includes("11434"))).to.be
        .false;
    });

    it("should call queryChainGPT if AI_PROVIDER is 'ChainGPT'", async () => {
      process.env.AI_PROVIDER = "ChainGPT";
      process.env.CHAIN_GPT_API_KEY = "fake-key";

      const clientPayload = { promptText: "test", isNewConversation: false };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );
      const fakeEvent = { getBlock: () => Promise.resolve({ timestamp: 1 }), blockNumber: 1 };

      await aiAgentOracle.handlePrompt(
        FAKE_USER_ADDRESS,
        FAKE_CONVERSATION_ID,
        FAKE_PROMPT_MESSAGE_ID,
        FAKE_ANSWER_MESSAGE_ID,
        payloadBytes,
        FAKE_ROFL_KEY,
        fakeEvent,
      );

      const fetchCall = stubs["node-fetch"].firstCall.args;
      expect(fetchCall[0]).to.equal("https://api.chaingpt.org/chat/stream");
      const body = JSON.parse(fetchCall[1].body);
      expect(body.model).to.equal("general_assistant");
    });

    // A provider that fails produces no answer, and no answer means nothing is stored and nothing
    // is submitted: the fee stays in escrow and the refund stays open. The handler throws a
    // typed, retryable error instead.
    for (const provider of ["ChainGPT", "Gemini"]) {
      it(`stores and submits nothing when AI_PROVIDER is '${provider}' and that provider fails`, async () => {
        process.env.AI_PROVIDER = provider;
        process.env.CHAIN_GPT_API_KEY = "fake-key";
        stubs["node-fetch"].rejects(new Error("API is down"));

        const clientPayload = { promptText: "test", isNewConversation: false };
        const payloadBytes = ethers.toUtf8Bytes(
          createEncryptedString(clientPayload, FAKE_SESSION_KEY),
        );
        const fakeEvent = { getBlock: () => Promise.resolve({ timestamp: 1 }), blockNumber: 1 };

        let thrown;
        await aiAgentOracle
          .handlePrompt(
            FAKE_USER_ADDRESS,
            FAKE_CONVERSATION_ID,
            FAKE_PROMPT_MESSAGE_ID,
            FAKE_ANSWER_MESSAGE_ID,
            payloadBytes,
            FAKE_ROFL_KEY,
            fakeEvent,
          )
          .catch((error) => {
            thrown = error;
          });

        expect(thrown, "no answer is an error, not an answer").to.exist;
        expect(thrown.name).to.equal("NoModelAnswerError");
        expect(isRetryableError(thrown), "it goes to the retry queue").to.equal(true);
        expect(stubs["./storage/storage"].uploadData.called).to.equal(false);
        const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
        expect(mockedContract.submitAnswer.called).to.equal(false);
      });
    }
  });

  describe("parseMockDelayMs (E2E delay sentinel)", () => {
    // MOCK-mode only: a prompt may carry "__E2E_DELAY_MS__:<n>" so an e2e test can
    // hold an answer pending long enough to exercise cancel/refund timing. This is
    // the pure parser; the actual sleep is wired into queryAIModel's MOCK_AI branch.
    it("extracts the millisecond value from a sentinel embedded in a prompt", () => {
      expect(aiAgentOracle.parseMockDelayMs("What is BTC doing? __E2E_DELAY_MS__:8000")).to.equal(
        8000,
      );
    });

    it("returns 0 when no sentinel is present", () => {
      expect(aiAgentOracle.parseMockDelayMs("a normal prompt")).to.equal(0);
    });

    it("caps the delay at the maximum to avoid a stuck oracle", () => {
      expect(aiAgentOracle.parseMockDelayMs("__E2E_DELAY_MS__:999999999")).to.equal(30000);
    });

    it("returns 0 for non-string input", () => {
      expect(aiAgentOracle.parseMockDelayMs(undefined)).to.equal(0);
      expect(aiAgentOracle.parseMockDelayMs(null)).to.equal(0);
    });

    it("queryAIModel actually applies the delay under MOCK_AI (wiring)", async () => {
      // Parser correctness above doesn't prove the call site still invokes it. Load a
      // fresh module instance with MOCK_AI=true (read once at module load) and confirm
      // queryAIModel holds the mock response for at least the sentinel delay.
      process.env.MOCK_AI = "true";
      try {
        const mockAi = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);
        const history = [{ role: "user", content: "buy BTC __E2E_DELAY_MS__:60" }];
        const start = Date.now();
        const answer = await mockAi.queryAIModel(history, "1", "0xabc");
        expect(Date.now() - start).to.be.at.least(55);
        expect(answer.text).to.include("[MOCK]");
      } finally {
        delete process.env.MOCK_AI;
      }
    });

    it("queryAIModel returns the normalized answer object contract (CU-86d3cfa41)", async () => {
      // Phase 2 of the Brain migration: every provider path resolves to
      // { text, reasoning, sources, reasoningDuration? } so handlePrompt can
      // write REAL reasoning/sources into the answer MessageFile instead of
      // only the e2e-sentinel mocks.
      process.env.MOCK_AI = "true";
      try {
        const mockAi = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);
        const history = [{ role: "user", content: "what moved BTC today?" }];
        const answer = await mockAi.queryAIModel(history, "1", "0xabc");
        expect(answer).to.be.an("object");
        expect(answer.text).to.be.a("string").and.include("[MOCK]");
        expect(answer.reasoning).to.deep.equal([]);
        expect(answer.sources).to.deep.equal([]);
      } finally {
        delete process.env.MOCK_AI;
      }
    });
  });

  describe("hasMockDropSentinel (E2E never-answer sentinel)", () => {
    // MOCK-mode only: a prompt may carry "__E2E_DROP__" so an e2e test can leave a prompt
    // GENUINELY pending (the oracle never submits an answer), which is required to
    // deterministically exercise the refund path — the delay sentinel always eventually
    // delivers, which races the refund. This is the pure detector; the early-return is
    // wired into handlePrompt's MOCK_AI branch.
    it("detects the drop sentinel embedded in a prompt", () => {
      expect(aiAgentOracle.hasMockDropSentinel("Please answer __E2E_DROP__")).to.equal(true);
    });

    it("returns false when no sentinel is present", () => {
      expect(aiAgentOracle.hasMockDropSentinel("a normal prompt")).to.equal(false);
    });

    it("returns false for non-string input", () => {
      expect(aiAgentOracle.hasMockDropSentinel(undefined)).to.equal(false);
      expect(aiAgentOracle.hasMockDropSentinel(null)).to.equal(false);
    });
  });

  describe("hasMockReasoningSentinel (E2E reasoning/sources sentinel)", () => {
    // MOCK-mode only: a prompt may carry "__E2E_REASONING__" so an e2e test can make the
    // oracle attach deterministic reasoning + sources to the answer MessageFile, exercising
    // the dApp's (currently unwired) reasoning/sources render path end-to-end. This is the
    // pure detector; the attach is wired into handlePrompt's MOCK_AI branch.
    it("detects the reasoning sentinel embedded in a prompt", () => {
      expect(
        aiAgentOracle.hasMockReasoningSentinel("Explain BTC trends __E2E_REASONING__"),
      ).to.equal(true);
    });

    it("returns false when no sentinel is present", () => {
      expect(aiAgentOracle.hasMockReasoningSentinel("a normal prompt")).to.equal(false);
    });

    it("returns false for non-string input", () => {
      expect(aiAgentOracle.hasMockReasoningSentinel(undefined)).to.equal(false);
      expect(aiAgentOracle.hasMockReasoningSentinel(null)).to.equal(false);
    });

    it("handlePrompt attaches reasoning + sources to the answer under MOCK_AI (wiring)", async () => {
      // Detector correctness above doesn't prove the call site still spreads the extras into
      // the answer MessageFile — a createMessageFile refactor could silently drop them and all
      // detector tests would still pass. Load a fresh module with MOCK_AI=true (read once at
      // load) and assert the assistant MessageFile carries reasoning/sources/reasoningDuration.
      // Mirrors the "queryAIModel actually applies the delay under MOCK_AI (wiring)" test above.
      process.env.MOCK_AI = "true";
      try {
        const mockAi = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);
        mockAi.initForTest(stubs["./contractUtility"].initializeOracle());

        const clientPayload = {
          promptText: "Explain BTC momentum __E2E_REASONING__",
          isNewConversation: true,
          previousMessageId: null,
          previousMessageCID: null,
        };
        const payloadBytes = ethers.toUtf8Bytes(
          createEncryptedString(clientPayload, FAKE_SESSION_KEY),
        );
        const fakeEvent = {
          blockNumber: 1,
          getBlock: () => Promise.resolve({ timestamp: Date.now() }),
        };

        await mockAi.handlePrompt("0xUser", 123, 456, 457, payloadBytes, "0x6b6579", fakeEvent);

        const answerCall = stubs["./formatters"].createMessageFile
          .getCalls()
          .find((c) => c.args[0].role === "assistant");
        expect(answerCall, "an assistant MessageFile should be created").to.exist;
        expect(answerCall.args[0].reasoning).to.have.lengthOf(2);
        expect(answerCall.args[0].reasoning[0]).to.include.keys("title", "description");
        expect(answerCall.args[0].sources).to.have.lengthOf(2);
        expect(answerCall.args[0].sources[0]).to.include.keys("title", "url");
        expect(answerCall.args[0].reasoningDuration).to.be.a("number");
      } finally {
        delete process.env.MOCK_AI;
      }
    });

    it("handlePrompt attaches NO reasoning when the sentinel is absent (wiring)", async () => {
      // The negative wiring case: a normal prompt must leave the answer MessageFile without the
      // AI-extras, so the dApp's disclosure stays hidden (mirrors dApp T-REASON-02).
      process.env.MOCK_AI = "true";
      try {
        const mockAi = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);
        mockAi.initForTest(stubs["./contractUtility"].initializeOracle());

        const clientPayload = {
          promptText: "A plain question",
          isNewConversation: true,
          previousMessageId: null,
          previousMessageCID: null,
        };
        const payloadBytes = ethers.toUtf8Bytes(
          createEncryptedString(clientPayload, FAKE_SESSION_KEY),
        );
        const fakeEvent = {
          blockNumber: 1,
          getBlock: () => Promise.resolve({ timestamp: Date.now() }),
        };

        await mockAi.handlePrompt("0xUser", 123, 456, 457, payloadBytes, "0x6b6579", fakeEvent);

        const answerCall = stubs["./formatters"].createMessageFile
          .getCalls()
          .find((c) => c.args[0].role === "assistant");
        expect(answerCall, "an assistant MessageFile should be created").to.exist;
        expect(answerCall.args[0].reasoning).to.equal(undefined);
        expect(answerCall.args[0].sources).to.equal(undefined);
      } finally {
        delete process.env.MOCK_AI;
      }
    });
  });

  describe("daily_activity telemetry wiring", () => {
    // The helper's own behaviour is covered in answerActivity.test.js. What CANNOT be proven
    // there is that the two answer paths actually call it — and that the CANCELLED path does
    // not. Recording a cancelled prompt as an answer would invent revenue that never happened.
    //
    // Both handlers matter: `submitAnswer` finalises the escrow payment in the same transaction
    // for a regeneration exactly as for a first answer, so wiring only handlePrompt would drop
    // every regeneration from the ledger while still charging for it.

    // Every row is keyed by the deployment that answered, so each call names it.
    const DEPLOYMENT = {
      chainId: 84532n,
      agentAddress: "0x000000000000000000000000000000000000C0dE",
    };

    function loadWithSpy(extraStubs = {}) {
      const recordAnswerActivity = sinon.stub().resolves();
      const mod = withTestKeys(proxyquire("../src/aiAgentOracle", {
        ...stubs,
        ...extraStubs,
        "./answerActivity": { recordAnswerActivity },
      }), stubs["./ecies"]);
      const components = extraStubs["./contractUtility"]
        ? extraStubs["./contractUtility"].initializeOracle()
        : stubs["./contractUtility"].initializeOracle();
      mod.initForTest({ ...components, chainId: DEPLOYMENT.chainId });
      return { mod, recordAnswerActivity };
    }

    const payloadFor = (text) =>
      ethers.toUtf8Bytes(
        createEncryptedString(
          {
            promptText: text,
            isNewConversation: true,
            previousMessageId: null,
            previousMessageCID: null,
          },
          FAKE_SESSION_KEY,
        ),
      );
    const fakeEvent = () => ({
      blockNumber: 1,
      getBlock: () => Promise.resolve({ timestamp: Date.now() }),
    });

    const regenPayload = () =>
      ethers.toUtf8Bytes(
        createEncryptedString(
          {
            instructions: "be more concise",
            promptMessageCID: "bafkr6icidpromptaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            originalAnswerMessageCID: "bafkr6icidansweraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          },
          FAKE_SESSION_KEY,
        ),
      );

    /** submitAnswer rejects; isJobFinalized stays false so the catch's re-check does not
     *  short-circuit into the graceful "already cancelled" return. */
    function loadWithSubmitFailure() {
      const base = stubs["./contractUtility"].initializeOracle();
      const failing = {
        ...base,
        contract: {
          ...base.contract,
          isJobFinalized: sinon.stub().resolves(false),
          submitAnswer: sinon.stub().rejects(new Error("RPC timeout")),
        },
      };
      const recordAnswerActivity = sinon.stub().resolves();
      const mod = withTestKeys(proxyquire("../src/aiAgentOracle", {
        ...stubs,
        "./contractUtility": { initializeOracle: sinon.stub().returns(failing) },
        "./answerActivity": { recordAnswerActivity },
      }), stubs["./ecies"]);
      mod.initForTest({ ...failing, chainId: DEPLOYMENT.chainId });
      return { mod, recordAnswerActivity };
    }

    beforeEach(() => {
      process.env.MOCK_AI = "true";
    });
    afterEach(() => {
      delete process.env.MOCK_AI;
    });

    it("records an `answer` when handlePrompt submits", async () => {
      const { mod, recordAnswerActivity } = loadWithSpy();

      await mod.handlePrompt("0xUser", 123, 456, 457, payloadFor("hello"), "0x6b6579", fakeEvent());

      expect(recordAnswerActivity.callCount, "exactly one row per answer").to.equal(1);
      expect(recordAnswerActivity.firstCall.args[0]).to.include({
        ...DEPLOYMENT,
        kind: "answer",
        answerMessageId: 457,
        userWallet: "0xUser",
      });
    });

    it("records an `answer` when handleRegeneration submits", async () => {
      // The site that a single-call-site implementation would have missed.
      const { mod, recordAnswerActivity } = loadWithSpy();

      await mod.handleRegeneration(
        "0xUser",
        123,
        456,
        457,
        458,
        regenPayload(),
        "0x6b6579",
        fakeEvent(),
      );

      expect(recordAnswerActivity.callCount).to.equal(1);
      expect(recordAnswerActivity.firstCall.args[0]).to.include({
        ...DEPLOYMENT,
        kind: "answer",
        answerMessageId: 458,
      });
    });

    it("records NOTHING when the user cancels a REGENERATION during upload", async () => {
      // handleRegeneration carries its own copy of the `submitted` flag and its own guard.
      // Disabling only that one is invisible to the handlePrompt case above — and regenerations
      // are billed identically, so the revenue-inflation bug is exactly the same there.
      const cancelled = { ...stubs["./contractUtility"].initializeOracle() };
      const finalizedStub = sinon.stub();
      finalizedStub.onCall(0).resolves(false);
      finalizedStub.onCall(1).resolves(false);
      finalizedStub.resolves(true); // inside the mutex
      cancelled.contract = { ...cancelled.contract, isJobFinalized: finalizedStub };

      const recordAnswerActivity = sinon.stub().resolves();
      const mod = withTestKeys(proxyquire("../src/aiAgentOracle", {
        ...stubs,
        "./contractUtility": { initializeOracle: sinon.stub().returns(cancelled) },
        "./answerActivity": { recordAnswerActivity },
      }), stubs["./ecies"]);
      mod.initForTest(cancelled);

      await mod.handleRegeneration(
        "0xUser",
        123,
        456,
        457,
        458,
        regenPayload(),
        "0x6b6579",
        fakeEvent(),
      );

      expect(recordAnswerActivity.callCount).to.equal(0);
    });

    it("still records `answer_failed` when the cancellation re-check ALSO fails", async () => {
      // The degraded-RPC window: submitAnswer fails with a generic error (the typed
      // JobAlreadyFinalized revert swallowed by the node), and the catch block's fallback
      // isJobFinalized call fails too. Both graceful returns are bypassed and execution reaches
      // the recording with no way to tell a real failure from a cancellation.
      //
      // Recording is still correct — `answer_failed` means "no answer reached the chain", which
      // holds either way — but this path was previously unexercised, so nothing pinned that it
      // records at all rather than throwing on the way out.
      const base = stubs["./contractUtility"].initializeOracle();
      const finalized = sinon.stub();
      finalized.onCall(0).resolves(false); // pre-flight
      finalized.onCall(1).resolves(false); // post-AI
      finalized.onCall(2).resolves(false); // inside the mutex -> submitAnswer runs
      finalized.rejects(new Error("RPC unavailable")); // the catch's re-check
      const failing = {
        ...base,
        contract: {
          ...base.contract,
          isJobFinalized: finalized,
          submitAnswer: sinon.stub().rejects(new Error("RPC timeout")),
        },
      };
      const recordAnswerActivity = sinon.stub().resolves();
      const mod = withTestKeys(proxyquire("../src/aiAgentOracle", {
        ...stubs,
        "./contractUtility": { initializeOracle: sinon.stub().returns(failing) },
        "./answerActivity": { recordAnswerActivity },
      }), stubs["./ecies"]);
      mod.initForTest(failing);

      await mod
        .handlePrompt("0xUser", 123, 456, 457, payloadFor("hello"), "0x6b6579", fakeEvent())
        .catch(() => {});

      expect(
        finalized.callCount,
        "the catch's re-check must actually have been reached",
      ).to.be.at.least(4);
      expect(recordAnswerActivity.callCount).to.equal(1);
      expect(recordAnswerActivity.firstCall.args[0]).to.include({ kind: "answer_failed" });
    });

    it("records NOTHING for a malformed payload — that is bad input, not an oracle failure", async () => {
      // handleAndRecord drops these silently as malicious input. Recording them contradicts that
      // decision using attacker-controlled input — anyone able to emit malformed payloads could
      // inflate the failure count at will. The catch wraps the whole try, which begins before any
      // chain interaction.
      const { mod, recordAnswerActivity } = loadWithSpy();

      // Not a valid encrypted string, so validatePayload rejects before the mutex is reached.
      const garbage = ethers.toUtf8Bytes("not-an-encrypted-payload");

      await mod
        .handlePrompt("0xUser", 123, 456, 457, garbage, "0x6b6579", fakeEvent())
        .catch(() => {});

      expect(
        recordAnswerActivity.callCount,
        "bad input must not reach the ledger as an oracle failure",
      ).to.equal(0);
    });

    it("records NOTHING for a malformed REGENERATION payload either", async () => {
      // handleRegeneration carries its own gate. Disabling only that one is invisible to the
      // handlePrompt case above — and the exposure is identical, since both catches wrap a try
      // that begins with decrypt + validate.
      const { mod, recordAnswerActivity } = loadWithSpy();
      const garbage = ethers.toUtf8Bytes("not-an-encrypted-payload");

      await mod
        .handleRegeneration("0xUser", 123, 456, 457, 458, garbage, "0x6b6579", fakeEvent())
        .catch(() => {});

      expect(recordAnswerActivity.callCount).to.equal(0);
    });

    it("still records `answer_failed` for a REGENERATION when the re-check also fails", async () => {
      // handleRegeneration has its own catch, its own isBadInputError gate and its own recording.
      // Mirrors the handlePrompt degraded-RPC case so a mutation to either is caught by its own
      // test rather than by the other one happening to cover it.
      const base = stubs["./contractUtility"].initializeOracle();
      const finalized = sinon.stub();
      finalized.onCall(0).resolves(false);
      finalized.onCall(1).resolves(false);
      finalized.onCall(2).resolves(false);
      finalized.rejects(new Error("RPC unavailable"));
      const failing = {
        ...base,
        contract: {
          ...base.contract,
          isJobFinalized: finalized,
          submitAnswer: sinon.stub().rejects(new Error("RPC timeout")),
        },
      };
      const recordAnswerActivity = sinon.stub().resolves();
      const mod = withTestKeys(proxyquire("../src/aiAgentOracle", {
        ...stubs,
        "./contractUtility": { initializeOracle: sinon.stub().returns(failing) },
        "./answerActivity": { recordAnswerActivity },
      }), stubs["./ecies"]);
      mod.initForTest(failing);

      await mod
        .handleRegeneration("0xUser", 123, 456, 457, 458, regenPayload(), "0x6b6579", fakeEvent())
        .catch(() => {});

      expect(finalized.callCount, "the catch's re-check must have been reached").to.be.at.least(4);
      expect(recordAnswerActivity.callCount).to.equal(1);
      expect(recordAnswerActivity.firstCall.args[0]).to.include({ kind: "answer_failed" });
    });

    it("records nothing when the receipt wait fails, the run's own transaction is not found mined, and the job is finalized", async () => {
      // The wait for this run's own transaction throws, and its receipt read by hash shows it was
      // not mined. The job is finalized all the same (a cancellation, or another replica's
      // answer), so the run ends gracefully and records neither an answer nor a failure.
      //
      // The other side, a wait that fails for a transaction that WAS mined, is an answer like any
      // other and is recorded as one: see "ends answered, with the answer frame, when the receipt
      // wait fails but this run's own submission was mined" in aiAgentOracle.stream.test.js.
      // The handler runs to its end here, so the fence strip it calls needs the Brain loaded.
      await require("../src/inboundPrompt").initInboundPrompt();
      const base = stubs["./contractUtility"].initializeOracle();
      const finalized = sinon.stub();
      finalized.onCall(0).resolves(false); // pre-flight
      finalized.onCall(1).resolves(false); // post-AI
      finalized.onCall(2).resolves(false); // inside the mutex -> we submit
      finalized.resolves(true); // the catch's re-check: finalized, but not by this run
      base.provider.getTransactionReceipt.withArgs("0xOwnTx").resolves(null);
      const dropped = {
        ...base,
        contract: {
          ...base.contract,
          isJobFinalized: finalized,
          submitAnswer: sinon.stub().resolves({
            hash: "0xOwnTx",
            wait: sinon.stub().rejects(new Error("connection reset")),
          }),
        },
      };
      const recordAnswerActivity = sinon.stub().resolves();
      const mod = withTestKeys(proxyquire("../src/aiAgentOracle", {
        ...stubs,
        "./contractUtility": { initializeOracle: sinon.stub().returns(dropped) },
        "./answerActivity": { recordAnswerActivity },
      }), stubs["./ecies"]);
      mod.initForTest(dropped);

      await mod.handlePrompt("0xUser", 123, 456, 457, payloadFor("hello"), "0x6b6579", fakeEvent());

      expect(
        base.provider.getTransactionReceipt.calledWith("0xOwnTx"),
        "the run's own transaction is looked up by its hash",
      ).to.equal(true);
      expect(
        recordAnswerActivity.callCount,
        "a submission not found mined is not recorded as an answer",
      ).to.equal(0);
    });

    it("records `answer_failed` when handlePrompt cannot submit", async () => {
      // Neither the success nor the cancelled case touches the catch block, so deleting the
      // recording there was invisible until this existed.
      const { mod, recordAnswerActivity } = loadWithSubmitFailure();

      await mod
        .handlePrompt("0xUser", 123, 456, 457, payloadFor("hello"), "0x6b6579", fakeEvent())
        .catch(() => {}); // rethrows after recording, so handleAndRecord can retry

      expect(recordAnswerActivity.callCount).to.equal(1);
      expect(recordAnswerActivity.firstCall.args[0]).to.include({
        ...DEPLOYMENT,
        kind: "answer_failed",
        answerMessageId: 457,
      });
    });

    it("records `answer_failed` when handleRegeneration cannot submit", async () => {
      const { mod, recordAnswerActivity } = loadWithSubmitFailure();

      await mod
        .handleRegeneration("0xUser", 123, 456, 457, 458, regenPayload(), "0x6b6579", fakeEvent())
        .catch(() => {});

      expect(recordAnswerActivity.callCount).to.equal(1);
      expect(recordAnswerActivity.firstCall.args[0]).to.include({
        ...DEPLOYMENT,
        kind: "answer_failed",
        answerMessageId: 458,
      });
    });

    it("records NOTHING when the user cancels during upload, inside the tx mutex", async () => {
      // handlePrompt checks isJobFinalized three times; only the one inside the mutex matters,
      // because its `return` exits the arrow function and execution continues afterwards with no
      // answer submitted. A stub that always resolves true exits at the FIRST check and never
      // reaches the mutex — so false, false, true is what actually drives this path.
      const cancelled = {
        ...stubs["./contractUtility"].initializeOracle(),
      };
      const finalizedStub = sinon.stub();
      finalizedStub.onCall(0).resolves(false); // pre-flight check
      finalizedStub.onCall(1).resolves(false); // post-AI check
      finalizedStub.resolves(true); // inside the mutex: cancelled while we were uploading
      cancelled.contract = {
        ...cancelled.contract,
        isJobFinalized: finalizedStub,
      };
      const recordAnswerActivity = sinon.stub().resolves();
      const mod = withTestKeys(proxyquire("../src/aiAgentOracle", {
        ...stubs,
        "./contractUtility": { initializeOracle: sinon.stub().returns(cancelled) },
        "./answerActivity": { recordAnswerActivity },
      }), stubs["./ecies"]);
      mod.initForTest(cancelled);

      await mod.handlePrompt("0xUser", 123, 456, 457, payloadFor("hello"), "0x6b6579", fakeEvent());

      expect(
        recordAnswerActivity.callCount,
        "a cancelled prompt is not an answer and must not be recorded as one",
      ).to.equal(0);
    });
  });

  describe("shouldInitializeConversation (orphaned-conversation backstop)", () => {
    // A conversation whose first prompt was cancelled never had ConversationAdded emitted.
    // The dApp is the primary fix (flags such a resend new); this predicate is the oracle's
    // defensive backstop, disambiguating via the conversation's key file existence.
    it("initialises when the client flags the conversation new", () => {
      expect(aiAgentOracle.shouldInitializeConversation({ isNewConversation: true })).to.equal(
        true,
      );
    });

    it("does NOT initialise a normal follow-up that threads off a parent message", () => {
      expect(
        aiAgentOracle.shouldInitializeConversation({
          isNewConversation: false,
          previousMessageCID: "bafkr6iparentaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        }),
      ).to.equal(false);
    });

    it("initialises a parentless non-new prompt when no key file exists yet (orphaned after cancel)", () => {
      expect(
        aiAgentOracle.shouldInitializeConversation({
          isNewConversation: false,
          previousMessageCID: null,
          conversationKeyExists: false,
        }),
      ).to.equal(true);
    });

    it("does NOT re-initialise a parentless prompt when a key file already exists (first-message edit)", () => {
      expect(
        aiAgentOracle.shouldInitializeConversation({
          isNewConversation: false,
          previousMessageCID: null,
          conversationKeyExists: true,
        }),
      ).to.equal(false);
    });

    // Documents the contract: on the orphan path the caller MUST resolve conversationKeyExists.
    // Omitting it falls through to false ("don't initialise") — safe everywhere else, but the
    // caller is responsible for supplying it here so a genuine orphan isn't silently declined.
    it("returns false when conversationKeyExists is omitted (undefined is not 'no key file')", () => {
      expect(
        aiAgentOracle.shouldInitializeConversation({
          isNewConversation: false,
          previousMessageCID: null,
        }),
      ).to.equal(false);
    });
  });

  describe("Oracle Reliability and Startup", () => {
    /** Queue a failed PromptSubmitted the way handleAndRecord does, due now. */
    const seedFailedJob = (overrides = {}) =>
      stateStore.enqueueFailedJob({
        transactionHash: txHash("failed-job"),
        logIndex: 0,
        eventName: "PromptSubmitted",
        blockNumber: 101,
        delayMs: 0,
        ...overrides,
      });

    it("ensureOracleAuthorized should do nothing if the oracle already holds the role", async () => {
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      mockedContract.isOracle.resolves(true);

      await aiAgentOracle.ensureOracleAuthorized();

      expect(mockedContract.addOracle.called).to.be.false;
    });

    it("ensureOracleAuthorized on EVM pages once when the role is missing, and does not exit", async () => {
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      mockedContract.isOracle.resolves(false);

      // Returns: start-up carries on (state store, heartbeat) and the gated steps do the waiting.
      await aiAgentOracle.ensureOracleAuthorized();

      const notAuthorized = stubs["./alerting"].sendAlert
        .getCalls()
        .filter((c) => String(c.args[0]).includes("Oracle Not Authorized"));
      expect(notAuthorized).to.have.lengthOf(1);
      expect(notAuthorized[0].args[1]).to.include("addOracle(0xOracleAddress)");
      // Only the contract owner can grant the role on EVM; the oracle never tries.
      expect(mockedContract.addOracle.called).to.be.false;
    });

    it("ensureOracleAuthorized on Sapphire registers the oracle itself and pages nobody", async () => {
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      aiAgentOracle.initForTest({
        ...stubs["./contractUtility"].initializeOracle(),
        isSapphire: true,
      });
      mockedContract.isOracle.resolves(false);
      mockedContract.addOracle.populateTransaction = sinon.stub().resolves({ data: "0xdata" });

      await aiAgentOracle.ensureOracleAuthorized();

      // Directly on the Sapphire localnet, through the ROFL app anywhere else.
      const registered = mockedContract.addOracle.called || stubs["./roflUtility"].submitTx.called;
      expect(registered, "the oracle registers itself").to.be.true;
      const notAuthorized = stubs["./alerting"].sendAlert
        .getCalls()
        .filter((c) => String(c.args[0]).includes("Oracle Not Authorized"));
      expect(notAuthorized).to.have.lengthOf(0);
    });

    it("start() on EVM begins the heartbeat before it waits for the role, then catches up", async () => {
      process.env.ORACLE_ROLE_RECHECK_MS = "1";
      process.env.EVENT_BATCH_SIZE = "10000";
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      mockedContract.queryFilter.resolves([]);
      // Start-up check and one recheck find no role; then it is granted.
      mockedContract.isOracle.onCall(0).resolves(false);
      mockedContract.isOracle.onCall(1).resolves(false);
      mockedContract.isOracle.resolves(true);

      await aiAgentOracle.start();
      delete process.env.EVENT_BATCH_SIZE;

      // Nothing was scanned before the role was confirmed.
      expect(mockedContract.isOracle.callCount).to.be.at.least(3);
      sinon.assert.callOrder(mockedContract.isOracle, mockedContract.queryFilter);
      // The heartbeat is what tells a waiting oracle from a dead one, so it must not sit behind
      // the wait: it began before the check that found the role granted.
      const heartbeat = stubs["./oracleHeartbeat"].startOracleHeartbeat;
      sinon.assert.calledOnce(heartbeat);
      expect(heartbeat.firstCall.calledBefore(mockedContract.isOracle.getCall(2))).to.be.true;
      // The beat carries the tool servers' state, and taking it is one of the times the watch
      // looks for a lost server.
      const observed = heartbeat.firstCall.args[0].observeToolServers();
      expect(observed).to.have.all.keys("servers", "calls", "rejectedRuns");
      expect(observed.servers).to.have.property("coingecko_mcp_local");
    });

    it("start() with no stored cursor fixes its starting block before it waits for the role", async () => {
      process.env.ORACLE_ROLE_RECHECK_MS = "1";
      process.env.EVENT_BATCH_SIZE = "20000";
      const { contract: mockedContract, provider: mockedProvider } =
        stubs["./contractUtility"].initializeOracle();
      mockedContract.queryFilter.resolves([]);
      // The head is 10,000 when the oracle boots and 20,000 by the time the role is granted.
      mockedProvider.getBlockNumber.resolves(20000);
      mockedProvider.getBlockNumber.onCall(0).resolves(10000);
      // 2-second blocks: the one-hour look-back is 1,800 blocks.
      mockedProvider.getBlock.callsFake(async (n) => ({ timestamp: n * 2 }));
      // What the store holds while the oracle is still waiting: a restart then must resume from
      // the same place, not from a look-back measured at the later restart.
      let cursorDuringWait;
      mockedContract.isOracle.onCall(0).resolves(false);
      mockedContract.isOracle.onCall(1).callsFake(async () => {
        cursorDuringWait = await stateStore.loadCursor();
        return false;
      });
      mockedContract.isOracle.resolves(true);
      // The depth is set here, so neither the network's default nor a developer's own settings
      // file decides the numbers below.
      const depthBefore = process.env.EVENT_CONFIRMATION_BLOCKS;
      process.env.EVENT_CONFIRMATION_BLOCKS = "1";

      try {
        await aiAgentOracle.start();
      } finally {
        delete process.env.EVENT_BATCH_SIZE;
        if (depthBefore === undefined) delete process.env.EVENT_CONFIRMATION_BLOCKS;
        else process.env.EVENT_CONFIRMATION_BLOCKS = depthBefore;
      }

      // Look-back of 1,800 blocks from the boot head: 10,000 - 1,800 = 8,200 is the first block
      // scanned, so 8,199 is the last block treated as done.
      expect(cursorDuringWait).to.equal(8199);
      // Prompts submitted during the wait (blocks 10,001 to 20,000) are scanned, from the block
      // fixed at boot up to the settled head once the role is held: 20,000 less the depth of 1
      // set above = 19,999.
      const [, firstFrom, firstTo] = mockedContract.queryFilter.firstCall.args;
      expect(firstFrom).to.equal(8200);
      expect(firstTo).to.equal(19999);
      expect(await stateStore.loadCursor()).to.equal(19999);
    });

    it("start() does not write a starting block over a cursor it could not read", async () => {
      process.env.ORACLE_ROLE_RECHECK_MS = "1";
      process.env.EVENT_BATCH_SIZE = "20000";
      const { contract: mockedContract, provider: mockedProvider } =
        stubs["./contractUtility"].initializeOracle();
      mockedContract.queryFilter.resolves([]);
      mockedProvider.getBlockNumber.resolves(10000);
      // 2-second blocks: the one-hour look-back is 1,800 blocks.
      mockedProvider.getBlock.callsFake(async (n) => ({ timestamp: n * 2 }));
      // A cursor exists, but the read fails at boot while writes still work.
      await stateStore.advanceCursor(5000);
      resumeCursorOverride = async ({ onUnavailable }) => {
        await onUnavailable(new Error("read timed out"));
        return { cursor: null, source: "unavailable" };
      };
      let cursorDuringWait;
      mockedContract.isOracle.onCall(0).resolves(false);
      mockedContract.isOracle.onCall(1).callsFake(async () => {
        cursorDuringWait = await stateStore.loadCursor();
        return false;
      });
      mockedContract.isOracle.resolves(true);

      try {
        await aiAgentOracle.start();
      } finally {
        resumeCursorOverride = undefined;
        delete process.env.EVENT_BATCH_SIZE;
      }

      // Still the real cursor during the wait: a restart with the store readable again resumes
      // from 5,000 rather than from the look-back (10,000 - 1,800 - 1 = 8,199).
      expect(cursorDuringWait).to.equal(5000);
    });

    describe("losing the oracle role while running", () => {
      // The revert an oracle gets from the agent when it does not hold the role.
      const UNAUTHORIZED_SELECTOR = ethers.id("UnauthorizedOracle()").slice(0, 10);
      const unauthorizedRevert = () =>
        Object.assign(new Error("execution reverted"), { data: UNAUTHORIZED_SELECTOR });
      const fatalAlerts = () =>
        stubs["./alerting"].sendAlert
          .getCalls()
          .filter((c) => String(c.args[0]).includes("Oracle Fatal Error"));
      let mockedContract;
      let mockedProvider;

      beforeEach(() => {
        process.env.ORACLE_ROLE_RECHECK_MS = "1";
        mockedContract = stubs["./contractUtility"].initializeOracle().contract;
        mockedProvider = stubs["./contractUtility"].initializeOracle().provider;
        mockedContract.interface.getError = (name) =>
          name === "UnauthorizedOracle" ? { selector: UNAUTHORIZED_SELECTOR } : null;
        // The role is missing unless a test grants it.
        mockedContract.isOracle.resolves(false);
      });

      /** From now on: `stillMissing` rechecks find no role, then it is granted. */
      const grantRoleAfter = (stillMissing) => {
        mockedContract.isOracle.resetHistory();
        for (let call = 0; call < stillMissing; call++) {
          mockedContract.isOracle.onCall(call).resolves(false);
        }
        mockedContract.isOracle.onCall(stillMissing).resolves(true);
      };

      // What ethers gives when the revert happens as the transaction is mined rather than at gas
      // estimation: a receipt, and no revert data at all.
      const minedRevert = () =>
        Object.assign(new Error("transaction execution reverted"), {
          code: "CALL_EXCEPTION",
          data: null,
          receipt: { status: 0 },
        });

      const eventFor = (name) => ({
        blockNumber: 101,
        transactionHash: txHash(name),
        index: 0,
        args: [],
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      });

      /** A queued prompt whose receipt and log resolve, so a retry reaches submitAnswer. */
      const seedRetryablePrompt = async (name) => {
        const payload = ethers.toUtf8Bytes(
          createEncryptedString(
            { promptText: "held while unauthorized", isNewConversation: true },
            FAKE_SESSION_KEY,
          ),
        );
        const tx = txHash(name);
        await seedFailedJob({ transactionHash: tx, logIndex: 0, blockNumber: 101 });
        mockedProvider.getTransactionReceipt.resolves({
          logs: [{ address: "0x000000000000000000000000000000000000C0dE", index: 0, transactionHash: tx }],
          blockNumber: 101,
          transactionHash: tx,
        });
        mockedContract.interface.parseLog.returns({
          name: "PromptSubmitted",
          args: ["0xUser", 1, 2, 3, payload, "0x6b6579"],
        });
        mockedProvider.getBlock.resolves({ timestamp: Date.now() });
      };

      it("queues the event for retry instead of dropping it as fatal", async () => {
        const event = eventFor("role-lost");

        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          sinon.stub().rejects(unauthorizedRevert()),
          event,
        );

        expect(fatalAlerts(), "a lost role is not a fatal error").to.have.lengthOf(0);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
        sinon.assert.calledWithMatch(
          stubs["./alerting"].sendAlert,
          "CRITICAL: Oracle Not Authorized",
        );
      });

      it("pages once for a batch of events that all hit the lost role", async () => {
        // Already being answered together when the role went; each is refused in turn.
        await Promise.all(
          ["lost-a", "lost-b", "lost-c"].map((name) =>
            aiAgentOracle.handleAndRecord(
              "PromptSubmitted",
              sinon.stub().rejects(unauthorizedRevert()),
              eventFor(name),
            ),
          ),
        );

        const pages = stubs["./alerting"].sendAlert
          .getCalls()
          .filter((c) => String(c.args[0]).includes("Oracle Not Authorized"));
        expect(pages).to.have.lengthOf(1);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 3, exhausted: 0 });
      });

      it("does not count a retry that hits the lost role as a failed attempt", async () => {
        await seedRetryablePrompt("retry-unauthorized");
        mockedContract.submitAnswer.rejects(unauthorizedRevert());
        // The role is there when the pass starts and gone when the answer is submitted; once the
        // loss is confirmed the pass waits, so grant it again for the pass to end.
        mockedContract.isOracle.resetHistory();
        mockedContract.isOracle.onCall(0).resolves(false);
        mockedContract.isOracle.resolves(true);

        await aiAgentOracle.retryFailedJobs();

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
        // The job keeps its lease; once that runs out it is offered again, attempts untouched.
        storeClock.ms += 24 * 60 * 60 * 1000;
        const [job] = await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 });
        expect(job.attempts).to.equal(0);
      });

      it("does not count a retry refused in a moment the role was gone, even if it is back", async () => {
        await seedRetryablePrompt("retry-refused-role-back");
        mockedContract.submitAnswer.rejects(unauthorizedRevert());
        // Refused, but the owner has granted the role again by the time the oracle asks.
        mockedContract.isOracle.resolves(true);

        await aiAgentOracle.retryFailedJobs();

        sinon.assert.neverCalledWithMatch(stubs["./alerting"].sendAlert, "Oracle Not Authorized");
        storeClock.ms += 24 * 60 * 60 * 1000;
        const [job] = await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 });
        expect(job.attempts).to.equal(0);
      });

      it("holds the retry pass until the role is back, then answers the queued prompt", async () => {
        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          sinon.stub().rejects(unauthorizedRevert()),
          eventFor("role-lost-then-restored"),
        );
        // Drop that queue entry: this test follows one prompt it can resolve end to end.
        storeClock.ms += 24 * 60 * 60 * 1000;
        const [first] = await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 });
        await stateStore.completeJob(first.id);
        await seedRetryablePrompt("answered-after-restore");
        grantRoleAfter(1);

        await aiAgentOracle.retryFailedJobs();

        expect(mockedContract.isOracle.callCount).to.equal(2);
        // Nothing was submitted before the role was confirmed.
        sinon.assert.callOrder(mockedContract.isOracle, mockedContract.submitAnswer);
        expect(mockedContract.submitAnswer.calledOnce).to.be.true;
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });

      it("recognises a revert at mining time, which carries no reason, by asking the chain", async () => {
        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          sinon.stub().rejects(minedRevert()),
          eventFor("mined-revert-role-gone"),
        );

        expect(fatalAlerts()).to.have.lengthOf(0);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
        sinon.assert.calledWithMatch(
          stubs["./alerting"].sendAlert,
          "CRITICAL: Oracle Not Authorized",
        );
      });

      it("leaves a reasonless revert fatal when the oracle does hold the role", async () => {
        mockedContract.isOracle.resolves(true);

        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          sinon.stub().rejects(minedRevert()),
          eventFor("mined-revert-other-cause"),
        );

        expect(fatalAlerts()).to.have.lengthOf(1);
        sinon.assert.neverCalledWithMatch(stubs["./alerting"].sendAlert, "Oracle Not Authorized");
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });

      it("queues the event without paging when the role is already back", async () => {
        // Refused, but by the time the oracle asks, the owner has granted the role again.
        mockedContract.isOracle.resolves(true);

        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          sinon.stub().rejects(unauthorizedRevert()),
          eventFor("refused-then-granted"),
        );

        expect(fatalAlerts()).to.have.lengthOf(0);
        sinon.assert.neverCalledWithMatch(stubs["./alerting"].sendAlert, "Oracle Not Authorized");
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      });

      it("does not take the selector from the transaction's own calldata or the message", async () => {
        mockedContract.isOracle.resolves(true);
        const lookalike = Object.assign(new Error(`bad thing ${UNAUTHORIZED_SELECTOR}`), {
          transaction: { data: UNAUTHORIZED_SELECTOR + "00".repeat(32) },
        });

        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          sinon.stub().rejects(lookalike),
          eventFor("selector-lookalike"),
        );

        expect(mockedContract.isOracle.called, "not even a candidate").to.be.false;
        expect(fatalAlerts()).to.have.lengthOf(1);
      });

      it("holds an event that was already queued, before any work is spent on it", async () => {
        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          sinon.stub().rejects(unauthorizedRevert()),
          eventFor("first-to-hit"),
        );
        grantRoleAfter(1);
        const handler = sinon.stub().resolves();

        await aiAgentOracle.handleAndRecord("PromptSubmitted", handler, eventFor("queued-behind"));

        expect(mockedContract.isOracle.callCount).to.equal(2);
        sinon.assert.callOrder(mockedContract.isOracle, mockedContract.isOracle, handler);
      });

      it("holds the catch-up scan until the role is back", async () => {
        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          sinon.stub().rejects(unauthorizedRevert()),
          eventFor("lost-before-catch-up"),
        );
        grantRoleAfter(1);
        mockedContract.queryFilter.resolves([]);

        await aiAgentOracle.processPastEvents(1, 10);

        expect(mockedContract.isOracle.callCount).to.equal(2);
        sinon.assert.callOrder(mockedContract.isOracle, mockedContract.queryFilter);
      });

      it("tells a Sapphire operator to restart, not to ask the owner", async () => {
        aiAgentOracle.initForTest({
          ...stubs["./contractUtility"].initializeOracle(),
          isSapphire: true,
        });
        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          sinon.stub().rejects(unauthorizedRevert()),
          eventFor("sapphire-role-lost"),
        );

        const page = stubs["./alerting"].sendAlert
          .getCalls()
          .find((c) => String(c.args[0]).includes("Oracle Not Authorized"));
        expect(page.args[1]).to.include("Restart the oracle");
        expect(page.args[1]).to.not.include("contract owner must call");
      });
    });

    it("processPastEvents should correctly route all event types", async () => {
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      const getBlock = () => Promise.resolve({ timestamp: Date.now() });

      // Define clear, named constants for all event arguments
      const USER_ADDRESS = "0xUser";
      const ROFL_ENCRYPTED_KEY = "0x4b6579";
      const CONVERSATION_ID = 1;

      // Constants for PromptSubmitted
      const PROMPT_MESSAGE_ID = 2;
      const PROMPT_ANSWER_ID = 3;

      // Constants for RegenerationRequested
      const REGEN_ORIGINAL_ANSWER_ID = 4;
      const REGEN_NEW_ANSWER_ID = 5;

      // Constants for BranchRequested
      const BRANCH_POINT_MESSAGE_ID = 6;
      const NEW_CONVERSATION_ID = 7;

      // Create specific payloads that match what each handler expects after decryption.
      const promptPayload = ethers.toUtf8Bytes(
        createEncryptedString(
          {
            promptText: "Hello world",
            isNewConversation: true,
            previousMessageId: null,
            previousMessageCID: null,
          },
          FAKE_SESSION_KEY,
        ),
      );
      const regenPayload = ethers.toUtf8Bytes(
        createEncryptedString(
          {
            instructions: "Make it shorter",
            promptMessageCID: "bafkr6ipromptaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            originalAnswerMessageCID: "bafkr6iprevansweraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          },
          FAKE_SESSION_KEY,
        ),
      );
      const branchPayload = ethers.toUtf8Bytes(
        createEncryptedString({ originalTitle: "My Conversation" }, FAKE_SESSION_KEY),
      );
      const metadataPayload = ethers.toUtf8Bytes(
        createEncryptedString({ title: "A New Title", isDeleted: true }, FAKE_SESSION_KEY),
      );

      // Create fake events for each type with valid arguments and methods.
      const fakePromptEvent = {
        eventName: "PromptSubmitted",
        args: [
          USER_ADDRESS,
          CONVERSATION_ID,
          PROMPT_MESSAGE_ID,
          PROMPT_ANSWER_ID,
          promptPayload,
          ROFL_ENCRYPTED_KEY,
        ],
        blockNumber: 1,
        transactionIndex: 1,
        getBlock,
      };
      const fakeRegenEvent = {
        eventName: "RegenerationRequested",
        args: [
          USER_ADDRESS,
          CONVERSATION_ID,
          PROMPT_MESSAGE_ID,
          REGEN_ORIGINAL_ANSWER_ID,
          REGEN_NEW_ANSWER_ID,
          regenPayload,
          ROFL_ENCRYPTED_KEY,
        ],
        blockNumber: 1,
        transactionIndex: 2,
        getBlock,
      };
      const fakeBranchEvent = {
        eventName: "BranchRequested",
        args: [
          USER_ADDRESS,
          CONVERSATION_ID,
          BRANCH_POINT_MESSAGE_ID,
          NEW_CONVERSATION_ID,
          branchPayload,
          ROFL_ENCRYPTED_KEY,
        ],
        blockNumber: 2,
        index: 0,
        transactionIndex: 1,
        getBlock,
      };
      const fakeMetadataEvent = {
        eventName: "MetadataUpdateRequested",
        args: [USER_ADDRESS, CONVERSATION_ID, metadataPayload, ROFL_ENCRYPTED_KEY],
        blockNumber: 3,
        index: 0,
        transactionIndex: 1,
        getBlock,
      };

      // One query returns all four event types; the routing is by each event's name.
      mockedContract.queryFilter.resolves([
        fakePromptEvent,
        fakeRegenEvent,
        fakeBranchEvent,
        fakeMetadataEvent,
      ]);

      // This makes the test a true integration test of the routing logic.
      await aiAgentOracle.processPastEvents(1, 10);

      expect(mockedContract.queryFilter.callCount, "one log query for the whole range").to.equal(1);
      expect(mockedContract.queryFilter.firstCall.args).to.deep.equal([
        [
          [
            "topic:PromptSubmitted",
            "topic:RegenerationRequested",
            "topic:BranchRequested",
            "topic:MetadataUpdateRequested",
          ],
        ],
        1,
        10,
      ]);

      // Assert that the final contract submission method for each handler was called.
      expect(mockedContract.submitAnswer.callCount).to.equal(2); // Prompt and Regen
      expect(mockedContract.submitBranch.calledOnce).to.be.true;
      expect(mockedContract.submitConversationMetadata.calledOnce).to.be.true;
    });

    it("retryFailedJobs should re-run a job from the queue", async () => {
      // Define clear, named constants for the event arguments
      const user = "0xUser";
      const conversationId = 1;
      const promptMessageId = 2;
      const answerMessageId = 3;
      const roflEncryptedKey = "0x6b6579";

      const fakePayload = { promptText: "hello from retry", isNewConversation: true };
      const fakePayloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(fakePayload, FAKE_SESSION_KEY),
      );
      const eventArgs = [
        user,
        conversationId,
        promptMessageId,
        answerMessageId,
        fakePayloadBytes,
        roflEncryptedKey,
      ];
      const tx = txHash("retry-rerun");
      await seedFailedJob({ transactionHash: tx, logIndex: 1, blockNumber: 101 });
      const mockedProvider = stubs["./contractUtility"].initializeOracle().provider;
      mockedProvider.getTransactionReceipt.resolves({
        logs: [
          // Same transaction, same contract, a different log: the index must pick the right one.
          { address: "0x000000000000000000000000000000000000C0dE", index: 0, transactionHash: tx, which: "other" },
          { address: "0x000000000000000000000000000000000000C0dE", index: 1, transactionHash: tx, which: "ours" },
        ],
        blockNumber: 101,
        transactionHash: tx,
      });
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      mockedContract.interface.parseLog.callsFake((log) =>
        log.which === "ours" ? { name: "PromptSubmitted", args: eventArgs } : null,
      );
      mockedProvider.getBlock.resolves({ timestamp: Date.now() });

      // Invoke the retry logic and assert that the intended side-effect occurs.
      await aiAgentOracle.retryFailedJobs();

      // Assert that the ultimate side-effect (submitting an answer) happened.
      expect(mockedContract.submitAnswer.calledOnce).to.be.true;

      // ...and the job is gone from the queue.
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("drops a retried job whose event turns out to be bad input, instead of retrying it to exhaustion", async () => {
      const fakePayload = {
        promptText: "retried, then refused",
        isNewConversation: false,
        previousMessageCID: "not a content id",
      };
      const eventArgs = [
        "0xUser",
        1,
        2,
        3,
        ethers.toUtf8Bytes(createEncryptedString(fakePayload, FAKE_SESSION_KEY)),
        "0x6b6579",
      ];
      const tx = txHash("retry-bad-input");
      await seedFailedJob({ transactionHash: tx, logIndex: 0, blockNumber: 101 });
      const mockedProvider = stubs["./contractUtility"].initializeOracle().provider;
      mockedProvider.getTransactionReceipt.resolves({
        logs: [{ address: "0x000000000000000000000000000000000000C0dE", index: 0, transactionHash: tx }],
        blockNumber: 101,
        transactionHash: tx,
      });
      mockedProvider.getBlock.resolves({ timestamp: Date.now() });
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      mockedContract.interface.parseLog.returns({ name: "PromptSubmitted", args: eventArgs });

      await aiAgentOracle.retryFailedJobs();

      expect(mockedContract.submitAnswer.called).to.equal(false);
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      const critical = stubs["./alerting"].sendAlert
        .getCalls()
        .filter((call) => String(call.args[0]).includes("CRITICAL"));
      expect(critical).to.deep.equal([]);
    });

    it("should stop retrying a job after max retries, keeping it as exhausted", async () => {
      await seedFailedJob();
      await failJobAttempts(stateStore, 9); // The next attempt is the last

      const mockedProvider = stubs["./contractUtility"].initializeOracle().provider;
      // Simulate the job failing again (e.g., RPC is down)
      mockedProvider.getTransactionReceipt.rejects(new Error("RPC Down"));

      await aiAgentOracle.retryFailedJobs();

      // Assert a critical alert was sent for the given-up job.
      sinon.assert.calledWithMatch(
        stubs["./alerting"].sendAlert,
        "CRITICAL: Job Failed Permanently",
      );

      // Kept on record for manual follow-up, but never handed out to a retry again.
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 1 });
      storeClock.ms += 365 * 24 * 60 * 60 * 1000;
      expect(await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 })).to.deep.equal([]);
    });

    it("should re-queue a job if the event log cannot be parsed from the receipt", async () => {
      await seedFailedJob();
      const mockedProvider = stubs["./contractUtility"].initializeOracle().provider;
      // The log at the job's index belongs to another contract, so it is not ours to parse.
      mockedProvider.getTransactionReceipt.resolves({
        logs: [{ address: "0xsomeOtherAddress", index: 0 }],
      });

      // Explicitly stub parseLog to return null for the un-matching log address.
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      mockedContract.interface.parseLog.returns(null);

      await aiAgentOracle.retryFailedJobs();

      // The job should fail and be re-queued, not dropped.
      expect(stubs["./alerting"].sendAlert.called).to.be.false;
      expect(stubs["./storage/storage"].uploadData.called).to.be.false;
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      storeClock.ms += 24 * 60 * 60 * 1000;
      const [requeued] = await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 });
      expect(requeued.attempts).to.equal(1);
      expect(requeued.lastError).to.include("Could not re-parse");
    });

    it("records a parse error of a retried event without the address it carries", async () => {
      const key = "Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Jh1Gf0Ed";
      await seedFailedJob();
      const mockedProvider = stubs["./contractUtility"].initializeOracle().provider;
      mockedProvider.getTransactionReceipt.resolves({
        logs: [{ address: "0x000000000000000000000000000000000000C0dE", index: 0 }],
      });
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      mockedContract.interface.parseLog.throws(
        new Error(`could not decode, see https://rpc.example/v2/${key}`),
      );

      await aiAgentOracle.retryFailedJobs();

      storeClock.ms += 24 * 60 * 60 * 1000;
      const [requeued] = await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 });
      expect(requeued.lastError).to.include("Could not re-parse");
      expect(requeued.lastError).to.include("could not decode");
      expect(requeued.lastError).to.not.include(key);
    });

    it("should correctly calculate exponential backoff for a failed retry", async () => {
      await seedFailedJob();
      await failJobAttempts(stateStore, 1); // Second retry attempt (first was #0)
      stubs["./contractUtility"]
        .initializeOracle()
        .provider.getTransactionReceipt.rejects(new Error("RPC still down"));

      await aiAgentOracle.retryFailedJobs();

      // The store's clock is frozen, so the next attempt is due at exactly now + delay.
      const BASE_RETRY_DELAY_MS = 30 * 1000;
      const expectedDelay = BASE_RETRY_DELAY_MS * Math.pow(2, 2);
      storeClock.ms += expectedDelay - 1;
      expect(await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 })).to.deep.equal([]);
      storeClock.ms += 1;
      const [job] = await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 });
      expect(job.attempts).to.equal(2);
    });
  });

  describe("getSessionKey", () => {
    it("should retrieve key from payload for EVM", async () => {
      const roflEncryptedKey = "0x" + Buffer.from("encryptedKey").toString("hex");
      const key = await aiAgentOracle.getSessionKey(null, roflEncryptedKey, null);
      expect(stubs["./ecies"].eciesDecrypt.calledOnce).to.be.true;
      expect(key).to.deep.equal(FAKE_SESSION_KEY);
    });

    it("should retrieve key from payload for Sapphire", async () => {
      // For Sapphire, we re-initialize with a Sapphire-configured mock.
      aiAgentOracle.initForTest({ isSapphire: true });

      const payload = JSON.stringify({ sessionKey: "0x" + FAKE_SESSION_KEY.toString("hex") });
      const key = await aiAgentOracle.getSessionKey(payload, null, null);
      expect(key).to.deep.equal(FAKE_SESSION_KEY);
    });

    it("should fall back to storage query if key is not in payload", async () => {
      const convId = "123";
      stubs["./storage/storage"].queryTransactionByTags.resolves("fake_key_cid");
      stubs["./storage/storage"].fetchData.resolves("0xRoflEncryptedKeyFromStorage");

      const key = await aiAgentOracle.getSessionKey(null, null, convId);

      // Assert that the fallback to storage was used.
      expect(stubs["./storage/storage"].queryTransactionByTags.calledOnce).to.be.true;
      const queryArgs = stubs["./storage/storage"].queryTransactionByTags.firstCall.args[0];
      // Chain, the agent contract (lower case) and the conversation.
      expect(queryArgs).to.deep.include({
        name: "SenseAI-Key-For-Conversation",
        value: `1-0x000000000000000000000000000000000000c0de-${convId}`,
      });

      expect(stubs["./storage/storage"].fetchData.calledOnceWith("fake_key_cid")).to.be.true;
      expect(stubs["./ecies"].eciesDecrypt.calledOnce).to.be.true;
      expect(key).to.deep.equal(FAKE_SESSION_KEY);
    });

    it("should throw if key cannot be found in payload or storage", async () => {
      stubs["./storage/storage"].queryTransactionByTags.resolves(null); // Key not in storage
      try {
        await aiAgentOracle.getSessionKey(null, null, "123");
        expect.fail("Should have thrown");
      } catch (error) {
        // None sent and none stored: the sender's doing.
        expect(error.name).to.equal("BadInputError");
        expect(error.message).to.include("No session key for conversation 123");
      }
    });
  });

  describe("handlePrompt (EVM)", () => {
    it("should handle a new conversation correctly", async () => {
      const user = "0xUserAddress";
      const conversationId = 123;
      const promptMessageId = 456;
      const answerMessageId = 457;
      const roflEncryptedKey = "0x656e63727970746564";

      const clientPayload = {
        promptText: "Hello world",
        isNewConversation: true,
        previousMessageId: null,
        previousMessageCID: null,
      };

      // Encrypt the payload as the frontend client would.
      const encryptedPayloadString = createEncryptedString(clientPayload, FAKE_SESSION_KEY);
      const payloadBytes = ethers.toUtf8Bytes(encryptedPayloadString);

      const fakeEvent = {
        blockNumber: 1,
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };

      await aiAgentOracle.handlePrompt(
        user,
        conversationId,
        promptMessageId,
        answerMessageId,
        payloadBytes,
        roflEncryptedKey,
        fakeEvent,
      );

      // A new conversation should upload 6 files: Key, Conversation, Metadata, Prompt, Search, and Answer.
      expect(stubs["./storage/storage"].uploadData.callCount).to.equal(6);

      // The key file should be uploaded with specific identifying tags.
      const keyUploadArgs = stubs["./storage/storage"].uploadData.getCall(0).args;
      expect(keyUploadArgs[1]).to.deep.include({
        name: "Content-Type",
        value: "application/rofl-key",
      });
      expect(keyUploadArgs[1]).to.deep.include({
        name: "SenseAI-Key-For-Conversation",
        value: `1-0x000000000000000000000000000000000000c0de-${conversationId}`,
      });

      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      expect(mockedContract.submitAnswer.calledOnce).to.be.true;

      const cidBundle = mockedContract.submitAnswer.firstCall.args[2];
      expect(cidBundle.conversationCID).to.include("fake_cid_");
      expect(cidBundle.metadataCID).to.include("fake_cid_");
      expect(cidBundle.promptMessageCID).to.include("fake_cid_");
      expect(cidBundle.answerMessageCID).to.include("fake_cid_");
      expect(cidBundle.searchDeltaCID).to.include("fake_cid_");
    });

    it("should handle an existing conversation correctly (sequential uploads)", async () => {
      const user = "0xUserAddress";
      const conversationId = 123;
      const promptMessageId = 458;
      const answerMessageId = 459;
      const roflEncryptedKey = "0x656e63727970746564";

      const clientPayload = {
        promptText: "Follow up question",
        isNewConversation: false,
        previousMessageId: "msg_457",
        previousMessageCID: "bafkr6iprevansweraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      };

      const encryptedPayloadString = createEncryptedString(clientPayload, FAKE_SESSION_KEY);
      const payloadBytes = ethers.toUtf8Bytes(encryptedPayloadString);

      const fakeEvent = {
        blockNumber: 2,
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };

      await aiAgentOracle.handlePrompt(
        user,
        conversationId,
        promptMessageId,
        answerMessageId,
        payloadBytes,
        roflEncryptedKey,
        fakeEvent,
      );

      // An existing conversation should only upload 3 files: Prompt, Answer, and SearchDelta.
      expect(stubs["./storage/storage"].uploadData.callCount).to.equal(3);

      // The final answer should be submitted to the contract.
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      expect(mockedContract.submitAnswer.calledOnce).to.be.true;

      const cidBundle = mockedContract.submitAnswer.firstCall.args[2];
      expect(cidBundle.conversationCID).to.equal("");
      expect(cidBundle.metadataCID).to.equal("");
      expect(cidBundle.promptMessageCID).to.include("fake_cid_");
      expect(cidBundle.answerMessageCID).to.include("fake_cid_");
      expect(cidBundle.searchDeltaCID).to.include("fake_cid_");
    });

    it("stores nothing, submits nothing and tells Sentry when every tier fails", async () => {
      // Every AI provider's API is down.
      stubs["node-fetch"].resolves({
        ok: false,
        status: 503,
      });
      process.env.CHAIN_GPT_API_KEY = "fake-key";

      const clientPayload = {
        promptText: "Hello world",
        isNewConversation: true,
        previousMessageId: null,
        previousMessageCID: null,
      };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );
      const fakeEvent = { getBlock: () => Promise.resolve({ timestamp: 1 }), blockNumber: 1 };

      let thrown;
      await aiAgentOracle
        .handlePrompt("0xUser", 1, 2, 3, payloadBytes, "0x6b6579", fakeEvent)
        .catch((error) => {
          thrown = error;
        });

      expect(thrown, "no answer is an error, not an answer").to.exist;
      expect(thrown.name).to.equal("NoModelAnswerError");
      expect(isRetryableError(thrown)).to.equal(true);
      // Not even the key file or the prompt: a new conversation is stored with its first answer.
      expect(stubs["./storage/storage"].uploadData.called).to.equal(false);
      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      expect(mockedContract.submitAnswer.called).to.equal(false);
      // The shared ElizaOS stand-in has no agent database, so the agent tier is refused at its
      // sweep, and that refusal is reported on its own (agent_memory_sweep, covered in
      // agentMemory.test.js). It is not a report about this run's answer and is left out here.
      const tags = stubs["@sentry/node"].captureException
        .getCalls()
        .map((call) => call.args[1]?.tags?.site)
        .filter((site) => site !== "agent_memory_sweep");
      // One report per failure, from where the provider failed: the handler adds no second one.
      expect(tags).to.deep.equal(["ai_all_tiers_failed"]);
    });
  });

  describe("handlePrompt (Sapphire)", () => {
    let sapphireComponents;

    beforeEach(() => {
      sapphireComponents = {
        provider: { getNetwork: sinon.stub().resolves({ chainId: 1 }) },
        signer: { address: "0xOracleAddress" },
        contract: {
          target: "0x000000000000000000000000000000000000C0dE",
          submitAnswer: sinon
            .stub()
            .resolves({ wait: () => Promise.resolve({ hash: "0xTxHash" }) }),
          isJobFinalized: sinon.stub().resolves(false),
        },
        isSapphire: true,
      };
      aiAgentOracle.initForTest(sapphireComponents);
    });

    it("should handle a new conversation on Sapphire correctly", async () => {
      const user = "0xUserAddress";
      const conversationId = 123;
      const promptMessageId = 456;
      const answerMessageId = 457;

      // CORRECTED PAYLOAD: The client now only sends the raw sessionKey for Sapphire.
      const clientPayload = {
        promptText: "Hello Sapphire",
        isNewConversation: true,
        previousMessageId: null,
        previousMessageCID: null,
        sessionKey: "0x" + FAKE_SESSION_KEY.toString("hex"),
      };
      const payloadString = JSON.stringify(clientPayload);
      const fakeEvent = {
        blockNumber: 1,
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };

      await aiAgentOracle.handlePrompt(
        user,
        conversationId,
        promptMessageId,
        answerMessageId,
        payloadString,
        null, // roflEncryptedKey is null for Sapphire; it's inside the payload.
        fakeEvent,
      );

      expect(stubs["./storage/storage"].uploadData.callCount).to.equal(6);

      // Verify the key was encrypted and uploaded via eciesEncrypt.
      const keyUploadArgs = stubs["./storage/storage"].uploadData.getCall(0).args;
      expect(stubs["./ecies"].eciesEncrypt.calledOnce).to.be.true;
      const sessionKeyArg = stubs["./ecies"].eciesEncrypt.firstCall.args[1];
      expect(Buffer.from(sessionKeyArg)).to.deep.equal(
        Buffer.from(clientPayload.sessionKey.slice(2), "hex"),
      );
      // Key is hex-encoded before upload so fetchData's text() round-trip is lossless.
      expect(keyUploadArgs[0]).to.deep.equal(Buffer.from(FAKE_ENCRYPTED_KEY.toString("hex")));

      expect(sapphireComponents.contract.submitAnswer.calledOnce).to.be.true;

      const cidBundle = sapphireComponents.contract.submitAnswer.firstCall.args[2];
      expect(cidBundle.conversationCID).to.include("fake_cid_");
      expect(cidBundle.metadataCID).to.include("fake_cid_");
      expect(cidBundle.promptMessageCID).to.include("fake_cid_");
      expect(cidBundle.answerMessageCID).to.include("fake_cid_");
      expect(cidBundle.searchDeltaCID).to.include("fake_cid_");
    });

    it("should handle an existing conversation on Sapphire correctly", async () => {
      const user = "0xUserAddress";
      const conversationId = 123;
      const promptMessageId = 458;
      const answerMessageId = 459;
      const clientPayload = {
        promptText: "Follow up question",
        isNewConversation: false,
        previousMessageId: "msg_457",
        previousMessageCID: "bafkr6iprevansweraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        sessionKey: "0x" + FAKE_SESSION_KEY.toString("hex"),
      };
      const payloadString = JSON.stringify(clientPayload);
      const fakeEvent = {
        blockNumber: 2,
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };

      await aiAgentOracle.handlePrompt(
        user,
        conversationId,
        promptMessageId,
        answerMessageId,
        payloadString,
        null,
        fakeEvent,
      );

      expect(stubs["./storage/storage"].uploadData.callCount).to.equal(3);
      expect(sapphireComponents.contract.submitAnswer.calledOnce).to.be.true;

      // PARITY: Check that the sparse CID bundle matches the EVM existing conversation structure.
      const cidBundle = sapphireComponents.contract.submitAnswer.firstCall.args[2];
      expect(cidBundle.conversationCID).to.equal("");
      expect(cidBundle.metadataCID).to.equal("");
      expect(cidBundle.promptMessageCID).to.include("fake_cid_");
      expect(cidBundle.answerMessageCID).to.include("fake_cid_");
      expect(cidBundle.searchDeltaCID).to.include("fake_cid_");
    });
  });

  describe("Other Handlers", () => {
    it("should handle a regeneration request", async () => {
      const user = "0xUser";
      const conversationId = 123;
      const promptMessageId = 456;
      const originalAnswerMessageId = 457;
      const newAnswerMessageId = 458;
      const roflEncryptedKey = "0x6b6579";
      const clientPayload = {
        instructions: "Make it shorter",
        promptMessageCID: "bafkr6ipromptaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        originalAnswerMessageCID: "bafkr6iprevansweraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );
      const fakeEvent = {
        blockNumber: 3,
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };

      await aiAgentOracle.handleRegeneration(
        user,
        conversationId,
        promptMessageId,
        originalAnswerMessageId,
        newAnswerMessageId,
        payloadBytes,
        roflEncryptedKey,
        fakeEvent,
      );

      expect(stubs["./storage/storage"].fetchData.calledOnceWith("bafkr6iprevansweraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).to.be
        .true;
      expect(stubs["./storage/storage"].uploadData.callCount).to.equal(1);

      const submitAnswerStub = stubs["./contractUtility"].initializeOracle().contract.submitAnswer;
      expect(submitAnswerStub.calledOnce).to.be.true;
      // Deconstruct the arguments for more specific and readable assertions.
      const [submittedPromptId, submittedAnswerId, cidBundle] = submitAnswerStub.firstCall.args;
      expect(submittedPromptId).to.equal(promptMessageId);
      expect(submittedAnswerId).to.equal(newAnswerMessageId);
      expect(cidBundle.answerMessageCID).to.include("fake_cid_");
      expect(cidBundle.promptMessageCID).to.equal("");
      expect(cidBundle.conversationCID).to.equal("");

      // Verify the content of the uploaded answer file.
      const uploadArgs = stubs["./storage/storage"].uploadData.firstCall.args;
      const uploadedContent = decryptSymmetrically(uploadArgs[0].toString(), FAKE_SESSION_KEY);
      expect(uploadedContent.content).to.equal("Mocked AI Response");
      expect(uploadedContent.parentId).to.equal(promptMessageId.toString());
    });

    it("should handle a branch request", async () => {
      const user = "0xUser";
      const originalConversationId = 123;
      const branchPointMessageId = 457;
      const newConversationId = 124;
      const roflEncryptedKey = "0x6b6579";
      const clientPayload = { originalTitle: "My Conversation" };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );
      const fakeEvent = {
        blockNumber: 4,
        index: 0,
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };

      await aiAgentOracle.handleBranch(
        user,
        originalConversationId,
        branchPointMessageId,
        newConversationId,
        payloadBytes,
        roflEncryptedKey,
        fakeEvent,
      );

      expect(stubs["./storage/storage"].uploadData.callCount).to.equal(3);
      const submitBranchStub = stubs["./contractUtility"].initializeOracle().contract.submitBranch;
      expect(submitBranchStub.calledOnce).to.be.true;
      const [subUser, subOrigId, subMsgId, subNewId, convCID, metaCID] =
        submitBranchStub.firstCall.args;
      expect(subUser).to.equal(user);
      expect(subNewId).to.equal(newConversationId);
      expect(convCID).to.include("fake_cid_");
      expect(metaCID).to.include("fake_cid_");
    });

    describe("key files", () => {
      const fakeEvent = (blockNumber) => ({
        blockNumber,
        index: 0,
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      });
      const keyUpload = () =>
        stubs["./storage/storage"].uploadData
          .getCalls()
          .find((call) =>
            (call.args[1] || []).some(
              (tag) => tag.name === "Content-Type" && tag.value === "application/rofl-key",
            ),
          );

      const AGENT_LOWER = "0x000000000000000000000000000000000000c0de";
      const keyFor = (conversationId) => `1-${AGENT_LOWER}-${conversationId}`;

      it("names a new conversation's key file after its chain, agent and conversation", async () => {
        const clientPayload = {
          promptText: "Hello world",
          isNewConversation: true,
          previousMessageId: null,
          previousMessageCID: null,
        };
        const payloadBytes = ethers.toUtf8Bytes(
          createEncryptedString(clientPayload, FAKE_SESSION_KEY),
        );

        await aiAgentOracle.handlePrompt(
          "0xUserAddress",
          123,
          456,
          457,
          payloadBytes,
          "0xabcdef01",
          fakeEvent(1),
        );

        const [body, tags] = keyUpload().args;
        expect(tags).to.deep.include({
          name: "File-Name",
          value: `rofl-key-${keyFor(123)}.txt`,
        });
        expect(tags).to.deep.include({ name: "SenseAI-Key-For-Conversation", value: keyFor(123) });
        expect(body.toString()).to.equal("abcdef01");
      });

      it("stores a branch's key as hex text, named after its chain, agent and new conversation", async () => {
        const payloadBytes = ethers.toUtf8Bytes(
          createEncryptedString({ originalTitle: "My Conversation" }, FAKE_SESSION_KEY),
        );

        await aiAgentOracle.handleBranch(
          "0xUser",
          123,
          457,
          124,
          payloadBytes,
          "0xabcdef01",
          fakeEvent(4),
        );

        const [body, tags] = keyUpload().args;
        expect(tags).to.deep.include({
          name: "File-Name",
          value: `rofl-key-${keyFor(124)}.txt`,
        });
        expect(tags).to.deep.include({ name: "SenseAI-Key-For-Conversation", value: keyFor(124) });
        // The reader decodes the file as UTF-8 and then as hex, so raw key bytes would not survive.
        expect(Buffer.isBuffer(body)).to.equal(true);
        expect(body.toString()).to.equal("abcdef01");
      });

      it("looks for a parentless conversation's key file by its chain, agent and conversation", async () => {
        const clientPayload = {
          promptText: "Hello again",
          isNewConversation: false,
          previousMessageId: null,
          previousMessageCID: null,
        };
        const payloadBytes = ethers.toUtf8Bytes(
          createEncryptedString(clientPayload, FAKE_SESSION_KEY),
        );

        await aiAgentOracle.handlePrompt(
          "0xUserAddress",
          125,
          458,
          459,
          payloadBytes,
          "0xabcdef01",
          fakeEvent(5),
        );

        const lookup = stubs["./storage/storage"].queryTransactionByTags.firstCall.args[0];
        expect(lookup).to.deep.include({
          name: "SenseAI-Key-For-Conversation",
          value: keyFor(125),
        });
      });

      describe("with no agent address", () => {
        let savedTarget;
        beforeEach(() => {
          const { contract } = stubs["./contractUtility"].initializeOracle();
          savedTarget = contract.target;
          contract.target = undefined;
        });
        afterEach(() => {
          stubs["./contractUtility"].initializeOracle().contract.target = savedTarget;
        });

        it("refuses the key fallback rather than looking up a name shared by every agent", async () => {
          stubs["./storage/storage"].queryTransactionByTags.resolves("fake_key_cid");

          let caught;
          try {
            await aiAgentOracle.getSessionKey(null, null, "123");
          } catch (error) {
            caught = error;
          }

          expect(caught, "the lookup throws").to.be.instanceOf(Error);
          expect(caught.message).to.match(/agent/i);
          expect(stubs["./storage/storage"].queryTransactionByTags.called).to.equal(false);
        });

        it("uploads no key file for a new conversation when the agent address is missing", async () => {
          const payloadBytes = ethers.toUtf8Bytes(
            createEncryptedString(
              {
                promptText: "Hello world",
                isNewConversation: true,
                previousMessageId: null,
                previousMessageCID: null,
              },
              FAKE_SESSION_KEY,
            ),
          );

          await aiAgentOracle
            .handlePrompt("0xUserAddress", 126, 460, 461, payloadBytes, "0xabcdef01", fakeEvent(6))
            .catch(() => {});

          expect(keyUpload(), "no key file uploaded").to.equal(undefined);
        });
      });
    });

    it("should handle a metadata update request", async () => {
      const user = "0xUser";
      const conversationId = 123;
      const roflEncryptedKey = "0x6b6579";
      const clientPayload = { title: "A New Title", isDeleted: true };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );
      const fakeEvent = {
        blockNumber: 5,
        index: 0,
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };

      await aiAgentOracle.handleMetadataUpdate(
        user,
        conversationId,
        payloadBytes,
        roflEncryptedKey,
        fakeEvent,
      );

      expect(stubs["./storage/storage"].uploadData.callCount).to.equal(1);
      const submitMetaStub =
        stubs["./contractUtility"].initializeOracle().contract.submitConversationMetadata;
      expect(submitMetaStub.calledOnce).to.be.true;

      const [subConvId, subMetaCID] = submitMetaStub.firstCall.args;
      expect(subConvId).to.equal(conversationId);
      expect(subMetaCID).to.include("fake_cid_");

      // Verify the content of the uploaded metadata file.
      const uploadArgs = stubs["./storage/storage"].uploadData.firstCall.args;
      const uploadedContent = decryptSymmetrically(uploadArgs[0].toString(), FAKE_SESSION_KEY);
      expect(uploadedContent.title).to.equal(clientPayload.title);
      expect(uploadedContent.isDeleted).to.be.true;
    });
  });

  describe("a branch handled twice", () => {
    // A branch holds no escrow and the agent does not refuse a second submitBranch, so a range
    // scanned again or a retry would upload and submit it again. Once submitted, its request's
    // position is recorded under the new conversation, in the record metadata updates keep.
    const USER = "0xUser";
    const NEW_CONVERSATION = 124;
    const encrypted = (obj) => ethers.toUtf8Bytes(createEncryptedString(obj, FAKE_SESSION_KEY));
    const branchEvent = (blockNumber, index = 0) => ({
      blockNumber,
      index,
      transactionHash: txHash(`branch-${blockNumber}-${index}`),
      getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
    });
    const branch = (oracle, event) =>
      oracle.handleBranch(
        USER,
        123,
        457,
        NEW_CONVERSATION,
        encrypted({ originalTitle: "My Conversation" }),
        "0x6b6579",
        event,
      );
    const rename = (oracle, event) =>
      oracle.handleMetadataUpdate(
        USER,
        NEW_CONVERSATION,
        encrypted({ title: "Renamed", isDeleted: false }),
        "0x6b6579",
        event,
      );

    let contract;
    let keyReads;
    let uploads;

    beforeEach(() => {
      ({ contract } = stubs["./contractUtility"].initializeOracle());
      keyReads = stubs["./ecies"].eciesDecrypt;
      uploads = stubs["./storage/storage"].uploadData;
    });

    it("processes a branch with no record as before", async () => {
      expect(await branch(aiAgentOracle, branchEvent(10))).to.equal("applied");

      expect(uploads.callCount).to.equal(3);
      sinon.assert.calledOnce(contract.submitBranch);
      sinon.assert.notCalled(contract.queryFilter);
    });

    it("makes no key read, no upload and no transaction for a branch already submitted", async () => {
      await branch(aiAgentOracle, branchEvent(10));
      const readsBefore = keyReads.callCount;
      const uploadsBefore = uploads.callCount;

      expect(await branch(aiAgentOracle, branchEvent(10))).to.equal("already-applied");

      expect(keyReads.callCount, "no key read").to.equal(readsBefore);
      expect(uploads.callCount, "no upload").to.equal(uploadsBefore);
      sinon.assert.calledOnce(contract.submitBranch);
      sinon.assert.notCalled(contract.queryFilter);
    });

    it("skips it after a restart too, from the stored record", async () => {
      await branch(aiAgentOracle, branchEvent(10));
      const restarted = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);
      restarted.initForTest({ ...stubs["./contractUtility"].initializeOracle(), stateStore });
      const uploadsBefore = uploads.callCount;

      await branch(restarted, branchEvent(10));

      expect(uploads.callCount).to.equal(uploadsBefore);
      sinon.assert.calledOnce(contract.submitBranch);
    });

    it("submits once when the same branch is handled twice at the same time", async () => {
      await Promise.all([
        branch(aiAgentOracle, branchEvent(10)),
        branch(aiAgentOracle, branchEvent(10)),
      ]);

      sinon.assert.calledOnce(contract.submitBranch);
    });

    it("is still done only once in this process when its record cannot be written", async () => {
      sinon.stub(stateStore, "recordMetadataUpdate").rejects(new Error("connection terminated"));

      await branch(aiAgentOracle, branchEvent(10));
      await branch(aiAgentOracle, branchEvent(10));

      sinon.assert.calledOnce(contract.submitBranch);
      sinon.assert.calledWithMatch(stubs["@sentry/node"].captureException, sinon.match.any, {
        tags: { site: "metadata_order_record" },
      });
    });

    it("still applies a later rename of the branched conversation", async () => {
      await branch(aiAgentOracle, branchEvent(10));

      await rename(aiAgentOracle, branchEvent(11));

      sinon.assert.calledOnce(contract.submitConversationMetadata);
    });

    it("still skips a rename positioned before the branch's request", async () => {
      await branch(aiAgentOracle, branchEvent(10, 2));

      // Block 10, log 1 is before block 10, log 2.
      await rename(aiAgentOracle, branchEvent(10, 1));

      sinon.assert.notCalled(contract.submitConversationMetadata);
    });

    it("skips a branch once a later rename of its conversation has been applied", async () => {
      await branch(aiAgentOracle, branchEvent(10));
      await rename(aiAgentOracle, branchEvent(11));

      // The scan meets the branch again: its own record says it was submitted.
      await branch(aiAgentOracle, branchEvent(10));

      sinon.assert.calledOnce(contract.submitBranch);
    });

    it("skips it after a restart too, once a later rename was applied", async () => {
      await branch(aiAgentOracle, branchEvent(10));
      await rename(aiAgentOracle, branchEvent(11));
      const restarted = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);
      restarted.initForTest({ ...stubs["./contractUtility"].initializeOracle(), stateStore });

      await branch(restarted, branchEvent(10));

      sinon.assert.calledOnce(contract.submitBranch);
    });

    it("submits a branch never submitted, though a later rename of its conversation was applied", async () => {
      // The agent accepts a rename of the new conversation once the branch is requested, so the
      // rename can land first. Its record is not the branch's, and the chain has no
      // ConversationBranched for it.
      await rename(aiAgentOracle, branchEvent(11));
      contract.queryFilter.resolves([]);

      expect(await branch(aiAgentOracle, branchEvent(10))).to.equal("applied");

      sinon.assert.calledOnce(contract.submitBranch);
    });

    // A branch an older version recorded only under its new conversation's id, whose
    // conversation was renamed since: no record is at its position any more, so the chain
    // decides, from the request's block.
    describe("recorded by an older version and renamed since", () => {
      const ranges = () => contract.queryFilter.getCalls().map((c) => [c.args[1], c.args[2]]);

      beforeEach(async () => {
        await stateStore.recordMetadataUpdate({
          conversationId: String(NEW_CONVERSATION),
          blockNumber: 11,
          logIndex: 0,
        });
      });

      it("is done when the chain has its ConversationBranched event, and its own record is written", async () => {
        contract.queryFilter.onCall(0).resolves([]);
        contract.queryFilter.onCall(1).resolves([{ blockNumber: 2500 }]);

        expect(await branch(aiAgentOracle, branchEvent(10))).to.equal("already-applied");

        sinon.assert.notCalled(contract.submitBranch);
        expect(uploads.callCount, "no upload").to.equal(0);
        expect(ranges(), "stops at the first hit").to.deep.equal([
          [10, 2009],
          [2010, 4009],
        ]);
        const filter = contract.queryFilter.firstCall.args[0];
        expect(filter.event).to.equal("ConversationBranched");
        expect(filter.args[1]).to.equal(BigInt(NEW_CONVERSATION));
        const { branchRecordKey } = require("../src/oracleState/branchRecord");
        expect(
          await stateStore.lastMetadataUpdate(branchRecordKey(String(NEW_CONVERSATION))),
        ).to.deep.equal({ blockNumber: 10, logIndex: 0 });
      });

      it("reads the chain only once, then the record it wrote", async () => {
        contract.queryFilter.resolves([{ blockNumber: 12 }]);
        await branch(aiAgentOracle, branchEvent(10));
        contract.queryFilter.resetHistory();

        expect(await branch(aiAgentOracle, branchEvent(10))).to.equal("already-applied");

        sinon.assert.notCalled(contract.queryFilter);
      });

      it("is submitted when the chain has no such event, read to the head in batches", async () => {
        contract.queryFilter.resolves([]);

        expect(await branch(aiAgentOracle, branchEvent(10))).to.equal("applied");

        sinon.assert.calledOnce(contract.submitBranch);
        expect(ranges()).to.deep.equal([
          [10, 2009],
          [2010, 4009],
          [4010, 6009],
          [6010, 8009],
          [8010, 10000],
        ]);
      });

      // Too many blocks to look up: the oracle cannot tell, so it neither submits nor skips.
      it("gives up at once, with its alert, when the range is too long to check", async () => {
        contract.isOracle.resolves(true);
        stubs["./contractUtility"].initializeOracle().provider.getBlockNumber.resolves(10_000_000);
        const logged = sinon.stub(console, "error");

        await aiAgentOracle.handleAndRecord(
          "BranchRequested",
          aiAgentOracle.handleBranch,
          USER,
          123,
          457,
          NEW_CONVERSATION,
          encrypted({ originalTitle: "My Conversation" }),
          "0x6b6579",
          branchEvent(10),
        );

        sinon.assert.notCalled(contract.submitBranch);
        sinon.assert.notCalled(contract.queryFilter);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
        const dropped = stubs["./alerting"].sendAlert
          .getCalls()
          .map((call) => call.args)
          .filter(([title]) => /dropped/i.test(title));
        expect(dropped).to.have.lengthOf(1);
        expect(dropped[0][1]).to.include("Reason: branch-unclear");
        const lines = logged
          .getCalls()
          .map((call) => String(call.args[0]))
          .filter((line) => line.startsWith("[Dropped]"));
        expect(lines).to.have.lengthOf(1);
        expect(lines[0]).to.include("reason branch-unclear");
      });

      it("is retried, not taken as not found, when the head is below the request's block", async () => {
        contract.isOracle.resolves(true);
        stubs["./contractUtility"].initializeOracle().provider.getBlockNumber.resolves(5);

        await aiAgentOracle.handleAndRecord(
          "BranchRequested",
          aiAgentOracle.handleBranch,
          USER,
          123,
          457,
          NEW_CONVERSATION,
          encrypted({ originalTitle: "My Conversation" }),
          "0x6b6579",
          branchEvent(10),
        );

        sinon.assert.notCalled(contract.submitBranch);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      });

      // The lookup reads only settled blocks (head less the confirmation depth), as the poller
      // does. A branch mined in the newest, unsettled blocks must still be found, not taken as
      // never submitted and sent twice: the lookup waits for the head to settle past every block
      // up to the head it first saw, then reads them.
      describe("with a confirmation depth: only settled blocks are read", () => {
        const DEPTH = 3;
        let provider;
        let heads;
        let batchBefore;

        afterEach(() => {
          if (batchBefore === undefined) delete process.env.EVENT_BATCH_SIZE;
          else process.env.EVENT_BATCH_SIZE = batchBefore;
        });

        beforeEach(() => {
          // The oracle's default batch, whatever the example env file says.
          batchBefore = process.env.EVENT_BATCH_SIZE;
          process.env.EVENT_BATCH_SIZE = "2000";
          ({ provider } = stubs["./contractUtility"].initializeOracle());
          aiAgentOracle.initForTest({
            ...stubs["./contractUtility"].initializeOracle(),
            stateStore,
            confirmationBlocks: DEPTH,
          });
          // The head the lookup sees first, then one block more on each read after it.
          heads = [];
          let head = 10_000;
          provider.getBlockNumber.callsFake(async () => {
            heads.push(head);
            return head++;
          });
        });

        /** Every query read only blocks settled when it was made: none past head - DEPTH. */
        function everyRangeWasSettled() {
          const newestHeadSeen = () => heads[heads.length - 1];
          for (const call of contract.queryFilter.getCalls()) {
            expect(call.args[2]).to.be.at.most(newestHeadSeen() - DEPTH);
          }
        }

        it("finds a branch mined in the blocks that were unsettled when the lookup began", async () => {
          // Mined at block 9,999: inside the depth of the first head seen (10,000 - 3 = 9,997).
          contract.queryFilter.callsFake(async (_filter, from, to) =>
            from <= 9_999 && 9_999 <= to ? [{ blockNumber: 9_999 }] : [],
          );

          expect(await branch(aiAgentOracle, branchEvent(10))).to.equal("already-applied");

          sinon.assert.notCalled(contract.submitBranch);
          everyRangeWasSettled();
          // Heads 10,000 (first), then 10,001, 10,002, 10,003: the settled head reaches 10,000 at
          // the fourth read (10,003 - 3), so every block up to the first head is read.
          expect(heads).to.deep.equal([10_000, 10_001, 10_002, 10_003]);
          const last = contract.queryFilter.lastCall.args;
          expect(last[2], "read up to the first head seen").to.equal(10_000);
        });

        it("submits a branch not found once every block up to the first head seen is settled", async () => {
          contract.queryFilter.resolves([]);

          expect(await branch(aiAgentOracle, branchEvent(10))).to.equal("applied");

          sinon.assert.calledOnce(contract.submitBranch);
          everyRangeWasSettled();
          expect(contract.queryFilter.lastCall.args[2]).to.equal(10_000);
        });

        it("is retried, never taken as not found, when the head stops moving before it settles", async () => {
          contract.isOracle.resolves(true);
          provider.getBlockNumber.resolves(10_000);
          contract.queryFilter.resolves([]);

          await aiAgentOracle.handleAndRecord(
            "BranchRequested",
            aiAgentOracle.handleBranch,
            USER,
            123,
            457,
            NEW_CONVERSATION,
            encrypted({ originalTitle: "My Conversation" }),
            "0x6b6579",
            branchEvent(10),
          );

          sinon.assert.notCalled(contract.submitBranch);
          sinon.assert.notCalled(contract.queryFilter);
          expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
        });
      });

      it("reads a chunk that failed again, and goes on from there", async () => {
        contract.queryFilter.resolves([]);
        contract.queryFilter.onCall(1).rejects(new Error("429 Too Many Requests"));

        expect(await branch(aiAgentOracle, branchEvent(10))).to.equal("applied");

        expect(ranges()).to.deep.equal([
          [10, 2009],
          [2010, 4009],
          [2010, 4009],
          [4010, 6009],
          [6010, 8009],
          [8010, 10000],
        ]);
      });

      it("is retried, not submitted, when the chain cannot be read", async () => {
        contract.isOracle.resolves(true);
        contract.queryFilter.rejects(new Error("connect ECONNREFUSED 10.1.2.3:8545"));

        await aiAgentOracle.handleAndRecord(
          "BranchRequested",
          aiAgentOracle.handleBranch,
          USER,
          123,
          457,
          NEW_CONVERSATION,
          encrypted({ originalTitle: "My Conversation" }),
          "0x6b6579",
          branchEvent(10),
        );

        sinon.assert.notCalled(contract.submitBranch);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      });
    });

    it("takes a record at the branch's own position, kept before branches had their own, as done", async () => {
      await stateStore.recordMetadataUpdate({
        conversationId: String(NEW_CONVERSATION),
        blockNumber: 10,
        logIndex: 0,
      });

      await branch(aiAgentOracle, branchEvent(10));

      sinon.assert.notCalled(contract.submitBranch);
    });
  });

  // The record of updates applied in this process is a fallback for a record the store could not
  // write; it keeps only the newest ones, so it cannot grow for the life of the process.
  describe("updates applied in this process", () => {
    const encrypted = (obj) => ethers.toUtf8Bytes(createEncryptedString(obj, FAKE_SESSION_KEY));
    const at = (blockNumber) => ({
      blockNumber,
      index: 0,
      transactionHash: txHash(`kept-${blockNumber}-${Math.random()}`),
      getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
    });
    const rename = (conversationId, blockNumber) =>
      aiAgentOracle.handleMetadataUpdate(
        "0xUser",
        conversationId,
        encrypted({ title: "Renamed", isDeleted: false }),
        "0x6b6579",
        at(blockNumber),
      );

    it("keeps at most its limit, the oldest going first", async () => {
      aiAgentOracle.initForTest({
        ...stubs["./contractUtility"].initializeOracle(),
        stateStore,
        metadataInProcessLimit: 2,
      });
      sinon.stub(stateStore, "recordMetadataUpdate").rejects(new Error("connection terminated"));
      sinon.stub(console, "error");
      const { contract } = stubs["./contractUtility"].initializeOracle();

      for (const id of [1, 2, 3]) await rename(id, 20);
      expect(contract.submitConversationMetadata.callCount).to.equal(3);

      // Conversation 3 is still held: an earlier update of it is skipped.
      expect(await rename(3, 19)).to.equal("superseded");
      // Conversation 1 went first: the process no longer holds it.
      expect(await rename(1, 19)).to.equal("applied");
    });
  });

  describe("a dropped branch, rename or delete", () => {
    // A branch, a rename and a delete are paid straight to the treasury, and nothing refunds
    // them. Every place the oracle gives one up raises one alert naming the event, and a request
    // queued again (by the operator's script) that the oracle completes is told of once.
    const USER = "0xUser";
    const AGENT_ADDRESS = "0x000000000000000000000000000000000000C0dE";
    const encrypted = (obj) => ethers.toUtf8Bytes(createEncryptedString(obj, FAKE_SESSION_KEY));
    const unreadable = ethers.toUtf8Bytes("not a sealed payload");
    const eventAt = (seed, { blockNumber = 20, index = 3 } = {}) => ({
      blockNumber,
      index,
      transactionHash: txHash(seed),
      getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
    });
    const branchArgs = (payload) => [USER, 123, 457, 124, payload, "0x6b6579"];
    const metadataArgs = (payload) => [USER, 77, payload, "0x6b6579"];

    const alerts = () => stubs["./alerting"].sendAlert.getCalls().map((call) => call.args);
    const droppedAlerts = () => alerts().filter(([title]) => /dropped/i.test(title));
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    // The one log line every give-up writes, whatever happens to its alert.
    const droppedLines = (logged) =>
      logged
        .getCalls()
        .map((call) => String(call.args[0]))
        .filter((line) => line.startsWith("[Dropped]"));

    let contract;
    let provider;

    beforeEach(() => {
      ({ contract, provider } = stubs["./contractUtility"].initializeOracle());
      contract.isOracle.resolves(true);
      provider.getBlock.resolves({ timestamp: Math.floor(Date.now() / 1000) });
    });

    describe("bad input in a burst", () => {
      // One alert per paid request a sender spoils would hold the shared work queue while it is
      // sent, and flood the channel. The first few of an hour go out one by one; the rest are
      // listed in one digest an hour, transaction hash and log index each, for the refunds.
      const HOUR = 60 * 60 * 1000;
      let clock;

      beforeEach(() => {
        clock = { ms: 0 };
        aiAgentOracle.initForTest({
          ...stubs["./contractUtility"].initializeOracle(),
          stateStore,
          monotonicNow: () => clock.ms,
        });
      });

      const dropBranch = (n) =>
        aiAgentOracle.handleAndRecord(
          "BranchRequested",
          aiAgentOracle.handleBranch,
          ...branchArgs(unreadable),
          eventAt(`burst-${n}`, { index: n }),
        );

      it("does not hold the work while the alert is being sent", async () => {
        stubs["./alerting"].sendAlert.returns(new Promise(() => {}));

        // Settles although the send never does.
        await dropBranch(1);

        expect(droppedAlerts()).to.have.lengthOf(1);
      });

      it("sends the first ones one by one and the rest in one digest an hour", async () => {
        for (let n = 0; n < 15; n++) await dropBranch(n);

        const single = droppedAlerts().filter(([title]) => /Paid branch dropped$/.test(title));
        expect(single).to.have.lengthOf(10);
        expect(alerts().filter(([title]) => /digest/i.test(title))).to.have.lengthOf(0);

        clock.ms = HOUR;
        aiAgentOracle.flushDroppedRequestDigest();

        const digests = alerts().filter(([title]) => /digest/i.test(title));
        expect(digests).to.have.lengthOf(1);
        for (let n = 10; n < 15; n++) {
          expect(digests[0][1]).to.include(eventAt(`burst-${n}`).transactionHash);
        }
      });

      it("logs one [Dropped] line per drop, also for those held for the digest", async () => {
        const logged = sinon.stub(console, "error");

        for (let n = 0; n < 15; n++) await dropBranch(n);

        const lines = logged
          .getCalls()
          .map((call) => String(call.args[0]))
          .filter((line) => line.startsWith("[Dropped]"));
        expect(lines).to.have.lengthOf(15);
        lines.forEach((line, n) => {
          expect(line).to.include("branch");
          expect(line).to.include(`tx ${eventAt(`burst-${n}`).transactionHash}`);
          expect(line).to.include(`log ${n}`);
          expect(line).to.include("conversation 123");
          expect(line).to.include("reason bad-input");
          expect(line).to.not.include("not a sealed payload");
          expect(line).to.not.include(ethers.hexlify(unreadable).slice(2));
        });
      });

      it("sends a digest due from the retry pass, with no new drop to send it", async () => {
        for (let n = 0; n < 15; n++) await dropBranch(n);
        clock.ms = HOUR;

        await aiAgentOracle.retryFailedJobs();

        const digests = alerts().filter(([title]) => /digest/i.test(title));
        expect(digests).to.have.lengthOf(1);
        expect(digests[0][1]).to.include(eventAt("burst-14").transactionHash);
      });

      it("keeps a digest's requests for the next digest when its send fails", async () => {
        for (let n = 0; n < 12; n++) await dropBranch(n);
        clock.ms = HOUR;
        stubs["./alerting"].sendAlert.rejects(new Error("channel down"));
        sinon.stub(console, "error");

        aiAgentOracle.flushDroppedRequestDigest();
        await settle();
        stubs["./alerting"].sendAlert.resolves();
        clock.ms = 2 * HOUR;
        aiAgentOracle.flushDroppedRequestDigest();

        const digests = alerts().filter(([title]) => /digest/i.test(title));
        expect(digests).to.have.lengthOf(2);
        for (const n of [10, 11]) {
          expect(digests[1][1]).to.include(eventAt(`burst-${n}`).transactionHash);
        }
      });

      // The send is not waited for, so its failure is only logged: by its kind, never its text.
      describe("an alert whose send fails", () => {
        const alertLines = (logged) =>
          logged
            .getCalls()
            .map((call) => call.args.map(String).join(" "))
            .filter((line) => line.startsWith("[Alerts]"));

        it("logs a send that throws, and the work goes on", async () => {
          const logged = sinon.stub(console, "error");
          stubs["./alerting"].sendAlert.throws(new TypeError("thrown at https://hooks.example/x"));

          await dropBranch(1);
          await settle();

          const lines = alertLines(logged);
          expect(lines).to.have.lengthOf(1);
          expect(lines[0]).to.include("TypeError");
          expect(lines[0]).to.not.include("hooks.example");
        });

        it("logs a send that rejects", async () => {
          const logged = sinon.stub(console, "error");
          stubs["./alerting"].sendAlert.rejects(new Error("rejected at https://hooks.example/x"));

          await dropBranch(1);
          await settle();

          const lines = alertLines(logged);
          expect(lines).to.have.lengthOf(1);
          expect(lines[0]).to.not.include("hooks.example");
        });

        it("logs a send that has not settled after 15 s as not confirmed", async () => {
          const logged = sinon.stub(console, "error");
          stubs["./alerting"].sendAlert.returns(new Promise(() => {}));
          const timers = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          try {
            await dropBranch(1);
            expect(alertLines(logged), "nothing before the bound").to.deep.equal([]);

            await timers.tickAsync(15 * 1000);
          } finally {
            timers.restore();
          }

          const lines = alertLines(logged);
          expect(lines).to.have.lengthOf(1);
          expect(lines[0]).to.include("not confirmed");
          expect(lines[0]).to.include("AlertTimeoutError");
        });
      });

      it("keeps one alert each for the other reasons, whatever the burst", async () => {
        for (let n = 0; n < 12; n++) await dropBranch(n);
        contract.submitConversationMetadata.rejects(new Error("a failure nothing retries"));

        await aiAgentOracle.handleAndRecord(
          "MetadataUpdateRequested",
          aiAgentOracle.handleMetadataUpdate,
          ...metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
          eventAt("fatal-after-burst"),
        );

        expect(
          droppedAlerts().filter(([, message]) => message.includes("Reason: not-retryable")),
        ).to.have.lengthOf(1);
      });
    });

    describe("on its first handling", () => {
      it("raises one alert for a branch whose payload cannot be read", async () => {
        const event = eventAt("bad-branch");

        await aiAgentOracle.handleAndRecord(
          "BranchRequested",
          aiAgentOracle.handleBranch,
          ...branchArgs(unreadable),
          event,
        );

        expect(droppedAlerts()).to.have.lengthOf(1);
        const [title, message] = droppedAlerts()[0];
        expect(title).to.match(/^CRITICAL: /);
        expect(title).to.include("branch");
        expect(message).to.include(`Transaction: ${event.transactionHash}`);
        expect(message).to.include("Log index: 3");
        expect(message).to.include("Conversation: 123");
        expect(message).to.include("Reason: bad-input");
        sinon.assert.notCalled(contract.submitBranch);
      });

      it("still raises nothing for a prompt whose payload cannot be read", async () => {
        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          aiAgentOracle.handlePrompt,
          USER,
          1,
          2,
          3,
          unreadable,
          "0x6b6579",
          eventAt("bad-prompt"),
        );

        expect(droppedAlerts()).to.have.lengthOf(0);
        expect(alerts().filter(([title]) => String(title).includes("CRITICAL"))).to.deep.equal([]);
      });

      it("raises one alert, and not the general one, for a rename that fails for good", async () => {
        contract.submitConversationMetadata.rejects(new Error("a failure nothing retries"));
        const event = eventAt("fatal-rename");

        await aiAgentOracle.handleAndRecord(
          "MetadataUpdateRequested",
          aiAgentOracle.handleMetadataUpdate,
          ...metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
          event,
        );

        expect(droppedAlerts()).to.have.lengthOf(1);
        const [title, message] = droppedAlerts()[0];
        expect(title).to.include("rename or delete");
        expect(message).to.include("Conversation: 77");
        expect(message).to.include("Reason: not-retryable");
        expect(message).to.not.include("a failure nothing retries");
        expect(alerts().filter(([t]) => t === "CRITICAL: Oracle Fatal Error")).to.deep.equal([]);
        sinon.assert.calledWithMatch(stubs["@sentry/node"].captureException, sinon.match.any, {
          tags: { site: "handle_and_record_fatal" },
        });
      });

      it("logs one [Dropped] line for a rename that fails for good", async () => {
        const logged = sinon.stub(console, "error");
        contract.submitConversationMetadata.rejects(new Error("a failure nothing retries"));
        const event = eventAt("fatal-rename-line");

        await aiAgentOracle.handleAndRecord(
          "MetadataUpdateRequested",
          aiAgentOracle.handleMetadataUpdate,
          ...metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
          event,
        );

        expect(droppedLines(logged)).to.deep.equal([
          `[Dropped] rename or delete: tx ${event.transactionHash} log 3 conversation 77 reason not-retryable`,
        ]);
      });

      // The give-up stands whether or not its alert can be built or sent.
      it("never throws from the alert, and still logs the give-up", async () => {
        const logged = sinon.stub(console, "error");
        const event = eventAt("odd-reason");

        expect(() =>
          aiAgentOracle.alertDroppedRequest({
            eventName: "BranchRequested",
            event,
            args: branchArgs("0x"),
            reason: "a reason no code passes",
          }),
        ).to.not.throw();

        expect(droppedLines(logged)).to.deep.equal([
          `[Dropped] branch: tx ${event.transactionHash} log 3 conversation 123 reason unknown`,
        ]);
        expect(droppedAlerts()).to.have.lengthOf(0);
      });

      it("raises no dropped alert for a branch queued for a retry", async () => {
        stubs["./storage/storage"].uploadData.rejects(new RetryableError("storage busy"));

        await aiAgentOracle.handleAndRecord(
          "BranchRequested",
          aiAgentOracle.handleBranch,
          ...branchArgs(encrypted({ originalTitle: "My Conversation" })),
          eventAt("retryable-branch"),
        );

        expect(droppedAlerts()).to.have.lengthOf(0);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      });
    });

    describe("on a retry", () => {
      const queueAndServe = async (seed, eventName, args) => {
        const event = eventAt(seed);
        await stateStore.enqueueFailedJob({
          transactionHash: event.transactionHash,
          logIndex: event.index,
          eventName,
          blockNumber: event.blockNumber,
          delayMs: 0,
        });
        provider.getTransactionReceipt.resolves({
          logs: [
            { address: AGENT_ADDRESS, index: event.index, transactionHash: event.transactionHash },
          ],
          blockNumber: event.blockNumber,
          transactionHash: event.transactionHash,
        });
        contract.interface.parseLog.returns({ name: eventName, args });
        return event;
      };

      it("raises one alert, and not the general one, for a branch that ran out of retries", async () => {
        const event = await queueAndServe(
          "exhausted-branch",
          "BranchRequested",
          branchArgs(encrypted({ originalTitle: "My Conversation" })),
        );
        await failJobAttempts(stateStore, 9);
        contract.submitBranch.rejects(new Error("still failing"));

        await aiAgentOracle.retryFailedJobs();

        expect(droppedAlerts()).to.have.lengthOf(1);
        const [title, message] = droppedAlerts()[0];
        expect(title).to.include("branch");
        expect(message).to.include(`Transaction: ${event.transactionHash}`);
        expect(message).to.include("Log index: 3");
        expect(message).to.include("Conversation: 123");
        expect(message).to.include("Reason: retries-exhausted");
        const generic = alerts().filter(([t]) => t === "CRITICAL: Job Failed Permanently");
        expect(generic).to.deep.equal([]);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 1 });
      });

      it("logs one [Dropped] line for a branch that ran out of retries", async () => {
        const event = await queueAndServe(
          "exhausted-branch-line",
          "BranchRequested",
          branchArgs(encrypted({ originalTitle: "My Conversation" })),
        );
        await failJobAttempts(stateStore, 9);
        contract.submitBranch.rejects(new Error("still failing"));
        const logged = sinon.stub(console, "error");

        await aiAgentOracle.retryFailedJobs();

        expect(droppedLines(logged)).to.deep.equal([
          `[Dropped] branch: tx ${event.transactionHash} log 3 conversation 123 reason retries-exhausted`,
        ]);
      });

      it("names the conversation unknown when the event itself could not be read again", async () => {
        await stateStore.enqueueFailedJob({
          transactionHash: txHash("unreadable-retry"),
          logIndex: 3,
          eventName: "MetadataUpdateRequested",
          blockNumber: 20,
          delayMs: 0,
        });
        await failJobAttempts(stateStore, 9);
        provider.getTransactionReceipt.rejects(new Error("RPC Down"));

        await aiAgentOracle.retryFailedJobs();

        expect(droppedAlerts()).to.have.lengthOf(1);
        const [, message] = droppedAlerts()[0];
        expect(message).to.include("Log index: 3");
        expect(message).to.include("Conversation: unknown");
        expect(message).to.include("Reason: retries-exhausted");
      });

      it("raises one alert for a retried rename that turns out to be bad input", async () => {
        await queueAndServe(
          "bad-retry-rename",
          "MetadataUpdateRequested",
          metadataArgs(unreadable),
        );

        await aiAgentOracle.retryFailedJobs();

        expect(droppedAlerts()).to.have.lengthOf(1);
        expect(droppedAlerts()[0][1]).to.include("Reason: bad-input");
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });

      it("raises one alert when the dropped row could not be removed and is retried", async () => {
        await queueAndServe(
          "bad-retry-not-removed",
          "MetadataUpdateRequested",
          metadataArgs(unreadable),
        );
        const completeJob = sinon.stub(stateStore, "completeJob");
        completeJob.onCall(0).rejects(new Error("store down"));
        completeJob.callThrough();

        await aiAgentOracle.retryFailedJobs();
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
        // The row kept its lease; once that runs out it is offered, and dropped, again.
        storeClock.ms += 24 * 60 * 60 * 1000;
        await aiAgentOracle.retryFailedJobs();

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
        expect(droppedAlerts()).to.have.lengthOf(1);
      });

      const rerunOf = (event, eventName) =>
        stateStore.requeueForRerun({
          transactionHash: event.transactionHash,
          logIndex: event.index,
          eventName,
          blockNumber: event.blockNumber,
        });

      it("tells nothing for a rename that works on an ordinary retry", async () => {
        await queueAndServe(
          "ordinary-retry-rename",
          "MetadataUpdateRequested",
          metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        );

        await aiAgentOracle.retryFailedJobs();

        sinon.assert.calledOnce(contract.submitConversationMetadata);
        const resolved = alerts().filter(([title]) => String(title).startsWith("RESOLVED:"));
        expect(resolved).to.deep.equal([]);
      });

      it("tells once that a re-run that failed one attempt was then done", async () => {
        const event = await queueAndServe(
          "rerun-after-failure",
          "MetadataUpdateRequested",
          metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        );
        const [queued] = await stateStore.claimDueJobs({ limit: 1, leaseMs: 0 });
        await stateStore.completeJob(queued.id);
        await rerunOf(event, "MetadataUpdateRequested");
        await failJobAttempts(stateStore, 1);

        await aiAgentOracle.retryFailedJobs();

        const resolved = alerts().filter(([title]) => String(title).startsWith("RESOLVED:"));
        expect(resolved).to.have.lengthOf(1);
        expect(resolved[0][1]).to.include("Outcome: done");
      });

      it("tells once that a rename queued again was done", async () => {
        const event = await queueAndServe(
          "rerun-rename",
          "MetadataUpdateRequested",
          metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        );
        await failJobAttempts(stateStore, 9);
        contract.submitConversationMetadata.rejects(new Error("still failing"));
        await aiAgentOracle.retryFailedJobs();
        contract.submitConversationMetadata.resolves({
          wait: () => Promise.resolve({ hash: "0xTxHash" }),
        });
        expect(await rerunOf(event, "MetadataUpdateRequested")).to.equal("requeued");

        await aiAgentOracle.retryFailedJobs();

        const resolved = alerts().filter(([title]) => String(title).startsWith("RESOLVED:"));
        expect(resolved).to.have.lengthOf(1);
        expect(resolved[0][1]).to.include(`Transaction: ${event.transactionHash}`);
        expect(resolved[0][1]).to.include("Conversation: 77");
        expect(resolved[0][1]).to.include("Outcome: done");
      });

      it("does a branch queued a second time only once, and says the second changed nothing", async () => {
        const args = branchArgs(encrypted({ originalTitle: "My Conversation" }));
        const event = await queueAndServe("rerun-branch", "BranchRequested", args);
        await aiAgentOracle.retryFailedJobs();

        await stateStore.requeueForRerun({
          transactionHash: event.transactionHash,
          logIndex: event.index,
          eventName: "BranchRequested",
          blockNumber: event.blockNumber,
        });
        await aiAgentOracle.retryFailedJobs();

        sinon.assert.calledOnce(contract.submitBranch);
        // The first run was an ordinary retry, so only the re-run is told.
        const resolved = alerts().filter(([title]) => String(title).startsWith("RESOLVED:"));
        expect(resolved).to.have.lengthOf(1);
        expect(resolved[0][1]).to.include("Outcome: already done, nothing changed");
      });

      // A re-run names one exact log. The single-candidate fallback is for a reorg that moved an
      // event the oracle itself queued; a re-run whose log is not at its index is not guessed.
      const servedAtAnotherIndex = (event) =>
        provider.getTransactionReceipt.resolves({
          logs: [
            { address: AGENT_ADDRESS, index: event.index + 4, transactionHash: event.transactionHash },
          ],
          blockNumber: event.blockNumber,
          transactionHash: event.transactionHash,
        });

      it("takes the only matching log of an ordinary retry when its index moved", async () => {
        const event = await queueAndServe(
          "moved-ordinary",
          "MetadataUpdateRequested",
          metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        );
        servedAtAnotherIndex(event);

        await aiAgentOracle.retryFailedJobs();

        sinon.assert.calledOnce(contract.submitConversationMetadata);
      });

      // The receipt does not change, so retrying it for hours cannot help: it is given up at
      // once, and the operator is told.
      it("gives up at once, with its alert, on a re-run whose log is not at its index", async () => {
        const event = eventAt("moved-rerun");
        await rerunOf(event, "MetadataUpdateRequested");
        contract.interface.parseLog.returns({
          name: "MetadataUpdateRequested",
          args: metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        });
        servedAtAnotherIndex(event);

        await aiAgentOracle.retryFailedJobs();

        sinon.assert.notCalled(contract.submitConversationMetadata);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 1 });
        expect(droppedAlerts()).to.have.lengthOf(1);
        expect(droppedAlerts()[0][1]).to.include(`Transaction: ${event.transactionHash}`);
        expect(droppedAlerts()[0][1]).to.include("Reason: not-retryable");
      });

      it("gives up at once, with its alert, on a re-run that fails with an error not retried", async () => {
        const event = eventAt("fatal-rerun");
        await rerunOf(event, "MetadataUpdateRequested");
        await queueAndServe(
          "fatal-rerun",
          "MetadataUpdateRequested",
          metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        );
        contract.submitConversationMetadata.rejects(new Error("a failure nothing retries"));

        await aiAgentOracle.retryFailedJobs();

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 1 });
        expect(droppedAlerts()).to.have.lengthOf(1);
        expect(droppedAlerts()[0][1]).to.include("Reason: not-retryable");
        expect(droppedAlerts()[0][1]).to.not.include("a failure nothing retries");
      });

      it("still retries an ordinary job that fails with an error not retried", async () => {
        await queueAndServe(
          "fatal-ordinary",
          "MetadataUpdateRequested",
          metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        );
        contract.submitConversationMetadata.rejects(new Error("a failure nothing retries"));

        await aiAgentOracle.retryFailedJobs();

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
        expect(droppedAlerts()).to.have.lengthOf(0);
      });

      describe("a re-run that fails in a way that is retried", () => {
        const warnings = () => alerts().filter(([title]) => String(title).startsWith("WARNING:"));

        it("is told on its first failed attempt, once, and is retried", async () => {
          const event = await queueAndServe(
            "retryable-rerun",
            "MetadataUpdateRequested",
            metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
          );
          const [queued] = await stateStore.claimDueJobs({ limit: 1, leaseMs: 0 });
          await stateStore.completeJob(queued.id);
          await rerunOf(event, "MetadataUpdateRequested");
          stubs["./storage/storage"].uploadData.rejects(new RetryableError("storage busy"));

          await aiAgentOracle.retryFailedJobs();
          storeClock.ms += 10 * 60 * 1000;
          await aiAgentOracle.retryFailedJobs();

          expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
          expect(warnings()).to.have.lengthOf(1);
          expect(warnings()[0][1]).to.include(`Transaction: ${event.transactionHash}`);
          expect(warnings()[0][1]).to.include("Conversation: 77");
          expect(warnings()[0][1]).to.not.include("storage busy");
          expect(droppedAlerts()).to.have.lengthOf(0);
        });

        it("tells nothing for an ordinary job that fails the same way", async () => {
          await queueAndServe(
            "retryable-ordinary",
            "MetadataUpdateRequested",
            metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
          );
          stubs["./storage/storage"].uploadData.rejects(new RetryableError("storage busy"));

          await aiAgentOracle.retryFailedJobs();

          expect(warnings()).to.deep.equal([]);
        });
      });

      it("tells a re-run once, when the row is removed, though removing it failed the first time", async () => {
        const event = await queueAndServe(
          "rerun-complete-fails",
          "MetadataUpdateRequested",
          metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        );
        const [queued] = await stateStore.claimDueJobs({ limit: 1, leaseMs: 0 });
        await stateStore.completeJob(queued.id);
        await rerunOf(event, "MetadataUpdateRequested");
        const complete = sinon.stub(stateStore, "completeJob");
        complete.onFirstCall().rejects(new Error("connection terminated"));
        complete.callThrough();
        sinon.stub(console, "error");

        await aiAgentOracle.retryFailedJobs();
        const resolvedAfterFirst = alerts().filter(([t]) => String(t).startsWith("RESOLVED:"));
        storeClock.ms += 16 * 60 * 1000;
        await aiAgentOracle.retryFailedJobs();

        expect(resolvedAfterFirst, "not while the row is still there").to.deep.equal([]);
        const resolved = alerts().filter(([t]) => String(t).startsWith("RESOLVED:"));
        expect(resolved).to.have.lengthOf(1);
        sinon.assert.calledOnce(contract.submitConversationMetadata);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      });

      it("tells a re-run of a rename already applied that nothing changed", async () => {
        const event = eventAt("rerun-already-applied");
        await stateStore.recordMetadataUpdate({
          conversationId: "77",
          blockNumber: event.blockNumber,
          logIndex: event.index,
        });
        await queueAndServe(
          "rerun-already-applied",
          "MetadataUpdateRequested",
          metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        );
        const [queued] = await stateStore.claimDueJobs({ limit: 1, leaseMs: 0 });
        await stateStore.completeJob(queued.id);
        await rerunOf(event, "MetadataUpdateRequested");

        await aiAgentOracle.retryFailedJobs();

        sinon.assert.notCalled(contract.submitConversationMetadata);
        const resolved = alerts().filter(([t]) => String(t).startsWith("RESOLVED:"));
        expect(resolved).to.have.lengthOf(1);
        expect(resolved[0][1]).to.include("Outcome: already done, nothing changed");
      });

      it("tells a re-run of a rename a later one replaced that it was not applied", async () => {
        const event = eventAt("rerun-superseded");
        await stateStore.recordMetadataUpdate({
          conversationId: "77",
          blockNumber: event.blockNumber + 1,
          logIndex: 0,
        });
        await queueAndServe(
          "rerun-superseded",
          "MetadataUpdateRequested",
          metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        );
        const [queued] = await stateStore.claimDueJobs({ limit: 1, leaseMs: 0 });
        await stateStore.completeJob(queued.id);
        await rerunOf(event, "MetadataUpdateRequested");

        await aiAgentOracle.retryFailedJobs();

        sinon.assert.notCalled(contract.submitConversationMetadata);
        const resolved = alerts().filter(([t]) => String(t).startsWith("RESOLVED:"));
        expect(resolved).to.have.lengthOf(1);
        expect(resolved[0][1]).to.include("Outcome: not applied, a later update");
      });

      // A branch mined whose record was never written looks like one never submitted, so a
      // re-run of a branch always asks the chain, whatever the records say.
      it("asks the chain for a re-run of a branch with no record, and does not submit it again", async () => {
        const args = branchArgs(encrypted({ originalTitle: "My Conversation" }));
        const event = await queueAndServe("rerun-branch-on-chain", "BranchRequested", args);
        const [queued] = await stateStore.claimDueJobs({ limit: 1, leaseMs: 0 });
        await stateStore.completeJob(queued.id);
        await rerunOf(event, "BranchRequested");
        contract.queryFilter.resolves([{ blockNumber: 25 }]);

        await aiAgentOracle.retryFailedJobs();

        sinon.assert.notCalled(contract.submitBranch);
        sinon.assert.called(contract.queryFilter);
        const resolved = alerts().filter(([t]) => String(t).startsWith("RESOLVED:"));
        expect(resolved).to.have.lengthOf(1);
        expect(resolved[0][1]).to.include("Outcome: already done, nothing changed");
      });

      it("gives up at once on an ordinary retry of a branch it cannot tell about", async () => {
        const args = branchArgs(encrypted({ originalTitle: "My Conversation" }));
        await stateStore.recordMetadataUpdate({ conversationId: "124", blockNumber: 21, logIndex: 0 });
        await queueAndServe("unclear-branch-retry", "BranchRequested", args);
        provider.getBlockNumber.resolves(10_000_000);

        await aiAgentOracle.retryFailedJobs();

        sinon.assert.notCalled(contract.submitBranch);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 1 });
        expect(droppedAlerts()).to.have.lengthOf(1);
        expect(droppedAlerts()[0][1]).to.include("Reason: branch-unclear");
      });

      it("takes the operator's word for a branch it cannot tell about, and asks the chain nothing", async () => {
        const args = branchArgs(encrypted({ originalTitle: "My Conversation" }));
        await stateStore.recordMetadataUpdate({ conversationId: "124", blockNumber: 21, logIndex: 0 });
        const event = await queueAndServe("asserted-branch", "BranchRequested", args);
        const [queued] = await stateStore.claimDueJobs({ limit: 1, leaseMs: 0 });
        await stateStore.completeJob(queued.id);
        await stateStore.requeueForRerun({
          transactionHash: event.transactionHash,
          logIndex: event.index,
          eventName: "BranchRequested",
          blockNumber: event.blockNumber,
          branchNotSubmitted: true,
        });
        provider.getBlockNumber.resolves(10_000_000);

        await aiAgentOracle.retryFailedJobs();

        sinon.assert.calledOnce(contract.submitBranch);
        sinon.assert.notCalled(contract.queryFilter);
        const resolved = alerts().filter(([t]) => String(t).startsWith("RESOLVED:"));
        expect(resolved).to.have.lengthOf(1);
        expect(resolved[0][1]).to.include("Outcome: done");
      });

      // The script can mark a row while a retry of it is under way: the notice follows the row
      // as it is removed, not as it was claimed.
      it("tells a re-run marked while its retry was under way", async () => {
        const event = await queueAndServe(
          "marked-in-flight",
          "MetadataUpdateRequested",
          metadataArgs(encrypted({ title: "Renamed", isDeleted: false })),
        );
        const claim = stateStore.claimDueJobs.bind(stateStore);
        sinon.stub(stateStore, "claimDueJobs").callsFake(async (options) => {
          const jobs = await claim(options);
          if (jobs.length > 0) await rerunOf(event, "MetadataUpdateRequested");
          return jobs;
        });

        await aiAgentOracle.retryFailedJobs();

        const resolved = alerts().filter(([t]) => String(t).startsWith("RESOLVED:"));
        expect(resolved).to.have.lengthOf(1);
        expect(resolved[0][1]).to.include("Outcome: done");
      });

      it("tells nothing for a prompt retried successfully", async () => {
        await queueAndServe("retried-prompt", "PromptSubmitted", [
          USER,
          1,
          2,
          3,
          encrypted({ promptText: "hello", isNewConversation: true }),
          "0x6b6579",
        ]);

        await aiAgentOracle.retryFailedJobs();

        const resolved = alerts().filter(([title]) => String(title).startsWith("RESOLVED:"));
        expect(resolved).to.deep.equal([]);
      });
    });

    describe("a log that cannot be decoded", () => {
      const conversationTopic = (id) => ethers.zeroPadValue(ethers.toBeHex(id), 32);
      const undecodableLog = (eventName, conversationId) => ({
        topics: [
          `topic:${eventName}`,
          ethers.zeroPadValue("0x01", 32),
          conversationTopic(conversationId),
        ],
        blockNumber: 30,
        transactionHash: txHash(`undecodable-${eventName}`),
        index: 5,
      });

      it("raises one dropped alert for a branch, with its conversation from the topics", async () => {
        const log = undecodableLog("BranchRequested", 321);
        contract.queryFilter.resolves([log]);

        await aiAgentOracle.processPastEvents(30, 30);
        await settle();

        expect(droppedAlerts()).to.have.lengthOf(1);
        const [title, message] = droppedAlerts()[0];
        expect(title).to.include("branch");
        expect(message).to.include(`Transaction: ${log.transactionHash}`);
        expect(message).to.include("Log index: 5");
        expect(message).to.include("Conversation: 321");
        expect(message).to.include("Reason: undecodable");
        expect(alerts().some(([, m]) => String(m).includes("one-hour timeout"))).to.equal(false);
      });

      it("raises one dropped alert for a rename or delete, with its conversation from the topics", async () => {
        const log = undecodableLog("MetadataUpdateRequested", 654);
        contract.queryFilter.resolves([log]);
        const logged = sinon.stub(console, "error");

        await aiAgentOracle.processPastEvents(30, 30);
        await settle();

        expect(droppedAlerts()).to.have.lengthOf(1);
        expect(droppedAlerts()[0][0]).to.include("rename or delete");
        expect(droppedAlerts()[0][1]).to.include("Conversation: 654");
        expect(droppedLines(logged)).to.deep.equal([
          `[Dropped] rename or delete: tx ${log.transactionHash} log 5 conversation 654 reason undecodable`,
        ]);
      });

      it("keeps the refund-timeout alert for a prompt", async () => {
        contract.queryFilter.resolves([undecodableLog("PromptSubmitted", 5)]);

        await aiAgentOracle.processPastEvents(30, 30);
        await settle();

        expect(droppedAlerts()).to.have.lengthOf(0);
        expect(alerts().some(([, m]) => String(m).includes("one-hour timeout"))).to.equal(true);
      });
    });
  });

  describe("metadata updates of one conversation", () => {
    // A rename and a delete, or one update retried after a later one, must land in the order the
    // chain emitted them: the file submitted last is the conversation's metadata on every device.
    const OWNER = "0x1111111111111111111111111111111111111111";
    const AGENT_ADDRESS = "0x000000000000000000000000000000000000C0dE";
    const deferred = () => {
      let resolve;
      const promise = new Promise((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const settle = async () => {
      for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    };

    let contract;
    let provider;
    let uploads;
    // What each uploaded CID holds, decrypted, so a submission can be read back as a title.
    let uploaded;

    function metadataEvent({ conversationId = 123, title, isDeleted = false, block, index = 0 }) {
      const payload = ethers.toUtf8Bytes(
        createEncryptedString({ title, isDeleted }, FAKE_SESSION_KEY),
      );
      return {
        eventName: "MetadataUpdateRequested",
        args: [OWNER, conversationId, payload, "0x6b6579"],
        blockNumber: block,
        index,
        transactionHash: txHash(`meta-${conversationId}-${block}-${index}`),
        getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
      };
    }

    /** The titles submitted on chain for a conversation, in the order they were submitted. */
    function submitted(conversationId = 123) {
      return contract.submitConversationMetadata
        .getCalls()
        .filter((call) => String(call.args[0]) === String(conversationId))
        .map((call) => uploaded.get(call.args[1]))
        .map((file) => (file.isDeleted ? `deleted:${file.title}` : file.title));
    }

    /** Puts a failed event in the retry queue and makes its receipt readable. */
    async function failedEarlier(event) {
      await stateStore.enqueueFailedJob({
        transactionHash: event.transactionHash,
        logIndex: event.index,
        eventName: event.eventName,
        blockNumber: event.blockNumber,
        delayMs: 0,
      });
      provider.getTransactionReceipt.withArgs(event.transactionHash).resolves({
        logs: [{ address: AGENT_ADDRESS, index: event.index, event }],
        blockNumber: event.blockNumber,
        transactionHash: event.transactionHash,
      });
    }

    beforeEach(() => {
      ({ contract, provider } = stubs["./contractUtility"].initializeOracle());
      contract.isOracle.resolves(true);
      contract.interface.parseLog.callsFake((log) =>
        log.event ? { name: log.event.eventName, args: log.event.args } : null,
      );
      provider.getBlock.resolves({ timestamp: Math.floor(Date.now() / 1000) });
      uploaded = new Map();
      // `delays` are taken in the order uploads start; `delayFor` holds one title's upload.
      uploads = { inFlight: 0, most: 0, delays: [], delayFor: {} };
      stubs["./storage/storage"].uploadData.callsFake(async (buffer) => {
        const file = decryptSymmetrically(buffer.toString(), FAKE_SESSION_KEY);
        const cid = `fake_cid_${uploaded.size}_${file.title}_${file.isDeleted}`;
        uploaded.set(cid, file);
        uploads.inFlight += 1;
        uploads.most = Math.max(uploads.most, uploads.inFlight);
        const delay = uploads.delayFor[file.title] ?? uploads.delays.shift() ?? 0;
        try {
          if (typeof delay === "number") await new Promise((r) => setTimeout(r, delay));
          else await delay;
        } finally {
          uploads.inFlight -= 1;
        }
        return cid;
      });
    });

    it("applies two updates of one batch in chain order when the first upload is slower", async () => {
      // The rename's upload takes longer than the delete's: run side by side, the rename would be
      // submitted last and bring the deleted conversation back.
      uploads.delays.push(60, 0);
      contract.queryFilter.resolves([
        metadataEvent({ title: "Renamed", block: 10 }),
        metadataEvent({ title: "Renamed", isDeleted: true, block: 11 }),
      ]);

      await aiAgentOracle.processPastEvents(10, 11);

      expect(submitted()).to.deep.equal(["Renamed", "deleted:Renamed"]);
      expect(uploads.most, "the two updates never ran at once").to.equal(1);
    });

    it("orders two updates of one block by log index", async () => {
      uploads.delays.push(60, 0);
      contract.queryFilter.resolves([
        metadataEvent({ title: "First", block: 10, index: 1 }),
        metadataEvent({ title: "Second", block: 10, index: 2 }),
      ]);

      await aiAgentOracle.processPastEvents(10, 10);

      expect(submitted()).to.deep.equal(["First", "Second"]);
    });

    it("does not hold up another conversation's update", async () => {
      const slow = deferred();
      // By title: the two run side by side, so which upload starts first is not fixed.
      uploads.delayFor.Slow = slow.promise;
      contract.queryFilter.resolves([
        metadataEvent({ conversationId: 1, title: "Slow", block: 10 }),
        metadataEvent({ conversationId: 2, title: "Quick", block: 11 }),
      ]);

      const scan = aiAgentOracle.processPastEvents(10, 11);
      // Waits for the quick update itself, up to two seconds, not for a fixed time: the slow
      // upload is held open until this test lets it go, so only a held-up scan can time this out.
      const deadline = Date.now() + 2000;
      while (submitted(2).length === 0 && Date.now() < deadline) {
        await settle();
        await new Promise((r) => setTimeout(r, 5));
      }

      expect(submitted(2), "the other conversation is answered meanwhile").to.deep.equal(["Quick"]);
      expect(submitted(1)).to.deep.equal([]);
      slow.resolve();
      await scan;
      expect(submitted(1)).to.deep.equal(["Slow"]);
    });

    it("skips an older update retried after a newer one has landed, and completes its job", async () => {
      const rename = metadataEvent({ title: "Renamed", block: 10 });
      const remove = metadataEvent({ title: "Renamed", isDeleted: true, block: 11 });
      contract.queryFilter.resolves([remove]);
      await aiAgentOracle.processPastEvents(11, 11);
      await failedEarlier(rename);
      const uploadsBefore = stubs["./storage/storage"].uploadData.callCount;

      await aiAgentOracle.retryFailedJobs();

      expect(submitted()).to.deep.equal(["deleted:Renamed"]);
      expect(stubs["./storage/storage"].uploadData.callCount, "nothing uploaded").to.equal(
        uploadsBefore,
      );
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
      // No alarm, and no notice: an ordinary retry was never told to the operator.
      expect(stubs["./alerting"].sendAlert.callCount, "nothing sent").to.equal(0);
    });

    it("skips an older update retried after a restart, once a newer one landed before it", async () => {
      const rename = metadataEvent({ title: "Renamed", block: 10 });
      const remove = metadataEvent({ title: "Renamed", isDeleted: true, block: 11 });
      contract.queryFilter.resolves([remove]);
      await aiAgentOracle.processPastEvents(11, 11);
      await failedEarlier(rename);

      // A new process: a fresh module, and a store opened again on the same files.
      const reopened = realStateStore.createFileStateStore({
        statePath: tempState.statePath,
        jobsPath: tempState.jobsPath,
        metadataPath: tempState.metadataPath,
      });
      const restarted = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);
      restarted.initForTest({
        ...stubs["./contractUtility"].initializeOracle(),
        stateStore: reopened,
      });

      await restarted.retryFailedJobs();

      expect(submitted()).to.deep.equal(["deleted:Renamed"]);
      expect(await reopened.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("applies a newer update retried after an older one landed", async () => {
      const rename = metadataEvent({ title: "Renamed", block: 10 });
      const remove = metadataEvent({ title: "Renamed", isDeleted: true, block: 11 });
      contract.queryFilter.resolves([rename]);
      await aiAgentOracle.processPastEvents(10, 10);
      await failedEarlier(remove);

      await aiAgentOracle.retryFailedJobs();

      expect(submitted()).to.deep.equal(["Renamed", "deleted:Renamed"]);
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    it("does not submit an update a second time when its range is scanned again", async () => {
      contract.queryFilter.resolves([metadataEvent({ title: "Renamed", block: 10 })]);

      await aiAgentOracle.processPastEvents(10, 10);
      await aiAgentOracle.processPastEvents(10, 10);

      expect(submitted()).to.deep.equal(["Renamed"]);
    });

    it("sends an update to the retry queue when the order record cannot be read", async () => {
      sinon.stub(stateStore, "lastMetadataUpdate").rejects(new Error("connection terminated"));
      const rename = metadataEvent({ title: "Renamed", block: 10 });

      await aiAgentOracle.handleAndRecord(
        "MetadataUpdateRequested",
        aiAgentOracle.handleMetadataUpdate,
        ...rename.args,
        rename,
      );

      expect(submitted()).to.deep.equal([]);
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
    });

    it("keeps an update that landed even when its position cannot be recorded", async () => {
      sinon.stub(stateStore, "recordMetadataUpdate").rejects(new Error("connection terminated"));
      const sentry = stubs["@sentry/node"].captureException;
      const remove = metadataEvent({ title: "Renamed", isDeleted: true, block: 11 });
      const rename = metadataEvent({ title: "Renamed", block: 10 });

      await aiAgentOracle.handleMetadataUpdate(...remove.args, remove);

      sinon.assert.calledWithMatch(sentry, sinon.match.any, {
        tags: { site: "metadata_order_record" },
      });
      // Not lost in this process: an older update met afterwards is still skipped.
      await aiAgentOracle.handleMetadataUpdate(...rename.args, rename);
      expect(submitted()).to.deep.equal(["deleted:Renamed"]);
    });

    it("refuses an update whose position on the chain cannot be read", async () => {
      const event = { ...metadataEvent({ title: "Renamed", block: 10 }), index: undefined };

      let error;
      try {
        await aiAgentOracle.handleMetadataUpdate(...event.args, event);
      } catch (e) {
        error = e;
      }

      expect(error?.message).to.match(/position/);
      expect(submitted()).to.deep.equal([]);
    });
  });

  describe("branch titles stay within the title limit", () => {
    // The validator's title limit, written out so these tests do not depend on how it is named.
    const MAX_TITLE_LENGTH = 100;
    const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const encrypted = (obj) => ethers.toUtf8Bytes(createEncryptedString(obj, FAKE_SESSION_KEY));
    let eventBlock = 2000;
    const event = () => ({
      blockNumber: (eventBlock += 1),
      index: 0,
      getBlock: () => Promise.resolve({ timestamp: Date.now() }),
    });

    /** Branches a conversation titled `originalTitle` and gives back the title the oracle wrote. */
    async function branchOf(originalTitle) {
      const upload = stubs["./storage/storage"].uploadData;
      upload.resetHistory();
      await aiAgentOracle.handleBranch(
        "0xUser",
        123,
        457,
        124,
        encrypted({ originalTitle }),
        "0x6b6579",
        event(),
      );
      const titles = upload
        .getCalls()
        .map((call) => {
          try {
            return decryptSymmetrically(call.args[0].toString(), FAKE_SESSION_KEY).title;
          } catch {
            return undefined; // the key file is not a sealed JSON file
          }
        })
        .filter((title) => title !== undefined);
      expect(titles).to.have.lengthOf(1);
      return titles[0];
    }

    it("is the limit the validator exports", () => {
      expect(require("../src/payloadValidator").MAX_TITLE_LENGTH).to.equal(MAX_TITLE_LENGTH);
    });

    it("writes a branch title no longer than the limit, and a branch of that branch is accepted", async () => {
      const original = "t".repeat(MAX_TITLE_LENGTH);

      const first = await branchOf(original);
      expect(first.startsWith("Branch of t")).to.equal(true);
      expect(first.length).to.equal(MAX_TITLE_LENGTH);

      const second = await branchOf(first);
      expect(second.length).to.be.at.most(MAX_TITLE_LENGTH);
      const submitBranch = stubs["./contractUtility"].initializeOracle().contract.submitBranch;
      expect(submitBranch.callCount, "both branches are submitted").to.equal(2);
    });

    it("keeps a short branch title whole", async () => {
      expect(await branchOf("My Conversation")).to.equal("Branch of My Conversation");
    });

    it("never cuts a character in two", async () => {
      // "Branch of " and 89 letters is 99 code units; the emoji after them is two, so it cannot be cut and is left out.
      const original = `${"a".repeat(89)}\u{1F600}tail`;

      const title = await branchOf(original);

      expect(title).to.equal(`Branch of ${"a".repeat(89)}`);
      expect(LONE_SURROGATE.test(title)).to.equal(false);
    });

    it("accepts a branch of a conversation whose title the oracle wrote before titles were capped", async () => {
      // The longest such title: the prefix on a title of the full limit.
      const written = `Branch of ${"t".repeat(MAX_TITLE_LENGTH)}`;

      const title = await branchOf(written);

      expect(title.length).to.equal(MAX_TITLE_LENGTH);
    });

    it("accepts deleting a conversation whose title the oracle wrote before titles were capped", async () => {
      // The dApp sends the conversation's stored title with a delete.
      const written = `Branch of ${"t".repeat(MAX_TITLE_LENGTH)}`;

      await aiAgentOracle.handleMetadataUpdate(
        "0xUser",
        124,
        encrypted({ title: written, isDeleted: true }),
        "0x6b6579",
        event(),
      );

      const submitMeta =
        stubs["./contractUtility"].initializeOracle().contract.submitConversationMetadata;
      expect(submitMeta.calledOnce).to.equal(true);
    });

    it("still refuses a title longer than any the oracle has written", async () => {
      const tooLong = `Branch of ${"t".repeat(MAX_TITLE_LENGTH + 1)}`;

      const thrown = await aiAgentOracle
        .handleBranch("0xUser", 123, 457, 124, encrypted({ originalTitle: tooLong }), "0x6b6579", event())
        .then(
          () => undefined,
          (error) => error,
        );

      expect(thrown?.name).to.equal("BadInputError");
    });
  });

  describe("receipt waits are bounded", () => {
    const OWN_TX = "0xOwnTx";

    before(async () => {
      // The handlers strip fence tags from prompts and answers; that needs the Brain loaded.
      await require("../src/inboundPrompt").initInboundPrompt();
    });
    const encrypted = (obj) => ethers.toUtf8Bytes(createEncryptedString(obj, FAKE_SESSION_KEY));
    // Each event later on the chain than the last: a metadata update is applied in chain order.
    let eventBlock = 1000;
    const event = () => ({
      blockNumber: (eventBlock += 1),
      index: 0,
      getBlock: () => Promise.resolve({ timestamp: Date.now() }),
    });
    const components = () => stubs["./contractUtility"].initializeOracle();

    /**
     * A sent transaction whose receipt never comes. Its wait behaves as ethers v6's does: with no
     * timeout it never settles; with one it rejects with code TIMEOUT once the timeout has passed
     * (here at once, so the suite does not wait for the real limit).
     */
    function txWithNoReceipt() {
      return {
        hash: OWN_TX,
        wait: sinon.stub().callsFake(
          (_confirms, timeout) =>
            new Promise((_resolve, reject) => {
              if (timeout > 0) {
                setTimeout(() => reject(ethers.makeError("wait for transaction timeout", "TIMEOUT")), 0);
              }
            }),
        ),
      };
    }

    /** How `promise` has settled after `ms`: resolved, rejected (with the error) or pending. */
    function settledWithin(promise, ms = 1000) {
      return Promise.race([
        promise.then(
          () => ({ state: "resolved" }),
          (error) => ({ state: "rejected", error }),
        ),
        new Promise((resolve) => setTimeout(() => resolve({ state: "pending" }), ms)),
      ]);
    }

    /** A metadata update with a healthy transaction: it can only submit once the lock is free. */
    async function nextSubmissionGoesThrough() {
      const { contract } = components();
      contract.submitConversationMetadata.reset();
      contract.submitConversationMetadata.resolves({
        hash: "0xNext",
        wait: () => Promise.resolve({ hash: "0xNext" }),
      });
      const next = await settledWithin(
        aiAgentOracle.handleMetadataUpdate(
          "0xUser",
          77,
          encrypted({ title: "Next", isDeleted: false }),
          "0x6b6579",
          event(),
        ),
      );
      expect(next.state, "the transaction lock was released").to.equal("resolved");
      expect(contract.submitConversationMetadata.calledOnce).to.equal(true);
    }

    const submissions = [
      {
        name: "a prompt's answer",
        send: (contract, tx) => contract.submitAnswer.resolves(tx),
        run: () =>
          aiAgentOracle.handlePrompt(
            "0xUser",
            123,
            456,
            457,
            encrypted({
              promptText: "Hello",
              isNewConversation: true,
              previousMessageId: null,
              previousMessageCID: null,
            }),
            "0x6b6579",
            event(),
          ),
      },
      {
        name: "a regenerated answer",
        send: (contract, tx) => contract.submitAnswer.resolves(tx),
        run: () =>
          aiAgentOracle.handleRegeneration(
            "0xUser",
            123,
            456,
            457,
            458,
            encrypted({
              instructions: "shorter",
              promptMessageCID: "bafkr6ipromptaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              originalAnswerMessageCID: "bafkr6iprevansweraaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            }),
            "0x6b6579",
            event(),
          ),
      },
      {
        name: "a branch",
        send: (contract, tx) => contract.submitBranch.resolves(tx),
        run: () =>
          aiAgentOracle.handleBranch(
            "0xUser",
            123,
            457,
            124,
            encrypted({ originalTitle: "Mine" }),
            "0x6b6579",
            event(),
          ),
      },
      {
        name: "a metadata update",
        send: (contract, tx) => contract.submitConversationMetadata.resolves(tx),
        run: () =>
          aiAgentOracle.handleMetadataUpdate(
            "0xUser",
            123,
            encrypted({ title: "T", isDeleted: false }),
            "0x6b6579",
            event(),
          ),
      },
    ];

    for (const { name, send, run } of submissions) {
      it(`stops waiting for ${name}'s receipt at RECEIPT_WAIT_TIMEOUT_MS, frees the lock, and hands an unmined submission to the retry`, async () => {
        const { contract, provider } = components();
        const tx = txWithNoReceipt();
        send(contract, tx);
        provider.getTransactionReceipt.withArgs(OWN_TX).resolves(null);

        const outcome = await settledWithin(run());

        expect(outcome.state, "the wait must end").to.equal("rejected");
        expect(outcome.error.code, "the timeout reaches the retry handling").to.equal("TIMEOUT");
        expect(tx.wait.firstCall.args).to.deep.equal([1, aiAgentOracle.RECEIPT_WAIT_TIMEOUT_MS]);
        await nextSubmissionGoesThrough();
      });
    }

    // A submission that was mined is done: it is not handed to the retry, which would submit the
    // same branch or metadata update a second time.
    for (const { name, send, run } of submissions) {
      it(`counts ${name} as submitted when its receipt wait times out but its own transaction was mined`, async () => {
        const { contract, provider } = components();
        send(contract, txWithNoReceipt());
        provider.getTransactionReceipt.withArgs(OWN_TX).resolves({ hash: OWN_TX, status: 1 });

        const outcome = await settledWithin(run());

        expect(outcome.state).to.equal("resolved");
        await nextSubmissionGoesThrough();
      });
    }

    // A submission still not mined after the wait is queued for retry as before; an operator is
    // told once per stretch (stuckSubmissionAlert.js), by kind: which call, how long, the nonce gap.
    describe("a submission still not mined after the wait", () => {
      const STUCK_TITLE = "CRITICAL: Oracle submission not mined";
      const alerts = () => stubs["./alerting"].sendAlert.getCalls().map((call) => call.args);
      const stuckAlerts = () => alerts().filter(([title]) => title === STUCK_TITLE);

      /** The alert is sent without being awaited; give its promise chain a few turns. */
      async function settle() {
        for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
      }

      beforeEach(() => {
        const { provider } = components();
        // Pending 7, latest 5: two transactions from the signer sent and not mined.
        provider.getTransactionCount = sinon.stub();
        provider.getTransactionCount.withArgs("0xOracleAddress", "pending").resolves(7);
        provider.getTransactionCount.withArgs("0xOracleAddress", "latest").resolves(5);
      });

      const calls = ["submitAnswer", "submitAnswer", "submitBranch", "submitConversationMetadata"];
      submissions.forEach(({ name, send, run }, i) => {
        it(`alerts once, by kind, when ${name} is still not mined, and still hands it to the retry`, async () => {
          const { contract, provider } = components();
          send(contract, txWithNoReceipt());
          provider.getTransactionReceipt.withArgs(OWN_TX).resolves(null);

          const outcome = await settledWithin(run());
          await settle();

          expect(outcome.state).to.equal("rejected");
          expect(outcome.error.code, "the retry handling is unchanged").to.equal("TIMEOUT");
          expect(stuckAlerts()).to.have.lengthOf(1);
          const message = stuckAlerts()[0][1];
          expect(message).to.include(calls[i]);
          expect(message).to.include("2 minutes");
          expect(message).to.include("2 transaction(s)");
          expect(message, "by kind only: no transaction hash").not.to.include(OWN_TX);
          sinon.assert.calledWithMatch(stubs["@sentry/node"].captureMessage, "Oracle submission not mined", {
            tags: { site: "submission_stuck", call: calls[i] },
          });
        });
      });

      it("alerts once for a stretch of stuck submissions, and says when one is mined again", async () => {
        const { contract, provider } = components();
        provider.getTransactionReceipt.withArgs(OWN_TX).resolves(null);
        for (let i = 0; i < 3; i++) {
          contract.submitConversationMetadata.resolves(txWithNoReceipt());
          await settledWithin(
            aiAgentOracle.handleMetadataUpdate(
              "0xUser",
              200 + i,
              encrypted({ title: "T", isDeleted: false }),
              "0x6b6579",
              event(),
            ),
          );
        }
        await settle();
        expect(stuckAlerts(), "three stuck submissions, one alert").to.have.lengthOf(1);

        await nextSubmissionGoesThrough();
        await settle();

        expect(alerts().map(([title]) => title)).to.include(
          "RESOLVED: Oracle submissions are being mined again",
        );
      });

      it("does not alert when the read by hash fails: whether it was mined is not known", async () => {
        const { contract, provider } = components();
        contract.submitConversationMetadata.resolves(txWithNoReceipt());
        provider.getTransactionReceipt.withArgs(OWN_TX).rejects(new Error("RPC down"));

        await settledWithin(
          aiAgentOracle.handleMetadataUpdate(
            "0xUser",
            300,
            encrypted({ title: "T", isDeleted: false }),
            "0x6b6579",
            event(),
          ),
        );
        await settle();

        expect(stuckAlerts()).to.have.lengthOf(0);
      });

      it("does not alert for a wait that failed for another reason than its time limit", async () => {
        const { contract, provider } = components();
        contract.submitConversationMetadata.resolves({
          hash: OWN_TX,
          wait: () => Promise.reject(ethers.makeError("connection reset", "NETWORK_ERROR")),
        });
        provider.getTransactionReceipt.withArgs(OWN_TX).resolves(null);

        await settledWithin(
          aiAgentOracle.handleMetadataUpdate(
            "0xUser",
            301,
            encrypted({ title: "T", isDeleted: false }),
            "0x6b6579",
            event(),
          ),
        );
        await settle();

        expect(stuckAlerts()).to.have.lengthOf(0);
      });
    });

    it("sets a limit a healthy network never reaches", () => {
      // Base makes a block every 200 ms; a healthy network includes a transaction within seconds.
      expect(aiAgentOracle.RECEIPT_WAIT_TIMEOUT_MS).to.be.at.least(60 * 1000);
      expect(aiAgentOracle.RECEIPT_WAIT_TIMEOUT_MS).to.be.at.most(10 * 60 * 1000);
    });

    it("bounds the wait for the oracle's own registration on the Sapphire localnet", async () => {
      const originalNetwork = process.env.NETWORK_NAME;
      process.env.NETWORK_NAME = "sapphire-localnet";
      try {
        const mod = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);
        const base = components();
        mod.initForTest({ ...base, isSapphire: true });
        base.contract.isOracle.resolves(false);
        const tx = txWithNoReceipt();
        base.contract.addOracle.resolves(tx);

        const outcome = await settledWithin(mod.ensureOracleAuthorized());

        expect(outcome.state, "start-up must not hang on the receipt").to.equal("rejected");
        expect(tx.wait.firstCall.args).to.deep.equal([1, mod.RECEIPT_WAIT_TIMEOUT_MS]);
      } finally {
        if (originalNetwork === undefined) delete process.env.NETWORK_NAME;
        else process.env.NETWORK_NAME = originalNetwork;
      }
    });
  });

  describe("Error Handling", () => {
    it("should add a job to the retry queue if a retryable error occurs", async () => {
      stubs["./storage/storage"].uploadData.rejects(new Error("Irys is down"));
      const user = "0xUser";
      const conversationId = 123;
      const promptMessageId = 456;
      const answerMessageId = 457;
      const roflEncryptedKey = "0x6b6579";

      const clientPayload = { promptText: "This will fail", isNewConversation: true };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );

      const fakeEvent = {
        blockNumber: 100,
        transactionHash: txHash("irys-down"),
        index: 0,
        args: [
          user,
          conversationId,
          promptMessageId,
          answerMessageId,
          payloadBytes,
          roflEncryptedKey,
        ],
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };

      await aiAgentOracle.handleAndRecord(
        "PromptSubmitted",
        aiAgentOracle.handlePrompt,
        ...fakeEvent.args,
        fakeEvent,
      );

      expect(stubs["./contractUtility"].initializeOracle().contract.submitAnswer.called).to.be
        .false;
      // A retryable error should queue a job but not trigger a critical alert.
      expect(stubs["./alerting"].sendAlert.called).to.be.false;

      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      storeClock.ms += 24 * 60 * 60 * 1000;
      const [job] = await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 });
      expect(job.eventName).to.equal("PromptSubmitted");

      // Queuing a job does not move the cursor: the scan that owns the batch does that.
      expect(await stateStore.loadCursor()).to.equal(null);
    });

    it("queues a RetryableError for retry even when its message matches none of the legacy substrings", async () => {
      // 2026-11-09: the storage wrapper surfaced the SDK's raw `Service Unavailable` text and the
      // string classifier dropped the prompt as fatal. The contract is the TYPE, not the words.
      stubs["./storage/storage"].uploadData.rejects(
        new RetryableError("Failed to upload file chunk: Service Unavailable"),
      );
      const clientPayload = { promptText: "Transient storage failure", isNewConversation: true };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );
      const fakeEvent = {
        blockNumber: 56696323,
        transactionHash: txHash("service-unavailable"),
        index: 7,
        args: ["0xUser", 281, 619, 620, payloadBytes, "0x6b6579"],
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };
      await aiAgentOracle.handleAndRecord(
        "PromptSubmitted",
        aiAgentOracle.handlePrompt,
        ...fakeEvent.args,
        fakeEvent,
      );
      const fatal = stubs["./alerting"].sendAlert
        .getCalls()
        .find((c) => String(c.args[0]).includes("Oracle Fatal Error"));
      expect(fatal, "a typed retryable error is never fatal").to.be.undefined;
      storeClock.ms += 24 * 60 * 60 * 1000;
      const jobs = await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 });
      expect(jobs, "the event must be queued for retry").to.have.lengthOf(1);
      expect(jobs[0].blockNumber).to.equal(56696323);
    });

    it("queues a prompt that no model answered for retry, and submits nothing", async () => {
      stubs["node-fetch"].rejects(new Error("every provider is down"));
      process.env.CHAIN_GPT_API_KEY = "fake-key";
      const clientPayload = { promptText: "Nobody can answer this now", isNewConversation: true };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );
      const fakeEvent = {
        blockNumber: 200,
        transactionHash: txHash("no-model-answer"),
        index: 3,
        args: ["0xUser", 77, 78, 79, payloadBytes, "0x6b6579"],
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };

      await aiAgentOracle.handleAndRecord(
        "PromptSubmitted",
        aiAgentOracle.handlePrompt,
        ...fakeEvent.args,
        fakeEvent,
      );

      const mockedContract = stubs["./contractUtility"].initializeOracle().contract;
      expect(mockedContract.submitAnswer.called).to.equal(false);
      expect(stubs["./storage/storage"].uploadData.called).to.equal(false);
      const fatal = stubs["./alerting"].sendAlert
        .getCalls()
        .find((c) => String(c.args[0]).includes("Oracle Fatal Error"));
      expect(fatal, "an outage of the models is not a fatal error").to.be.undefined;
      storeClock.ms += 24 * 60 * 60 * 1000;
      const jobs = await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 });
      expect(jobs, "the prompt waits in the retry queue").to.have.lengthOf(1);
      expect(jobs[0].blockNumber).to.equal(200);
    });

    it("should send a critical alert for a non-retryable error", async () => {
      // A failure of the oracle's own decryption (its runtime reports it with a code), which is
      // not the sender's doing.
      stubs["./ecies"].eciesDecrypt.rejects(
        Object.assign(new Error("Decryption failed"), { code: "ERR_CRYPTO_OPERATION_FAILED" }),
      );

      const user = "0xUser";
      const conversationId = 1;
      const promptMessageId = 2;
      const answerMessageId = 3;
      const payload = "0xpayload";
      const roflEncryptedKey = "0x6b6579";

      const fakeEvent = {
        blockNumber: 101,
        args: [user, conversationId, promptMessageId, answerMessageId, payload, roflEncryptedKey],
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      };

      await aiAgentOracle.handleAndRecord(
        "PromptSubmitted",
        aiAgentOracle.handlePrompt,
        ...fakeEvent.args,
        fakeEvent,
      );

      // Assert that a critical alert was sent.
      sinon.assert.calledWithMatch(stubs["./alerting"].sendAlert, "CRITICAL: Oracle Fatal Error");

      // Assert that the job was NOT added to the retry queue.
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
    });

    // ethers writes the refused transaction into a call exception's message, calldata and all, and
    // calldata is an encrypted payload: any run of digits occurs in it. Whether a refusal is tried
    // again must never depend on what its data happens to spell.
    describe("an error whose text only happens to hold a status number", () => {
      const promptEvent = (name) => ({
        blockNumber: 101,
        transactionHash: txHash(name),
        index: 0,
        args: ["0xUser", 1, 2, 3, "0xpayload", "0x6b6579"],
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
      });
      const handle = (event) =>
        aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          aiAgentOracle.handlePrompt,
          ...event.args,
          event,
        );
      // Calldata that spells both status numbers and a word the fallback also looks for.
      const calldata =
        `0x3a5023aa${"00".repeat(28)}5029f4${"ab".repeat(20)}c5031d` +
        Buffer.from("fetch").toString("hex");
      const noJobs = { pending: 0, exhausted: 0 };

      it("does not try a refusal by the contract again", async () => {
        // EnforcedPause(), as ethers reports it from the gas estimate of a submission.
        const refused = Object.assign(
          new Error(
            'execution reverted (unknown custom error) (action="estimateGas", data="0xd93c0665", ' +
              `reason=null, transaction={ "data": "${calldata}", ` +
              '"from": "0x00000000000000000000000000000000000000a1", ' +
              '"to": "0x00000000000000000000000000000000000000b2" }, invocation=null, ' +
              "revert=null, code=CALL_EXCEPTION, version=6.15.0)",
          ),
          { code: "CALL_EXCEPTION", data: "0xd93c0665" },
        );
        expect(refused.message, "the message spells 502").to.include("502");
        expect(refused.message, "the message spells 503").to.include("503");
        stubs["./ecies"].eciesDecrypt.rejects(refused);

        await handle(promptEvent("refused-by-contract"));

        expect(await stateStore.countFailedJobs()).to.deep.equal(noJobs);
        sinon.assert.calledWithMatch(stubs["./alerting"].sendAlert, "CRITICAL: Oracle Fatal Error");
      });

      it("does not try an undecodable answer again for the digits in its data", async () => {
        const undecodable = Object.assign(
          new Error(
            `could not decode result data (value="${calldata}", info={  }, code=BAD_DATA, version=6.15.0)`,
          ),
          { code: "BAD_DATA", value: calldata },
        );
        stubs["./ecies"].eciesDecrypt.rejects(undecodable);

        await handle(promptEvent("undecodable"));

        expect(await stateStore.countFailedJobs()).to.deep.equal(noJobs);
      });

      it("still tries again an error that names the status as a number of its own", async () => {
        // With a code, so that it is the oracle's own failure and not read as a sender's bad input.
        stubs["./ecies"].eciesDecrypt.rejects(
          Object.assign(new Error("The gateway answered 503 for the chunk"), { code: "ERR_GATEWAY" }),
        );

        await handle(promptEvent("status-as-a-number"));

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      });
    });

    // A prompt's wrapped session key and its payload bytes are the sender's. Read with the
    // oracle's own healthy key, anything malformed in them is bad input: dropped, with no fatal
    // alert, no Sentry event and no `answer_failed`, however many such prompts are sent. A wrap
    // that cannot be opened is also what every prompt looks like when the dApp wraps to a key the
    // oracle does not hold, so that one case is said once an hour, never once per prompt.
    describe("a wrapped key or payload the sender got wrong", () => {
      const realEcies = require("../src/ecies");

      const oraclePublicKey = () => realEcies.publicKeyFromPrivateKey(process.env.PRIVATE_KEY);
      const wrap = (key) => realEcies.eciesEncrypt(oraclePublicKey(), key);
      const validPayload = () =>
        ethers.toUtf8Bytes(
          createEncryptedString(
            { promptText: "hello", isNewConversation: true, previousMessageCID: null },
            FAKE_SESSION_KEY,
          ),
        );

      const cases = {
        "a version byte other than 1": async () => {
          const blob = await wrap(FAKE_SESSION_KEY);
          blob[0] = 0x02;
          return { blob, payload: validPayload() };
        },
        "a wrap too short to hold a key": async () => ({
          blob: Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(92)]),
          payload: validPayload(),
        }),
        "a public key that is not a point on the curve": async () => ({
          blob: Buffer.concat([
            Buffer.from([0x01, 0x04]),
            Buffer.alloc(64, 0xff),
            crypto.randomBytes(12 + 48),
          ]),
          payload: validPayload(),
        }),
        "a wrap whose authentication tag does not match": async () => {
          const blob = await wrap(FAKE_SESSION_KEY);
          blob[blob.length - 1] ^= 0x01;
          return { blob, payload: validPayload() };
        },
        "a well-formed wrap of a 16-byte key": async () => ({
          blob: await wrap(crypto.randomBytes(16)),
          payload: validPayload(),
        }),
        "payload bytes that are not UTF-8": async () => ({
          blob: await wrap(FAKE_SESSION_KEY),
          payload: Uint8Array.from([0x41, 0xff, 0xfe, 0x2e, 0x42]),
        }),
      };

      const NOTICE = /Requests Could( Not)? Be Read$/;
      // The line of the notice each case is counted on.
      const COUNTED_AS = {
        "a version byte other than 1": /did not open: 1/,
        "a wrap too short to hold a key": /did not open: 1/,
        "a public key that is not a point on the curve": /did not open: 1/,
        "a wrap whose authentication tag does not match": /did not open: 1/,
        "a well-formed wrap of a 16-byte key": /not 32 bytes: 1/,
        "payload bytes that are not UTF-8": /not UTF-8 text: 1/,
      };

      for (const [name, build] of Object.entries(cases)) {
        it(`drops ${name} as bad input, with no fatal alert and no Sentry event`, async () => {
          stubs["./ecies"].eciesDecrypt.callsFake(realEcies.eciesDecrypt);
          const recordAnswerActivity = sinon.stub().resolves();
          const mod = withTestKeys(
            proxyquire("../src/aiAgentOracle", {
              ...stubs,
              "./answerActivity": { recordAnswerActivity },
            }),
            stubs["./ecies"],
          );
          mod.initForTest({ ...stubs["./contractUtility"].initializeOracle(), stateStore });
          const { blob, payload } = await build();
          const fakeEvent = {
            blockNumber: 104,
            transactionHash: txHash(`bad-input-${name}`),
            index: 0,
            args: ["0xUser", 1, 2, 3, payload, ethers.hexlify(blob)],
            getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
          };

          await mod.handleAndRecord("PromptSubmitted", mod.handlePrompt, ...fakeEvent.args, fakeEvent);

          const calls = stubs["./alerting"].sendAlert.getCalls();
          expect(calls, "the counted notice and nothing else").to.have.lengthOf(1);
          expect(String(calls[0].args[0])).to.match(NOTICE);
          expect(String(calls[0].args[0])).to.not.match(/^CRITICAL/);
          expect(String(calls[0].args[1])).to.match(COUNTED_AS[name]);
          expect(stubs["@sentry/node"].captureException.called, "no Sentry event").to.be.false;
          expect(
            recordAnswerActivity.getCalls().filter((c) => c.args[0]?.kind === "answer_failed"),
            "no answer_failed",
          ).to.have.lengthOf(0);
          expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
          expect(
            stubs["./contractUtility"].initializeOracle().contract.submitAnswer.called,
          ).to.be.false;
        });
      }

      describe("the counted notice", () => {
        const HOUR = 60 * 60 * 1000;
        let clock;
        let mod;
        let sequence;

        beforeEach(() => {
          stubs["./ecies"].eciesDecrypt.callsFake(realEcies.eciesDecrypt);
          clock = { ms: 1_000_000 };
          sequence = 0;
          mod = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);
          mod.initForTest({
            ...stubs["./contractUtility"].initializeOracle(),
            stateStore,
            monotonicNow: () => clock.ms,
          });
        });

        async function send(blob, payload) {
          sequence += 1;
          const fakeEvent = {
            blockNumber: 300 + sequence,
            transactionHash: txHash(`counted-${sequence}`),
            index: 0,
            args: ["0xUser", 1, 2, 3, payload, ethers.hexlify(blob)],
            getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
          };
          await mod.handleAndRecord("PromptSubmitted", mod.handlePrompt, ...fakeEvent.args, fakeEvent);
        }
        const unopened = async () =>
          send(...Object.values(await cases["a wrap whose authentication tag does not match"]()));
        // Opens and decodes, then fails the schema: read, though not answered.
        const readButNotAnswered = async () =>
          send(
            await wrap(FAKE_SESSION_KEY),
            ethers.toUtf8Bytes(createEncryptedString({}, FAKE_SESSION_KEY)),
          );
        const notices = () =>
          stubs["./alerting"].sendAlert
            .getCalls()
            .filter((c) => NOTICE.test(String(c.args[0])))
            .map((c) => ({ title: String(c.args[0]), message: String(c.args[1]) }));

        it("is sent once an hour however many prompts cannot be read, and not before", async () => {
          await unopened();
          await unopened();
          await unopened();
          expect(notices(), "the first, at once").to.have.lengthOf(1);

          clock.ms += HOUR - 1;
          await unopened();
          expect(notices(), "held inside the hour").to.have.lengthOf(1);

          clock.ms += 1;
          await unopened();
          expect(notices(), "sent again at the hour").to.have.lengthOf(2);
        });

        it("costs the event nothing when the notice cannot be sent", async () => {
          stubs["./alerting"].sendAlert.rejects(new Error("alert channel down"));
          try {
            await unopened(); // dropped; its notice fails to send
            clock.ms += HOUR;
            await readButNotAnswered();
            await unopened();
            await readButNotAnswered(); // a handled event with a notice due
          } finally {
            stubs["./alerting"].sendAlert.resolves();
          }

          expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
        });

        it("is CRITICAL when none was read in the hour and three or more could not be", async () => {
          await unopened(); // the first notice, which resets the counts
          await unopened();
          await unopened();
          clock.ms += HOUR;
          await unopened();

          const [, second] = notices();
          expect(second.title).to.match(/^CRITICAL: /);
          expect(second.message).to.include("Requests read since the last notice: 0");
          expect(second.message).to.include("Requests that could not be read: 3");
          expect(second.message).to.match(/oracle public key/);
          expect(`${second.title}\n${second.message}`).to.not.match(/0x[0-9a-f]{8,}/i);
        });

        it("is a plain notice when prompts were also read in the hour", async () => {
          await unopened();
          await readButNotAnswered();
          await unopened();
          await unopened();
          clock.ms += HOUR;
          await unopened();

          const [, second] = notices();
          expect(second.title).to.not.match(/^CRITICAL/);
          expect(second.message).to.include("Requests read since the last notice: 1");
          expect(second.message).to.include("Requests that could not be read: 3");
        });

        it("counts an event with no wrapped key and no stored key file", async () => {
          stubs["./storage/storage"].queryTransactionByTags.resolves(null);
          await send(Buffer.alloc(0), ethers.toUtf8Bytes("x"));

          expect(notices()[0].message).to.match(/none stored: 1/);
        });
      });

      // The read count is kept where each handler has both the session key and the payload text.
      describe("prompts read, in every handler", () => {
        const HANDLERS = {
          RegenerationRequested: { handler: "handleRegeneration", before: ["0xUser", 1, 2, 3, 4] },
          BranchRequested: { handler: "handleBranch", before: ["0xUser", 1, 2, 9] },
          MetadataUpdateRequested: { handler: "handleMetadataUpdate", before: ["0xUser", 1] },
          PromptSubmitted: { handler: "handlePrompt", before: ["0xUser", 1, 2, 3] },
        };

        for (const [eventName, { handler, before }] of Object.entries(HANDLERS)) {
          it(`${eventName}: a prompt whose key and payload were read is counted as read`, async () => {
            stubs["./ecies"].eciesDecrypt.callsFake(realEcies.eciesDecrypt);
            const mod = withTestKeys(proxyquire("../src/aiAgentOracle", stubs), stubs["./ecies"]);
            mod.initForTest({ ...stubs["./contractUtility"].initializeOracle(), stateStore });
            const run = async (blob, payload, label) => {
              const args = [...before, payload, ethers.hexlify(blob)];
              await mod.handleAndRecord(eventName, mod[handler], ...args, {
                blockNumber: 400,
                transactionHash: txHash(`${eventName}-${label}`),
                index: 0,
                args,
                getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
              });
            };
            // Read, then refused by the schema: no notice, nothing could not be read.
            await run(
              await wrap(FAKE_SESSION_KEY),
              ethers.toUtf8Bytes(createEncryptedString({}, FAKE_SESSION_KEY)),
              "read",
            );
            const blob = await wrap(FAKE_SESSION_KEY);
            blob[blob.length - 1] ^= 0x01;
            await run(blob, ethers.toUtf8Bytes("x"), "unread");

            const [notice] = stubs["./alerting"].sendAlert
              .getCalls()
              .filter((c) => NOTICE.test(String(c.args[0])));
            expect(String(notice.args[1])).to.include("Requests read since the last notice: 1");
          });
        }
      });

      it("still alerts when the oracle has no decryption key of its own", async () => {
        const mod = proxyquire("../src/aiAgentOracle", stubs);
        mod.initForTest({ ...stubs["./contractUtility"].initializeOracle(), stateStore });
        const blob = await wrap(FAKE_SESSION_KEY);
        const fakeEvent = {
          blockNumber: 105,
          transactionHash: txHash("no-oracle-key"),
          index: 0,
          args: ["0xUser", 1, 2, 3, validPayload(), ethers.hexlify(blob)],
          getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
        };

        await mod.handleAndRecord("PromptSubmitted", mod.handlePrompt, ...fakeEvent.args, fakeEvent);

        sinon.assert.calledWithMatch(stubs["./alerting"].sendAlert, "CRITICAL: Oracle Fatal Error");
      });
    });

    // Every handler reads its session key the same way. What the sender controls is the wrap; an
    // event with none falls back to the conversation's stored key file, which the oracle wrote.
    describe("reading the session key, in every handler", () => {
      const realEcies = require("../src/ecies");
      const wrap = (key) =>
        realEcies.eciesEncrypt(realEcies.publicKeyFromPrivateKey(process.env.PRIVATE_KEY), key);
      const somePayload = () =>
        ethers.toUtf8Bytes(createEncryptedString({ promptText: "hello" }, FAKE_SESSION_KEY));

      // Each handler's arguments before its payload and wrapped key.
      const HANDLERS = {
        PromptSubmitted: { handler: "handlePrompt", before: ["0xUser", 1, 2, 3] },
        RegenerationRequested: { handler: "handleRegeneration", before: ["0xUser", 1, 2, 3, 4] },
        BranchRequested: { handler: "handleBranch", before: ["0xUser", 1, 2, 9] },
        MetadataUpdateRequested: { handler: "handleMetadataUpdate", before: ["0xUser", 1] },
      };

      function load() {
        stubs["./ecies"].eciesDecrypt.callsFake(realEcies.eciesDecrypt);
        const recordAnswerActivity = sinon.stub().resolves();
        const mod = withTestKeys(
          proxyquire("../src/aiAgentOracle", {
            ...stubs,
            "./answerActivity": { recordAnswerActivity },
          }),
          stubs["./ecies"],
        );
        mod.initForTest({ ...stubs["./contractUtility"].initializeOracle(), stateStore });
        return { mod, recordAnswerActivity };
      }

      async function handle(mod, eventName, wrapped, label) {
        const { handler, before } = HANDLERS[eventName];
        const args = [...before, somePayload(), wrapped];
        const fakeEvent = {
          blockNumber: 120,
          transactionHash: txHash(`${eventName}-${label}`),
          index: 0,
          args,
          getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
        };
        await mod.handleAndRecord(eventName, mod[handler], ...args, fakeEvent);
      }

      // A branch, rename or delete has no refund to fall back on, so it gets its one dropped
      // alert; a prompt or regeneration gets none.
      const DROPPED_ALERT = {
        BranchRequested: ["CRITICAL: Paid branch dropped"],
        MetadataUpdateRequested: ["CRITICAL: Paid rename or delete dropped"],
      };

      async function expectDroppedAsBadInput(recordAnswerActivity, eventName) {
        const titles = stubs["./alerting"].sendAlert.getCalls().map((c) => String(c.args[0]));
        expect(
          titles.filter((t) => t.startsWith("CRITICAL")),
          "only the dropped alert of a direct-fee request",
        ).to.deep.equal(DROPPED_ALERT[eventName] ?? []);
        expect(stubs["@sentry/node"].captureException.called, "no Sentry event").to.be.false;
        expect(
          recordAnswerActivity.getCalls().filter((c) => c.args[0]?.kind === "answer_failed"),
          "no failure record",
        ).to.have.lengthOf(0);
        expect(await stateStore.countFailedJobs(), "no retry").to.deep.equal({
          pending: 0,
          exhausted: 0,
        });
      }

      for (const eventName of Object.keys(HANDLERS)) {
        it(`${eventName}: drops a wrap that does not open as bad input`, async () => {
          const { mod, recordAnswerActivity } = load();
          const blob = await wrap(FAKE_SESSION_KEY);
          blob[blob.length - 1] ^= 0x01;

          await handle(mod, eventName, ethers.hexlify(blob), "unopened");

          await expectDroppedAsBadInput(recordAnswerActivity, eventName);
        });

        it(`${eventName}: drops an event with no wrapped key and no stored key file as bad input`, async () => {
          const { mod, recordAnswerActivity } = load();
          stubs["./storage/storage"].queryTransactionByTags.resolves(null);

          await handle(mod, eventName, "0x", "no-key");

          await expectDroppedAsBadInput(recordAnswerActivity, eventName);
          expect(stubs["./storage/storage"].queryTransactionByTags.called, "the lookup ran").to.be
            .true;
        });
      }

      it("does not drop an event with no wrapped key when the key-file lookup itself fails", async () => {
        const { mod } = load();
        stubs["./storage/storage"].queryTransactionByTags.rejects(
          new RetryableError("storage is unreachable"),
        );

        await handle(mod, "PromptSubmitted", "0x", "lookup-failed");

        expect(await stateStore.countFailedJobs(), "queued for retry").to.deep.equal({
          pending: 1,
          exhausted: 0,
        });
      });

      it("stays fatal when a stored key file is found but does not open: the oracle wrote it", async () => {
        const { mod } = load();
        const stored = await wrap(FAKE_SESSION_KEY);
        stored[stored.length - 1] ^= 0x01;
        stubs["./storage/storage"].queryTransactionByTags.resolves("stored-key-file-cid");
        stubs["./storage/storage"].fetchData.resolves(stored.toString("hex"));

        await handle(mod, "PromptSubmitted", "0x", "stored-key-unopened");

        sinon.assert.calledWithMatch(stubs["./alerting"].sendAlert, "CRITICAL: Oracle Fatal Error");
      });
    });

    it("sends the processing lag alert once for a run of lagging events, not once per event", async () => {
      const handler = sinon.stub().resolves();
      const hourOld = Math.floor(Date.now() / 1000) - 60 * 60;
      for (const index of [0, 1, 2]) {
        const fakeEvent = {
          blockNumber: 200 + index,
          transactionHash: txHash(`lagging-${index}`),
          index,
          getBlock: () => Promise.resolve({ timestamp: hourOld }),
        };
        await aiAgentOracle.handleAndRecord("PromptSubmitted", handler, fakeEvent);
      }

      expect(handler.callCount, "every event is still handled").to.equal(3);
      const lagAlerts = stubs["./alerting"].sendAlert
        .getCalls()
        .filter((c) => String(c.args[0]).includes("Processing Lag"));
      expect(lagAlerts).to.have.lengthOf(1);
    });

    it("sends the processing lag alert again ten minutes later, and not before", async () => {
      const clock = { ms: 1_000_000 };
      aiAgentOracle.initForTest({
        ...stubs["./contractUtility"].initializeOracle(),
        stateStore,
        monotonicNow: () => clock.ms,
      });
      const handler = sinon.stub().resolves();
      const hourOld = Math.floor(Date.now() / 1000) - 60 * 60;
      const lagAlertCount = () =>
        stubs["./alerting"].sendAlert
          .getCalls()
          .filter((c) => String(c.args[0]).includes("Processing Lag")).length;
      const lagging = (index) =>
        aiAgentOracle.handleAndRecord("PromptSubmitted", handler, {
          blockNumber: 210 + index,
          transactionHash: txHash(`lagging-again-${index}`),
          index,
          getBlock: () => Promise.resolve({ timestamp: hourOld }),
        });

      await lagging(0);
      expect(lagAlertCount(), "the first").to.equal(1);
      clock.ms += 10 * 60 * 1000 - 1;
      await lagging(1);
      expect(lagAlertCount(), "held inside ten minutes").to.equal(1);
      clock.ms += 1;
      await lagging(2);
      expect(lagAlertCount(), "sent again at ten minutes").to.equal(2);
    });

    it("queues an event for retry when the provider refuses a request made while handling it", async () => {
      // Reading the event's block is a provider request like any other, and the provider
      // refusing it says nothing about the event: a paid prompt must not be dropped for it.
      const fakeEvent = {
        blockNumber: 102,
        transactionHash: txHash("provider-refused"),
        index: 0,
        args: ["0xUser", 1, 2, 3, "0xpayload", "0x6b6579"],
        // 500: nothing in its message is on the legacy list of retried words.
        getBlock: () => Promise.reject(refusedByProvider(500, "Internal Server Error")),
      };

      await aiAgentOracle.handleAndRecord(
        "PromptSubmitted",
        aiAgentOracle.handlePrompt,
        ...fakeEvent.args,
        fakeEvent,
      );

      const fatal = stubs["./alerting"].sendAlert
        .getCalls()
        .find((c) => String(c.args[0]).includes("Oracle Fatal Error"));
      expect(fatal, "a refused provider request is never fatal").to.be.undefined;
      expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
    });

    for (const code of ["TIMEOUT", "NETWORK_ERROR"]) {
      it(`queues an event for retry on a provider ${code}`, async () => {
        const fakeEvent = {
          blockNumber: 103,
          transactionHash: txHash(`provider-${code}`),
          index: 0,
          args: ["0xUser", 1, 2, 3, "0xpayload", "0x6b6579"],
          getBlock: () => Promise.reject(Object.assign(new Error("request failed"), { code })),
        };

        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          aiAgentOracle.handlePrompt,
          ...fakeEvent.args,
          fakeEvent,
        );

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
      });
    }

    describe("an error that carries the address of a request", () => {
      const ADDRESS = "https://rpc.example/v2/not-a-real-key";
      let printed;

      beforeEach(() => {
        printed = [];
        for (const level of ["error", "warn", "log"]) {
          sinon.stub(console, level).callsFake((...args) => {
            printed.push(args.map((arg) => util.inspect(arg)).join(" "));
          });
        }
      });

      const eventFailingWith = (name, error) => ({
        blockNumber: 104,
        transactionHash: txHash(name),
        index: 0,
        args: ["0xUser", 1, 2, 3, "0xpayload", "0x6b6579"],
        getBlock: () => Promise.resolve({ timestamp: Date.now() }),
        error,
      });

      const handle = (event) =>
        aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          aiAgentOracle.handlePrompt,
          ...event.args,
          event,
        );

      it("is not printed or put in an alert when the error is fatal", async () => {
        // With a runtime code, so it is the oracle's fault and not the sender's.
        stubs["./ecies"].eciesDecrypt.rejects(
          Object.assign(new Error(`Decryption service at ${ADDRESS} refused`), {
            code: "ERR_CRYPTO_OPERATION_FAILED",
          }),
        );

        await handle(eventFailingWith("fatal-with-address"));

        sinon.assert.calledWithMatch(stubs["./alerting"].sendAlert, "CRITICAL: Oracle Fatal Error");
        const alerts = stubs["./alerting"].sendAlert.getCalls().map((c) => c.args.join(" "));
        expect(alerts.join("\n")).to.not.include("rpc.example");
        expect(printed.join("\n")).to.not.include("rpc.example");
      });

      it("is not printed when the error is queued for retry", async () => {
        stubs["./ecies"].eciesDecrypt.rejects(refusedByProvider(502, "Bad Gateway"));

        await handle(eventFailingWith("retry-with-address"));

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
        expect(printed.join("\n")).to.not.include("rpc.example");
      });

      it("is not printed when the first read of a prompt is refused, and nothing is spent on it", async () => {
        mockedContractFor().isJobFinalized.rejects(refusedByProvider(500, "Internal Server Error"));

        await handle(eventFailingWith("precheck-refused"));

        // Not knowing whether the prompt is answered, the oracle does not answer it again.
        expect(stubs["./ecies"].eciesDecrypt.called, "no work before the check").to.be.false;
        expect(stubs["./storage/storage"].uploadData.called).to.be.false;
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
        expect(printed.join("\n")).to.not.include("rpc.example");
      });

      it("is not printed when the first read of a regeneration is refused, and nothing is spent on it", async () => {
        mockedContractFor().isJobFinalized.rejects(refusedByProvider(500, "Internal Server Error"));
        const event = eventFailingWith("regeneration-precheck-refused");

        await aiAgentOracle.handleAndRecord(
          "RegenerationRequested",
          aiAgentOracle.handleRegeneration,
          "0xUser",
          1,
          2,
          3,
          4,
          "0xpayload",
          "0x6b6579",
          event,
        );

        expect(stubs["./ecies"].eciesDecrypt.called, "no work before the check").to.be.false;
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
        expect(printed.join("\n")).to.not.include("rpc.example");
      });

      it("is not stored with a failed retry", async () => {
        await handle(eventFailingWithRetryable("stored-with-retry"));
        storeClock.ms += 24 * 60 * 60 * 1000;
        stubs["./contractUtility"]
          .initializeOracle()
          .provider.getTransactionReceipt.rejects(refusedByProvider(500, "Internal Server Error"));

        await aiAgentOracle.retryFailedJobs();

        storeClock.ms += 24 * 60 * 60 * 1000;
        const [job] = await stateStore.claimDueJobs({ limit: 10, leaseMs: 0 });
        expect(job.lastError).to.include("SERVER_ERROR");
        expect(job.lastError).to.not.include("rpc.example");
      });

      function eventFailingWithRetryable(name) {
        stubs["./ecies"].eciesDecrypt.rejects(new RetryableError("storage is down"));
        return eventFailingWith(name);
      }

      it("is not in the error a failed catch-up scan throws", async () => {
        mockedContractFor().queryFilter.rejects(refusedByProvider(503, "Service Unavailable"));

        const thrown = await aiAgentOracle.processPastEvents(1, 10).then(
          () => null,
          (error) => error,
        );

        expect(thrown, "the catch-up must still fail").to.be.an("error");
        expect(util.inspect(thrown)).to.not.include("rpc.example");
        expect(thrown.message).to.include("503");
        expect(printed.join("\n")).to.not.include("rpc.example");
      });

      function mockedContractFor() {
        return stubs["./contractUtility"].initializeOracle().contract;
      }
    });

    it("should trigger a high lag alert if event is too old", async () => {
      const now = Math.floor(Date.now() / 1000);
      const oldTimestamp = now - 500; // 500 seconds old

      const fakeEvent = {
        blockNumber: 1,
        getBlock: () => Promise.resolve({ timestamp: oldTimestamp }),
        args: [],
      };

      const handlerStub = sinon.stub().resolves();

      await aiAgentOracle.handleAndRecord("TestEvent", handlerStub, fakeEvent);

      sinon.assert.calledWithMatch(
        stubs["./alerting"].sendAlert,
        "High Oracle Processing Lag Detected",
      );
    });
  });

  describe("reconstructHistory", () => {
    it("should walk the parentCID chain correctly", async () => {
      // Set up the mock chain of messages.
      const msg3 = {
        id: "msg_3",
        role: "assistant",
        content: "Response 2",
        parentId: "msg_2",
        parentCID: "cid_2",
      };
      const msg2 = {
        id: "msg_2",
        role: "user",
        content: "Prompt 2",
        parentId: "msg_1",
        parentCID: "cid_1",
      };
      const msg1 = {
        id: "msg_1",
        role: "assistant",
        content: "Response 1",
        parentId: null,
        parentCID: null,
      };

      // Create the encrypted versions of the messages.
      const encryptedMsg3 = createEncryptedString(msg3, FAKE_SESSION_KEY);
      const encryptedMsg2 = createEncryptedString(msg2, FAKE_SESSION_KEY);
      const encryptedMsg1 = createEncryptedString(msg1, FAKE_SESSION_KEY);

      // Configure the fetchData stub to return the correct message for each CID.
      stubs["./storage/storage"].fetchData
        .withArgs("cid_3")
        .resolves(encryptedMsg3)
        .withArgs("cid_2")
        .resolves(encryptedMsg2)
        .withArgs("cid_1")
        .resolves(encryptedMsg1);

      const history = await aiAgentOracle.reconstructHistory("cid_3", FAKE_SESSION_KEY);

      // The reconstructed history should contain all 3 messages.
      expect(history).to.have.lengthOf(3);

      // The history should be in the correct chronological order (oldest first).
      expect(history[0]).to.deep.equal({ role: msg1.role, content: msg1.content });
      expect(history[1]).to.deep.equal({ role: msg2.role, content: msg2.content });
      expect(history[2]).to.deep.equal({ role: msg3.role, content: msg3.content });
    });

    it("should stop gracefully if a parent message cannot be fetched", async () => {
      const msg3 = {
        id: "msg_3",
        role: "assistant",
        content: "Response",
        parentCID: "cid_2_broken",
      };
      const encryptedMsg3 = createEncryptedString(msg3, FAKE_SESSION_KEY);

      stubs["./storage/storage"].fetchData
        .withArgs("cid_3")
        .resolves(encryptedMsg3)
        .withArgs("cid_2_broken")
        .rejects(new Error("CID not found")); // Simulate storage failure

      const history = await aiAgentOracle.reconstructHistory("cid_3", FAKE_SESSION_KEY);

      // The history should contain only the one message that was successfully fetched.
      expect(history).to.have.lengthOf(1);
      expect(history[0].content).to.equal("Response");
    });

    it("should respect the AI_CONTEXT_MESSAGES_LIMIT", async () => {
      // Simulate a long chain where each message points to the previous one
      const limit = 20; // Default limit
      for (let i = 1; i <= limit + 5; i++) {
        const msg = {
          role: "user",
          content: `Message ${i}`,
          parentCID: i > 1 ? `cid_${i - 1}` : null,
        };
        stubs["./storage/storage"].fetchData
          .withArgs(`cid_${i}`)
          .resolves(createEncryptedString(msg, FAKE_SESSION_KEY));
      }

      const history = await aiAgentOracle.reconstructHistory(`cid_${limit + 5}`, FAKE_SESSION_KEY);

      // The history should be capped at the limit
      expect(history).to.have.lengthOf(limit);
      // The oldest message should be the 6th one in the chain (25 - 20 + 1)
      expect(history[0].content).to.equal("Message 6");
    });
  });

  describe("history fetches are bounded", () => {
    const errors = require("../src/errors");
    const idFor = (n) =>
      `bafkr6i${String(n)
        // Not "a" for 0, the padding letter: idFor(10) must not be idFor(1).
        .replace(/\d/g, (d) => "bcdefghijk"[d])
        .padEnd(52, "a")}`;
    const OTHER_KEY = crypto.randomBytes(32);
    const message = (content, parentCID) => ({ role: "user", content, parentCID });
    const fetchStub = () => stubs["./storage/storage"].fetchData;

    function chain(length, contentFor = (i) => `Message ${i}`) {
      for (let i = 1; i <= length; i += 1) {
        fetchStub()
          .withArgs(idFor(i))
          .resolves(
            createEncryptedString(
              message(contentFor(i), i > 1 ? idFor(i - 1) : null),
              FAKE_SESSION_KEY,
            ),
          );
      }
    }

    // Refused at a file's own limit (not at what the walk has left).
    function oversized() {
      const limitBytes = aiAgentOracle.HISTORY_LIMITS.fileBytes;
      return new errors.StoredFileTooLargeError({ limitBytes, bytesRead: limitBytes + 1 });
    }

    function callsFor(id) {
      return fetchStub()
        .getCalls()
        .filter((call) => call.args[0] === id);
    }

    it("refuses the prompt as bad input when a file in the chain is over the file limit", async () => {
      chain(1);
      fetchStub()
        .withArgs(idFor(2))
        .resolves(createEncryptedString(message("newest", idFor(1)), FAKE_SESSION_KEY));
      fetchStub().withArgs(idFor(1)).rejects(oversized());

      let refused;
      try {
        await aiAgentOracle.reconstructHistory(idFor(2), FAKE_SESSION_KEY);
      } catch (error) {
        refused = error;
      }

      expect(refused, "the walk refused").to.be.an("error");
      expect(errors.isBadInputError(refused)).to.equal(true);
    });

    it("ends the walk at a fetch that timed out, keeping the newer messages it read", async () => {
      fetchStub()
        .withArgs(idFor(2))
        .resolves(createEncryptedString(message("newest", idFor(1)), FAKE_SESSION_KEY));
      fetchStub()
        .withArgs(idFor(1))
        .rejects(new errors.StoredFileTimeoutError({ timeoutMs: 30000 }));

      const history = await aiAgentOracle.reconstructHistory(idFor(2), FAKE_SESSION_KEY);

      expect(history).to.deep.equal([{ role: "user", content: "newest" }]);
    });

    it("ends the walk, keeping what it read, once its own time is spent", async () => {
      const limits = aiAgentOracle.HISTORY_LIMITS;
      const bodies = new Map();
      for (let n = 1; n <= 10; n += 1) {
        bodies.set(
          idFor(n),
          createEncryptedString(
            message(`Message ${n}`, n > 1 ? idFor(n - 1) : null),
            FAKE_SESSION_KEY,
          ),
        );
      }
      // Each fetch takes 40 s of the walk's clock.
      let now = 1_000_000;
      sinon.stub(Date, "now").callsFake(() => now);
      fetchStub().callsFake(async (id) => {
        now += 40_000;
        return bodies.get(id);
      });

      const history = await aiAgentOracle.reconstructHistory(idFor(10), FAKE_SESSION_KEY);

      const fetches = Math.ceil(limits.walkMs / 40_000);
      expect(fetchStub().callCount).to.equal(fetches);
      expect(history).to.have.lengthOf(fetches);
      expect(history[history.length - 1].content).to.equal("Message 10");
      // The last fetch was given only what was left of the walk's time.
      const lastTimeout = fetchStub().lastCall.args[1].timeoutMs;
      expect(lastTimeout).to.equal(limits.walkMs - (fetches - 1) * 40_000);
    });

    it("gives every fetch of a long chain of small files the walk's remaining bytes and time", async () => {
      const limits = aiAgentOracle.HISTORY_LIMITS;
      chain(limits.files + 5);

      const history = await aiAgentOracle.reconstructHistory(
        idFor(limits.files + 5),
        FAKE_SESSION_KEY,
      );

      expect(history).to.have.lengthOf(limits.files);
      const calls = fetchStub().getCalls();
      expect(calls).to.have.lengthOf(limits.files);
      let previousBytes = Infinity;
      for (const call of calls) {
        const { maxBytes, timeoutMs } = call.args[1];
        expect(maxBytes).to.be.at.most(limits.fileBytes).and.at.most(previousBytes);
        expect(timeoutMs).to.be.above(0).and.at.most(limits.fileMs);
        previousBytes = maxBytes;
      }
    });

    it("ends a walk served from the cache once its time is spent, as it does one from storage", async () => {
      const limits = aiAgentOracle.HISTORY_LIMITS;
      chain(10);
      // First walk: every file fetched once, and cached.
      await aiAgentOracle.reconstructHistory(idFor(10), FAKE_SESSION_KEY);
      const fetchesBefore = fetchStub().callCount;
      // Second walk: every reading of the clock is 40 s later than the one before.
      let now = 1_000_000;
      sinon.stub(Date, "now").callsFake(() => {
        now += 40_000;
        return now;
      });

      const history = await aiAgentOracle.reconstructHistory(idFor(10), FAKE_SESSION_KEY);

      expect(fetchStub().callCount, "served from the cache").to.equal(fetchesBefore);
      expect(history.length).to.be.at.least(1).and.below(10);
      expect(history[history.length - 1].content).to.equal("Message 10");
      expect(history.length).to.be.at.most(Math.ceil(limits.walkMs / 40_000));
    });

    it("stops the walk, keeping what it read, once the bytes for one prompt are spent", async () => {
      const limits = aiAgentOracle.HISTORY_LIMITS;
      // Sealed, a file of this size is about 70% of the file limit. The bulk is in a field the
      // walk does not hand on (as an answer's reasoning is), so the contents' own budget does
      // not bind first.
      const padded = (parentCID) => ({
        ...message("short", parentCID),
        reasoning: "x".repeat(Math.floor(limits.fileBytes * 0.5)),
      });
      const fileChars = createEncryptedString(padded(null), FAKE_SESSION_KEY).length;
      const fits = Math.floor(limits.walkBytes / fileChars);
      expect(fits, "the test's files fit the walk at least once").to.be.at.least(1);
      expect(fits, "the walk's byte limit binds before its file count").to.be.below(limits.files);
      // As the providers do: a body over the fetch's maxBytes is refused at that limit, so the
      // walk meets its spent bytes as a refusal at what it has left, not as a long string.
      const served = fetchStub();
      const bodies = new Map();
      for (let i = 1; i <= fits + 3; i += 1) {
        bodies.set(
          idFor(i),
          createEncryptedString(padded(i > 1 ? idFor(i - 1) : null), FAKE_SESSION_KEY),
        );
      }
      served.callsFake(async (id, { maxBytes }) => {
        const body = bodies.get(id);
        if (body.length > maxBytes) {
          throw new errors.StoredFileTooLargeError({
            limitBytes: maxBytes,
            bytesRead: maxBytes + 1,
          });
        }
        return body;
      });

      const history = await aiAgentOracle.reconstructHistory(idFor(fits + 3), FAKE_SESSION_KEY);

      expect(history).to.have.lengthOf(fits);
      expect(served.callCount).to.equal(fits + 1);
      expect(served.lastCall.args[1].maxBytes).to.be.below(limits.fileBytes);
    });

    it("stops the walk, keeping the newer messages, once their content passes its own budget", async () => {
      const limits = aiAgentOracle.HISTORY_LIMITS;
      const each = Math.floor(limits.contentChars / 3) + 1;
      chain(6, () => "c".repeat(each));

      const history = await aiAgentOracle.reconstructHistory(idFor(6), FAKE_SESSION_KEY);

      expect(history).to.have.lengthOf(2);
      const total = history.reduce((sum, m) => sum + m.content.length, 0);
      expect(total).to.be.at.most(limits.contentChars);
    });

    it("keeps a whole conversation of the longest prompts and of answers as long as the stream carries", async () => {
      const limits = aiAgentOracle.HISTORY_LIMITS;
      const promptChars = 5000;
      const answerChars = 64 * 1024;
      for (let i = 1; i <= limits.files; i += 1) {
        const isAnswer = i % 2 === 0;
        fetchStub()
          .withArgs(idFor(i))
          .resolves(
            createEncryptedString(
              {
                role: isAnswer ? "assistant" : "user",
                content: (isAnswer ? "a" : "p").repeat(isAnswer ? answerChars : promptChars),
                parentCID: i > 1 ? idFor(i - 1) : null,
              },
              FAKE_SESSION_KEY,
            ),
          );
      }

      const history = await aiAgentOracle.reconstructHistory(idFor(limits.files), FAKE_SESSION_KEY);

      expect(history).to.have.lengthOf(limits.files);
    });

    it("never caches a file that does not decrypt: the next prompt fetches it again", async () => {
      fetchStub()
        .withArgs(idFor(1))
        .resolves(createEncryptedString(message("not this user's", null), OTHER_KEY));

      expect(await aiAgentOracle.reconstructHistory(idFor(1), FAKE_SESSION_KEY)).to.deep.equal([]);
      expect(await aiAgentOracle.reconstructHistory(idFor(1), FAKE_SESSION_KEY)).to.deep.equal([]);

      expect(callsFor(idFor(1))).to.have.lengthOf(2);
    });

    it("never caches a file that decrypts but is not a message file", async () => {
      fetchStub()
        .withArgs(idFor(1))
        .resolves(createEncryptedString({ role: "system", content: 7 }, FAKE_SESSION_KEY));

      await aiAgentOracle.reconstructHistory(idFor(1), FAKE_SESSION_KEY);
      await aiAgentOracle.reconstructHistory(idFor(1), FAKE_SESSION_KEY);

      expect(callsFor(idFor(1))).to.have.lengthOf(2);
    });

    it("caches a file that decrypted and validated, and counts it by its size", async () => {
      chain(2);

      await aiAgentOracle.reconstructHistory(idFor(2), FAKE_SESSION_KEY);
      await aiAgentOracle.reconstructHistory(idFor(2), FAKE_SESSION_KEY);

      expect(callsFor(idFor(2))).to.have.lengthOf(1);
      expect(callsFor(idFor(1))).to.have.lengthOf(1);
      const cache = aiAgentOracle.historyCacheUsage();
      expect(cache.maxBytes).to.equal(aiAgentOracle.HISTORY_LIMITS.cacheBytes);
      expect(cache.bytes).to.be.above(0).and.below(4096);
    });

    describe("an answer too large to store", () => {
      const {
        ANSWER_ALLOWANCE_BYTES,
        LARGEST_WRITTEN_FILE_BYTES,
      } = require("../src/storage/storedFileFetch");
      // Plain text whose JSON is over the answer's allowance.
      const HUGE = "x".repeat(ANSWER_ALLOWANCE_BYTES + 1024);

      function storedAnswers() {
        return stubs["./storage/storage"].uploadData
          .getCalls()
          .map((call) => {
            try {
              return decryptSymmetrically(call.args[0].toString("utf-8"), FAKE_SESSION_KEY);
            } catch {
              return null;
            }
          })
          .filter((file) => file && file.role === "assistant");
      }

      async function prompt() {
        const payloadBytes = ethers.toUtf8Bytes(
          createEncryptedString(
            { promptText: "write a lot", isNewConversation: true },
            FAKE_SESSION_KEY,
          ),
        );
        // A real address: ChainGPT's conversation id is made from the owner's address, and a
        // placeholder owner stops that tier before it is asked.
        const owner = "0x00000000000000000000000000000000000000a1";
        await aiAgentOracle.handlePrompt(owner, 5, 10, 11, payloadBytes, "0x6b6579", {
          blockNumber: 1,
          getBlock: () => Promise.resolve({ timestamp: 1 }),
        });
      }

      it("is never uploaded, and the next tier answers in its place", async () => {
        process.env.CHAIN_GPT_API_KEY = "fake-key";
        stubs["node-fetch"].callsFake(async (url) => {
          if (String(url).includes("chaingpt")) {
            return { ok: true, text: async () => HUGE };
          }
          return {
            ok: true,
            json: async () => ({
              candidates: [{ content: { parts: [{ text: "Mocked AI Response" }] } }],
            }),
            text: async () => "Mocked AI Response",
          };
        });

        await prompt();

        const chaingptAsked = stubs["node-fetch"]
          .getCalls()
          .some((call) => String(call.args[0]).includes("chaingpt"));
        expect(chaingptAsked, "the oversized tier was asked").to.equal(true);
        const [answer] = storedAnswers();
        expect(answer, "an answer was stored").to.not.equal(undefined);
        expect(answer.content).to.equal("Mocked AI Response");
      });

      it("is not uploaded when the only provider writes it", async () => {
        process.env.AI_PROVIDER = "Gemini";
        stubs["node-fetch"].resolves({
          ok: true,
          json: async () => ({ candidates: [{ content: { parts: [{ text: HUGE }] } }] }),
          text: async () => HUGE,
        });

        await prompt().catch(() => {});

        for (const call of stubs["./storage/storage"].uploadData.getCalls()) {
          expect(call.args[0].length).to.be.below(ANSWER_ALLOWANCE_BYTES);
        }
        for (const file of storedAnswers()) {
          expect(file.content).to.not.equal(HUGE);
        }
      });

      it("fits every file the oracle writes under the size it will read", () => {
        expect(aiAgentOracle.HISTORY_LIMITS.fileBytes).to.be.above(LARGEST_WRITTEN_FILE_BYTES);
      });
    });

    describe("what the handler does with the prompt", () => {
      function promptEvent(label, previousMessageCID) {
        const clientPayload = {
          promptText: "Follow up",
          isNewConversation: false,
          previousMessageId: "msg_1",
          previousMessageCID,
        };
        const payloadBytes = ethers.toUtf8Bytes(
          createEncryptedString(clientPayload, FAKE_SESSION_KEY),
        );
        return {
          blockNumber: 77,
          transactionHash: txHash(label),
          index: 0,
          args: ["0xUser", 5, 10, 11, payloadBytes, "0x6b6579"],
          getBlock: () => Promise.resolve({ timestamp: Math.floor(Date.now() / 1000) }),
        };
      }

      async function handle(event) {
        await aiAgentOracle.handleAndRecord(
          "PromptSubmitted",
          aiAgentOracle.handlePrompt,
          ...event.args,
          event,
        );
      }

      const fatalAlerts = () =>
        stubs["./alerting"].sendAlert
          .getCalls()
          .filter((call) => String(call.args[0]).includes("CRITICAL"));

      it("drops a prompt whose parent is over the file limit: not queued, not answered, no alert", async () => {
        fetchStub().withArgs(idFor(9)).rejects(oversized());

        await handle(promptEvent("oversized-parent", idFor(9)));

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
        expect(mockedContract().submitAnswer.called).to.equal(false);
        expect(fatalAlerts()).to.deep.equal([]);
      });

      it("answers a prompt whose parent timed out, with the history read so far, and does not queue it", async () => {
        fetchStub()
          .withArgs(idFor(9))
          .rejects(new errors.StoredFileTimeoutError({ timeoutMs: 30000 }));

        await handle(promptEvent("slow-parent", idFor(9)));

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
        expect(mockedContract().submitAnswer.calledOnce).to.equal(true);
        expect(fatalAlerts()).to.deep.equal([]);
      });

      it("queues a prompt whose key file timed out: without the key nothing can be answered", async () => {
        stubs["./storage/storage"].queryTransactionByTags.resolves(idFor(4));
        fetchStub()
          .withArgs(idFor(4))
          .rejects(new errors.StoredFileTimeoutError({ timeoutMs: 30000 }));
        const event = promptEvent("slow-key-file", null);
        event.args[5] = "0x";

        await handle(event);

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 1, exhausted: 0 });
        expect(mockedContract().submitAnswer.called).to.equal(false);
      });

      it("drops a prompt whose key file is over its own limit", async () => {
        stubs["./storage/storage"].queryTransactionByTags.resolves(idFor(4));
        const limitBytes = aiAgentOracle.HISTORY_LIMITS.keyFileBytes;
        fetchStub()
          .withArgs(idFor(4))
          .rejects(new errors.StoredFileTooLargeError({ limitBytes, bytesRead: limitBytes + 1 }));
        const event = promptEvent("big-key-file", null);
        event.args[5] = "0x";

        await handle(event);

        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
        expect(mockedContract().submitAnswer.called).to.equal(false);
        expect(fatalAlerts()).to.deep.equal([]);
      });

      it("drops a prompt whose parent id is not a content id, fetches nothing and prints none of it", async () => {
        const printed = [];
        for (const level of ["log", "warn", "error"]) {
          sinon
            .stub(console, level)
            .callsFake((...args) => printed.push(args.map(String).join(" ")));
        }
        const forged = `${"x".repeat(40)}\n[Oracle] forged line\n${"y".repeat(100000)}`;

        await handle(promptEvent("forged-parent", forged));

        expect(fetchStub().called).to.equal(false);
        expect(await stateStore.countFailedJobs()).to.deep.equal({ pending: 0, exhausted: 0 });
        expect(mockedContract().submitAnswer.called).to.equal(false);
        expect(printed.join("\n")).to.not.include("forged line");
      });

      function mockedContract() {
        return stubs["./contractUtility"].initializeOracle().contract;
      }
    });

    it("fetches a conversation's key file with the key file's own small limit", async () => {
      stubs["./storage/storage"].queryTransactionByTags.resolves(idFor(4));
      fetchStub().withArgs(idFor(4)).resolves("00");
      const clientPayload = { promptText: "hi", isNewConversation: true };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );

      // Only the fetch's limits are under test here; what the prompt then does is not.
      await aiAgentOracle
        .handlePrompt("0xUser", 5, 10, 11, payloadBytes, "0x", {
          blockNumber: 1,
          getBlock: () => Promise.resolve({ timestamp: 1 }),
        })
        .catch(() => {});

      const [call] = callsFor(idFor(4));
      expect(call, "the key file was fetched").to.not.equal(undefined);
      expect(call.args[1].maxBytes).to.equal(4 * 1024);
      expect(call.args[1].maxBytes).to.equal(aiAgentOracle.HISTORY_LIMITS.keyFileBytes);
      expect(call.args[1].timeoutMs).to.be.above(0);
    });
  });
});
