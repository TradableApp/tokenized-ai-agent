const { expect } = require("chai");

const {
  DROP_REASONS,
  conversationIdOf,
  droppedRequestAlert,
  isDirectFeeEvent,
  rerunFailingNotice,
  resolvedRequestNotice,
} = require("../src/droppedRequestAlert");

// A branch, a rename and a delete are paid straight to the treasury: nothing is escrowed, so no
// timeout refunds them. When the oracle gives one up, the operator needs one alert that says
// which event it was, so the request can be run again or refunded by hand.

const TX = `0x${"ab".repeat(32)}`;

describe("droppedRequestAlert", () => {
  it("names the two paid kinds nothing refunds, and only those", () => {
    expect(isDirectFeeEvent("BranchRequested")).to.equal(true);
    expect(isDirectFeeEvent("MetadataUpdateRequested")).to.equal(true);
    expect(isDirectFeeEvent("PromptSubmitted")).to.equal(false);
    expect(isDirectFeeEvent("RegenerationRequested")).to.equal(false);
    expect(isDirectFeeEvent(undefined)).to.equal(false);
  });

  it("gives nothing for a prompt or a regeneration, which the escrow refunds", () => {
    for (const eventName of ["PromptSubmitted", "RegenerationRequested"]) {
      expect(
        droppedRequestAlert({
          eventName,
          transactionHash: TX,
          logIndex: 1,
          conversationId: "7",
          reason: "bad-input",
        }),
      ).to.equal(null);
    }
  });

  for (const [eventName, kind] of [
    ["BranchRequested", "branch"],
    ["MetadataUpdateRequested", "rename or delete"],
  ]) {
    for (const reason of Object.keys(DROP_REASONS)) {
      it(`carries the kind, transaction, log index, conversation and reason (${kind}, ${reason})`, () => {
        const alert = droppedRequestAlert({
          eventName,
          transactionHash: TX,
          logIndex: 4,
          conversationId: "12",
          reason,
        });

        expect(alert.title).to.match(/^CRITICAL: /);
        expect(alert.title).to.include(kind);
        expect(alert.message).to.include(`Kind: ${kind}`);
        expect(alert.message).to.include(`Transaction: ${TX}`);
        expect(alert.message).to.include("Log index: 4");
        expect(alert.message).to.include("Conversation: 12");
        expect(alert.message).to.include(`Reason: ${reason}`);
        expect(alert.message).to.include("no timeout refunds it");
        expect(alert.message).to.include("A dropped branch, rename or delete");
      });
    }
  }

  it("writes unknown for any value that is not the shape it should be, never the value", () => {
    const alert = droppedRequestAlert({
      eventName: "BranchRequested",
      transactionHash: "https://rpc.example/v2/SECRETKEY",
      logIndex: -1,
      conversationId: "12; drop table",
      reason: "bad-input",
    });

    expect(alert.message).to.include("Transaction: unknown");
    expect(alert.message).to.include("Log index: unknown");
    expect(alert.message).to.include("Conversation: unknown");
    expect(alert.message).to.not.include("SECRETKEY");
    expect(alert.message).to.not.include("drop table");
  });

  it("refuses a reason it does not know", () => {
    expect(() =>
      droppedRequestAlert({
        eventName: "BranchRequested",
        transactionHash: TX,
        logIndex: 0,
        conversationId: "1",
        reason: "something else",
      }),
    ).to.throw(TypeError);
  });

  it("takes no error text, payload or key: only the fields it is given a shape for", () => {
    const alert = droppedRequestAlert({
      eventName: "MetadataUpdateRequested",
      transactionHash: TX,
      logIndex: 0,
      conversationId: "1",
      reason: "not-retryable",
      error: new Error("payload text and a key 0xdeadbeef"),
      payload: "secret title",
    });

    expect(alert.message).to.not.include("payload text");
    expect(alert.message).to.not.include("secret title");
    expect(alert.message).to.not.include("deadbeef");
  });

  it("reads the conversation from the event's second argument for both kinds", () => {
    expect(conversationIdOf(["0xUser", 12n, 3n, 13n, "0x", "0x"])).to.equal("12");
    expect(conversationIdOf(["0xUser", 9, "0x", "0x"])).to.equal("9");
    expect(conversationIdOf(undefined)).to.equal("unknown");
    expect(conversationIdOf(["0xUser", "not a number"])).to.equal("unknown");
  });

  describe("resolvedRequestNotice", () => {
    it("says a request run again was done", () => {
      const notice = resolvedRequestNotice({
        eventName: "BranchRequested",
        transactionHash: TX,
        logIndex: 2,
        conversationId: "5",
        outcome: "applied",
      });

      expect(notice.title).to.match(/^RESOLVED: /);
      expect(notice.message).to.include(`Transaction: ${TX}`);
      expect(notice.message).to.include("Log index: 2");
      expect(notice.message).to.include("Conversation: 5");
      expect(notice.message).to.include("Outcome: done");
    });

    it("says a request already done was not done again", () => {
      const notice = resolvedRequestNotice({
        eventName: "MetadataUpdateRequested",
        transactionHash: TX,
        logIndex: 2,
        conversationId: "5",
        outcome: "already-applied",
      });

      expect(notice.message).to.include("Outcome: already done, nothing changed");
    });

    it("says an update a later one replaced was not applied", () => {
      const notice = resolvedRequestNotice({
        eventName: "MetadataUpdateRequested",
        transactionHash: TX,
        logIndex: 2,
        conversationId: "5",
        outcome: "superseded",
      });

      expect(notice.message).to.include("Outcome: not applied, a later update");
    });

    // Only an outcome a handler is known to give is shown as one: a handler that gave nothing
    // back must not read as done.
    it("says the outcome is unknown when it is not one it knows, never done", () => {
      for (const outcome of [undefined, null, "", "applied ", "done"]) {
        const notice = resolvedRequestNotice({
          eventName: "BranchRequested",
          transactionHash: TX,
          logIndex: 2,
          conversationId: "5",
          outcome,
        });

        expect(notice.message, String(outcome)).to.include("Outcome: unknown");
        expect(notice.message, String(outcome)).to.not.include("Outcome: done");
      }
    });

    it("gives nothing for a prompt or a regeneration", () => {
      expect(
        resolvedRequestNotice({
          eventName: "PromptSubmitted",
          transactionHash: TX,
          logIndex: 2,
          conversationId: "5",
          outcome: "applied",
        }),
      ).to.equal(null);
    });
  });
});

