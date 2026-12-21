"use strict";

const { expect } = require("chai");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const {
  AGENT_IDENTITY_SQL,
  SHARED_GRANTS,
  SHARED_GRANTS_SQL,
  SHARED_TABLES,
  SHARED_TABLES_SQL,
  changedSharedTables,
  checkDatabaseIdentity,
  constantLiteral,
  identityLine,
  missingSharedGrants,
  queryOnceWith,
  sharedQueryFrom,
} = require("../src/databaseIdentity");

// The oracle connects to its own database with its own role, and reads and writes a few tables of
// the database it shares with sense-ai-core. A missing grant there is quiet (the Brain reads and
// the activity writes catch their refusals), so the boot says once which role it connected as and
// which shared grants it lacks. These tests run the statements on a real PostgreSQL (PGlite),
// under a role that holds the grants and under roles that lack some.

const { errorKind } = require("../src/errorDescription");

const ROLE = "senseai_oracle";
const ALL_GRANTS = [
  "GRANT USAGE ON SCHEMA senseai TO senseai_oracle_group",
  "GRANT SELECT ON senseai.market_news, senseai.asset_directory, senseai.sentiment_history, senseai.macro_sentiment_history TO senseai_oracle_group",
  "GRANT INSERT, UPDATE (metrics) ON senseai.sentiment_history TO senseai_oracle_group",
  "GRANT INSERT ON senseai.daily_activity TO senseai_oracle_group",
];
const TABLES = [
  "CREATE TABLE senseai.market_news (id int)",
  "CREATE TABLE senseai.asset_directory (id int)",
  "CREATE TABLE senseai.sentiment_history (id int, metrics jsonb, score int)",
  "CREATE TABLE senseai.macro_sentiment_history (id int)",
  "CREATE TABLE senseai.daily_activity (id int)",
  "CREATE TABLE senseai.rate_limits (id int)",
];

/** A logger that keeps what it is given, by level. */
function recordingLogger() {
  const lines = { log: [], warn: [], error: [] };
  return {
    lines,
    log: (line) => lines.log.push(line),
    warn: (line) => lines.warn.push(line),
    error: (line) => lines.error.push(line),
  };
}

