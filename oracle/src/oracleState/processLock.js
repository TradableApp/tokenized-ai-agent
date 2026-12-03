"use strict";

/**
 * One oracle process per chain and agent contract. Not implemented yet.
 */

const LOCK_CLASS_ID = 0x53454e53;
const SESSION_SETTINGS = Object.freeze([]);
const TIMINGS = Object.freeze({});

class ProcessLockLostError extends Error {}

function notImplemented() {
  throw new Error("processLock is not implemented");
}

module.exports = {
  LOCK_CLASS_ID,
  SESSION_SETTINGS,
  TIMINGS,
  ProcessLockLostError,
  createProcessLock: notImplemented,
  guardMutex: notImplemented,
  processLockKey: notImplemented,
};
