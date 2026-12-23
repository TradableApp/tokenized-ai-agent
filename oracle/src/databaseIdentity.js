"use strict";

/**
 * Says once, at boot, which role the oracle is connected to Postgres as, and whether it holds the
 * grants it uses in the database it shares with sense-ai-core.
 *
 * The oracle has its own role (`senseai_oracle`, through the group `senseai_oracle_group`), which
 * owns its agent database and holds a handful of grants in the shared one. A grant missing there
 * is quiet: the Brain's reads and the activity writes catch a refusal and go on without it, so
 * market context and the heartbeat would vanish with nothing but a line per prompt. This reads
 * the grants once, after the process lock is held and the agent schema is migrated, and logs one
 * line: the role and "shared grants ok", or one WARNING naming each grant it lacks. The same line
 * names a shared table that has a trigger, a rule or row security, or is not a plain table.
 *
 * It never throws and never stops the boot: a read that fails, or does not answer in time, is
 * logged by its error's kind only (`errorKind`), since a database error can carry the address it
 * was connecting to. The names it prints come from the server and are printed only when they are
 * plain identifiers.
 *
 * The grants are read from the catalogs by OID, not by name: looking a table up by name needs
 * USAGE on its schema, so a role without it would fail the whole read instead of being told what
 * it lacks. A table, column or schema that does not exist answers null and is named as missing.
 */

const { errorKind } = require("./errorDescription");

const SHARED_SCHEMA = "senseai";

/**
 * What the oracle does in the shared schema: reads four tables, fills the sentiment cache
 * (INSERT ... ON CONFLICT DO UPDATE SET metrics) and records its activity (INSERT ... ON CONFLICT
 * DO NOTHING). Nothing else: `rate_limits` and core's own tables are not asked about.
 */
const SHARED_GRANTS = Object.freeze([
  Object.freeze({ privilege: "SELECT", table: "market_news" }),
  Object.freeze({ privilege: "SELECT", table: "asset_directory" }),
  Object.freeze({ privilege: "SELECT", table: "sentiment_history" }),
  Object.freeze({ privilege: "SELECT", table: "macro_sentiment_history" }),
  Object.freeze({ privilege: "INSERT", table: "sentiment_history" }),
  Object.freeze({ privilege: "UPDATE", table: "sentiment_history", column: "metrics" }),
  Object.freeze({ privilege: "INSERT", table: "daily_activity" }),
]);

const AGENT_IDENTITY_SQL = "SELECT current_user AS role, current_database() AS database";

// Every literal below is a constant of this module; nothing read at run time is put into the text.
// constantLiteral is not an escaper: it takes only a plain name and throws on anything else, at
// module load, so it can never be handed a value that needs escaping.
const CONSTANT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
function constantLiteral(text) {
  if (typeof text !== "string" || !CONSTANT_NAME.test(text)) {
    throw new TypeError("databaseIdentity: a constant that is not a plain name");
  }
  return `'${text}'`;
}
const schemaOid = `(SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = ${constantLiteral(SHARED_SCHEMA)})`;
const tableOid = (table) =>
  `(SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace ` +
  `WHERE n.nspname = ${constantLiteral(SHARED_SCHEMA)} AND c.relname = ${constantLiteral(table)})`;
const columnNumber = (table, column) =>
  `(SELECT a.attnum FROM pg_catalog.pg_attribute a WHERE a.attrelid = ${tableOid(table)} ` +
  `AND a.attname = ${constantLiteral(column)} AND NOT a.attisdropped)`;

function grantExpression({ privilege, table, column }) {
  return column
    ? `pg_catalog.has_column_privilege(current_user, ${tableOid(table)}, ${columnNumber(table, column)}, ${constantLiteral(privilege)})`
    : `pg_catalog.has_table_privilege(current_user, ${tableOid(table)}, ${constantLiteral(privilege)})`;
}

/** One row: `schema_usage`, then `grant_0` ... for each of SHARED_GRANTS, each true, false or null. */
const SHARED_GRANTS_SQL = [
  `SELECT pg_catalog.has_schema_privilege(current_user, ${schemaOid}, 'USAGE') AS schema_usage`,
  ...SHARED_GRANTS.map((grant, i) => `${grantExpression(grant)} AS grant_${i}`),
].join(",\n  ");

/** The shared tables the oracle reads or writes, each once. */
const SHARED_TABLES = Object.freeze([...new Set(SHARED_GRANTS.map(({ table }) => table))]);

// The oracle's statements on these tables run whatever is attached to them, so the boot line says
// when something is.
function tableShapeExpressions(table, i) {
  const oid = tableOid(table);
  return [
    `(SELECT c.relkind::text FROM pg_catalog.pg_class c WHERE c.oid = ${oid}) AS kind_${i}`,
    `(SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = ${oid}) AS row_security_${i}`,
    `EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = ${oid} AND NOT t.tgisinternal) AS trigger_${i}`,
    `EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite r WHERE r.ev_class = ${oid} AND r.rulename <> '_RETURN') AS rule_${i}`,
  ];
}

