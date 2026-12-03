"use strict";

/**
 * Where the oracle keeps its chain cursor, its failed-job queue, and the position of the metadata
 * update it applied last for each conversation.
 *
 * One interface, two backends:
 *  - Postgres (`createPostgresStateStore`) — the oracle's own `oracle_agent` database. Survives a
 *    restart and a storage-wiping deploy, which the files never did (tokenized-ai-agent #114).
 *  - files (`createFileStateStore`) — what the oracle always did; used where no Postgres is
 *    configured (localnet, e2e).
 *
 * Both behave the same; `test/oracleStateStore.test.js` runs one suite against each.
 *
 *   loadCursor()                         → block number, or null when nothing is stored
 *   advanceCursor(block)                 → true if stored; false if it would have moved backwards
 *   rewindCursor(block)                  → the ONLY way to lower the cursor (chain reorg)
 *   enqueueFailedJob({...})              → true if queued; false if that event is already there
 *   claimDueJobs({ limit, leaseMs })     → due pending jobs, each leased for `leaseMs`
 *   completeJob(id)                      → the retry worked: forget the (pending) job, and give
 *                                          back its error text as it was then, or null
 *   rescheduleJob(id, { delayMs, error }) → the retry failed: count it, try again later
 *   exhaustJob(id, { error })            → out of attempts: keep the row, never hand it out again
 *                                          (only requeueForRerun changes an exhausted job afterwards)
 *   requeueForRerun({...})               → an operator asks for an event to be run again
 *                                          (scripts/rerun-dropped-request.js): "queued" (no row:
 *                                          one is added, due now), "requeued" (an exhausted job
 *                                          is waiting again, due now, attempts cleared) or
 *                                          "already-queued" (a waiting job is marked and keeps
 *                                          its schedule and attempts); one statement on
 *                                          Postgres. The row is marked in each case (isRerunJob,
 *                                          its error replaced by the mark) until it is done or
 *                                          exhausted again. With `branchNotSubmitted` (a branch
 *                                          only) the mark is BRANCH_ASSERTED_MARK
 *   listExhaustedJobs()                  → the jobs given up on, for whoever follows them up
 *   countFailedJobs()                    → { pending, exhausted }
 *   lastMetadataUpdate(conversationId)   → { blockNumber, logIndex } of the newest metadata update
 *                                          applied for that conversation, or null
 *   recordMetadataUpdate({ conversationId, blockNumber, logIndex })
 *                                        → true if stored; false if that or a newer position is
 *                                          already there (it never moves back)
 *
 * Time comes from the injected `now()` (the oracle's clock), not the database's, so both
 * backends agree and tests can move it.
 */

const crypto = require("node:crypto");
const { describeError } = require("../errorDescription");
const fs = require("node:fs/promises");
const { and, asc, eq, inArray, lte, sql } = require("drizzle-orm");

const { oracleCursorTable, oracleFailedJobTable, oracleMetadataUpdateTable } = require("./schema");

const ADDRESS_PATTERN = /^0x[0-9a-f]{40}$/;
const TX_HASH_PATTERN = /^0x[0-9a-f]{64}$/;
const DECIMAL_PATTERN = /^(0|[1-9][0-9]*)$/;

/** A block number as a safe non-negative integer; BigInt (ethers) and numeric strings accepted. */
function toBlockNumber(value, what) {
  const n = typeof value === "bigint" || typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || value === "") {
    throw new TypeError(
      `${what}: expected a non-negative integer block number, got ${String(value)}`,
    );
  }
  return n;
}

function normalizeAddress(value) {
  const address = typeof value === "string" ? value.toLowerCase() : "";
  if (!ADDRESS_PATTERN.test(address)) {
    throw new TypeError(`oracle state store: "${String(value)}" is not a contract address`);
  }
  return address;
}

