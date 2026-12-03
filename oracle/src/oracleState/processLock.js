"use strict";

/**
 * One oracle process answers for a chain and an agent contract.
 *
 * Two processes for one agent (a new machine started while the old one still runs) would share
 * the signer and the state in Postgres, run each prompt's model twice, and the second one's
 * start-up sweep would empty the conversation rooms of runs the first has in flight. So a process
 * holds a PostgreSQL session-level advisory lock for its chain and agent while it runs, taken on
 * the oracle's own database before it starts the agent, and does nothing else until it has it.
 *
 * - The lock lives on its own connection, never a pooled one: a pool can close or replace a
 *   client, and the lock would go with it.
 * - The server ends the session, and with it the lock, when the holder's process ends. When the
 *   holder's machine is gone without closing its socket, the session settings below make the
 *   server notice within a bounded time (see SESSION_SETTINGS).
 * - A process that cannot take it because another session holds it, or because the database
 *   cannot be reached, asks again every TIMINGS.retryMs, and alerts when it has waited
 *   TIMINGS.alertAfterMs and then every TIMINGS.alertRepeatMs. A database that refuses the
 *   connection's settings (credentials, database name, certificates) fails the start instead.
 * - The holder checks every TIMINGS.probeMs that its session still holds it. When the connection
 *   ends, or a check (and the one more check after a check that did not answer) fails, the
 *   process is told (`onLost`) once; the oracle then exits.
 *
 * What it guarantees: a process stops taking new work and sending once it knows the lock is gone,
 * which for an ordinary loss of the network is before the database frees the lock. A session lock
 * is not a fencing token: a process whose event loop is stopped for longer than the bound (a
 * suspended machine) can send what it was about to send before it reads that its session ended.
 *
 * The file state backend (no database) takes no lock.
 */

const { createHash } = require("node:crypto");

const { errorKind } = require("../errorDescription");

// "SENS" in ASCII. The first of the two int4 keys, which says "the oracle's process lock".
// PostgreSQL keeps the two-int4 key space apart from the single-bigint one, which is the form the
// framework's migration locks use (plugin-sql), so the two can never meet.
const LOCK_CLASS_ID = 0x53454e53;

// The statements, exactly as sent. Session level, exclusive, and never waiting.
const TRY_LOCK_SQL = "SELECT pg_try_advisory_lock($1, $2) AS taken";
// Whether this session holds the lock: the two-int4 form (objsubid 2), exclusive, granted. The
// casts read the oid columns back as the signed int4 the key was taken with. COALESCE: the
// holder's pid is never 0 on a server, where pg_locks gives a null pid only for a prepared
// transaction, so this is the plain comparison there; a single-process build (PGlite, which the
// tests run on) reports its one backend as pid 0 and pg_locks shows that as null.
const PROBE_SQL =
  "SELECT count(*)::int AS held FROM pg_locks WHERE locktype = 'advisory' AND COALESCE(pid, 0) = pg_backend_pid() AND classid::int = $1 AND objid::int = $2 AND objsubid = 2 AND mode = 'ExclusiveLock' AND granted";
// One setting for this session only (is_local false: for the session, not the transaction).
const SET_SETTING_SQL = "SELECT set_config($1, $2, false)";
const READ_SETTINGS_SQL = "SELECT name, setting FROM pg_settings WHERE name = ANY($1)";

// Set on the holder's session once it has the lock, each on its own. Any role may set them for
// its own session. With them, a holder whose machine is gone without closing its socket is
// dropped by the server about 25 s after the last packet it received from it (keep-alive probes
// from 10 s of silence, every 5 s, the socket closed by tcp_user_timeout at 25 s), and a session
// that has sent no query for 60 s is ended whatever the network between them does. The holder
// sends a check every 10 s, so a live holder is never idle that long.
const SESSION_SETTINGS = Object.freeze([
  ["tcp_keepalives_idle", "10"],
  ["tcp_keepalives_interval", "5"],
  ["tcp_keepalives_count", "3"],
  ["tcp_user_timeout", "25000"],
  ["idle_session_timeout", "60000"],
]);

