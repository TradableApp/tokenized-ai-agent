const Sentry = require("@sentry/node");

const { describedText, withoutAddresses } = require("./errorDescription");

const TRACE_RATES = {
  localnet: 1.0,
  testnet: 0.5,
  'base-testnet': 0.5,
  mainnet: 0.05,
  'base-mainnet': 0.05,
};

const { isSecretBytes, redactSecrets } = require("./secretValues");

/**
 * Substrings that mark a field as secret, matched against a NORMALISED key.
 *
 * Normalisation is the fix, not the list. The previous matcher compared the raw lowercased key
 * against these entries, so `"private_key".includes("privatekey")` was false and PRIVATE_KEY —
 * the exact name the TEE's own signing secret carries in rofl.yaml — was sent to Sentry in the
 * clear. Every screaming-snake secret missed for the same reason. Stripping separators first
 * makes PRIVATE_KEY, privateKey and private-key one thing.
 *
 * Entries are deliberately specific ("privatekey", "apikey") rather than a bare "key", which
 * would also redact publicKey, keywords and anything ending in -key, hollowing out reports for
 * no gain. Where the choice is genuinely close, over-redaction wins: a redacted field costs one
 * debugging round-trip, a leaked one costs a key rotation.
 *
 * "token" is qualified for the same reason, and it matters more here than the -key case. A bare
 * entry redacts tokenAddress, tokenId, ableToken, promptTokens and totalTokens — in a
 * token-gated AI agent that is most of the telemetry you debug with, and none of it is a
 * credential. The credential-shaped names are enumerated instead.
 */
const SENSITIVE_KEYS = [
  "privatekey",
  "apikey",
  "clientkey",
  // Declared fields in payloadValidator's schemas and read off the prompt path — the likeliest
  // secret in this codebase to be attached to a Sentry `extra`, and missed by a list rebuilt
  // without consulting the project's own schema.
  "sessionkey",
  "signingkey",
  "encryptionkey",
  "decryptionkey",
  "keymaterial",
  // "seedphrase", not a bare "seed": this codebase carries contentSeed, numericSeed and
  // initialRandomSeed, none of which are credentials. Same trap as the bare "token" entry.
  "seedphrase",
  "iryskey",
  "roflencryptedkey",
  "encryptedpayload",
  "mnemonic",
  "passphrase",
  "password",
  "passwd",
  "secret",
  "accesstoken",
  "authtoken",
  "bearertoken",
  "refreshtoken",
  "idtoken",
  "sessiontoken",
  "credential",
  "authorization",
  "cookie",
  // The path and the query of a request, recorded apart from its address. A provider's access
  // key sits in one or the other, and nothing here needs either.
  "httptarget",
  "httpquery",
  "urlpath",
  "urlquery",
  "querystring",
  // The live stream's proof header. Requests the oracle serves are not recorded at all (see
  // outgoingRequestIntegrations); this keeps the header out of an event by name all the same.
  "streamproof",
];

