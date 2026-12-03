"use strict";

const { expect } = require("chai");
const crypto = require("node:crypto");
const { Mutex } = require("async-mutex");

const {
  LOCK_CLASS_ID,
  SESSION_SETTINGS,
  TIMINGS,
  ProcessLockLostError,
  createProcessLock,
  guardMutex,
  processLockKey,
} = require("../src/oracleState/processLock");

// One process answers per chain and agent contract: the oracle holds a Postgres session-level
// advisory lock for them while it runs. These tests model the server's lock table and its
// sessions in memory, so two processes can contend for one key.

const CHAIN_ID = 84532;
const AGENT = "0x4a0C7e5807f9174499a8F56F2C69c61b39a4c64D";
const OTHER_AGENT = "0x36ec08471f2b995024967204d7542713cfaf5fa4";
const SECOND = 1000;

/**
 * A server with one advisory lock table and any number of sessions. `connect()` opens a session;
 * the lock is the one the oracle asks for, `pg_try_advisory_lock(int4, int4)`.
 */
function createFakeServer({ refuseSettings = [], refuseConnect = false } = {}) {
  const locks = new Map();
  const sessions = [];

  function release(session) {
    for (const [key, holder] of locks) if (holder === session) locks.delete(key);
  }

  function connect() {
    if (refuseConnect) {
      const error = new Error("connect ECONNREFUSED");
      error.code = "ECONNREFUSED";
      return Promise.reject(error);
    }
    const listeners = { error: [], end: [] };
    const session = {
      id: sessions.length + 1,
      ended: false,
      broken: false,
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
        if (session.ended) throw new Error("Client was closed and is not queryable");
        if (session.broken) {
          const error = new Error("Query read timeout");
          error.code = "QUERY_TIMEOUT";
          throw error;
        }
        if (/set_config/.test(text)) {
          const [name, value] = values;
          if (refuseSettings.includes(name)) {
            const error = new Error(`permission denied to set parameter "${name}"`);
            error.code = "42501";
            throw error;
          }
          session.settings[name] = value;
          return { rows: [{ set_config: value }] };
        }
        if (/FROM pg_settings/.test(text)) {
          const [names] = values;
          return {
            rows: names.map((name) => ({ name, setting: session.settings[name] ?? "0" })),
          };
        }
        if (/pg_try_advisory_lock/.test(text)) {
          const key = values.join(",");
          const holder = locks.get(key);
          if (holder === undefined || holder === session) {
            locks.set(key, session);
            return { rows: [{ taken: true }] };
          }
          return { rows: [{ taken: false }] };
        }
        if (/FROM pg_locks/.test(text)) {
          const holder = locks.get(values.join(","));
          return { rows: [{ held: holder === session ? 1 : 0 }] };
        }
        throw new Error(`unexpected query: ${text}`);
      },
      async end() {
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
      const error = new Error("terminating connection due to administrator command");
      error.code = "57P01";
      session.emit("error", error);
      session.emit("end");
    },
    /** The network to the session is gone: the client is not told; its queries time out. */
    partition(session) {
      session.broken = true;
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
      nowMs = next.due;
      next.resolve();
      await settle();
    }
    nowMs = end;
    await settle();
  }

  return { sleep, now: () => nowMs, advance, settle };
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
  const lock = createProcessLock({
    connect: server.connect,
    chainId: CHAIN_ID,
    agentAddress: AGENT,
    alert,
    report: (kind) => reports.push(kind),
    onLost: (kind) => lost.push(kind),
    sleep: clock.sleep,
    now: clock.now,
    log: () => {},
    ...overrides,
  });
  return { lock, alert, reports, lost };
}

