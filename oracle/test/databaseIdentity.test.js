"use strict";

const { expect } = require("chai");
const fs = require("node:fs");
const path = require("node:path");

const {
  AGENT_IDENTITY_SQL,
  SHARED_GRANTS,
  SHARED_GRANTS_SQL,
  checkDatabaseIdentity,
  constantLiteral,
  identityLine,
  missingSharedGrants,
} = require("../src/databaseIdentity");

// The oracle connects to its own database with its own role, and reads and writes a few tables of
// the database it shares with sense-ai-core. A missing grant there is quiet (the Brain reads and
// the activity writes catch their refusals), so the boot says once which role it connected as and
// which shared grants it lacks. These tests run the statements on a real PostgreSQL (PGlite),
// under a role that holds the grants and under roles that lack some.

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
    async function setUp({ tables = TABLES, grants = ALL_GRANTS } = {}) {
      await db.exec(
        [
          "CREATE SCHEMA senseai",
          ...tables,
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
