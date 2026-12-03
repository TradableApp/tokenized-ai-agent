const chai = require("chai");
const fs = require("node:fs");
const path = require("node:path");
const { expect } = chai;

// Guards two facts about `Dockerfile.oracle` that the dependency scan's filters rely on
// (`oracle/osv-scanner.toml` and the plugin's own): the oracle's packages are installed without
// dev dependencies, and the packages the plugin is built with are removed in the instruction that
// installs them, so none of them is in a layer the runner stage copies.

const REPO_ROOT = path.join(__dirname, "..", "..");
const PLUGIN_DIR = "src/elizaos/plugins/plugin-senseai";
const REMOVE_INSTALLED = ["rm", "-rf", "node_modules"].join(" ");

/** The Dockerfile's instructions, comments dropped and continued lines joined, per stage. */
function stages() {
  const text = fs.readFileSync(path.join(REPO_ROOT, "Dockerfile.oracle"), "utf8");
  const joined = text
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n")
    .replace(/\\\n/g, " ");
  const instructions = joined
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const result = [];
  for (const instruction of instructions) {
    if (/^FROM /i.test(instruction)) result.push([]);
    if (result.length > 0) result[result.length - 1].push(instruction);
  }
  return result;
}

describe("Dockerfile.oracle and the plugin's build packages", function () {
  it("has a builder stage and a runner stage", function () {
    expect(stages()).to.have.lengthOf(2);
  });

  it("removes the plugin's installed packages in the instruction that installs them", function () {
    const [builder] = stages();
    const installs = builder.filter(
      (i) => /^RUN /i.test(i) && i.includes(`cd ${PLUGIN_DIR}`) && i.includes("bun install"),
    );
    expect(installs).to.have.lengthOf(1);
    expect(installs[0].endsWith(REMOVE_INSTALLED)).to.equal(true);
  });

  it("installs nothing into the plugin's folder after that", function () {
    const [builder] = stages();
    const at = builder.findIndex(
      (i) => i.includes(`cd ${PLUGIN_DIR}`) && i.includes("bun install"),
    );
    expect(at).to.be.greaterThan(-1);
    const later = builder.slice(at + 1);
    expect(later.filter((i) => i.includes("plugin-senseai"))).to.deep.equal([]);
    expect(later.filter((i) => /^COPY /i.test(i))).to.deep.equal([]);
  });

  it("installs the oracle's own packages without dev dependencies", function () {
    const [builder] = stages();
    const oracleInstalls = builder.filter(
      (i) => /^RUN bun install /i.test(i) && !i.includes("cd "),
    );
    expect(oracleInstalls).to.have.lengthOf(1);
    expect(oracleInstalls[0]).to.include("--production");
  });

  it("copies the oracle's source into the runner only from the builder stage", function () {
    const [, runner] = stages();
    const copies = runner.filter((i) => /^COPY /i.test(i) && / \.\/src$/.test(i));
    expect(copies).to.have.lengthOf(1);
    expect(copies[0]).to.include("--from=builder");
  });
});
