const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { time, loadFixture } = require("@nomicfoundation/hardhat-network-helpers");

/**
 * What `submitAnswer` holds the oracle to, pinned as it is today.
 *
 * The agent checks three things about an answer: the answer id has not been finalized, the answer
 * has a CID, and the ids lead to a conversation that has an owner. It does not check that the
 * answer id is the one reserved for the prompt id it is submitted with: the conversation is taken
 * from the prompt (for a first answer) and the payment from the answer id. Keeping the two paired
 * is the oracle's job, and only an address holding the oracle role can call this at all.
 *
 * These tests state that boundary so a change to it is a decision, not an accident: when the
 * contract is changed to check the pairing itself, the "accepts" tests below are the ones to turn
 * into reverts.
 */
describe("submitAnswer — which pairings of prompt id and answer id the agent accepts", function () {
  const domain = "example.com";
  // Each user is minted and approves 100 tokens and pays 10 per prompt, so one user can hold two
  // prompts in escrow at once (20 of 100).
  const INITIAL_ALLOWANCE = ethers.parseEther("100");
  const PROMPT_FEE = ethers.parseEther("10");
  const CANCELLATION_FEE = ethers.parseEther("1");
  const METADATA_FEE = ethers.parseEther("0.5");
  const BRANCH_FEE = ethers.parseEther("2");
  const MOCK_CID = "QmXg9j4f8zYf8t7f8zYf8t7f8zYf8t7f8zYf8t7f8zYf8t7";

  // Message ids are handed out in order from the first prompt, two per prompt, so this one is far
  // past any id these tests reserve.
  const UNKNOWN_MESSAGE_ID = 999_999_999n;

  // The escrow's EscrowStatus enum, in declaration order.
  const PENDING = 0n;
  const COMPLETE = 1n;

  const FIRST_ANSWER_CIDS = {
    conversationCID: MOCK_CID,
    metadataCID: MOCK_CID,
    promptMessageCID: MOCK_CID,
    answerMessageCID: MOCK_CID,
    searchDeltaCID: MOCK_CID,
  };

  async function deployWithTwoUsers() {
    const [deployer, userOne, userTwo, oracle, treasury] = await ethers.getSigners();

    const MockTokenFactory = await ethers.getContractFactory("MockAbleToken");
    const token = await MockTokenFactory.deploy();
    await token.waitForDeployment();

    const EVMAIAgent = await ethers.getContractFactory("EVMAIAgent");
    const aiAgent = await upgrades.deployProxy(
      EVMAIAgent,
      [domain, oracle.address, deployer.address],
      { initializer: "initialize", kind: "uups" },
    );
    await aiAgent.waitForDeployment();

    const EVMAIAgentEscrow = await ethers.getContractFactory("EVMAIAgentEscrow");
    const escrow = await upgrades.deployProxy(
      EVMAIAgentEscrow,
      [
        await token.getAddress(),
        await aiAgent.getAddress(),
        treasury.address,
        deployer.address,
        PROMPT_FEE,
        CANCELLATION_FEE,
        METADATA_FEE,
        BRANCH_FEE,
      ],
      { initializer: "initialize", kind: "uups" },
    );
    await escrow.waitForDeployment();
    await aiAgent.connect(deployer).setAgentEscrow(await escrow.getAddress());

    const expiresAt = (await time.latest()) + 3600;
    for (const user of [userOne, userTwo]) {
      await token.mint(user.address, INITIAL_ALLOWANCE);
      await token.connect(user).approve(await escrow.getAddress(), INITIAL_ALLOWANCE);
      await escrow.connect(user).setSpendingLimit(INITIAL_ALLOWANCE, expiresAt);
    }

    return { aiAgent, escrow, userOne, userTwo, oracle };
  }

  /** Starts a new conversation with one prompt and returns the ids the agent gave it. */
  async function sendFirstPrompt(aiAgent, escrow, user) {
    const tx = await escrow.connect(user).initiatePrompt(0, "0x", "0x", ethers.MaxUint256);
    const receipt = await tx.wait();
    const topic = aiAgent.interface.getEvent("PromptSubmitted").topicHash;
    const log = receipt.logs.find((entry) => entry.topics[0] === topic);
    expect(log, "PromptSubmitted not found").to.not.be.undefined;
    const { args } = aiAgent.interface.parseLog(log);
    return { conversationId: args[1], promptMessageId: args[2], answerMessageId: args[3] };
  }

  it("accepts a prompt id with the answer id reserved for another prompt of the same user, and settles the payment the answer id names", async function () {
    const { aiAgent, escrow, userOne, oracle } = await loadFixture(deployWithTwoUsers);
    const first = await sendFirstPrompt(aiAgent, escrow, userOne);
    const second = await sendFirstPrompt(aiAgent, escrow, userOne);

    await expect(
      aiAgent
        .connect(oracle)
        .submitAnswer(first.promptMessageId, second.answerMessageId, FIRST_ANSWER_CIDS),
    )
      .to.emit(aiAgent, "AnswerMessageAdded")
      .withArgs(first.conversationId, second.answerMessageId, MOCK_CID)
      .and.to.emit(escrow, "PaymentFinalized")
      .withArgs(second.answerMessageId);

    expect(await aiAgent.isJobFinalized(second.answerMessageId)).to.equal(true);
    expect(await aiAgent.isJobFinalized(first.answerMessageId)).to.equal(false);
    expect((await escrow.escrows(second.answerMessageId)).status).to.equal(COMPLETE);
    expect((await escrow.escrows(first.answerMessageId)).status).to.equal(PENDING);
    // The answer is filed under the conversation of the prompt it was submitted with.
    expect(await aiAgent.messageToConversation(second.answerMessageId)).to.equal(
      first.conversationId,
    );
  });

  it("accepts a prompt id of one user with the answer id reserved for another user's prompt: the answer lands in the first user's conversation and the second user's payment is settled", async function () {
    const { aiAgent, escrow, userOne, userTwo, oracle } = await loadFixture(deployWithTwoUsers);
    const ofUserOne = await sendFirstPrompt(aiAgent, escrow, userOne);
    const ofUserTwo = await sendFirstPrompt(aiAgent, escrow, userTwo);

    await expect(
      aiAgent
        .connect(oracle)
        .submitAnswer(ofUserOne.promptMessageId, ofUserTwo.answerMessageId, FIRST_ANSWER_CIDS),
    )
      .to.emit(aiAgent, "AnswerMessageAdded")
      .withArgs(ofUserOne.conversationId, ofUserTwo.answerMessageId, MOCK_CID)
      .and.to.emit(escrow, "PaymentFinalized")
      .withArgs(ofUserTwo.answerMessageId);

    expect(await aiAgent.isJobFinalized(ofUserTwo.answerMessageId)).to.equal(true);
    expect(await aiAgent.isJobFinalized(ofUserOne.answerMessageId)).to.equal(false);
    const settled = await escrow.escrows(ofUserTwo.answerMessageId);
    expect(settled.user).to.equal(userTwo.address);
    expect(settled.status).to.equal(COMPLETE);
    expect((await escrow.escrows(ofUserOne.answerMessageId)).status).to.equal(PENDING);
    expect(await aiAgent.conversationToOwner(ofUserOne.conversationId)).to.equal(userOne.address);
    expect(await aiAgent.messageToConversation(ofUserTwo.answerMessageId)).to.equal(
      ofUserOne.conversationId,
    );
  });

  it("after such a submission the answer id is spent, and the prompt it was reserved for can no longer be answered under it", async function () {
    const { aiAgent, escrow, userOne, oracle } = await loadFixture(deployWithTwoUsers);
    const first = await sendFirstPrompt(aiAgent, escrow, userOne);
    const second = await sendFirstPrompt(aiAgent, escrow, userOne);
    await aiAgent
      .connect(oracle)
      .submitAnswer(first.promptMessageId, second.answerMessageId, FIRST_ANSWER_CIDS);

    await expect(
      aiAgent
        .connect(oracle)
        .submitAnswer(second.promptMessageId, second.answerMessageId, FIRST_ANSWER_CIDS),
    ).to.be.revertedWithCustomError(aiAgent, "JobAlreadyFinalized");

    // The first prompt's own answer id was never used, so its true pairing still goes through.
    await expect(
      aiAgent
        .connect(oracle)
        .submitAnswer(first.promptMessageId, first.answerMessageId, FIRST_ANSWER_CIDS),
    )
      .to.emit(aiAgent, "AnswerMessageAdded")
      .withArgs(first.conversationId, first.answerMessageId, MOCK_CID)
      .and.to.emit(escrow, "PaymentFinalized")
      .withArgs(first.answerMessageId);

    expect(await aiAgent.isJobFinalized(first.answerMessageId)).to.equal(true);
    expect((await escrow.escrows(first.answerMessageId)).status).to.equal(COMPLETE);
    expect(await aiAgent.messageToConversation(first.answerMessageId)).to.equal(
      first.conversationId,
    );
  });

  it("refuses a first answer whose prompt id belongs to no conversation, whatever answer id comes with it", async function () {
    const { aiAgent, escrow, userOne, oracle } = await loadFixture(deployWithTwoUsers);
    const sent = await sendFirstPrompt(aiAgent, escrow, userOne);
    const unknownPromptId = UNKNOWN_MESSAGE_ID;
    expect(await aiAgent.messageToConversation(unknownPromptId)).to.equal(0n);

    await expect(
      aiAgent
        .connect(oracle)
        .submitAnswer(unknownPromptId, sent.answerMessageId, FIRST_ANSWER_CIDS),
    ).to.be.revertedWithCustomError(aiAgent, "InvalidPromptMessageId");

    expect(await aiAgent.isJobFinalized(sent.answerMessageId)).to.equal(false);
    expect((await escrow.escrows(sent.answerMessageId)).status).to.equal(PENDING);
  });

  it("refuses the call from an address that does not hold the oracle role, so only the oracle can choose a pairing", async function () {
    const { aiAgent, escrow, userOne, userTwo } = await loadFixture(deployWithTwoUsers);
    const sent = await sendFirstPrompt(aiAgent, escrow, userOne);

    await expect(
      aiAgent
        .connect(userTwo)
        .submitAnswer(sent.promptMessageId, sent.answerMessageId, FIRST_ANSWER_CIDS),
    ).to.be.revertedWithCustomError(aiAgent, "UnauthorizedOracle");
    expect(await aiAgent.isJobFinalized(sent.answerMessageId)).to.equal(false);
  });
});
