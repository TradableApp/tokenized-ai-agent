/**
 * How every service in a deployment compose file must run, read from the file as YAML. Used by
 * scripts/rofl-container-hardening.sh, which rofl-preflight.sh sources, and held on each tracked
 * compose file by oracle/test/roflPreflight.test.js.
 *
 * The image's own user is `node`, and its entrypoint (oracle/container-entrypoint.sh) starts as
 * root only to let `node` reach the ROFL key service socket, then drops to `node` with no
 * capability and no new privileges. So a service:
 *   - sets `user: "0:0"` (to start that entrypoint as root) and no `entrypoint:` (which would skip
 *     it); a run without the compose file is `node` and fails closed on the socket;
 *   - drops every capability and adds back at most CHOWN, SETUID, SETGID and SETPCAP;
 *   - sets `security_opt: [no-new-privileges:true]` and nothing else there, and `read_only: true`;
 *   - mounts nothing from the machine but the key service socket, and tmpfs only at the two
 *     places the oracle writes (/tmp and /app/oracle/.eliza), as `rw,noexec,nosuid,nodev,mode=1777`;
 *   - is the only service in the file, and runs the oracle's image (ghcr.io/tradableapp/
 *     tokenized-ai-agent): `user: "0:0"` is safe only for an image whose entrypoint drops root;
 *   - sets no other key: only the ones in ALLOWED_KEYS, each held to its shape below. Anything
 *     else (`privileged`, `pid`, `network_mode`, `devices`, `extends`, a merge key `<<`, ...) is
 *     refused by name.
 *
 * The agreed fallback, should the drop not work on the machine, is a compose-only change recorded
 * in the file on a comment line `# oracle-runs-as-root: <reason>`. The line must be a comment:
 * the same words inside a value (a block scalar, a quoted string) record nothing, which is told
 * by reading the file again without the line and finding the same settings. It is allowed only in
 * a file with one service, which then has exactly `user: "0:0"`, exactly
 * `entrypoint: ["node", "src/index.js"]`, no `cap_add`, and every other rule above.
 *
 * The file is read with js-yaml's core schema (YAML 1.2): a merge key `<<` stays a key, so it is
 * refused rather than merged out of sight, and a key given twice fails the read. Values are
 * compared exactly, so a spelling another parser might read differently (`yes`, `"true"`) is a
 * refusal, never a pass.
 */
const fs = require("node:fs");

const CAPS_ALLOWED = ["CHOWN", "SETUID", "SETGID", "SETPCAP"];
const ROOT_USER = "0:0";
const FALLBACK_ENTRYPOINT = ["node", "src/index.js"];
const SOCKET_VOLUME = "/run/rofl-appd.sock:/run/rofl-appd.sock";
const SECURITY_OPT = ["no-new-privileges:true"];
const TMPFS_OPTIONS = "rw,noexec,nosuid,nodev,mode=1777";
// The only places the oracle writes under a read-only root (oracle/src/postgresBootstrap.js and
// the agent's local database directory). A tmpfs anywhere else would hide the image's own files,
// or what the container needs from the machine, behind an empty writable directory.
const TMPFS_ALLOWED = ["/tmp", "/app/oracle/.eliza"];
const FALLBACK_RECORD = /^\s*# oracle-runs-as-root:(.*)$/;
// The only image whose entrypoint drops root, by tag or digest; rofl-image-refs.sh separately
// requires the digest before a bundle is built.
const ORACLE_IMAGE = /^ghcr\.io\/tradableapp\/tokenized-ai-agent[@:]/;

const ALLOWED_KEYS = [
  "build",
  "image",
  "platform",
  "restart",
  "user",
  "entrypoint",
  "cap_drop",
  "cap_add",
  "security_opt",
  "read_only",
  "tmpfs",
  "volumes",
  "ports",
  "annotations",
  "environment",
];

