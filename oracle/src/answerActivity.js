const { getHandles: getBrainHandles } = require("./brainContext");
const { errorKind } = require("./errorDescription");

/**
 * Oracle-side `senseai.daily_activity` telemetry.
 *
 * A module rather than two inline calls because an answer reaches the chain from two places —
 * `handlePrompt` and `handleRegeneration` — and a regeneration is billed identically, since
 * `submitAnswer` finalises the escrow in the same transaction either way.
 *
 * A row is keyed by its seed, `oracle:<chain id>:<agent address, lower case>:<kind>:<answer id>`,
 * and a second row with a seed already in the table is not written. The agent contract counts
 * message ids from the start, so the chain and the agent are in the seed: without them an answer
 * of a newly deployed agent has the seed of the old agent's answer with that id. Rows written
 * before the seed named the deployment keep theirs, `oracle:<kind>:<answer id>`; nothing reads a
 * seed back, so they need no migration.
 *
 * A row skipped as a duplicate is not logged: the Brain's `recordActivity` resolves to nothing
 * whether it wrote the row, skipped it, or failed (which it logs itself).
 */

/**
 * Kinds the Brain's categoriser buckets for this platform; anything else routes to `unknown` and
 * surfaces in the Slack summary as noise. The Brain exports `OracleActivityKind` for this, but
 * `RecordActivityArgs.kind` is `string`, so the annotation is opt-in and this check is the actual
 * enforcement (CU-86d412qun would make it a compile error).
 *
 * `answer_degraded` is not emitted yet: `isBillable` never leaves the plugin, so the host cannot
 * observe it. Tracked on CU-86d40gvmx.
 */
const ORACLE_KINDS = new Set(["answer", "answer_degraded", "answer_failed"]);

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const CHAIN_ID = /^[1-9][0-9]*$/;

/** What is missing or malformed in a deployment, by name only; empty when it can key a row. */
function unusableParts({ chainId, agentAddress }) {
  const parts = [];
  if (!CHAIN_ID.test(String(chainId))) parts.push("chain id");
  if (typeof agentAddress !== "string" || !ADDRESS.test(agentAddress)) parts.push("agent address");

  return parts;
}

/**
 * Record one answer outcome. Best-effort: never throws, because the escrow has already settled by
 * the time this runs and a telemetry failure must not become the user's problem.
 *
 * @param {object} args
 * @param {bigint|string|number} args.chainId the chain the answer was given on
 * @param {string} args.agentAddress the agent contract the answer belongs to
 * @param {bigint|string|number} args.answerMessageId unique within that agent only
 * @param {"answer"|"answer_degraded"|"answer_failed"} args.kind
 * @param {string} [args.userWallet]
 * @param {bigint|string|number} [args.conversationId]
 * @param {bigint|string|number} [args.promptMessageId]
 */
async function recordAnswerActivity({
  chainId,
  agentAddress,
  answerMessageId,
  kind,
  userWallet,
  conversationId,
  promptMessageId,
}) {
  try {
    if (!ORACLE_KINDS.has(kind)) {
      console.warn(`[AnswerActivity] Refusing to record unrecognised kind "${kind}".`);

      return;
    }

    // No timeout here on purpose: the bound lives in brainContext's pool, which sets
    // connectionTimeoutMillis, query_timeout and statement_timeout to 3s. A second timeout here
    // would be a duplicate bound free to drift from it.
    const handles = await getBrainHandles();
    // No Brain configured (localnet / e2e) — not an error.
    if (!handles?.brain?.recordActivity || !handles?.ctx) return;

    // Never a seed that two deployments could share.
    const unusable = unusableParts({ chainId, agentAddress });
    if (unusable.length > 0) {
      console.warn(`[AnswerActivity] Not recording ${kind}: no usable ${unusable.join(" and ")}.`);

      return;
    }

    await handles.brain.recordActivity(handles.ctx, {
      platform: "oracle",
      kind,
      // `content_hash` is derived from the seed ALONE — platform and kind are not folded in — so
      // the seed carries everything that tells two rows apart. The `oracle:` prefix stops a
      // collision with a Social row being silently discarded by `onConflictDoNothing`; the chain
      // and the agent stop one with another deployment's answer of the same id. The kind is
      // included because a retried prompt can record `answer_failed` and later `answer`, and
      // without it the success would dedup away against the failure.
      contentSeed: `oracle:${String(chainId)}:${agentAddress.toLowerCase()}:${kind}:${String(answerMessageId)}`,
      targetId: userWallet ?? null,
      metadata: {
        conversationId: conversationId == null ? null : String(conversationId),
        promptMessageId: promptMessageId == null ? null : String(promptMessageId),
      },
    });
  } catch (error) {
    // The kind only: a database error's message can quote the row it refused, and the row
    // holds the user's wallet.
    console.warn(
      `[AnswerActivity] Failed to record ${kind} for ${String(answerMessageId)} (${errorKind(error)}).`,
    );
  }
}

module.exports = { recordAnswerActivity, ORACLE_KINDS };
