#!/bin/bash
# Validate a generated compose file before it is baked into an ORC bundle.
#
# WHY THIS EXISTS SEPARATELY FROM rofl-set-secrets.sh.
# That script guards the .env -> compose step, which only covers `rofl:set:<env>`.
# But `rofl:build:<env>` does `cp compose.<env>.yaml compose.yaml && oasis rofl build`
# WITHOUT running set, so a stale or hand-edited compose could still be bundled — the
# guard was bypassable by the one command whose entire job is producing the artifact.
# Both review bots caught this independently. This script is therefore called from the
# BUILD path, where it is the last gate before an ORC exists.
#
# WHAT IT CATCHES. Everything in the plaintext section is baked in as a literal, so
# these cannot be caught by any startup check inside the TEE:
#
#   PLACEHOLDERS — `ethers` does NOT reject a non-address string at construction; it
#   treats it as an ENS name and defers resolution:
#       new ethers.Contract("0xYourAIAgentAddressHere", abi, provider)
#         -> OK, target="0xYourAIAgentAddressHere"
#   so the oracle boots, looks healthy, accepts prompts, and fails asynchronously on
#   every answer while the wallet pays gas.
#
#   QUOTED VALUES — docker-compose does not strip surrounding quotes, so KEY="MAX"
#   reaches the container as the 5-character string "MAX" and an exact comparison
#   silently takes the wrong branch. sense-ai-core shipped exactly that on mainnet.
#   `mcp` is the one deliberate exception (emitted bare on purpose).
#
#   POSTGRES_HOST — the database address is a secret, because this compose is tracked in a
#   public repo. Any literal value in the plaintext block fails; it belongs above the
#   delimiter, where it is injected as ${POSTGRES_HOST:-}.
#
#   IMAGE AND CODE APART — the digest fixes which image runs, not which code it holds. The pin
#   records the commit the image was built from (`# image-built-from: <commit>`, rofl-image-source.sh),
#   and this refuses a missing, malformed or unknown record, or one whose oracle code differs from
#   HEAD, so a bundle cannot carry an image built from other oracle code than the one deployed.
#
#   CONFIG APART FROM ITS ENV FILES — the plaintext config is generated from
#   oracle/.env.oracle.<env> and oracle/.env.oracle, and a later pin rewrites the compose, so a
#   newer file time proves nothing. Each config key and value is compared with what
#   rofl-set-secrets.sh would write from those files (rofl-env-sections.sh, the reader it uses), and
#   a refusal names the key, never a value.
#
#   THE DATABASE ROLE — on a Base deployment's compose every POSTGRES_USER line must be exactly
#   `senseai_oracle`, the oracle's own role, or exactly `senseai`, the role sense-ai-core uses, with
#   ORACLE_SHARED_DB_ROLE_ACCEPTED=1 set in the shell. None, an empty value, a space or another
#   name is refused.
#
#   IMAGES BY TAG — the bundle measures this file, not the image it names, so every `image:`
#   must be pinned as <name>@sha256:<64 lower-case hex>, with no tag beside the digest: the
#   registry transport does not take both (rofl-image-refs.sh). The digest is written by
#   scripts/pin-image-digest.sh after a push; `oasis rofl build` does not resolve it.
#
# Secrets are NOT checked: they are `${VAR:-}` placeholders here by design, resolved
# at runtime from the ROFL manifest, so a missing one fails closed rather than shipping.
set -euo pipefail

COMPOSE_FILE="${1:?usage: rofl-preflight.sh <compose-file>}"
[ -f "$COMPOSE_FILE" ] || { echo "❌ Preflight: '$COMPOSE_FILE' not found."; exit 1; }

. "$(dirname "$0")/rofl-config-patterns.sh"
. "$(dirname "$0")/rofl-image-refs.sh"
. "$(dirname "$0")/rofl-image-source.sh"
. "$(dirname "$0")/rofl-env-sections.sh"
. "$(dirname "$0")/rofl-container-hardening.sh"
failures=""

# IMAGES PINNED BY DIGEST. The bundle measures this file, not the image it names, so the enclave
# identity fixes which oracle code runs only when every image is named by its content digest.
# Checked first, and on every compose file whatever its layout: the rules below read the plaintext
# block, this one reads `services:`.
# rofl_unpinned_images exits non-zero whenever it refuses, and prints why; an exit with nothing
# printed is still a refusal, so a failure in it can never read as a clean pass.
unpinned=""
if ! unpinned="$(rofl_unpinned_images "$COMPOSE_FILE")"; then
  [ -n "$unpinned" ] || unpinned=$'\037could not read the image entries'
