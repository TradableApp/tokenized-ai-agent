const { expect } = require("chai");
const fs = require("fs");
const path = require("path");

// The Base mainnet compose file is the testnet one with mainnet values: the oracle reads the same
// settings on both networks. A setting only one of them lists is either missing on the other
// (the oracle starts without it) or left over (a key the oracle never reads, which still costs a
// secret slot). Settings that belong to one network alone are named here.
const ROOT = path.join(__dirname, "..");
const TESTNET = "compose.base-testnet.yaml";
const MAINNET = "compose.base-mainnet.yaml";
const ONLY_ON = Object.freeze({
  // The mainnet oracle has no use for the Base Sepolia endpoint, and its app was set up without
  // an Irys payment key: with STORAGE_PROVIDER=autonomys-only nothing is paid through Irys.
  [TESTNET]: ["BASE_SEPOLIA_TESTNET_RPC", "IRYS_PAYMENT_PRIVATE_KEY"],
  // Set on the mainnet app and read by nothing (docs/COST_REDUCTION_REVERT.md): left over, and
  // listed here so it is seen. It goes at the next change of that app's secrets.
  [MAINNET]: ["COINGECKO_PRO_API_KEY"],
});
// The endpoint an oracle reads its own chain through carries an access key, so it is a secret on
// its own network. The other network's file may name the same setting as a public address.
const OWN_RPC = Object.freeze({ [TESTNET]: "BASE_SEPOLIA_TESTNET_RPC", [MAINNET]: "BASE_MAINNET_RPC" });
// Settings above this line are ROFL secrets, injected as ${NAME:-}; below it they are plaintext
// in the bundle.
const PLAINTEXT_DELIMITER = "=== 📄 ORC BUNDLE CONFIGURATION (PLAINTEXT) ===";

/** The names in the oracle service's `environment:` list, in order. */
function settingNames(file) {
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  const names = [];
  for (const line of text.split("\n")) {
    const match = /^\s+-\s+([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (match) names.push(match[1]);
  }
  return names;
}

describe("compose files — Base testnet and Base mainnet list the same settings", function () {
  it("lists each setting once in each file", function () {
    for (const file of [TESTNET, MAINNET]) {
      const names = settingNames(file);
      const repeated = names.filter((name, i) => names.indexOf(name) !== i);
      expect(repeated, file).to.deep.equal([]);
      expect(names.length, file).to.be.greaterThan(0);
    }
  });

  it("lists the same names, apart from those named for one network", function () {
    const testnet = new Set(settingNames(TESTNET));
    const mainnet = new Set(settingNames(MAINNET));
    const onlyTestnet = [...testnet].filter((n) => !mainnet.has(n));
    const onlyMainnet = [...mainnet].filter((n) => !testnet.has(n));
    expect(onlyTestnet.sort(), `only in ${TESTNET}`).to.deep.equal([...ONLY_ON[TESTNET]].sort());
    expect(onlyMainnet.sort(), `only in ${MAINNET}`).to.deep.equal([...ONLY_ON[MAINNET]].sort());
  });

  it("keeps secrets as secrets: a name injected from a ROFL secret on one is injected on the other", function () {
    const injected = (file) =>
      fs
        .readFileSync(path.join(ROOT, file), "utf8")
        .split("\n")
        .map((line) => /^\s+-\s+([A-Za-z_][A-Za-z0-9_]*)=\$\{\1:-\}\s*$/.exec(line))
        .filter(Boolean)
        .map((m) => m[1])
        .sort();
    // Apart from a network's own endpoint and the settings only one network has.
    const apart = [...Object.values(OWN_RPC), ...ONLY_ON[TESTNET], ...ONLY_ON[MAINNET]];
    const shared = (file) => injected(file).filter((name) => !apart.includes(name));
    expect(shared(MAINNET)).to.deep.equal(shared(TESTNET));
    expect(shared(MAINNET).length, "secrets the two files share").to.be.greaterThan(0);
    for (const file of [TESTNET, MAINNET]) {
      expect(injected(file), `${file}: its own endpoint is a secret`).to.include(OWN_RPC[file]);
    }
  });

  it("keeps every secret above the plaintext delimiter in both files", function () {
    for (const file of [TESTNET, MAINNET]) {
      const lines = fs.readFileSync(path.join(ROOT, file), "utf8").split("\n");
      const delimiter = lines.findIndex((line) => line.includes(PLAINTEXT_DELIMITER));
      expect(delimiter, `${file}: the delimiter line`).to.be.greaterThan(0);
      const below = lines
        .slice(delimiter + 1)
        .map((line) => /^\s+-\s+([A-Za-z_][A-Za-z0-9_]*)=\$\{\1:-\}\s*$/.exec(line))
        .filter(Boolean)
        .map((m) => m[1]);
      expect(below, `${file}: secrets below the delimiter`).to.deep.equal([]);
    }
  });
});
