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
 * - A process that cannot take it asks again every TIMINGS.retryMs, and alerts once when it has
 *   been refused for TIMINGS.alertAfterMs.
 * - The holder checks every TIMINGS.probeMs that its session still holds it. When the connection
 *   ends or a check fails, the process is told (`onLost`) once; the oracle then exits so it never
 *   answers without the lock.
 *
 * The file state backend (no database) takes no lock.
 */

const { createHash } = require("node:crypto");

const { errorKind } = require("../errorDescription");

// "SENS" in ASCII. The first of the two int4 keys, which says "the oracle's process lock".
// PostgreSQL keeps the two-int4 key space apart from the single-bigint one, which is the form the
// framework's migration locks use (plugin-sql), so the two can never meet.
const LOCK_CLASS_ID = 0x53454e53;

// Set on the lock's session before the lock is asked for, each on its own. Any role may set them
// for its own session. With them, a holder whose machine is gone without closing its socket is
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
  // The holder checks its lock this often, each check bounded by probeTimeoutMs, so it learns of
  // a loss within 15 s of its last good check: before the server frees the lock (25 s).
  probeMs: 10 * 1000,
  probeTimeoutMs: 5 * 1000,
  connectTimeoutMs: 10 * 1000,
  // Longer than the server takes to drop a vanished holder (25 s, or 60 s through anything that
  // keeps its socket open) plus one ask, so a restart that finds the old session still there
  // does not page.
  alertAfterMs: 90 * 1000,
  // How long a lost lock waits for its alert before the process is told.
  lostAlertWaitMs: 5 * 1000,
  // A waiter's log line, once at the start and then at most this often.
  waitLogEveryMs: 60 * 1000,
});

const RUNBOOK_SECTION = "docs/BASE_TESTNET_DEPLOY_RUNBOOK.md, section 11 (One oracle per agent)";
const APPLICATION_NAME = "senseai-oracle-lock";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

class ProcessLockLostError extends Error {
  constructor() {
    super("This process no longer holds the oracle's process lock; nothing is sent");
    this.name = "ProcessLockLostError";
  }
}

/**
 * The lock's two int4 keys for a chain and an agent: the reserved class, and the first four bytes
 * of sha256("senseai-oracle-process\n" + chain id + "\n" + agent address in lower case) as a
 * signed 32-bit integer. Two agents on one database share the second key with odds of 1 in 2^32;
 * they would then take turns rather than both answer.
 */
