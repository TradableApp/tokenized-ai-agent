const arweave = require("./arweave");
const autonomys = require("./autonomys");
const ipfs = require("./ipfs");
const mirror = require("./mirror");
const crypto = require("crypto");
const { describeError } = require("../errorDescription");
const { contentIdKind, isContentId, printableContentId } = require("./contentId");
const { storageMode } = require("./storageMode");
const { LARGEST_WRITTEN_FILE_BYTES } = require("./storedFileFetch");
const { StoredFileWriteRefusedError } = require("../errors");

// Mock storage in-memory cache (for USE_MOCK_STORAGE mode)
const mockStorageCache = new Map();
// Mock tag index: { cid, tags } per upload, in insertion order. Lets
// queryTransactionByTags resolve CIDs within a single run — notably the
// per-conversation rofl-key file that getSessionKey() looks up on every
// follow-up message (regeneration/branch/multi-turn). Newest-first matching
// mirrors the real providers' "first match" semantics.
const mockTagIndex = [];

// --- Mock Flags ---
const USE_MOCK_STORAGE = process.env.USE_MOCK_STORAGE === "true";

// Local IPFS (Kubo) mode — LOCALNET ONLY. When LOCAL_IPFS_API_URL is set, answer
// content is stored in / fetched from a real local IPFS node (so the dApp can
// hydrate it by CID), while tag lookups still use the in-memory index above —
// plain IPFS has no tag query. MOCK_AI stays true for deterministic answers; only
// the storage layer becomes real. Never set in production (keeps Kubo out of the
// TEE path).
const LOCAL_IPFS_API_URL = process.env.LOCAL_IPFS_API_URL;
const USE_LOCAL_IPFS = !!LOCAL_IPFS_API_URL;

// Both mock and local-IPFS modes resolve tags via the in-memory index.
const USE_IN_MEMORY_TAG_INDEX = USE_MOCK_STORAGE || USE_LOCAL_IPFS;

// --- Provider Selection Logic ---

/**
 * Determines the storage provider based on the CID format.
 * This acts as a router to support multiple storage backends.
 * NOTE: LOCAL_IPFS mode does NOT use this router — fetchData short-circuits to
 * ipfs.fetchData before reaching here. So this only distinguishes Autonomys vs
 * Arweave. The CID-format ordering contract that matters (Autonomys before the
 * broad IPFS pattern) lives on the consumer side, sense-ai-dapp's
 * getStorageProvider — keep the two in lockstep.
 * @param {string} cid The Content ID.
 * @returns {object} The appropriate storage utility module.
 */
function getProviderFromCID(cid) {
  // The shapes are in contentId.js, shared with the payload schema: an Autonomys CIDv1
  // (`bafkr6i` + 52 base32) is checked before the broader Arweave/Irys id (43 or 44 base64url).
  // With STORAGE_PROVIDER=autonomys-only an Arweave id has no kind, so fetchData refuses it
  // before this is reached.
  const kind = contentIdKind(cid);
  if (kind === "autonomys") return autonomys;
  if (kind === "arweave") return arweave;

  // The id is not repeated: it is the user's choice, and could hold anything.
  throw new Error(`Unsupported content id (${printableContentId(cid)}).`);
}

// --- Public API ---

/**
 * Initializes all configured storage providers.
 */