// The oracle reads the conversation of a log it cannot decode from its third topic (the second
// indexed argument), and finds a branch's ConversationBranched event by its new conversation
// id. Both depend on the agent's ABI, pinned here against the compiled artifact.
describe("the agent's events, as this build's ABI has them", () => {
  const { ethers } = require("ethers");
  const { loadContractArtifact } = require("../src/contractUtility");
  const agent = new ethers.Interface(loadContractArtifact("EVMAIAgent").abi);

  it("indexes the conversation as the second argument of a branch and a metadata update", () => {
    for (const name of ["BranchRequested", "MetadataUpdateRequested"]) {
      const event = agent.getEvent(name);
      expect(event.inputs[0].indexed, `${name} user`).to.equal(true);
      expect(event.inputs[1].indexed, `${name} conversation`).to.equal(true);
    }
  });

  it("has the topics the oracle matches", () => {
    expect(agent.getEvent("MetadataUpdateRequested").topicHash).to.equal(
      ethers.id("MetadataUpdateRequested(address,uint256,bytes,bytes)"),
    );
    expect(agent.getEvent("BranchRequested").topicHash).to.equal(
      ethers.id("BranchRequested(address,uint256,uint256,uint256,bytes,bytes)"),
    );
  });

  it("indexes the new conversation of ConversationBranched as its second argument", () => {
    const event = agent.getEvent("ConversationBranched");
    expect(event.inputs[1].name).to.equal("newConversationId");
    expect(event.inputs[1].indexed).to.equal(true);
  });
});

