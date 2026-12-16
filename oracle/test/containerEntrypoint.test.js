const { expect } = require("chai");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

// Guards `oracle/container-entrypoint.sh`, the image's entrypoint. It starts as root only so that
// the oracle's own user can reach the ROFL key service socket, then drops to that user for good
// and runs the oracle. Every command it decides with (`id`, `stat`, `getent`, `chgrp`, `chmod`,
// `setpriv`) is a stub on PATH that records its arguments, so each decision is tested without a
// container: what is done to the socket, which groups the oracle keeps, the drop's flags, and that
// a failed drop never leaves the oracle running as root.

const SCRIPT = path.join(__dirname, "..", "container-entrypoint.sh");
const ORACLE_UID = "1000";
const ORACLE_GID = "1000";

// The dropped process's status as the kernel reports it: no capability in any set, no new
// privileges. The entrypoint reads it in a probe run through the same drop before the oracle.
const DROPPED_STATUS = [
  "Name:\tsh",
  `Uid:\t${ORACLE_UID}\t${ORACLE_UID}\t${ORACLE_UID}\t${ORACLE_UID}`,
  `Gid:\t${ORACLE_GID}\t${ORACLE_GID}\t${ORACLE_GID}\t${ORACLE_GID}`,
  "Groups:\t",
  "CapInh:\t0000000000000000",
  "CapPrm:\t0000000000000000",
  "CapEff:\t0000000000000000",
  "CapBnd:\t0000000000000000",
  "CapAmb:\t0000000000000000",
  "NoNewPrivs:\t1",
  "",
].join("\n");

const STUBS = {
  // `id -u` is the caller's uid (STUB_EUID); `id -u node` and `id -g node` the oracle's.
  id: `#!/bin/sh
echo "id $*" >> "$STUB_LOG"
case "$*" in
  "-u") echo "$STUB_EUID" ;;
  "-u node") echo ${ORACLE_UID} ;;
  "-g node") echo ${ORACLE_GID} ;;
  *) exit 1 ;;
esac
`,
  stat: `#!/bin/sh
echo "stat $*" >> "$STUB_LOG"
echo "$STUB_STAT"
`,
  getent: `#!/bin/sh
echo "getent $*" >> "$STUB_LOG"
[ "$*" = "passwd node" ] && echo "node:x:${ORACLE_UID}:${ORACLE_GID}::/home/node:/bin/bash"
`,
  chgrp: `#!/bin/sh
echo "chgrp $*" >> "$STUB_LOG"
[ "\${STUB_CHGRP_FAIL:-}" = 1 ] && { echo "chgrp: changing group: Operation not permitted" >&2; exit 1; }
exit 0
`,
  chmod: `#!/bin/sh
echo "chmod $*" >> "$STUB_LOG"
exit 0
`,
  // Records its arguments and runs what follows "--", as setpriv does after changing user.
  setpriv: `#!/bin/sh
echo "setpriv $*" >> "$STUB_LOG"
if [ "\${STUB_SETPRIV_FAIL:-}" = 1 ]; then echo "setpriv: setresuid failed: Operation not permitted" >&2; exit 127; fi
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
exec "$@"
`,
  // Stands in for node: records how it was run, then exits.
  "fake-oracle": `#!/bin/sh
echo "oracle $* HOME=$HOME" >> "$STUB_LOG"
`,
};

/** Runs the entrypoint in a fresh directory with stubbed commands; `socket` is "socket", "dir" or null. */
async function run({ shell, euid = "0", socket = "socket", stat = "0 0 755", status = DROPPED_STATUS, startStatus = DROPPED_STATUS, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ta-entry-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  for (const [name, text] of Object.entries(STUBS)) {
    fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  }
  const log = path.join(dir, "log");
  fs.writeFileSync(log, "");
  const statusFile = path.join(dir, "status");
  fs.writeFileSync(statusFile, status);
  const startStatusFile = path.join(dir, "start-status");
  fs.writeFileSync(startStatusFile, startStatus);

  const socketPath = path.join(dir, "s.sock");
  let server = null;
  if (socket === "socket") {
    server = net.createServer();
    await new Promise((resolve) => server.listen(socketPath, resolve));
  } else if (socket === "dir") {
    fs.mkdirSync(socketPath);
  }

  const args = [path.join(bin, "fake-oracle"), "src/index.js"];
  const result = spawnSync(shell || SCRIPT, shell ? [SCRIPT, ...args] : args, {
    encoding: "utf8",
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: "/root",
      STUB_LOG: log,
      STUB_EUID: euid,
      STUB_STAT: stat,
      ROFL_APPD_SOCKET: socketPath,
      ENTRYPOINT_PROC_STATUS: statusFile,
      ENTRYPOINT_START_STATUS: startStatusFile,
      ...env,
    },
  });
  if (server) await new Promise((resolve) => server.close(resolve));
  const calls = fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, calls, socketPath };
}