/** Validate and normalise what identifies a failed event. Throws TypeError on anything else. */
function normalizeJob(job) {
  const transactionHash =
    typeof job?.transactionHash === "string" ? job.transactionHash.toLowerCase() : "";
  if (!TX_HASH_PATTERN.test(transactionHash)) {
    throw new TypeError(
      `enqueueFailedJob: "${String(job?.transactionHash)}" is not a transaction hash`,
    );
  }
  if (!Number.isSafeInteger(job.logIndex) || job.logIndex < 0) {
    throw new TypeError(
      `enqueueFailedJob: log index must be a non-negative integer, got ${String(job.logIndex)}`,
    );
  }
  if (typeof job.eventName !== "string" || job.eventName.length === 0) {
    throw new TypeError("enqueueFailedJob: event name is required");
  }
  const delayMs = job.delayMs ?? 0;
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new TypeError(
      `enqueueFailedJob: delay must be a non-negative number, got ${String(job.delayMs)}`,
    );
  }
  return {
    transactionHash,
    logIndex: job.logIndex,
    eventName: job.eventName,
    blockNumber: toBlockNumber(job.blockNumber, "enqueueFailedJob"),
    delayMs,
  };
}

/** A conversation id (a uint256) in its decimal form, from a bigint, a safe integer or a string. */
function toConversationId(value, what) {
  let text;
  if (typeof value === "bigint" && value >= 0n) text = value.toString();
  else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    text = String(value);
  } else if (typeof value === "string") text = value;
  if (text === undefined || !DECIMAL_PATTERN.test(text)) {
    throw new TypeError(`${what}: expected a conversation id, got ${String(value)}`);
  }
  return text;
}

/** Validate a metadata update's conversation and position. Throws TypeError on anything else. */
function normalizeMetadataUpdate(update) {
  const logIndex = update?.logIndex;
  if (!Number.isSafeInteger(logIndex) || logIndex < 0) {
    throw new TypeError(
      `recordMetadataUpdate: log index must be a non-negative integer, got ${String(logIndex)}`,
    );
  }
  return {
    conversationId: toConversationId(update?.conversationId, "recordMetadataUpdate"),
    blockNumber: toBlockNumber(update?.blockNumber, "recordMetadataUpdate"),
    logIndex,
  };
}

/** Is position `a` after position `b`? Block number first, then log index. */
function isLaterPosition(a, b) {
  return (
    a.blockNumber > b.blockNumber || (a.blockNumber === b.blockNumber && a.logIndex > b.logIndex)
  );
}

function errorText(error) {
  if (error === undefined || error === null) return null;
  // Bounded: an RPC or storage error can carry a whole response body.
  // Described: this is kept in the database, and a provider error's message has the address
  // of the request in it.
  const text = describeError(error).slice(0, 2000);
  // An error's own text never reads as the re-run mark below.
  return text.startsWith(RERUN_MARK) ? `error: ${text}` : text;
}

/**
 * The start of `last_error` on a row an operator queued to run again (requeueForRerun, or the
 * runbook's SQL fallback). It stays through a failed attempt, before that attempt's error, and
 * is how the oracle knows to tell the operator the request was handled. No other row starts
 * with it: errorText never writes it. No schema change.
 */
const RERUN_MARK = "[rerun requested]";

/**
 * The start of `last_error` on a branch row queued to run again with the operator's word that it
 * was never submitted (the script's --branch-not-submitted, for a branch whose range is too long
 * for the oracle to look up). It starts with RERUN_MARK, so the row is a re-run as well; it stays
 * through a failed attempt, as the mark does, and the oracle reads no chain for such a row.
 */
const BRANCH_ASSERTED_MARK = `${RERUN_MARK}[branch not submitted]`;

/** The mark a row's error text starts with, the longer one first; null for none. */
function markOf(lastError) {
  if (typeof lastError !== "string") return null;
  if (lastError.startsWith(BRANCH_ASSERTED_MARK)) return BRANCH_ASSERTED_MARK;
  return lastError.startsWith(RERUN_MARK) ? RERUN_MARK : null;
}

