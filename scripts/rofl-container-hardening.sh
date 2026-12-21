# shellcheck shell=bash
# How every service in a deployment compose file must run. Sourced by rofl-preflight.sh, which
# refuses to bundle a file that breaks it, and run on each tracked compose file by
# oracle/test/roflPreflight.test.js.
#
# The rule itself is scripts/lib/composeHardening.js, which reads the file as YAML (js-yaml, a
# dependency of the repository root), allows one service only, running the oracle's image, and
# holds it to an allow-list of keys with exact values: `user: "0:0"` and no `entrypoint:` (the
# image's own user is `node`; its entrypoint starts as root only to reach the key service socket
# and drops to `node`), `cap_drop: [ALL]`, at most
# CHOWN, SETUID, SETGID and SETPCAP added back, `security_opt: [no-new-privileges:true]`,
# `read_only: true`, no volume but the socket, tmpfs only at /tmp and /app/oracle/.eliza as `rw,noexec,nosuid,nodev,mode=1777`, and no
# other key (`privileged`, `pid`, `network_mode`, `devices`, `extends`, `<<`, ... are refused).
# The recorded root fallback (`# oracle-runs-as-root: <reason>`) is held to exactly
# `user: "0:0"`, `entrypoint: ["node", "src/index.js"]` and no `cap_add`. Its header says the rest.

ROFL_HARDENING_RULE="$(dirname "${BASH_SOURCE[0]}")/lib/composeHardening.js"

# Prints one refusal per line, `<service>\037<why>` (the service is empty for one about the whole
# file), for every way the compose file breaks the rule; prints nothing when it passes. Fails when
# the file or the YAML reader cannot be loaded.
rofl_hardening_refusals() {
  [ -r "$1" ] || return 1
  node "$ROFL_HARDENING_RULE" refusals "$1"
}

# Exits 0 when the compose file records the root fallback.
rofl_runs_as_root_fallback() {
  node "$ROFL_HARDENING_RULE" fallback "$1"
}
