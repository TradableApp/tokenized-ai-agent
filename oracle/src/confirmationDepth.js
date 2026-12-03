"use strict";

// Placeholder for the RED commit: the tests load this module, and each function fails until it
// is built, so every new test fails on its own assertion rather than the whole run on a missing
// file.
function notBuilt() {
  throw new Error("confirmationDepth: not built yet");
}

module.exports = {
  MAX_CONFIRMATION_BLOCKS: undefined,
  confirmationBlocksFromEnv: notBuilt,
  confirmationBlocksProblem: notBuilt,
  defaultConfirmationBlocks: notBuilt,
  settledHead: notBuilt,
};