/** Was this branch row queued to run again with the operator's word it was never submitted? */
function isBranchAsserted(job) {
  return markOf(job?.lastError) === BRANCH_ASSERTED_MARK;
}

/** Was this claimed job queued by an operator to run again? */
function isRerunJob(job) {
  return typeof job?.lastError === "string" && job.lastError.startsWith(RERUN_MARK);
}

/**
 * Was this claimed job queued to run again and not attempted since? Its error is the bare mark:
 * a failed attempt writes its error after the mark.
 */
function isUnattemptedRerun(job) {
  return job?.lastError === RERUN_MARK || job?.lastError === BRANCH_ASSERTED_MARK;
}

/**
 * The mark requeueForRerun writes: BRANCH_ASSERTED_MARK when the operator gives their word that a
 * branch was never submitted (`branchNotSubmitted`, for a BranchRequested only), else RERUN_MARK.
 */
function rerunMarkFor(job) {
  if (job?.branchNotSubmitted !== true) return RERUN_MARK;
  if (job.eventName !== "BranchRequested") {
    throw new TypeError("requeueForRerun: branchNotSubmitted is for a BranchRequested only");
  }
  return BRANCH_ASSERTED_MARK;
}

/** The error text a failed attempt leaves, keeping the re-run mark of a row that had it. */
function failedAttemptText(previous, error) {
  const text = errorText(error);
  const mark = markOf(previous);
  if (mark === null) return text;
  return text === null ? mark : `${mark} ${text}`;
}

function byChainOrder(a, b) {
  return a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;
}

/**
 * @param {{ db: object, chainId: number|bigint, contractAddress: string, now?: () => Date }} options
 *   `db` is a Drizzle Postgres database (node-postgres in production, PGlite in tests).
 */
