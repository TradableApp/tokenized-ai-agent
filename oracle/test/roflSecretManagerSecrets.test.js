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
const SHARED_PASSWORD_SECRET = "SENSE_AI_APP_SQL_PASSWORD";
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
function makeWorkspace(
  gcloudFor,
  {
    userLines = ["POSTGRES_USER=senseai_oracle"],
    secretLines = [],
    env = "base-testnet",
    withDatabase = true,
  } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ta-rofl-sm-"));
  fs.mkdirSync(path.join(dir, "oracle"));
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(
    path.join(dir, "oracle", ".env.oracle"),
    ["SLACK_ACCESS_TOKEN=slack-token", MARKER, ""].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, "oracle", `.env.oracle.${env}`),
    [
      "PRIVATE_KEY=0xabc",
      ...(withDatabase
        ? ["POSTGRES_PASSWORD=", "POSTGRES_SERVER_CA_CERT=", "POSTGRES_HOST=203.0.113.10"]
        : []),
      ...secretLines,
      MARKER,
      ...(withDatabase ? ["POSTGRES_AGENT_DATABASE=oracle_agent"] : []),
      ...userLines,
      "mcp=",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(dir, `compose.${env}.yaml`),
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
      `  ${env}:`,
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
  return { dir, log, env };
}

function run(ws) {
  const res = spawnSync("bash", [SET_SECRETS, ws.env], {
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
    it("maps the database password to the secret of the role the env file names", function () {
      const own = withSections(
        'sm_secret_name_for_key "$1" "$2"',
        "POSTGRES_PASSWORD",
        "senseai_oracle",
      );
      const shared = withSections(
        'sm_secret_name_for_key "$1" "$2"',
        "POSTGRES_PASSWORD",
        "senseai",
      );

      expect(own.status, own.stderr).to.equal(0);
      expect(own.stdout.trim()).to.equal(PASSWORD_SECRET);
      expect(shared.status, shared.stderr).to.equal(0);
      expect(shared.stdout.trim()).to.equal(SHARED_PASSWORD_SECRET);
    });

    it("names no password secret for an unset, empty or unknown role, and fails", function () {
      for (const args of [[], [""], ["senseai_oracle2"], [" senseai"], ["postgres"]]) {
        const res = withSections('sm_secret_name_for_key POSTGRES_PASSWORD "$@"', ...args);
        expect(res.stdout.trim(), JSON.stringify(args)).to.equal("");
        expect(res.status, JSON.stringify(args)).to.not.equal(0);
      }
    });

    it("keeps the server CA on the instance's shared secret, whatever the role", function () {
      for (const user of ["senseai_oracle", "senseai", ""]) {
        const res = withSections(
          'sm_secret_name_for_key "$1" "$2"',
          "POSTGRES_SERVER_CA_CERT",
          user,
        );
        expect(res.stdout.trim(), user).to.equal(CA_SECRET);
      }
    });

    it("maps nothing else", function () {
      for (const key of ["POSTGRES_USER", "POSTGRES_CLIENT_CERT", "PRIVATE_KEY", ""]) {
        const res = withSections('sm_secret_name_for_key "$1" senseai_oracle', key);
        expect(res.stdout.trim(), key).to.equal("");
      }
    });

    it("has a name for every key Secret Manager owns", function () {
      const res = withSections(
        'for k in POSTGRES_PASSWORD POSTGRES_SERVER_CA_CERT POSTGRES_CLIENT_CERT POSTGRES_CLIENT_KEY PRIVATE_KEY; do if is_sm_managed_key "$k"; then printf "%s=%s\\n" "$k" "$(sm_secret_name_for_key "$k" senseai_oracle)"; fi; done',
      );

      expect(res.stdout.trim().split("\n")).to.deep.equal([
        `POSTGRES_PASSWORD=${PASSWORD_SECRET}`,
        `POSTGRES_SERVER_CA_CERT=${CA_SECRET}`,
      ]);
    });

    it("the reader takes POSTGRES_USER from the config section, the env-specific file first", function () {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ta-rofl-user-"));
      try {
        const specific = path.join(dir, "specific");
        const base = path.join(dir, "base");
        fs.writeFileSync(
          specific,
          ["POSTGRES_PASSWORD=", MARKER, "POSTGRES_USER=senseai_oracle  ", ""].join("\n"),
        );
        fs.writeFileSync(base, [MARKER, "POSTGRES_USER=senseai", ""].join("\n"));
        const both = withSections(
          'rofl_env_reset; process_file "$1"; process_file "$2"; printf "[%s]" "$POSTGRES_USER_VALUE"',
          specific,
          base,
        );
        expect(both.stdout).to.equal("[senseai_oracle]");

        // Above the delimiter it is not config: no role is read from it.
        fs.writeFileSync(specific, ["POSTGRES_USER=senseai_oracle", MARKER, ""].join("\n"));
        const above = withSections(
          'rofl_env_reset; process_file "$1" > /dev/null; printf "[%s]" "$POSTGRES_USER_VALUE"',
          specific,
        );
        expect(above.stdout).to.equal("[]");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("is defined in one place: rofl-set-secrets.sh reads it from the sourced file", function () {
      const script = fs.readFileSync(SET_SECRETS, "utf8");

      expect(script).to.not.match(/^\s*sm_secret_name_for_key\s*\(\)/m);
      expect(script).to.not.include(SHARED_PASSWORD_SECRET);
      expect(script).to.not.include(PASSWORD_SECRET);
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

    it("fetches the shared role's password when the env file names the shared role", function () {
      ws = makeWorkspace(`  *) echo "${FETCHED_VALUE}";;`, {
        userLines: ["POSTGRES_USER=senseai"],
      });
      const { code, out } = run(ws);

      expect(code, out).to.equal(0);
      const log = readLog(ws);
      expect(log).to.include(`--secret=${SHARED_PASSWORD_SECRET} --project=${PROJECT}`);
      expect(log).to.not.include(`--secret=${PASSWORD_SECRET} `);
    });

    for (const [what, options] of [
      ["no POSTGRES_USER", { userLines: [] }],
      ["an empty POSTGRES_USER", { userLines: ["POSTGRES_USER="] }],
      ["another role", { userLines: ["POSTGRES_USER=some_other_role"] }],
      [
        "POSTGRES_USER above the delimiter only",
        { userLines: [], secretLines: ["POSTGRES_USER=senseai_oracle"] },
      ],
    ]) {
      it(`stops before any ROFL secret is touched, for ${what}`, function () {
        ws = makeWorkspace(`  *) echo "${FETCHED_VALUE}";;`, options);
        const { code, out } = run(ws);

        expect(code, out).to.not.equal(0);
        expect(out).to.include("POSTGRES_USER");
        expect(out).to.include("senseai_oracle");
        expect(out).to.include("senseai");
        expect(out).to.not.include("some_other_role");
        const log = readLog(ws);
        expect(log).to.not.include("secret set");
        expect(log).to.not.include("secret rm");
        expect(log).to.not.include("secrets versions access");
        // The compose is not rewritten either.
        expect(fs.readFileSync(path.join(ws.dir, "compose.base-testnet.yaml"), "utf8")).to.include(
          "STALE=1",
        );
      });
    }

    describe("a deployment with no database configuration (the Sapphire ones)", function () {
      it("skips the role check and fetches and pushes neither database secret, saying so once", function () {
        ws = makeWorkspace(`  *) echo "${FETCHED_VALUE}";;`, {
          env: "testnet",
          withDatabase: false,
          userLines: [],
        });
        const { code, out } = run(ws);

        expect(code, out).to.equal(0);
        const log = readLog(ws);
        expect(log).to.not.include("secrets versions access");
        expect(log).to.not.include("secret set POSTGRES_PASSWORD");
        expect(log).to.not.include("secret rm POSTGRES_PASSWORD");
        expect(log).to.not.include("secret set POSTGRES_SERVER_CA_CERT");
        const said = out.split("\n").filter((line) => line.includes("no database configuration"));
        expect(said, out).to.have.length(1);
        expect(said[0]).to.include("POSTGRES_PASSWORD");
        expect(out).to.not.include(FETCHED_VALUE);
        // The rest of the run still happens: the other secrets are pushed.
        expect(log).to.include("secret set PRIVATE_KEY --deployment testnet");
      });

      it("still requires the role when the same deployment has database configuration", function () {
        ws = makeWorkspace(`  *) echo "${FETCHED_VALUE}";;`, { env: "testnet", userLines: [] });
        const { code, out } = run(ws);

        expect(code, out).to.not.equal(0);
        expect(out).to.include("POSTGRES_USER");
        expect(readLog(ws)).to.not.include("secret set");
      });

      for (const env of ["base-testnet", "base-mainnet"]) {
        it(`never skips on ${env}: no database configuration there stops the run`, function () {
          ws = makeWorkspace(`  *) echo "${FETCHED_VALUE}";;`, {
            env,
            withDatabase: false,
            userLines: [],
          });
          const { code, out } = run(ws);

          expect(code, out).to.not.equal(0);
          expect(out).to.not.include("no database configuration");
          const log = readLog(ws);
          expect(log).to.not.include("secret set");
          expect(log).to.not.include("secrets versions access");
        });
      }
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
