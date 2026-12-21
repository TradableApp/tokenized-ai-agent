"use strict";

const { expect } = require("chai");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The database password and the server CA are not in the env files: rofl-set-secrets.sh reads them
// from Secret Manager and pushes them as ROFL secrets. The oracle connects with its own database
// role, so its password is its own secret, not the one sense-ai-core uses. A fetch that fails or
// comes back empty stops the run: going on would leave the old ROFL secret in place, and the
// oracle would boot with a password that no longer matches its role.

const REPO_ROOT = path.join(__dirname, "..", "..");
const SET_SECRETS = path.join(REPO_ROOT, "scripts", "rofl-set-secrets.sh");
const ENV_SECTIONS = path.join(REPO_ROOT, "scripts", "rofl-env-sections.sh");
const MARKER = "# === 📄 ORC BUNDLE CONFIGURATION (PLAINTEXT) ===";
const PASSWORD_SECRET = "SENSE_AI_ORACLE_SQL_PASSWORD";
const CA_SECRET = "SENSE_AI_APP_SQL_SERVER_CA_CERT";
const PROJECT = "tradable-app-garrick";
const FETCHED_VALUE = "made-up-password-value";

/** Runs `body` in bash with rofl-env-sections.sh sourced. */
function withSections(body, ...args) {
  return spawnSync("bash", ["-c", `. "$1"; shift; ${body}`, "_", ENV_SECTIONS, ...args], {
    encoding: "utf8",
  });
}

/**
 * A throwaway repo root with env files, a compose template, rofl.yaml and PATH shims. `gcloudFor`
 * is the shim's answer to a Secret Manager read, as a shell `case` body on the secret's name.
 */
function makeWorkspace(gcloudFor) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ta-rofl-sm-"));
  fs.mkdirSync(path.join(dir, "oracle"));
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(
    path.join(dir, "oracle", ".env.oracle"),
    ["SLACK_ACCESS_TOKEN=slack-token", MARKER, ""].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, "oracle", ".env.oracle.base-testnet"),
    [
      "PRIVATE_KEY=0xabc",
      "POSTGRES_PASSWORD=",
      "POSTGRES_SERVER_CA_CERT=",
      "POSTGRES_HOST=203.0.113.10",
      MARKER,
      "POSTGRES_AGENT_DATABASE=oracle_agent",
      "POSTGRES_USER=senseai_oracle",
      "mcp=",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, "compose.base-testnet.yaml"),
    [
      "services:",
      "  oracle:",
      "    environment:",
      "      - STALE=1",
      "    ports:",
      '      - "3000:3000"',
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, "rofl.yaml"),
    [
      "deployments:",
      "  base-testnet:",
      "    app_id: rofl1testnet",
      "    secrets:",
      "      - name: POSTGRES_PASSWORD",
      "        value: enc",
      "",
    ].join("\n"),
  );

  const log = path.join(dir, "shim.log");
  const shim = (name, body) => {
    const file = path.join(dir, "bin", name);
    fs.writeFileSync(file, `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}\n`);
    fs.chmodSync(file, 0o755);
  };
  shim("oasis", "exit 0");
  shim(
    "gcloud",
    [
      'secret=""',
      'for arg in "$@"; do case "$arg" in --secret=*) secret="${arg#--secret=}";; esac; done',
      'case "$secret" in',
      gcloudFor,
      "esac",
    ].join("\n"),
  );
  return { dir, log };
}