const TIMINGS = Object.freeze({
  // A waiter asks again this often.
  retryMs: 10 * 1000,
  // The holder checks its lock this often. A check that has not answered in probeTimeoutMs is
  // checked once more at once, for probeTimeoutMs again.
  //
  // The arithmetic that has to hold: the last good check ends at T. The next is sent at T + 10 s
  // and given up at T + 15 s; the one more check, sent at once, is given up at T + 20 s, and the
  // process is then not holding (it takes no work and sends nothing). The database frees the lock
  // no sooner than about 25 s after the last packet it received from this process, which is at T
  // or later. So the holder stops about 5 s before anyone else can take the lock.
  probeMs: 10 * 1000,
  probeTimeoutMs: 5 * 1000,
  connectTimeoutMs: 10 * 1000,
  // Longer than the server takes to drop a vanished holder (25 s, or 60 s through anything that
  // keeps its socket open) plus one ask, so a restart that finds the old session still there
  // does not page.
  alertAfterMs: 90 * 1000,
  // While it still waits, the alert is sent again this often.
  alertRepeatMs: 60 * 60 * 1000,
  // How long a lost lock waits for its alert before the process is told.
  lostAlertWaitMs: 5 * 1000,
  // A waiter's log line, once at the start and then at most this often.
  waitLogEveryMs: 60 * 1000,
});

const RUNBOOK_SECTION = "docs/BASE_TESTNET_DEPLOY_RUNBOOK.md, section 11 (One oracle per agent)";
const APPLICATION_NAME = "senseai-oracle-lock";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DECIMAL = /^\d+$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;

// Failures that say the server could not be reached, or is starting or stopping: the process
// waits and asks again. Node's system error codes for a connection that could not be made or was
// cut (Node.js, "Common system errors"); PostgreSQL class 08 "Connection Exception", 57P01
// admin_shutdown, 57P02 crash_shutdown, 57P03 cannot_connect_now and 53300 too_many_connections
// (PostgreSQL, Appendix A "Error Codes"). Every other coded failure is a fault in the settings
// (class 28 invalid authorization, 3D000 invalid_catalog_name, 42501 insufficient_privilege, a
// certificate the TLS layer refuses, a certificate file that cannot be read, a connection string
// that does not parse) and fails the start.
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
]);
const NETWORK_SQLSTATES = new Set(["57P01", "57P02", "57P03", "53300"]);
// node-postgres's own errors for a connection that ended, or did not answer in time, carry no
// code (pg 8.17 lib/client.js): these words are matched, never printed.
const NETWORK_MESSAGES = new Set([
  "Connection terminated unexpectedly",
  "Connection terminated",
  "timeout expired",
  "Query read timeout",
]);

class ProcessLockLostError extends Error {
  constructor() {
    super("This process no longer holds the oracle's process lock; nothing is sent");
    this.name = "ProcessLockLostError";
  }
}

/** The database refused the lock connection's settings. Carries the failure's kind only. */
class ProcessLockConfigError extends Error {
  constructor(kind) {
    super(
      `The oracle cannot take its process lock: the database refused the connection (${kind}). Check the oracle's database settings (credentials, database name, certificates).`,
    );
    this.name = "ProcessLockConfigError";
    this.kind = kind;
  }
}

class ProbeTimeoutError extends Error {
  constructor() {
    super("The lock check did not answer in time");
    this.name = "ProbeTimeoutError";
    this.code = "probe-timeout";
  }
}

function readCode(error) {
  try {
    return error?.code;
  } catch {
    return undefined;
  }
}

/** Whether a failure to connect or to ask is the network's (wait) and not the settings' (fail). */
function isNetworkFailure(error) {
  if (error instanceof ProbeTimeoutError) return true;
  const code = readCode(error);
  if (typeof code === "string" && code.length > 0) {
    if (NETWORK_ERROR_CODES.has(code) || NETWORK_SQLSTATES.has(code)) return true;
    return SQLSTATE.test(code) && code.startsWith("08");
  }
  let message;
  try {
    message = error?.message;
  } catch {
    message = undefined;
  }
  return typeof message === "string" && NETWORK_MESSAGES.has(message);
}

/**
 * The lock's two int4 keys for a chain and an agent: the reserved class, and the first four bytes
 * of sha256("senseai-oracle-process\n" + chain id + "\n" + agent address in lower case) as a
 * signed 32-bit integer. Two agents on one database whose second keys are equal (odds of 1 in
 * 2^32) would share one lock: the oracle of the one started second would wait, and alert, while
 * the other runs.
 */