function tracked(promise) {
  const state = { settled: false };
  promise.then(
    () => {
      state.settled = true;
    },
    () => {
      state.settled = true;
    },
  );
  return state;
}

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

    it("is one key for the agent address in any letter case, and the chain id as a bigint", () => {
      expect(
        processLockKey(BigInt(CHAIN_ID), AGENT.toUpperCase().replace("0X", "0x")),
      ).to.deep.equal(processLockKey(CHAIN_ID, AGENT.toLowerCase()));
    });

    it("is another key on another chain, and for another agent", () => {
      const key = processLockKey(CHAIN_ID, AGENT);
      expect(processLockKey(8453, AGENT).objKey).to.not.equal(key.objKey);
      expect(processLockKey(CHAIN_ID, OTHER_AGENT).objKey).to.not.equal(key.objKey);
    });

    it("refuses a chain id or an agent address it cannot read", () => {
      expect(() => processLockKey(undefined, AGENT)).to.throw(/chain id/);
      expect(() => processLockKey(CHAIN_ID, "0x1234")).to.throw(/agent address/);
    });
  });

  describe("taking it", () => {
    it("takes the lock when no one holds it, after setting the session's keep-alives", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const { lock, alert } = makeLock(server, clock);

      await lock.acquire();

      expect(lock.isHeld()).to.equal(true);
      expect(server.holderOf(processLockKey(CHAIN_ID, AGENT))).to.equal(server.sessions[0]);
      const session = server.sessions[0];
      // The five settings, each sent on its own, all before the lock is asked for.
      expect(session.settings).to.deep.equal(Object.fromEntries(SESSION_SETTINGS));
      const lockAt = session.queries.findIndex((q) => /pg_try_advisory_lock/.test(q));
      const lastSet = session.queries.map((q) => /set_config/.test(q)).lastIndexOf(true);
      expect(lastSet).to.be.lessThan(lockAt);
      expect(session.queries.filter((q) => /set_config/.test(q))).to.have.lengthOf(5);
      expect(alert.calls).to.have.lengthOf(0);
      await lock.close();
    });

    it("bounds a vanished holder: keep-alives at 10 s, every 5 s, 3 probes, 25 s, idle 60 s", () => {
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
      // The holder probes every 10 s with a 5 s query timeout, so it learns of a loss within
      // 10 + 5 = 15 s of its last good probe, before the server frees the lock 25 s after it.
      expect(TIMINGS.probeMs + TIMINGS.probeTimeoutMs).to.equal(15 * SECOND);
      expect(TIMINGS.probeMs + TIMINGS.probeTimeoutMs).to.be.lessThan(25 * SECOND);
      // A live holder is never idle near the server's 60 s.
      expect(TIMINGS.probeMs).to.be.lessThan(60 * SECOND);
      // A waiter asks every 10 s: from a vanished holder to the next holder, 25 s for the server
      // to free the lock, at most 10 s to the next ask and 10 s to connect: 45 s.
      expect(TIMINGS.retryMs).to.equal(10 * SECOND);
      expect(TIMINGS.connectTimeoutMs).to.equal(10 * SECOND);
      expect(25 * SECOND + TIMINGS.retryMs + TIMINGS.connectTimeoutMs).to.equal(45 * SECOND);
    });

    it("still takes the lock when the server refuses a setting, warns once and logs what it accepted", async () => {
      const server = createFakeServer({ refuseSettings: ["tcp_user_timeout"] });
      const clock = createClock();
      const lines = [];
      const { lock, alert } = makeLock(server, clock, { log: (line) => lines.push(line) });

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
      expect(alert.calls).to.have.lengthOf(1);
      const [title, message] = alert.calls[0];
      expect(title).to.equal("WARNING: Oracle lock takeover may take longer than documented");
      expect(message).to.include("tcp_user_timeout");
      expect(message).to.not.include("permission denied");
      const refusedLine = lines.find((line) => line.includes("refused"));
      expect(refusedLine).to.include("tcp_user_timeout").and.to.include("42501");
      expect(refusedLine).to.not.include("permission denied");
      // The values in force are read back and logged, the refused one as the server has it.
      const readBack = lines.find((line) => line.includes("in force"));
      expect(readBack).to.include("tcp_keepalives_idle=10").and.to.include("tcp_user_timeout=0");
      await lock.close();
    });
  });

  describe("a second process on the same key", () => {
    it("answers nothing while the first holds it, asks again every 10 s and alerts once after 90 s", async () => {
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
      const asks = () =>
        server.sessions.filter((s) => s.queries.some((q) => /pg_try_advisory_lock/.test(q))).length;
      // 1 for the first process, 9 for the second (0, 10, …, 80 s).
      expect(asks()).to.equal(1 + 9);
      // A refused ask does not keep its connection open.
      expect(server.sessions.slice(1).every((s) => s.ended)).to.equal(true);

      // The ask at 90 s is refused 90 s after the first refusal: one alert.
      await clock.advance(10 * SECOND);
      expect(second.alert.calls).to.have.lengthOf(1);
      const [title, message] = second.alert.calls[0];
      expect(title).to.equal("CRITICAL: Another oracle is answering for this agent");
      expect(message).to.include(String(CHAIN_ID)).and.to.include(AGENT);

      // And no more, however long it waits: 10 more minutes.
      await clock.advance(600 * SECOND);
      expect(second.alert.calls).to.have.lengthOf(1);
      expect(second.reports).to.deep.equal(["held-elsewhere"]);
      expect(waiting.settled).to.equal(false);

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
      await server.terminate(server.sessions[0]);
      // The next ask is at 110 s.
      await clock.advance(10 * SECOND);

      expect(waiting.settled).to.equal(true);
      expect(second.lock.isHeld()).to.equal(true);
      expect(second.alert.calls).to.have.lengthOf(2);
      const [title, message] = second.alert.calls[1];
      expect(title).to.equal("RESOLVED: This oracle now answers for this agent");
      // First refused at 0 s, taken at 110 s.
      expect(message).to.include("110 s");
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

    it("alerts in the database's words when it cannot connect for 90 s, and never takes the lock", async () => {
      const server = createFakeServer({ refuseConnect: true });
      const clock = createClock();
      const { lock, alert } = makeLock(server, clock);
      const waiting = tracked(lock.acquire());

      await clock.advance(90 * SECOND);

      expect(waiting.settled).to.equal(false);
      expect(alert.calls).to.have.lengthOf(1);
      expect(alert.calls[0][0]).to.equal(
        "CRITICAL: Oracle cannot reach its database to take its lock",
      );
      expect(alert.calls[0][1]).to.include("ECONNREFUSED");
      await lock.close();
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
    async function holding() {
      const server = createFakeServer();
      const clock = createClock();
      const made = makeLock(server, clock);
      await made.lock.acquire();
      return { server, clock, ...made, session: server.sessions[0] };
    }

    it("stops at once when the server ends the session", async () => {
      const { server, clock, lock, alert, lost, session } = await holding();

      server.terminate(session);

      expect(lock.isHeld(), "not held from the moment it is told").to.equal(false);
      await clock.settle();
      expect(lost).to.deep.equal(["57P01"]);
      expect(alert.calls).to.have.lengthOf(1);
      expect(alert.calls[0][0]).to.equal("CRITICAL: Oracle lost its process lock");
      expect(alert.calls[0][1]).to.include("57P01");
    });

    it("stops when the client says the connection ended", async () => {
      const { clock, lock, lost, session } = await holding();

      session.ended = true;
      session.emit("end");

      expect(lock.isHeld()).to.equal(false);
      await clock.settle();
      expect(lost).to.deep.equal(["connection-ended"]);
    });

    it("stops when a probe times out, within one probe interval", async () => {
      const { server, clock, lock, lost, alert, session } = await holding();

      server.partition(session);
      // The next probe is due 10 s after the lock was taken; its query fails (the 5 s query
      // timeout is the client's, the fake fails it at once).
      await clock.advance(10 * SECOND);

      expect(lock.isHeld()).to.equal(false);
      expect(lost).to.deep.equal(["QUERY_TIMEOUT"]);
      expect(alert.calls).to.have.lengthOf(1);
    });

    it("stops when a probe finds the lock no longer held by its session", async () => {
      const { server, clock, lock, lost } = await holding();

      server.locks.clear();
      await clock.advance(10 * SECOND);

      expect(lock.isHeld()).to.equal(false);
      expect(lost).to.deep.equal(["not-held"]);
    });

    it("probes every 10 s while it holds, and loses nothing while the server answers", async () => {
      const { clock, lock, lost, session } = await holding();

      // 60 s: probes at 10, 20, …, 60 s.
      await clock.advance(60 * SECOND);

      expect(lock.isHeld()).to.equal(true);
      expect(lost).to.deep.equal([]);
      expect(session.queries.filter((q) => /FROM pg_locks/.test(q))).to.have.lengthOf(6);
      await lock.close();
    });

    it("tells onLost only once, however many signs of the loss arrive", async () => {
      const { server, clock, lost, alert, session } = await holding();

      server.terminate(session);
      await clock.advance(30 * SECOND);

      expect(lost).to.have.lengthOf(1);
      expect(alert.calls).to.have.lengthOf(1);
    });

    it("waits at most 5 s for the alert before stopping", async () => {
      const server = createFakeServer();
      const clock = createClock();
      const lost = [];
      const lock = createProcessLock({
        connect: server.connect,
        chainId: CHAIN_ID,
        agentAddress: AGENT,
        alert: () => new Promise(() => {}),
        report: () => {},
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
  });

  describe("the transaction lock", () => {
    it("runs the work while the process lock is held", async () => {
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
  });
});
