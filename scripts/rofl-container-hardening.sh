# shellcheck shell=bash
# How every service in a deployment compose file must run. Sourced by rofl-preflight.sh, which
# refuses to bundle a file that breaks it, and run on each tracked compose file by
# oracle/test/roflPreflight.test.js.
#
# The image's entrypoint (oracle/container-entrypoint.sh) starts as root only to let the
# oracle's own user reach the ROFL key service socket, then drops to that user with no capability
# and no new privileges. So a service:
#   - sets no `user:` and no `entrypoint:` (either would bypass the drop, or start it as a user
#     that cannot open the socket);
#   - drops every capability (`cap_drop: [ALL]`) and adds back at most CHOWN, SETUID, SETGID and
#     SETPCAP, the ones the entrypoint uses before the drop;
#   - sets `security_opt: [no-new-privileges:true]`, `read_only: true`, and is not privileged.
#
# The agreed fallback, should the drop not work on the machine: the service runs as root with the
# flags only. It is a compose-only change, recorded in the file itself on a line
#     # oracle-runs-as-root: <reason>
# under the service; with it, `user:` and `entrypoint:` are allowed and no capability may be
# added back (root needs none of the four for the oracle's own work).
#
# Read line by line, in the shapes the tracked files use: keys at four spaces under a service at
# two, lists as `- item` lines below the key or as a flow list `[a, b]` on its line.

ROFL_HARDENING_CAPS_ALLOWED="CHOWN SETUID SETGID SETPCAP"
ROFL_ROOT_FALLBACK_PREFIX="# oracle-runs-as-root:"

# Prints, for one file, a line per service and setting: service, kind (`K` a scalar key, `I` an
# item of a list key, `F` the fallback record with a reason) and the key and value, separated by
# the unit separator. Quotes around values and items are removed.
rofl_hardening_entries() {
  awk -v fallback="$ROFL_ROOT_FALLBACK_PREFIX" '
    function unq(s) {
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", s)
      if (s ~ /^".*"$/ || s ~ /^\047.*\047$/) s = substr(s, 2, length(s) - 2)
      return s
    }
    { sub(/\r$/, "") }
    /^  [A-Za-z0-9_.-]+:[[:space:]]*$/ && in_services { service = $0; gsub(/[ :]/, "", service); key = ""; next }
    /^[A-Za-z]/ { in_services = ($0 ~ /^services:[[:space:]]*$/); service = ""; key = ""; next }
    service == "" { next }
    {
      line = $0; trimmed = line; gsub(/^[[:space:]]+|[[:space:]]+$/, "", trimmed)
      if (index(trimmed, fallback) == 1) {
        reason = substr(trimmed, length(fallback) + 1); gsub(/^[[:space:]]+/, "", reason)
        if (reason != "") printf "%s\037F\037\037\n", service
        next
      }
    }
    /^    [A-Za-z0-9_]+:/ {
      key = $0; sub(/^    /, "", key); value = key
      sub(/:.*/, "", key); sub(/^[^:]*:/, "", value); sub(/[[:space:]]+#.*$/, "", value)
      value = unq(value)
      if (value ~ /^\[.*\]$/) {
        n = split(substr(value, 2, length(value) - 2), items, ",")
        for (i = 1; i <= n; i++) if (unq(items[i]) != "") printf "%s\037I\037%s\037%s\n", service, key, unq(items[i])
      } else {
        printf "%s\037K\037%s\037%s\n", service, key, value
      }
      next
    }
    /^     +- / && key != "" {
      item = $0; sub(/^ +- /, "", item); sub(/[[:space:]]+#.*$/, "", item)
      printf "%s\037I\037%s\037%s\n", service, key, unq(item)
      next
    }
    /^    [^ #]/ { key = "" }
  ' "$1"
}

# Prints one refusal per line, `<service>\037<why>`, for every service in the compose file that
# does not run as described above; prints nothing when all do. Fails when the file cannot be read.
rofl_hardening_refusals() {
  local entries service kind key value
  [ -r "$1" ] || return 1
  entries="$(rofl_hardening_entries "$1")" || return 1
  local services
  services="$(printf '%s\n' "$entries" | awk -F '\037' 'NF && !seen[$1]++ { print $1 }')"
  local svc fallback has_drop_all nnp read_only privileged has_user has_entrypoint added
  while IFS= read -r svc; do
    [ -n "$svc" ] || continue
    fallback=0 has_drop_all=0 nnp=0 read_only=0 privileged=0 has_user=0 has_entrypoint=0 added=""
    while IFS=$'\037' read -r service kind key value; do
      [ "$service" = "$svc" ] || continue
      case "$kind:$key" in
        F:) fallback=1 ;;
        K:user) has_user=1 ;;
        K:entrypoint | I:entrypoint) has_entrypoint=1 ;;
        I:cap_drop) [ "$value" = ALL ] && has_drop_all=1 ;;
        I:cap_add) added+="${value} " ;;
        I:security_opt)
          case "$value" in
            no-new-privileges | no-new-privileges:true | no-new-privileges=true) nnp=1 ;;
          esac
          ;;
        K:read_only) [ "$value" = true ] && read_only=1 ;;
        K:privileged) [ "$value" = true ] && privileged=1 ;;
      esac
    done <<< "$entries"

    if [ "$fallback" = 0 ]; then
      [ "$has_user" = 0 ] || printf '%s\037sets user: — the image'"'"'s entrypoint starts as root to reach the key service socket and drops to the oracle'"'"'s user itself\n' "$svc"
      [ "$has_entrypoint" = 0 ] || printf '%s\037sets entrypoint: — it would bypass the image'"'"'s entrypoint, which drops root before the oracle starts\n' "$svc"
      local cap
      for cap in $added; do
        case " $ROFL_HARDENING_CAPS_ALLOWED " in
          *" $cap "*) ;;
          *) printf '%s\037adds back %s in cap_add — only %s are allowed (the entrypoint'"'"'s needs before the drop)\n' "$svc" "$cap" "${ROFL_HARDENING_CAPS_ALLOWED// /, }" ;;
        esac
      done
    elif [ -n "$added" ]; then
      printf '%s\037runs as root (the recorded fallback) and adds back %sin cap_add — the fallback adds none\n' "$svc" "$added"
    fi
    [ "$has_drop_all" = 1 ] || printf '%s\037does not drop every capability — cap_drop must list ALL\n' "$svc"
    [ "$nnp" = 1 ] || printf '%s\037does not set security_opt no-new-privileges:true\n' "$svc"
    [ "$read_only" = 1 ] || printf '%s\037does not set read_only: true — the root filesystem must be read-only\n' "$svc"
    [ "$privileged" = 0 ] || printf '%s\037is privileged — privileged: true gives the container every capability and device\n' "$svc"
  done <<< "$services"
}

# Exits 0 when the compose file records the root fallback for any service.
rofl_runs_as_root_fallback() {
  rofl_hardening_entries "$1" | awk -F '\037' '$2 == "F" { found = 1 } END { exit !found }'
}