function processLockKey(chainId, agentAddress) {
  let chain;
  if (typeof chainId === "bigint") chain = chainId;
  else if (typeof chainId === "number" && Number.isSafeInteger(chainId)) chain = BigInt(chainId);
  else if (typeof chainId === "string" && DECIMAL.test(chainId)) chain = BigInt(chainId);
  if (chain === undefined || chain < 0n) {
    throw new Error("processLockKey needs the chain id as a whole number");
  }
  if (typeof agentAddress !== "string" || !ADDRESS.test(agentAddress)) {
    throw new Error("processLockKey needs the agent address as 0x and 40 hex digits");
  }
  const digest = createHash("sha256")
    .update(`senseai-oracle-process\n${chain.toString()}\n${agentAddress.toLowerCase()}`)
    .digest();
  return { classId: LOCK_CLASS_ID, objKey: digest.readInt32BE(0) };
}

/**
 * Wraps a mutex so its work runs only while `isHeld()` says the process lock is held: asked when
 * the work's turn comes, so work that was waiting when the lock went is refused too. Work already
 * inside runs to its end; `waitForUnlock` says when it has.
 */
function guardMutex(mutex, isHeld) {
  return {
    runExclusive(work) {
      return mutex.runExclusive(() => {
        if (!isHeld()) throw new ProcessLockLostError();
        return work();
      });
    },
    waitForUnlock() {
      return mutex.waitForUnlock();
    },
  };
}

/** A dedicated pg client on the lock's own connection. pg is loaded only when it is used. */
function connectWith(connectionString) {
  return async function connect() {
    // eslint-disable-next-line global-require
    const { Client } = require("pg");
    const client = new Client({
      connectionString,
      application_name: APPLICATION_NAME,
      connectionTimeoutMillis: TIMINGS.connectTimeoutMs,
      query_timeout: TIMINGS.probeTimeoutMs,
      statement_timeout: TIMINGS.probeTimeoutMs,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10 * 1000,
    });
    // An error before the caller listens must not be an unhandled 'error' event.
    client.on("error", () => {});
    try {
      await client.connect();
    } catch (error) {
      client.end().catch(() => {});
      throw error;
    }
    return client;
  };
}

// The waiter's sleep holds the event loop open: while it waits, nothing else may (the stream
// server is optional), and a process that ends with status 0 is not restarted by a supervisor
// that restarts only on failure.
function waitSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// The holder's sleeps need not: its connection holds the event loop open.
function holderSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * @param {{
 *   connectionString?: string, connect?: () => Promise<object>,
 *   chainId: number|bigint|string, agentAddress: string,
 *   alert: (title: string, message: string) => any, report?: (kind: string) => void,
 *   onLost: (kind: string) => any, onLostFailed?: (error: Error) => any,
 *   sleep?: (ms: number) => Promise<void>, now?: () => number, log?: (line: string) => void,
 * }} options
 */