describe("a branch the oracle cannot tell was submitted", () => {
  it("says why, and how to check by hand and run it again", () => {
    const alert = droppedRequestAlert({
      eventName: "BranchRequested",
      transactionHash: TX,
      logIndex: 2,
      conversationId: "5",
      reason: "branch-unclear",
    });

    expect(alert.title).to.match(/^CRITICAL: /);
    expect(alert.message).to.include("Reason: branch-unclear");
    expect(alert.message).to.include("ConversationBranched");
    expect(alert.message).to.include("too many");
    expect(alert.message).to.include("--branch-not-submitted");
  });
});

describe("rerunFailingNotice", () => {
  // A request run again that fails is retried with a growing wait. The operator hears of the
  // first failure at once, not only when the retries run out.
  it("says a request run again failed once and what follows", () => {
    const notice = rerunFailingNotice({
      eventName: "BranchRequested",
      transactionHash: TX,
      logIndex: 2,
      conversationId: "5",
    });

    expect(notice.title).to.match(/^WARNING: /);
    expect(notice.title).to.include("branch");
    expect(notice.message).to.include(`Transaction: ${TX}`);
    expect(notice.message).to.include("Log index: 2");
    expect(notice.message).to.include("Conversation: 5");
    expect(notice.message).to.include("RESOLVED");
    expect(notice.message).to.include("CRITICAL");
  });

  it("gives nothing for a prompt or a regeneration", () => {
    expect(
      rerunFailingNotice({
        eventName: "PromptSubmitted",
        transactionHash: TX,
        logIndex: 2,
        conversationId: "5",
      }),
    ).to.equal(null);
  });
});

