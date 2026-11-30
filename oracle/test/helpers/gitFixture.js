const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// A throwaway git repository shaped like this one where the oracle image is concerned: the
// files Dockerfile.oracle copies (or is built from) and one file it does not. Used by the tests
// of the scripts that tie a pinned image to the commit it was built from.
//
// Commits are made with an invented identity and with signing and hooks off, so a developer's
// own git settings cannot change what the fixture holds.

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(dir, args) {
  return execFileSync(
    "git",
    ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "init.defaultBranch=main", ...args],
    { cwd: dir, encoding: "utf8", env: { ...process.env, ...GIT_ENV } },
  ).trim();
}

const SOURCE_FILES = {
  "Dockerfile.oracle": "FROM node:24-slim\n",
  ".dockerignore": "node_modules\n",
  "oracle/src/index.js": "module.exports = 1;\n",
  "oracle/packages/sense-ai-brain/index.js": "module.exports = 'brain';\n",
  "packages/shared-schema/index.ts": "export const schema = 1;\n",
  "contracts/Agent.sol": "// contract\n",
  "docs/notes.md": "not part of the image\n",
};

/** Makes `dir` a repository with one commit holding SOURCE_FILES. Returns that commit. */
function initFixtureRepo(dir) {
  git(dir, ["init", "-q"]);
  for (const [name, text] of Object.entries(SOURCE_FILES)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  git(dir, ["add", ...Object.keys(SOURCE_FILES)]);
  git(dir, ["commit", "-q", "-m", "fixture"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

/** Changes one file and commits it. Returns the new commit. */
function commitChange(dir, name, text = `changed ${Date.now()}\n`) {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
  git(dir, ["add", name]);
  git(dir, ["commit", "-q", "-m", `change ${name}`]);
  return git(dir, ["rev-parse", "HEAD"]);
}

module.exports = { git, initFixtureRepo, commitChange, SOURCE_FILES };
