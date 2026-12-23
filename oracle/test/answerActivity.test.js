const { expect } = require("chai");
const proxyquire = require("proxyquire").noCallThru();
const sinon = require("sinon");

// Oracle-side `daily_activity` telemetry.
//
// Two traps pinned here, both of which would otherwise compile, run, and be silently wrong:
//
//   1. THE DATABASE. `runtime.db` is plugin-sql's, pointed at the isolated `oracle_agent`; the
//      Brain's `ctx.db` is the shared `senseai` DB where `daily_activity` lives. Writing through
//      the former succeeds and lands where core's daily summary never reads.
//
//   2. THE SEED. `content_hash` derives from `contentSeed` alone, so an unprefixed seed can
//      collide with a Social row and be silently discarded by `onConflictDoNothing`. The agent
//      contract counts message ids from the start, so a seed that does not name the chain and the
//      agent collides the same way with a row of the agent it replaced.
//
// Best-effort is a hard requirement, not a nicety: this runs on a paid, immutable answer path.

const AGENT = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const OTHER_AGENT = "0x2222222222222222222222222222222222222222";
const DEPLOYMENT = { chainId: 84532n, agentAddress: AGENT };
const SEED_SCOPE = `oracle:84532:${AGENT.toLowerCase()}`;

function load({ handles = undefined, recordActivity } = {}) {
  const calls = [];
  const impl =
    recordActivity ||
    (async (ctx, args) => {
      calls.push({ ctx, args });
    });

  const mod = proxyquire("../src/answerActivity", {
    "./brainContext": {
      getHandles: async () =>
        handles === undefined
          ? { brain: { recordActivity: impl }, ctx: { db: "SHARED_SENSEAI_DB" } }
          : handles,
    },
  });

  return { mod, calls };
}

