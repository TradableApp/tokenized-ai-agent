const { expect } = require("chai");

const {
  DROP_REASONS,
  conversationIdOf,
  droppedRequestAlert,
  isDirectFeeEvent,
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