fi
if [ -n "$unpinned" ]; then
  pin_env="$(basename "$COMPOSE_FILE" .yaml)"; pin_env="${pin_env#compose.}"
  echo "❌ Preflight: '$COMPOSE_FILE' names an image that is not pinned by digest — refusing to build an ORC bundle."
  while IFS=$'\037' read -r service why; do
    if [ -n "$service" ]; then
      echo "  ✗ service '$service' $why"
    else
      echo "  ✗ $why"
    fi
  done <<< "$unpinned"
  echo "   Every image must be <name>@sha256:<64 lower-case hex>. Push the image, then write"
  case "$pin_env" in
    *mainnet) echo "   its digest with \`bun run release:${pin_env}\` (it builds, pushes and pins a version)" ;;
    testnet|base-testnet) echo "   its digest with \`bun run image:pin:${pin_env}\` (\`image:push:${pin_env}\` runs it)" ;;
    *) echo "   its digest" ;;
  esac
  echo "   or \`bash scripts/pin-image-digest.sh $COMPOSE_FILE\`, and commit the file. No bundle was built."
  exit 1
fi

# THE IMAGE WAS BUILT FROM THE ORACLE CODE AT HEAD. The pin records the commit it was built from;
# a missing, malformed or unknown record, or other code at HEAD under the paths the image copies,
# is a refusal, so the bundle cannot name an image of older or newer oracle code.
built_from_refusal=""
if ! repo_root="$(rofl_repo_root "$COMPOSE_FILE")" || [ -z "$repo_root" ]; then
  built_from_refusal="'$COMPOSE_FILE' is not in a git repository, so its '$ROFL_BUILT_FROM_PREFIX' record cannot be checked"
elif ! built_from="$(rofl_built_from_commit "$COMPOSE_FILE")"; then
  case "$built_from" in
    missing) built_from_refusal="'$COMPOSE_FILE' has no '$ROFL_BUILT_FROM_PREFIX <commit>' line recording the commit its image was built from" ;;
    different) built_from_refusal="'$COMPOSE_FILE' has '$ROFL_BUILT_FROM_PREFIX' lines naming different commits" ;;
    *) built_from_refusal="'$COMPOSE_FILE' has a malformed '$ROFL_BUILT_FROM_PREFIX' line (it must be followed by one space and 40 lower-case hex characters)" ;;
  esac
elif ! git -C "$repo_root" cat-file -e "${built_from}^{commit}" 2> /dev/null; then
  built_from_refusal="its '$ROFL_BUILT_FROM_PREFIX $built_from' record names something that is not a commit in this repository"
else
  diff_status=0
  git -C "$repo_root" diff --quiet "$built_from" HEAD -- "${ROFL_IMAGE_SOURCE_PATHS[@]}" 2> /dev/null || diff_status=$?
  if [ "$diff_status" -eq 1 ]; then
    built_from_refusal="the pinned image was built from other oracle code: ${ROFL_IMAGE_SOURCE_PATHS[*]} differ between its '$ROFL_BUILT_FROM_PREFIX $built_from' record and HEAD"
  elif [ "$diff_status" -ne 0 ]; then
    built_from_refusal="the oracle code at its '$ROFL_BUILT_FROM_PREFIX $built_from' record could not be compared with HEAD"
  fi
fi
if [ -n "$built_from_refusal" ]; then
  image_env="$(basename "$COMPOSE_FILE" .yaml)"; image_env="${image_env#compose.}"
  echo "❌ Preflight: $built_from_refusal — refusing to build an ORC bundle."
  case "$image_env" in
    *mainnet) echo "   Build, push and pin the image for this code with \`bun run release:${image_env}\`," ;;
    testnet|base-testnet) echo "   Build, push and pin the image for this code with \`bun run image:build:${image_env} && bun run image:push:${image_env}\`," ;;
    *) echo "   Build and push the image for this code, then run \`bash scripts/pin-image-digest.sh $COMPOSE_FILE\`," ;;
  esac
  echo "   then commit the compose file. No bundle was built."
  exit 1
fi

