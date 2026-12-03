const { expect } = require("chai");
const sinon = require("sinon");

const { createRangePoller } = require("../src/eventPoller");
const { createPollBackoff } = require("../src/pollBackoff");
const { refusedByProvider } = require("./helpers/refusedByProvider");

describe("eventPoller — one pass of the poll loop", () => {
  let head;
  let getHead;
  let roleReady;
  let queryEvents;
  let handled;
  let handleEvent;
  let persistCursor;
  let rewindCursor;
  let onReorg;
  let outage;
  let log;

  const event = (eventName, blockNumber, index) => ({ eventName, blockNumber, index });

  const poller = (overrides = {}) =>
    createRangePoller({
      startBlock: 100,
      batchSize: 10,
      getHead,
      roleReady,
      queryEvents,
      handleEvent,
      persistCursor,
      rewindCursor,
      onReorg,
      outage,
      backoff: createPollBackoff({ baseMs: 4000, capMs: 60000 }),
      catchUpDelayMs: 500,
      log,
      ...overrides,
    });

  const rateLimited = () =>
    Object.assign(new Error("429 Too Many Requests"), {
      info: { response: { statusCode: 429, headers: {} } },
    });

  beforeEach(() => {
    head = 100;
    getHead = sinon.stub().callsFake(async () => head);
    roleReady = sinon.stub().resolves();
    queryEvents = sinon.stub().resolves([]);
    handled = [];
    handleEvent = sinon.stub().callsFake(async (e) => {
      handled.push(`${e.eventName}@${e.blockNumber}:${e.index}`);
    });
    persistCursor = sinon.stub().resolves();
    rewindCursor = sinon.stub().resolves();
    onReorg = sinon.stub();
    outage = { success: sinon.stub(), failure: sinon.stub() };
    log = { log: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
  });

  it("asks for no logs while the head has not moved, and waits the base interval", async () => {
    const p = poller();

    const wait = await p.tick();

    expect(queryEvents.called).to.equal(false);
    expect(persistCursor.called).to.equal(false);
    expect(wait).to.equal(4000);
    expect(p.cursor()).to.equal(100);
  });

  it("scans the blocks after the cursor in one query, handles them in order and saves the cursor", async () => {
    head = 105;
    queryEvents.resolves([
      event("PromptSubmitted", 101, 0),
      event("RegenerationRequested", 101, 4),
      event("BranchRequested", 103, 1),
      event("MetadataUpdateRequested", 105, 2),
    ]);
    const p = poller();

    const wait = await p.tick();

    expect(queryEvents.callCount).to.equal(1);
    expect(queryEvents.firstCall.args).to.deep.equal([101, 105]);
    expect(handled).to.deep.equal([
      "PromptSubmitted@101:0",
      "RegenerationRequested@101:4",
      "BranchRequested@103:1",
      "MetadataUpdateRequested@105:2",
    ]);
    expect(persistCursor.calledOnceWithExactly(105)).to.equal(true);
    expect(outage.success.calledOnce).to.equal(true);
    expect(p.cursor()).to.equal(105);
    expect(wait).to.equal(4000);
  });

  it("takes no more than the batch size per pass and comes straight back while behind", async () => {
    head = 125;
    const p = poller();

    // 101..110, then 111..120 with the short catch-up wait; 121..125 reaches the head.
    expect(await p.tick()).to.equal(500);
    expect(await p.tick()).to.equal(500);
    expect(await p.tick()).to.equal(4000);

    expect(queryEvents.args).to.deep.equal([
      [101, 110],
      [111, 120],
      [121, 125],
    ]);
    expect(persistCursor.args).to.deep.equal([[110], [120], [125]]);
  });

  it("waits for the oracle role before asking the chain anything", async () => {
    const order = [];
    roleReady.callsFake(async () => order.push("role"));
    getHead.callsFake(async () => {
      order.push("head");
      return 100;
    });

    await poller().tick();

    expect(order).to.deep.equal(["role", "head"]);
  });

  it("saves the cursor only after every event of the pass has been handled", async () => {
    head = 101;
    queryEvents.resolves([event("PromptSubmitted", 101, 0)]);
    let finishHandling;
    handleEvent.callsFake(
      () =>
        new Promise((resolve) => {
          finishHandling = resolve;
        }),
    );
    const p = poller();

    const pass = p.tick();
    while (!finishHandling) await new Promise((resolve) => setImmediate(resolve));

    expect(persistCursor.called).to.equal(false);
    finishHandling();
    await pass;
    expect(persistCursor.calledOnceWithExactly(101)).to.equal(true);
  });

  it("does not move the cursor when an event could not be handled or queued, and scans the range again", async () => {
    head = 102;
    queryEvents.resolves([event("PromptSubmitted", 101, 0), event("PromptSubmitted", 102, 0)]);
    handleEvent.onFirstCall().rejects(new Error("queue write failed"));
    const p = poller();

    const wait = await p.tick();

    // Both events were still started: the second is not abandoned because the first failed.
    expect(handleEvent.callCount).to.equal(2);
    expect(persistCursor.called).to.equal(false);
    expect(p.cursor()).to.equal(100);
    expect(outage.failure.calledOnce).to.equal(true);
    expect(wait).to.equal(8000);

    await p.tick();
    expect(queryEvents.secondCall.args).to.deep.equal([101, 102]);
    expect(persistCursor.calledOnceWithExactly(102)).to.equal(true);
  });

  describe("a provider that answers 429", () => {
    it("backs off further on each refusal, keeps the cursor, then delivers every event once and in order", async () => {
      head = 103;
      const events = [
        event("PromptSubmitted", 101, 0),
        event("BranchRequested", 102, 3),
        event("RegenerationRequested", 103, 1),
      ];
      queryEvents.onCall(0).rejects(rateLimited());
      queryEvents.onCall(1).rejects(rateLimited());
      queryEvents.onCall(2).rejects(rateLimited());
      queryEvents.onCall(3).resolves(events);
      const p = poller();

      // 4000 doubled three times.
      expect(await p.tick()).to.equal(8000);
      expect(await p.tick()).to.equal(16000);
      expect(await p.tick()).to.equal(32000);
      expect(handled).to.deep.equal([]);
      expect(persistCursor.called).to.equal(false);
      expect(p.cursor()).to.equal(100);
      expect(outage.failure.callCount).to.equal(3);

      // The same range is asked for again: nothing was skipped while the provider refused.
      const firstGoodWait = await p.tick();
      expect(queryEvents.args.every(([from, to]) => from === 101 && to === 103)).to.equal(true);
      expect(handled).to.deep.equal([
        "PromptSubmitted@101:0",
        "BranchRequested@102:3",
        "RegenerationRequested@103:1",
      ]);
      expect(persistCursor.calledOnceWithExactly(103)).to.equal(true);

      // Recovery is gradual: 4000 + (32000 - 4000) / 2, then half the excess again.
      expect(firstGoodWait).to.equal(18000);
      expect(await p.tick()).to.equal(11000);
      expect(handled).to.have.lengthOf(3);
    });

    it("does not use the short catch-up wait while it is still backing off", async () => {
      head = 125;
      queryEvents.onCall(0).rejects(rateLimited());
      const p = poller();

      expect(await p.tick()).to.equal(8000);
      // Behind the head, but the provider has just refused: four times the catch-up wait, not
      // 500 and not the 6000 the backoff is on (that would let the chain pull further ahead).
      expect(await p.tick()).to.equal(2000);
    });

    it("goes back to the short catch-up wait once the backoff has fully recovered", async () => {
      head = 100000;
      queryEvents.onCall(0).rejects(rateLimited());
      const p = poller();
      await p.tick(); // 8000

      const waits = [];
      for (let i = 0; i < 14; i++) waits.push(await p.tick());

      // 6000, 5000, 4500, 4250, ... settles on the base after 12 halvings of 4000.
      expect(waits.slice(0, 11).every((wait) => wait === 2000)).to.equal(true);
      expect(waits[13]).to.equal(500);
    });

    it("keeps the provider's address out of the log line and out of what the outage alert gets", async () => {
      queryEvents.rejects(refusedByProvider());
      head = 101;
      const p = poller();

      await p.tick();

      const logged = log.error.firstCall.args.join(" ");
      expect(logged).to.include("SERVER_ERROR: server response 429 Too Many Requests");
      expect(logged).to.not.include("rpc.example");
      const reported = outage.failure.firstCall.args[0];
      expect(reported).to.be.an.instanceOf(Error);
      expect(reported.message).to.equal("SERVER_ERROR: server response 429 Too Many Requests");
      expect(reported.message).to.not.include("rpc.example");
    });

    it("says so when the provider asked for longer than the cap allows", async () => {
      queryEvents.rejects(refusedByProvider(429, "Too Many Requests", { "Retry-After": "600" }));
      head = 101;

      expect(await poller().tick()).to.equal(60000);

      const warned = log.warn.args.map((args) => args.join(" ")).join("\n");
      expect(warned).to.include("600 s");
      expect(warned).to.include("60 s");
    });

    it("says nothing about the cap when the provider's wait fits inside it", async () => {
      queryEvents.rejects(refusedByProvider(429, "Too Many Requests", { "Retry-After": "30" }));
      head = 101;

      await poller().tick();

      expect(log.warn.called).to.equal(false);
    });

    it("still honours the provider's Retry-After after describing the error", async () => {
      queryEvents.rejects(refusedByProvider(429, "Too Many Requests", { "Retry-After": "30" }));
      head = 101;

      expect(await poller().tick()).to.equal(30000);
    });

    it("treats a refused head read the same way", async () => {
      getHead.onCall(0).rejects(rateLimited());
      const p = poller();

      expect(await p.tick()).to.equal(8000);
      expect(queryEvents.called).to.equal(false);
    });
  });

  describe("a head that drops below the cursor", () => {
    it("rewinds to just under the new head, saves that, reports it and scans from there", async () => {
      head = 90;
      const p = poller();

      await p.tick();

      expect(rewindCursor.calledOnceWithExactly(89)).to.equal(true);
      expect(onReorg.calledOnceWithExactly({ head: 90, cursor: 100, rewoundTo: 89 })).to.equal(
        true,
      );
      expect(queryEvents.firstCall.args).to.deep.equal([90, 90]);
      expect(p.cursor()).to.equal(90);
    });

    it("a reorg report that throws does not stop the pass", async () => {
      head = 90;
      onReorg.throws(new Error("alert channel down"));
      const p = poller();

      await p.tick();

      expect(rewindCursor.calledOnceWithExactly(89)).to.equal(true);
      expect(p.cursor()).to.equal(90);
    });
  });

  it("survives a thrown value that is not an Error", async () => {
    getHead.callsFake(() => Promise.reject(null)); // eslint-disable-line prefer-promise-reject-errors

    expect(await poller().tick()).to.equal(8000);
    expect(outage.failure.firstCall.args[0].message).to.equal("null");
  });

  it("the default settle reports every failure of a pass, not only the first", async () => {
    head = 102;
    queryEvents.resolves([event("PromptSubmitted", 101, 0), event("PromptSubmitted", 102, 0)]);
    handleEvent.onFirstCall().rejects(new Error("first"));
    handleEvent.onSecondCall().rejects(new Error("second"));

    await poller().tick();

    const logged = log.error.args.map((args) => args.join(" ")).join("\n");
    expect(logged).to.include("first");
    expect(logged).to.include("second");
  });

  it("a reorg report that rejects later is caught, and logged", async () => {
    head = 90;
    onReorg.rejects(new Error("alert channel down"));
    const unhandled = sinon.stub();
    process.on("unhandledRejection", unhandled);

    try {
      const p = poller();
      await p.tick();
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled.called).to.equal(false);
      expect(log.error.args.map((args) => args.join(" ")).join("\n")).to.include(
        "Reorg report failed: alert channel down",
      );
      expect(p.cursor()).to.equal(90);
    } finally {
      process.removeListener("unhandledRejection", unhandled);
    }
  });

  it("refuses a batch size that is not a positive whole number", () => {
    expect(() => poller({ batchSize: 0 })).to.throw(/batchSize/);
    expect(() => poller({ batchSize: 2.5 })).to.throw(/batchSize/);
  });

  describe("a confirmation depth: nothing past the head less the depth is read or saved", () => {
    // Every case here passes the depth itself, so none depends on a network's default.
    const DEPTH = 20;
    const settledPoller = (overrides = {}) => poller({ confirmationBlocks: DEPTH, ...overrides });

    it("stops the range at the settled head and saves the cursor there", async () => {
      // Settled head 125 - 20 = 105, below cursor + batch (100 + 10 = 110): one query 101..105.
      head = 125;
      const p = settledPoller();

      const wait = await p.tick();

      expect(queryEvents.args).to.deep.equal([[101, 105]]);
      expect(persistCursor.args).to.deep.equal([[105]]);
      expect(p.cursor()).to.equal(105);
      // The settled head was reached, so the base interval, not the 500 ms catch-up wait.
      expect(wait).to.equal(4000);
    });

    it("asks for nothing and saves nothing while the settled head is not past the cursor", async () => {
      // Settled head 115 - 20 = 95, below the cursor 100, though the head itself is past it.
      head = 115;
      const p = settledPoller();

      const wait = await p.tick();

      expect(queryEvents.called).to.equal(false);
      expect(persistCursor.called).to.equal(false);
      expect(rewindCursor.called).to.equal(false);
      expect(p.cursor()).to.equal(100);
      expect(wait).to.equal(4000);
    });

    it("still moves the cursor on an idle chain, up to the settled head and no further", async () => {
      // Settled head 200 - 20 = 180: eight ranges of 10 (101..110 to 171..180), the last one
      // reaching it; a ninth pass finds nothing to read.
      head = 200;
      const p = settledPoller();

      const waits = [];
      for (let pass = 0; pass < 9; pass += 1) waits.push(await p.tick());

      expect(queryEvents.args).to.deep.equal([
        [101, 110],
        [111, 120],
        [121, 130],
        [131, 140],
        [141, 150],
        [151, 160],
        [161, 170],
        [171, 180],
      ]);
      expect(persistCursor.args.map(([block]) => block)).to.deep.equal([
        110, 120, 130, 140, 150, 160, 170, 180,
      ]);
      // Seven 500 ms catch-up waits while behind, then the base interval twice (pass 8 reached
      // the settled head, pass 9 had nothing to read).
      expect(waits).to.deep.equal([500, 500, 500, 500, 500, 500, 500, 4000, 4000]);
      expect(p.cursor()).to.equal(180);
    });

    it("does not pass a block that the backend answering the logs has not seen yet", async () => {
      // The head comes from an up-to-date backend; the logs from one that has seen only up to
      // `seen` and answers an empty list for anything after it, as a backend that is behind
      // does. A prompt sits in block 110.
      let seen = 105;
      const prompt = event("PromptSubmitted", 110, 0);
      queryEvents.callsFake(async (fromBlock, toBlock) =>
        [prompt].filter(
          (e) => e.blockNumber >= fromBlock && e.blockNumber <= Math.min(toBlock, seen),
        ),
      );
      const p = settledPoller();

      // Head 125, settled 105: reads 101..105, which the lagging backend has; block 110 is not
      // asked for, so it cannot be skipped.
      head = 125;
      await p.tick();
      expect(p.cursor()).to.equal(105);
      expect(handled).to.deep.equal([]);

      // Head 130, settled 110; the lagging backend has now seen 110: the prompt is delivered.
      head = 130;
      seen = 110;
      await p.tick();
      expect(queryEvents.lastCall.args).to.deep.equal([106, 110]);
      expect(handled).to.deep.equal(["PromptSubmitted@110:0"]);
      expect(p.cursor()).to.equal(110);
    });

    it("does not read a head behind by less than the depth as a reorg", async () => {
      // Cursor 105, saved when the head was 125 (125 - 20). A backend behind by 5 blocks then
      // answers 120: at or above the cursor, so no rewind; its settled head 100 is below the
      // cursor, so nothing is read.
      head = 120;
      const p = settledPoller({ startBlock: 105 });

      await p.tick();

      expect(rewindCursor.called).to.equal(false);
      expect(onReorg.called).to.equal(false);
      expect(queryEvents.called).to.equal(false);
      expect(p.cursor()).to.equal(105);
    });

    it("on a head below the cursor, rewinds to just under the settled head and reads on from there", async () => {
      // Head 90 under cursor 100: rewound to 90 - 20 - 1 = 69, then the settled head 70 is read.
      head = 90;
      const p = settledPoller();

      await p.tick();

      expect(rewindCursor.calledOnceWithExactly(69)).to.equal(true);
      expect(onReorg.calledOnceWithExactly({ head: 90, cursor: 100, rewoundTo: 69 })).to.equal(
        true,
      );
      expect(queryEvents.firstCall.args).to.deep.equal([70, 70]);
      expect(p.cursor()).to.equal(70);
    });

    it("refuses a depth that is not a whole number of 0 or more", () => {
      expect(() => poller({ confirmationBlocks: -1 })).to.throw(/confirmationBlocks/);
      expect(() => poller({ confirmationBlocks: 1.5 })).to.throw(/confirmationBlocks/);
      expect(() => poller({ confirmationBlocks: "2" })).to.throw(/confirmationBlocks/);
    });

    it("reads nothing on a chain younger than the depth", () => {
      // Head 5, depth 10: settled head max(0, 5 - 10) = 0, not past the cursor 0.
      head = 5;
      const p = settledPoller({ startBlock: 0, confirmationBlocks: 10 });

      return p.tick().then(() => {
        expect(queryEvents.called).to.equal(false);
        expect(persistCursor.called).to.equal(false);
        expect(rewindCursor.called).to.equal(false);
        expect(p.cursor()).to.equal(0);
      });
    });

    describe("held back by the depth on a network that mines only for a transaction", () => {
      const heldLines = () =>
        log.warn.args.map((args) => args.join(" ")).filter((line) => line.includes("settle"));

      it("says once that it is waiting, when asked to", async () => {
        // Head 115, cursor 100, depth 20: settled 95 is not past the cursor, though the head is.
        head = 115;
        const p = settledPoller({ warnWhenHeld: true });

        await p.tick();
        await p.tick();

        expect(heldLines()).to.have.lengthOf(1);
        expect(heldLines()[0]).to.include("EVENT_CONFIRMATION_BLOCKS");
        expect(queryEvents.called).to.equal(false);
      });

      it("says nothing when not asked to", async () => {
        head = 115;
        const p = settledPoller();

        await p.tick();

        expect(heldLines()).to.deep.equal([]);
      });

      it("says nothing while the head itself has not passed the cursor", async () => {
        // Head 100 at cursor 100: nothing new on the chain, so nothing is being held back.
        const p = settledPoller({ warnWhenHeld: true });

        await p.tick();

        expect(heldLines()).to.deep.equal([]);
      });
    });
  });

  describe("a process that no longer holds its process lock", () => {
    const lockLost = () =>
      Object.assign(new Error("no longer holds the process lock"), {
        name: "ProcessLockLostError",
      });

    it("stops when a pass fails for the lost lock: no outage failure, no error line, no further pass", async () => {
      head = 105;
      queryEvents.resolves([event("PromptSubmitted", 101, 0)]);
      handleEvent.rejects(lockLost());
      const p = poller();

      const wait = await p.tick();

      expect(wait, "no further pass is scheduled").to.equal(null);
      sinon.assert.notCalled(outage.failure);
      sinon.assert.notCalled(log.error);
      sinon.assert.notCalled(persistCursor);
    });

    it("surfaces the lost lock over another failure of the same pass, and logs the lost lock as nothing", async () => {
      head = 105;
      queryEvents.resolves([event("PromptSubmitted", 101, 0), event("PromptSubmitted", 102, 0)]);
      handleEvent.onFirstCall().rejects(new Error("model refused"));
      handleEvent.onSecondCall().rejects(lockLost());
      const p = poller();

      const wait = await p.tick();

      expect(wait).to.equal(null);
      sinon.assert.notCalled(outage.failure);
      const lines = log.error.getCalls().map((call) => String(call.args[0]));
      expect(lines.some((line) => line.includes("Error in polling loop"))).to.equal(false);
      expect(lines.some((line) => line.includes("process lock"))).to.equal(false);
    });

    it("runs no pass once the lock is gone", async () => {
      head = 105;
      const p = poller({ holdsLock: () => false });

      const wait = await p.tick();

      expect(wait).to.equal(null);
      sinon.assert.notCalled(getHead);
      sinon.assert.notCalled(queryEvents);
      sinon.assert.notCalled(outage.failure);
    });

    it("schedules no further pass when the lock went during a pass that otherwise succeeded", async () => {
      head = 105;
      let held = true;
      persistCursor.callsFake(async () => {
        held = false;
      });
      const p = poller({ holdsLock: () => held });

      const wait = await p.tick();

      expect(wait).to.equal(null);
    });
  });
});
