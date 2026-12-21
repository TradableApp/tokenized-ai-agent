# shellcheck shell=bash
# shellcheck disable=SC2034 # the globals set here are read by the scripts that source this file
# How an oracle env file is read into the compose `environment:` block. Sourced by
# rofl-set-secrets.sh, which writes the block, and rofl-preflight.sh, which compares a compose's
# plaintext config with what these files would write, so the two read the files the same way.
#
# Each env file is split by the delimiter into a 🔒 SECRETS section (pushed on-chain, injected as
# ${KEY:-}) and a 📄 CONFIG section (written as a literal). Files are read env-specific first,
# then the base file; each key is taken once, the first time it is seen in either section.
#
# Call rofl_env_reset, then process_file on each file in order. The results are in the globals
# rofl_env_reset sets: CONFIG_YAML holds the config lines as rofl-set-secrets.sh writes them,
# printed with `printf '%b'`.

SPLIT_DELIMITER="=== 📄 ORC BUNDLE CONFIGURATION (PLAINTEXT) ==="

# --- Cloud-SQL ownership (mirrors sense-ai-core) ---
is_init_managed_key() { case "$1" in POSTGRES_CLIENT_CERT|POSTGRES_CLIENT_KEY) return 0;; *) return 1;; esac; }
is_sm_managed_key()   { case "$1" in POSTGRES_PASSWORD|POSTGRES_SERVER_CA_CERT) return 0;; *) return 1;; esac; }
is_externally_managed_key() { is_init_managed_key "$1" || is_sm_managed_key "$1"; }

# The Secret Manager secret each Secret Manager managed key is read from, by rofl-set-secrets.sh:
# sm_secret_name_for_key <key> [<postgres user>]. The password is the one of the role the env file
# names in POSTGRES_USER (below the delimiter): the oracle's own role `senseai_oracle` has its own
# secret, and the role sense-ai-core uses, `senseai`, its secret (the way back to the shared role
# is then a setting). Any other role, or none, names no secret and fails, so a run stops rather
# than push a password for another role. The server CA is the instance's, the same for every role.
# Here rather than in rofl-set-secrets.sh so it can be tested on its own.
ROFL_ORACLE_DB_ROLE="senseai_oracle"
ROFL_SHARED_DB_ROLE="senseai"
sm_secret_name_for_key() {
  case "$1" in
    POSTGRES_PASSWORD)
      case "${2:-}" in
        "$ROFL_ORACLE_DB_ROLE") echo "SENSE_AI_ORACLE_SQL_PASSWORD" ;;
        "$ROFL_SHARED_DB_ROLE") echo "SENSE_AI_APP_SQL_PASSWORD" ;;
        *) echo ""; return 1 ;;
      esac
      ;;
    POSTGRES_SERVER_CA_CERT) echo "SENSE_AI_APP_SQL_SERVER_CA_CERT" ;;
    *) echo "" ;;
  esac
}

# Warn (don't fail) if a CONFIG-section value looks like it embeds a credential —
# it would otherwise be baked into the ORC as plaintext instead of a secret.
looks_like_embedded_secret() {
  echo "$1" | grep -Eiq 'alchemy\.com/v2/[A-Za-z0-9_-]{8,}|infura\.io/v3/[A-Za-z0-9]|quiknode|[?&](api[_-]?key|apikey|access[_-]?token)='
}

rofl_env_reset() {
  SECRETS_YAML=""   # 🔒 section body (compose)
  CONFIG_YAML=""    # 📄 section body (compose)
  SECRETS_LIST=""   # KEY__SEP__VALUE lines to push on-chain
  SEEN_KEYS=""      # |KEY| dedup registry (env-specific wins)
  KEEP_KEYS=""      # |KEY| the secrets that SHOULD stay on-chain (for orphan purge)
  POSTGRES_HOST_IN_CONFIG=""  # env file that sets POSTGRES_HOST below the delimiter (refused)
  POSTGRES_HOST_VALUE=""      # the POSTGRES_HOST secret, compared by value, never printed
  DATABASE_URL_IN_CONFIG=""   # "KEY in FILE" lines: a postgres address below the delimiter (refused)
  MALFORMED_KEYS=""           # "LINE SECTION in FILE" lines: a key that is not upper-case snake case (refused)
  HAS_DATABASE_CONFIG=0       # a non-empty POSTGRES_* setting below the delimiter
  POSTGRES_USER_VALUE=""      # POSTGRES_USER below the delimiter as written (a role name, not a secret)
}

is_seen()  { case "$SEEN_KEYS" in *"|$1|"*) return 0;; *) return 1;; esac; }
mark_seen(){ SEEN_KEYS="${SEEN_KEYS}|$1|"; }
is_kept()  { case "$KEEP_KEYS" in *"|$1|"*) return 0;; *) return 1;; esac; }
keep_key() { KEEP_KEYS="${KEEP_KEYS}|$1|"; }

