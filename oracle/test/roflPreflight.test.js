const chai = require("chai");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { expect } = chai;
const { initFixtureRepo, commitChange } = require("./helpers/gitFixture");

// Guards `scripts/rofl-preflight.sh`, the last gate before an ORC bundle exists.
//
// WHY THIS FILE EXISTS. Review of PR #85 flagged that the most security-relevant behaviour in
// that script — exit 1 when the ORC marker is absent — had no automated test, and that the
// verified pre-fix bypass (a compose whose only config line was `0xYourAIAgentAddressHere`
// passing with exit 0) was a cheap regression case. It was right: every bypass found in that
// script during the review was reachable only on a hand-edited compose, and each fix to it
// narrowed something else by accident. Without a test the next patch re-opens one silently.
//
// The script is at the REPO root, not under oracle/, but the only JS suite in this repo lives
// here — so this drives it as a subprocess rather than importing anything.

const REPO_ROOT = path.join(__dirname, "..", "..");
const PREFLIGHT = path.join(REPO_ROOT, "scripts", "rofl-preflight.sh");
const MARKER = "# === 📄 ORC BUNDLE CONFIGURATION (PLAINTEXT) ===";

// Every real compose carries this, and preflight now fails without it. It is injected into
// the fixture rather than repeated in each case so the parsing tests below keep testing
// parsing — a test about CRLF handling should not also have to assert a Postgres key. The
// gate itself is covered by its own case, which omits it via `omitAgentDb`.
const AGENT_DB_LINE = "- POSTGRES_AGENT_DATABASE=oracle_agent";
// A Base compose must name the oracle's own database role; injected the same way, and left out
// with `omitUser` by the cases about that rule.
const USER_LINE = "- POSTGRES_USER=senseai_oracle";

// The bundle measures the compose file, so an image is accepted only when named by its digest,
// and by its digest alone: the registry transport refuses a reference with a tag and a digest.
const DIGEST = `sha256:${"0123456789abcdef".repeat(4)}`;
const PINNED_IMAGE = `ghcr.io/tradableapp/tokenized-ai-agent@${DIGEST}`;

// The commit the pinned image was built from, written by pin-image-digest.sh beside the digest.
// The fixture repository's HEAD stands in for this token when the compose is written.
const HEAD = "__HEAD__";
const builtFromLine = (sha) => `# image-built-from: ${sha}`;

// What every deployed oracle service carries (scripts/rofl-container-hardening.sh): the image's
// entrypoint drops root itself, so the service starts it as root (`user: "0:0"`; the image's own
// default is its unprivileged user) and sets no `entrypoint:`; every capability dropped but the
// four the entrypoint needs before the drop; no new privileges; a read-only root filesystem.
const HARDENING = [
  'user: "0:0"',
  "cap_drop:",
  "  - ALL",
  "cap_add:",
  "  - CHOWN",
  "  - SETUID",
  "  - SETGID",
  "  - SETPCAP",
  "security_opt:",
  "  - no-new-privileges:true",
  "read_only: true",
  "tmpfs:",
  "  - /tmp:rw,noexec,nosuid,nodev,mode=1777",
];

/** Wraps config lines in enough compose shape to exercise the bounded scan, not a stub. */
function composeFixture(
  configLines,
  {
    marker = MARKER,
    omitAgentDb = false,
    omitUser = false,
    secretLines = [],
    imageLine = `image: ${PINNED_IMAGE}`,
    moreServices = [],
    builtFrom = [builtFromLine(HEAD)],
    hardening = HARDENING,
  } = {},
) {
  return [
    "services:",
    "  oracle:",
    ...(imageLine === null ? [] : [...builtFrom.map((l) => `    ${l}`), `    ${imageLine}`]),
    ...hardening.map((l) => `    ${l}`),
    "    environment:",
    "      # === 🔐 ROFL SECRETS ===",
    "      - PRIVATE_KEY=${PRIVATE_KEY:-}",
    ...secretLines.map((l) => `      ${l}`),
    `      ${marker}`,
    ...(omitAgentDb ? [] : [`      ${AGENT_DB_LINE}`]),
    ...(omitUser ? [] : [`      ${USER_LINE}`]),
    ...configLines.map((l) => `      ${l}`),
    // ports:/volumes: after the environment block: in_config_block is never reset, so these
    // fall inside the scan and must not be parsed as key/value pairs.
    "    ports:",
    '      - "3000:3000"',
    "    volumes:",
    "      - /run/rofl-appd.sock:/run/rofl-appd.sock",
    ...moreServices,
    "",
  ].join("\n");
}

/**
 * Writes the compose into a fixture repository (its HEAD replaces HEAD in the text) and runs the
 * preflight on it. `envFiles` writes oracle/.env.oracle.<env> (`specific`) and oracle/.env.oracle
 * (`base`), invented values only, an hour older than the compose unless `composeOlder` is set.
 * `afterCommit(dir)` changes the repository before the run.
 */
function runPreflight(
  contents,
  name = "compose.base-testnet.yaml",
  { env = process.env, mode, repo = true, envFiles, composeOlder = false, afterCommit } = {},
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ta-preflight-"));
  const sha = repo ? initFixtureRepo(dir) : "0".repeat(40);
  if (afterCommit) afterCommit(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, contents.split(HEAD).join(sha));
  if (envFiles) {
    const envName = name.replace(/^compose\./, "").replace(/\.yaml$/, "");
    fs.mkdirSync(path.join(dir, "oracle"), { recursive: true });
    const written = [];
    if (envFiles.specific !== undefined) written.push([path.join(dir, "oracle", `.env.oracle.${envName}`), envFiles.specific]);
    if (envFiles.base !== undefined) written.push([path.join(dir, "oracle", ".env.oracle"), envFiles.base]);
    const now = Date.now() / 1000;
    for (const [envPath, text] of written) {
      fs.writeFileSync(envPath, text);
      fs.utimesSync(envPath, now - 3600, now - 3600);
    }
    fs.utimesSync(file, composeOlder ? now - 7200 : now, composeOlder ? now - 7200 : now);
  }
  if (mode !== undefined) fs.chmodSync(file, mode);

  try {
    const out = execFileSync("bash", [PREFLIGHT, file], { encoding: "utf8", env });
    return { code: 0, out };
  } catch (err) {
    return { code: err.status, out: `${err.stdout || ""}${err.stderr || ""}` };
  }
}

