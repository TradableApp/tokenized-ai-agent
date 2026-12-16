#!/bin/sh
# The oracle image's entrypoint. The image's own user is node; the ROFL compose files start this
# script as root (user: "0:0") for one reason: the ROFL key service socket (/run/rofl-appd.sock,
# bind-mounted from the machine) belongs to root, and node is refused on it (connect EACCES). So
# it makes the socket reachable by node, then drops to node for good and runs the command (the
# image's CMD, `node src/index.js`).
#
# What it does to the socket, read from the socket at start and never assumed:
#   - node owns it with write, or anyone may write it: nothing;
#   - its group is an ordinary group (gid 1000 to 59999, Debian's range for them) that may write
#     it: node joins that group, nothing changes on it. A system group (below 1000) or nogroup is
#     never joined, so node gains no access to the image's files such a group owns;
#   - otherwise: its group becomes node's group and gains write. The socket is the machine's own
#     file (a bind mount shares it), so this is seen outside the container too; the service behind
#     it runs as its owner, root, and is not affected.
# Connecting to a unix socket needs write permission on it, and nothing else. Root here has no
# CAP_DAC_OVERRIDE or CAP_FOWNER: it reads the socket as its owner, CAP_CHOWN lets it change the
# group, and it may chmod the socket only because it owns it (a socket owned by another user
# would refuse the chmod, and the script would stop).
# A path that is absent (localnet, a stack with no ROFL), a symbolic link or not a socket is left
# alone, and the oracle still runs as node.
#
# The drop (setpriv, from util-linux, in the Debian base image): real, effective and saved user
# and group ids, supplementary groups set, every capability removed from the inheritable, ambient
# and bounding sets (the permitted and effective sets are emptied by the exec as a non-root
# user), and no_new_privs set, so no setuid file or file capability can give any of it back. The
# same drop is first run on this script in its check mode, which reads the kernel's view of the
# dropped process (/proc/self/status) and fails unless every id is node's, the supplementary
# groups are exactly the ones given, every capability set is empty and no_new_privs is on; only
# then is the oracle started. A failure at any step prints one line on stderr, pauses (the
# engine restarts the container at once and without limit on a non-zero exit, so without the
# pause a lasting fault is a tight loop), and exits non-zero: the oracle is never run as root
# instead.
#
# Started as another user than root (a run without the ROFL compose file, as node), it says so on
# one line and runs the command as it is. Started as root, one line on stdout says what was done;
# it carries ids, a mode and the socket's path, and the capability bounding set and no_new_privs
# the engine started this script with, before the drop: on a machine, that is what shows the
# compose file's cap_drop, cap_add and no-new-privileges were honoured (the probe shows only the
# state after the drop).
set -eu

# Every path the script uses. None is read from the environment or found on PATH; the tests run
# a copy with these lines rewritten (oracle/test/containerEntrypoint.test.js).
SOCKET=/run/rofl-appd.sock
PROC_STATUS=/proc/self/status
START_STATUS=/proc/self/status
ID=/usr/bin/id
STAT=/usr/bin/stat
GETENT=/usr/bin/getent
CUT=/usr/bin/cut
AWK=/usr/bin/awk
CHGRP=/bin/chgrp
CHMOD=/bin/chmod
SETPRIV=/usr/bin/setpriv
SLEEP=/bin/sleep
FAIL_PAUSE_SECONDS=30

ORACLE_USER=node
# Debian's range for ordinary groups (GID_MIN and GID_MAX in /etc/login.defs).
JOIN_GID_MIN=1000
JOIN_GID_MAX=59999

# One line on stderr and a non-zero exit, with no pause: used by the check mode, whose caller
# pauses.
refuse() {
  printf '[entrypoint] %s\n' "$*" >&2
  exit 1
}

# One line on stderr, the pause, a non-zero exit.
fail() {
  printf '[entrypoint] %s\n' "$*" >&2
  "$SLEEP" "$FAIL_PAUSE_SECONDS" || :
  exit 1
}

# True when the argument is a number of decimal digits only.
is_number() {
  case "$1" in
    '' | *[!0-9]*) return 1 ;;
  esac
  return 0
}

# True when the argument is a file mode of three or four octal digits.
is_mode() {
  case "$1" in
    [0-7][0-7][0-7] | [0-7][0-7][0-7][0-7]) return 0 ;;
  esac
  return 1
}

# Check mode: run through the drop, as node. Exits 0 only when the process is node by every user
# and group id, holds exactly the supplementary groups given (none, or the one to join), holds no
# capability in any set, and cannot gain privileges.
if [ "${1:-}" = "--check-dropped" ]; then
  [ "$#" -eq 4 ] || refuse "check mode needs the uid, the gid and the groups"
  # shellcheck disable=SC2016 # an awk program: its $ fields are awk's, not the shell's
  "$AWK" -v u="$2" -v g="$3" -v want="$4" '
    $1 == "Uid:" { for (i = 2; i <= 5; i++) if ($i != u) bad = bad " uid" ; ids++ }
    $1 == "Gid:" { for (i = 2; i <= 5; i++) if ($i != g) bad = bad " gid" ; ids++ }
    $1 == "Groups:" { seen = 1; got = ""; for (i = 2; i <= NF; i++) got = got (i > 2 ? " " : "") $i; if (got != want) bad = bad " groups" }
    $1 ~ /^Cap(Inh|Prm|Eff|Bnd|Amb):$/ { caps++; if ($2 !~ /^0+$/) bad = bad " " substr($1, 1, length($1) - 1) }
    $1 == "NoNewPrivs:" { nnp = $2 }
    END {
      if (ids != 2) bad = bad " ids-unread"
      if (!seen) bad = bad " groups-unread"
      if (caps != 5) bad = bad " capabilities-unread"
      if (nnp != "1") bad = bad " no_new_privs"
      if (bad != "") { print "the dropped process still has:" bad; exit 1 }
    }
  ' "$PROC_STATUS" >&2
  exit 0