function createProcessLock({
  connectionString,
  connect = connectWith(connectionString),
  chainId,
  agentAddress,
  alert,
  report = () => {},
  onLost,
  // When onLost itself fails, the process must still end: it no longer holds the lock.
  onLostFailed = () => process.exit(1),
  sleep,
  now = Date.now,
  log = (line) => console.log(line),
}) {
  const key = processLockKey(chainId, agentAddress);
  const keyText = `${key.classId},${key.objKey}`;
  const subject = `chain ${chainId} and agent ${agentAddress}`;
  const sleepWaiting = sleep ?? waitSleep;
  const sleepHolding = sleep ?? holderSleep;

  let held = false;
  let closed = false;
  let asked = false;
  let lostTold = false;
  let heldClient = null;

  function sendAlert(title, message) {
    try {
      return Promise.resolve(alert(title, message)).catch((error) =>
        console.error(`[ProcessLock] Alert not sent (${errorKind(error)}).`),
      );
    } catch (error) {
      console.error(`[ProcessLock] Alert not sent (${errorKind(error)}).`);
      return Promise.resolve();
    }
  }

  function tellReport(kind) {
    try {
      report(kind);
    } catch {
      // A report that fails costs nothing more.
    }
  }

  /** Rejects with ProbeTimeoutError when `promise` has not settled within probeTimeoutMs. */
  function bounded(promise) {
    return Promise.race([
      promise,
      sleepHolding(TIMINGS.probeTimeoutMs).then(() => {
        throw new ProbeTimeoutError();
      }),
    ]);
  }

  async function lose(kind) {
    if (!held || lostTold) return;
    held = false;
    lostTold = true;
    const client = heldClient;
    heldClient = null;
    if (client) client.end().catch(() => {});
    console.error(
      `[ProcessLock] Lost the lock for ${subject} (${kind}). This process takes no more work and sends nothing; it is stopping.`,
    );
    tellReport("lost");
    const sent = sendAlert(
      "CRITICAL: Oracle lost its process lock",
      `The connection that holds the lock for ${subject} was lost (${kind}). The process takes no more work, sends nothing more and is stopping; the supervisor restarts it and it answers again once it holds the lock. See ${RUNBOOK_SECTION}.`,
    );
    // The alert is given its full bound before the process is told, so the exit that follows
    // cannot cut it short.
    await Promise.race([sent, sleepHolding(TIMINGS.lostAlertWaitMs)]);
    try {
      await onLost(kind);
    } catch (error) {
      console.error(`[ProcessLock] Stopping after the lost lock failed (${errorKind(error)}).`);
      onLostFailed(error);
    }
  }

  /** One check: "held", "not-held", or the failure's kind when it did not answer. */
  async function checkOnce(client) {
    try {
      const { rows } = await bounded(client.query(PROBE_SQL, [key.classId, key.objKey]));
      return Number(rows?.[0]?.held) === 1 ? "held" : "not-held";
    } catch (error) {
      return { failed: errorKind(error) };
    }
  }

  async function probeLoop(client) {
    const current = () => held && heldClient === client && !closed;
    while (current()) {
      await sleepHolding(TIMINGS.probeMs);
      if (!current()) return;
      let result = await checkOnce(client);
      if (typeof result === "object" && current()) {
        // One check that did not answer is not yet a loss (a slow moment on the database): one
        // more at once, still well inside the bound (TIMINGS).
        log(
          `[ProcessLock] A check of the lock did not answer (${result.failed}); checking once more.`,
        );
        result = await checkOnce(client);
      }
      if (!current()) return;
      if (result === "held") continue;
      await lose(result === "not-held" ? "not-held" : result.failed);
      return;
    }
  }

  async function applySettings(client) {
    // Settings whose statement the server itself refused (it answered with an error code).
    const refusedByServer = [];
    for (const [name, value] of SESSION_SETTINGS) {
      try {
        await client.query(SET_SETTING_SQL, [name, value]);
      } catch (error) {
        const kind = errorKind(error);
        if (SQLSTATE.test(String(readCode(error)))) refusedByServer.push(name);
        log(`[ProcessLock] The database did not take ${name} (${kind}) on the lock connection.`);
      }
    }
    // Whether each is in force is read back: an answer that timed out may still have been
    // applied, and only what is in force bounds the takeover.
    let notInForce;
    try {
      const { rows } = await client.query(READ_SETTINGS_SQL, [
        SESSION_SETTINGS.map(([name]) => name),
      ]);
      const inForce = new Map((rows ?? []).map((row) => [row.name, String(row.setting)]));
      const text = SESSION_SETTINGS.map(([name]) => `${name}=${inForce.get(name) ?? "unknown"}`);
      log(`[ProcessLock] Lock connection settings in force: ${text.join(" ")}.`);
      notInForce = SESSION_SETTINGS.filter(([name, value]) => inForce.get(name) !== value).map(
        ([name]) => name,
      );
    } catch (error) {
      log(`[ProcessLock] Could not read back the lock connection settings (${errorKind(error)}).`);
      notInForce = refusedByServer;
    }
    if (notInForce.length > 0) {
      tellReport("setting-refused");
      sendAlert(
        "WARNING: Oracle lock takeover may take longer than documented",
        `On the connection that holds the lock for ${subject}, ${notInForce.join(", ")} is not in force. The lock is held all the same, so one process still answers. But if this machine stops without closing its connection, another can take over only once the database notices, which can take longer than the documented bound. See ${RUNBOOK_SECTION}.`,
      );
    }
  }

  /**
   * One ask. Gives back { outcome: "taken" }, { outcome: "held-elsewhere" }, or
   * { outcome: "unreachable" | "config", kind }.
   */
  async function attempt() {
    const failed = (error) => ({
      outcome: isNetworkFailure(error) ? "unreachable" : "config",
      kind: errorKind(error),
    });
    let client;
    try {
      client = await connect();
    } catch (error) {
      return failed(error);
    }
    client.on("error", (error) => {
      if (client === heldClient) lose(errorKind(error));
    });
    client.on("end", () => {
      if (client === heldClient) lose("connection-ended");
    });
    let rows;
    try {
      ({ rows } = await bounded(client.query(TRY_LOCK_SQL, [key.classId, key.objKey])));
    } catch (error) {
      client.end().catch(() => {});
      return failed(error);
    }
    if (rows?.[0]?.taken === true && !closed) {
      held = true;
      heldClient = client;
      await applySettings(client);
      return { outcome: "taken" };
    }
    client.end().catch(() => {});
    return { outcome: "held-elsewhere" };
  }

  function waitingAlert(result) {
    if (result.outcome === "held-elsewhere") {
      tellReport("held-elsewhere");
      sendAlert(
        "CRITICAL: Another session holds this oracle's process lock",
        `This oracle process started for ${subject}, but another database session holds the lock that lets one process answer for them: most often another oracle process for this agent (a second machine, or one still running). This process answers nothing, submits nothing and changes nothing in the database while it waits; it asks again every ${TIMINGS.retryMs / 1000} seconds, takes over at its next ask once that session ends, and repeats this alert every hour while it waits. If no other machine should be running for this agent, find the session that holds the lock and end it: see ${RUNBOOK_SECTION}.`,
      );
      return;
    }
    tellReport("unreachable");
    sendAlert(
      "CRITICAL: Oracle cannot reach its database to take its lock",
      `This oracle process started for ${subject} but cannot reach its database to take the lock that lets one process answer for them (${result.kind}). It answers nothing while it waits, asks again every ${TIMINGS.retryMs / 1000} seconds and repeats this alert every hour while it waits. Check the oracle_agent database. See ${RUNBOOK_SECTION}.`,
    );
  }

  async function acquire() {
    if (asked) throw new Error("The process lock has already been asked for");
    asked = true;
    let firstRefusedAt = null;
    let nextAlertAt = null;
    let lastLogAt = null;
    let alerted = false;

    while (!closed) {
      const result = await attempt();
      if (result.outcome === "taken") {
        const waited = firstRefusedAt === null ? 0 : now() - firstRefusedAt;
        log(
          `[ProcessLock] Holding the lock for ${subject} (key ${keyText})${waited > 0 ? ` after waiting ${Math.round(waited / 1000)} s` : ""}.`,
        );
        if (alerted) {
          sendAlert(
            "RESOLVED: This oracle now answers for this agent",
            `This process now holds the lock for ${subject}, after waiting ${Math.round(waited / 1000)} s, and answers from here on.`,
          );
        }
        void probeLoop(heldClient);
        return;
      }
      if (result.outcome === "config") {
        log(
          `[ProcessLock] The database refused the lock connection for ${subject} (${result.kind}).`,
        );
        throw new ProcessLockConfigError(result.kind);
      }

      const at = now();
      if (firstRefusedAt === null) {
        firstRefusedAt = at;
        nextAlertAt = at + TIMINGS.alertAfterMs;
      }
      const why =
        result.outcome === "held-elsewhere"
          ? "another session holds it"
          : `the database could not be reached (${result.kind})`;
      if (lastLogAt === null || at - lastLogAt >= TIMINGS.waitLogEveryMs) {
        lastLogAt = at;
        log(
          `[ProcessLock] Waiting for the lock for ${subject} (key ${keyText}): ${why}. This process answers nothing, submits nothing and changes nothing in the database; it asks again every ${TIMINGS.retryMs / 1000} s.`,
        );
      }
      if (at >= nextAlertAt) {
        alerted = true;
        nextAlertAt = at + TIMINGS.alertRepeatMs;
        waitingAlert(result);
      }
      await sleepWaiting(TIMINGS.retryMs);
    }
  }

  async function close() {
    closed = true;
    held = false;
    const client = heldClient;
    heldClient = null;
    if (client) await client.end().catch(() => {});
  }

  return { acquire, isHeld: () => held, close };
}

module.exports = {
  LOCK_CLASS_ID,
  PROBE_SQL,
  READ_SETTINGS_SQL,
  SESSION_SETTINGS,
  SET_SETTING_SQL,
  TIMINGS,
  TRY_LOCK_SQL,
  ProcessLockConfigError,
  ProcessLockLostError,
  createProcessLock,
  guardMutex,
  processLockKey,
};