# THE ORACLE RUNS HARDENED. The image's own user is `node`; its entrypoint starts as root only to
# reach the key service socket and drops to `node` for good. The compose file starts it as root
# (`user: "0:0"`), must not bypass it (`entrypoint:`), and must keep root's reach small before the
# drop: every capability dropped but the four the entrypoint uses, no new privileges, a read-only
# root filesystem, nothing of the machine mounted but the socket, no key outside the rule's
# allow-list, and no service but the oracle's image (the only one whose entrypoint drops root).
# The file is read as YAML (scripts/lib/composeHardening.js). The recorded root
# fallback is allowed and named on the ✅ line. A file the rule cannot read is a refusal, never a pass.
hardening=""
if ! hardening="$(rofl_hardening_refusals "$COMPOSE_FILE")"; then
  hardening=$'\037could not read the services and their settings'
fi
if [ -n "$hardening" ]; then
  echo "❌ Preflight: '$COMPOSE_FILE' does not run the oracle as the image's entrypoint expects — refusing to build an ORC bundle."
  while IFS=$'\037' read -r service why; do
    if [ -n "$service" ]; then
      echo "  ✗ service '$service' $why"
    else
      echo "  ✗ $why"
    fi
  done <<< "$hardening"
  echo "   Each service sets user: \"0:0\" and no entrypoint:, cap_drop [ALL], at most cap_add CHOWN, SETUID,"
  echo "   SETGID, SETPCAP, security_opt [no-new-privileges:true], read_only: true, and no key outside the"
  echo "   allow-list in scripts/lib/composeHardening.js (see the Docker section of CLAUDE.md). This file"
  echo "   is not regenerated: edit it, then commit it. No bundle was built."
  exit 1
fi
runs_as_root_note=""
if rofl_runs_as_root_fallback "$COMPOSE_FILE"; then
  runs_as_root_note=" ⚠️ The oracle runs as root: the fallback recorded in the file (# oracle-runs-as-root:)."
fi

# Scan ONLY the plaintext config block, not the whole YAML. The `- ` prefix alone also
# matches ports:, volumes: and any future service list, so a volume like
# `- /data/store?x=1:/container` would be parsed as a key/value pair and could trip the
# placeholder check or mask a real one. Bounding the scan removes that whole class.
# The compose must not PREDATE the .env it is generated from. env:parity validates the env files
# and the scan below validates this compose, but nothing tied the two together: a stale compose
# containing no placeholder or quoted value passed both guards and was baked into the ORC with
# missing or outdated config. That is the same class of bypass this gate exists to close,
# reachable through a standalone `rofl:build:*` run after an env file changed. Raised in review of
# sense-ai-core#103.
env_name="$(basename "$COMPOSE_FILE" .yaml)"; env_name="${env_name#compose.}"
env_file="$(dirname "$COMPOSE_FILE")/oracle/.env.oracle.${env_name}"
if [ ! -f "$env_file" ]; then
  # Say so rather than skipping quietly. A guard that disappears without comment is worse than
  # one that is absent: the ✅ below would then attest to a check that never ran. Not fatal,
  # because a fresh clone legitimately has no .env (they are gitignored) and the compose is
  # tracked. Anchored to the COMPOSE's directory, not the caller's cwd, so a relative or absolute
  # compose path resolves its sibling env file consistently either way.
  echo "⚠️  Preflight: '$env_file' not found — staleness check SKIPPED for '$COMPOSE_FILE'."
  staleness_skipped=1
elif [ "$env_file" -nt "$COMPOSE_FILE" ]; then
  echo "❌ Preflight: '$COMPOSE_FILE' is older than '$env_file'."
  echo "   The compose is generated FROM that file, so it is stale and would bake outdated"
  echo "   config into the bundle. Run \`bun run rofl:set:${env_name}\` first. No bundle was built."
  exit 1
fi