describe("answerActivity — oracle daily_activity writer", () => {
  it("writes through the BRAIN's ctx, never the agent runtime's db", async () => {
    // TRAP 1. plugin-sql points runtime.db at `oracle_agent`; daily_activity is in the shared
    // `senseai` DB. Asserting the exact ctx object is what pins which database is written to.
    const { mod, calls } = load();

    await mod.recordAnswerActivity({ ...DEPLOYMENT, answerMessageId: 457n, kind: "answer" });

    expect(calls).to.have.lengthOf(1);
    expect(calls[0].ctx, "must be the Brain's shared-cache ctx").to.deep.equal({
      db: "SHARED_SENSEAI_DB",
    });
  });

  it("prefixes the content seed with `oracle:` so it cannot collide with a Social row", async () => {
    // TRAP 2. The hash is computed from the seed alone, so an unprefixed seed that happens to
    // match a Social one is silently swallowed by onConflictDoNothing.
    const { mod, calls } = load();

    await mod.recordAnswerActivity({ ...DEPLOYMENT, answerMessageId: 457n, kind: "answer" });

    expect(calls[0].args.contentSeed).to.equal(`${SEED_SCOPE}:answer:457`);
  });

  it("puts the KIND in the seed, so a retry that finally succeeds is not deduped away", async () => {
    // A prompt can be recorded as failed and then, after handleAndRecord retries it, succeed.
    // With the answerMessageId alone as the seed both rows hash identically and the SECOND one —
    // the successful answer — is silently dropped by onConflictDoNothing, leaving a permanent
    // "failed" for a prompt that was in fact answered.
    //
    // Including the kind mirrors core, whose seeds already carry it
    // (`twitter:<user>:broadcast:<text>`), so this is the established shape rather than a
    // divergence. Retrying the SAME outcome still dedups, which is what we want: one failure per
    // answer, not one per attempt.
    const { mod, calls } = load();

    await mod.recordAnswerActivity({ ...DEPLOYMENT, answerMessageId: 457n, kind: "answer_failed" });
    await mod.recordAnswerActivity({ ...DEPLOYMENT, answerMessageId: 457n, kind: "answer" });

    expect(calls.map((c) => c.args.contentSeed)).to.deep.equal([
      `${SEED_SCOPE}:answer_failed:457`,
      `${SEED_SCOPE}:answer:457`,
    ]);
  });

  describe("the seed names the deployment the answer belongs to", () => {
    async function seedOf(deployment) {
      const { mod, calls } = load();
      await mod.recordAnswerActivity({ ...deployment, answerMessageId: 457n, kind: "answer" });
      expect(calls).to.have.lengthOf(1);
      return calls[0].args.contentSeed;
    }

    it("gives the same answer id on two agents two different seeds", async () => {
      const first = await seedOf({ chainId: 84532n, agentAddress: AGENT });
      const second = await seedOf({ chainId: 84532n, agentAddress: OTHER_AGENT });

      expect(first).to.not.equal(second);
    });

    it("gives the same answer id on two chains two different seeds", async () => {
      const first = await seedOf({ chainId: 84532n, agentAddress: AGENT });
      const second = await seedOf({ chainId: 8453n, agentAddress: AGENT });

      expect(first).to.not.equal(second);
    });

    it("gives the same answer on the same agent the same seed every time", async () => {
      expect(await seedOf(DEPLOYMENT)).to.equal(await seedOf(DEPLOYMENT));
    });

    it("reads the address without regard to case, and the chain id whatever its type", async () => {
      const seed = await seedOf(DEPLOYMENT);

      expect(await seedOf({ chainId: 84532, agentAddress: AGENT.toLowerCase() })).to.equal(seed);
      expect(await seedOf({ chainId: "84532", agentAddress: AGENT })).to.equal(seed);
    });

    const unusable = [
      ["no chain id", { agentAddress: AGENT }, "chain id"],
      ["a chain id of zero", { chainId: 0n, agentAddress: AGENT }, "chain id"],
      ["a malformed chain id", { chainId: "0x14a34", agentAddress: AGENT }, "chain id"],
      ["no agent address", { chainId: 84532n }, "agent address"],
      ["a malformed agent address", { chainId: 84532n, agentAddress: "0xAgent" }, "agent address"],
      ["neither", {}, "chain id and agent address"],
    ];
    for (const [name, deployment, missing] of unusable) {
      it(`records nothing with ${name}, and warns what is missing without its value`, async () => {
        const { mod, calls } = load();
        const warn = sinon.stub(console, "warn");
        try {
          await mod.recordAnswerActivity({ ...deployment, answerMessageId: 457n, kind: "answer" });

          expect(calls, "no row under a seed deployments could share").to.have.lengthOf(0);
          expect(warn.callCount).to.equal(1);
          const line = warn.firstCall.args.join(" ");
          expect(line).to.include(`Not recording answer: no usable ${missing}.`);
          for (const value of Object.values(deployment)) {
            expect(line).to.not.include(String(value));
          }
        } finally {
          warn.restore();
        }
      });
    }
  });

  it("records platform `oracle` and the caller's kind", async () => {
    const { mod, calls } = load();

    await mod.recordAnswerActivity({ ...DEPLOYMENT, answerMessageId: 1n, kind: "answer_failed" });

    expect(calls[0].args.platform).to.equal("oracle");
    expect(calls[0].args.kind).to.equal("answer_failed");
  });

  it("carries the wallet as targetId and the conversation in metadata", async () => {
    const { mod, calls } = load();

    await mod.recordAnswerActivity({
      ...DEPLOYMENT,
      answerMessageId: 457n,
      kind: "answer",
      userWallet: "0xUser",
      conversationId: 123n,
      promptMessageId: 456n,
    });

    expect(calls[0].args.targetId).to.equal("0xUser");
    expect(calls[0].args.metadata).to.deep.equal({
      conversationId: "123",
      promptMessageId: "456",
    });
  });

  it("NEVER throws when the write fails — the answer path is already paid for", async () => {
    // recordActivity is best-effort by the Brain's own contract, but this body must not depend
    // on that: a future change there cannot be allowed to fail a charged prompt from here.
    const { mod } = load({
      recordActivity: async () => {
        throw new Error("connection refused");
      },
    });

    let threw = null;
    try {
      await mod.recordAnswerActivity({ ...DEPLOYMENT, answerMessageId: 1n, kind: "answer" });
    } catch (error) {
      threw = error;
    }

    expect(threw, "telemetry must never surface on the answer path").to.equal(null);
  });

  it("no-ops when the Brain is unconfigured, rather than throwing", async () => {
    // localnet / e2e runs have no Brain at all. getHandles returns null there.
    const { mod } = load({ handles: null });

    let threw = null;
    try {
      await mod.recordAnswerActivity({ ...DEPLOYMENT, answerMessageId: 1n, kind: "answer" });
    } catch (error) {
      threw = error;
    }

    expect(threw).to.equal(null);
  });

  it("rejects a kind the Brain's categoriser does not bucket", async () => {
    // The Brain routes an unrecognised oracle kind to `unknown`, which surfaces in Slack as
    // noise. Catching a typo here is cheaper than discovering it in a daily summary — and the
    // guarantee is opt-in on this body, since RecordActivityArgs.kind is `string`
    // (CU-86d412qun would make it a compile error instead).
    const { mod, calls } = load();

    await mod.recordAnswerActivity({ ...DEPLOYMENT, answerMessageId: 1n, kind: "answr" });

    expect(calls, "a mistyped kind must not reach the ledger").to.have.lengthOf(0);
  });
});
