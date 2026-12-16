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
    const alerter = createStuckSubmissionAlert({
      alert,
      report,
      readNonceGap,
      signerAddress: () => SIGNER,
      now: () => clock.ms,
      ...overrides,
    });
    return { alerter, alert, report, readNonceGap, clock };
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

  it("reminds once an hour while the stretch lasts", async () => {
    const { alerter, alert, clock } = alerterAt();
    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });

    clock.ms += REMIND_EVERY_MS - 1;
    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    expect(alert.callCount, "inside the hour").to.equal(1);

    clock.ms += 1;
    await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });
    expect(titles(alert)).to.deep.equal([
      "CRITICAL: Oracle submission not mined",
      "CRITICAL: Oracle submissions still not mined",
    ]);
    // Three stuck submissions noted, over the hour since the first.
    expect(alert.secondCall.args[1]).to.include("3 submission(s)");
    expect(alert.secondCall.args[1]).to.include("60 minutes");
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
    it("says no transaction is waiting when pending equals latest", async () => {
      const { alerter, alert } = alerterAt(1, { readNonceGap: sinon.stub().resolves(0) });

      await alerter.noteStuck({ call: "submitAnswer", waitedMs: TWO_MINUTES });

      expect(alert.firstCall.args[1]).to.include("no transaction from this signer waiting");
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