const named = (calls, name) => calls.filter((c) => c.startsWith(`${name} `));
const DROP_FLAGS = [
  `--reuid=${ORACLE_UID}`,
  `--regid=${ORACLE_GID}`,
  "--inh-caps=-all",
  "--ambient-caps=-all",
  "--bounding-set=-all",
  "--no-new-privs",
];

const SHELLS = [null, ...["/bin/dash"].filter((s) => fs.existsSync(s))];

for (const shell of SHELLS) {
  describe(`container-entrypoint.sh${shell ? ` under ${shell}` : ""}`, function () {
    this.timeout(20000);

    it("joins the socket's group when that group can already write it, and changes nothing on it", async function () {
      const { code, stdout, calls } = await run({ shell, stat: "0 1234 770" });

      expect(code, stdout).to.equal(0);
      expect(named(calls, "chgrp")).to.deep.equal([]);
      expect(named(calls, "chmod")).to.deep.equal([]);
      const drops = named(calls, "setpriv");
      expect(drops).to.have.length(2); // the probe, then the oracle
      for (const drop of drops) {
        for (const flag of DROP_FLAGS) expect(drop).to.include(` ${flag}`);
        expect(drop).to.include(" --groups=1234 ");
      }
      expect(named(calls, "oracle")).to.deep.equal(["oracle src/index.js HOME=/home/node"]);
      const lines = stdout.split("\n").filter(Boolean);
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include("joining group 1234");
      expect(lines[0]).to.include("0770");
    });

    it("gives a root-only socket the oracle's group with group write, and clears supplementary groups", async function () {
      const { code, stdout, calls, socketPath } = await run({ shell, stat: "0 0 600" });

      expect(code, stdout).to.equal(0);
      expect(named(calls, "chgrp")).to.deep.equal([`chgrp ${ORACLE_GID} ${socketPath}`]);
      expect(named(calls, "chmod")).to.deep.equal([`chmod g+w ${socketPath}`]);
      for (const drop of named(calls, "setpriv")) {
        for (const flag of DROP_FLAGS) expect(drop).to.include(` ${flag}`);
        expect(drop).to.include(" --clear-groups ");
      }
      expect(named(calls, "oracle")).to.have.length(1);
      const lines = stdout.split("\n").filter(Boolean);
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include("owner 0 group 0 mode 0600");
      expect(lines[0]).to.include(`group set to ${ORACLE_GID}`);
      expect(lines[0]).to.include("mode now 0620");
    });

    it("says on its line which capability bounding set and no_new_privs the engine started it with", async function () {
      // What proves on a machine that the engine honoured cap_drop, cap_add and
      // no-new-privileges: CHOWN, SETGID, SETUID and SETPCAP are bits 0, 6, 7 and 8.
      const startStatus = DROPPED_STATUS.replace("CapBnd:\t0000000000000000", "CapBnd:\t00000000000001c1");
      const { code, stdout } = await run({ shell, startStatus });

      expect(code, stdout).to.equal(0);
      expect(stdout).to.include("started with capability bounding set 00000000000001c1 and no_new_privs 1");
    });

    it("treats a root group that can write the socket as not enough: it never joins group 0", async function () {
      const { code, calls } = await run({ shell, stat: "0 0 770" });

      expect(code).to.equal(0);
      expect(named(calls, "chgrp")).to.have.length(1);
      for (const drop of named(calls, "setpriv")) expect(drop).to.not.include("--groups=0");
    });

    it("still drops to the oracle's user and runs when there is no socket", async function () {
      const { code, stdout, calls } = await run({ shell, socket: null });

      expect(code, stdout).to.equal(0);
      expect(named(calls, "stat")).to.deep.equal([]);
      expect(named(calls, "chgrp")).to.deep.equal([]);
      expect(named(calls, "chmod")).to.deep.equal([]);
      for (const drop of named(calls, "setpriv")) {
        for (const flag of DROP_FLAGS) expect(drop).to.include(` ${flag}`);
      }
      expect(named(calls, "oracle")).to.have.length(1);
      expect(stdout.split("\n").filter(Boolean)).to.have.length(1);
      expect(stdout).to.include("absent");
    });

    it("leaves a path that is not a socket alone, and still drops", async function () {
      const { code, stdout, calls } = await run({ shell, socket: "dir" });

      expect(code, stdout).to.equal(0);
      expect(named(calls, "chgrp")).to.deep.equal([]);
      expect(named(calls, "chmod")).to.deep.equal([]);
      expect(named(calls, "setpriv")).to.have.length(2);
      expect(stdout).to.include("not a socket");
    });

    it("runs the command as it is when it is started as another user than root", async function () {
      const { code, stdout, calls } = await run({ shell, euid: "1000" });

      expect(code, stdout).to.equal(0);
      expect(named(calls, "setpriv")).to.deep.equal([]);
      expect(named(calls, "chgrp")).to.deep.equal([]);
      expect(named(calls, "oracle")).to.deep.equal(["oracle src/index.js HOME=/root"]);
    });

    it("exits non-zero with a clear line, and never runs the oracle, when the drop fails", async function () {
      const { code, stderr, calls } = await run({ shell, env: { STUB_SETPRIV_FAIL: "1" } });

      expect(code).to.not.equal(0);
      expect(named(calls, "oracle")).to.deep.equal([]);
      expect(stderr).to.include("could not drop to uid 1000 gid 1000");
      expect(stderr).to.include("not started");
    });

    it("refuses to run the oracle when the dropped process still holds a capability", async function () {
      const status = DROPPED_STATUS.replace("CapBnd:\t0000000000000000", "CapBnd:\t00000000000000c0");
      const { code, stderr, calls } = await run({ shell, status });

      expect(code).to.not.equal(0);
      expect(named(calls, "oracle")).to.deep.equal([]);
      expect(stderr).to.include("CapBnd");
    });

    it("refuses to run the oracle when the dropped process may still gain privileges", async function () {
      const status = DROPPED_STATUS.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0");
      const { code, stderr, calls } = await run({ shell, status });

      expect(code).to.not.equal(0);
      expect(named(calls, "oracle")).to.deep.equal([]);
      expect(stderr).to.include("no_new_privs");
    });

    it("refuses to run the oracle when the dropped process is still root by any of its ids", async function () {
      const status = DROPPED_STATUS.replace(`Uid:\t${ORACLE_UID}\t${ORACLE_UID}\t${ORACLE_UID}\t${ORACLE_UID}`, `Uid:\t${ORACLE_UID}\t${ORACLE_UID}\t0\t${ORACLE_UID}`);
      const { code, calls } = await run({ shell, status });

      expect(code).to.not.equal(0);
      expect(named(calls, "oracle")).to.deep.equal([]);
    });

    it("exits non-zero, and never runs the oracle, when the socket cannot be given the oracle's group", async function () {
      const { code, stderr, calls } = await run({ shell, stat: "0 0 755", env: { STUB_CHGRP_FAIL: "1" } });

      expect(code).to.not.equal(0);
      expect(named(calls, "setpriv")).to.deep.equal([]);
      expect(named(calls, "oracle")).to.deep.equal([]);
      expect(stderr).to.include("key service socket");
    });
  });
}