describe("bad-input dropped alerts, bounded in rate", () => {
  const {
    createBadInputAlertBudget,
    withinTime,
    AlertTimeoutError,
  } = require("../src/droppedRequestAlert");

  const HOUR = 60 * 60 * 1000;
  const txOf = (n) => `0x${n.toString(16).padStart(64, "0")}`;
  const request = (n) => ({
    eventName: n % 2 === 0 ? "BranchRequested" : "MetadataUpdateRequested",
    transactionHash: txOf(n),
    logIndex: n,
    conversationId: String(100 + n),
  });

  function budget({ perWindow = 3, maxListed = 50 } = {}) {
    const clock = { ms: 0 };
    return { clock, b: createBadInputAlertBudget({ perWindow, maxListed, now: () => clock.ms }) };
  }

  it("lets the first ones of a window go out one by one and collects the rest", () => {
    const { b } = budget({ perWindow: 3 });

    const admitted = [1, 2, 3, 4, 5].map((n) => b.admit(request(n)));

    expect(admitted).to.deep.equal([true, true, true, false, false]);
    expect(b.takeDigest(), "no digest before the window ends").to.equal(null);
  });

  it("sends one digest after the window naming every collected transaction and log index", () => {
    const { b, clock } = budget({ perWindow: 1 });
    [1, 2, 3].forEach((n) => b.admit(request(n)));

    clock.ms = HOUR;
    const digest = b.takeDigest();

    expect(digest.title).to.match(/^CRITICAL: /);
    expect(digest.message).to.include("2 more");
    for (const n of [2, 3]) {
      expect(digest.message).to.include(txOf(n));
      expect(digest.message).to.include(`log ${n}`);
    }
    expect(digest.message).to.not.include(txOf(1));
    expect(b.takeDigest(), "taken once").to.equal(null);
  });

  it("starts a new window after the digest", () => {
    const { b, clock } = budget({ perWindow: 1 });
    [1, 2].forEach((n) => b.admit(request(n)));
    clock.ms = HOUR;
    b.takeDigest();

    expect(b.admit(request(3))).to.equal(true);
    expect(b.admit(request(4))).to.equal(false);
  });

  it("caps the digest's list and says how many were left out and where they are", () => {
    const { b, clock } = budget({ perWindow: 0, maxListed: 2 });
    [1, 2, 3, 4, 5].forEach((n) => b.admit(request(n)));

    clock.ms = HOUR;
    const { message } = b.takeDigest();

    expect(message).to.include(txOf(1));
    expect(message).to.include(txOf(2));
    expect(message).to.not.include(txOf(3));
    expect(message).to.include("3 not listed");
    expect(message).to.include("oracle's log");
  });

  it("holds no more requests than the digest lists, and counts the rest", () => {
    const { b, clock } = budget({ perWindow: 10, maxListed: 50 });
    for (let n = 0; n < 1010; n++) b.admit(request(n));

    expect(b.held()).to.equal(50);
    clock.ms = HOUR;
    const { message } = b.takeDigest();

    expect(message).to.include("1000 more");
    expect(message).to.include(txOf(10));
    expect(message).to.include(txOf(59));
    expect(message).to.not.include(txOf(60));
    expect(message).to.include("950 not listed");
    expect(b.held()).to.equal(0);
  });

  it("writes a field of the wrong shape as unknown in the digest", () => {
    const { b, clock } = budget({ perWindow: 0 });
    b.admit({ ...request(1), transactionHash: "https://rpc.example/key", conversationId: "x y" });

    clock.ms = HOUR;
    const { message } = b.takeDigest();

    expect(message).to.not.include("rpc.example");
    expect(message).to.include("unknown");
  });

  it("ends a window that collected nothing, so the next drop is sent on its own", () => {
    const { b, clock } = budget({ perWindow: 3 });
    [1, 2, 3].forEach((n) => b.admit(request(n)));

    clock.ms = HOUR;

    expect(b.admit(request(4))).to.equal(true);
  });

  // A digest whose send failed keeps its requests for the next one.
  describe("a digest that was not sent", () => {
    it("gives its requests back, and the next digest lists them", () => {
      const { b, clock } = budget({ perWindow: 0 });
      [1, 2].forEach((n) => b.admit(request(n)));
      clock.ms = HOUR;
      const digest = b.takeDigest();

      digest.restore();

      expect(b.held()).to.equal(2);
      expect(b.takeDigest(), "not again at once").to.equal(null);
      b.admit(request(3));
      clock.ms = 2 * HOUR;
      const next = b.takeDigest();
      for (const n of [1, 2, 3]) expect(next.message).to.include(txOf(n));
      expect(next.message).to.include("3 more");
    });

    it("gives them back once only, within the same cap", () => {
      const { b, clock } = budget({ perWindow: 0, maxListed: 2 });
      [1, 2, 3].forEach((n) => b.admit(request(n)));
      clock.ms = HOUR;
      const digest = b.takeDigest();
      b.admit(request(4));

      digest.restore();
      digest.restore();

      expect(b.held()).to.equal(2);
      clock.ms = 2 * HOUR;
      const { message } = b.takeDigest();
      expect(message).to.include("4 more");
      expect(message).to.include("2 not listed");
    });

    it("keeps nothing once the digest was sent", () => {
      const { b, clock } = budget({ perWindow: 0 });
      b.admit(request(1));
      clock.ms = HOUR;

      expect(b.takeDigest()).to.not.equal(null);

      expect(b.held()).to.equal(0);
      clock.ms = 3 * HOUR;
      expect(b.takeDigest()).to.equal(null);
    });
  });

  it("gives up waiting on a send that does not settle in time", async () => {
    const never = new Promise(() => {});

    const error = await withinTime(never, 5).then(
      () => null,
      (e) => e,
    );

    expect(error).to.be.instanceOf(AlertTimeoutError);
  });

  it("passes a send that settles in time through", async () => {
    expect(await withinTime(Promise.resolve("sent"), 1000)).to.equal("sent");
  });
});
