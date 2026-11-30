const { expect } = require("chai");
const { ethers } = require("ethers");

const { isRateLimitError } = require("../src/errors");
const { refusedByProvider } = require("./helpers/refusedByProvider");

// The catch-up scan waits and asks again only when the provider said it was asked too often.
// Any other failure still stops the start, so this must not take in errors that a later
// attempt cannot fix (a log range too wide, a result too large).

/** The error ethers gives once it has stopped retrying a 429 itself (its own throttle). */
function throttleGivenUp() {
  const request = new ethers.FetchRequest("https://rpc.example/v2/not-a-real-key");
  const last = new ethers.FetchResponse(429, "Too Many Requests", {}, null, request);
  try {
    last.makeServerError("exceeded maximum retry limit").assertOk();
  } catch (error) {
    return error;
  }
  throw new Error("assertOk should have thrown");
}

/** A JSON-RPC error answered in the body, as ethers reports one it cannot place. */
function rpcBodyError(code, message) {
  return ethers.makeError("could not coalesce error", "UNKNOWN_ERROR", {
    error: { code, message },
    payload: { method: "eth_getLogs", params: [], id: 1, jsonrpc: "2.0" },
  });
}

describe("isRateLimitError — a provider saying it was asked too often", () => {
  it("is an HTTP 429", () => {
    expect(isRateLimitError(refusedByProvider(429, "Too Many Requests"))).to.equal(true);
  });

  it("is a 429 that ethers stopped retrying and reports as 599", () => {
    const error = throttleGivenUp();

    expect(error.code).to.equal("SERVER_ERROR");
    expect(isRateLimitError(error)).to.equal(true);
  });

  it("is a JSON-RPC error with code 429 in the body", () => {
    const error = rpcBodyError(429, "Your app has exceeded its compute units per second capacity.");

    expect(isRateLimitError(error)).to.equal(true);
  });

  it("is a JSON-RPC error whose message says rate limit or too many requests", () => {
    expect(isRateLimitError(rpcBodyError(-32016, "rate limit exceeded"))).to.equal(true);
    expect(isRateLimitError(rpcBodyError(-32000, "Too Many Requests"))).to.equal(true);
  });

  it("is a JSON-RPC error whose code 429 is written as a string", () => {
    expect(isRateLimitError(rpcBodyError("429", "quota exceeded"))).to.equal(true);
  });

  it("is a -32005 whose message says rate limit: the message decides, not the code", () => {
    expect(isRateLimitError(rpcBodyError(-32005, "rate limit exceeded"))).to.equal(true);
  });

  it("is not a 503 or any other refusal", () => {
    expect(isRateLimitError(refusedByProvider(503, "Service Unavailable"))).to.equal(false);
    expect(isRateLimitError(refusedByProvider(401, "Unauthorized"))).to.equal(false);
  });

  it("is not a result or range the provider refuses whatever the pace", () => {
    // EIP-1474's -32005 "limit exceeded" is also how a provider refuses a query whose result is
    // too large; asking again at any pace gets the same answer.
    expect(
      isRateLimitError(rpcBodyError(-32005, "query returned more than 10000 results")),
    ).to.equal(false);
    expect(isRateLimitError(rpcBodyError(-32600, "block range is too wide"))).to.equal(false);
  });

  it("is not a timeout, a network error or a plain error", () => {
    expect(isRateLimitError(Object.assign(new Error("timeout"), { code: "TIMEOUT" }))).to.equal(
      false,
    );
    expect(isRateLimitError(new Error("rate limit"))).to.equal(false);
    expect(isRateLimitError(null)).to.equal(false);
    expect(isRateLimitError("429")).to.equal(false);
  });
});