// Why the keys most likely to be tried are refused; any other key gets the general reason.
const REFUSED_KEY_REASONS = {
  privileged: "gives the container every capability and device",
  pid: "shares a process namespace (host: the machine's processes)",
  network_mode: "shares a network namespace (host: the machine's network)",
  ipc: "shares an IPC namespace",
  userns_mode: "changes the user namespace",
  devices: "gives the container the machine's devices",
  group_add: "adds groups the entrypoint does not choose",
  command: "replaces the image's command, which the entrypoint runs after the drop",
  env_file: "reads settings from a file outside the measured compose file",
  extends: "takes settings from another service or file the rule does not read",
  "<<": "merges settings from an anchor the rule does not read",
  sysctls: "changes kernel settings",
  cgroup_parent: "moves the container out of its own control group",
};

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isStringList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((item, i) => item === b[i]);
// Only the values of the keys checked here are shown, never an environment entry.
const show = (value) => (value === undefined ? "none" : JSON.stringify(value));

/** The fallback record lines with a reason, and the number of record lines with none. */
function fallbackRecords(text) {
  const withReason = [];
  let empty = 0;
  for (const line of text.split(/\r?\n/)) {
    const match = FALLBACK_RECORD.exec(line);
    if (!match) continue;
    if (match[1].trim() === "") empty += 1;
    else withReason.push(match[1].trim());
  }
  return { withReason, empty };
}

/**
 * True when every fallback record line is a YAML comment: the file read without those lines gives
 * the same settings. A record line that is content of a value changes them, or stops the read.
 */
function recordsAreComments(text, doc, yaml) {
  const without = text
    .split(/\r?\n/)
    .filter((line) => !FALLBACK_RECORD.test(line))
    .join("\n");
  try {
    return JSON.stringify(yaml.load(without, { schema: yaml.CORE_SCHEMA })) === JSON.stringify(doc);
  } catch {
    return false;
  }
}

function tmpfsRefusal(value) {
  if (!isStringList(value)) return "tmpfs must be a list of `<path>:" + TMPFS_OPTIONS + "` items";
  const seen = new Set();
  for (const item of value) {
    const at = item.indexOf(":");
    const target = at === -1 ? item : item.slice(0, at);
    const options = at === -1 ? "" : item.slice(at + 1);
    const segments = target.split("/").slice(1);
    const wellFormed =
      target.startsWith("/") && segments.length > 0 && segments.every((s) => /^[A-Za-z0-9_.-]+$/.test(s) && s !== "." && s !== "..");
    if (!wellFormed) return `tmpfs item ${show(item)} does not name an absolute path`;
    if (!TMPFS_ALLOWED.includes(target)) {
      return `tmpfs item ${show(item)} is not at a place the oracle writes — tmpfs is allowed only at ${TMPFS_ALLOWED.join(" and ")}`;
    }
    if (options !== TMPFS_OPTIONS) return `tmpfs item ${show(item)} must have exactly the options ${TMPFS_OPTIONS}`;
    if (seen.has(target)) return `tmpfs lists ${target} twice`;
    seen.add(target);
  }
  return null;
}