function createPostgresStateStore({ db, chainId, contractAddress, now = () => new Date() }) {
  const chain = Number(chainId);
  if (!Number.isSafeInteger(chain) || chain <= 0) {
    throw new TypeError(`oracle state store: "${String(chainId)}" is not a chain id`);
  }
  const address = normalizeAddress(contractAddress);

  const cursors = oracleCursorTable;
  const jobs = oracleFailedJobTable;
  const thisCursor = and(eq(cursors.chainId, chain), eq(cursors.contractAddress, address));
  const theseJobs = and(eq(jobs.chainId, chain), eq(jobs.contractAddress, address));
  const updates = oracleMetadataUpdateTable;
  const theseUpdates = and(eq(updates.chainId, chain), eq(updates.contractAddress, address));

  async function writeCursor(block, { allowBackwards }) {
    const rows = await db
      .insert(cursors)
      .values({
        chainId: chain,
        contractAddress: address,
        lastProcessedBlock: block,
        updatedAt: now(),
      })
      .onConflictDoUpdate({
        target: [cursors.chainId, cursors.contractAddress],
        set: { lastProcessedBlock: block, updatedAt: now() },
        // The guard is in the statement itself, so two writers cannot race it backwards.
        setWhere: allowBackwards ? undefined : sql`${cursors.lastProcessedBlock} <= ${block}`,
      })
      .returning({ lastProcessedBlock: cursors.lastProcessedBlock });
    // No row back means the WHERE refused the update: the stored cursor is already ahead.
    return rows.length > 0;
  }

  return {
    backend: "postgres",

    async loadCursor() {
      const rows = await db
        .select({ lastProcessedBlock: cursors.lastProcessedBlock })
        .from(cursors)
        .where(thisCursor)
        .limit(1);
      return rows.length > 0 ? Number(rows[0].lastProcessedBlock) : null;
    },

    async advanceCursor(block) {
      return writeCursor(toBlockNumber(block, "advanceCursor"), { allowBackwards: false });
    },

    async rewindCursor(block) {
      await writeCursor(toBlockNumber(block, "rewindCursor"), { allowBackwards: true });
    },

    async enqueueFailedJob(job) {
      const j = normalizeJob(job);
      const at = now();
      const rows = await db
        .insert(jobs)
        .values({
          chainId: chain,
          contractAddress: address,
          transactionHash: j.transactionHash,
          logIndex: j.logIndex,
          eventName: j.eventName,
          blockNumber: j.blockNumber,
          nextAttemptAt: new Date(at.getTime() + j.delayMs),
          createdAt: at,
          updatedAt: at,
        })
        .onConflictDoNothing({
          target: [jobs.chainId, jobs.contractAddress, jobs.transactionHash, jobs.logIndex],
        })
        .returning({ id: jobs.id });
      return rows.length > 0;
    },

    async claimDueJobs({ limit, leaseMs }) {
      const at = now();
      // One statement: pick due rows nobody else holds (SKIP LOCKED) and push their next attempt
      // out by the lease, so a second oracle — or this one's next tick — cannot take them too.
      const due = db
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(theseJobs, eq(jobs.status, "pending"), lte(jobs.nextAttemptAt, at)))
        .orderBy(asc(jobs.nextAttemptAt))
        .limit(limit)
        .for("update", { skipLocked: true });
      const rows = await db
        .update(jobs)
        .set({ nextAttemptAt: new Date(at.getTime() + leaseMs), updatedAt: at })
        .where(inArray(jobs.id, due))
        .returning({
          id: jobs.id,
          transactionHash: jobs.transactionHash,
          logIndex: jobs.logIndex,
          eventName: jobs.eventName,
          blockNumber: jobs.blockNumber,
          attempts: jobs.attempts,
          lastError: jobs.lastError,
        });
      return rows
        .map((row) => ({ ...row, blockNumber: Number(row.blockNumber) }))
        .sort(byChainOrder);
    },

    async completeJob(id) {
      // Pending only: an exhausted job is a record someone has to follow up, and a stray
      // completion must not be able to erase it. Gives back the removed row's error text as it
      // was when removed (a re-run mark made during the retry included), or null.
      const rows = await db
        .delete(jobs)
        .where(and(theseJobs, eq(jobs.id, id), eq(jobs.status, "pending")))
        .returning({ lastError: jobs.lastError });
      return rows[0]?.lastError ?? null;
    },

    async rescheduleJob(id, { delayMs, error }) {
      const at = now();
      await db
        .update(jobs)
        .set({
          attempts: sql`${jobs.attempts} + 1`,
          nextAttemptAt: new Date(at.getTime() + delayMs),
          // The condition is in the statement, so the mark it reads is the row's own. The texts
          // it chooses between are made here: each keeps its mark and carries this attempt's error.
          lastError: sql`case when left(${jobs.lastError}, ${BRANCH_ASSERTED_MARK.length}) = ${BRANCH_ASSERTED_MARK} then ${failedAttemptText(BRANCH_ASSERTED_MARK, error)} when left(${jobs.lastError}, ${RERUN_MARK.length}) = ${RERUN_MARK} then ${failedAttemptText(RERUN_MARK, error)} else ${errorText(error)} end`,
          updatedAt: at,
        })
        .where(and(theseJobs, eq(jobs.id, id), eq(jobs.status, "pending")));
    },

    async exhaustJob(id, { error }) {
      await db
        .update(jobs)
        .set({
          status: "exhausted",
          attempts: sql`${jobs.attempts} + 1`,
          lastError: errorText(error),
          updatedAt: now(),
        })
        .where(and(theseJobs, eq(jobs.id, id), eq(jobs.status, "pending")));
    },

    async requeueForRerun(job) {
      const j = normalizeJob({ ...job, delayMs: 0 });
      const mark = rerunMarkFor(job);
      const at = now();
      // One statement: a new row is added, a row given up on is put back, and a row still
      // waiting is marked and keeps its schedule and attempts (a row being retried right now
      // must not be handed out a second time). xmax is 0 on a row this statement inserted; the
      // subquery reads the row as it was before this statement, which cannot see its own change.
      const exhausted = sql`${jobs.status} = 'exhausted'`;
      const rows = await db
        .insert(jobs)
        .values({
          chainId: chain,
          contractAddress: address,
          transactionHash: j.transactionHash,
          logIndex: j.logIndex,
          eventName: j.eventName,
          blockNumber: j.blockNumber,
          nextAttemptAt: at,
          lastError: mark,
          createdAt: at,
          updatedAt: at,
        })
        .onConflictDoUpdate({
          target: [jobs.chainId, jobs.contractAddress, jobs.transactionHash, jobs.logIndex],
          set: {
            status: "pending",
            attempts: sql`case when ${exhausted} then 0 else ${jobs.attempts} end`,
            nextAttemptAt: sql`case when ${exhausted} then ${at} else ${jobs.nextAttemptAt} end`,
            lastError: mark,
            eventName: j.eventName,
            blockNumber: j.blockNumber,
            updatedAt: at,
          },
        })
        .returning({
          inserted: sql`(xmax = 0)`,
          was: sql`(select prior.status from ${jobs} as prior where prior.id = ${jobs.id})`,
        });
      if (rows[0]?.inserted === true) return "queued";
      return rows[0]?.was === "exhausted" ? "requeued" : "already-queued";
    },

    async listExhaustedJobs() {
      const rows = await db
        .select({
          id: jobs.id,
          transactionHash: jobs.transactionHash,
          logIndex: jobs.logIndex,
          eventName: jobs.eventName,
          blockNumber: jobs.blockNumber,
          attempts: jobs.attempts,
          lastError: jobs.lastError,
        })
        .from(jobs)
        .where(and(theseJobs, eq(jobs.status, "exhausted")));
      return rows
        .map((row) => ({ ...row, blockNumber: Number(row.blockNumber) }))
        .sort(byChainOrder);
    },

    async countFailedJobs() {
      const rows = await db
        .select({ status: jobs.status, n: sql`count(*)::int` })
        .from(jobs)
        .where(theseJobs)
        .groupBy(jobs.status);
      const counts = { pending: 0, exhausted: 0 };
      for (const row of rows) counts[row.status] = Number(row.n);
      return counts;
    },

    async lastMetadataUpdate(conversationId) {
      const id = toConversationId(conversationId, "lastMetadataUpdate");
      const rows = await db
        .select({ blockNumber: updates.blockNumber, logIndex: updates.logIndex })
        .from(updates)
        .where(and(theseUpdates, eq(updates.conversationId, id)))
        .limit(1);
      return rows.length > 0
        ? { blockNumber: Number(rows[0].blockNumber), logIndex: Number(rows[0].logIndex) }
        : null;
    },

    async recordMetadataUpdate(update) {
      const u = normalizeMetadataUpdate(update);
      const at = now();
      const rows = await db
        .insert(updates)
        .values({
          chainId: chain,
          contractAddress: address,
          conversationId: u.conversationId,
          blockNumber: u.blockNumber,
          logIndex: u.logIndex,
          updatedAt: at,
        })
        .onConflictDoUpdate({
          target: [updates.chainId, updates.contractAddress, updates.conversationId],
          set: { blockNumber: u.blockNumber, logIndex: u.logIndex, updatedAt: at },
          // The guard is in the statement itself, so two writers cannot race it backwards.
          setWhere: sql`(${updates.blockNumber}, ${updates.logIndex}) < (${u.blockNumber}, ${u.logIndex})`,
        })
        .returning({ blockNumber: updates.blockNumber });
      // No row back means the WHERE refused the update: the stored position is the same or later.
      return rows.length > 0;
    },
  };
}