fi

[ "$#" -gt 0 ] || fail "no command to run"

euid="$("$ID" -u)" || fail "could not read the user it was started as; not started"
is_number "$euid" || fail "could not read the user it was started as; not started"
if [ "$euid" -ne 0 ]; then
  printf '[entrypoint] started as uid %s, not root: running the command as it is; the key service socket is not changed\n' "$euid"
  exec "$@"
fi

uid="$("$ID" -u "$ORACLE_USER")" || fail "no user '$ORACLE_USER' in the image; not started"
gid="$("$ID" -g "$ORACLE_USER")" || fail "no group for '$ORACLE_USER' in the image; not started"
{ is_number "$uid" && is_number "$gid"; } || fail "could not read the ids of '$ORACLE_USER'; not started"
if [ "$uid" -eq 0 ] || [ "$gid" -eq 0 ]; then
  fail "'$ORACLE_USER' is uid $uid gid $gid, which is root's; not started"
fi
home="$("$GETENT" passwd "$ORACLE_USER" | "$CUT" -d: -f6)" || home=""
[ -n "$home" ] || home=/

# shellcheck disable=SC2016 # an awk program: its $ fields are awk's, not the shell's
started="$("$AWK" '$1 == "CapBnd:" { b = $2 } $1 == "NoNewPrivs:" { n = $2 } END { printf "%s and no_new_privs %s", (b == "" ? "unread" : b), (n == "" ? "unread" : n) }' "$START_STATUS" 2> /dev/null)" ||
  started="unread"

groups_flag=--clear-groups
groups_want=""
if [ -L "$SOCKET" ]; then
  done_line="key service socket $SOCKET is a symbolic link; left alone"
elif [ -S "$SOCKET" ]; then
  # Owner, group and mode in octal, each field checked on its own.
  stat_out="$("$STAT" -c '%u %g %a' "$SOCKET")" || fail "could not read the key service socket's owner and mode; not started"
  s_uid="" s_gid="" s_mode="" s_rest=""
  read -r s_uid s_gid s_mode s_rest << EOF
$stat_out
EOF
  { is_number "$s_uid" && is_number "$s_gid" && is_mode "$s_mode" && [ -z "$s_rest" ]; } ||
    fail "could not read the key service socket's owner and mode; not started"
  mode=$((0$s_mode))
  was="owner $s_uid group $s_gid mode $(printf '%04o' "$mode")"
  if [ "$s_uid" = "$uid" ] && [ $((mode & 0200)) -ne 0 ]; then
    done_line="key service socket $SOCKET ($was) is the oracle user's; nothing changed"
  elif [ $((mode & 0002)) -ne 0 ]; then
    done_line="key service socket $SOCKET ($was) is writable by all; nothing changed"
  elif [ "$s_gid" = "$gid" ] && [ $((mode & 0020)) -ne 0 ]; then
    done_line="key service socket $SOCKET ($was) is writable by the oracle's group; nothing changed"
  elif [ "$s_gid" -ge "$JOIN_GID_MIN" ] && [ "$s_gid" -le "$JOIN_GID_MAX" ] && [ $((mode & 0020)) -ne 0 ]; then
    groups_flag="--groups=$s_gid"
    groups_want="$s_gid"
    done_line="key service socket $SOCKET ($was): its group can write it; joining group $s_gid, nothing changed on the socket"
  else
    # Root changes the mode of a file it owns. Of another owner's it cannot: that takes FOWNER,
    # which the compose file does not add back. So such a socket is left as it is, group included.
    [ "$s_uid" = 0 ] || fail "key service socket $SOCKET ($was) is not root's and the oracle's user cannot write it; its mode cannot be changed here, so nothing was changed and the oracle is not started"
    "$CHGRP" "$gid" "$SOCKET" || fail "could not give the key service socket the oracle's group; not started"
    "$CHMOD" g+w "$SOCKET" || fail "could not give the key service socket group write; not started"
    done_line="key service socket $SOCKET ($was): group set to $gid and group write added, mode now $(printf '%04o' $((mode | 0020)))"
  fi
elif [ -e "$SOCKET" ]; then
  done_line="key service socket $SOCKET is not a socket; left alone"
else
  done_line="key service socket $SOCKET absent; nothing to change"
fi

# The probe: the same drop, run on this script's check mode.
if ! probe="$("$SETPRIV" --reuid="$uid" --regid="$gid" "$groups_flag" \
  --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
  -- "$0" --check-dropped "$uid" "$gid" "$groups_want" 2>&1)"; then
  fail "could not drop to uid $uid gid $gid: ${probe:-no reason given}; the oracle is not started"
fi

printf '[entrypoint] %s; started with capability bounding set %s; running as uid %s gid %s with no capabilities and no_new_privs\n' "$done_line" "$started" "$uid" "$gid"

HOME="$home"
export HOME
exec "$SETPRIV" --reuid="$uid" --regid="$gid" "$groups_flag" \
  --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
  -- "$@"
