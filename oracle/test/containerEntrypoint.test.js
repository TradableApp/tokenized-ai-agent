const { expect } = require("chai");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

// Guards `oracle/container-entrypoint.sh`, the image's entrypoint. It starts as root only so that
// the oracle's own user can reach the ROFL key service socket, then drops to that user for good
// and runs the oracle. The shipped script names every path it uses (the socket, /proc/self/status
// and each command) on fixed lines, and reads none of them from the environment or PATH. Each test
// runs a copy with those lines pointed at stubs that record their arguments, so each decision is
// tested without a container: what is done to the socket, which groups the oracle keeps, the
// drop's flags, and that a failed drop never leaves the oracle running as root.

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
  "-u") [ "\${STUB_ID_FAIL:-}" = 1 ] && exit 1; echo "$STUB_EUID" ;;
  "-u node") echo "\${STUB_NODE_UID:-${ORACLE_UID}}" ;;
  "-g node") echo "\${STUB_NODE_GID:-${ORACLE_GID}}" ;;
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
  sleep: `#!/bin/sh
echo "sleep $*" >> "$STUB_LOG"
`,
  // Stands in for node: records how it was run, then exits.
  "fake-oracle": `#!/bin/sh
echo "oracle $* HOME=$HOME" >> "$STUB_LOG"
`,
};

// The fixed lines of the shipped script, and what each must be in the image (Debian bookworm, as
// node:24-slim is: each path is where its package installs it, and /bin and /usr/bin are one
// directory there).
const FIXED = {
  SOCKET: "/run/rofl-appd.sock",
  PROC_STATUS: "/proc/self/status",
  START_STATUS: "/proc/self/status",
  ID: "/usr/bin/id",
  STAT: "/usr/bin/stat",
  GETENT: "/usr/bin/getent",
  CUT: "/usr/bin/cut",
  AWK: "/usr/bin/awk",
  CHGRP: "/bin/chgrp",
  CHMOD: "/bin/chmod",
  SETPRIV: "/usr/bin/setpriv",
  SLEEP: "/bin/sleep",
  FAIL_PAUSE_SECONDS: "30",
};
const TEST_PAUSE = "7";

