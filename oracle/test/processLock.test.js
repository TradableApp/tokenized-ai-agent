"use strict";

const { expect } = require("chai");
const crypto = require("node:crypto");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { Mutex } = require("async-mutex");

const {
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
} = require("../src/oracleState/processLock");

// One process answers per chain and agent contract: the oracle holds a Postgres session-level
// advisory lock for them while it runs. Most tests below model the server's lock table and its
// sessions in memory, so two processes can contend for one key; the fake answers only the exact
// statements the module sends. The statements themselves are run against a real PostgreSQL
// (PGlite) further down.

const CHAIN_ID = 84532;
const AGENT = "0x4a0C7e5807f9174499a8F56F2C69c61b39a4c64D";
const OTHER_AGENT = "0x36ec08471f2b995024967204d7542713cfaf5fa4";
const SECOND = 1000;
// The server drops a holder that went silent this long after the last packet it received from it.
const TCP_USER_TIMEOUT_MS = Number(Object.fromEntries(SESSION_SETTINGS).tcp_user_timeout);

function codedError(message, code) {
  const error = new Error(message);
  if (code !== undefined) error.code = code;
  return error;
}

/**
 * A server with one advisory lock table and any number of sessions. `connect()` opens a session.
 * Only the module's own statements are answered; any other text throws.
 */
function createFakeServer({
  refuseSettings = [],
  slowSettings = [],
  connectError = null,
  tryLockError = null,
  endHangs = false,
  // Called as each setting arrives, before it is applied: a test can end the session there.
  onSet = () => {},
} = {}) {
  const locks = new Map();
  const sessions = [];

  function release(session) {
    for (const [key, holder] of locks) if (holder === session) locks.delete(key);
  }

  function connect() {
    if (connectError) return Promise.reject(connectError());
    const listeners = { error: [], end: [] };
    const session = {
      id: sessions.length + 1,
      ended: false,
      hanging: false,
      slowNextProbeMs: 0,
      settings: {},
      queries: [],
    };
    sessions.push(session);

    const emit = (event, value) => {
      for (const fn of listeners[event]) fn(value);
    };

    const client = {
      on(event, fn) {
        listeners[event].push(fn);
        return client;
      },
      async query(text, values = []) {
        session.queries.push(text);
        if (session.ended) throw codedError("Client was closed and is not queryable");
        if (session.hanging) return new Promise(() => {});
        if (text === SET_SETTING_SQL) {
          const [name, value] = values;
          onSet(session, name);
          if (session.ended) throw codedError("Connection terminated unexpectedly");
          if (refuseSettings.includes(name)) {
            throw codedError(`permission denied to set parameter "${name}"`, "42501");
          }
          session.settings[name] = value;
          // Applied on the server, but the client gave up waiting for the answer.
          if (slowSettings.includes(name)) throw codedError("Query read timeout");
          return { rows: [{ set_config: value }] };
        }
        if (text === READ_SETTINGS_SQL) {
          const [names] = values;
          return {
            rows: names.map((name) => ({ name, setting: session.settings[name] ?? "0" })),
          };
        }
        if (text === TRY_LOCK_SQL) {
          if (tryLockError) throw tryLockError();
          const key = values.join(",");
          const holder = locks.get(key);
          if (holder === undefined || holder === session) {
            locks.set(key, session);
            return { rows: [{ taken: true }] };
          }
          return { rows: [{ taken: false }] };
        }
        if (text === PROBE_SQL) {
          const answer = { rows: [{ held: locks.get(values.join(",")) === session ? 1 : 0 }] };
          if (session.slowNextProbeMs > 0) {
            const delay = session.slowNextProbeMs;
            session.slowNextProbeMs = 0;
            await session.sleep(delay);
          }
          return answer;
        }
        throw new Error(`unexpected statement: ${text}`);
      },
      async end() {
        if (endHangs) return new Promise(() => {});
        if (session.ended) return;
        session.ended = true;
        release(session);
        emit("end");
      },
    };
    session.client = client;
    session.emit = emit;
    return Promise.resolve(client);
  }

  return {
    connect,
    sessions,
    locks,
    holderOf: (key) => locks.get(`${key.classId},${key.objKey}`),
    /** The server ends the session (restart, terminate): the client is told. */
    terminate(session) {
      session.ended = true;
      release(session);
      session.emit("error", codedError("terminating connection", "57P01"));
      session.emit("end");
    },
    /** The network to the session is gone: the client is not told; its queries never answer. */
    partition(session) {
      session.hanging = true;
    },
  };
}

/**
 * Sleeps that end only when the test lets time pass, in the order they are due.
 */