process_file() {
  local file="$1" is_config=0 line key remainder value lineno=0
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    # delimiter → switch to config section (no compose output; banners added once, later)
    if [[ "$line" == *"$SPLIT_DELIMITER"* ]]; then is_config=1; continue; fi
    # drop comments / blanks (compose is a clean generated artifact)
    [[ "$line" == "#"* ]] && continue
    [ -z "$(echo "$line" | tr -d '[:space:]')" ] && continue
    [[ "$line" != *"="* ]] && continue

    key=$(echo "$line" | cut -d= -f1 | tr -d '[:space:]')
    remainder=$(echo "$line" | cut -d= -f2- | sed 's/[[:space:]]*$//')
    # A key compose and the oracle would read as something else (`export KEY=`, `key=`) is
    # refused: its value would land in the compose under a name nothing checks. It is named by
    # its line number, never by its text: a wrapped value's continuation line holds "=" too,
    # and what reads as its key is part of a secret. `mcp` is lower-case on purpose (see the
    # preflight in rofl-set-secrets.sh).
    if [ "$key" != "mcp" ] && ! [[ "$key" =~ ^[A-Z_][A-Z0-9_]*$ ]]; then
      if [ "$is_config" -eq 0 ]; then MALFORMED_KEYS+="${lineno} above in ${file}\n"
      else MALFORMED_KEYS+="${lineno} below in ${file}\n"; fi
      continue
    fi
    is_seen "$key" && continue
    mark_seen "$key"

    if [ "$is_config" -eq 0 ]; then
      # 🔒 SECRETS SECTION
      if is_externally_managed_key "$key"; then
        SECRETS_YAML+="      - $key=\${$key:-}\n"      # inject, don't push
        keep_key "$key"                                # PART 3 / init own the value
        continue
      fi
      # Secret values are treated as OPAQUE: trailing whitespace is trimmed and
      # nothing else. We deliberately do NOT strip inline comments here — any such
      # rule (`#…`, or even ` #…`) can truncate a legitimate secret that contains
      # that byte sequence, pushing a corrupted credential on-chain that fails as an
      # opaque auth error inside the TEE. Inline comments are therefore UNSUPPORTED
      # in the 🔒 section (see the header note in rofl-set-secrets.sh); put them on their own `#` line.
      value=$(echo "$remainder" | sed 's/[[:space:]]*$//')
      # SECRETS_LIST is a newline-delimited KEY__SEP__VALUE string, so a value
      # containing a newline would split into bogus entries: the real secret gets
      # truncated at the first line AND a phantom secret named after the second line is
      # pushed. Multi-line material (PEMs) belongs in Secret Manager / rofl-init, which
      # never routes through here, so treat a newline as an operator error.
      # NOTE: must be $'\n', not "$(printf '\n')" — command substitution strips trailing
      # newlines, yielding an EMPTY pattern that matches every value and would reject
      # every secret.
      case "$value" in
      *$'\n'*)
        echo "❌ Secret '$key' contains a newline. Multi-line values must come from"
        echo "   Secret Manager (PART 3) or rofl-init-cloud-sql.sh, not the .env file."
        exit 1
        ;;
      esac
      [ "$key" = "POSTGRES_HOST" ] && POSTGRES_HOST_VALUE="$value"
      SECRETS_LIST+="${key}__SEP__${value}"$'\n'        # push (or purge if blank)
      if [ -n "$value" ]; then
        SECRETS_YAML+="      - $key=\${$key:-}\n"
        keep_key "$key"                                 # non-blank ⇒ stays on-chain
      fi
    else
      # 📄 CONFIG SECTION (plaintext literal)
      if [ "$key" = "mcp" ]; then
        value=$(echo "$remainder" | sed -E 's/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/')
        CONFIG_YAML+="      - mcp=$value\n"
      elif [ "$key" = "POSTGRES_HOST" ] && [ -n "$remainder" ]; then
        # The database address is a secret: the compose this block lands in is tracked in a
        # public repo. Not emitted; the preflight in rofl-set-secrets.sh refuses the run, naming
        # only the file.
        POSTGRES_HOST_IN_CONFIG="$file"
      elif [ -n "$remainder" ] && { [ "$key" = "POSTGRES_URL" ] ||
        [[ "$remainder" =~ ^[\"\']?[Pp][Oo][Ss][Tt][Gg][Rr][Ee][Ss]([Qq][Ll])?:// ]]; }; then
        # A database address holds the host. Not emitted; refused there, by name.
        DATABASE_URL_IN_CONFIG+="${key} in ${file}\n"
      elif [ -n "$remainder" ]; then
        [[ "$key" == POSTGRES_* ]] && HAS_DATABASE_CONFIG=1
        # Kept as written (only the trailing space every value loses): the compose line keeps a
        # space after "=" and the oracle would connect with it, so a space is refused, not trimmed.
        [ "$key" = "POSTGRES_USER" ] && POSTGRES_USER_VALUE="$remainder"
        looks_like_embedded_secret "$remainder" && \
          echo "  ⚠️  '$key' is in the CONFIG section but its value looks like it embeds a credential — move it ABOVE the delimiter."
        CONFIG_YAML+="      - $key=$remainder\n"
      fi
    fi
  done < "$file"
}