/** The shipped script with its fixed lines pointed at `paths`; throws when a line is missing. */
function rewritten(paths) {
  let text = fs.readFileSync(SCRIPT, "utf8");
  for (const [name, value] of Object.entries(paths)) {
    const line = new RegExp(`^${name}=.*$`, "m");
    if (!line.test(text)) throw new Error(`the script has no fixed line ${name}=`);
    text = text.replace(line, () => `${name}=${value}`);
  }
  return text;
}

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
  const copy = path.join(dir, "entrypoint.sh");
  const stub = (name) => path.join(bin, name);
  fs.writeFileSync(
    copy,
    rewritten({
      SOCKET: socketPath,
      PROC_STATUS: statusFile,
      START_STATUS: startStatusFile,
      ID: stub("id"),
      STAT: stub("stat"),
      GETENT: stub("getent"),
      CUT: "/usr/bin/cut",
      AWK: "/usr/bin/awk",
      CHGRP: stub("chgrp"),
      CHMOD: stub("chmod"),
      SETPRIV: stub("setpriv"),
      SLEEP: stub("sleep"),
      FAIL_PAUSE_SECONDS: TEST_PAUSE,
    }),
    { mode: 0o755 },
  );

  let server = null;
  if (socket === "socket") {
    server = net.createServer();
    await new Promise((resolve) => server.listen(socketPath, resolve));
  } else if (socket === "dir") {
    fs.mkdirSync(socketPath);
  }

  const args = [path.join(bin, "fake-oracle"), "src/index.js"];
  const result = spawnSync(shell || copy, shell ? [copy, ...args] : args, {
    encoding: "utf8",
    env: {
      // The stubs are not on PATH: the copy reaches them only through its rewritten lines.
      PATH: "/usr/bin:/bin",
      HOME: "/root",
      STUB_LOG: log,
      STUB_EUID: euid,
      STUB_STAT: stat,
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
      const status = DROPPED_STATUS.replace("Groups:\t", "Groups:\t1234 ");
      const { code, stdout, calls } = await run({ shell, stat: "0 1234 770", status });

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

    it("changes nothing on a socket that anyone can write, and clears supplementary groups", async function () {
      const { code, stdout, calls } = await run({ shell, stat: "0 0 777" });

      expect(code, stdout).to.equal(0);
      expect(named(calls, "chgrp")).to.deep.equal([]);
      expect(named(calls, "chmod")).to.deep.equal([]);
      const drops = named(calls, "setpriv");
      expect(drops).to.have.length(2);
      for (const drop of drops) {
        for (const flag of DROP_FLAGS) expect(drop).to.include(` ${flag}`);
        expect(drop).to.include(" --clear-groups ");
      }
      expect(named(calls, "oracle")).to.have.length(1);
      const lines = stdout.split("\n").filter(Boolean);
      expect(lines).to.have.length(1);
      expect(lines[0]).to.include("owner 0 group 0 mode 0777");
      expect(lines[0]).to.include("writable by all; nothing changed");
    });

    it("stops, touching nothing, at a socket it would have to change that root does not own: it holds no capability to change another owner's mode", async function () {
      // The oracle's own socket without owner write, and another user's socket: both would need a
      // chmod, which root can do here only on a file it owns (CAP_FOWNER is not among the four).
      for (const stat of [`${ORACLE_UID} ${ORACLE_GID} 400`, "500 500 600", `500 ${ORACLE_GID} 640`]) {
        const { code, stderr, calls } = await run({ shell, stat });

        expect(code, stat).to.not.equal(0);
        expect(named(calls, "chgrp"), stat).to.deep.equal([]);
        expect(named(calls, "chmod"), stat).to.deep.equal([]);
        expect(named(calls, "setpriv"), stat).to.deep.equal([]);
        expect(named(calls, "oracle"), stat).to.deep.equal([]);
        expect(stderr, stat).to.include("key service socket");
        expect(stderr, stat).to.include("not root's");
      }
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

    it("runs the command as it is when it is started as another user than root, and says so", async function () {
      const { code, stdout, calls } = await run({ shell, euid: "1000" });

      expect(code, stdout).to.equal(0);
      expect(stdout.split("\n").filter(Boolean)).to.deep.equal([
        "[entrypoint] started as uid 1000, not root: running the command as it is; the key service socket is not changed",
      ]);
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

for (const shell of SHELLS) {
  describe(`container-entrypoint.sh${shell ? ` under ${shell}` : ""}: checks that fail closed`, function () {
    this.timeout(20000);
    const failsClosed = (result, why) => {
      expect(result.code, result.stdout).to.not.equal(0);
      expect(named(result.calls, "oracle")).to.deep.equal([]);
      if (why) expect(result.stderr).to.include(why);
    };

    it("joins only an ordinary group: a system group or nogroup that can write the socket is replaced, never joined", async function () {
      for (const gid of ["4", "42", "999", "65534"]) {
        const { code, calls } = await run({ shell, stat: `0 ${gid} 770` });
        expect(code, gid).to.equal(0);
        expect(named(calls, "chgrp"), gid).to.have.length(1);
        for (const drop of named(calls, "setpriv")) expect(drop, gid).to.include(" --clear-groups ");
      }
    });

    it("refuses to run the oracle when the dropped process holds a supplementary group it was not given", async function () {
      const status = DROPPED_STATUS.replace("Groups:\t", "Groups:\t4 ");
      failsClosed(await run({ shell, status }), "groups");
    });

    it("refuses to run the oracle when the dropped process lacks the group it was to join", async function () {
      failsClosed(await run({ shell, stat: "0 1234 770" }), "groups");
    });

    it("checks each field of the socket's owner and mode on its own", async function () {
      for (const stat of ["0 0 75x", "0 0 755 9", "x 0 755", "0 0 7558", "0 0", "-1 0 755", "0 0 12345"]) {
        const result = await run({ shell, stat });
        failsClosed(result, "owner and mode");
        expect(named(result.calls, "setpriv"), stat).to.deep.equal([]);
        expect(named(result.calls, "chgrp"), stat).to.deep.equal([]);
      }
    });

    it("never runs the command when the user it was started as cannot be read", async function () {
      failsClosed(await run({ shell, env: { STUB_ID_FAIL: "1" } }), "started as");
      failsClosed(await run({ shell, euid: "abc" }), "started as");
    });

    it("refuses an oracle user that is root by uid or gid", async function () {
      failsClosed(await run({ shell, env: { STUB_NODE_UID: "0" } }), "root");
      failsClosed(await run({ shell, env: { STUB_NODE_GID: "0" } }), "root");
    });

    it("pauses once before exiting on a failure, so the engine's restart is not a tight loop", async function () {
      const chgrp = await run({ shell, stat: "0 0 755", env: { STUB_CHGRP_FAIL: "1" } });
      expect(named(chgrp.calls, "sleep")).to.deep.equal([`sleep ${TEST_PAUSE}`]);
      const probe = await run({ shell, status: DROPPED_STATUS.replace("NoNewPrivs:\t1", "NoNewPrivs:\t0") });
      expect(named(probe.calls, "sleep")).to.deep.equal([`sleep ${TEST_PAUSE}`]);
      const ok = await run({ shell });
      expect(named(ok.calls, "sleep")).to.deep.equal([]);
    });
  });
}

describe("container-entrypoint.sh as a file", function () {
  it("names the socket, the status file and every command on fixed lines, with their paths in the image", function () {
    const text = fs.readFileSync(SCRIPT, "utf8");
    for (const [name, value] of Object.entries(FIXED)) {
      expect(text.match(new RegExp(`^${name}=.*$`, "gm")), name).to.deep.equal([`${name}=${value}`]);
    }
  });

  it("reads nothing it decides with from the environment, and runs no command by name from PATH", function () {
    const text = fs.readFileSync(SCRIPT, "utf8");
    expect(text).to.not.match(/ROFL_APPD_SOCKET|ENTRYPOINT_/);
    const code = text
      .split("\n")
      .filter((l) => !/^\s*#/.test(l) && !/^[A-Z_]+=/.test(l))
      .join("\n")
      .replace(/'[^']*'/g, "''")
      .replace(/"[^"$]*"/g, '""');
    expect(code).to.not.match(/(^|[\s;(|&]|\$\()(id|stat|getent|cut|awk|chgrp|chmod|setpriv|sleep)\s/m);
  });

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
