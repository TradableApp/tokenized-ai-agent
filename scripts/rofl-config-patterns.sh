# Shared config-validation patterns. Sourced by BOTH rofl-set-secrets.sh (which guards
# the .env -> compose step) and rofl-preflight.sh (which guards compose -> ORC bundle).
#
# They live here because the two scripts guard different pipeline stages but must agree
# on what "unusable config" means. Duplicating the regex meant the next person adding a
# pattern would update one and not the other — flagged in review of the PR that
# introduced the second copy.
#
# PLACEHOLDER: `ethers` does NOT reject a non-address string at construction; it treats
# it as an ENS name and defers resolution, so a placeholder boots healthy and fails
# asynchronously on every answer while the wallet pays gas.
ROFL_PLACEHOLDER_RE='0x[Yy]our|your_.*_here|YourAddressHere|ChangeMe|CHANGEME|<[a-z_]*>'

# Quoted values: docker-compose does not strip surrounding quotes, so KEY="MAX" reaches
# the container as the 5-character string "MAX" and an exact comparison takes the wrong
# branch. `mcp` is the one deliberate exception — emitted bare on purpose.
rofl_is_quoted() {
  case "$1" in
    '"'*'"'|"'"*"'") return 0 ;;
    *) return 1 ;;
  esac
}

# One line of a compose `environment:` list read as an assignment, `- KEY=value`: both ends of the
# line trimmed, the key captured from the same match that admits the line, and the value everything
# after the first `=`. Sets ROFL_PAIR_KEY and ROFL_PAIR_VALUE and returns 0; returns 1 for any other
# line. rofl-preflight.sh reads the compose's lines and the lines rofl-set-secrets.sh would write
# through this one function, so the two are compared as the same text.
# shellcheck disable=SC2034 # read by the caller
rofl_config_pair() {
  local trimmed="${1#"${1%%[![:space:]]*}"}"
  trimmed="${trimmed%"${trimmed##*[^[:space:]]}"}"
  [[ "$trimmed" =~ ^-[[:space:]]+([A-Za-z_][A-Za-z0-9_]*)= ]] || return 1
  ROFL_PAIR_KEY="${BASH_REMATCH[1]}"
  ROFL_PAIR_VALUE="${trimmed#*=}"
}

# A config value described by its shape only, for a refusal: its length, never its text. A value
# below the delimiter can hold the database host or a credential put on the wrong side.
rofl_value_shape() {
  printf '(value not shown, %s characters)' "${#1}"
}
