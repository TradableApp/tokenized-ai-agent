const { expect } = require("chai");
const sinon = require("sinon");

const {
  REMIND_EVERY_MS,
  createStuckSubmissionAlert,
} = require("../src/stuckSubmissionAlert");

// The oracle's own submissions (an answer, a branch, a metadata update) wait at most two minutes
// for a receipt. One still not mined after that is queued for retry as before; this module only
// tells an operator, once per stretch of stuck submissions, and says when they move again.
describe("stuck submission alert", () => {
  const SIGNER = "0x00000000000000000000000000000000000000Aa";
  const TWO_MINUTES = 2 * 60 * 1000;

  function alerterAt(start = 1_000_000, overrides = {}) {
    const clock = { ms: start };
    const alert = sinon.stub().resolves();
    const report = sinon.stub();
    const readNonceGap = sinon.stub().resolves(1);
    // The reminder's timer, run by hand: each entry is { fn, ms, cancelled }.
    const timers = [];
    const alerter = createStuckSubmissionAlert({
      alert,
      report,
      readNonceGap,
      signerAddress: () => SIGNER,
      now: () => clock.ms,
      schedule: (fn, ms) => {
        const timer = { fn, ms, cancelled: false };
        timers.push(timer);
        return timer;
      },
      cancel: (timer) => {
        if (timer) timer.cancelled = true;
      },
      ...overrides,
    });
    const pending = () => timers.filter((timer) => !timer.cancelled && !timer.ran);
    /** Runs the reminder timer that is due, as the clock reaching it would. */
    async function fireReminder() {
      const [timer] = pending();
      if (!timer) throw new Error("no reminder is scheduled");
      timer.ran = true;
      clock.ms += timer.ms;
      await timer.fn();
    }
    return { alerter, alert, report, readNonceGap, clock, timers, pending, fireReminder };
  }

  const titles = (alert) => alert.getCalls().map((call) => call.args[0]);

  it("alerts the first submission still not mined after the wait, by kind, with the nonce gap", async () => {
    const { alerter, alert, report } = alerterAt();

    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });

    expect(titles(alert)).to.deep.equal(["CRITICAL: Oracle submission not mined"]);
    const message = alert.firstCall.args[1];
    expect(message).to.include("submitAnswer");
    expect(message).to.include(SIGNER);
    expect(message).to.include("2 minutes");
    expect(message).to.include("1 transaction(s)");
    sinon.assert.calledOnceWithExactly(report, "submitAnswer");
    expect(alerter.isStuck()).to.equal(true);
  });

  it("sends one alert per stretch, however many submissions or jobs are stuck in it", async () => {
    const { alerter, alert, report, readNonceGap, clock } = alerterAt();

    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    for (let i = 0; i < 20; i++) {
      clock.ms += 60 * 1000;
      await alerter.noteStuck({ call: "submitBranch", waitedMs: TWO_MINUTES });
    }

    // 20 more stuck submissions over 20 minutes, inside the hour: no second alert.
    expect(alert.callCount).to.equal(1);
    expect(report.callCount).to.equal(1);
    // The nonce gap is read only for an alert that is sent.
    expect(readNonceGap.callCount).to.equal(1);
  });

  it("sends one alert for stuck submissions noted at the same moment", async () => {
    const { alerter, alert } = alerterAt();

    await Promise.all([
      alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES }),
      alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES }),
      alerter.noteStuck({ call: "submitConversationMetadata", waitedMs: TWO_MINUTES }),
    ]);

    expect(alert.callCount).to.equal(1);
  });

  // Later sends can fail before they have a hash (the same stuck nonce taken again), and then
  // nothing calls noteStuck again: the reminder runs on its own timer while the stretch is open.
  it("reminds once an hour while the stretch lasts, with no further stuck submission noted", async () => {
    const { alerter, alert, pending, fireReminder } = alerterAt();
    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });

    expect(pending().map((timer) => timer.ms)).to.deep.equal([REMIND_EVERY_MS]);
    await fireReminder();
    await fireReminder();

    expect(titles(alert)).to.deep.equal([
      "CRITICAL: Oracle submission not mined",
      "CRITICAL: Oracle submissions still not mined",
      "CRITICAL: Oracle submissions still not mined",
    ]);
    // Two stuck submissions noted; the first reminder an hour after the first, the next at two.
    expect(alert.secondCall.args[1]).to.include("2 submission(s)");
    expect(alert.secondCall.args[1]).to.include("60 minutes");
    expect(alert.thirdCall.args[1]).to.include("120 minutes");
    expect(pending(), "the next reminder is scheduled").to.have.lengthOf(1);
  });

  it("cancels the reminder when the stretch ends", async () => {
    const { alerter, alert, pending, timers } = alerterAt();
    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });

    await alerter.noteMined();

    expect(pending()).to.have.lengthOf(0);
    // A timer that fires anyway (cancelled too late) sends nothing for a stretch that ended.
    await timers[0].fn();
    expect(titles(alert)).to.deep.equal([
      "CRITICAL: Oracle submission not mined",
      "RESOLVED: Oracle submissions are being mined again",
    ]);
  });

  // The first alert waits for the nonce reads; a submission mined meanwhile ends the stretch, and
  // a CRITICAL sent after that would be the last word the operator sees.
  it("sends nothing for a stretch that ended while its alert waited for the nonce reads", async () => {
    let answerGap;
    const readNonceGap = () =>
      new Promise((resolve) => {
        answerGap = resolve;
      });
    const { alerter, alert, report } = alerterAt(1, { readNonceGap });

    const stuck = alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    await alerter.noteMined();
    answerGap(1);
    await stuck;

    expect(titles(alert)).to.deep.equal([]);
    sinon.assert.notCalled(report);
    expect(alerter.isStuck()).to.equal(false);
  });

  it("sends no reminder for a stretch that ended while the reminder waited for the nonce reads", async () => {
    let calls = 0;
    let answerGap;
    const readNonceGap = () => {
      calls += 1;
      if (calls === 1) return Promise.resolve(1);
      return new Promise((resolve) => {
        answerGap = resolve;
      });
    };
    const { alerter, alert, fireReminder } = alerterAt(1, { readNonceGap });
    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });

    const reminder = fireReminder();
    await alerter.noteMined();
    answerGap(1);
    await reminder;

    expect(titles(alert)).to.deep.equal([
      "CRITICAL: Oracle submission not mined",
      "RESOLVED: Oracle submissions are being mined again",
    ]);
  });

  it("says a refund can be claimed after an hour, not that the escrow refunds on its own", async () => {
    const { alerter, alert, fireReminder } = alerterAt();
    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    await fireReminder();

    for (const [, message] of alert.getCalls().map((call) => call.args)) {
      expect(message).to.include("can claim a refund once it is an hour old");
      expect(message).not.to.include("are refunded by the escrow");
    }
  });

  it("ends the stretch, with one notice, when a submission is mined", async () => {
    const { alerter, alert, clock } = alerterAt();
    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    clock.ms += 10 * 60 * 1000;

    await alerter.noteMined();
    await alerter.noteMined();

    expect(titles(alert)).to.deep.equal([
      "CRITICAL: Oracle submission not mined",
      "RESOLVED: Oracle submissions are being mined again",
    ]);
    expect(alert.secondCall.args[1]).to.include("10 minutes");
    expect(alerter.isStuck()).to.equal(false);
  });

  it("sends its alerts one at a time, in the order they were raised, so a notice never overtakes the alert it ends", async () => {
    // The alert channel is slow for the first alert only: its send is held open by hand.
    let release;
    const alert = sinon.stub().resolves();
    alert.onFirstCall().returns(new Promise((resolve) => (release = resolve)));
    const { alerter } = alerterAt(1_000_000, { alert });

    const stuck = alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    // Let the nonce read settle, so the first alert is on its way and not yet delivered.
    await new Promise((resolve) => setImmediate(resolve));
    expect(titles(alert)).to.deep.equal(["CRITICAL: Oracle submission not mined"]);

    const mined = alerter.noteMined();
    await new Promise((resolve) => setImmediate(resolve));
    // The notice waits for the alert before it: only one send is under way.
    expect(titles(alert)).to.deep.equal(["CRITICAL: Oracle submission not mined"]);

    release();
    await Promise.all([stuck, mined]);
    expect(titles(alert)).to.deep.equal([
      "CRITICAL: Oracle submission not mined",
      "RESOLVED: Oracle submissions are being mined again",
    ]);
  });

  it("keeps sending after an alert that failed: the next one is not held behind it", async () => {
    const alert = sinon.stub().resolves();
    alert.onFirstCall().rejects(new Error("the alert channel is down"));
    const { alerter } = alerterAt(1_000_000, { alert });

    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    await alerter.noteMined();

    expect(titles(alert)).to.deep.equal([
      "CRITICAL: Oracle submission not mined",
      "RESOLVED: Oracle submissions are being mined again",
    ]);
  });

  it("does not wait for ever on an alert that never returns: the next one goes after the send's time limit", async () => {
    const alert = sinon.stub().resolves();
    alert.onFirstCall().returns(new Promise(() => {}));
    // 20 ms stands in for the module's limit, so the test waits a real 20 ms and no longer.
    const { alerter } = alerterAt(1_000_000, { alert, sendTimeoutMs: 20 });

    void alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    await new Promise((resolve) => setImmediate(resolve));
    await alerter.noteMined();

    expect(titles(alert)).to.deep.equal([
      "CRITICAL: Oracle submission not mined",
      "RESOLVED: Oracle submissions are being mined again",
    ]);
  });

  it("says when its ending notice comes: with the oracle's next mined submission, not with the replacement itself", async () => {
    const { alerter, alert } = alerterAt();

    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });

    const message = alert.firstCall.args[1];
    expect(message).to.include("replaced at the same nonce with a higher fee");
    expect(message).to.include("ends with the next submission the oracle has mined");
  });

  it("starts a new stretch, with a new alert, after one ended", async () => {
    const { alerter, alert } = alerterAt();
    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    await alerter.noteMined();

    await alerter.noteStuck({ call: "submitBranch", waitedMs: TWO_MINUTES });

    expect(titles(alert)).to.deep.equal([
      "CRITICAL: Oracle submission not mined",
      "RESOLVED: Oracle submissions are being mined again",
      "CRITICAL: Oracle submission not mined",
    ]);
  });

  it("says nothing when a submission is mined outside a stretch", async () => {
    const { alerter, alert } = alerterAt();

    await alerter.noteMined();

    sinon.assert.notCalled(alert);
  });

  describe("the nonce gap", () => {
    // Some providers do not count transactions waiting in the pool in "pending", so a gap of 0
    // says nothing either way.
    it("calls a gap of 0 inconclusive, never a dropped transaction", async () => {
      const { alerter, alert } = alerterAt(1, { readNonceGap: sinon.stub().resolves(0) });

      await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });

      const message = alert.firstCall.args[1];
      expect(message).to.include("inconclusive");
      expect(message).not.to.include("dropped");
    });

    for (const [name, readNonceGap] of [
      ["fails", sinon.stub().rejects(new Error("https://rpc.example/v2/SECRETKEY refused"))],
      ["gives a negative gap", sinon.stub().resolves(-2)],
      ["gives no number", sinon.stub().resolves("lots")],
      ["never answers", () => new Promise(() => {})],
    ]) {
      it(`is left out, and the alert still sent, when its read ${name}`, async () => {
        const { alerter, alert } = alerterAt(1, { readNonceGap, nonceReadTimeoutMs: 10 });

        await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });

        expect(alert.callCount).to.equal(1);
        const message = alert.firstCall.args[1];
        expect(message).to.include("could not be read");
        expect(message).not.to.include("rpc.example");
        expect(message).not.to.include("SECRETKEY");
      });
    }
  });

  it("names an unknown call as unknown, never the text it was given", async () => {
    const { alerter, alert, report } = alerterAt();

    await alerter.noteStuck({ call: "https://rpc.example/key", waitedMs: TWO_MINUTES });

    expect(alert.firstCall.args[1]).not.to.include("rpc.example");
    expect(alert.firstCall.args[1]).to.include("unknown");
    sinon.assert.calledOnceWithExactly(report, "unknown");
  });

  it("never throws or rejects when the alert or the report fails", async () => {
    const logged = sinon.stub(console, "error");
    try {
      const { alerter } = alerterAt(1, {
        alert: sinon.stub().rejects(new Error("slack down")),
        report: sinon.stub().throws(new Error("sentry down")),
      });

      await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
      await alerter.noteMined();
    } finally {
      logged.restore();
    }
  });
});