async function initializeStorage() {
  if (USE_MOCK_STORAGE) {
    console.log("Storage providers initialized (MOCK STORAGE MODE).");
    mockStorageCache.clear();
    mockTagIndex.length = 0;
    return;
  }

  if (USE_LOCAL_IPFS) {
    await ipfs.initialize(LOCAL_IPFS_API_URL);
    console.log("Storage providers initialized (LOCAL IPFS MODE).");
    mockTagIndex.length = 0;
    return;
  }

  // STORAGE_PROVIDER is read by storageMode.js; a value it does not know is refused at start-up
  // (startupConfig.js), and is taken here as unset.
  const mode = storageMode();
  if (mode === "irys") {
    await arweave.initializeIrys();
    console.log("Storage providers initialized (Irys only — STORAGE_PROVIDER=irys).");
  } else if (mode === "autonomys-only") {
    // Irys is never started, so it is never funded and IRYS_PAYMENT_PRIVATE_KEY is never read.
    await autonomys.initializeAutoDrive();
    console.log(
      "Storage providers initialized (Autonomys only — STORAGE_PROVIDER=autonomys-only; " +
        "IRYS_PAYMENT_PRIVATE_KEY is not used).",
    );
  } else {
    // Initialize BOTH so we can read old Arweave data AND write new Autonomys data.
    await Promise.all([arweave.initializeIrys(), autonomys.initializeAutoDrive()]);
    console.log("Storage providers initialized (Arweave + Autonomys).");
  }
}

/**
 * Uploads data using the primary (current) storage provider.
 * In MOCK mode, stores data in-memory and returns a deterministic CID.
 * @param {Buffer} dataBuffer The data to upload.
 * @param {Array} tags Optional metadata tags.
 * @returns {Promise<string>} The resulting CID.
 */
async function uploadData(dataBuffer, tags = []) {
  // Never write a file the oracle would refuse to read back (storedFileFetch.js): every reader
  // allows LARGEST_WRITTEN_FILE_BYTES, so nothing larger is uploaded, in any mode.
  if (dataBuffer.length > LARGEST_WRITTEN_FILE_BYTES) {
    throw new StoredFileWriteRefusedError({
      limitBytes: LARGEST_WRITTEN_FILE_BYTES,
      sizeBytes: dataBuffer.length,
    });
  }

  if (USE_MOCK_STORAGE) {
    // Generate a deterministic mock CID based on the data hash
    const hash = crypto.createHash("sha256").update(dataBuffer).digest("hex");
    const mockCid = `mock_${hash.substring(0, 20)}`;
    mockStorageCache.set(mockCid, dataBuffer);
    if (Array.isArray(tags) && tags.length > 0) {
      mockTagIndex.push({ cid: mockCid, tags });
    }
    console.log(`[Mock Storage] Uploaded data: ${mockCid}`);
    return mockCid;
  }

  if (USE_LOCAL_IPFS) {
    // Real CID from the local node; record tags in the in-memory index so
    // queryTransactionByTags resolves within the run (IPFS has no tag query).
    const cid = await ipfs.uploadData(dataBuffer, tags);
    if (Array.isArray(tags) && tags.length > 0) {
      mockTagIndex.push({ cid, tags });
    }
    return cid;
  }

  // Every mode but irys writes to Autonomys, autonomys-only included.
  if (storageMode() === "irys") {
    return arweave.uploadData(dataBuffer, tags);
  }

  // Pin the Auto Drive file name here rather than letting autonomys.uploadData default it:
  // the name is part of the Auto Drive CID, and the mirror records it as object metadata so
  // the CID can be recomputed from the mirrored bytes. The dApp does not do that: it keeps a
  // file only if it decrypts with the wallet's key and the identifiers inside it match the slot
  // it was asked for. Both sides must see the same name, so it is decided once, up front.
  const taggedForAutonomys = ensureFileNameTag(tags);
  const cid = await autonomys.uploadData(dataBuffer, taggedForAutonomys);

  // Fire-and-forget by design: the mirror is a cache, never on the prompt's critical path.
  // mirrorInBackground never rejects, so there is no dangling rejection to handle here.
  const fileName = taggedForAutonomys.find((tag) => tag.name === FILE_NAME_TAG).value;
  void mirror.mirrorInBackground(cid, dataBuffer, fileName);

  return cid;
}

const FILE_NAME_TAG = "File-Name";

/** Returns the tags with exactly one File-Name tag, adding the Auto Drive default when absent. */
function ensureFileNameTag(tags) {
  const list = Array.isArray(tags) ? tags : [];
  if (list.some((tag) => tag && tag.name === FILE_NAME_TAG)) return list;

  return [...list, { name: FILE_NAME_TAG, value: `file-${Date.now()}.json` }];
}

