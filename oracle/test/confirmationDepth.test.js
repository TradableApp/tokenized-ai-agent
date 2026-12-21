"use strict";

const { expect } = require("chai");

const {
  DEFAULT_CONFIRMATION_BLOCKS,
  MAX_CONFIRMATION_BLOCKS,
  confirmationBlocksFromEnv,
  confirmationBlocksProblem,
  confirmationDepthLine,
  defaultConfirmationBlocks,
  isMinedOnDemand,
  resolveConfirmationDepth,
  settledHead,
} = require("../src/confirmationDepth");
const { SUPPORTED_NETWORKS } = require("../src/contractUtility");

describe("confirmationDepth — how far below the head the oracle reads", () => {
  describe("the default for each network", () => {
    // About 2 s of chain on the Base networks, one block (the least) on Sapphire, and 0 where
    // blocks are mined only on demand.
    it("holds back 10 blocks on Base mainnet (200 ms blocks, measured 2026-12-16: 10 x 0.2 s = 2 s)", () => {
      expect(defaultConfirmationBlocks("base")).to.equal(10);
    });

    it("holds back 10 blocks on Base Sepolia (200 ms blocks: 10 x 0.2 s = 2 s)", () => {
      expect(defaultConfirmationBlocks("baseSepolia")).to.equal(10);
    });

    it("holds back 1 block on Sapphire and its testnet", () => {
      expect(defaultConfirmationBlocks("sapphire")).to.equal(1);
      expect(defaultConfirmationBlocks("sapphire-testnet")).to.equal(1);
    });

    it("holds back nothing on the local networks, which mine a block only for a transaction", () => {
      expect(defaultConfirmationBlocks("base-localnet")).to.equal(0);
      expect(defaultConfirmationBlocks("sapphire-localnet")).to.equal(0);
    });

    it("takes the largest deployed-network default (10) for a network it does not know", () => {
      expect(defaultConfirmationBlocks("mars")).to.equal(10);
      expect(defaultConfirmationBlocks(undefined)).to.equal(10);
      // Not a key of the table's prototype either.
      expect(defaultConfirmationBlocks("constructor")).to.equal(10);
    });
  });

  describe("the setting, EVENT_CONFIRMATION_BLOCKS", () => {
    it("uses the network's default when unset or blank", () => {
      expect(confirmationBlocksFromEnv({ NETWORK_NAME: "baseSepolia" })).to.equal(10);
      expect(
        confirmationBlocksFromEnv({ NETWORK_NAME: "base", EVENT_CONFIRMATION_BLOCKS: "  " }),
      ).to.equal(10);
    });

    it("takes a set whole number, 0 and the cap included", () => {
      expect(
        confirmationBlocksFromEnv({ NETWORK_NAME: "baseSepolia", EVENT_CONFIRMATION_BLOCKS: "0" }),
      ).to.equal(0);
      expect(
        confirmationBlocksFromEnv({
          NETWORK_NAME: "base-localnet",
          EVENT_CONFIRMATION_BLOCKS: " 7 ",
        }),
      ).to.equal(7);
      expect(
        confirmationBlocksFromEnv({ NETWORK_NAME: "base", EVENT_CONFIRMATION_BLOCKS: "300" }),
      ).to.equal(300);
    });

    it("caps at 300 blocks", () => {
      // 300 blocks of Sapphire's ~6 s is ~30 min, half the escrow's one-hour refund window.
      expect(MAX_CONFIRMATION_BLOCKS).to.equal(300);
    });

    it("accepts blank, 0 and whole numbers up to the cap", () => {
      for (const value of [undefined, "", "0", "1", "300"]) {
        expect(confirmationBlocksProblem(value), String(value)).to.equal(null);
      }
    });

    for (const value of ["-1", "1.5", "3s", "0x10", "301", "99999999999999999999"]) {
      it(`refuses ${value}, naming the setting and not the value`, () => {
        const problem = confirmationBlocksProblem(value);

        expect(problem).to.be.a("string");
        expect(problem).to.include("EVENT_CONFIRMATION_BLOCKS");
        expect(problem).not.to.include(value);
      });
    }

    it("never prints what was set, however it reads", () => {
      const problem = confirmationBlocksProblem("https://user:pass@rpc.example/key");

      expect(problem).to.include("EVENT_CONFIRMATION_BLOCKS");
      expect(problem).not.to.match(/rpc\.example|pass|key/);
    });
  });

  describe("every supported network has its own row", () => {
    it("lists exactly the networks the oracle can be started on", () => {
      // A network added to the RPC list without a row here would quietly get the unknown
      // network's default.
      expect(Object.keys(DEFAULT_CONFIRMATION_BLOCKS).sort()).to.deep.equal(
        [...SUPPORTED_NETWORKS].sort(),
      );
    });
  });

  describe("a value that start-up validation did not see", () => {
    for (const value of ["301", "abc", "-1"]) {
      it(`throws for ${value} rather than using the default, naming the setting and not the value`, () => {
        let thrown;
        try {
          confirmationBlocksFromEnv({
            NETWORK_NAME: "baseSepolia",
            EVENT_CONFIRMATION_BLOCKS: value,
          });
        } catch (error) {
          thrown = error;
        }

        expect(thrown, "no fallback to the default").to.be.an("error");
        expect(thrown.message).to.include("EVENT_CONFIRMATION_BLOCKS");
        expect(thrown.message).not.to.include(value);
      });
    }
  });

  describe("which depth is in force, and why", () => {
    it("says the setting when it is set", () => {
      const depth = resolveConfirmationDepth({ value: "20", networkName: "baseSepolia" });

      expect(depth).to.deep.equal({ blocks: 20, fromSetting: true });
      expect(confirmationDepthLine(depth, "baseSepolia")).to.equal(
        "[Poll] Confirmation depth: 20 blocks (EVENT_CONFIRMATION_BLOCKS)",
      );
    });

    it("says the network's default when it is not", () => {
      const depth = resolveConfirmationDepth({ value: undefined, networkName: "baseSepolia" });

      expect(depth).to.deep.equal({ blocks: 10, fromSetting: false });
      expect(confirmationDepthLine(depth, "baseSepolia")).to.equal(
        "[Poll] Confirmation depth: 10 blocks (default for baseSepolia)",
      );
    });

    it("names no network it does not list", () => {
      const depth = resolveConfirmationDepth({ value: "", networkName: "https://rpc.example/key" });

      expect(confirmationDepthLine(depth, "https://rpc.example/key")).to.equal(
        "[Poll] Confirmation depth: 10 blocks (default for an unlisted network)",
      );
    });

    it("says 1 block, not 1 blocks", () => {
      expect(confirmationDepthLine({ blocks: 1, fromSetting: false }, "sapphire")).to.equal(
        "[Poll] Confirmation depth: 1 block (default for sapphire)",
      );
    });
  });

  describe("networks that mine a block only for a transaction", () => {
    it("are the two local networks", () => {
      expect(isMinedOnDemand("base-localnet")).to.equal(true);
      expect(isMinedOnDemand("sapphire-localnet")).to.equal(true);
      for (const network of ["base", "baseSepolia", "sapphire", "sapphire-testnet", "mars"]) {
        expect(isMinedOnDemand(network), network).to.equal(false);
      }
    });
  });

  describe("settledHead", () => {
    it("is the head less the depth", () => {
      // 125 - 20.
      expect(settledHead(125, 20)).to.equal(105);
      expect(settledHead(125, 0)).to.equal(125);
    });

    it("is never below block 0", () => {
      // 10 - 20 is negative.
      expect(settledHead(10, 20)).to.equal(0);
    });
  });
});