# The time check above cannot see a compose rewritten after the env file changed (a pin rewrites
# it), so the config itself is compared, read from the env files exactly as rofl-set-secrets.sh
# reads them. Nothing from either file is printed but key names.
generated_pairs=""
if [ "${staleness_skipped:-0}" != "1" ]; then
  base_env_file="$(dirname "$COMPOSE_FILE")/oracle/.env.oracle"
  for f in "$env_file" "$base_env_file"; do
    if [ ! -f "$f" ]; then
      echo "❌ Preflight: '$f' not found, so the config in '$COMPOSE_FILE' cannot be compared with the"
      echo "   files it is generated from. Restore it, then \`bun run rofl:set:${env_name}\`. No bundle was built."
      exit 1
    fi
    if ! grep -qF "$SPLIT_DELIMITER" "$f"; then
      echo "❌ Preflight: '$f' has no '$SPLIT_DELIMITER' line, so its config cannot be read."
      echo "   Add it, then \`bun run rofl:set:${env_name}\`. No bundle was built."
      exit 1
    fi
  done
  rofl_env_reset
  process_file "$env_file"      # env-specific wins
  process_file "$base_env_file" # base fills gaps
  while IFS= read -r generated_line; do
    if rofl_config_pair "$generated_line"; then
      generated_pairs+="E"$'\037'"${ROFL_PAIR_KEY}"$'\037'"${ROFL_PAIR_VALUE}"$'\n'
    fi
  done <<< "$(printf '%b' "$CONFIG_YAML")"
  # The secrets read with them are not needed here.
  rofl_env_reset
fi
compose_pairs=""
in_compose_env=false

in_config_block=false
config_keys_seen=""
postgres_users=()

# FAIL CLOSED if the marker is missing. Without it the bounded scan never opens, nothing is
# examined, and this script reported a clean pass — a bypass where a hand-edited or truncated
# compose sails into an ORC bundle unvalidated, which is the exact hole it exists to close.
# Verified before the fix: a compose whose only config line was `0xYourAIAgentAddressHere`
# passed with exit 0. Found by review on the sense-ai-core port of this file (#103) and applied
# to both copies so they do not diverge.
# The one marker string, matched EXACTLY. A loose substring also hits a comment such as
# `# see the ORC BUNDLE CONFIGURATION block below`, which would open the scan early over the
# secrets half, where quoted values are legitimate and deliberately unchecked. It also disagreed
# with the error message below, which quotes the full marker. -F because it is a fixed string.
ORC_MARKER='# === 📄 ORC BUNDLE CONFIGURATION (PLAINTEXT) ==='

# A whole LINE equal to the marker, not a substring anywhere in the file.
#
# History, because this has now been wrong twice. First a loose `grep -q "ORC BUNDLE
# CONFIGURATION"` matched a comment merely mentioning the phrase. Then `grep -qF` on the full
# marker still matched that text appearing INSIDE another line while the real marker line was
# absent — in both cases the scan never opened, `failures` stayed empty and the script exited 0.
# awk compares each line to the marker after trimming both ends; the loop below trims both ends
# too, which is what actually makes presence and scan-open test the same thing.
# [[:space:]], not [ \t]: POSIX includes carriage return, and the shell trim below uses
# [[:space:]] too. On a CRLF compose file awk kept the \r, so `line == m` was false for every
# line, `found` was never set, and a VALID file was rejected with "no ORC marker" — fails closed,
# but it broke the very invariant the comment above asserts.
if ! awk -v m="$ORC_MARKER" '{ line = $0; gsub(/^[[:space:]]+|[[:space:]]+$/, "", line); if (line == m) found = 1 } END { exit !found }' "$COMPOSE_FILE"; then
  echo "❌ Preflight: '$COMPOSE_FILE' has no '$ORC_MARKER' marker."
  echo "   The plaintext block cannot be located, so nothing can be validated. Regenerate the"
  echo "   compose with \`bun run rofl:set:<env>\` rather than editing it by hand."
  exit 1
fi

