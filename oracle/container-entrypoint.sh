#!/bin/sh
# The oracle image's entrypoint. It starts as root for one reason: the ROFL key service socket
# (/run/rofl-appd.sock, bind-mounted from the machine) belongs to root, and the oracle's own user
# (node) is refused on it (connect EACCES). So it makes the socket reachable by that user, then
# drops to that user for good and runs the command (the image's CMD, `node src/index.js`).
#
# What it does to the socket, read from the socket at start and never assumed:
#   - the oracle's user owns it with write, or anyone may write it: nothing;
#   - its group (not root's) may write it: the oracle joins that group, nothing changes on it;
#   - otherwise: its group becomes the oracle's group and gains write. The socket is the
#     machine's own file (a bind mount shares it), so this is seen outside the container too; the
#     service behind it runs as its owner, root, and is not affected.
# Connecting to a unix socket needs write permission on it, and nothing else.
# A path that is absent (localnet, a stack with no ROFL), a symbolic link or not a socket is left
# alone, and the oracle still runs as its own user.
#
# The drop (setpriv, from util-linux, in the Debian base image): real, effective and saved user
# and group ids, supplementary groups set, every capability removed from the inheritable, ambient
# and bounding sets (the permitted and effective sets are emptied by the exec as a non-root
# user), and no_new_privs set, so no setuid file or file capability can give any of it back. The
# same drop is first run on this script in its check mode, which reads the kernel's view of the
# dropped process (/proc/self/status) and fails unless every id is the oracle's, every
# capability set is empty and no_new_privs is on; only then is the oracle started. A failure at
# any step exits non-zero with one line on stderr: the oracle is never run as root instead.
#
# Started as another user than root (a compose file that sets `user:`), it runs the command as
# it is. One line on stdout says which way was taken; it carries ids, a mode and the socket's
# path, nothing else.
#
# The line also gives the capability bounding set and no_new_privs the engine started this script
# with, before the drop: on a machine, that is what shows the compose file's cap_drop, cap_add and
# no-new-privileges were honoured (the probe shows only the state after the drop).
#
# ROFL_APPD_SOCKET, ENTRYPOINT_PROC_STATUS and ENTRYPOINT_START_STATUS are for the tests (oracle/test/containerEntrypoint.test.js);
# a deployment sets neither.
set -eu

ORACLE_USER=node
SOCKET="${ROFL_APPD_SOCKET:-/run/rofl-appd.sock}"
PROC_STATUS="${ENTRYPOINT_PROC_STATUS:-/proc/self/status}"
START_STATUS="${ENTRYPOINT_START_STATUS:-/proc/self/status}"

fail() {
  printf '[entrypoint] %s\n' "$*" >&2
  exit 1
}

# Check mode: run through the drop, as the oracle's user. Exits 0 only when the process is that
# user and group by every id, holds no capability in any set, and cannot gain privileges.
if [ "${1:-}" = "--check-dropped" ]; then
  [ "$#" -eq 3 ] || fail "check mode needs the uid and gid"
  awk -v u="$2" -v g="$3" '
    $1 == "Uid:" { for (i = 2; i <= 5; i++) if ($i != u) bad = bad " uid" ; ids++ }
    $1 == "Gid:" { for (i = 2; i <= 5; i++) if ($i != g) bad = bad " gid" ; ids++ }
    $1 ~ /^Cap(Inh|Prm|Eff|Bnd|Amb):$/ { caps++; if ($2 !~ /^0+$/) bad = bad " " substr($1, 1, length($1) - 1) }
    $1 == "NoNewPrivs:" { nnp = $2 }
    END {
      if (ids != 2) bad = bad " ids-unread"
      if (caps != 5) bad = bad " capabilities-unread"
      if (nnp != "1") bad = bad " no_new_privs"
      if (bad != "") { print "the dropped process still has:" bad; exit 1 }
    }
  ' "$PROC_STATUS" >&2
  exit 0
fi

[ "$#" -gt 0 ] || fail "no command to run"

if [ "$(id -u)" != 0 ]; then
  exec "$@"
fi

uid="$(id -u "$ORACLE_USER")" || fail "no user '$ORACLE_USER' in the image; not started"
gid="$(id -g "$ORACLE_USER")" || fail "no group for '$ORACLE_USER' in the image; not started"
home="$(getent passwd "$ORACLE_USER" | cut -d: -f6)"
[ -n "$home" ] || home=/

started="$(awk '$1 == "CapBnd:" { b = $2 } $1 == "NoNewPrivs:" { n = $2 } END { printf "%s and no_new_privs %s", (b == "" ? "unread" : b), (n == "" ? "unread" : n) }' "$START_STATUS" 2> /dev/null)" ||
  started="unread"

groups_flag=--clear-groups
if [ -L "$SOCKET" ]; then
  done_line="key service socket $SOCKET is a symbolic link; left alone"
elif [ -S "$SOCKET" ]; then
  # Owner, group and mode in octal, as numbers only.
  stat_out="$(stat -c '%u %g %a' "$SOCKET")" || fail "could not read the key service socket's owner and mode; not started"
  read -r s_uid s_gid s_mode <<EOF
$stat_out
EOF
  case "$s_uid$s_gid$s_mode" in
    *[!0-9]* | "") fail "could not read the key service socket's owner and mode; not started" ;;
  esac
  mode=$((0$s_mode))
  was="owner $s_uid group $s_gid mode $(printf '%04o' "$mode")"
  if [ "$s_uid" = "$uid" ] && [ $((mode & 0200)) -ne 0 ]; then
    done_line="key service socket $SOCKET ($was) is the oracle user's; nothing changed"
  elif [ $((mode & 0002)) -ne 0 ]; then
    done_line="key service socket $SOCKET ($was) is writable by all; nothing changed"
  elif [ "$s_gid" = "$gid" ] && [ $((mode & 0020)) -ne 0 ]; then
    done_line="key service socket $SOCKET ($was) is writable by the oracle's group; nothing changed"
  elif [ "$s_gid" != 0 ] && [ $((mode & 0020)) -ne 0 ]; then
    groups_flag="--groups=$s_gid"
    done_line="key service socket $SOCKET ($was): its group can write it; joining group $s_gid, nothing changed on the socket"
  else
    chgrp "$gid" "$SOCKET" || fail "could not give the key service socket the oracle's group; not started"
    chmod g+w "$SOCKET" || fail "could not give the key service socket group write; not started"
    done_line="key service socket $SOCKET ($was): group set to $gid and group write added, mode now $(printf '%04o' $((mode | 0020)))"
  fi
elif [ -e "$SOCKET" ]; then
  done_line="key service socket $SOCKET is not a socket; left alone"
else
  done_line="key service socket $SOCKET absent; nothing to change"
fi

# The probe: the same drop, run on this script's check mode.
if ! probe="$(setpriv --reuid="$uid" --regid="$gid" "$groups_flag" \
  --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
  -- "$0" --check-dropped "$uid" "$gid" 2>&1)"; then
  fail "could not drop to uid $uid gid $gid: ${probe:-no reason given}; the oracle is not started"
fi

printf '[entrypoint] %s; started with capability bounding set %s; running as uid %s gid %s with no capabilities and no_new_privs\n' "$done_line" "$started" "$uid" "$gid"

HOME="$home"
export HOME
exec setpriv --reuid="$uid" --regid="$gid" "$groups_flag" \
  --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
  -- "$@"