describe("container-entrypoint.sh as a file", function () {
  it("is executable", function () {
    expect(fs.statSync(SCRIPT).mode & 0o111).to.not.equal(0);
  });

  it("is the runner image's entrypoint, with the oracle as its command, in an image whose default user is not root", function () {
    const dockerfile = fs.readFileSync(path.join(__dirname, "..", "..", "Dockerfile.oracle"), "utf8").split(/\r?\n/);
    const runnerFrom = dockerfile.map((l) => /^FROM\s/i.test(l)).lastIndexOf(true);
    const runner = dockerfile.slice(runnerFrom).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

    expect(runner).to.include("COPY --chmod=0755 ./oracle/container-entrypoint.sh /usr/local/bin/oracle-entrypoint");
    expect(runner.filter((l) => /^ENTRYPOINT\s/i.test(l))).to.deep.equal(['ENTRYPOINT ["/usr/local/bin/oracle-entrypoint"]']);
    expect(runner.filter((l) => /^CMD\s/i.test(l))).to.deep.equal(['CMD ["node", "src/index.js"]']);
    // A run that skips the compose file (`docker run`, an old compose with its own entrypoint) is
    // the image's own user, never root: it fails closed on the socket. The compose files start the
    // entrypoint as root with `user: "0:0"`.
    expect(runner.filter((l) => /^USER\s/i.test(l))).to.deep.equal(["USER node"]);
    expect(runner.indexOf("USER node")).to.be.below(runner.indexOf('ENTRYPOINT ["/usr/local/bin/oracle-entrypoint"]'));
  });

  it("passes shellcheck as POSIX sh", function () {
    const probe = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
    if (probe.error) this.skip();
    const result = spawnSync("shellcheck", ["--shell=sh", SCRIPT], { encoding: "utf8" });
    expect(result.status, result.stdout).to.equal(0);
  });
});