function createClock() {
  let nowMs = 0;
  let pending = [];

  function sleep(ms) {
    return new Promise((resolve) => {
      pending.push({ due: nowMs + ms, resolve });
    });
  }

  async function settle() {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  /** Lets `ms` of time pass, waking every sleep due on the way, in order. */
  async function advance(ms) {
    const end = nowMs + ms;
    await settle();
    for (;;) {
      pending.sort((a, b) => a.due - b.due);
      const next = pending[0];
      if (!next || next.due > end) break;
      pending = pending.slice(1);
      // A sleep that was due while the loop was stopped (jump) wakes late, at the present time.
      nowMs = Math.max(nowMs, next.due);
      next.resolve();
      await settle();
    }
    nowMs = end;
    await settle();
  }

  /** Time passes and no sleep wakes: an event loop that was stopped (a suspended machine). */
  function jump(ms) {
    nowMs += ms;
  }

  return { sleep, now: () => nowMs, advance, settle, jump };
}

function recorder() {
  const calls = [];
  const fn = async (...args) => {
    calls.push(args);
  };
  fn.calls = calls;
  return fn;
}

function makeLock(server, clock, overrides = {}) {
  const alert = recorder();
  const reports = [];
  const lost = [];
  const lines = [];
  const lock = createProcessLock({
    connect: server.connect,
    chainId: CHAIN_ID,
    agentAddress: AGENT,
    alert,
    report: (kind) => reports.push(kind),
    onLost: (kind) => lost.push(kind),
    onLostFailed: () => lost.push("exit-after-failure"),
    sleep: clock.sleep,
    now: clock.now,
    log: (line) => lines.push(line),
    ...overrides,
  });
  return { lock, alert, reports, lost, lines };
}

function tracked(promise) {
  const state = { settled: false, error: null };
  promise.then(
    () => {
      state.settled = true;
    },
    (error) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

const titles = (alert) => alert.calls.map(([title]) => title);

describe("processLock", () => {
  describe("the key", () => {
    it("is the reserved class and a hash of the chain id and the agent address", () => {
      // "SENS" in ASCII: 0x53 0x45 0x4E 0x53 = 83·2^24 + 69·2^16 + 78·2^8 + 83 = 1,397,050,963.
      expect(LOCK_CLASS_ID).to.equal(1397050963);

      const key = processLockKey(CHAIN_ID, AGENT);

      // The first four bytes of sha256("senseai-oracle-process\n84532\n<agent in lower case>"),
      // read as a signed 32-bit integer: 0x971499e9, whose top bit is set, so
      // 0x971499e9 - 2^32 = 2,534,709,737 - 4,294,967,296 = -1,760,257,559.
      const digest = crypto
        .createHash("sha256")
        .update(`senseai-oracle-process\n${CHAIN_ID}\n${AGENT.toLowerCase()}`)
        .digest();
      expect(key).to.deep.equal({ classId: 1397050963, objKey: digest.readInt32BE(0) });
      expect(key.objKey).to.equal(-1760257559);
    });

    it("is one key for the agent address in any letter case, and the chain id as a bigint or decimal text", () => {
      const key = processLockKey(CHAIN_ID, AGENT.toLowerCase());
      expect(
        processLockKey(BigInt(CHAIN_ID), AGENT.toUpperCase().replace("0X", "0x")),
      ).to.deep.equal(key);
      expect(processLockKey("84532", AGENT)).to.deep.equal(key);
    });

    it("is another key on another chain, and for another agent", () => {
      const key = processLockKey(CHAIN_ID, AGENT);
      expect(processLockKey(8453, AGENT).objKey).to.not.equal(key.objKey);
      expect(processLockKey(CHAIN_ID, OTHER_AGENT).objKey).to.not.equal(key.objKey);
    });

    it("refuses a chain id or an agent address it cannot read", () => {
      for (const chain of [undefined, "", " ", "0x14a34", "1.5", -1, 1.5]) {
        expect(() => processLockKey(chain, AGENT), String(chain)).to.throw(/chain id/);
      }
      expect(() => processLockKey(CHAIN_ID, "0x1234")).to.throw(/agent address/);
    });
  });

  describe("taking it", () => {
    it("asks for the lock, then sets the holder's session keep-alives each on its own", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const { lock, alert, lines } = makeLock(server, clock);

      await lock.acquire();

      expect(lock.isHeld()).to.equal(true);
      expect(server.holderOf(processLockKey(CHAIN_ID, AGENT))).to.equal(server.sessions[0]);
      const session = server.sessions[0];
      expect(session.settings).to.deep.equal(Object.fromEntries(SESSION_SETTINGS));
      // The lock first, then the five settings one statement each, then the read-back.
      expect(session.queries).to.deep.equal([
        TRY_LOCK_SQL,
        SET_SETTING_SQL,
        SET_SETTING_SQL,
        SET_SETTING_SQL,
        SET_SETTING_SQL,
        SET_SETTING_SQL,
        READ_SETTINGS_SQL,
      ]);
      expect(lines.some((line) => line.includes("in force: tcp_keepalives_idle=10"))).to.equal(
        true,
      );
      expect(alert.calls).to.have.lengthOf(0);
      await lock.close();
    });

    it("pins the numbers the takeover bound is made of (values only, no behaviour)", () => {
      // Server side: probes from 10 s of silence, every 5 s; tcp_user_timeout closes the socket
      // 25 s after the last packet it received; idle_session_timeout ends a session that sent no
      // query for 60 s, whatever the network does.
      expect(Object.fromEntries(SESSION_SETTINGS)).to.deep.equal({
        tcp_keepalives_idle: "10",
        tcp_keepalives_interval: "5",
        tcp_keepalives_count: "3",
        tcp_user_timeout: "25000",
        idle_session_timeout: "60000",
      });
      // The holder checks every 10 s; a check that does not answer in 5 s is checked once more,
      // for 5 s: the holder stops 10 + 5 + 5 = 20 s after its last good check at the latest,
      // before the server frees the lock 25 s after it.
      expect(TIMINGS.probeMs + 2 * TIMINGS.probeTimeoutMs).to.equal(20 * SECOND);
      expect(TIMINGS.probeMs + 2 * TIMINGS.probeTimeoutMs).to.be.lessThan(TCP_USER_TIMEOUT_MS);
      // A live holder is never idle near the server's 60 s.
      expect(TIMINGS.probeMs).to.be.lessThan(60 * SECOND);
      // From a vanished holder to the next holder: 25 s for the server, at most 10 s to the next
      // ask and 10 s to connect: 45 s.
      expect(TCP_USER_TIMEOUT_MS + TIMINGS.retryMs + TIMINGS.connectTimeoutMs).to.equal(
        45 * SECOND,
      );
    });

    it("still holds the lock when the server refuses a setting, warns once and logs what is in force", async () => {
      const server = createFakeServer({ refuseSettings: ["tcp_user_timeout"] });
      const clock = createClock();
      const { lock, alert, lines, reports } = makeLock(server, clock);

      await lock.acquire();

      expect(lock.isHeld()).to.equal(true);
      const session = server.sessions[0];
      // The other four are still set: each is sent on its own.
      expect(Object.keys(session.settings)).to.have.members([
        "tcp_keepalives_idle",
        "tcp_keepalives_interval",
        "tcp_keepalives_count",
        "idle_session_timeout",
      ]);
      expect(titles(alert)).to.deep.equal([
        "WARNING: Oracle lock takeover may take longer than documented",
      ]);
      const [, message] = alert.calls[0];
      expect(message).to.include("tcp_user_timeout");
      expect(message).to.not.include("permission denied");
      expect(reports).to.deep.equal(["setting-refused"]);
      const refusedLine = lines.find((line) => line.includes("did not take tcp_user_timeout"));
      expect(refusedLine).to.include("42501");
      expect(refusedLine).to.not.include("permission denied");
      const readBack = lines.find((line) => line.includes("in force"));
      expect(readBack).to.include("tcp_keepalives_idle=10").and.to.include("tcp_user_timeout=0");
      await lock.close();
    });

    it("does not warn when a setting's answer timed out but the read-back shows it in force", async () => {
      const server = createFakeServer({ slowSettings: ["idle_session_timeout"] });
      const clock = createClock();
      const { lock, alert } = makeLock(server, clock);

      await lock.acquire();

      expect(alert.calls).to.have.lengthOf(0);
      await lock.close();
    });

    it("does not count as holding when the session ends while its settings are applied", async () => {
      const server = createFakeServer({
        onSet: (session, name) => {
          if (name === "tcp_keepalives_count") server.terminate(session);
        },
      });
      const clock = createClock();
      const { lock, alert, lost, reports, lines } = makeLock(server, clock);

      const taking = tracked(lock.acquire());
      await clock.advance(30 * SECOND);

      expect(taking.settled, "the start does not go on").to.equal(false);
      expect(lock.isHeld()).to.equal(false);
      expect(await lock.confirmHeld()).to.equal(false);
      expect(lost).to.deep.equal(["57P01"]);
      expect(reports).to.deep.equal(["lost"]);
      expect(titles(alert)).to.deep.equal(["CRITICAL: Oracle lost its process lock"]);
      expect(lines.some((line) => line.includes("Holding the lock"))).to.equal(false);
      // Nothing more is sent on the ended session, and no new one is opened.
      const session = server.sessions[0];
      expect(session.queries.slice(-1)).to.deep.equal([SET_SETTING_SQL]);
      expect(server.sessions).to.have.lengthOf(1);
    });

    it("sends no RESOLVED notice when the session it waited for ends while its settings are applied", async () => {
      const server = createFakeServer({
        onSet: (session, name) => {
          if (session.id > 1 && name === "tcp_keepalives_idle") server.terminate(session);
        },
      });
      const clock = createClock();
      const first = makeLock(server, clock);
      await first.lock.acquire();
      const second = makeLock(server, clock);
      const waiting = tracked(second.lock.acquire());
      // Past the waiting alert: asks at 0, 10, …, 100 s.
      await clock.advance(100 * SECOND);
      expect(titles(second.alert)).to.have.lengthOf(1);

      await first.lock.close();
      await clock.advance(30 * SECOND);

      expect(waiting.settled).to.equal(false);
      expect(second.lock.isHeld()).to.equal(false);
      expect(second.lost).to.have.lengthOf(1);
      expect(titles(second.alert)).to.deep.equal([
        "CRITICAL: Another session holds this oracle's process lock",
        "CRITICAL: Oracle lost its process lock",
      ]);
    });

    it("never sets anything on a refused ask, and warns once, when it finally holds", async () => {
      const server = createFakeServer({ refuseSettings: ["tcp_user_timeout"] });
      const clock = createClock();
      const first = makeLock(server, clock);
      await first.lock.acquire();
      const second = makeLock(server, clock);
      tracked(second.lock.acquire());

      // Asks at 0, 10, …, 60 s: 7 refused asks.
      await clock.advance(60 * SECOND);
      const refused = server.sessions.slice(1);
      expect(refused).to.have.lengthOf(7);
      for (const session of refused) expect(session.queries).to.deep.equal([TRY_LOCK_SQL]);
      expect(second.lines.filter((line) => line.includes("did not take"))).to.deep.equal([]);

      await first.lock.close();
      await clock.advance(10 * SECOND);

      expect(second.lock.isHeld()).to.equal(true);
      expect(titles(second.alert).filter((title) => title.startsWith("WARNING"))).to.have.lengthOf(
        1,
      );
      await second.lock.close();
    });
  });

  describe("a second process on the same key", () => {
    it("answers nothing while the first holds it, asks again every 10 s, alerts after 90 s and then hourly", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const first = makeLock(server, clock);
      await first.lock.acquire();

      const second = makeLock(server, clock);
      const waiting = tracked(second.lock.acquire());

      // First ask at 0 s, then every 10 s: at 80 s that is 9 asks and no alert yet.
      await clock.advance(80 * SECOND);
      expect(waiting.settled, "the second process does not go on").to.equal(false);
      expect(second.lock.isHeld()).to.equal(false);
      expect(second.alert.calls).to.have.lengthOf(0);
      // 1 session for the first process, 9 for the second (0, 10, …, 80 s).
      expect(server.sessions).to.have.lengthOf(1 + 9);
      // A refused ask does not keep its connection open.
      expect(server.sessions.slice(1).every((s) => s.ended)).to.equal(true);

      // The ask at 90 s is refused 90 s after the first refusal: one alert.
      await clock.advance(10 * SECOND);
      expect(titles(second.alert)).to.deep.equal([
        "CRITICAL: Another session holds this oracle's process lock",
      ]);
      const [, message] = second.alert.calls[0];
      expect(message).to.include(String(CHAIN_ID)).and.to.include(AGENT);
      expect(message).to.include("another database session");

      // None more within the hour: at 90 + 3,590 = 3,680 s still one.
      await clock.advance(3590 * SECOND);
      expect(second.alert.calls).to.have.lengthOf(1);
      // The first refused ask at or after 90 + 3,600 = 3,690 s repeats it.
      await clock.advance(10 * SECOND);
      expect(second.alert.calls).to.have.lengthOf(2);
      expect(second.reports).to.deep.equal(["held-elsewhere", "held-elsewhere"]);
      expect(waiting.settled).to.equal(false);

      await first.lock.close();
      await clock.advance(10 * SECOND);
      await second.lock.close();
    });

    it("logs its waiting line at most once a minute", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const first = makeLock(server, clock);
      await first.lock.acquire();
      const second = makeLock(server, clock);
      tracked(second.lock.acquire());

      // Asks at 0, 10, …, 120 s: lines at 0, 60 and 120 s.
      await clock.advance(120 * SECOND);

      expect(second.lines.filter((line) => line.includes("Waiting for the lock"))).to.have.lengthOf(
        3,
      );
      await first.lock.close();
      await clock.advance(10 * SECOND);
      await second.lock.close();
    });

    it("takes over within one ask once the first has ended, and says so after its alert", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const first = makeLock(server, clock);
      await first.lock.acquire();
      const second = makeLock(server, clock);
      const waiting = tracked(second.lock.acquire());
      // Past the alert: asks at 0, 10, …, 100 s.
      await clock.advance(100 * SECOND);
      expect(second.alert.calls).to.have.lengthOf(1);

      // The first process's session ends (its process exited): the lock is free at once.
      server.terminate(server.sessions[0]);
      // The next ask is at 110 s.
      await clock.advance(10 * SECOND);

      expect(waiting.settled).to.equal(true);
      expect(second.lock.isHeld()).to.equal(true);
      expect(titles(second.alert)).to.deep.equal([
        "CRITICAL: Another session holds this oracle's process lock",
        "RESOLVED: This oracle now answers for this agent",
      ]);
      // First refused at 0 s, taken at 110 s.
      expect(second.alert.calls[1][1]).to.include("110 s");
      await second.lock.close();
    });

    it("takes over with no alert when the holder is gone before the 90 s", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const first = makeLock(server, clock);
      await first.lock.acquire();
      const second = makeLock(server, clock);
      const waiting = tracked(second.lock.acquire());
      await clock.advance(30 * SECOND);

      await first.lock.close();
      await clock.advance(10 * SECOND);

      expect(waiting.settled).to.equal(true);
      expect(second.alert.calls).to.have.lengthOf(0);
      await second.lock.close();
    });

    it("refuses to be asked twice", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const { lock } = makeLock(server, clock);
      await lock.acquire();

      const again = await lock.acquire().then(
        () => null,
        (error) => error,
      );

      expect(again).to.be.an("error");
      expect(server.sessions).to.have.lengthOf(1);
      await lock.close();
    });
  });

  describe("a database it cannot use", () => {
    // Network-level: the server could not be reached, or is starting or shutting down. The
    // process waits and asks again. PostgreSQL error codes (Appendix A): class 08 is
    // "Connection Exception", 57P01/57P02/57P03 admin_shutdown/crash_shutdown/cannot_connect_now,
    // 53300 too_many_connections. The others are Node's system error codes.
    const waits = [
      ["ECONNREFUSED", codedError("connect ECONNREFUSED", "ECONNREFUSED")],
      ["ETIMEDOUT", codedError("connect ETIMEDOUT", "ETIMEDOUT")],
      ["EHOSTUNREACH", codedError("connect EHOSTUNREACH", "EHOSTUNREACH")],
      ["08006", codedError("connection failure", "08006")],
      ["57P03", codedError("the database system is starting up", "57P03")],
      ["53300", codedError("too many connections", "53300")],
      // Class 53 "Insufficient Resources" and 57014 query_canceled: an overloaded server.
      ["53100", codedError("could not extend file: No space left on device", "53100")],
      ["53200", codedError("out of memory", "53200")],
      ["53400", codedError("configuration limit exceeded", "53400")],
      ["57014", codedError("canceling statement due to statement timeout", "57014")],
      // node-postgres's own errors for a connection that ended or timed out carry no code.
      ["a dropped connection", codedError("Connection terminated unexpectedly")],
      ["a connect timeout", codedError("timeout expired")],
    ];
    for (const [name, error] of waits) {
      it(`waits and asks again on ${name}`, async () => {
        const server = createFakeServer({ connectError: () => error });
        const clock = createClock();
        const { lock } = makeLock(server, clock);
        const waiting = tracked(lock.acquire());

        await clock.advance(30 * SECOND);

        expect(waiting.settled).to.equal(false);
        await lock.close();
      });
    }

    it("alerts after 90 s that it cannot reach its database, naming the code only", async () => {
      const server = createFakeServer({
        connectError: () => codedError("connect ECONNREFUSED 10.0.0.1:5432", "ECONNREFUSED"),
      });
      const clock = createClock();
      const { lock, alert } = makeLock(server, clock);
      tracked(lock.acquire());

      await clock.advance(90 * SECOND);

      expect(titles(alert)).to.deep.equal([
        "CRITICAL: Oracle cannot reach its database to take its lock",
      ]);
      expect(alert.calls[0][1]).to.include("ECONNREFUSED").and.to.not.include("10.0.0.1");
      await lock.close();
    });

    // A fault in the settings: the boot fails, as it did before the lock was taken first.
    // 28000/28P01 invalid_authorization_specification/invalid_password and 3D000
    // invalid_catalog_name (Appendix A); 42501 insufficient_privilege; a certificate the TLS
    // layer refuses; a certificate file that cannot be read; a connection string that does not
    // parse; a server that offers no TLS (node-postgres's own uncoded error).
    const fatal = [
      ["28P01", codedError('password authentication failed for user "oracle"', "28P01")],
      ["28000", codedError("no pg_hba.conf entry for host", "28000")],
      ["3D000", codedError('database "oracle_agent" does not exist', "3D000")],
      ["42501", codedError("permission denied for database", "42501")],
      [
        "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
        codedError("unable to verify", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"),
      ],
      ["CERT_HAS_EXPIRED", codedError("certificate has expired", "CERT_HAS_EXPIRED")],
      ["ENOENT", codedError("ENOENT: no such file, open '/certs/client.key'", "ENOENT")],
      ["ERR_INVALID_URL", codedError("Invalid URL", "ERR_INVALID_URL")],
      ["Error", codedError("The server does not support SSL connections")],
    ];
    for (const [kind, error] of fatal) {
      it(`fails the start on ${kind === "Error" ? "a server with no TLS" : kind}, with the kind and never the driver's words`, async () => {
        const server = createFakeServer({ connectError: () => error });
        const clock = createClock();
        const { lock, lines } = makeLock(server, clock);

        const thrown = await lock.acquire().then(
          () => null,
          (e) => e,
        );

        expect(thrown).to.be.instanceOf(ProcessLockConfigError);
        expect(thrown.message).to.include(kind);
        expect(thrown.message).to.not.include(error.message);
        expect(lines.join("\n")).to.not.include(error.message);
        expect(server.sessions).to.have.lengthOf(0);
      });
    }

    it("waits and asks again when the server cancels the lock statement (statement timeout)", async () => {
      const server = createFakeServer({
        tryLockError: () => codedError("canceling statement due to statement timeout", "57014"),
      });
      const clock = createClock();
      const { lock } = makeLock(server, clock);
      const waiting = tracked(lock.acquire());

      await clock.advance(30 * SECOND);

      expect(waiting.settled).to.equal(false);
      expect(server.sessions.length).to.be.greaterThan(1);
      await lock.close();
    });

    it("fails the start when the lock statement itself is refused for want of a privilege", async () => {
      const server = createFakeServer({
        tryLockError: () => codedError("permission denied for function", "42501"),
      });
      const clock = createClock();
      const { lock } = makeLock(server, clock);

      const thrown = await lock.acquire().then(
        () => null,
        (e) => e,
      );

      expect(thrown).to.be.instanceOf(ProcessLockConfigError);
      expect(server.sessions[0].ended).to.equal(true);
    });
  });

  describe("other chains and agents", () => {
    it("does not block another agent on the same chain, or the same agent on another chain", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const held = makeLock(server, clock);
      await held.lock.acquire();

      const otherAgent = makeLock(server, clock, { agentAddress: OTHER_AGENT });
      const otherChain = makeLock(server, clock, { chainId: 8453 });
      await otherAgent.lock.acquire();
      await otherChain.lock.acquire();

      expect(otherAgent.lock.isHeld()).to.equal(true);
      expect(otherChain.lock.isHeld()).to.equal(true);
      expect(server.locks.size).to.equal(3);
      await Promise.all([held.lock.close(), otherAgent.lock.close(), otherChain.lock.close()]);
    });
  });

  describe("losing it", () => {
    async function holding(options) {
      const server = createFakeServer(options);
      const clock = createClock();
      const made = makeLock(server, clock);
      await made.lock.acquire();
      const session = server.sessions[0];
      session.sleep = clock.sleep;
      return { server, clock, ...made, session };
    }

    it("stops at once when the server ends the session: one alert, one report, one stop", async () => {
      const { server, clock, lock, alert, lost, reports, session } = await holding();

      server.terminate(session);

      expect(lock.isHeld(), "not held from the moment it is told").to.equal(false);
      await clock.settle();
      expect(lost).to.deep.equal(["57P01"]);
      expect(titles(alert)).to.deep.equal(["CRITICAL: Oracle lost its process lock"]);
      expect(alert.calls[0][1]).to.include("57P01");
      expect(reports).to.deep.equal(["lost"]);
    });

    it("stops at once when the client says the connection ended", async () => {
      const { clock, lock, lost, alert, reports, session } = await holding();

      session.ended = true;
      session.emit("end");

      expect(lock.isHeld()).to.equal(false);
      await clock.settle();
      expect(lost).to.deep.equal(["connection-ended"]);
      expect(alert.calls).to.have.lengthOf(1);
      expect(reports).to.deep.equal(["lost"]);
    });

    it("checks once more when a check does not answer, and stops 20 s after the last good one", async () => {
      const { server, clock, lock, lost, alert, reports, session } = await holding();

      server.partition(session);
      // The check due at 10 s does not answer; its own 5 s bound ends it at 15 s, and a second
      // check is sent at once.
      await clock.advance(15 * SECOND);
      expect(lock.isHeld(), "one check that did not answer is not a loss").to.equal(true);
      expect(session.queries.filter((q) => q === PROBE_SQL)).to.have.lengthOf(2);
      // The second check's 5 s bound ends it at 20 s: lost.
      await clock.advance(4 * SECOND);
      expect(lost).to.deep.equal([]);
      await clock.advance(1 * SECOND);
      expect(lock.isHeld()).to.equal(false);
      expect(lost).to.deep.equal(["probe-timeout"]);
      expect(alert.calls).to.have.lengthOf(1);
      expect(reports).to.deep.equal(["lost"]);
      expect(session.ended, "the held connection is closed").to.equal(true);
    });

    it("keeps the lock when the check after a slow one answers", async () => {
      const { clock, lock, lost, session } = await holding();

      // The check at 10 s takes 7 s: its 5 s bound ends it at 15 s; the second check answers.
      session.slowNextProbeMs = 7 * SECOND;
      await clock.advance(30 * SECOND);

      expect(lock.isHeld()).to.equal(true);
      expect(lost).to.deep.equal([]);
      await lock.close();
    });

    it("stops when a check finds the lock no longer held by its session, with no second check", async () => {
      const { server, clock, lock, lost, alert, reports, session } = await holding();

      server.locks.clear();
      await clock.advance(10 * SECOND);

      expect(lock.isHeld()).to.equal(false);
      expect(lost).to.deep.equal(["not-held"]);
      expect(session.queries.filter((q) => q === PROBE_SQL)).to.have.lengthOf(1);
      expect(alert.calls).to.have.lengthOf(1);
      expect(reports).to.deep.equal(["lost"]);
      expect(session.ended).to.equal(true);
    });

    it("checks every 10 s while it holds, and loses nothing while the server answers", async () => {
      const { clock, lock, lost, session } = await holding();

      // 60 s: checks at 10, 20, …, 60 s.
      await clock.advance(60 * SECOND);

      expect(lock.isHeld()).to.equal(true);
      expect(lost).to.deep.equal([]);
      expect(session.queries.filter((q) => q === PROBE_SQL)).to.have.lengthOf(6);
      await lock.close();
    });

    it("tells onLost only once, however many signs of the loss arrive", async () => {
      const { server, clock, lost, alert, session } = await holding();

      server.terminate(session);
      await clock.advance(30 * SECOND);

      expect(lost).to.have.lengthOf(1);
      expect(alert.calls).to.have.lengthOf(1);
    });

    it("gives the alert its full 5 s before stopping, and no longer", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const lost = [];
      const lock = createProcessLock({
        connect: server.connect,
        chainId: CHAIN_ID,
        agentAddress: AGENT,
        alert: () => new Promise(() => {}),
        onLost: (kind) => lost.push(kind),
        sleep: clock.sleep,
        now: clock.now,
        log: () => {},
      });
      await lock.acquire();
      server.terminate(server.sessions[0]);

      await clock.advance(4 * SECOND);
      expect(lost).to.deep.equal([]);
      await clock.advance(1 * SECOND);
      expect(lost).to.deep.equal(["57P01"]);
    });

    it("still ends the process when onLost throws", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const ended = [];
      const lock = createProcessLock({
        connect: server.connect,
        chainId: CHAIN_ID,
        agentAddress: AGENT,
        alert: async () => {},
        onLost: () => {
          throw new Error("flush failed");
        },
        onLostFailed: () => ended.push("exit"),
        sleep: clock.sleep,
        now: clock.now,
        log: () => {},
      });
      await lock.acquire();

      server.terminate(server.sessions[0]);
      await clock.settle();

      expect(ended).to.deep.equal(["exit"]);
    });

    it("lets the drain run beside the alert, and stops once both are done", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const lost = [];
      const lock = createProcessLock({
        connect: server.connect,
        chainId: CHAIN_ID,
        agentAddress: AGENT,
        alert: async () => {},
        // The work under way finishes 2 s after the loss.
        drain: () => clock.sleep(2 * SECOND),
        onLost: (kind) => lost.push(kind),
        sleep: clock.sleep,
        now: clock.now,
        log: () => {},
      });
      await lock.acquire();
      server.terminate(server.sessions[0]);

      await clock.advance(2 * SECOND - 1);
      expect(lost, "the drain is not done").to.deep.equal([]);
      await clock.advance(1);
      expect(lost).to.deep.equal(["57P01"]);
    });

    it("stops 5 s after the loss in all when neither the alert nor the drain is done, not 5 + 5", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const lost = [];
      const lock = createProcessLock({
        connect: server.connect,
        chainId: CHAIN_ID,
        agentAddress: AGENT,
        alert: () => new Promise(() => {}),
        drain: () => new Promise(() => {}),
        onLost: (kind) => lost.push(kind),
        sleep: clock.sleep,
        now: clock.now,
        log: () => {},
      });
      await lock.acquire();
      server.terminate(server.sessions[0]);

      // One bound of TIMINGS.lostWaitMs (5 s) covers the alert and the drain together.
      await clock.advance(5 * SECOND - 1);
      expect(lost).to.deep.equal([]);
      await clock.advance(1);
      expect(lost).to.deep.equal(["57P01"]);
    });

    it("still stops when the drain throws", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const lost = [];
      const lock = createProcessLock({
        connect: server.connect,
        chainId: CHAIN_ID,
        agentAddress: AGENT,
        alert: async () => {},
        drain: () => {
          throw new Error("drain failed");
        },
        onLost: (kind) => lost.push(kind),
        sleep: clock.sleep,
        now: clock.now,
        log: () => {},
      });
      await lock.acquire();
      server.terminate(server.sessions[0]);
      await clock.settle();

      expect(lost).to.deep.equal(["57P01"]);
    });
  });

  describe("the check before a send", () => {
    async function holding() {
      const server = createFakeServer();
      const clock = createClock();
      const made = makeLock(server, clock);
      await made.lock.acquire();
      const session = server.sessions[0];
      session.sleep = clock.sleep;
      const mutex = guardMutex(new Mutex(), made.lock.confirmHeld);
      const probes = () => session.queries.filter((q) => q === PROBE_SQL).length;
      return { server, clock, ...made, session, mutex, probes };
    }

    it("runs the work with no extra check while the last answered check is under 15 s old", async () => {
      const { clock, mutex, probes, lost } = await holding();

      // The periodic check sent at 10 s answers. 14.999 s after that send the time is fresh.
      await clock.advance(10 * SECOND);
      expect(probes()).to.equal(1);
      clock.jump(15 * SECOND - 1);

      expect(await mutex.runExclusive(async () => "sent")).to.equal("sent");
      expect(probes(), "no check of its own").to.equal(1);
      expect(lost).to.deep.equal([]);
    });

    it("checks once when the time is 15 s old, runs the work when the lock is held, and is fresh again", async () => {
      const { clock, lock, mutex, probes, lost } = await holding();

      // The lock statement was sent at 0 s; the event loop stops and no periodic check runs.
      clock.jump(15 * SECOND);

      expect(await mutex.runExclusive(async () => "sent")).to.equal("sent");
      expect(probes(), "one check before the work").to.equal(1);
      // That check, sent at 15 s, answered: the next work at 15 s needs none.
      expect(await mutex.runExclusive(async () => "sent again")).to.equal("sent again");
      expect(probes()).to.equal(1);
      expect(lock.isHeld()).to.equal(true);
      expect(lost).to.deep.equal([]);
    });

    it("never runs the work when the check finds the lock gone, and tells the loss once", async () => {
      const { server, clock, mutex, probes, lost, alert, reports } = await holding();
      clock.jump(15 * SECOND);
      server.locks.clear();
      const ran = [];

      // Two pieces of work wait their turn; one check answers for both.
      const results = await Promise.all([
        mutex.runExclusive(async () => ran.push("first")).catch((error) => error),
        mutex.runExclusive(async () => ran.push("second")).catch((error) => error),
      ]);
      await clock.settle();

      expect(results[0]).to.be.instanceOf(ProcessLockLostError);
      expect(results[1]).to.be.instanceOf(ProcessLockLostError);
      expect(ran).to.deep.equal([]);
      expect(probes()).to.equal(1);
      expect(lost).to.deep.equal(["not-held"]);
      expect(titles(alert)).to.deep.equal(["CRITICAL: Oracle lost its process lock"]);
      expect(reports).to.deep.equal(["lost"]);
    });

    it("checks once more when its check does not answer, and refuses when that one does not either", async () => {
      const { server, clock, mutex, probes, lost, session } = await holding();
      clock.jump(15 * SECOND);
      server.partition(session);
      const ran = [];

      const work = tracked(mutex.runExclusive(async () => ran.push("sent")));
      // The check sent at 15 s is given up at 20 s; one more is sent at once. The periodic check
      // that wakes on the way joins it rather than sending its own.
      await clock.advance(5 * SECOND);
      expect(probes()).to.equal(2);
      expect(work.settled).to.equal(false);
      // That one is given up at 25 s: the work is refused and the loss told.
      await clock.advance(5 * SECOND);

      expect(work.error).to.be.instanceOf(ProcessLockLostError);
      expect(ran).to.deep.equal([]);
      expect(probes()).to.equal(2);
      expect(lost).to.deep.equal(["probe-timeout"]);
    });

    it("runs the work when the check after a slow one answers", async () => {
      const { clock, mutex, probes, lost, session } = await holding();
      clock.jump(15 * SECOND);
      // Its check takes 7 s: given up at 20 s; the one more check answers at once.
      session.slowNextProbeMs = 7 * SECOND;

      const work = tracked(mutex.runExclusive(async () => "sent"));
      await clock.advance(5 * SECOND);

      expect(work.settled).to.equal(true);
      expect(work.error).to.equal(null);
      expect(probes()).to.equal(2);
      expect(lost).to.deep.equal([]);
    });

    it("does not count a stalled event loop as a loss: the next check decides", async () => {
      const { clock, lock, probes, lost } = await holding();

      // The loop stops for 25 s; the periodic check due at 10 s then wakes and is sent.
      clock.jump(25 * SECOND);
      await clock.advance(0);

      expect(probes()).to.equal(1);
      expect(lock.isHeld()).to.equal(true);
      expect(lost).to.deep.equal([]);
    });

    it("sends each check 10 s after the one before was sent, however long that one took", async () => {
      const { clock, lock, session } = await holding();
      const sentAt = [];
      const query = session.client.query;
      session.client.query = (text, values) => {
        if (text === PROBE_SQL) sentAt.push(clock.now());
        return query(text, values);
      };

      // The check at 10 s takes 4 s to answer; the next is sent at 20 s, not 24 s.
      session.slowNextProbeMs = 4 * SECOND;
      await clock.advance(30 * SECOND);

      expect(sentAt).to.deep.equal([10 * SECOND, 20 * SECOND, 30 * SECOND]);
      expect(lock.isHeld()).to.equal(true);
      await lock.close();
    });

    it("pins the bounds against the server's own (values only)", () => {
      // A healthy holder's check is sent every 10 s and answers within 5 s, so the time of its
      // last answered check is never 10 + 5 = 15 s old while it runs on time: it pays nothing.
      expect(TIMINGS.freshMs).to.equal(TIMINGS.probeMs + TIMINGS.probeTimeoutMs);
      expect(TIMINGS.freshMs).to.equal(15 * SECOND);
      // Work starts under the transaction mutex at most 15 s after a check that found the lock
      // held was sent; a holder that went silent is dropped by the server no sooner than 25 s
      // after that sending (tcp_user_timeout): 10 s still to run.
      expect(TCP_USER_TIMEOUT_MS - TIMINGS.freshMs).to.equal(10 * SECOND);
      // The periodic check decides a loss by 10 + 5 + 5 = 20 s after its last answered send,
      // before the server would drop a silent holder. The process then exits within 5 s.
      expect(TIMINGS.probeMs + 2 * TIMINGS.probeTimeoutMs).to.be.lessThan(TCP_USER_TIMEOUT_MS);
      expect(TIMINGS.lostWaitMs).to.equal(5 * SECOND);
    });
  });

  describe("closing it", () => {
    it("does not hang on a connection whose end never answers: 5 s at most", async () => {
      const server = createFakeServer({ endHangs: true });
      const clock = createClock();
      const { lock } = makeLock(server, clock);
      await lock.acquire();

      const closing = tracked(lock.close());
      await clock.advance(5 * SECOND - 1);
      expect(closing.settled).to.equal(false);
      await clock.advance(1);
      expect(closing.settled).to.equal(true);
      expect(closing.error).to.equal(null);
      expect(lock.isHeld()).to.equal(false);
    });

    it("ends a wait for the lock with an error, never as though the lock were taken", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const first = makeLock(server, clock);
      await first.lock.acquire();
      const second = makeLock(server, clock);
      const waiting = tracked(second.lock.acquire());
      await clock.advance(5 * SECOND);
      expect(waiting.settled).to.equal(false);

      await second.lock.close();
      await clock.advance(10 * SECOND);

      expect(waiting.settled).to.equal(true);
      expect(waiting.error).to.be.instanceOf(Error);
      expect(waiting.error.message).to.equal("The process lock was closed before it was taken.");
      expect(second.lock.isHeld()).to.equal(false);
    });
  });

  describe("the driver's own words for a connection that ended or did not answer", () => {
    it("are the words the installed driver writes", () => {
      const { NETWORK_MESSAGES } = require("../src/oracleState/processLock");
      const driver = require("node:fs").readFileSync(require.resolve("pg/lib/client.js"), "utf8");

      expect([...NETWORK_MESSAGES]).to.have.length.above(0);
      for (const words of NETWORK_MESSAGES) {
        expect(driver, words).to.include(`new Error('${words}')`);
      }
    });
  });

  describe("the transaction lock", () => {
    it("runs the work while the process lock is held, and refuses it once it is not", async () => {
      let held = true;
      const mutex = guardMutex(new Mutex(), () => held);

      expect(await mutex.runExclusive(async () => "sent")).to.equal("sent");
      held = false;
      let ran = false;
      const refused = await mutex
        .runExclusive(async () => {
          ran = true;
        })
        .then(
          () => null,
          (error) => error,
        );

      expect(ran).to.equal(false);
      expect(refused).to.be.instanceOf(ProcessLockLostError);
    });

    it("refuses work that was waiting for the mutex when the lock went", async () => {
      let held = true;
      const mutex = guardMutex(new Mutex(), () => held);
      let release;
      const first = mutex.runExclusive(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      let ran = false;
      const second = mutex.runExclusive(async () => {
        ran = true;
      });
      await new Promise((resolve) => setImmediate(resolve));

      held = false;
      release();
      await first;
      const refused = await second.then(
        () => null,
        (error) => error,
      );

      expect(ran).to.equal(false);
      expect(refused).to.be.instanceOf(ProcessLockLostError);
    });

    it("says when work already inside it has finished", async () => {
      const mutex = guardMutex(new Mutex(), () => true);
      let release;
      const inside = mutex.runExclusive(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      let freed = false;
      const waiting = mutex.waitForUnlock().then(() => {
        freed = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(freed).to.equal(false);

      release();
      await inside;
      await waiting;

      expect(freed).to.equal(true);
    });
  });

  describe("the wait after a loss", () => {
    it("keeps the process alive until it is told, so it ends with status 1 and not 0", async function () {
      this.timeout(15 * SECOND);
      // A holder whose connection ends, whose alert never answers and which has nothing else to
      // keep it alive. With a wait that does not hold the event loop open, Node would exit with
      // status 0 before onLost runs, and a supervisor that restarts only on failure would not
      // restart it. With the module's own wait, onLost runs after TIMINGS.lostWaitMs (5 s).
      const modulePath = path.resolve(__dirname, "../src/oracleState/processLock.js");
      const script = `
        const m = require(${JSON.stringify(modulePath)});
        let ended;
        const lock = m.createProcessLock({
          chainId: 84532,
          agentAddress: ${JSON.stringify(AGENT)},
          connect: async () => ({
            on(event, fn) { if (event === "end") ended = fn; },
            async query(text, values) {
              if (text === m.TRY_LOCK_SQL) return { rows: [{ taken: true }] };
              if (text === m.SET_SETTING_SQL) return { rows: [{}] };
              if (text === m.READ_SETTINGS_SQL) {
                return { rows: m.SESSION_SETTINGS.map(([name, setting]) => ({ name, setting })) };
              }
              throw new Error("unexpected");
            },
            async end() {},
          }),
          alert: () => new Promise(() => {}),
          onLost: () => process.exit(1),
          log: () => {},
        });
        lock.acquire().then(() => ended());
      `;
      const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
      try {
        const code = await new Promise((resolve) => {
          child.on("exit", (exitCode) => resolve(exitCode));
        });
        expect(code).to.equal(1);
      } finally {
        child.kill("SIGKILL");
      }
    });
  });

  describe("the waiter's sleep", () => {
    it("keeps a waiting process alive when nothing else does", async function () {
      this.timeout(10 * SECOND);
      // A process whose only work is to wait for the lock, with the module's own sleep. With a
      // sleep that does not hold the event loop open, Node would exit (status 0) at the first
      // refused ask, and a supervisor that restarts only on failure would not restart it.
      const modulePath = path.resolve(__dirname, "../src/oracleState/processLock.js");
      const script = `
        const { createProcessLock, TRY_LOCK_SQL } = require(${JSON.stringify(modulePath)});
        const lock = createProcessLock({
          chainId: 84532,
          agentAddress: ${JSON.stringify(AGENT)},
          connect: async () => ({
            on() {},
            async query(text) {
              if (text !== TRY_LOCK_SQL) throw new Error("unexpected");
              process.stdout.write("asked\\n");
              return { rows: [{ taken: false }] };
            },
            async end() {},
          }),
          alert: async () => {},
          onLost: () => {},
          log: () => {},
        });
        lock.acquire();
      `;
      const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
      });
      try {
        // 1.5 s: long past the first ask, well inside the 10 s wait before the next.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(output).to.include("asked");
        expect(child.exitCode, "still running").to.equal(null);
      } finally {
        child.kill("SIGKILL");
      }
    });
  });

  describe("the statements, on a real PostgreSQL (PGlite)", () => {
    // PGlite is one session, so it cannot show two processes contending; the fake above does.
    // What it shows: each statement parses and answers in the shape the module reads, and the
    // check sees the lock its own session took (with the real, negative key) and no other.
    let db;

    beforeEach(async () => {
      const { PGlite } = require("@electric-sql/pglite");
      db = new PGlite();
    });

    afterEach(async () => {
      await db.close();
    });

    const KEY = processLockKey(CHAIN_ID, AGENT);
    const params = [KEY.classId, KEY.objKey];

    it("takes the lock with the real key, and the check counts it once", async () => {
      expect(KEY.objKey).to.be.lessThan(0);

      const taken = await db.query(TRY_LOCK_SQL, params);
      const probe = await db.query(PROBE_SQL, params);

      expect(taken.rows).to.deep.equal([{ taken: true }]);
      expect(probe.rows).to.deep.equal([{ held: 1 }]);
    });

    it("counts nothing for a key its session does not hold, or once it is released", async () => {
      const other = processLockKey(CHAIN_ID, OTHER_AGENT);
      await db.query(TRY_LOCK_SQL, [other.classId, other.objKey]);

      expect((await db.query(PROBE_SQL, params)).rows).to.deep.equal([{ held: 0 }]);

      await db.query(TRY_LOCK_SQL, params);
      await db.query("SELECT pg_advisory_unlock($1, $2)", params);
      expect((await db.query(PROBE_SQL, params)).rows).to.deep.equal([{ held: 0 }]);
    });

    it("counts nothing for a shared lock or a transaction-level one on the same key", async () => {
      await db.query("SELECT pg_try_advisory_lock_shared($1, $2)", params);
      expect((await db.query(PROBE_SQL, params)).rows).to.deep.equal([{ held: 0 }]);
      await db.query("SELECT pg_advisory_unlock_shared($1, $2)", params);

      // Taken in its own statement, a transaction-level lock is gone when the statement ends.
      await db.query("SELECT pg_try_advisory_xact_lock($1, $2)", params);
      expect((await db.query(PROBE_SQL, params)).rows).to.deep.equal([{ held: 0 }]);
    });

    it("sets each session setting and reads all five back", async () => {
      for (const [name, value] of SESSION_SETTINGS) {
        const { rows } = await db.query(SET_SETTING_SQL, [name, value]);
        expect(rows).to.have.lengthOf(1);
      }

      const { rows } = await db.query(READ_SETTINGS_SQL, [SESSION_SETTINGS.map(([name]) => name)]);

      expect(Object.fromEntries(rows.map((row) => [row.name, row.setting]))).to.deep.equal(
        Object.fromEntries(SESSION_SETTINGS),
      );
    });

    it("holds the lock through the module itself, and keeps it across its checks", async () => {
      const clock = createClock();
      const lines = [];
      const lock = createProcessLock({
        connect: async () => ({
          on() {},
          query: (text, values) => db.query(text, values),
          end: async () => {},
        }),
        chainId: CHAIN_ID,
        agentAddress: AGENT,
        alert: async () => {
          throw new Error("no alert expected");
        },
        onLost: () => {
          throw new Error("not lost");
        },
        sleep: clock.sleep,
        now: clock.now,
        log: (line) => lines.push(line),
      });

      await lock.acquire();
      // Three checks: at 10, 20 and 30 s.
      await clock.advance(30 * SECOND);

      expect(lock.isHeld()).to.equal(true);
      expect(lines.join("\n")).to.include(
        "in force: tcp_keepalives_idle=10 tcp_keepalives_interval=5 tcp_keepalives_count=3 tcp_user_timeout=25000 idle_session_timeout=60000",
      );
      await lock.close();
    });
  });
});