/**
 * Fetches data from the correct storage provider based on its CID.
 * In MOCK mode, retrieves data from in-memory cache.
 *
 * Nothing is fetched for an id that is not a content id a storage path produces
 * (`contentId.js`), in any mode. Every provider fetch is bounded by bytes and time
 * (`storedFileFetch.js`); `limits` can only make those bounds tighter.
 * @param {string} cid The Content ID of the data to fetch.
 * @param {{maxBytes?: number, timeoutMs?: number}} [limits] Passed to the provider.
 * @returns {Promise<string>} The raw data as a String (for consistency).
 */
async function fetchData(cid, limits = {}) {
  if (!isContentId(cid)) {
    throw new Error(`Unsupported content id (${printableContentId(cid)}).`);
  }

  if (USE_MOCK_STORAGE) {
    if (mockStorageCache.has(cid)) {
      const data = mockStorageCache.get(cid);
      console.log(`[Mock Storage] Retrieved data: ${cid}`);
      // Return as string for consistency with real storage layer
      return data.toString("utf-8");
    }
    console.warn(`[Mock Storage] CID not found in cache: ${cid}`);
    return null;
  }

  if (USE_LOCAL_IPFS) {
    // Localnet routes EVERY CID to the local node (getProviderFromCID is bypassed):
    // all CIDs this run were produced by ipfs.uploadData. A stale `mock_…` CID from
    // a prior USE_MOCK_STORAGE run would 404 here, but each e2e run starts fresh.
    return ipfs.fetchData(cid, limits);
  }

  const provider = getProviderFromCID(cid);
  return provider.fetchData(cid, limits);
}

/**
 * Queries for a transaction ID by its tags.
 * In MOCK mode, resolves against the in-memory tag index (newest match first)
 * so within-run lookups — e.g. the per-conversation rofl-key file — succeed.
 * In production, implements a Waterfall Strategy for backward compatibility.
 * @param {Array<{name: string, value: string}>} tags The tags to search for.
 * @returns {Promise<string|null>} The first matching CID, or null.
 */
async function queryTransactionByTags(tags) {
  if (USE_IN_MEMORY_TAG_INDEX) {
    // Mock and local-IPFS modes resolve tags from the in-memory index (plain IPFS
    // has no tag query). Return the most recent CID whose tags satisfy ALL query
    // tags.
    for (let i = mockTagIndex.length - 1; i >= 0; i--) {
      const entry = mockTagIndex[i];
      const matchesAll = tags.every((q) =>
        entry.tags.some((t) => t.name === q.name && t.value === q.value),
      );
      if (matchesAll) {
        console.log(`[Tag Index] queryTransactionByTags matched ${entry.cid}`);
        return entry.cid;
      }
    }
    console.log("[Tag Index] queryTransactionByTags: no match in in-memory tag index");
    return null;
  }

  // With STORAGE_PROVIDER=autonomys-only Autonomys is asked alone: Irys is not started, and the
  // deployment never wrote a file there. A failed query is then no match, as it is today when
  // every provider fails.
  const autonomysOnly = storageMode() === "autonomys-only";

  // Try Primary Provider (Autonomys) first
  try {
    const autoCid = await autonomys.queryTransactionByTags(tags);
    if (autoCid) {
      return autoCid;
    }
  } catch (error) {
    const next = autonomysOnly ? "no match" : "continuing to fallback";
    console.warn(`Error querying Autonomys tags (${next}):`, describeError(error));
  }

  if (autonomysOnly) return null;

  // Fallback to Legacy Provider (Arweave)
  // This ensures old conversations can still be resumed
  try {
    const arweaveCid = await arweave.queryTransactionByTags(tags);
    if (arweaveCid) {
      console.log("Found tag match on Arweave (Legacy).");
      return arweaveCid;
    }
  } catch (error) {
    console.warn("Error querying Arweave tags:", describeError(error));
  }

  return null;
}

module.exports = {
  initializeStorage,
  uploadData,
  fetchData,
  queryTransactionByTags,
};