/**
 * The file backend. One oracle process, one contract: the files carry no chain or contract.
 *
 * `metadataPath` holds the metadata positions; without it they are kept in memory only.
 *
 * @param {{ statePath: string, jobsPath: string, metadataPath?: string, now?: () => Date }} options
 */
function createFileStateStore({ statePath, jobsPath, metadataPath, now = () => new Date() }) {
  // Every job operation is read-modify-write on one file, so they run one at a time.
  let tail = Promise.resolve();
  function exclusive(task) {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  }

  async function readJson(file) {
    try {
      return JSON.parse(await fs.readFile(file, "utf-8"));
    } catch {
      // Absent, empty or half-written: the same as nothing stored. The files only exist once
      // there is something to store, so "missing" is the normal state of a healthy oracle.
      return null;
    }
  }

  async function readJobs() {
    const parsed = await readJson(jobsPath);
    if (!Array.isArray(parsed)) return [];
    // Entries written by an older oracle version have a different shape; they cannot be claimed.
    return parsed.filter(
      (job) => typeof job?.id === "string" && typeof job.transactionHash === "string",
    );
  }

  // As readJobs, but a file that exists and cannot be parsed is an error, not an empty list: a
  // write after it would lose every job in it. Used by requeueForRerun.
  async function readJobsOrRefuse() {
    let text;
    try {
      text = await fs.readFile(jobsPath, "utf-8");
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
    if (text.trim() === "") return [];
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("The failed-jobs file cannot be parsed; nothing was written to it.");
    }
    if (!Array.isArray(parsed)) {
      throw new Error("The failed-jobs file does not hold a list; nothing was written to it.");
    }
    return parsed.filter(
      (job) => typeof job?.id === "string" && typeof job.transactionHash === "string",
    );
  }

  async function writeJobs(list) {
    await fs.writeFile(jobsPath, JSON.stringify(list, null, 2));
  }

  async function readCursor() {
    const block = (await readJson(statePath))?.lastProcessedBlock;
    // 0 was the old file's way of saying "nothing yet".
    return Number.isSafeInteger(block) && block > 0 ? block : null;
  }

  // Conversation id → [block number, log index]; the file's contents, or the memory without one.
  let metadataInMemory = {};

  async function readMetadataUpdates() {
    if (!metadataPath) return metadataInMemory;
    const parsed = await readJson(metadataPath);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  }

  async function writeMetadataUpdates(entries) {
    if (!metadataPath) {
      metadataInMemory = entries;
      return;
    }
    await fs.writeFile(metadataPath, JSON.stringify(entries));
  }

  function storedPosition(entry) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [blockNumber, logIndex] = entry;
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) return null;
    if (!Number.isSafeInteger(logIndex) || logIndex < 0) return null;
    return { blockNumber, logIndex };
  }

  async function updateJob(id, change) {
    const list = await readJobs();
    // Pending only, as in the Postgres backend: an exhausted job is a record, not work in progress.
    const job = list.find((entry) => entry.id === id && entry.status === "pending");
    if (!job) return;
    change(job);
    await writeJobs(list);
  }

  return {
    backend: "file",

    loadCursor: readCursor,

    async advanceCursor(block) {
      const n = toBlockNumber(block, "advanceCursor");
      return exclusive(async () => {
        const current = await readCursor();
        if (current !== null && current > n) return false;
        await fs.writeFile(statePath, JSON.stringify({ lastProcessedBlock: n }));
        return true;
      });
    },

    async rewindCursor(block) {
      const n = toBlockNumber(block, "rewindCursor");
      await exclusive(() => fs.writeFile(statePath, JSON.stringify({ lastProcessedBlock: n })));
    },

    async enqueueFailedJob(job) {
      const j = normalizeJob(job);
      return exclusive(async () => {
        const list = await readJobs();
        const known = list.some(
          (entry) => entry.transactionHash === j.transactionHash && entry.logIndex === j.logIndex,
        );
        if (known) return false;
        list.push({
          id: crypto.randomUUID(),
          transactionHash: j.transactionHash,
          logIndex: j.logIndex,
          eventName: j.eventName,
          blockNumber: j.blockNumber,
          status: "pending",
          attempts: 0,
          nextAttemptAt: now().getTime() + j.delayMs,
          lastError: null,
        });
        await writeJobs(list);
        return true;
      });
    },

    async claimDueJobs({ limit, leaseMs }) {
      return exclusive(async () => {
        const at = now().getTime();
        const list = await readJobs();
        const due = list
          .filter((job) => job.status === "pending" && job.nextAttemptAt <= at)
          .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt)
          .slice(0, limit);
        if (due.length === 0) return [];
        const claimed = due.map(({ status, nextAttemptAt, ...job }) => job);
        for (const job of due) job.nextAttemptAt = at + leaseMs;
        await writeJobs(list);
        return claimed.sort(byChainOrder);
      });
    },

    async completeJob(id) {
      return exclusive(async () => {
        const list = await readJobs();
        const removed = list.find((job) => job.id === id && job.status === "pending");
        if (!removed) return null;
        await writeJobs(list.filter((job) => job !== removed));
        return removed.lastError ?? null;
      });
    },

    async rescheduleJob(id, { delayMs, error }) {
      await exclusive(() =>
        updateJob(id, (job) => {
          job.attempts += 1;
          job.nextAttemptAt = now().getTime() + delayMs;
          job.lastError = failedAttemptText(job.lastError, error);
        }),
      );
    },

    async exhaustJob(id, { error }) {
      await exclusive(() =>
        updateJob(id, (job) => {
          job.status = "exhausted";
          job.attempts += 1;
          job.lastError = errorText(error);
        }),
      );
    },

    async requeueForRerun(job) {
      const j = normalizeJob({ ...job, delayMs: 0 });
      const mark = rerunMarkFor(job);
      return exclusive(async () => {
        const list = await readJobsOrRefuse();
        const existing = list.find(
          (entry) => entry.transactionHash === j.transactionHash && entry.logIndex === j.logIndex,
        );
        const at = now().getTime();
        if (!existing) {
          list.push({
            id: crypto.randomUUID(),
            transactionHash: j.transactionHash,
            logIndex: j.logIndex,
            eventName: j.eventName,
            blockNumber: j.blockNumber,
            status: "pending",
            attempts: 0,
            nextAttemptAt: at,
            lastError: mark,
          });
          await writeJobs(list);
          return "queued";
        }
        // The file backend rewrites its list in place (see updateJob); this is the same.
        if (existing.status !== "exhausted") {
          existing.lastError = mark;
          await writeJobs(list);
          return "already-queued";
        }
        Object.assign(existing, {
          status: "pending",
          attempts: 0,
          nextAttemptAt: at,
          lastError: mark,
          eventName: j.eventName,
          blockNumber: j.blockNumber,
        });
        await writeJobs(list);
        return "requeued";
      });
    },

    async listExhaustedJobs() {
      return (await readJobs())
        .filter((job) => job.status === "exhausted")
        .map(({ status, nextAttemptAt, ...job }) => job)
        .sort(byChainOrder);
    },

    async countFailedJobs() {
      const counts = { pending: 0, exhausted: 0 };
      for (const job of await readJobs()) {
        if (job.status in counts) counts[job.status] += 1;
      }
      return counts;
    },

    async lastMetadataUpdate(conversationId) {
      const id = toConversationId(conversationId, "lastMetadataUpdate");
      const entries = await readMetadataUpdates();
      return Object.hasOwn(entries, id) ? storedPosition(entries[id]) : null;
    },

    async recordMetadataUpdate(update) {
      const u = normalizeMetadataUpdate(update);
      return exclusive(async () => {
        const entries = await readMetadataUpdates();
        const stored = Object.hasOwn(entries, u.conversationId)
          ? storedPosition(entries[u.conversationId])
          : null;
        if (stored !== null && !isLaterPosition(u, stored)) return false;
        await writeMetadataUpdates({ ...entries, [u.conversationId]: [u.blockNumber, u.logIndex] });
        return true;
      });
    },
  };
}

module.exports = {
  BRANCH_ASSERTED_MARK,
  RERUN_MARK,
  createFileStateStore,
  createPostgresStateStore,
  isLaterPosition,
  isBranchAsserted,
  isRerunJob,
  isUnattemptedRerun,
};