/** Collapse case and separators so PRIVATE_KEY, privateKey and private-key all compare equal. */
function normaliseKey(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSensitiveKey(key) {
  const normalised = normaliseKey(key);
  return SENSITIVE_KEYS.some((s) => normalised.includes(s));
}

/** Deeper than any real Sentry event; past this the shape is pathological, not informative. */
const MAX_SCRUB_DEPTH = 200;

/**
 * Recursively redact secret-looking fields from a Sentry event.
 *
 * EVERYTHING HERE IS ABOUT NOT THROWING. A throw out of `beforeSend` is not a crash anyone
 * sees: Sentry's `processBeforeSend` feeds the result into a promise chain, so the rejection
 * simply drops the event. The scrubber failing therefore blinds ALL error monitoring at exactly
 * the moment something is going wrong — strictly worse than whatever was being reported. Four
 * separate inputs were verified to do it:
 *
 *   - a cycle (`cause` chains, self-referencing request objects) → RangeError;
 *   - DEEP ACYCLIC nesting, which the cycle guard does nothing for → RangeError, hence the
 *     depth cap;
 *   - a property whose getter throws, because spreading an object INVOKES its getters;
 *   - a Proxy whose `ownKeys` trap throws.
 *
 * `path` rather than a global seen-set: a shared sub-object is a DIAMOND, not a cycle, and
 * Sentry events share sub-objects between contexts routinely. Marking the second visit
 * `[CIRCULAR]` silently deletes real data. Entries are removed on unwind so only genuine
 * ancestors count.
 *
 * Keys are read with `Reflect.ownKeys` so symbol-keyed properties are checked too — the spread
 * copies them, but `Object.keys` cannot see them, so `Symbol("PRIVATE_KEY")` used to survive
 * into the event with its value intact.
 */
function scrubSensitiveData(obj, path = new Set(), depth = 0) {
  if (!obj || typeof obj !== "object") return obj;
  if (path.has(obj)) return "[CIRCULAR]";
  if (depth >= MAX_SCRUB_DEPTH) return "[TRUNCATED]";

  let keys;
  try {
    keys = Reflect.ownKeys(obj);
  } catch {
    // A Proxy that refuses to enumerate. Nothing can be read safely, so report the shape.
    return "[UNREADABLE]";
  }

  path.add(obj);
  try {
    const result = Array.isArray(obj) ? [] : {};
    for (const key of keys) {
      // Reflect.ownKeys also returns non-enumerable own keys — on an array, `length`. Copying it
      // assigns result.length, which densifies a sparse array: length 1e6 with no elements
      // serialised to a 5MB payload out of the scrubber that runs on every event. Symbols are
      // kept regardless, since the spread copies enumerable ones and they may be sensitive.
      let descriptor;
      try {
        descriptor = Object.getOwnPropertyDescriptor(obj, key);
      } catch {
        // A Proxy whose descriptor trap throws. Guarded for the same reason as the getter below:
        // one hostile field must not cost the whole event, and this hook runs before the getter
        // so it would otherwise escape every inner guard and unwind the entire scrub.
        result[key] = "[UNREADABLE]";
        continue;
      }
      if (descriptor && !descriptor.enumerable && typeof key !== "symbol") continue;

      if (isSensitiveKey(typeof key === "symbol" ? (key.description ?? "") : key)) {
        result[key] = "[REDACTED]";
        continue;
      }

      let value;
      try {
        value = obj[key];
      } catch {
        // A throwing getter. One unreadable field must not cost the whole event.
        result[key] = "[UNREADABLE]";
        continue;
      }

      if (isSecretBytes(value)) {
        // A key carried as bytes has no text for the string scrub below to find.
        result[key] = "[REDACTED]";
      } else if (value && typeof value === "object") {
        result[key] = scrubSensitiveData(value, path, depth + 1);
      } else if (typeof value === "string") {
        // An error's message, a breadcrumb's request: wherever an address ends up in an event,
        // it goes. A provider's address carries the account's access key.
        // The oracle's own keys go too, by value: in a message they have no field name.
        result[key] = redactSecrets(withoutAddresses(value));
      } else {
        result[key] = value;
      }
    }
    return result;
  } finally {
    path.delete(obj);
  }
}

// The AI SDK names its errors AI_…; their message can echo the request or the response.
const MODEL_PROVIDER_ERROR = /^AI_[A-Za-z]+$/;

/**
 * One exception of an event as it is sent: its message as `describedText` writes it (one line,
 * capped, with no network peer, query text, bound value, quoted value, token, wallet or long
 * hex), or a model provider's error as its type alone. The error object itself is never sent:
 * Sentry reads only its type, message and frames, and of the message this is what is left.
 */
function describedException(exception) {
  if (!exception || typeof exception !== "object" || typeof exception.value !== "string") {
    return exception;
  }
  const isModelProvider =
    typeof exception.type === "string" && MODEL_PROVIDER_ERROR.test(exception.type);

  return { ...exception, value: isModelProvider ? exception.type : describedText(exception.value) };
}

/**
 * An event raised while a request was being served carries that request: the http integration
 * gives each served request a scope of its own holding the request (its URL and headers), a
 * transaction name made of its method and path, and the trace the caller sent. The oracle serves
 * only the live reasoning stream, whose path names an answer and whose headers carry the
 * caller's user agent and stream position, so all of that is dropped, from the event and from the
 * trace header the envelope is given. An event raised outside a request keeps its trace.
 *
 * `sdkProcessingMetadata` and its fields are the SDK's own and not part of its documented event
 * shape, so they can move with a release. `test/sentryIncomingRequests.test.js` runs the real SDK
 * and fails if they do: run it whenever `@sentry/node` changes version.
 *
 * @param {object} event an already scrubbed copy, so reading it cannot throw.
 */
function withoutServedRequest(event) {
  if (!event || typeof event !== "object") return event;
  const metadata = event.sdkProcessingMetadata;
  const served =
    event.request !== undefined ||
    (metadata && typeof metadata === "object" && metadata.normalizedRequest !== undefined);
  if (!served) return event;

  const { request: _request, transaction: _transaction, ...rest } = event;
  const result = { ...rest };
  if (rest.contexts && typeof rest.contexts === "object") {
    const { trace: _trace, ...contexts } = rest.contexts;
    result.contexts = contexts;
  }
  if (metadata && typeof metadata === "object") {
    const {
      normalizedRequest: _normalizedRequest,
      ipAddress: _ipAddress,
      dynamicSamplingContext: _dynamicSamplingContext,
      ...kept
    } = metadata;
    result.sdkProcessingMetadata = kept;
  }

  return result;
}

/**
 * An event as it is sent: every field scrubbed (`scrubSensitiveData`), and then each exception's
 * message, the error's own and each linked cause's, described. A copy; the event is not changed.
 */
function scrubbedEvent(event) {
  const scrubbed = withoutServedRequest(scrubSensitiveData(event));
  const values = scrubbed?.exception?.values;
  if (!Array.isArray(values)) return scrubbed;

  return {
    ...scrubbed,
    exception: { ...scrubbed.exception, values: values.map(describedException) },
  };
}

/**
 * The stand-in sent when scrubbing fails: enough to show something broke, none of the payload.
 *
 * Constructor name and stack frames only. An error message can carry the very data the scrubber
 * exists to remove — a throwing getter is free to build one out of a key — and this is the one
 * path that would put it in Sentry unscrubbed. V8 opens `stack` with "<Type>: <message>", so the
 * frames are taken without their first line; logging the stack whole would reinstate the message
 * suppressed one line above.
 */
function redactedStandIn(event, error) {
  const errorName = error?.constructor?.name ?? "unknown error";
  const frames = error?.stack?.split("\n").slice(1).join("\n");
  console.error("[Sentry] Scrubbing failed; sending a redacted stand-in.", errorName, frames);

  return {
    event_id: event?.event_id,
    timestamp: event?.timestamp,
    level: "error",
    message: `Sentry scrubbing failed (${errorName}); original event withheld.`,
  };
}

/**
 * Nothing is recorded about the oracle's own outgoing requests: no span, no breadcrumb, no
 * trace header added to them. Their addresses carry access keys (an RPC provider's in the
 * path, others in the query), and a span or breadcrumb stores the path and the query as
 * fields of their own. What is given up is the timing of single outgoing calls.
 *
 * Nothing is recorded about the requests the oracle serves either (the live reasoning stream):
 * no transaction and no span, whatever trace header the caller sends. A served request's path
 * names an answer and its headers carry the stream proof and the caller's user agent, none of
 * which is sent to Sentry; and a caller does not decide what is sampled.
 */
function outgoingRequestIntegrations() {
  const silent = { breadcrumbs: false, tracePropagation: false, ignoreOutgoingRequests: () => true };

  return [
    Sentry.httpIntegration({ ...silent, ignoreIncomingRequests: () => true }),
    Sentry.nativeNodeFetchIntegration(silent),
  ];
}

/**
 * The release the oracle reports to Sentry under, named after the commit its image was built from
 * (`ORACLE_COMMIT`, which Dockerfile.oracle bakes into the image from the build argument the
 * image:build scripts and release-mainnet.sh pass). Sentry groups errors by release, so an error
 * is tied to the image that raised it. The value comes from the image, never from the env files or from the variables the
 * SDK would otherwise read a release from (see the `release` option below).
 */
const SENTRY_RELEASE_PREFIX = "tokenized-ai-agent-oracle@";

const FULL_COMMIT = /^[0-9a-f]{40}$/;

/** The release for a commit, or none for anything that is not a full lower-case commit id. */
function sentryReleaseFor(commit) {
  const id = typeof commit === "string" ? commit.trim() : undefined;
  return id !== undefined && FULL_COMMIT.test(id) ? `${SENTRY_RELEASE_PREFIX}${id}` : undefined;
}

/**
 * @param {{ transport?: Function }} [options] `transport` replaces the network, for tests that
 *        read what would have been sent.
 */
function initSentry({ transport } = {}) {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) {
    console.log("[Sentry] SENTRY_DSN not set — error monitoring disabled.");
    return;
  }

  const environment = process.env.SENTRY_ENVIRONMENT || "production";
  const tracesSampleRate = TRACE_RATES[environment] ?? 0.1;
  const release = sentryReleaseFor(process.env.ORACLE_COMMIT);
  if (!release) {
    console.warn(
      "[Sentry] The image carries no commit it was built from (ORACLE_COMMIT); reports will name no release.",
    );
  }

  Sentry.init({
    dsn,
    environment,
    tracesSampleRate,
    // Always given, empty when the image carries no commit. Left out, the SDK looks a release up
    // itself (SENTRY_RELEASE, GITHUB_SHA and some thirty other variables: `getRelease` in
    // @sentry/node-core's sdk/index.js, which looks only when the option is undefined), and an
    // event would name it while the oracle says it names none. An empty value stops that lookup,
    // and @sentry/core sets an event's release only from a value that is not empty
    // (prepareEvent.js). The release comes from the image or not at all.
    release: release ?? "",
    // Sentry's default prints an unhandled rejection's stack itself, as it is. The process's
    // own handler (index.js) prints the described error; Sentry still reports the rejection.
    integrations: [
      Sentry.onUnhandledRejectionIntegration({ mode: "none" }),
      ...outgoingRequestIntegrations(),
    ],
    ...(transport ? { transport } : {}),
    // Spans of outgoing requests carry the address requested.
    beforeSendTransaction(event) {
      try {
        return scrubbedEvent(event);
      } catch (error) {
        return redactedStandIn(event, error);
      }
    },
    beforeSend(event) {
      // Last line of defence. scrubSensitiveData is written not to throw, but if it ever does,
      // Sentry drops the event and monitoring goes dark without a word. Send a minimal
      // stand-in instead: never the unscrubbed original, which is the one thing that could
      // leak, but enough to show that something failed and roughly where.
      try {
        return scrubbedEvent(event);
      } catch (error) {
        return redactedStandIn(event, error);
      }
    },
  });

  console.log(`[Sentry] Initialized for environment: ${environment}`);
}

module.exports = { initSentry, scrubSensitiveData, scrubbedEvent, redactedStandIn, sentryReleaseFor };
