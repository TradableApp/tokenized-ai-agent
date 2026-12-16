const { expect } = require("chai");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { git, initFixtureRepo, commitChange } = require("./helpers/gitFixture");

// Guards `scripts/rofl-image-commit.sh`, which gives an image build the commit it is built from
// (the image:build scripts and release-mainnet.sh pass it as ORACLE_COMMIT, and the oracle names
// its Sentry release after it). It prints HEAD only when nothing the image copies has uncommitted
// changes (ROFL_IMAGE_SOURCE_PATHS in rofl-image-source.sh, the rule the pin script holds to), so
// the release names the code that is in the image. Each fixture is a git repository shaped like
// this one (helpers/gitFixture.js), and the script is run in it as the build scripts run it.

const SCRIPT = path.join(__dirname, "..", "..", "scripts", "rofl-image-commit.sh");

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ta-commit-"));
  return { dir, sha: initFixtureRepo(dir) };
}

function run(dir) {
  const result = spawnSync("bash", [SCRIPT], { cwd: dir, encoding: "utf8" });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("rofl-image-commit.sh", function () {
  it("prints the commit at HEAD, and nothing else, when the tree is clean", function () {
    const t = fixture();
    const { code, stdout, stderr } = run(t.dir);

    expect(code, stderr).to.equal(0);
    expect(stdout).to.equal(`${t.sha}\n`);
  });

  it("prints the new commit after one is made", function () {
    const t = fixture();
    const next = commitChange(t.dir, "oracle/src/index.js");
    const { code, stdout, stderr } = run(t.dir);

    expect(code, stderr).to.equal(0);
    expect(stdout).to.equal(`${next}\n`);
  });

  for (const [label, change] of [
    ["a changed file", (dir) => fs.writeFileSync(path.join(dir, "oracle/src/index.js"), "module.exports = 2;\n")],
    ["a new file", (dir) => fs.writeFileSync(path.join(dir, "contracts/New.sol"), "// new\n")],
    [
      "a staged change",
      (dir) => {
        fs.writeFileSync(path.join(dir, "Dockerfile.oracle"), "FROM node:22-slim\n");
        git(dir, ["add", "Dockerfile.oracle"]);
      },
    ],
    ["a deleted file", (dir) => fs.rmSync(path.join(dir, "packages/shared-schema/index.ts"))],
  ]) {
    it(`refuses ${label} in what the image copies, printing nothing on stdout`, function () {
      const t = fixture();
      change(t.dir);
      const { code, stdout, stderr } = run(t.dir);

      expect(code).to.not.equal(0);
      expect(stdout).to.equal("");
      expect(stderr).to.include("uncommitted changes in what the image is built from");
    });
  }

  it("lists the changed paths when it refuses", function () {
    const t = fixture();
    fs.writeFileSync(path.join(t.dir, "oracle/src/index.js"), "module.exports = 2;\n");
    fs.writeFileSync(path.join(t.dir, ".dockerignore"), "dist\n");
    const { stderr } = run(t.dir);

    expect(stderr).to.include("oracle/src/index.js");
    expect(stderr).to.include(".dockerignore");
  });

  it("does not refuse a change outside what the image copies", function () {
    const t = fixture();
    fs.writeFileSync(path.join(t.dir, "docs/notes.md"), "edited\n");
    fs.writeFileSync(path.join(t.dir, "compose.base-mainnet.yaml"), "services: {}\n");
    fs.writeFileSync(path.join(t.dir, "rofl.yaml"), "version: 0.2.0\n");
    const { code, stdout, stderr } = run(t.dir);

    expect(code, stderr).to.equal(0);
    expect(stdout).to.equal(`${t.sha}\n`);
  });

  it("refuses outside a git repository, printing nothing on stdout", function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ta-commit-none-"));
    const { code, stdout, stderr } = run(dir);

    expect(code).to.not.equal(0);
    expect(stdout).to.equal("");
    expect(stderr).to.include("git repository");
  });
});
