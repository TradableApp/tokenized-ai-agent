"use strict";

// A key file is named and tagged by chain, agent contract and conversation. Conversation ids are
// counted by the agent contract, so the agent's address keeps one agent's files apart from
// another's on the same chain. The writer and both lookups take their tags from these functions.

const { expect } = require("chai");

const {
  KEY_FOR_CONVERSATION_TAG,
  keyFileName,
  keyFileLookupTags,
  keyFileUploadTags,
} = require("../src/storage/keyFile");

const AGENT = "0x00000000000000000000000000000000000AbCdE";
const AGENT_LOWER = AGENT.toLowerCase();
const OTHER_AGENT = "0x1111111111111111111111111111111111111111";

const tagValue = (tags, name) => (tags.find((tag) => tag.name === name) || {}).value;

describe("keyFile naming", () => {
  it("tags a key file with chain id, lower-cased agent address and conversation id", () => {
    const tags = keyFileLookupTags(8453, AGENT, 7);

    expect(tagValue(tags, "Content-Type")).to.equal("application/rofl-key");
    expect(tagValue(tags, KEY_FOR_CONVERSATION_TAG)).to.equal(`8453-${AGENT_LOWER}-7`);
  });

  it("names a key file with chain id, lower-cased agent address and conversation id", () => {
    const tags = keyFileUploadTags(8453, AGENT, 7);

    expect(tagValue(tags, "File-Name")).to.equal(`rofl-key-8453-${AGENT_LOWER}-7.txt`);
    expect(tagValue(tags, KEY_FOR_CONVERSATION_TAG)).to.equal(`8453-${AGENT_LOWER}-7`);
    // The name the Autonomys lookup derives from the tag is the name the file was uploaded with.
    expect(keyFileName(tagValue(tags, KEY_FOR_CONVERSATION_TAG))).to.equal(
      tagValue(tags, "File-Name"),
    );
  });

  it("gives the same name for an agent address written in any case", () => {
    const upper = `0x${AGENT.slice(2).toUpperCase()}`;

    expect(keyFileUploadTags(8453, upper, 7)).to.deep.equal(keyFileUploadTags(8453, AGENT, 7));
    expect(keyFileUploadTags(8453, AGENT_LOWER, 7)).to.deep.equal(
      keyFileUploadTags(8453, AGENT, 7),
    );
  });

  it("gives two agents on one chain different names for the same conversation id", () => {
    const first = keyFileUploadTags(8453, AGENT, 1);
    const second = keyFileUploadTags(8453, OTHER_AGENT, 1);

    expect(tagValue(first, "File-Name")).to.not.equal(tagValue(second, "File-Name"));
    expect(tagValue(first, KEY_FOR_CONVERSATION_TAG)).to.not.equal(
      tagValue(second, KEY_FOR_CONVERSATION_TAG),
    );
  });

  it("never gives the name a file had before the agent address was part of it", () => {
    const tags = keyFileUploadTags(8453, AGENT, 7);

    expect(tagValue(tags, "File-Name")).to.not.equal("rofl-key-8453-7.txt");
    expect(tagValue(tags, KEY_FOR_CONVERSATION_TAG)).to.not.equal("8453-7");
  });

  const malformed = [
    ["missing", undefined],
    ["null", null],
    ["empty", ""],
    ["too short", "0x1234"],
    ["too long", `${AGENT}00`],
    ["not hex", "0xZZZZ00000000000000000000000000000000ABCD"],
    ["without its 0x", AGENT.slice(2)],
    ["not text", 0x1234],
  ];

  for (const [label, agentAddress] of malformed) {
    it(`throws for an agent address that is ${label}, for the lookup and the upload`, () => {
      expect(() => keyFileLookupTags(8453, agentAddress, 7)).to.throw(/agent/i);
      expect(() => keyFileUploadTags(8453, agentAddress, 7)).to.throw(/agent/i);
    });
  }
});