/** One row: for each of SHARED_TABLES, `kind_i` (null when absent), `row_security_i`, `trigger_i`, `rule_i`. */
const SHARED_TABLES_SQL = `SELECT ${SHARED_TABLES.flatMap(tableShapeExpressions).join(",\n  ")}`;

/**
 * Each shared table with something attached, as text ("senseai.daily_activity (trigger)"), in
 * order. A table that is not there is passed over: the grants already name it. Throws on a row of
 * another shape.
 *
 * @param {Record<string, unknown>} row
 * @returns {string[]}
 */
function changedSharedTables(row) {
  if (!row || typeof row !== "object") throw new TypeError("no row of shared tables");
  const changed = [];
  SHARED_TABLES.forEach((table, i) => {
    const kind = row[`kind_${i}`];
    if (kind === null || kind === undefined) return;
    if (typeof kind !== "string") throw new TypeError("a shared table answer of another shape");
    const found = [];
    if (row[`trigger_${i}`] === true) found.push("trigger");
    if (row[`rule_${i}`] === true) found.push("rule");
    if (row[`row_security_${i}`] === true) found.push("row security");
    if (kind !== "r") found.push("not a table");
    if (found.length > 0) changed.push(`${SHARED_SCHEMA}.${table} (${found.join(", ")})`);
  });
  return changed;
}

const grantLabel = ({ privilege, table, column }) =>
  `${column ? `${privilege} (${column})` : privilege} on ${SHARED_SCHEMA}.${table}`;

/**
 * The grants a row of SHARED_GRANTS_SQL says are missing, in order, as text. A null answer means
 * the schema or table does not exist. Throws on a row of another shape.
 *
 * @param {Record<string, unknown>} row
 * @returns {string[]}
 */
function missingSharedGrants(row) {
  if (!row || typeof row !== "object") throw new TypeError("no row of shared grants");
  const answers = [
    ["schema_usage", `USAGE on schema ${SHARED_SCHEMA}`, "(no such schema)"],
    ...SHARED_GRANTS.map((grant, i) => [
      `grant_${i}`,
      grantLabel(grant),
      // A column grant answers null when the table or the column is gone; it cannot say which.
      grant.column ? "(no such table or column)" : "(no such table)",
    ]),
  ];
  const missing = [];
  for (const [name, label, absent] of answers) {
    const held = row[name];
    if (held === true) continue;
    if (held === false) missing.push(label);
    else if (held === null) missing.push(`${label} ${absent}`);
    else throw new TypeError("a shared grant answer of another shape");
  }
  return missing;
}

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/;
const NAME_NOT_SHOWN = "(name not shown)";
const plainName = (value) =>
  typeof value === "string" && PLAIN_NAME.test(value) ? value : NAME_NOT_SHOWN;

function agentPart(agent) {
  switch (agent?.state) {
    case "read":
      return {
        text: `agent database ${plainName(agent.database)} as ${plainName(agent.role)}`,
        warn: false,
      };
    case "none":
      return { text: "no agent database", warn: false };
    default:
      return { text: `agent database not read (${agent?.kind ?? "Error"})`, warn: true };
  }
}

function tablesPart(tables) {
  switch (tables?.state) {
    case "read":
      return tables.changed.length === 0
        ? { text: "", warn: false }
        : { text: `; shared tables changed: ${tables.changed.join(", ")}`, warn: true };
    case "failed":
      return { text: `; shared tables not read (${tables.kind ?? "Error"})`, warn: true };
    default:
      return { text: "", warn: false };
  }
}

function sharedPart(shared) {
  switch (shared?.state) {
    case "read": {
      const grants =
        shared.missing.length === 0
          ? { text: "shared grants ok", warn: false }
          : { text: `shared grants missing: ${shared.missing.join(", ")}`, warn: true };
      const tables = tablesPart(shared.tables);
      return { text: `${grants.text}${tables.text}`, warn: grants.warn || tables.warn };
    }
    case "not-configured":
      return { text: "shared database not configured here, grants not checked", warn: false };
    case "unavailable":
      return { text: "shared database unavailable, grants not checked", warn: true };
    default:
      return { text: `shared grants not read (${shared?.kind ?? "Error"})`, warn: true };
  }
}

/**
 * The one line to log, and at which level.
 *
 * @param {{
 *   agent: { state: "read", role: unknown, database: unknown } | { state: "none" } | { state: "failed", kind: string },
 *   shared: { state: "read", missing: string[] } | { state: "not-configured" | "unavailable" } | { state: "failed", kind: string },
 * }} identity
 * @returns {{ level: "info" | "warn", line: string }}
 */
function identityLine({ agent, shared }) {
  const a = agentPart(agent);
  const s = sharedPart(shared);
  const warn = a.warn || s.warn;
  return {
    level: warn ? "warn" : "info",
    line: `[Postgres] ${warn ? "WARNING: " : ""}${a.text}; ${s.text}`,
  };
}