function run(ws) {
  const res = spawnSync("bash", [SET_SECRETS, "base-testnet"], {
    cwd: ws.dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${path.join(ws.dir, "bin")}:${process.env.PATH}` },
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

const readLog = (ws) => (fs.existsSync(ws.log) ? fs.readFileSync(ws.log, "utf8") : "");

describe("Secret Manager secrets in rofl-set-secrets.sh", function () {
  this.timeout(20000);

  describe("the name mapping (rofl-env-sections.sh)", function () {
    it("maps the database password to the oracle's own secret", function () {
      const res = withSections('sm_secret_name_for_key "$1"', "POSTGRES_PASSWORD");

      expect(res.status, res.stderr).to.equal(0);
      expect(res.stdout.trim()).to.equal(PASSWORD_SECRET);
    });

    it("keeps the server CA on the instance's shared secret", function () {
      const res = withSections('sm_secret_name_for_key "$1"', "POSTGRES_SERVER_CA_CERT");

      expect(res.stdout.trim()).to.equal(CA_SECRET);
    });

    it("maps nothing else", function () {
      for (const key of ["POSTGRES_USER", "POSTGRES_CLIENT_CERT", "PRIVATE_KEY", ""]) {
        const res = withSections('sm_secret_name_for_key "$1"', key);
        expect(res.stdout.trim(), key).to.equal("");
      }
    });

    it("has a name for every key Secret Manager owns", function () {
      const res = withSections(
        'for k in POSTGRES_PASSWORD POSTGRES_SERVER_CA_CERT POSTGRES_CLIENT_CERT POSTGRES_CLIENT_KEY PRIVATE_KEY; do if is_sm_managed_key "$k"; then printf "%s=%s\\n" "$k" "$(sm_secret_name_for_key "$k")"; fi; done',
      );

      expect(res.stdout.trim().split("\n")).to.deep.equal([
        `POSTGRES_PASSWORD=${PASSWORD_SECRET}`,
        `POSTGRES_SERVER_CA_CERT=${CA_SECRET}`,
      ]);
    });

    it("is defined in one place: rofl-set-secrets.sh reads it from the sourced file", function () {
      const script = fs.readFileSync(SET_SECRETS, "utf8");

      expect(script).to.not.match(/^\s*sm_secret_name_for_key\s*\(\)/m);
      expect(script).to.not.include("SENSE_AI_APP_SQL_PASSWORD");
    });
  });

  describe("fetching", function () {
    let ws;
    afterEach(function () {
      if (ws) fs.rmSync(ws.dir, { recursive: true, force: true });
      ws = null;
    });

    it("fetches the oracle's password secret and pushes it, without printing the value", function () {
      ws = makeWorkspace(`  *) echo "${FETCHED_VALUE}";;`);
      const { code, out } = run(ws);

      expect(code, out).to.equal(0);
      const log = readLog(ws);
      expect(log).to.include(`--secret=${PASSWORD_SECRET} --project=${PROJECT}`);
      expect(log).to.include("secret set POSTGRES_PASSWORD --deployment base-testnet");
      expect(out).to.include(`POSTGRES_PASSWORD  (← ${PASSWORD_SECRET})`);
      expect(out).to.not.include(FETCHED_VALUE);
    });

    it("stops when a fetch fails, naming the secret and the project, and leaves the ROFL secret alone", function () {
      ws = makeWorkspace(
        [
          `  ${PASSWORD_SECRET}) echo "ERROR: (gcloud.secrets.versions.access) NOT_FOUND" >&2; exit 1;;`,
          `  *) echo "${FETCHED_VALUE}";;`,
        ].join("\n"),
      );
      const { code, out } = run(ws);

      expect(code, out).to.not.equal(0);
      expect(out).to.include(PASSWORD_SECRET);
      expect(out).to.include(PROJECT);
      expect(out).to.include("❌");
      expect(out).to.not.include(FETCHED_VALUE);
      const log = readLog(ws);
      expect(log).to.not.include("secret rm POSTGRES_PASSWORD");
      expect(log).to.not.include("secret set POSTGRES_PASSWORD");
      // Nothing after the failed fetch runs: no orphan purge.
      expect(out).to.not.include("Done: secrets synced");
    });

    it("stops when a fetch comes back empty", function () {
      ws = makeWorkspace([`  ${CA_SECRET}) ;;`, `  *) echo "${FETCHED_VALUE}";;`].join("\n"));
      const { code, out } = run(ws);

      expect(code, out).to.not.equal(0);
      expect(out).to.include(CA_SECRET);
      expect(out).to.include(PROJECT);
      expect(out).to.include("empty");
      expect(readLog(ws)).to.not.include("secret set POSTGRES_SERVER_CA_CERT");
      expect(out).to.not.include(FETCHED_VALUE);
    });
  });
});