/** Refusal reasons for one service; `fallback` is true when the file records the root fallback. */
function serviceRefusals(svc, fallback) {
  const why = [];
  for (const key of Object.keys(svc)) {
    if (ALLOWED_KEYS.includes(key)) continue;
    const reason = REFUSED_KEY_REASONS[key] ? `it ${REFUSED_KEY_REASONS[key]}` : "not a key a deployed service may set";
    why.push(`sets ${key}: — ${reason} (allowed keys: ${ALLOWED_KEYS.join(", ")})`);
  }

  if (svc.user !== ROOT_USER) {
    why.push(
      `must set user: "0:0" (it sets ${"user" in svc ? `user: ${show(svc.user)}` : "none"}) — the image's own user cannot open the key service socket; the entrypoint starts as root and drops to it`,
    );
  }

  if (fallback) {
    if (!sameList(svc.entrypoint, FALLBACK_ENTRYPOINT)) {
      why.push(`runs as root (the recorded fallback) and must set exactly entrypoint: ["node", "src/index.js"] (it sets ${"entrypoint" in svc ? show(svc.entrypoint) : "none"})`);
    }
    if ("cap_add" in svc) why.push(`runs as root (the recorded fallback) and adds back ${show(svc.cap_add)} in cap_add — the fallback adds none`);
  } else {
    if ("entrypoint" in svc) why.push("sets entrypoint: — it would bypass the image's entrypoint, which drops root before the oracle starts");
    if ("cap_add" in svc) {
      const added = svc.cap_add;
      if (!isStringList(added)) {
        why.push("cap_add must be a list of capability names");
      } else {
        for (const cap of added) {
          if (!CAPS_ALLOWED.includes(cap)) why.push(`adds back ${cap} in cap_add — only ${CAPS_ALLOWED.join(", ")} are allowed (the entrypoint's needs before the drop)`);
        }
        if (new Set(added).size !== added.length) why.push("lists a capability twice in cap_add");
      }
    }
  }

  if (!sameList(svc.cap_drop, ["ALL"])) why.push(`does not drop every capability — cap_drop must be exactly [ALL] (it is ${show(svc.cap_drop)})`);
  if (!sameList(svc.security_opt, SECURITY_OPT)) {
    why.push(`security_opt must be exactly [no-new-privileges:true] (it is ${show(svc.security_opt)}) — no-new-privileges on, and no other option`);
  }
  if (svc.read_only !== true) why.push(`does not set read_only: true — the root filesystem must be read-only (it is ${show(svc.read_only)})`);
  if ("tmpfs" in svc) {
    const refusal = tmpfsRefusal(svc.tmpfs);
    if (refusal) why.push(refusal);
  }
  // The rule limits what is mounted; it does not require the socket. A service with no volumes:
  // passes here, and an oracle started without the socket cannot reach the key service.
  if ("volumes" in svc && !sameList(svc.volumes, [SOCKET_VOLUME])) {
    why.push(`volumes must be exactly [${SOCKET_VOLUME}] — nothing else of the machine is mounted (it is ${show(svc.volumes)})`);
  }
  if ("ports" in svc && !(Array.isArray(svc.ports) && svc.ports.every((p) => typeof p === "string" || Number.isInteger(p)))) {
    why.push("ports must be a list");
  }
  if ("annotations" in svc) {
    const a = svc.annotations;
    const ok = isStringList(a) || (isPlainObject(a) && Object.values(a).every((v) => typeof v === "string"));
    if (!ok) why.push("annotations must be a list of strings or a map of strings");
  }
  if ("environment" in svc && !Array.isArray(svc.environment) && !isPlainObject(svc.environment)) {
    why.push("environment must be a list or a map");
  }
  if ("build" in svc && !isPlainObject(svc.build)) why.push("build must be a map");
  if (typeof svc.image !== "string" || !ORACLE_IMAGE.test(svc.image)) {
    why.push(`runs ${"image" in svc ? `the image ${show(svc.image)}` : "no image"} — user "0:0" is safe only for the oracle's image (ghcr.io/tradableapp/tokenized-ai-agent), whose entrypoint drops root`);
  }
  for (const key of ["platform", "restart"]) {
    if (key in svc && typeof svc[key] !== "string") why.push(`${key} must be a string`);
  }
  return why;
}

/**
 * Every refusal for a compose file's text, as `{ service, why }` (`service` is "" for one about
 * the file as a whole). An empty list means the file passes.
 */