function processLockKey(chainId, agentAddress) {
  let chain;
  try {
    chain = BigInt(chainId);
  } catch {
    throw new Error("processLockKey needs the chain id as a whole number");
  }
  if (chain < 0n) throw new Error("processLockKey needs the chain id as a whole number");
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
 * the work's turn comes, so work that was waiting when the lock went is refused too.
 */
function guardMutex(mutex, isHeld) {
  return {
    runExclusive(work) {
      return mutex.runExclusive(() => {
        if (!isHeld()) throw new ProcessLockLostError();
        return work();
      });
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

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * @param {{
 *   connectionString?: string, connect?: () => Promise<object>,
 *   chainId: number|bigint, agentAddress: string,
 *   alert: (title: string, message: string) => any, report?: (kind: string) => void,
 *   onLost: (kind: string) => any, sleep?: (ms: number) => Promise<void>, now?: () => number,
 *   log?: (line: string) => void,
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
  sleep = defaultSleep,
  now = Date.now,
  log = (line) => console.log(line),
}) {
  const key = processLockKey(chainId, agentAddress);
  const keyText = `${key.classId},${key.objKey}`;
  const subject = `chain ${chainId} and agent ${agentAddress}`;

  let held = false;
  let closed = false;
  let lostTold = false;
  let heldClient = null;
  let settingsWarned = false;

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

  async function lose(kind) {
    if (!held || lostTold) return;
    held = false;
    lostTold = true;
    const client = heldClient;
    heldClient = null;
    if (client) client.end().catch(() => {});
    console.error(
      `[ProcessLock] Lost the lock for ${subject} (${kind}). Stopping, so this process answers nothing without it.`,
    );
    tellReport("lost");
    const sent = sendAlert(
      "CRITICAL: Oracle lost its process lock",
      `The connection that holds the lock for ${subject} was lost (${kind}). The process is stopping so it cannot answer without the lock; the supervisor restarts it and it answers again once it holds the lock. See ${RUNBOOK_SECTION}.`,
    );
    await Promise.race([sent, sleep(TIMINGS.lostAlertWaitMs)]);
    try {
      await onLost(kind);
    } catch (error) {
      console.error(`[ProcessLock] Stopping after the lost lock failed (${errorKind(error)}).`);
    }
  }

  async function probeLoop(client) {
    while (held && heldClient === client && !closed) {
      await sleep(TIMINGS.probeMs);
      if (!held || heldClient !== client || closed) return;
      let count;
      try {
        const { rows } = await client.query(
          "SELECT count(*)::int AS held FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND classid::int = $1 AND objid::int = $2 AND objsubid = 2 AND granted",
          [key.classId, key.objKey],
        );
        count = Number(rows?.[0]?.held);
      } catch (error) {
        await lose(errorKind(error));
        return;
      }
      if (count !== 1) {
        await lose("not-held");
        return;
      }
    }
  }

  async function applySettings(client) {
    const refused = [];
    for (const [name, value] of SESSION_SETTINGS) {
      try {
        await client.query("SELECT set_config($1, $2, false)", [name, value]);
      } catch (error) {
        refused.push(name);
        log(
          `[ProcessLock] The database refused ${name} (${errorKind(error)}) on the lock connection; the lock is still taken.`,
        );
      }
    }
    try {
      const { rows } = await client.query(
        "SELECT name, setting FROM pg_settings WHERE name = ANY($1)",
        [SESSION_SETTINGS.map(([name]) => name)],
      );
      const inForce = new Map((rows ?? []).map((row) => [row.name, row.setting]));
      const text = SESSION_SETTINGS.map(([name]) => `${name}=${inForce.get(name) ?? "unknown"}`);
      log(`[ProcessLock] Lock connection settings in force: ${text.join(" ")}.`);
    } catch (error) {
      log(`[ProcessLock] Could not read back the lock connection settings (${errorKind(error)}).`);
    }
    if (refused.length > 0 && !settingsWarned) {
      settingsWarned = true;
      tellReport("setting-refused");
      sendAlert(
        "WARNING: Oracle lock takeover may take longer than documented",
        `The database refused ${refused.join(", ")} on the connection that holds the lock for ${subject}. The lock is taken all the same, so one process still answers. But if this machine stops without closing its connection, another can take over only once the database notices, which can take longer than the documented bound. See ${RUNBOOK_SECTION}.`,
      );
    }
  }

  /** One ask. Gives back "taken", or the reason it was not: "held-elsewhere" or "unreachable". */
  async function attempt() {
    let client;
    try {
      client = await connect();
    } catch (error) {
      return { outcome: "unreachable", kind: errorKind(error) };
    }
    client.on("error", (error) => {
      if (client === heldClient) lose(errorKind(error));
    });
    client.on("end", () => {
      if (client === heldClient) lose("connection-ended");
    });
    try {
      await applySettings(client);
      const { rows } = await client.query("SELECT pg_try_advisory_lock($1, $2) AS taken", [
        key.classId,
        key.objKey,
      ]);
      if (rows?.[0]?.taken === true && !closed) {
        held = true;
        heldClient = client;
        return { outcome: "taken" };
      }
      client.end().catch(() => {});
      return { outcome: "held-elsewhere" };
    } catch (error) {
      client.end().catch(() => {});
      return { outcome: "unreachable", kind: errorKind(error) };
    }
  }

  async function acquire() {
    let firstRefusedAt = null;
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

      const at = now();
      if (firstRefusedAt === null) firstRefusedAt = at;
      const why =
        result.outcome === "held-elsewhere"
          ? "another process holds it"
          : `the database could not be reached (${result.kind})`;
      if (lastLogAt === null || at - lastLogAt >= TIMINGS.waitLogEveryMs) {
        lastLogAt = at;
        log(
          `[ProcessLock] Waiting for the lock for ${subject} (key ${keyText}): ${why}. This process answers nothing, submits nothing and changes nothing in the database; it asks again every ${TIMINGS.retryMs / 1000} s.`,
        );
      }
      if (!alerted && at - firstRefusedAt >= TIMINGS.alertAfterMs) {
        alerted = true;
        if (result.outcome === "held-elsewhere") {
          tellReport("held-elsewhere");
          sendAlert(
            "CRITICAL: Another oracle is answering for this agent",
            `This oracle process started for ${subject}, but another process holds the lock that lets one process answer for them. This process answers nothing, submits nothing and changes nothing in the database while it waits; it asks again every ${TIMINGS.retryMs / 1000} seconds and takes over within about a minute of the other process stopping. If no other machine should be running for this agent, stop it: see ${RUNBOOK_SECTION}.`,
          );
        } else {
          tellReport("unreachable");
          sendAlert(
            "CRITICAL: Oracle cannot reach its database to take its lock",
            `This oracle process started for ${subject} but has not been able to reach its database to take the lock that lets one process answer for them (${result.kind}). It answers nothing while it waits and asks again every ${TIMINGS.retryMs / 1000} seconds. Check the oracle_agent database. See ${RUNBOOK_SECTION}.`,
          );
        }
      }
      await sleep(TIMINGS.retryMs);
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
  SESSION_SETTINGS,
  TIMINGS,
  ProcessLockLostError,
  createProcessLock,
  guardMutex,
  processLockKey,
};
