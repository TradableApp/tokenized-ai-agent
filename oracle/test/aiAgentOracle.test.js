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
        target: "0xMockedContractAddress",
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
        },
        // The interface is needed for retryFailedJobs to parse logs from receipts.
        interface: {
          parseLog: sinon.stub(),
          // The poll and catch-up build one topic filter from the four event signatures.
          getEvent: (name) => ({ topicHash: `topic:${name}` }),
        },
      },
      isSapphire: false,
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

  describe("start", () => {
    beforeEach(() => {
      process.env.EVENT_BATCH_SIZE = "10000";
      // The start function calls ensureOracleAuthorized and processPastEvents, which need these stubs.
      stubs["./contractUtility"].initializeOracle().contract.isOracle.resolves(true);
      stubs["./contractUtility"].initializeOracle().contract.queryFilter.resolves([]);
    });

    afterEach(() => {
      delete process.env.EVENT_BATCH_SIZE;
    });

    it("should start from a recent block if no cursor is stored", async () => {
      // Setup: Nothing stored, latest block is 10000.
      expect(await stateStore.loadCursor()).to.equal(null);
      const mockedProvider = stubs["./contractUtility"].initializeOracle().provider;
      mockedProvider.getBlockNumber.resolves(10000);
      const queryFilterStub = stubs["./contractUtility"].initializeOracle().contract.queryFilter;

      await aiAgentOracle.start();

      // Assert: processPastEvents was called with the correct lookback window (8200 to 10000).
      // We verify this by checking the arguments of its dependency, queryFilter.
      expect(queryFilterStub.firstCall.args[1]).to.equal(8200);
      expect(queryFilterStub.firstCall.args[2]).to.equal(10000);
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
    const FAKE_USER_ADDRESS = "0xUser";
    const FAKE_CONVERSATION_ID = 1;
    const FAKE_PROMPT_MESSAGE_ID = 2;
    const FAKE_ANSWER_MESSAGE_ID = 3;
    const FAKE_ROFL_KEY = "0xkey";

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

        await mockAi.handlePrompt("0xUser", 123, 456, 457, payloadBytes, "0xkey", fakeEvent);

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

        await mockAi.handlePrompt("0xUser", 123, 456, 457, payloadBytes, "0xkey", fakeEvent);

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

    function loadWithSpy(extraStubs = {}) {
      const recordAnswerActivity = sinon.stub().resolves();
      const mod = withTestKeys(proxyquire("../src/aiAgentOracle", {
        ...stubs,
        ...extraStubs,
        "./answerActivity": { recordAnswerActivity },
      }), stubs["./ecies"]);
      mod.initForTest(
        extraStubs["./contractUtility"]
          ? extraStubs["./contractUtility"].initializeOracle()
          : stubs["./contractUtility"].initializeOracle(),
      );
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
            promptMessageCID: "cid-prompt",
            originalAnswerMessageCID: "cid-answer",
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
      mod.initForTest(failing);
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

      await mod.handlePrompt("0xUser", 123, 456, 457, payloadFor("hello"), "0xkey", fakeEvent());

      expect(recordAnswerActivity.callCount, "exactly one row per answer").to.equal(1);
      expect(recordAnswerActivity.firstCall.args[0]).to.include({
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
        "0xkey",
        fakeEvent(),
      );

      expect(recordAnswerActivity.callCount).to.equal(1);
      expect(recordAnswerActivity.firstCall.args[0]).to.include({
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
        "0xkey",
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
        .handlePrompt("0xUser", 123, 456, 457, payloadFor("hello"), "0xkey", fakeEvent())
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
        .handlePrompt("0xUser", 123, 456, 457, garbage, "0xkey", fakeEvent())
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
        .handleRegeneration("0xUser", 123, 456, 457, 458, garbage, "0xkey", fakeEvent())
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
        .handleRegeneration("0xUser", 123, 456, 457, 458, regenPayload(), "0xkey", fakeEvent())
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

      await mod.handlePrompt("0xUser", 123, 456, 457, payloadFor("hello"), "0xkey", fakeEvent());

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
        .handlePrompt("0xUser", 123, 456, 457, payloadFor("hello"), "0xkey", fakeEvent())
        .catch(() => {}); // rethrows after recording, so handleAndRecord can retry

      expect(recordAnswerActivity.callCount).to.equal(1);
      expect(recordAnswerActivity.firstCall.args[0]).to.include({
        kind: "answer_failed",
        answerMessageId: 457,
      });
    });

    it("records `answer_failed` when handleRegeneration cannot submit", async () => {
      const { mod, recordAnswerActivity } = loadWithSubmitFailure();

      await mod
        .handleRegeneration("0xUser", 123, 456, 457, 458, regenPayload(), "0xkey", fakeEvent())
        .catch(() => {});

      expect(recordAnswerActivity.callCount).to.equal(1);
      expect(recordAnswerActivity.firstCall.args[0]).to.include({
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

      await mod.handlePrompt("0xUser", 123, 456, 457, payloadFor("hello"), "0xkey", fakeEvent());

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
          previousMessageCID: "bafyParentCid",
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
      // What the store holds while the oracle is still waiting: a restart then must resume from
      // the same place, not from a look-back measured at the later restart.
      let cursorDuringWait;
      mockedContract.isOracle.onCall(0).resolves(false);
      mockedContract.isOracle.onCall(1).callsFake(async () => {
        cursorDuringWait = await stateStore.loadCursor();
        return false;
      });
      mockedContract.isOracle.resolves(true);

      await aiAgentOracle.start();
      delete process.env.EVENT_BATCH_SIZE;

      // Look-back of 1,800 blocks from the boot head: 10,000 - 1,800 = 8,200 is the first block
      // scanned, so 8,199 is the last block treated as done.
      expect(cursorDuringWait).to.equal(8199);
      // Prompts submitted during the wait (blocks 10,001 to 20,000) are scanned, from the block
      // fixed at boot up to the head as it is once the role is held.
      const [, firstFrom, firstTo] = mockedContract.queryFilter.firstCall.args;
      expect(firstFrom).to.equal(8200);
      expect(firstTo).to.equal(20000);
      expect(await stateStore.loadCursor()).to.equal(20000);
    });

    it("start() does not write a starting block over a cursor it could not read", async () => {
      process.env.ORACLE_ROLE_RECHECK_MS = "1";
      process.env.EVENT_BATCH_SIZE = "20000";
      const { contract: mockedContract, provider: mockedProvider } =
        stubs["./contractUtility"].initializeOracle();
      mockedContract.queryFilter.resolves([]);
      mockedProvider.getBlockNumber.resolves(10000);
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
          logs: [{ address: "0xMockedContractAddress", index: 0, transactionHash: tx }],
          blockNumber: 101,
          transactionHash: tx,
        });
        mockedContract.interface.parseLog.returns({
          name: "PromptSubmitted",
          args: ["0xUser", 1, 2, 3, payload, "key"],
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
      const ROFL_ENCRYPTED_KEY = "0xKey";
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
            promptMessageCID: "fake_cid_prompt",
            originalAnswerMessageCID: "fake_cid_prev_answer",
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
        transactionIndex: 1,
        getBlock,
      };
      const fakeMetadataEvent = {
        eventName: "MetadataUpdateRequested",
        args: [USER_ADDRESS, CONVERSATION_ID, metadataPayload, ROFL_ENCRYPTED_KEY],
        blockNumber: 3,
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
      const roflEncryptedKey = "key";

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
          { address: "0xMockedContractAddress", index: 0, transactionHash: tx, which: "other" },
          { address: "0xMockedContractAddress", index: 1, transactionHash: tx, which: "ours" },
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
        logs: [{ address: "0xMockedContractAddress", index: 0 }],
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
      expect(queryArgs).to.deep.include({
        name: "SenseAI-Key-For-Conversation",
        value: `1-${convId}`,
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
        expect(error.message).to.include("Could not find Key File");
      }
    });
  });

  describe("handlePrompt (EVM)", () => {
    it("should handle a new conversation correctly", async () => {
      const user = "0xUserAddress";
      const conversationId = 123;
      const promptMessageId = 456;
      const answerMessageId = 457;
      const roflEncryptedKey = "0xencryptedkey";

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
        value: `1-${conversationId}`,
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
      const roflEncryptedKey = "0xencryptedkey";

      const clientPayload = {
        promptText: "Follow up question",
        isNewConversation: false,
        previousMessageId: "msg_457",
        previousMessageCID: "fake_cid_prev_answer",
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
        .handlePrompt("0xUser", 1, 2, 3, payloadBytes, "0xkey", fakeEvent)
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
      const tags = stubs["@sentry/node"].captureException
        .getCalls()
        .map((call) => call.args[1]?.tags?.site);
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
          target: "0xMockedContractAddress",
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
        previousMessageCID: "fake_cid_prev_answer",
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
      const roflEncryptedKey = "0xkey";
      const clientPayload = {
        instructions: "Make it shorter",
        promptMessageCID: "fake_cid_prompt",
        originalAnswerMessageCID: "fake_cid_prev_answer",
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

      expect(stubs["./storage/storage"].fetchData.calledOnceWith("fake_cid_prev_answer")).to.be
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
      const roflEncryptedKey = "0xkey";
      const clientPayload = { originalTitle: "My Conversation" };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );
      const fakeEvent = {
        blockNumber: 4,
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

    it("should handle a metadata update request", async () => {
      const user = "0xUser";
      const conversationId = 123;
      const roflEncryptedKey = "0xkey";
      const clientPayload = { title: "A New Title", isDeleted: true };
      const payloadBytes = ethers.toUtf8Bytes(
        createEncryptedString(clientPayload, FAKE_SESSION_KEY),
      );
      const fakeEvent = {
        blockNumber: 5,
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

  describe("branch titles stay within the title limit", () => {
    // The validator's title limit, written out so these tests do not depend on how it is named.
    const MAX_TITLE_LENGTH = 100;
    const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const encrypted = (obj) => ethers.toUtf8Bytes(createEncryptedString(obj, FAKE_SESSION_KEY));
    const event = () => ({ blockNumber: 4, getBlock: () => Promise.resolve({ timestamp: Date.now() }) });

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
        "0xkey",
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
        "0xkey",
        event(),
      );

      const submitMeta =
        stubs["./contractUtility"].initializeOracle().contract.submitConversationMetadata;
      expect(submitMeta.calledOnce).to.equal(true);
    });

    it("still refuses a title longer than any the oracle has written", async () => {
      const tooLong = `Branch of ${"t".repeat(MAX_TITLE_LENGTH + 1)}`;

      const thrown = await aiAgentOracle
        .handleBranch("0xUser", 123, 457, 124, encrypted({ originalTitle: tooLong }), "0xkey", event())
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
    const event = () => ({ blockNumber: 1, getBlock: () => Promise.resolve({ timestamp: Date.now() }) });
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
          "0xkey",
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
            "0xkey",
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
              promptMessageCID: "cid-prompt",
              originalAnswerMessageCID: "cid-answer",
            }),
            "0xkey",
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
            "0xkey",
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
            "0xkey",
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

    it("sets a limit a healthy network never reaches", () => {
      // Base makes a block every 2 s; a healthy network includes a transaction within a few.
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
      const roflEncryptedKey = "0xkey";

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
        args: ["0xUser", 281, 619, 620, payloadBytes, "0xkey"],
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
        args: ["0xUser", 77, 78, 79, payloadBytes, "0xkey"],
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
      // Simulate a fatal error like a decryption failure.
      stubs["./ecies"].eciesDecrypt.rejects(new Error("Decryption failed"));

      const user = "0xUser";
      const conversationId = 1;
      const promptMessageId = 2;
      const answerMessageId = 3;
      const payload = "0xpayload";
      const roflEncryptedKey = "0xkey";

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

    it("queues an event for retry when the provider refuses a request made while handling it", async () => {
      // Reading the event's block is a provider request like any other, and the provider
      // refusing it says nothing about the event: a paid prompt must not be dropped for it.
      const fakeEvent = {
        blockNumber: 102,
        transactionHash: txHash("provider-refused"),
        index: 0,
        args: ["0xUser", 1, 2, 3, "0xpayload", "0xkey"],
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
          args: ["0xUser", 1, 2, 3, "0xpayload", "0xkey"],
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
        args: ["0xUser", 1, 2, 3, "0xpayload", "0xkey"],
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
        stubs["./ecies"].eciesDecrypt.rejects(
          new Error(`Decryption service at ${ADDRESS} refused`),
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
          "0xkey",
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
});