async function readAgent(queryAgent) {
  if (typeof queryAgent !== "function") return { state: "none" };
  try {
    const result = await queryAgent(AGENT_IDENTITY_SQL);
    const row = result?.rows?.[0];
    if (!row || typeof row !== "object") throw new TypeError("no identity row");
    return { state: "read", role: row.role, database: row.database };
  } catch (error) {
    return { state: "failed", kind: errorKind(error) };
  }
}

// The boot waits for this check. The Brain's pool has its own, shorter, timeouts, so in the oracle
// they answer first; this bound is the check's own and holds whatever query function it is handed.
const SHARED_READ_TIMEOUT_MS = 10 * 1000;

/** `promise`, or a rejection with code ETIMEDOUT after `ms`. The timer never outlives the answer. */
function withDeadline(promise, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error("no answer in time"), { code: "ETIMEDOUT" }));
    }, ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

async function readShared(queryShared, sharedConfigured, timeoutMs) {
  if (typeof queryShared !== "function") {
    return { state: sharedConfigured ? "unavailable" : "not-configured" };
  }
  try {
    const result = await withDeadline(queryShared(SHARED_GRANTS_SQL), timeoutMs);
    const missing = missingSharedGrants(result?.rows?.[0]);
    return { state: "read", missing, tables: await readSharedTables(queryShared, timeoutMs) };
  } catch (error) {
    return { state: "failed", kind: errorKind(error) };
  }
}

// Read only once the grants were read, and on its own: a failure here is "not read" for this part.
async function readSharedTables(queryShared, timeoutMs) {
  try {
    const result = await withDeadline(queryShared(SHARED_TABLES_SQL), timeoutMs);
    return { state: "read", changed: changedSharedTables(result?.rows?.[0]) };
  } catch (error) {
    return { state: "failed", kind: errorKind(error) };
  }
}

/**
 * The query function for the shared database: the Brain's pool, `handles.ctx.db.$client` (the
 * Brain's ctx.db is drizzle over a pg Pool, which drizzle keeps there). Null when any link is
 * missing.
 *
 * @param {unknown} handles what brainContext's getHandles resolves to
 * @returns {((text: string) => Promise<{ rows: object[] }>) | null}
 */
function sharedQueryFrom(handles) {
  const client = handles?.ctx?.db?.$client;
  if (!client || typeof client.query !== "function") return null;
  return (text) => client.query(text);
}

/**
 * Reads the identity and the shared grants and logs one line. Resolves with what it logged; never
 * rejects.
 *
 * @param {{
 *   queryAgent?: ((text: string) => Promise<{ rows: object[] }>) | null,
 *   queryShared?: ((text: string) => Promise<{ rows: object[] }>) | null,
 *   sharedConfigured?: boolean,
 *   sharedTimeoutMs?: number,
 *   logger?: { log: Function, warn: Function },
 * }} options
 * @returns {Promise<{ level: "info" | "warn", line: string }>}
 */
async function checkDatabaseIdentity({
  queryAgent = null,
  queryShared = null,
  sharedConfigured = false,
  sharedTimeoutMs = SHARED_READ_TIMEOUT_MS,
  logger = console,
} = {}) {
  const [agent, shared] = await Promise.all([
    readAgent(queryAgent),
    readShared(queryShared, sharedConfigured, sharedTimeoutMs),
  ]);
  const result = identityLine({ agent, shared });
  try {
    if (result.level === "warn") logger.warn(result.line);
    else logger.log(result.line);
  } catch {
    // A logger that cannot print must not stop the boot either.
  }
  return result;
}

// Short: this is one query at boot, and the boot waits for it.
const AGENT_QUERY_TIMEOUT_MS = 5 * 1000;

/**
 * A query function that opens its own connection to `connectionString`, runs one statement and
 * closes it. The agent database's pools belong to plugin-sql and the state store; this does not
 * borrow either. pg is loaded only when it is used.
 *
 * @param {string} connectionString
 * @param {{ timeoutMs?: number }} [options] the connect, query and statement bound (tests shorten it)
 */
function queryOnceWith(connectionString, { timeoutMs = AGENT_QUERY_TIMEOUT_MS } = {}) {
  return async function queryOnce(text) {
    // eslint-disable-next-line global-require
    const { Client } = require("pg");
    const client = new Client({
      connectionString,
      application_name: "senseai-oracle-identity",
      connectionTimeoutMillis: timeoutMs,
      query_timeout: timeoutMs,
      statement_timeout: timeoutMs,
    });
    // An error before or after the query must not be an unhandled 'error' event.
    client.on("error", () => {});
    try {
      await client.connect();
      return await client.query(text);
    } finally {
      client.end().catch(() => {});
    }
  };
}

module.exports = {
  AGENT_IDENTITY_SQL,
  SHARED_GRANTS,
  SHARED_GRANTS_SQL,
  SHARED_SCHEMA,
  SHARED_TABLES,
  SHARED_TABLES_SQL,
  changedSharedTables,
  checkDatabaseIdentity,
  constantLiteral,
  identityLine,
  missingSharedGrants,
  queryOnceWith,
  sharedQueryFrom,
};