describe("databaseIdentity", () => {
  describe("the statements, on a real PostgreSQL (PGlite)", () => {
    let db;

    /** Creates the shared schema with `tables`, grants `grants` to the group, and acts as the role. */
    async function setUp({ tables = TABLES, grants = ALL_GRANTS, attached = [] } = {}) {
      await db.exec(
        [
          "CREATE SCHEMA senseai",
          ...tables,
          ...attached,
          "CREATE ROLE senseai_oracle_group NOLOGIN",
          `CREATE ROLE ${ROLE} LOGIN IN ROLE senseai_oracle_group`,
          ...grants,
          `SET ROLE ${ROLE}`,
        ].join(";\n"),
      );
    }

    const query = (text) => db.query(text);

    beforeEach(async () => {
      const { PGlite } = require("@electric-sql/pglite");
      db = new PGlite();
    });

    afterEach(async () => {
      await db.close();
    });

    it("reads the role and the database it is connected as", async () => {
      await setUp();
      const { rows } = await db.query(AGENT_IDENTITY_SQL);

      expect(rows).to.have.length(1);
      expect(rows[0].role).to.equal(ROLE);
      expect(rows[0].database).to.be.a("string").and.not.equal("");
    });

    it("finds every shared grant held through the group role", async () => {
      await setUp();
      const { rows } = await db.query(SHARED_GRANTS_SQL);

      expect(missingSharedGrants(rows[0])).to.deep.equal([]);
    });

    it("names each grant the role lacks, and only those", async () => {
      await setUp({
        grants: [
          "GRANT USAGE ON SCHEMA senseai TO senseai_oracle_group",
          "GRANT SELECT ON senseai.market_news, senseai.sentiment_history, senseai.macro_sentiment_history TO senseai_oracle_group",
          // INSERT on sentiment_history, but UPDATE on a column other than metrics.
          "GRANT INSERT, UPDATE (score) ON senseai.sentiment_history TO senseai_oracle_group",
          "GRANT INSERT ON senseai.daily_activity TO senseai_oracle_group",
        ],
      });
      const { rows } = await db.query(SHARED_GRANTS_SQL);

      expect(missingSharedGrants(rows[0])).to.deep.equal([
        "SELECT on senseai.asset_directory",
        "UPDATE (metrics) on senseai.sentiment_history",
      ]);
    });

    it("names a missing schema grant, which every table read needs", async () => {
      await setUp({ grants: ALL_GRANTS.slice(1) });
      const { rows } = await db.query(SHARED_GRANTS_SQL);

      expect(missingSharedGrants(rows[0])).to.deep.equal(["USAGE on schema senseai"]);
    });

    it("answers for a table that does not exist, rather than failing the whole read", async () => {
      await setUp({
        tables: TABLES.filter((t) => !t.includes("daily_activity")),
        grants: ALL_GRANTS.filter((g) => !g.includes("daily_activity")),
      });
      const { rows } = await db.query(SHARED_GRANTS_SQL);

      expect(missingSharedGrants(rows[0])).to.deep.equal([
        "INSERT on senseai.daily_activity (no such table)",
      ]);
    });

    it("says a column may be what is missing when the table is there", async () => {
      await setUp({
        tables: TABLES.map((t) => t.replace("metrics jsonb", "payload jsonb")),
        grants: ALL_GRANTS.map((g) => g.replace("INSERT, UPDATE (metrics)", "INSERT")),
      });
      const { rows } = await db.query(SHARED_GRANTS_SQL);

      expect(missingSharedGrants(rows[0])).to.deep.equal([
        "UPDATE (metrics) on senseai.sentiment_history (no such table or column)",
      ]);
    });

    it("answers when the shared schema does not exist at all", async () => {
      await db.exec(`CREATE ROLE ${ROLE} LOGIN; SET ROLE ${ROLE}`);
      const { rows } = await db.query(SHARED_GRANTS_SQL);

      const missing = missingSharedGrants(rows[0]);
      expect(missing[0]).to.equal("USAGE on schema senseai (no such schema)");
      expect(missing).to.have.length(SHARED_GRANTS.length + 1);
    });

    it("logs one line saying the role and that the shared grants are there", async () => {
      await setUp();
      const logger = recordingLogger();

      await checkDatabaseIdentity({
        queryAgent: query,
        queryShared: query,
        sharedConfigured: true,
        logger,
      });

      const { rows } = await db.query("SELECT current_database() AS database");
      expect(logger.lines.log).to.deep.equal([
        `[Postgres] agent database ${rows[0].database} as ${ROLE}; shared grants ok`,
      ]);
      expect(logger.lines.warn).to.deep.equal([]);
      expect(logger.lines.error).to.deep.equal([]);
    });

    it("logs one WARNING line naming what is missing when a grant is lacking", async () => {
      await setUp({ grants: ALL_GRANTS.filter((g) => !g.includes("daily_activity")) });
      const logger = recordingLogger();

      await checkDatabaseIdentity({
        queryAgent: query,
        queryShared: query,
        sharedConfigured: true,
        logger,
      });

      expect(logger.lines.log).to.deep.equal([]);
      expect(logger.lines.warn).to.have.length(1);
      expect(logger.lines.warn[0]).to.match(
        /^\[Postgres\] WARNING: agent database \S+ as senseai_oracle; /,
      );
      expect(logger.lines.warn[0]).to.include(
        "shared grants missing: INSERT on senseai.daily_activity",
      );
    });
  });

  describe("what is attached to the shared tables, on PGlite", () => {
    // The oracle's statements on these tables run whatever is attached to them, so the boot line
    // says when something is.
    let db;
    const query = (text) => db.query(text);
    const NOOP_FUNCTION =
      "CREATE FUNCTION senseai.noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$";

    async function setUp(attached = [], tables = TABLES, grants = ALL_GRANTS) {
      await db.exec(
        [
          "CREATE SCHEMA senseai",
          ...tables,
          ...attached,
          "CREATE ROLE senseai_oracle_group NOLOGIN",
          `CREATE ROLE ${ROLE} LOGIN IN ROLE senseai_oracle_group`,
          ...grants,
          `SET ROLE ${ROLE}`,
        ].join(";\n"),
      );
    }

    async function changed() {
      const { rows } = await db.query(SHARED_TABLES_SQL);
      return changedSharedTables(rows[0]);
    }

    beforeEach(async () => {
      const { PGlite } = require("@electric-sql/pglite");
      db = new PGlite();
    });

    afterEach(async () => {
      await db.close();
    });

    it("asks about the five tables the oracle uses, and no other", () => {
      expect(SHARED_TABLES).to.deep.equal([
        "market_news",
        "asset_directory",
        "sentiment_history",
        "macro_sentiment_history",
        "daily_activity",
      ]);
      expect(SHARED_TABLES_SQL).to.not.include("rate_limits");
    });

    it("finds nothing on plain tables", async () => {
      await setUp();
      expect(await changed()).to.deep.equal([]);
    });

    it("names a table with a trigger", async () => {
      await setUp([
        NOOP_FUNCTION,
        "CREATE TRIGGER t BEFORE INSERT ON senseai.daily_activity FOR EACH ROW EXECUTE FUNCTION senseai.noop()",
      ]);
      expect(await changed()).to.deep.equal(["senseai.daily_activity (trigger)"]);
    });

    it("names a table with a rule", async () => {
      await setUp(["CREATE RULE r AS ON INSERT TO senseai.sentiment_history DO ALSO NOTHING"]);
      expect(await changed()).to.deep.equal(["senseai.sentiment_history (rule)"]);
    });

    it("names a table with row security", async () => {
      await setUp(["ALTER TABLE senseai.market_news ENABLE ROW LEVEL SECURITY"]);
      expect(await changed()).to.deep.equal(["senseai.market_news (row security)"]);
    });

    it("names a view in place of a table, not counting the view's own rule", async () => {
      const tables = [
        ...TABLES.filter((t) => !t.includes("asset_directory")),
        "CREATE TABLE senseai.asset_directory_rows (id int)",
        "CREATE VIEW senseai.asset_directory AS SELECT * FROM senseai.asset_directory_rows",
      ];
      await setUp([], tables);
      expect(await changed()).to.deep.equal(["senseai.asset_directory (not a table)"]);
    });

    it("names every finding of a table, and passes over a table that is not there", async () => {
      await setUp(
        [
          NOOP_FUNCTION,
          "CREATE TRIGGER t AFTER INSERT ON senseai.sentiment_history FOR EACH ROW EXECUTE FUNCTION senseai.noop()",
          "ALTER TABLE senseai.sentiment_history ENABLE ROW LEVEL SECURITY",
        ],
        TABLES.filter((t) => !t.includes("daily_activity")),
        ALL_GRANTS.filter((g) => !g.includes("daily_activity")),
      );
      expect(await changed()).to.deep.equal(["senseai.sentiment_history (trigger, row security)"]);
    });

    it("ends the boot line with what changed, as a WARNING", async () => {
      await setUp([
        NOOP_FUNCTION,
        "CREATE TRIGGER t BEFORE INSERT ON senseai.daily_activity FOR EACH ROW EXECUTE FUNCTION senseai.noop()",
      ]);
      const logger = recordingLogger();

      await checkDatabaseIdentity({
        queryAgent: query,
        queryShared: query,
        sharedConfigured: true,
        logger,
      });

      expect(logger.lines.log).to.deep.equal([]);
      expect(logger.lines.warn).to.have.length(1);
      expect(logger.lines.warn[0]).to.match(
        /^\[Postgres\] WARNING: agent database \S+ as senseai_oracle; shared grants ok; shared tables changed: senseai\.daily_activity \(trigger\)$/,
      );
    });

    it("says the tables were not read when that read fails, and still reports the grants", async () => {
      await setUp();
      const logger = recordingLogger();
      const failTables = (text) =>
        text === SHARED_TABLES_SQL
          ? Promise.reject(Object.assign(new Error("x"), { code: "42501" }))
          : query(text);

      await checkDatabaseIdentity({
        queryAgent: query,
        queryShared: failTables,
        sharedConfigured: true,
        logger,
      });

      expect(logger.lines.warn).to.have.length(1);
      expect(logger.lines.warn[0]).to.include("shared grants ok; shared tables not read (42501)");
    });
  });

  describe("a shared read that never answers", () => {
    // The boot waits for this check, so a read that never settles must not hold it. The Brain's
    // pool has its own timeouts; this bound is the check's own, and holds whatever it is handed.
    const never = () => new Promise(() => {});
    const agentAnswers = async () => ({
      rows: [{ role: "senseai_oracle", database: "oracle_agent" }],
    });

    it("does not hold the boot: the line says the grants were not read", async function () {
      this.timeout(3000);
      const logger = recordingLogger();

      await checkDatabaseIdentity({
        queryAgent: agentAnswers,
        queryShared: never,
        sharedConfigured: true,
        sharedTimeoutMs: 50,
        logger,
      });

      expect(logger.lines.warn).to.deep.equal([
        "[Postgres] WARNING: agent database oracle_agent as senseai_oracle; shared grants not read (ETIMEDOUT)",
      ]);
    });

    it("still reports the grants when only the tables read never answers", async function () {
      this.timeout(3000);
      const logger = recordingLogger();
      const everyGrant = Object.fromEntries([
        ["schema_usage", true],
        ...SHARED_GRANTS.map((_, i) => [`grant_${i}`, true]),
      ]);
      const tablesNever = (text) =>
        text === SHARED_TABLES_SQL ? never() : Promise.resolve({ rows: [everyGrant] });

      await checkDatabaseIdentity({
        queryAgent: agentAnswers,
        queryShared: tablesNever,
        sharedConfigured: true,
        sharedTimeoutMs: 50,
        logger,
      });

      expect(logger.lines.warn).to.deep.equal([
        "[Postgres] WARNING: agent database oracle_agent as senseai_oracle; shared grants ok; shared tables not read (ETIMEDOUT)",
      ]);
    });
  });

  describe("sharedQueryFrom", () => {
    it("sends a statement to the Brain's pool, ctx.db.$client", async () => {
      const seen = [];
      const handles = {
        ctx: {
          db: {
            $client: {
              query(text) {
                seen.push([this === handles.ctx.db.$client, text]);
                return Promise.resolve({ rows: [{ ok: 1 }] });
              },
            },
          },
        },
      };
      const queryShared = sharedQueryFrom(handles);

      expect(await queryShared("SELECT 1")).to.deep.equal({ rows: [{ ok: 1 }] });
      expect(seen).to.deep.equal([[true, "SELECT 1"]]);
    });

    it("is null when any link is missing", () => {
      for (const handles of [
        null,
        undefined,
        {},
        { ctx: {} },
        { ctx: { db: {} } },
        { ctx: { db: { $client: {} } } },
        { ctx: { db: { $client: { query: "not a function" } } } },
      ]) {
        expect(sharedQueryFrom(handles), JSON.stringify(handles)).to.equal(null);
      }
    });
  });

  describe("queryOnceWith", () => {
    // Its own connection, bounded by its timeouts: a server that never answers and a port with no
    // server both end in a rejection, with nothing left behind to raise later.
    const SHORT_MS = 500;
    let unhandled;
    const onUnhandled = (reason) => unhandled.push(reason);

    beforeEach(() => {
      unhandled = [];
      process.on("unhandledRejection", onUnhandled);
      process.on("uncaughtException", onUnhandled);
    });

    afterEach(() => {
      process.off("unhandledRejection", onUnhandled);
      process.off("uncaughtException", onUnhandled);
    });

    const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

    async function failureOf(port) {
      const started = Date.now();
      const error = await queryOnceWith(`postgresql://u:p@127.0.0.1:${port}/db`, {
        timeoutMs: SHORT_MS,
      })("SELECT 1").then(
        () => null,
        (e) => e,
      );
      return { error, elapsed: Date.now() - started };
    }

    it("rejects within its timeout against a server that accepts and never answers", async function () {
      this.timeout(10000);
      const sockets = [];
      const server = net.createServer((socket) => sockets.push(socket));
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      try {
        const { error, elapsed } = await failureOf(port);
        await settle();

        expect(error).to.be.an("error");
        expect(elapsed).to.be.below(SHORT_MS * 4);
        const kind = errorKind(error);
        expect(kind).to.not.include("127.0.0.1");
        expect(kind).to.not.include(String(port));
        expect(unhandled).to.deep.equal([]);
      } finally {
        sockets.forEach((socket) => socket.destroy());
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it("rejects against a closed port", async function () {
      this.timeout(10000);
      const server = net.createServer();
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      await new Promise((resolve) => server.close(resolve));

      const { error, elapsed } = await failureOf(port);
      await settle();

      expect(error).to.be.an("error");
      expect(elapsed).to.be.below(SHORT_MS * 4);
      const kind = errorKind(error);
      expect(kind).to.not.include("127.0.0.1");
      expect(kind).to.not.include(String(port));
      expect(unhandled).to.deep.equal([]);
    });
  });

  describe("constantLiteral", () => {
    it("quotes a plain name", () => {
      expect(constantLiteral("senseai")).to.equal("'senseai'");
    });

    it("refuses anything that is not a plain name, so it is never used as an escaper", () => {
      for (const text of ["o'clock", "a b", "a;b", "", "a\\b", 7, null, undefined]) {
        expect(() => constantLiteral(text), JSON.stringify(text)).to.throw(TypeError);
      }
    });
  });

  describe("the statements ask only what the oracle uses", () => {
    it("checks exactly the grants the oracle's shared reads and writes need", () => {
      expect(
        SHARED_GRANTS.map(({ privilege, table, column }) => [privilege, table, column ?? null]),
      ).to.deep.equal([
        ["SELECT", "market_news", null],
        ["SELECT", "asset_directory", null],
        ["SELECT", "sentiment_history", null],
        ["SELECT", "macro_sentiment_history", null],
        ["INSERT", "sentiment_history", null],
        ["UPDATE", "sentiment_history", "metrics"],
        ["INSERT", "daily_activity", null],
      ]);
      expect(SHARED_GRANTS_SQL).to.not.include("rate_limits");
    });
  });

  describe("identityLine", () => {
    const agent = { state: "read", role: ROLE, database: "oracle_agent" };

    it("says the shared database is not configured here, at info", () => {
      expect(identityLine({ agent, shared: { state: "not-configured" } })).to.deep.equal({
        level: "info",
        line: "[Postgres] agent database oracle_agent as senseai_oracle; shared database not configured here, grants not checked",
      });
    });

    it("warns when the shared database is configured but could not be reached", () => {
      const { level, line } = identityLine({ agent, shared: { state: "unavailable" } });

      expect(level).to.equal("warn");
      expect(line).to.equal(
        "[Postgres] WARNING: agent database oracle_agent as senseai_oracle; shared database unavailable, grants not checked",
      );
    });

    it("warns with the error's kind when a read failed", () => {
      const { level, line } = identityLine({
        agent: { state: "failed", kind: "28P01" },
        shared: { state: "failed", kind: "ECONNREFUSED" },
      });

      expect(level).to.equal("warn");
      expect(line).to.equal(
        "[Postgres] WARNING: agent database not read (28P01); shared grants not read (ECONNREFUSED)",
      );
    });

    it("says when there is no agent database (the file state backend)", () => {
      const { level, line } = identityLine({
        agent: { state: "none" },
        shared: { state: "not-configured" },
      });

      expect(level).to.equal("info");
      expect(line).to.equal(
        "[Postgres] no agent database; shared database not configured here, grants not checked",
      );
    });

    it("never prints a name that is not a plain identifier", () => {
      const { line } = identityLine({
        agent: { state: "read", role: "x\n[Postgres] forged", database: "postgres://u:p@h/db" },
        shared: { state: "read", missing: [] },
      });

      expect(line).to.not.include("forged");
      expect(line).to.not.include("postgres://");
      expect(line).to.not.include("\n");
      expect(line).to.include("(name not shown)");
    });
  });

  describe("checkDatabaseIdentity never throws and never prints an error's text", () => {
    const SECRET_HOST = "203.0.113.5";
    const leaky = (code) => {
      const error = new Error(
        `password authentication failed for user "senseai_oracle" at ${SECRET_HOST}`,
      );
      if (code) error.code = code;
      return error;
    };
    const identity = async () => ({ rows: [{ role: ROLE, database: "oracle_agent" }] });

    it("logs the kind of a failed agent read, and goes on to the shared one", async () => {
      const logger = recordingLogger();
      const result = await checkDatabaseIdentity({
        queryAgent: async () => {
          throw leaky("28P01");
        },
        queryShared: null,
        sharedConfigured: false,
        logger,
      });

      const printed = [...logger.lines.log, ...logger.lines.warn, ...logger.lines.error].join("\n");
      expect(result.level).to.equal("warn");
      expect(printed).to.include("agent database not read (28P01)");
      expect(printed).to.not.include(SECRET_HOST);
      expect(printed).to.not.include("password");
    });

    it("logs the kind of a failed shared read", async () => {
      const logger = recordingLogger();
      await checkDatabaseIdentity({
        queryAgent: identity,
        queryShared: async () => {
          throw leaky();
        },
        sharedConfigured: true,
        logger,
      });

      expect(logger.lines.warn).to.deep.equal([
        "[Postgres] WARNING: agent database oracle_agent as senseai_oracle; shared grants not read (Error)",
      ]);
    });

    it("warns when the shared database is configured but has no pool", async () => {
      const logger = recordingLogger();
      await checkDatabaseIdentity({
        queryAgent: identity,
        queryShared: null,
        sharedConfigured: true,
        logger,
      });

      expect(logger.lines.warn[0]).to.include("shared database unavailable");
    });

    it("treats an answer of the wrong shape as a failed read", async () => {
      const logger = recordingLogger();
      await checkDatabaseIdentity({
        queryAgent: async () => ({ rows: [] }),
        queryShared: async () => ({ rows: [] }),
        sharedConfigured: true,
        logger,
      });

      expect(logger.lines.warn).to.have.length(1);
      expect(logger.lines.warn[0]).to.include("agent database not read");
      expect(logger.lines.warn[0]).to.include("shared grants not read");
    });

    it("resolves even when the logger itself throws", async () => {
      const result = await checkDatabaseIdentity({
        queryAgent: identity,
        queryShared: null,
        sharedConfigured: false,
        logger: {
          log: () => {
            throw new Error("closed stream");
          },
          warn: () => {
            throw new Error("closed stream");
          },
        },
      });

      expect(result.level).to.equal("info");
    });
  });

  describe("start() wiring", () => {
    // The check runs once the lock is held (so a waiting process says nothing) and the agent schema
    // is migrated (so the role it reports has just been able to migrate), before the poll loop.
    const source = fs.readFileSync(path.join(__dirname, "..", "src", "aiAgentOracle.js"), "utf8");
    const start = source.slice(source.indexOf("async function start()"));

    it("logs the database identity after the lock and the migrations, before the state store", () => {
      const lock = start.indexOf("await holdProcessLock(chainId);");
      const eliza = start.indexOf("await initializeEliza();");
      const identityAt = start.indexOf("await logDatabaseIdentity();");
      const store = start.indexOf("createStateStore(");

      expect(lock).to.be.greaterThan(-1);
      expect(eliza).to.be.greaterThan(lock);
      expect(identityAt).to.be.greaterThan(eliza);
      expect(store).to.be.greaterThan(identityAt);
    });
  });
});
