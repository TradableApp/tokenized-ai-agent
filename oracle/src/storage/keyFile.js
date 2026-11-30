// A conversation's key file: the session key, encrypted for the oracle, stored once per
// conversation as hex text. Its tags and its name are decided here, for every writer and reader.
//
// Conversation ids are counted by the agent contract, so a new agent on the same chain starts
// again at 1. The key file is therefore named and tagged by chain, agent contract (lower case)
// and conversation: `rofl-key-<chainId>-<agent>-<conversationId>.txt`. A file named without the
// agent address is never looked up. A missing or malformed agent address throws, so no name is
// ever shared by two agents.
//
// On Autonomys the file is found by its name in the account's own files (`autonomys.js`), so the
// name is fixed by chain, agent and conversation. The `.txt` ending keeps one conversation's name
// from being the start of another's (`...-7.txt` is not part of `...-70.txt`).

const KEY_FILE_CONTENT_TYPE = "application/rofl-key";
const KEY_FOR_CONVERSATION_TAG = "SenseAI-Key-For-Conversation";
const FILE_NAME_TAG = "File-Name";
const AGENT_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * The `<chainId>-<agent>-<conversationId>` value a key file is tagged and named by. The one
 * naming function: the writer and both lookups take it through the tag functions below.
 * @throws {Error} When the agent address is missing or is not a 20-byte hex address.
 */
function keyForConversation(chainId, agentAddress, conversationId) {
  if (typeof agentAddress !== "string" || !AGENT_ADDRESS.test(agentAddress)) {
    throw new Error("Key file needs the agent contract's address (0x and 40 hex digits).");
  }
  return `${chainId}-${agentAddress.toLowerCase()}-${conversationId}`;
}

/** The key file's name for a value from `keyForConversation`. */
function keyFileName(keyForConversationValue) {
  return `rofl-key-${keyForConversationValue}.txt`;
}

/** The tags a key file is looked up by. */
function keyFileLookupTags(chainId, agentAddress, conversationId) {
  return [
    { name: "Content-Type", value: KEY_FILE_CONTENT_TYPE },
    {
      name: KEY_FOR_CONVERSATION_TAG,
      value: keyForConversation(chainId, agentAddress, conversationId),
    },
  ];
}

/** The tags a key file is uploaded with: the lookup tags and its fixed name. */
function keyFileUploadTags(chainId, agentAddress, conversationId) {
  return [
    ...keyFileLookupTags(chainId, agentAddress, conversationId),
    {
      name: FILE_NAME_TAG,
      value: keyFileName(keyForConversation(chainId, agentAddress, conversationId)),
    },
  ];
}

module.exports = {
  KEY_FOR_CONVERSATION_TAG,
  keyFileName,
  keyFileLookupTags,
  keyFileUploadTags,
};
