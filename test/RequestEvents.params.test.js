const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const path = require("path");
const fs = require("fs");

// The agent's ABI as the dApp and the subgraph last synced it, committed under test/fixtures/.
const SYNCED_ABIS = Object.freeze({
  dApp: "dapp-EVMAIAgent.json",
  subgraph: "subgraph-EVMAIAgent.json",
});

// The oracle hands each request event's arguments to its handler by position
// (oracle/src/aiAgentOracle.js: handleRegeneration, handleBranch, handleMetadataUpdate), and it
// queues the work by the owner and the conversation it finds at fixed positions. Two uint256
// arguments swapped in an event would still compile, still decode and still be handled, as the
// wrong ids. These tests send each request for real and read the log back by position, with a
// different value in every position, so a changed order fails here.
describe("Request events: argument order the oracle reads by position", function () {
  const domain = "example.com";

  // No two ids are equal, so an argument in the wrong position cannot pass by coincidence.
  const CONVERSATION_ID = 3n;
  const BRANCH_CONVERSATION_ID = 4n;
  const PROMPT_MESSAGE_ID = 11n;
  const ORIGINAL_ANSWER_MESSAGE_ID = 12n;
  const NEW_ANSWER_MESSAGE_ID = 13n;
  const BRANCH_POINT_MESSAGE_ID = 14n;
  const ENCRYPTED_PAYLOAD = "0xdeadbeef";
  const ROFL_ENCRYPTED_KEY = "0xcafebabe";

  async function deployFixture() {
    const [deployer, user, oracle] = await ethers.getSigners();
    const EVMAIAgent = await ethers.getContractFactory("EVMAIAgent");
    const MockEscrowFactory = await ethers.getContractFactory("MockEVMAIAgentEscrow");

    const aiAgent = await upgrades.deployProxy(
      EVMAIAgent,
      [domain, oracle.address, deployer.address],
      { initializer: "initialize", kind: "uups" },
    );
    await aiAgent.waitForDeployment();

    const mockEscrow = await MockEscrowFactory.deploy(await aiAgent.getAddress());
    await mockEscrow.waitForDeployment();
    await aiAgent.connect(deployer).setAgentEscrow(await mockEscrow.getAddress());

    // The agent hands out conversation ids from 1; four reservations make 3 and 4 usable.
    for (let reserved = 0; reserved < Number(BRANCH_CONVERSATION_ID); reserved += 1) {
      await mockEscrow.callReserveConversationId();
    }
    // The user owns the conversation once its first prompt is in.
    await mockEscrow.callSubmitPrompt(
      user.address,
      CONVERSATION_ID,
      PROMPT_MESSAGE_ID,
      ORIGINAL_ANSWER_MESSAGE_ID,
      ENCRYPTED_PAYLOAD,
      ROFL_ENCRYPTED_KEY,
    );

    return { aiAgent, mockEscrow, user };
  }

  /**
   * The one log of an event in a receipt, decoded with the agent's compiled ABI: the ABI the
   * oracle loads.
   */
  function parsedLogOf(receipt, aiAgent, eventName) {
    const topic = aiAgent.interface.getEvent(eventName).topicHash;
    const logs = receipt.logs.filter((log) => log.topics[0] === topic);
    expect(logs, `${eventName} logs in the receipt`).to.have.length(1);
    return aiAgent.interface.parseLog(logs[0]);
  }

  function inputsOf(aiAgent, eventName) {
    return aiAgent.interface
      .getEvent(eventName)
      .inputs.map(({ name, type, indexed }) => ({ name, type, indexed }));
  }

  describe("RegenerationRequested", function () {
    it("emits (user, conversationId, promptMessageId, originalAnswerMessageId, answerMessageId, encryptedPayload, roflEncryptedKey) in that order", async function () {
      const { aiAgent, mockEscrow, user } = await loadFixture(deployFixture);

      const tx = await mockEscrow.callSubmitRegenerationRequest(
        user.address,
        CONVERSATION_ID,
        PROMPT_MESSAGE_ID,
        ORIGINAL_ANSWER_MESSAGE_ID,
        NEW_ANSWER_MESSAGE_ID,
        ENCRYPTED_PAYLOAD,
        ROFL_ENCRYPTED_KEY,
      );
      const { args } = parsedLogOf(await tx.wait(), aiAgent, "RegenerationRequested");

      expect(args).to.have.length(7);
      expect(args[0], "argument 0 is the user").to.equal(user.address);
      expect(args[1], "argument 1 is the conversation").to.equal(CONVERSATION_ID);
      expect(args[2], "argument 2 is the prompt").to.equal(PROMPT_MESSAGE_ID);
      expect(args[3], "argument 3 is the answer being replaced").to.equal(
        ORIGINAL_ANSWER_MESSAGE_ID,
      );
      expect(args[4], "argument 4 is the new answer").to.equal(NEW_ANSWER_MESSAGE_ID);
      expect(args[5], "argument 5 is the encrypted payload").to.equal(ENCRYPTED_PAYLOAD);
      expect(args[6], "argument 6 is the wrapped key").to.equal(ROFL_ENCRYPTED_KEY);
    });

    it("is declared with those names, types and indexed arguments", async function () {
      const { aiAgent } = await loadFixture(deployFixture);

      expect(inputsOf(aiAgent, "RegenerationRequested")).to.deep.equal([
        { name: "user", type: "address", indexed: true },
        { name: "conversationId", type: "uint256", indexed: true },
        { name: "promptMessageId", type: "uint256", indexed: true },
        { name: "originalAnswerMessageId", type: "uint256", indexed: false },
        { name: "answerMessageId", type: "uint256", indexed: false },
        { name: "encryptedPayload", type: "bytes", indexed: false },
        { name: "roflEncryptedKey", type: "bytes", indexed: false },
      ]);
    });
  });

  describe("BranchRequested", function () {
    it("emits (user, originalConversationId, branchPointMessageId, newConversationId, encryptedPayload, roflEncryptedKey) in that order", async function () {
      const { aiAgent, mockEscrow, user } = await loadFixture(deployFixture);

      const tx = await mockEscrow.callSubmitBranchRequest(
        user.address,
        CONVERSATION_ID,
        BRANCH_POINT_MESSAGE_ID,
        BRANCH_CONVERSATION_ID,
        ENCRYPTED_PAYLOAD,
        ROFL_ENCRYPTED_KEY,
      );
      const { args } = parsedLogOf(await tx.wait(), aiAgent, "BranchRequested");

      expect(args).to.have.length(6);
      expect(args[0], "argument 0 is the user").to.equal(user.address);
      expect(args[1], "argument 1 is the conversation branched from").to.equal(CONVERSATION_ID);
      expect(args[2], "argument 2 is the message branched at").to.equal(BRANCH_POINT_MESSAGE_ID);
      expect(args[3], "argument 3 is the new conversation").to.equal(BRANCH_CONVERSATION_ID);
      expect(args[4], "argument 4 is the encrypted payload").to.equal(ENCRYPTED_PAYLOAD);
      expect(args[5], "argument 5 is the wrapped key").to.equal(ROFL_ENCRYPTED_KEY);
    });

    it("is declared with those names, types and indexed arguments", async function () {
      const { aiAgent } = await loadFixture(deployFixture);

      expect(inputsOf(aiAgent, "BranchRequested")).to.deep.equal([
        { name: "user", type: "address", indexed: true },
        { name: "originalConversationId", type: "uint256", indexed: true },
        { name: "branchPointMessageId", type: "uint256", indexed: false },
        { name: "newConversationId", type: "uint256", indexed: false },
        { name: "encryptedPayload", type: "bytes", indexed: false },
        { name: "roflEncryptedKey", type: "bytes", indexed: false },
      ]);
    });
  });

  describe("MetadataUpdateRequested", function () {
    it("emits (user, conversationId, encryptedPayload, roflEncryptedKey) in that order", async function () {
      const { aiAgent, mockEscrow, user } = await loadFixture(deployFixture);

      // The two byte strings differ, so the payload and the key cannot change places unseen.
      const tx = await mockEscrow.callSubmitMetadataUpdate(
        user.address,
        CONVERSATION_ID,
        ENCRYPTED_PAYLOAD,
        ROFL_ENCRYPTED_KEY,
      );
      const { args } = parsedLogOf(await tx.wait(), aiAgent, "MetadataUpdateRequested");

      expect(args).to.have.length(4);
      expect(args[0], "argument 0 is the user").to.equal(user.address);
      expect(args[1], "argument 1 is the conversation").to.equal(CONVERSATION_ID);
      expect(args[2], "argument 2 is the encrypted payload").to.equal(ENCRYPTED_PAYLOAD);
      expect(args[3], "argument 3 is the wrapped key").to.equal(ROFL_ENCRYPTED_KEY);
    });

    it("is declared with those names, types and indexed arguments", async function () {
      const { aiAgent } = await loadFixture(deployFixture);

      expect(inputsOf(aiAgent, "MetadataUpdateRequested")).to.deep.equal([
        { name: "user", type: "address", indexed: true },
        { name: "conversationId", type: "uint256", indexed: true },
        { name: "encryptedPayload", type: "bytes", indexed: false },
        { name: "roflEncryptedKey", type: "bytes", indexed: false },
      ]);
    });
  });

  // A changed event that is compiled here but not synced leaves the dApp and the subgraph decoding
  // with the old shape. These comparisons fail until the committed copies are synced again.
  describe("the dApp's and the subgraph's synced copies", function () {
    function syncedInputsOf(fileName, eventName) {
      const raw = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, "fixtures", fileName), "utf8"),
      );
      const abi = Array.isArray(raw) ? raw : raw.abi;
      const fragment = abi.find((item) => item.type === "event" && item.name === eventName);
      expect(fragment, `${eventName} in ${fileName}`).to.not.equal(undefined);
      return fragment.inputs.map(({ name, type, indexed }) => ({ name, type, indexed }));
    }

    for (const eventName of [
      "RegenerationRequested",
      "BranchRequested",
      "MetadataUpdateRequested",
    ]) {
      for (const [consumer, fileName] of Object.entries(SYNCED_ABIS)) {
        it(`${eventName} in the ${consumer}'s copy matches the compiled ABI`, async function () {
          const { aiAgent } = await loadFixture(deployFixture);

          expect(syncedInputsOf(fileName, eventName)).to.deep.equal(inputsOf(aiAgent, eventName));
        });
      }
    }
  });
});