while IFS= read -r line; do
  trimmed="${line#"${line%%[![:space:]]*}"}"
  # Trailing whitespace too. The awk presence check trims BOTH ends, this stripped only the
  # leading end — so a marker line carrying trailing spaces (an ordinary editor artefact, and
  # precisely the hand-edited case this gate exists for) satisfied awk while never opening the
  # scan. The file was then read to EOF with `failures` empty and the script exited 0: the
  # silent pass this whole check was added to close, reintroduced by the fix for it.
  trimmed="${trimmed%"${trimmed##*[^[:space:]]}"}"
  if [[ "$trimmed" == "$ORC_MARKER" ]]; then in_config_block=true; in_compose_env=true; continue; fi
  # Explicit string test rather than `$in_config_block || continue`: that idiom only works
  # because `true`/`false` happen to be executable builtins, so any other value would be run as
  # a command. No live bug, but a trap for whoever patches this next.
  [[ "$in_config_block" == "true" ]] || continue
  # Only real assignments. `- ` alone also matches ports: and volumes:, and in_config_block is
  # never reset — so any such list appearing AFTER the environment block falls inside the scan
  # and is parsed as a key/value pair. This repo's generated composes happen to put ports: and
  # volumes: BEFORE the environment block, so it is latent here; sense-ai-core's put them after,
  # where `- "3000:3000"` really was being scanned and escaped a quoted-value report only
  # because, with no `=` in the line, `${trimmed#*=}` returns the whole string including `- `.
  # Fixed in both copies rather than only where it currently bites.
  # [[:space:]]+ not a single [[:space:]]: the glob this replaced (`- `*) still scanned
  # `-  KEY=value` with two spaces, so requiring exactly one narrowed the scan and let a
  # hand-edited double-space entry through unvalidated — in the one scenario this gate exists
  # for. Latent (generated composes use one space), fixed anyway.
  # One source of truth for the key: capture it from the SAME regex that admits the line.
  # Previously the regex accepted `-[[:space:]]+` while extraction stripped exactly `"- "`, so a
  # hand-edited `-  mcp=#` (two spaces) was admitted and then yielded key=" mcp" — bypassing the
  # mcp rule and every keyed check below it. Widening the regex without widening the extraction
  # created that gap; deriving both from one match closes the class rather than the instance.
  # The environment list ends at the next key, as rofl-set-secrets.sh reads it when it rewrites it.
  [[ "$trimmed" =~ ^[A-Za-z0-9_-]+: ]] && in_compose_env=false
  # rofl_config_pair (rofl-config-patterns.sh) is that match, and trims trailing whitespace off the
  # value, so a hand-edited `- KEY="MAX"   ` is still seen as quoted: without it, rofl_is_quoted
  # fails its `'"'*'"'` pattern because the value does not END in a quote. sense-ai-core's
  # TypeScript parseEnvFile already trimmed, so the two validators disagreed on exactly the
  # hand-edited case this gate exists for.
  rofl_config_pair "$trimmed" || continue

  key="$ROFL_PAIR_KEY"
  val="$ROFL_PAIR_VALUE"
  if [[ "$in_compose_env" == "true" ]]; then
    compose_pairs+="C"$'\037'"${key}"$'\037'"${val}"$'\n'
  fi
  # Every one is read, as written, for the database role rule after the loop. A role name is not a
  # secret, but a refusal below never prints the value either.
  [ "$key" = "POSTGRES_USER" ] && postgres_users+=("$val")

  # `mcp` is exempt from the quote and placeholder rules because bare-empty is its CORRECT
  # form — but exempting it outright also exempted it from every check, so a hand-edited compose
  # carrying `mcp=""` (the v0.3.3 TEE regression) or `mcp=#` (which broke callbacks across
  # v0.3.0-v0.3.2) passed clean. It has its own rule instead: any value at all is wrong, because
  # plugin-mcp reads this setting first and only falls back to character.settings.mcp when it is
  # falsy, so anything truthy registers ZERO MCP servers.
  if [ "$key" = "mcp" ]; then
    if [ -n "$val" ]; then
      failures+="  ✗ mcp=${val}\n      must be bare empty — any value registers ZERO MCP servers (see CLAUDE.md)\n"
    fi
    continue
  fi
  [ -z "$val" ] && continue

  [[ "$val" == '${'* ]] && continue        # runtime-injected secret

  # The database address is a secret: this compose is tracked in a public repo, so a literal
  # here publishes it. The value is not printed. An empty value and the injected
  # `${POSTGRES_HOST:-}` were passed just above, so only a non-empty literal reaches this.
  if [ "$key" = "POSTGRES_HOST" ]; then
    failures+="  ✗ POSTGRES_HOST has a literal value in the plaintext config\n      the database address is a secret — move it ABOVE the delimiter in the env file so it is injected as \${POSTGRES_HOST:-}\n"
    continue
  fi

  # Recorded for the presence assertions after the loop, and recorded HERE — after BOTH the
  # empty-value and runtime-injection guards — because the assert below claims the key is
  # present as a usable PLAINTEXT value, and neither of those shapes is one.
  #   `- POSTGRES_AGENT_DATABASE=`                    used to satisfy it; empty values genuinely
  #                                                   reach generated composes (`mcp=`, by design)
  #   `- POSTGRES_AGENT_DATABASE=${POSTGRES_…:-}`     is the SECRET section's form, injected by
  #                                                   rofl-appd at run time and EMPTY when the
  #                                                   secret is unset — the one case a reader of
  #                                                   the plaintext compose cannot verify, and the
  #                                                   one whose cost is paid inside a signed TEE
  # Delimited on BOTH sides so a substring cannot pass — `POSTGRES_AGENT_DATABASE_EXTRA` must
  # not satisfy a check for `POSTGRES_AGENT_DATABASE`.
  config_keys_seen+="|${key}|"

  if printf '%s' "$val" | grep -qE "$ROFL_PLACEHOLDER_RE"; then
    failures+="  ✗ ${key}=${val}\n      placeholder — would be baked into the bundle and fail at use time, not at boot\n"
  fi
  if rofl_is_quoted "$val"; then
    failures+="  ✗ ${key}=${val}\n      quoted — docker-compose keeps the quotes, so the container sees them in the value\n"
  fi
  # Parity with checkParity's INLINE_COMMENT. Without it the two guards disagreed on what counts
  # as unusable config, and SKIP_ENV_PARITY_CHECK=1 skips the parity half at BOTH rofl:set:* and
  # rofl:build:* — so nothing was left to catch `KEY=home # Or 'latest'`, which the bundle then
  # delivers to the container verbatim. Same narrowing as the TypeScript side: the '#' must be
  # preceded by whitespace and followed by whitespace or end-of-value, so `#DeFi` in a topic list
  # stays content rather than being read as a comment.
  if printf '%s' "$val" | grep -qE '[[:space:]]#([[:space:]]|$)'; then
    failures+="  ✗ ${key}=${val}\n      inline comment — baked in verbatim; move it to its own '#' line above the key\n"
  fi
done < "$COMPOSE_FILE"

# Every config key the env files generate, with the same value, and no other: a difference names
# the key only. A key listed twice in the compose is a difference too.
if [ "${staleness_skipped:-0}" != "1" ]; then
  config_differences="$(printf '%s%s' "$generated_pairs" "$compose_pairs" | awk -F '\037' '
    NF >= 2 {
      key = $2; val = substr($0, length($1 $2) + 3)
      keys[key] = 1
      n[$1, key]++
      v[$1, key] = val
    }
    END {
      for (key in keys) {
        if (!(("E", key) in n)) print key " is in the compose but not in the env files"
        else if (!(("C", key) in n)) print key " is in the env files but not in the compose"
        else if (n["C", key] > 1) print key " is listed more than once in the compose"
        else if (v["E", key] != v["C", key]) print key " has another value in the compose than the env files give"
      }
    }
  ' | sort)"
  if [ -n "$config_differences" ]; then
    echo "❌ Preflight: the config in '$COMPOSE_FILE' is not the one oracle/.env.oracle{,.${env_name}} generate."
    while IFS= read -r difference; do
      echo "  ✗ $difference (values not shown)"
    done <<< "$config_differences"
    echo "   The compose is generated from those files: run \`bun run rofl:set:${env_name}\`, then commit it."
    echo "   No bundle was built."
    exit 1
  fi
fi

# POSTGRES_AGENT_DATABASE must be present and non-empty in the bundled config.
#
# It is load-bearing: without it plugin-sql falls through to PGLite, whose schema is never
# created on the oracle's programmatic boot path, and the runtime dies ~30s in on
# `relation "agents" does not exist` with every service registration timing out. ADR-0001
# chose managed Postgres and rejected PGLite as brittle.
#
# validateConfig refuses to START a container without it, so this gate is not the last line
# of defence — but it is the EARLY one, and the difference matters: catching it here fails
# the build in seconds on a developer's machine, where the fix is `bun run rofl:set:<env>`.
# Catching it at startup means discovering it from inside a TEE after an ORC has been built,
# signed and deployed.
#
# Deliberately NARROWER than validateConfig, which also accepts a POSTGRES_URL naming the
# database directly. That legacy path is a runtime one: the url arrives as an injected secret,
# so it is invisible to a check that reads the plaintext compose, and accepting it here would
# mean accepting its ABSENCE too. ORC bundles must carry POSTGRES_AGENT_DATABASE as plaintext.
# The two gates therefore disagree by design, and this is the note that says so — without it,
# a developer who takes the legacy path sees the runtime validator pass and this one fail with
# no way to tell which is wrong.
#
# The case this actually catches is a compose that was never regenerated since Postgres was
# added to the env files — `compose.testnet.yaml` and `compose.mainnet.yaml` were both in
# exactly that state when this check was written, carrying no POSTGRES_* keys at all while
# their base-* siblings had the full block.
if ! printf '%s' "$config_keys_seen" | grep -q '|POSTGRES_AGENT_DATABASE|'; then
  failures+="  ✗ POSTGRES_AGENT_DATABASE is absent from the plaintext config\n      the oracle cannot run without a Postgres agent database — plugin-sql would fall\n      through to PGLite and die on \`relation \"agents\" does not exist\`\n"
fi

# THE ORACLE CONNECTS WITH ITS OWN DATABASE ROLE. sense-ai-core connects as `senseai`; the oracle
# as `senseai_oracle`, which owns the oracle's agent database and holds only the grants it uses in
# the shared one, so the two services do not share one password. On a Base deployment's compose
# every POSTGRES_USER line is checked as written (a second line cannot hide the first, and a space
# is refused, not trimmed, since the oracle would connect with it): each must be senseai_oracle, or
# senseai when the operator sets ORACLE_SHARED_DB_ROLE_ACCEPTED=1 in the shell for this run (going
# back to the shared role on purpose), which prints one warning line. None at all is refused too.
# Only the Base deployments are checked: other composes run where there is no separate role (see
# the runbook's "Database roles").
case "$env_name" in
  base-testnet|base-mainnet)
    role_fix="set POSTGRES_USER=senseai_oracle below the delimiter (see \"Database roles\" in docs/BASE_TESTNET_DEPLOY_RUNBOOK.md)"
    if [ "${#postgres_users[@]}" -eq 0 ]; then
      failures+="  ✗ POSTGRES_USER is absent from the plaintext config\n      the oracle connects as its own role, senseai_oracle: ${role_fix}\n"
    fi
    shared_role_accepted=0
    for postgres_user in "${postgres_users[@]+"${postgres_users[@]}"}"; do
      if [[ "$postgres_user" =~ [[:space:]] ]]; then
        failures+="  ✗ POSTGRES_USER has a space in it (value not shown)\n      the compose keeps it and the oracle would connect with it: remove the space\n"
      elif [ "$postgres_user" = "senseai_oracle" ]; then
        :
      elif [ "$postgres_user" = "senseai" ]; then
        if [ "${ORACLE_SHARED_DB_ROLE_ACCEPTED:-}" = "1" ]; then
          shared_role_accepted=1
        else
          failures+="  ✗ POSTGRES_USER=senseai\n      the role sense-ai-core uses: the oracle connects as its own role, senseai_oracle\n      ${role_fix}, or, to use the shared role on purpose, run this with ORACLE_SHARED_DB_ROLE_ACCEPTED=1\n"
        fi
      else
        failures+="  ✗ POSTGRES_USER is not senseai_oracle (value not shown)\n      ${role_fix}\n"
      fi
    done
    if [ "$shared_role_accepted" -eq 1 ]; then
      echo "⚠️  Preflight: POSTGRES_USER is the role sense-ai-core uses (senseai), accepted by ORACLE_SHARED_DB_ROLE_ACCEPTED=1; the oracle's own role is senseai_oracle."
    fi
    ;;
esac

if [ -n "$failures" ]; then
  echo ""
  echo "❌ Preflight failed for '$COMPOSE_FILE' — refusing to build an ORC bundle."
  printf '%b' "$failures"
  echo "   These come from oracle/.env.oracle.${env_name} (NOT this file — it is regenerated)."
  echo "   Fix them there, then \`bun run rofl:set:${env_name}\`. No bundle was built."
  exit 1
fi
# The ✅ carries the caveat rather than leaving it to a ⚠️ several lines up: in CI output the
# success line is what gets read, so an unconditional ✅ made a run where the staleness guard
# never executed look fully verified.
if [ "${staleness_skipped:-0}" = "1" ]; then
  echo "✅ Preflight: '$COMPOSE_FILE' names every image by digest, built from the oracle code at HEAD, and has no placeholder, quoted or inline-comment values (⚠️ staleness check skipped, and the config not compared with its env files — env file absent).${runs_as_root_note}"
else
  echo "✅ Preflight: '$COMPOSE_FILE' names every image by digest, built from the oracle code at HEAD, has the config its env files generate, and has no placeholder, quoted or inline-comment values.${runs_as_root_note}"
fi