function hardeningRefusals(text, yaml) {
  let doc;
  try {
    doc = yaml.load(text, { schema: yaml.CORE_SCHEMA });
  } catch (err) {
    // The parser's message quotes the file around the fault; only its position is kept.
    const at = err && err.mark ? ` (line ${err.mark.line + 1}, column ${err.mark.column + 1})` : "";
    const kind = err && typeof err.reason === "string" && err.reason.startsWith("duplicated mapping key") ? "a key is given twice" : "it is not YAML the rule can read";
    return [{ service: "", why: `the file cannot be judged: ${kind}${at}` }];
  }
  if (!isPlainObject(doc)) return [{ service: "", why: "has no service: the file is not a map with a services key" }];

  const refusals = [];
  for (const key of Object.keys(doc)) {
    if (key !== "services") refusals.push({ service: "", why: `the file sets ${key}: at the top — only services: is allowed` });
  }
  const services = doc.services;
  if (!isPlainObject(services) || Object.keys(services).length === 0) {
    refusals.push({ service: "", why: "has no service: services: must be a map naming at least one" });
    return refusals;
  }

  const { withReason, empty } = fallbackRecords(text);
  const names = Object.keys(services);
  if (names.length > 1) {
    refusals.push({
      service: "",
      why: `has ${names.length} services — the rule allows one service, the oracle: every service starts as root (user "0:0"), which is safe only for the oracle's image`,
    });
  }
  let fallback = withReason.length > 0;
  if ((fallback || empty > 0) && !recordsAreComments(text, doc, yaml)) {
    refusals.push({
      service: "",
      why: "has the words of the root fallback record (# oracle-runs-as-root:) inside a value, not on a comment line — that records nothing",
    });
    fallback = false;
  } else if (fallback && (withReason.length > 1 || empty > 0 || names.length > 1)) {
    refusals.push({
      service: "",
      why: "records the root fallback (# oracle-runs-as-root:) other than once, with a reason, in a file with one service",
    });
    fallback = false;
  }

  for (const name of names) {
    const svc = services[name];
    if (!isPlainObject(svc)) {
      refusals.push({ service: name, why: "is not a map of settings" });
      continue;
    }
    for (const why of serviceRefusals(svc, fallback)) refusals.push({ service: name, why });
  }
  return refusals;
}

/** True when the file records the root fallback the way hardeningRefusals accepts it. */
function runsAsRootFallback(text, yaml) {
  const { withReason, empty } = fallbackRecords(text);
  if (withReason.length !== 1 || empty !== 0) return false;
  try {
    return recordsAreComments(text, yaml.load(text, { schema: yaml.CORE_SCHEMA }), yaml);
  } catch {
    return false;
  }
}

function loadYaml() {
  try {
    return require("js-yaml");
  } catch {
    process.stderr.write("❌ The compose hardening rule reads YAML with js-yaml, which is not installed: run `bun install` at the repository root.\n");
    process.exit(2);
  }
}

// CLI: `node composeHardening.js refusals <file>` prints `<service>\x1f<why>` lines (nothing when
// the file passes) and exits 0; `node composeHardening.js fallback <file>` exits 0 when the file
// records the root fallback, 1 otherwise. Either exits 2 when the file cannot be read.
if (require.main === module) {
  const [mode, file] = process.argv.slice(2);
  if (!["refusals", "fallback"].includes(mode) || !file) {
    process.stderr.write("usage: composeHardening.js refusals|fallback <compose file>\n");
    process.exit(2);
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    process.stderr.write(`❌ The compose hardening rule could not read ${file} (${err.code || "error"}).\n`);
    process.exit(2);
  }
  if (mode === "fallback") process.exit(runsAsRootFallback(text, loadYaml()) ? 0 : 1);
  // A name or reason never breaks the line protocol: control characters become a space.
  const oneLine = (s) => s.replace(/[\x00-\x1f\x7f]+/g, " ");
  const out = hardeningRefusals(text, loadYaml()).map(({ service, why }) => `${oneLine(service)}\x1f${oneLine(why)}\n`);
  process.stdout.write(out.join(""));
}

module.exports = { hardeningRefusals, runsAsRootFallback, ALLOWED_KEYS, CAPS_ALLOWED };
