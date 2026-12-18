#!/bin/sh
# POSIX fail-open SessionStart bridge over SSH from a Satellite machine to the central Memory Brain.
# Uses only /bin/sh and /usr/bin/ssh so macOS GUI apps (Orca.app) work without Homebrew PATH.

set -u

REMOTE_HOME="${AGENT_MEMORY_REMOTE_HOME:-$HOME/.agent-memory-remote}"
CLIENT_LOG="$REMOTE_HOME/client.log"
CONFIG_ENV="$REMOTE_HOME/config.env"
if [ -f "$CONFIG_ENV" ]; then
  # shellcheck disable=SC1090
  . "$CONFIG_ENV"
fi

SSH_BIN="${SSH_BIN:-/usr/bin/ssh}"
SSH_TARGET="${AGENT_MEMORY_SSH_TARGET:-${SSH_TARGET:-}}"
REMOTE_SCRIPTS_DIR="${AGENT_MEMORY_REMOTE_SCRIPTS_DIR:-${REMOTE_SCRIPTS_DIR:-}}"
CONNECT_TIMEOUT="${CONNECT_TIMEOUT:-4}"
WALL_TIMEOUT="${WALL_TIMEOUT:-6}"

FORMAT="codex"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --format)
      if [ "$#" -gt 1 ]; then
        shift
        FORMAT="$1"
      fi
      ;;
  esac
  shift
done

TMP_OUT="${TMPDIR:-/tmp}/agent-memory-ss-out.$$"
TMP_IN="${TMPDIR:-/tmp}/agent-memory-ss-in.$$"
TMP_ERR="${TMPDIR:-/tmp}/agent-memory-ss-err.$$"
cleanup() {
  rm -f "$TMP_OUT" "$TMP_IN" "$TMP_ERR" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

log_failure() {
  rc_val="${1:-1}"
  err_msg="${2:-}"
  if [ -z "$err_msg" ] && [ -s "$TMP_ERR" ]; then
    err_msg=$(tr '\r\n\t' '   ' <"$TMP_ERR" 2>/dev/null | cut -c1-240 || true)
  fi
  if [ -z "$err_msg" ]; then
    err_msg="unknown"
  else
    err_msg=$(printf '%s' "$err_msg" | tr '\r\n\t' '   ' | cut -c1-240)
  fi
  {
    mkdir -p "$REMOTE_HOME" 2>/dev/null || true
    ts=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf 'unknown')
    printf '[%s] session-start format=%s target=%s rc=%s err=%s\n' \
      "$ts" "$FORMAT" "${SSH_TARGET:-unset}" "$rc_val" "$err_msg" >>"$CLIENT_LOG"
    line_count=$(wc -l <"$CLIENT_LOG" 2>/dev/null || printf '0')
    line_count=$(printf '%s' "$line_count" | tr -d ' ')
    if [ "${line_count:-0}" -gt 300 ] 2>/dev/null; then
      tmp_trim="${CLIENT_LOG}.tmp.$$"
      tail -n 200 "$CLIENT_LOG" >"$tmp_trim" && mv -f "$tmp_trim" "$CLIENT_LOG" || rm -f "$tmp_trim"
    fi
  } 2>/dev/null || true
}

fail_open() {
  log_failure "${1:-1}" "${2:-}"
  if [ "$FORMAT" = "pi" ]; then
    printf '%s\n' '{"ok":false,"context":""}'
  else
    printf '%s\n' '{}'
  fi
  exit 0
}

if [ -z "$SSH_TARGET" ] || [ -z "$REMOTE_SCRIPTS_DIR" ] || [ ! -x "$SSH_BIN" ]; then
  fail_open 1 "missing ssh target, remote scripts dir, or non-executable ssh binary"
fi

REMOTE_CMD="node ${REMOTE_SCRIPTS_DIR}/session-start.mjs --format ${FORMAT} --remote"

if [ "$FORMAT" = "codex" ]; then
  if [ ! -t 0 ]; then
    cat >"$TMP_IN" 2>/dev/null || true
  fi
  if [ ! -s "$TMP_IN" ]; then
    printf '%s\n' '{"hook_event_name":"SessionStart","source":"startup"}' >"$TMP_IN"
  fi
  "$SSH_BIN" -T \
    -o BatchMode=yes \
    -o ConnectTimeout="$CONNECT_TIMEOUT" \
    -o ServerAliveInterval=3 \
    -o ServerAliveCountMax=1 \
    "$SSH_TARGET" "$REMOTE_CMD" <"$TMP_IN" >"$TMP_OUT" 2>"$TMP_ERR" &
else
  "$SSH_BIN" -T -n \
    -o BatchMode=yes \
    -o ConnectTimeout="$CONNECT_TIMEOUT" \
    -o ServerAliveInterval=3 \
    -o ServerAliveCountMax=1 \
    "$SSH_TARGET" "$REMOTE_CMD" >"$TMP_OUT" 2>"$TMP_ERR" &
fi

SSH_PID=$!
(
  sleep "$WALL_TIMEOUT"
  kill -TERM "$SSH_PID" 2>/dev/null || true
) </dev/null >/dev/null 2>&1 &
WATCH_PID=$!

wait "$SSH_PID" 2>/dev/null
RC=$?

kill -TERM "$WATCH_PID" 2>/dev/null || true
wait "$WATCH_PID" 2>/dev/null || true

if [ "$RC" -ne 0 ] || [ ! -s "$TMP_OUT" ]; then
  if [ -s "$TMP_ERR" ]; then
    fail_open "$RC"
  elif [ "$RC" -ne 0 ]; then
    fail_open "$RC" "ssh command failed or timed out"
  else
    fail_open 1 "empty stdout from remote session-start"
  fi
fi

FIRST_CHAR=$(dd if="$TMP_OUT" bs=1 count=1 2>/dev/null || true)
if [ "$FIRST_CHAR" != "{" ]; then
  fail_open 1 "non-JSON output from remote session-start"
fi

cat "$TMP_OUT"
exit 0