describe("rofl-preflight.sh", function () {
  it("passes a clean compose", function () {
    const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn", "- mcp="]));

    expect(code).to.equal(0);
    expect(out).to.include("✅");
  });

  it("fails closed when the ORC marker is absent", function () {
    // The bypass this script was written to close, and which two later fixes each re-opened in a
    // different way. The placeholder makes it non-vacuous: it MUST be reported.
    const { code, out } = runPreflight(
      composeFixture(["- AI_AGENT_CONTRACT_ADDRESS=0xYourAIAgentAddressHere"], {
        marker: "# not the marker",
      }),
    );

    expect(code).to.equal(1);
    expect(out).to.include("ORC BUNDLE CONFIGURATION");
  });

  it("rejects a placeholder value", function () {
    const { code, out } = runPreflight(
      composeFixture(["- AI_AGENT_CONTRACT_ADDRESS=0xYourAIAgentAddressHere"]),
    );

    expect(code).to.equal(1);
    expect(out).to.include("placeholder");
  });

  it("rejects a quoted value", function () {
    // docker-compose keeps the quotes, so an exact comparison in the container takes the wrong
    // branch. sense-ai-core shipped exactly this on mainnet with SANTIMENT_TIER.
    const { code, out } = runPreflight(composeFixture(['- SANTIMENT_TIER="MAX"']));

    expect(code).to.equal(1);
    expect(out).to.include("quoted");
  });

  it("rejects an inline comment in a config value", function () {
    const { code, out } = runPreflight(composeFixture(["- MODE=home # Or latest"]));

    expect(code).to.equal(1);
    expect(out).to.include("inline comment");
  });

  it("does not mistake a hashtag for an inline comment", function () {
    const { code } = runPreflight(composeFixture(["- TOPICS=defi, #DeFi, layer2 #ETH"]));

    expect(code).to.equal(0);
  });

  it("rejects a non-empty mcp, which registers zero MCP servers", function () {
    for (const bad of ['- mcp=""', "- mcp=#", "-  mcp=#"]) {
      const { code, out } = runPreflight(composeFixture([bad]));

      expect(code, bad).to.equal(1);
      expect(out, bad).to.include("mcp");
    }
  });

  it("allows bare mcp=", function () {
    const { code } = runPreflight(composeFixture(["- mcp="]));

    expect(code).to.equal(0);
  });

  it("does not parse ports or volumes as key/value pairs", function () {
    const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"]));

    expect(code).to.equal(0);
    expect(out).to.not.include("3000:3000");
    expect(out).to.not.include("rofl-appd.sock");
  });

  it("still opens the scan when the marker line has trailing whitespace", function () {
    const { code, out } = runPreflight(
      composeFixture(["- X=0xYourThingHere"], { marker: `${MARKER}   ` }),
    );

    expect(code).to.equal(1);
    expect(out).to.include("placeholder");
  });

  it("accepts a CRLF compose", function () {
    // awk trimmed [ \t] while the shell trimmed [[:space:]]; on CRLF the marker never matched
    // and a valid file was rejected.
    const { code } = runPreflight(composeFixture(["- LOG_LEVEL=warn"]).replace(/\n/g, "\r\n"));

    expect(code).to.equal(0);
  });

  describe("every image is pinned by digest", function () {
    const refusesImage = ({ code, out }, service) => {
      expect(code, out).to.equal(1);
      expect(out).to.include("not pinned by digest");
      expect(out).to.include(`'${service}'`);
      expect(out).to.include("compose.base-testnet.yaml");
      expect(out).to.include("bun run image:pin:base-testnet");
    };

    it("accepts an image named by its digest alone", function () {
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"]));

      expect(code, out).to.equal(0);
      expect(out).to.not.include("not pinned by digest");
    });

    it("accepts a quoted reference, and a registry host with a port", function () {
      const quoted = runPreflight(composeFixture(["- LOG_LEVEL=warn"], { imageLine: `image: "${PINNED_IMAGE}"` }));
      expect(quoted.code, quoted.out).to.equal(0);

      // The digest rule reads the host and port; the hardening rule then refuses the image, since
      // `user: "0:0"` is safe only for the oracle's own image (scripts/lib/composeHardening.js).
      const imageLine = `image: localhost:5000/tokenized-ai-agent@${DIGEST}`;
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"], { imageLine }));
      expect(out, out).to.not.include("not pinned by digest");
      expect(code, out).to.equal(1);
      expect(out).to.include("safe only for the oracle's image");
    });

    it("refuses an image named by tag and digest", function () {
      const imageLine = `image: ghcr.io/tradableapp/tokenized-ai-agent:test@${DIGEST}`;
      const result = runPreflight(composeFixture(["- LOG_LEVEL=warn"], { imageLine }));

      refusesImage(result, "oracle");
      expect(result.out).to.include("tag and a digest");
      // Where the tag goes instead.
      expect(result.out).to.include("# pinned from :<tag>");
    });

    it("refuses an image named by tag alone", function () {
      refusesImage(
        runPreflight(composeFixture(["- LOG_LEVEL=warn"], { imageLine: "image: ghcr.io/tradableapp/tokenized-ai-agent:test" })),
        "oracle",
      );
    });

    it("refuses a digest that is short, long, upper case or not hex", function () {
      const hex = "0123456789abcdef".repeat(4);
      for (const digest of [hex.slice(1), `${hex}0`, hex.toUpperCase(), `${hex.slice(1)}g`, ""]) {
        const imageLine = `image: ghcr.io/tradableapp/tokenized-ai-agent@sha256:${digest}`;
        refusesImage(runPreflight(composeFixture(["- LOG_LEVEL=warn"], { imageLine })), "oracle");
      }
    });

    it("refuses a digest of another algorithm, and two digests", function () {
      for (const imageLine of [
        `image: ghcr.io/tradableapp/tokenized-ai-agent@sha512:${"ab".repeat(64)}`,
        `image: ghcr.io/tradableapp/tokenized-ai-agent@${DIGEST}@${DIGEST}`,
      ]) {
        refusesImage(runPreflight(composeFixture(["- LOG_LEVEL=warn"], { imageLine })), "oracle");
      }
    });

    it("refuses an image interpolated from the environment", function () {
      const imageLine = "image: ${ORACLE_IMAGE}";
      refusesImage(runPreflight(composeFixture(["- LOG_LEVEL=warn"], { imageLine })), "oracle");
    });

    it("refuses one unpinned service among several, and names that one", function () {
      const result = runPreflight(
        composeFixture(["- LOG_LEVEL=warn"], {
          moreServices: [
            "  pinned-sidecar:",
            `    image: ghcr.io/example/sidecar@${DIGEST}`,
            "  sidecar:",
            "    image: ghcr.io/example/sidecar:1",
          ],
        }),
      );

      refusesImage(result, "sidecar");
      expect(result.out).to.not.include("'oracle'");
      expect(result.out).to.not.include("'pinned-sidecar'");
    });

    it("refuses a service with no image", function () {
      refusesImage(runPreflight(composeFixture(["- LOG_LEVEL=warn"], { imageLine: null })), "oracle");
    });

    it("refuses a compose with no service at all", function () {
      const { code, out } = runPreflight(["version: '3'", "volumes:", "  data: {}", ""].join("\n"));

      expect(code).to.equal(1);
      expect(out).to.include("not pinned by digest");
    });

    it("reads a CRLF compose and a trailing comment on the image line", function () {
      const imageLine = `image: ${PINNED_IMAGE}   # the release that went live`;
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"], { imageLine }).replace(/\n/g, "\r\n"));

      expect(code, out).to.equal(0);
    });

    describe("fails closed when the image lines cannot be read", function () {
      const failingAwkEnv = () => {
        const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ta-preflight-bin-"));
        fs.writeFileSync(path.join(bin, "awk"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
        return { ...process.env, PATH: `${bin}:${process.env.PATH}` };
      };

      it("refuses when the reader fails with no output", function () {
        const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"]), "compose.base-testnet.yaml", {
          env: failingAwkEnv(),
        });

        expect(code).to.equal(1);
        expect(out).to.include("could not read the image entries");
        expect(out).to.not.include("✅");
      });

      it("refuses when the file cannot be read", function () {
        if (process.getuid && process.getuid() === 0) this.skip(); // root reads a mode-000 file
        const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"]), "compose.base-testnet.yaml", { mode: 0o000 });

        expect(code).to.equal(1);
        expect(out).to.include("could not read the image entries");
        expect(out).to.not.include("✅");
      });

      it("has the lib refuse on its own, with a non-zero exit", function () {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ta-preflight-"));
        const file = path.join(dir, "compose.yaml");
        fs.writeFileSync(file, composeFixture(["- LOG_LEVEL=warn"]));
        let failed;
        try {
          execFileSync("bash", [path.join(REPO_ROOT, "scripts", "rofl-image-refs.sh"), "--unpinned", file], {
            encoding: "utf8",
            env: failingAwkEnv(),
          });
        } catch (err) {
          failed = err;
        }

        expect(failed, "the lib exited 0").to.not.equal(undefined);
        expect(failed.stdout).to.include("could not read the image entries");
      });
    });

    it("names the release command for a mainnet compose", function () {
      const imageLine = "image: ghcr.io/tradableapp/tokenized-ai-agent:base-mainnet-latest";
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"], { imageLine }), "compose.base-mainnet.yaml");

      expect(code).to.equal(1);
      expect(out).to.include("bun run release:base-mainnet");
    });
  });

  describe("POSTGRES_AGENT_DATABASE gate", function () {
    it("rejects a compose that declares no agent database", function () {
      // The real case: compose.testnet.yaml and compose.mainnet.yaml were both regenerated
      // before Postgres was added to the env files, so they carried no POSTGRES_* keys while
      // their base-* siblings had the full block. Without the key plugin-sql falls through to
      // PGLite, whose schema the oracle's programmatic boot never creates, and the runtime
      // dies ~30s in on `relation "agents" does not exist`.
      const { code, out } = runPreflight(
        composeFixture(["- LOG_LEVEL=warn"], { omitAgentDb: true }),
      );

      expect(code).to.equal(1);
      expect(out).to.include("POSTGRES_AGENT_DATABASE");
    });

    it("rejects a compose that declares the key with an empty value", function () {
      // The assert's own comment says "present and non-empty". A bare `- POSTGRES_AGENT_DATABASE=`
      // is exactly the shape a half-finished regeneration leaves behind, and an empty value is no
      // more usable than an absent one — plugin-sql falls through to PGLite either way. Empty
      // values demonstrably do reach generated composes: `mcp=` is one, by design.
      const { code, out } = runPreflight(
        composeFixture(["- POSTGRES_AGENT_DATABASE=", "- LOG_LEVEL=warn"], { omitAgentDb: true }),
      );

      expect(code).to.equal(1);
      expect(out).to.include("POSTGRES_AGENT_DATABASE");
    });

    it("is not satisfied by a secret-form reference to the key", function () {
      // `${POSTGRES_AGENT_DATABASE:-}` is how the SECRET section carries a key: the value is
      // injected by rofl-appd at run time, and the `:-` default means an unset secret arrives
      // EMPTY. Every generated compose puts this key in the plaintext CONFIG section instead
      // (`- POSTGRES_AGENT_DATABASE=oracle_agent`), which is what the gate is asserting — so a
      // key that migrated to the secret section must reopen the gate, not slip through it.
      // Runtime injection is exactly the case this gate cannot verify, and the cost of being
      // wrong is paid from inside a TEE after the bundle is signed.
      const { code, out } = runPreflight(
        composeFixture(["- POSTGRES_AGENT_DATABASE=${POSTGRES_AGENT_DATABASE:-}"], {
          omitAgentDb: true,
        }),
      );

      expect(code).to.equal(1);
      expect(out).to.include("POSTGRES_AGENT_DATABASE");
    });

    it("is not satisfied by a key that merely starts with the same name", function () {
      // The check matches on a both-sides-delimited record precisely so this cannot pass.
      const { code, out } = runPreflight(
        composeFixture(["- POSTGRES_AGENT_DATABASE_EXTRA=oracle_agent"], { omitAgentDb: true }),
      );

      expect(code).to.equal(1);
      expect(out).to.include("POSTGRES_AGENT_DATABASE");
    });
  });

  describe("the oracle's own database role", function () {
    // sense-ai-core connects as `senseai`. The oracle has its own role, so the two services do not
    // share one password and each holds only the grants it uses. A Base compose that still names
    // the shared role is refused unless the operator says, in the shell, that it is meant (a
    // rollback), so going back is one setting and needs no new image.
    const ACCEPT = "ORACLE_SHARED_DB_ROLE_ACCEPTED";
    const withEnv = (extra) => ({ env: { ...process.env, ...extra } });
    const withoutAccept = () => {
      const env = { ...process.env };
      delete env[ACCEPT];
      return { env };
    };

    const role = (lines, options = {}) => composeFixture(lines, { omitUser: true, ...options });

    for (const name of ["compose.base-testnet.yaml", "compose.base-mainnet.yaml"]) {
      it(`refuses POSTGRES_USER=senseai in ${name}, with the reason and the fix`, function () {
        const { code, out } = runPreflight(role(["- POSTGRES_USER=senseai"]), name, withoutAccept());

        expect(code).to.equal(1);
        expect(out).to.include("POSTGRES_USER");
        expect(out).to.include("senseai_oracle");
        expect(out).to.include(`${ACCEPT}=1`);
      });

      it(`refuses ${name} with no POSTGRES_USER at all`, function () {
        const { code, out } = runPreflight(role(["- LOG_LEVEL=warn"]), name, withoutAccept());

        expect(code, out).to.equal(1);
        expect(out).to.include("POSTGRES_USER");
      });
    }

    it("passes the oracle's own role", function () {
      const { code, out } = runPreflight(role(["- POSTGRES_USER=senseai_oracle"]), undefined, withoutAccept());

      expect(code, out).to.equal(0);
      expect(out).to.not.include(ACCEPT);
    });

    it("refuses an empty role, another name, a typo and a name that only starts with the shared one", function () {
      for (const user of ["", "senseai2", "senseai_orcale", "postgres", "SENSEAI_ORACLE"]) {
        const { code, out } = runPreflight(role([`- POSTGRES_USER=${user}`]), undefined, withEnv({ [ACCEPT]: "1" }));

        expect(code, `${user}: ${out}`).to.equal(1);
        expect(out).to.include("POSTGRES_USER");
      }
    });

    it("refuses a role with any space in it, the oracle's own included: the compose keeps the space", function () {
      for (const line of ["- POSTGRES_USER= senseai_oracle", "- POSTGRES_USER=senseai _oracle", "- POSTGRES_USER=  senseai"]) {
        const { code, out } = runPreflight(role([line]), undefined, withEnv({ [ACCEPT]: "1" }));

        expect(code, `${line}: ${out}`).to.equal(1);
        expect(out).to.include("space");
      }
    });

    it("checks every POSTGRES_USER line: a second one cannot hide the first", function () {
      for (const lines of [
        ["- POSTGRES_USER=senseai_oracle", "- POSTGRES_USER=senseai2"],
        ["- POSTGRES_USER=senseai2", "- POSTGRES_USER=senseai_oracle"],
        ["- POSTGRES_USER=senseai", "- POSTGRES_USER=senseai_oracle"],
      ]) {
        const { code, out } = runPreflight(role(lines), undefined, withoutAccept());

        expect(code, `${lines.join(" / ")}: ${out}`).to.equal(1);
      }
    });

    it(`passes the shared role with ${ACCEPT}=1, on one warning line`, function () {
      const { code, out } = runPreflight(role(["- POSTGRES_USER=senseai"]), "compose.base-mainnet.yaml", withEnv({ [ACCEPT]: "1" }));

      expect(code, out).to.equal(0);
      const warnings = out.split("\n").filter((line) => line.includes("POSTGRES_USER"));
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.match(/^⚠️/);
      expect(warnings[0]).to.include(ACCEPT);
      expect(out).to.include("✅");
    });

    it(`is not satisfied by any other value of ${ACCEPT}`, function () {
      for (const value of ["true", "yes", "0", " 1"]) {
        const { code } = runPreflight(role(["- POSTGRES_USER=senseai"]), undefined, withEnv({ [ACCEPT]: value }));

        expect(code, value).to.equal(1);
      }
    });

    it("does not check a compose that is not a Base deployment's", function () {
      for (const lines of [["- POSTGRES_USER=senseai"], ["- LOG_LEVEL=warn"]]) {
        const { code, out } = runPreflight(role(lines), "compose.yaml", withoutAccept());

        expect(code, out).to.equal(0);
      }
    });

    it("the tracked Base composes name the oracle's own role", function () {
      for (const name of ["compose.base-testnet.yaml", "compose.base-mainnet.yaml", "compose.yaml"]) {
        const users = fs
          .readFileSync(path.join(REPO_ROOT, name), "utf8")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.startsWith("- POSTGRES_USER="));

        expect(users, name).to.deep.equal(["- POSTGRES_USER=senseai_oracle"]);
      }
    });
  });

  describe("POSTGRES_HOST is a secret", function () {
    // The database address must never be written into a tracked compose: this repo is public.
    // A documentation address (RFC 5737) stands in for a real one.
    const ADDRESS = "203.0.113.7";

    it("rejects a literal address in the plaintext config, without printing it", function () {
      const { code, out } = runPreflight(composeFixture([`- POSTGRES_HOST=${ADDRESS}`]));

      expect(code).to.equal(1);
      expect(out).to.include("POSTGRES_HOST");
      expect(out).to.include("secret");
      expect(out).to.not.include(ADDRESS);
    });

    it("rejects a hostname in the plaintext config too", function () {
      const { code, out } = runPreflight(composeFixture(["- POSTGRES_HOST=db.example.com"]));

      expect(code).to.equal(1);
      expect(out).to.not.include("db.example.com");
    });

    it("passes the injected form in the secrets section", function () {
      const { code } = runPreflight(
        composeFixture(["- LOG_LEVEL=warn"], {
          secretLines: ["- POSTGRES_HOST=${POSTGRES_HOST:-}"],
        }),
      );

      expect(code).to.equal(0);
    });
  });

  describe("the oracle service runs hardened", function () {
    // The image's entrypoint starts as root only to reach the key service socket, then drops to
    // the oracle's user for good. The image itself defaults to that user, so the compose file says
    // `user: "0:0"` to start the entrypoint as root, and sets no `entrypoint:` that would skip it.
    // A file that replaces that entrypoint, adds a key a deployed service has no use for, or leaves
    // out the flags that limit what root can do before the drop is refused.
    const without = (...keys) => {
      const lines = [];
      let skipping = false;
      for (const line of HARDENING) {
        if (!line.startsWith(" ")) skipping = keys.includes(line.split(":")[0]);
        if (!skipping) lines.push(line);
      }
      return lines;
    };
    const refused = (hardening, why) => {
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"], { hardening }));
      expect(code, out).to.equal(1);
      expect(out).to.include("refusing to build an ORC bundle");
      expect(out).to.include("service 'oracle'");
      expect(out).to.include(why);
      return out;
    };

    // The rule alone, on a whole file: the bypasses below are written in shapes the preflight's
    // other, line-based checks do not read, so they are tested on the rule the preflight sources.
    const HARDENING_RULES = path.join(REPO_ROOT, "scripts", "rofl-container-hardening.sh");
    const rule = (text) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ta-hardening-"));
      const file = path.join(dir, "compose.yaml");
      fs.writeFileSync(file, text);
      const result = require("node:child_process").spawnSync(
        "bash",
        ["-c", '. "$1"; rofl_hardening_refusals "$2"', "_", HARDENING_RULES, file],
        { encoding: "utf8" },
      );
      return { code: result.status, out: result.stdout, err: result.stderr };
    };
    /** Refused by the rule: it exits non-zero or prints a refusal, and never passes in silence. */
    const ruleRefuses = (text, why) => {
      const { code, out, err } = rule(text);
      expect(code !== 0 || out.trim() !== "", `passed:\n${text}`).to.equal(true);
      if (why) expect(`${out}${err}`, text).to.include(why);
    };
    const rulePasses = (text) => {
      const { code, out, err } = rule(text);
      expect(code, err).to.equal(0);
      expect(out, text).to.equal("");
    };
    const service = (lines, name = "oracle") =>
      ["services:", `  ${name}:`, `    image: ${PINNED_IMAGE}`, ...lines.map((l) => `    ${l}`), ""].join("\n");

    it("passes the hardened service", function () {
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"]));
      expect(code, out).to.equal(0);
      expect(out).to.not.include("runs as root");
    });

    it('refuses a service without `user: "0:0"`: the image defaults to its own user, which cannot open the socket', function () {
      refused(without("user"), 'user: "0:0"');
    });

    it("refuses a service that sets `user:` to anything but root by id", function () {
      for (const user of ["user: node", 'user: "1000:1000"', 'user: "0"', "user: root"]) {
        refused([...without("user"), user], 'user: "0:0"');
      }
    });

    it("refuses an entrypoint other than the image's", function () {
      refused([...HARDENING, "entrypoint: /bin/sh -c 'node src/index.js'"], "entrypoint:");
    });

    it("refuses a service that does not drop every capability", function () {
      refused(without("cap_drop"), "cap_drop");
      refused([...without("cap_drop"), "cap_drop:", "  - NET_RAW"], "cap_drop");
      refused([...without("cap_drop"), "cap_drop: []"], "cap_drop");
    });

    it("refuses a capability added back beyond the four the entrypoint needs", function () {
      const out = refused([...HARDENING.slice(0, 8), "  - DAC_OVERRIDE", ...HARDENING.slice(8)], "DAC_OVERRIDE");
      expect(out).to.include("cap_add");
    });

    it("refuses a service without no-new-privileges, or with any other security option", function () {
      refused(without("security_opt"), "no-new-privileges");
      refused([...without("security_opt"), "security_opt:", "  - no-new-privileges:false"], "no-new-privileges");
      refused([...without("security_opt"), "security_opt:", "  - no-new-privileges:true", "  - seccomp=unconfined"], "security_opt");
      refused([...without("security_opt"), "security_opt:", "  - no-new-privileges:true", "  - apparmor=unconfined"], "security_opt");
      refused([...without("security_opt"), "security_opt:", "  - no-new-privileges:true", "  - no-new-privileges:false"], "security_opt");
    });

    it("refuses a service whose root filesystem is writable", function () {
      refused(without("read_only"), "read_only");
      refused([...without("read_only"), "read_only: false"], "read_only");
      refused([...without("read_only"), 'read_only: "true"'], "read_only");
    });

    it("refuses a privileged service, however `true` is spelled", function () {
      refused([...HARDENING, "privileged: true"], "privileged");
      refused([...HARDENING, "privileged: True"], "privileged");
      refused([...HARDENING, "privileged: yes"], "privileged");
    });

    it("refuses the keys that reach the host: pid, network mode, devices, and any volume but the key service socket", function () {
      refused([...HARDENING, "pid: host"], "pid");
      refused([...HARDENING, "network_mode: host"], "network_mode");
      refused([...HARDENING, "devices:", "  - /dev/sda:/dev/sda"], "devices");
      refused([...HARDENING, "ipc: host"], "ipc");
      refused([...HARDENING, "userns_mode: host"], "userns_mode");
      refused([...HARDENING, "group_add:", "  - \"0\""], "group_add");
      refused([...HARDENING, "command: [\"sh\", \"-c\", \"id\"]"], "command");
      refused([...HARDENING, "env_file: oracle/.env.oracle"], "env_file");
      // The fixture's own volume, plus one more, is refused for the extra one.
      const out = runPreflight(composeFixture(["- LOG_LEVEL=warn"]).replace("      - /run/rofl-appd.sock:/run/rofl-appd.sock", "      - /run/rofl-appd.sock:/run/rofl-appd.sock\n      - /:/host")).out;
      expect(out).to.include("volumes");
    });

    it("refuses a tmpfs that may run what is written to it, or that covers the socket's directory", function () {
      refused([...without("tmpfs"), "tmpfs:", "  - /tmp:rw,exec,nosuid,nodev,mode=1777"], "tmpfs");
      refused([...without("tmpfs"), "tmpfs:", "  - /run:rw,noexec,nosuid,nodev,mode=1777"], "tmpfs");
      refused([...without("tmpfs"), "tmpfs: /tmp"], "tmpfs");
    });

    it("refuses a tmpfs anywhere but the two places the oracle writes: one over the image's own files would hide them", function () {
      for (const target of ["/etc", "/usr", "/app/oracle/src", "/app/oracle/node_modules", "/app/oracle", "/tmp/sub", "/home/node"]) {
        refused([...without("tmpfs"), "tmpfs:", "  - /tmp:rw,noexec,nosuid,nodev,mode=1777", `  - ${target}:rw,noexec,nosuid,nodev,mode=1777`], "tmpfs");
      }
      rulePasses(service([...without("tmpfs"), "tmpfs:", "  - /tmp:rw,noexec,nosuid,nodev,mode=1777", "  - /app/oracle/.eliza:rw,noexec,nosuid,nodev,mode=1777"]));
    });

    it("reads flow lists and quoted items as well as block lists", function () {
      const { code, out } = runPreflight(
        composeFixture(["- LOG_LEVEL=warn"], {
          hardening: [
            "user: '0:0'",
            'cap_drop: ["ALL"]',
            "cap_add: [CHOWN, SETUID, 'SETGID', SETPCAP]",
            'security_opt: ["no-new-privileges:true"]',
            "read_only: true",
          ],
        }),
      );
      expect(code, out).to.equal(0);
    });

    it("refuses every service that is not hardened, by name", function () {
      const { code, out } = runPreflight(
        composeFixture(["- LOG_LEVEL=warn"], {
          moreServices: ["  helper:", `    image: ghcr.io/example/helper@${DIGEST}`],
        }),
      );
      expect(code, out).to.equal(1);
      expect(out).to.include("service 'helper'");
      expect(out).to.not.include("service 'oracle'");
    });

    describe('`user: "0:0"` only for the oracle\'s own image, alone in the file', function () {
      // Starting as root is safe only for an image whose entrypoint drops it: the oracle's. A
      // second service, or another image, would run as root with the key service socket in reach.
      const GOOD = ['user: "0:0"', "cap_drop: [ALL]", "cap_add: [CHOWN, SETUID, SETGID, SETPCAP]", "security_opt: [no-new-privileges:true]", "read_only: true"];
      const svc = (name, image) => [`  ${name}:`, `    image: ${image}`, ...GOOD.map((l) => `    ${l}`)];

      it("refuses a second service, even one as hardened as the oracle", function () {
        ruleRefuses(["services:", ...svc("oracle", PINNED_IMAGE), ...svc("helper", PINNED_IMAGE), ""].join("\n"), "one service");
      });

      it("refuses another image, pinned or not", function () {
        ruleRefuses(["services:", ...svc("oracle", `ghcr.io/example/other@${DIGEST}`), ""].join("\n"), "image");
        ruleRefuses(["services:", ...svc("oracle", `ghcr.io/tradableapp/tokenized-ai-agent-fork@${DIGEST}`), ""].join("\n"), "image");
        ruleRefuses(["services:", "  oracle:", ...GOOD.map((l) => `    ${l}`), ""].join("\n"), "image");
      });

      it("passes the oracle's image by digest, and by tag before a release pins it", function () {
        rulePasses(["services:", ...svc("oracle", PINNED_IMAGE), ""].join("\n"));
        rulePasses(["services:", ...svc("oracle", "ghcr.io/tradableapp/tokenized-ai-agent:base-mainnet-latest"), ""].join("\n"));
      });
    });

    describe("read as YAML, so no layout gets past it", function () {
      const GOOD = ['user: "0:0"', "cap_drop: [ALL]", "cap_add: [CHOWN, SETUID, SETGID, SETPCAP]", "security_opt: [no-new-privileges:true]", "read_only: true"];

      it("passes the hardened service written as a flow mapping, with comments and in any key order", function () {
        rulePasses(
          [
            "services:",
            "  # the oracle",
            `  oracle: {read_only: true, security_opt: ["no-new-privileges:true"], cap_add: [SETPCAP, CHOWN, SETGID, SETUID], cap_drop: [ALL], user: "0:0", image: "${PINNED_IMAGE}"}`,
            "",
          ].join("\n"),
        );
      });

      it("passes list items written at the key's own indent, and four-space indents", function () {
        rulePasses(
          [
            "services:",
            "    oracle:",
            `        image: ${PINNED_IMAGE}`,
            '        user: "0:0"',
            "        cap_drop:",
            "        - ALL",
            "        cap_add:",
            "        - CHOWN   # for the socket's group",
            "        - SETUID",
            "        - SETGID",
            "        - SETPCAP",
            "        security_opt:",
            "        - no-new-privileges:true",
            "        read_only: true",
            "",
          ].join("\n"),
        );
      });

      it("refuses a privileged service written as a flow mapping", function () {
        ruleRefuses(
          [
            "services:",
            `  oracle: {image: "${PINNED_IMAGE}", user: "0:0", cap_drop: [ALL], cap_add: [CHOWN, SETUID, SETGID, SETPCAP], security_opt: ["no-new-privileges:true"], read_only: true, privileged: true}`,
            "",
          ].join("\n"),
          "privileged",
        );
      });

      it("refuses SYS_ADMIN added back in list items at the key's own indent", function () {
        ruleRefuses(service(['user: "0:0"', "cap_drop: [ALL]", "cap_add:", "- CHOWN", "- SYS_ADMIN", "security_opt: [no-new-privileges:true]", "read_only: true"]), "SYS_ADMIN");
      });

      it("refuses `privileged: True` placed after the good lines", function () {
        ruleRefuses(service([...GOOD, "privileged: True"]), "privileged");
      });

      it("refuses a service the old reader never saw: four-space indents, a quoted name", function () {
        ruleRefuses(["services:", "    oracle:", `        image: ${PINNED_IMAGE}`, ""].join("\n"), "oracle");
        ruleRefuses(["services:", '  "oracle":', `    image: ${PINNED_IMAGE}`, ""].join("\n"), "oracle");
      });

      it("refuses a key given twice, so a good first value cannot hide a bad second one", function () {
        ruleRefuses(service([...GOOD, "read_only: false"]));
        ruleRefuses(service([...GOOD, "cap_drop: []"]));
      });

      it("refuses settings merged in from an anchor, and a service that extends another", function () {
        ruleRefuses(
          ["x-base: &base", "  privileged: true", "services:", "  oracle:", "    <<: *base", `    image: ${PINNED_IMAGE}`, ...GOOD.map((l) => `    ${l}`), ""].join("\n"),
          "<<",
        );
        ruleRefuses(service([...GOOD, "extends:", "  file: other.yaml", "  service: oracle"]), "extends");
      });

      it("refuses a file with no service, an empty services map, or anything but services at the top", function () {
        ruleRefuses(["version: '3'", "volumes:", "  data: {}", ""].join("\n"), "no service");
        ruleRefuses("services: {}\n", "no service");
        ruleRefuses(["services:", "  oracle:", `    image: ${PINNED_IMAGE}`, ...GOOD.map((l) => `    ${l}`), "networks:", "  default: {}", ""].join("\n"), "networks");
      });

      it("refuses a file that is not YAML it can read, and one it cannot open", function () {
        ruleRefuses("services:\n  oracle: {image: [\n");
        const { code } = (() => {
          const result = require("node:child_process").spawnSync(
            "bash",
            ["-c", '. "$1"; rofl_hardening_refusals "$2"', "_", HARDENING_RULES, path.join(os.tmpdir(), "ta-hardening-absent", "compose.yaml")],
            { encoding: "utf8" },
          );
          return { code: result.status };
        })();
        expect(code).to.not.equal(0);
      });
    });

    describe("the recorded fallback: root with the flags only", function () {
      // Agreed in advance for the case the drop cannot work on the machine: the service runs as
      // root, the image's entrypoint is bypassed, and every flag above still holds. It is a
      // compose-only change, written down in the file itself so the bundle shows it, and held to
      // exactly these lines.
      const RECORD = "# oracle-runs-as-root: the key service socket could not be reached after the drop";
      const FALLBACK = [RECORD, 'entrypoint: ["node", "src/index.js"]', ...without("cap_add")];

      it("passes it and says so on the ✅ line", function () {
        const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"], { hardening: FALLBACK }));
        expect(code, out).to.equal(0);
        expect(out.split("\n").find((l) => l.startsWith("✅"))).to.include("runs as root");
      });

      it("refuses it with capabilities added back: root needs none of them", function () {
        refused([...FALLBACK, "cap_add:", "  - CHOWN"], "cap_add");
      });

      it("refuses it without the flags", function () {
        refused(FALLBACK.filter((l) => l !== "read_only: true"), "read_only");
      });

      it("refuses it with any other entrypoint", function () {
        for (const entrypoint of ["entrypoint: node src/index.js", 'entrypoint: ["/bin/sh", "-c", "node src/index.js"]', 'entrypoint: ["node", "src/index.js", "--inspect"]']) {
          refused([RECORD, entrypoint, ...without("cap_add")], "entrypoint");
        }
      });

      it('refuses it with any user but "0:0"', function () {
        refused([RECORD, 'entrypoint: ["node", "src/index.js"]', ...without("cap_add", "user"), "user: node"], 'user: "0:0"');
      });

      it("refuses a record with no reason", function () {
        refused(["# oracle-runs-as-root:", ...FALLBACK.slice(1)], "entrypoint");
      });

      it("refuses a record that is text inside a value, not a comment line", function () {
        // The same words as content of a block scalar and of a quoted value: the file has no
        // comment that records the fallback, so the fallback's entrypoint is not allowed.
        for (const carrier of [["restart: |", `  ${RECORD}`], [`restart: "on-failure`, `  ${RECORD}"`]]) {
          ruleRefuses(service([...carrier, 'entrypoint: ["node", "src/index.js"]', ...without("cap_add")]), "oracle-runs-as-root");
        }
      });

      it("refuses a record in a file with more than one service", function () {
        ruleRefuses(
          [
            "services:",
            "  oracle:",
            `    image: ${PINNED_IMAGE}`,
            ...FALLBACK.map((l) => `    ${l}`),
            "  helper:",
            `    image: ${PINNED_IMAGE}`,
            ...FALLBACK.slice(1).map((l) => `    ${l}`),
            "",
          ].join("\n"),
          "oracle-runs-as-root",
        );
      });
    });
  });

  describe("tracked compose files", function () {
    // The compose files are generated, but they are also committed to a public repo, so a
    // hand-edit or a regenerate from an old env layout would publish the database address.
    const composeFiles = fs
      .readdirSync(REPO_ROOT)
      .filter((name) => /^compose(\..+)?\.yaml$/.test(name));

    for (const name of ["compose.yaml", "compose.base-testnet.yaml", "compose.base-mainnet.yaml"]) {
      it(`${name} injects POSTGRES_HOST from the secrets section`, function () {
        const lines = fs.readFileSync(path.join(REPO_ROOT, name), "utf8").split(/\r?\n/);
        const markerAt = lines.findIndex((l) => l.trim() === MARKER);
        const hostAt = lines.findIndex((l) => l.trim() === "- POSTGRES_HOST=${POSTGRES_HOST:-}");

        expect(markerAt, `${name} has no ORC marker`).to.be.greaterThan(-1);
        expect(hostAt, `${name} does not inject POSTGRES_HOST`).to.be.greaterThan(-1);
        expect(hostAt, `${name} injects POSTGRES_HOST below the marker`).to.be.lessThan(markerAt);
      });
    }

    // A value paired with POSTGRES_HOST in any form a compose can take (a list item, quoted or
    // not, or a mapping), other than the injection. Reported as true or false, never the value.
    const pairsHostWithValue = (text) =>
      /(?<!\$\{)POSTGRES_HOST[ \t]*[=:][ \t]*["']?[ \t]*(?!\$\{POSTGRES_HOST:-\})[^\s"'#]/.test(text);

    it("finds a database address paired with POSTGRES_HOST in a list item, a quoted item or a mapping, of any shape", function () {
      for (const text of [
        "      - POSTGRES_HOST=10.1.2.3",
        '      - "POSTGRES_HOST=db.internal.example"',
        "      POSTGRES_HOST: db.internal.example",
        "      POSTGRES_HOST: '2001:db8::8'",
      ]) {
        expect(pairsHostWithValue(text), "a literal is found").to.equal(true);
      }
      for (const text of [
        "      - POSTGRES_HOST=${POSTGRES_HOST:-}",
        "      POSTGRES_HOST: ${POSTGRES_HOST:-}",
        "      - POSTGRES_HOST=\n      - PGPORT=5432",
      ]) {
        expect(pairsHostWithValue(text), "the injection or an empty value is not").to.equal(false);
      }
    });

    it("no tracked compose carries a literal POSTGRES_HOST", function () {
      expect(composeFiles).to.include("compose.base-testnet.yaml");
      for (const name of composeFiles) {
        const text = fs.readFileSync(path.join(REPO_ROOT, name), "utf8");
        const literals = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => /^-\s*POSTGRES_HOST=/.test(l))
          .filter((l) => l !== "- POSTGRES_HOST=${POSTGRES_HOST:-}");

        // Reported by count, not content: the failing value is the thing being kept out.
        expect(literals.length, `${name} has a literal POSTGRES_HOST line`).to.equal(0);
        // The mapping and quoted forms the line filter above does not read.
        expect(pairsHostWithValue(text), `${name} pairs POSTGRES_HOST with a value`).to.equal(false);
      }
    });

    // Which tracked files may be bundled today. The testnet-side files and the Base mainnet file
    // name the image that was pushed by its digest; no Sapphire mainnet image has been pushed, so
    // compose.mainnet.yaml names a tag alone and is refused until a release writes the digest of
    // what it pushed.
    const IMAGE_REFS = path.join(REPO_ROOT, "scripts", "rofl-image-refs.sh");
    // Exit status 1 means "something is not pinned"; its stdout is what to report.
    const unpinned = (name) => {
      try {
        return execFileSync("bash", [IMAGE_REFS, "--unpinned", path.join(REPO_ROOT, name)], { encoding: "utf8" });
      } catch (err) {
        return err.stdout;
      }
    };
    const scripts = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).scripts;
    // The image line and the `# pinned from :<tag>` comment the pin script keeps above it.
    const pinnedFrom = (name) => {
      const m = /^\s+# pinned from :(\S+)\n\s+image:\s*([^@\s]+)@sha256:[0-9a-f]{64}\s*$/m.exec(
        fs.readFileSync(path.join(REPO_ROOT, name), "utf8"),
      );
      return m && `${m[2]}:${m[1]}`;
    };

    // The same rule the preflight applies, run on each tracked file, so a file the preflight
    // refuses for another reason today (an image not yet pinned) is still held to it.
    const HARDENING_RULES = path.join(REPO_ROOT, "scripts", "rofl-container-hardening.sh");
    for (const name of ["compose.yaml", "compose.base-testnet.yaml", "compose.base-mainnet.yaml", "compose.testnet.yaml", "compose.mainnet.yaml"]) {
      it(`${name} runs the oracle hardened, through the image's own entrypoint, not as root`, function () {
        const file = path.join(REPO_ROOT, name);
        const result = require("node:child_process").spawnSync(
          "bash",
          ["-c", '. "$1"; rofl_hardening_refusals "$2"', "_", HARDENING_RULES, file],
          { encoding: "utf8" },
        );
        expect(result.status, result.stderr).to.equal(0);
        expect(result.stdout, name).to.equal("");
        expect(fs.readFileSync(file, "utf8"), name).to.not.include("oracle-runs-as-root:");
      });
    }

    it("lists the five compose files this check is about", function () {
      expect([...composeFiles].sort()).to.deep.equal(
        ["compose.base-mainnet.yaml", "compose.base-testnet.yaml", "compose.mainnet.yaml", "compose.testnet.yaml", "compose.yaml"],
      );
    });

    // compose.yaml is the copy of the per-env file the last rofl:build used. A pin committed to a
    // per-env file without the rebuilt copy leaves the two naming different images.
    const imageLines = (name) =>
      fs
        .readFileSync(path.join(REPO_ROOT, name), "utf8")
        .split(/\r?\n/)
        .map((line, i, all) => (/^\s+image:/.test(line) ? [/^\s+# pinned from :/.test(all[i - 1]) ? all[i - 1] : null, line] : null))
        .filter(Boolean);

    it("compose.yaml names the same image, with the same record, as one per-env compose file", function () {
      const copy = imageLines("compose.yaml");
      expect(copy.length, "compose.yaml has an image line").to.be.greaterThan(0);
      const sources = composeFiles.filter((name) => name !== "compose.yaml");
      const matching = sources.filter((name) => JSON.stringify(imageLines(name)) === JSON.stringify(copy));

      expect(matching, `compose.yaml's image is not that of any of ${sources.join(", ")}`).to.not.deep.equal([]);
    });

    it("tells a compose.yaml left behind by a new pin from one that is current", function () {
      const current = imageLines("compose.base-testnet.yaml");
      const stale = current.map(([record, line]) => [record, line.replace(/[0-9a-f]{64}$/, "f".repeat(64))]);
      expect(JSON.stringify(stale)).to.not.equal(JSON.stringify(current));
    });

    for (const name of ["compose.yaml", "compose.base-testnet.yaml", "compose.base-mainnet.yaml", "compose.testnet.yaml"]) {
      it(`${name} names every image by its digest`, function () {
        expect(unpinned(name), name).to.equal("");
      });
    }

    for (const [name, env] of [
      ["compose.base-testnet.yaml", "base-testnet"],
      ["compose.testnet.yaml", "testnet"],
    ]) {
      it(`${name} pins the tag that image:push:${env} pushes, and image:pin:${env} pins it`, function () {
        const tagged = pinnedFrom(name);
        expect(tagged, `${name} records the tag its digest was read from`).to.be.a("string");
        expect(scripts[`image:push:${env}`]).to.equal(`docker push ${tagged} && bun run image:pin:${env}`);
        expect(scripts[`image:build:${env}`]).to.include(` -t ${tagged} `);
        expect(scripts[`image:pin:${env}`]).to.equal(`bash scripts/pin-image-digest.sh ${name}`);
      });
    }

    // The image carries the commit it is built from (Dockerfile.oracle's ORACLE_COMMIT), and the
    // oracle names its Sentry release after it. The image:build scripts and release-mainnet.sh
    // pass it (the release script's build is run and its arguments read in
    // pinImageDigest.test.js); the commit comes from scripts/rofl-image-commit.sh, which refuses
    // uncommitted changes in what the image copies (roflImageCommit.test.js), and a refusal stops
    // the build. Quoting either value is allowed.
    const TAKES_COMMIT = /^ORACLE_COMMIT="?\$\(bash scripts\/rofl-image-commit\.sh\)"? && docker build /;
    const PASSES_COMMIT = / --build-arg ORACLE_COMMIT="?\$(ORACLE_COMMIT|\{ORACLE_COMMIT\})"? /;

    it("every image:build script takes the commit from rofl-image-commit.sh and passes it", function () {
      const builds = Object.keys(scripts).filter((name) => name.startsWith("image:build:"));
      expect(builds, "image:build scripts").to.not.deep.equal([]);
      for (const name of builds) {
        expect(scripts[name], name).to.match(TAKES_COMMIT);
        expect(scripts[name], name).to.match(PASSES_COMMIT);
      }
    });

    it("Dockerfile.oracle puts the commit into the runner's environment", function () {
      const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "Dockerfile.oracle"), "utf8");
      const runner = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
      expect(runner).to.match(/^ARG ORACLE_COMMIT=""$/m);
      expect(runner).to.match(/^ENV ORACLE_COMMIT=\$\{ORACLE_COMMIT\}$/m);
    });

    // A release pushes its image under a version of its own, so the file a release pinned records
    // that version, and never a tag that an image:build or image:push script moves.
    it("compose.base-mainnet.yaml pins what its release pushed, not a tag a build script moves", function () {
      const tagged = pinnedFrom("compose.base-mainnet.yaml");
      expect(tagged, "compose.base-mainnet.yaml records the tag its digest was read from").to.be.a("string");
      expect(tagged).to.match(/^ghcr\.io\/tradableapp\/tokenized-ai-agent:[^:]+$/);
      const movers = Object.keys(scripts).filter((name) => /^image:(build|push):/.test(name));
      expect(movers, "image:build and image:push scripts").to.not.deep.equal([]);
      for (const name of movers) {
        expect(scripts[name].split(/\s+/), name).to.not.include(tagged);
      }
      expect(scripts["release:base-mainnet"]).to.equal("bash ./scripts/release-mainnet.sh compose.base-mainnet.yaml");
    });

    for (const [name, env] of [["compose.mainnet.yaml", "mainnet"]]) {
      it(`${name} is refused until a release writes its digest`, function () {
        expect(unpinned(name), name).to.include("oracle");
        const { code, out } = runPreflight(fs.readFileSync(path.join(REPO_ROOT, name), "utf8"), name);

        expect(code).to.equal(1);
        expect(out).to.include("not pinned by digest");
        expect(out).to.include(`bun run release:${env}`);
        expect(scripts[`release:${env}`]).to.equal(`bash ./scripts/release-mainnet.sh ${name}`);
      });
    }
  });

  it("says on the ✅ line when the staleness check was skipped", function () {
    // The fixture has no adjacent env file, so the staleness guard cannot run — and the success
    // line must not attest to a check that never executed.
    const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"]));

    expect(code).to.equal(0);
    expect(out).to.include("staleness check skipped");
  });
  describe("the compose's plaintext config is the one the env files generate", function () {
    // image:push rewrites the compose after rofl:set, so the compose can be newer than an env file
    // it no longer matches. The values below the delimiter are compared, not the file times.
    const DELIMITER = "# === 📄 ORC BUNDLE CONFIGURATION (PLAINTEXT) ===";
    const envText = (secrets, config) => [...secrets, DELIMITER, ...config, ""].join("\n");
    const SPECIFIC = envText(["PRIVATE_KEY=0xinvented-secret-value"], [
      "POSTGRES_AGENT_DATABASE=oracle_agent",
      "POSTGRES_USER=senseai_oracle",
      "LOG_LEVEL=invented-level-4410",
      'mcp=""',
    ]);
    const BASE = envText(["API_TOKEN=invented-token-9087"], ["MODEL_NAME=invented-model-3321", "LOG_LEVEL=base-loses-5512"]);
    const MATCHING = ["- LOG_LEVEL=invented-level-4410", "- mcp=", "- MODEL_NAME=invented-model-3321"];

    it("passes a compose whose config is what the env files generate, base file included", function () {
      const { code, out } = runPreflight(composeFixture(MATCHING), undefined, { envFiles: { specific: SPECIFIC, base: BASE } });

      expect(code, out).to.equal(0);
      expect(out).to.not.include("skipped");
    });

    it("refuses a value that differs, naming the key and never either value", function () {
      const compose = composeFixture(["- LOG_LEVEL=stale-level-0071", "- mcp=", "- MODEL_NAME=invented-model-3321"]);
      const { code, out } = runPreflight(compose, undefined, { envFiles: { specific: SPECIFIC, base: BASE } });

      expect(code).to.equal(1);
      expect(out).to.include("LOG_LEVEL");
      expect(out).to.include("bun run rofl:set:base-testnet");
      for (const value of ["stale-level-0071", "invented-level-4410", "base-loses-5512"]) expect(out).to.not.include(value);
    });

    it("refuses a config key the env files have and the compose lacks", function () {
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=invented-level-4410", "- mcp="]), undefined, {
        envFiles: { specific: SPECIFIC, base: BASE },
      });

      expect(code).to.equal(1);
      expect(out).to.include("MODEL_NAME");
      expect(out).to.include("bun run rofl:set:base-testnet");
      expect(out).to.not.include("invented-model-3321");
    });

    it("refuses a config key the compose has and the env files lack", function () {
      const { code, out } = runPreflight(composeFixture([...MATCHING, "- RETIRED_SETTING=left-behind-6650"]), undefined, {
        envFiles: { specific: SPECIFIC, base: BASE },
      });

      expect(code).to.equal(1);
      expect(out).to.include("RETIRED_SETTING");
      expect(out).to.not.include("left-behind-6650");
    });

    it("refuses a key listed twice in the compose", function () {
      const { code, out } = runPreflight(composeFixture([...MATCHING, "- MODEL_NAME=invented-model-3321"]), undefined, {
        envFiles: { specific: SPECIFIC, base: BASE },
      });

      expect(code).to.equal(1);
      expect(out).to.include("MODEL_NAME");
    });

    it("does not expect in the config a key the env-specific file holds as a secret", function () {
      // The generator reads the env-specific file first and takes each key once, so a key above its
      // delimiter is never written as plaintext, even where the base file has it below.
      const specific = envText(["PRIVATE_KEY=0xinvented-secret-value", "MODEL_NAME=invented-secret-1180"], [
        "POSTGRES_AGENT_DATABASE=oracle_agent",
        "POSTGRES_USER=senseai_oracle",
        "LOG_LEVEL=invented-level-4410",
        'mcp=""',
      ]);
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=invented-level-4410", "- mcp="]), undefined, {
        envFiles: { specific, base: BASE },
      });

      expect(code, out).to.equal(0);
    });

    it("refuses, naming the file, when the base env file is missing", function () {
      const { code, out } = runPreflight(composeFixture(MATCHING), undefined, { envFiles: { specific: SPECIFIC } });

      expect(code).to.equal(1);
      expect(out).to.include("oracle/.env.oracle");
      expect(out).to.not.include("✅");
    });

    it("compares only the environment list: a KEY=value entry under a later key is not config", function () {
      const compose = composeFixture(MATCHING, {
        moreServices: ["    annotations:", "      - INVENTED_LABEL=invented-label-7702"],
      });
      const { code, out } = runPreflight(compose, undefined, { envFiles: { specific: SPECIFIC, base: BASE } });

      expect(code, out).to.equal(0);
      expect(out).to.not.include("INVENTED_LABEL");
    });

    it("keeps the time check: refuses a compose older than its env file", function () {
      const { code, out } = runPreflight(composeFixture(MATCHING), undefined, {
        envFiles: { specific: SPECIFIC, base: BASE },
        composeOlder: true,
      });

      expect(code).to.equal(1);
      expect(out).to.include("is older than");
      expect(out).to.include("bun run rofl:set:base-testnet");
    });
  });

  describe("the pinned image was built from the oracle code being deployed", function () {
    const refusesBuiltFrom = ({ code, out }, why) => {
      expect(code, out).to.equal(1);
      expect(out).to.include("image-built-from");
      expect(out).to.match(why);
      expect(out).to.include("bun run image:build:base-testnet");
      expect(out).to.include("bun run image:push:base-testnet");
      expect(out).to.not.include("✅");
    };

    it("passes when the recorded commit is HEAD", function () {
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"]));

      expect(code, out).to.equal(0);
    });

    it("passes when only files the image does not copy changed since the recorded commit", function () {
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"]), undefined, {
        afterCommit: (dir) => commitChange(dir, "docs/notes.md"),
      });

      expect(code, out).to.equal(0);
    });

    for (const changed of [
      "oracle/src/index.js",
      "oracle/packages/sense-ai-brain/index.js",
      "Dockerfile.oracle",
      ".dockerignore",
      "packages/shared-schema/index.ts",
      "contracts/Agent.sol",
    ]) {
      it(`refuses when ${changed} changed since the recorded commit`, function () {
        refusesBuiltFrom(
          runPreflight(composeFixture(["- LOG_LEVEL=warn"]), undefined, { afterCommit: (dir) => commitChange(dir, changed) }),
          /built from other oracle code/,
        );
      });
    }

    it("refuses a compose with no record of the commit", function () {
      refusesBuiltFrom(runPreflight(composeFixture(["- LOG_LEVEL=warn"], { builtFrom: [] })), /no .*image-built-from/);
    });

    it("refuses a record that is not 40 lower-case hex characters", function () {
      const hex = "0123456789abcdef".repeat(3).slice(0, 40);
      for (const value of [hex.slice(1), `${hex}0`, hex.toUpperCase(), `${hex.slice(1)}g`, "", `${hex} extra`, "HEAD"]) {
        refusesBuiltFrom(
          runPreflight(composeFixture(["- LOG_LEVEL=warn"], { builtFrom: [`# image-built-from: ${value}`] })),
          /malformed/,
        );
      }
    });

    it("refuses records naming two different commits", function () {
      refusesBuiltFrom(
        runPreflight(
          composeFixture(["- LOG_LEVEL=warn"], { builtFrom: [builtFromLine(HEAD), builtFromLine("a".repeat(40))] }),
        ),
        /different commits/,
      );
    });

    it("refuses a commit the repository does not know", function () {
      refusesBuiltFrom(
        runPreflight(composeFixture(["- LOG_LEVEL=warn"], { builtFrom: [builtFromLine("b".repeat(40))] })),
        /not a commit in this repository/,
      );
    });

    it("refuses a compose outside a git repository", function () {
      refusesBuiltFrom(runPreflight(composeFixture(["- LOG_LEVEL=warn"]), undefined, { repo: false }), /git repository/);
    });

    it("names the release command for a mainnet compose", function () {
      const { code, out } = runPreflight(composeFixture(["- LOG_LEVEL=warn"], { builtFrom: [] }), "compose.base-mainnet.yaml");

      expect(code).to.equal(1);
      expect(out).to.include("image-built-from");
      expect(out).to.include("bun run release:base-mainnet");
    });
  });
});
