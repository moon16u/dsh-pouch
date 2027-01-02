#!/usr/bin/env bash
# ============================================================================
# ⚠️  dsh-restart.sh  —  MUST BE RUN FROM AN EXTERNAL SHELL, NOT INSIDE DSH  ⚠️
# ============================================================================
# This script restarts the DSH web process by killing it and starting a new
# one. If you run it from inside a DSH session (Agent bash tool), it kills the
# very process executing the command before the tool result is durably saved,
# which leaves the conversation stuck / unresponsive.
#
# Correct usage:
#   1. In a normal terminal OUTSIDE DSH, from the dsh-pouch repo root:
#        bash packages/dsh-restart/scripts/dsh-restart.sh       # prod
#        bash packages/dsh-restart/scripts/dsh-restart.sh dev   # dev
#   2. From inside DSH, use the safe interfaces instead:
#        /dsh-restart                     (command, fixed 3s delay)
#        dsh_restart                      (agent tool, fixed 3s delay)
#   3. If you are inside DSH but must call this script directly, strip the
#      DSH shell marker so it runs as an external command (add a delay so the
#      tool result can be saved first):
#        env -u DSH_SHELL DSH_RESTART_ALLOWED=1 \
#          bash packages/dsh-restart/scripts/dsh-restart.sh --delay 3000
#
# The first invocation spawns a detached worker (setsid + nohup) and returns
# immediately. The worker performs the kill/start sequence and writes progress
# to ~/.dsh/dsh-restart.log (prod) or ~/.dsh-dev/dsh-restart.log (dev).
#
# If startup fails, the worker may serve a local HTTP error page. It holds
# the port until retry or exit. See restart-failed.json for diagnostics.
#
# Usage:
#   dsh-restart.sh                     # ~/.dsh on port 3080 (dsh --profile web)
#   dsh-restart.sh dev                 # dev: ~/.dsh-dev, dsh web --port 18888
#   dsh-restart.sh --port 8080         # the default home on another port
#   dsh-restart.sh --profile-home DIR  # an instance whose DSH_HOME is DIR
#   dsh-restart.sh --explain           # print environment/usage guidance and exit
#
# The target instance is chosen by --profile-home, then DSH_HOME, then the mode
# default; the plugin always passes --profile-home so the instance that asked
# for the restart is the one restarted.
# ============================================================================
set -euo pipefail
ORIG_UMASK="$(umask)"
umask 077
SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
SCRIPT_PATH="$SCRIPT_DIR/$(basename -- "$0")"

# --explain: print the guidance embedded above and exit without doing anything.
# The banner is the whole comment block between the shebang line and the first
# `set` statement, so it stays complete when the block grows.
if [[ "${1:-}" == "--explain" ]]; then
  end="$(grep -n -m1 '^set -' "$0" | cut -d: -f1)"
  sed -n "2,$((end - 2))p" "$0"
  exit 0
fi

# Refuse to run the restart launcher directly from inside a DSH shell.
# A direct bash tool call would kill the very DSH process that is executing
# this command before the tool result is durably recorded, leaving the
# conversation stuck with an unresolved tool call in the UI.
# The /dsh-restart command and dsh_restart tool schedule a detached helper
# with DSH_RESTART_ALLOWED=1, so they are still permitted.
if [[ "${DSH_RESTART_ALLOWED:-}" != "1" && -n "${DSH_SHELL:-}" ]]; then
  echo "error: refusing to restart DSH from inside a DSH session" >&2
  echo >&2
  echo "This script must run in an EXTERNAL shell. Inside DSH, use:" >&2
  echo "  /dsh-restart          (command, fixed 3s delay)" >&2
  echo "  dsh_restart           (agent tool, fixed 3s delay)" >&2
  echo >&2
  echo "If you intentionally want to call this script from the current bash" >&2
  echo "tool, strip the DSH marker and allow it (add a delay so the tool" >&2
  echo "result is saved before DSH restarts):" >&2
  echo "  env -u DSH_SHELL DSH_RESTART_ALLOWED=1 \\" >&2
  echo "    bash '$0' --delay 3000" >&2
  echo >&2
  echo "Run 'bash $0 --explain' for the full usage banner." >&2
  exit 1
fi

# --- argument parsing (shared by launcher and worker) ------------------------
# The launcher needs PROFILE_HOME before it can decide where the worker log
# lives, and the worker is re-executed with the same argv, so both parse here
# rather than each keeping its own copy. ORIG_ARGS is captured first: the loop
# below shifts the positional parameters away, and the launcher re-exec must
# still see the caller's full argv.
ORIG_ARGS=("$@")
DELAY_MS=0
MODE="prod"
PORT_ARG=""
PROFILE_HOME_ARG=""
EXTRA_ARGS=()
TARGET_NODE=""
TARGET_PLAN=""
WORKER="$SCRIPT_DIR/../lib/linux-restart.js"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target-plan)
      TARGET_NODE="${2:?missing Node executable}"
      TARGET_PLAN="${3:?missing target plan}"
      shift 3
      ;;
    --delay)
      DELAY_MS="${2:-0}"
      shift 2
      ;;
    --from-default-profile|--from-default-profile=*)
      echo "error: cannot restart with --from-default-profile" >&2
      exit 1
      ;;
    --port=*)
      PORT_ARG="${1#--port=}"
      shift
      ;;
    --port)
      PORT_ARG="${2:?missing port}"
      shift 2
      ;;
    --profile-home)
      PROFILE_HOME_ARG="${2:-}"
      shift 2
      ;;
    dev)
      MODE="dev"
      shift
      ;;
    *)
      shift
      ;;
  esac
done

# Which DSH home this restart targets. An explicit --profile-home wins, then
# the DSH_HOME of the calling instance, then the mode default. Reading only the
# mode default would restart ~/.dsh whenever an instance ran on any other home.
if [[ -n "$PROFILE_HOME_ARG" ]]; then
  PROFILE_HOME="$PROFILE_HOME_ARG"
elif [[ "${DSH_HOME:-}" =~ [^[:space:]] ]]; then
  PROFILE_HOME="$DSH_HOME"
elif [[ "$MODE" == "dev" ]]; then
  PROFILE_HOME="$HOME/.dsh-dev"
else
  PROFILE_HOME="$HOME/.dsh"
fi
case "$PROFILE_HOME" in
  '~') PROFILE_HOME="$HOME" ;;
  '~/'*|'~\'*) PROFILE_HOME="$HOME/${PROFILE_HOME:2}" ;;
  /*) ;;
  *) PROFILE_HOME="$PWD/$PROFILE_HOME" ;;
esac
PROFILE_HOME="${PROFILE_HOME%/}"
if [[ -n "$PORT_ARG" ]] && ! [[ "$PORT_ARG" =~ ^[1-9][0-9]{0,4}$ && "$PORT_ARG" -le 65535 ]]; then
  echo "error: restart requires a fixed Web port (1-65535)" >&2
  exit 1
fi

if [[ "${DSH_RESTART_DETACHED:-}" != "1" ]]; then
  # --- launcher mode: re-exec self as a detached worker and return ---
  LOG="$PROFILE_HOME/dsh-restart.log"
  mkdir -p -m 700 "$PROFILE_HOME"
  : > "$LOG"
  chmod 600 "$LOG"
  (
    umask "$ORIG_UMASK"
    exec nohup setsid env DSH_RESTART_DETACHED=1 bash "$SCRIPT_PATH" "${ORIG_ARGS[@]}"
  ) >>"$LOG" 2>&1 < /dev/null &
  echo "dsh-restart worker launched (pid $!), see $LOG"
  exit 0
fi

# --- worker mode: this process is already detached, do the real work ---
PROFILE_DIR="$PROFILE_HOME/profiles/web"
if [[ "$MODE" == "dev" ]]; then
  EXTRA_ARGS=(--port 18888)
  PORT=18888
else
  PORT=3080
  if [[ -n "$PORT_ARG" ]]; then
    PORT="$PORT_ARG"
    EXTRA_ARGS=(--port "$PORT_ARG")
  fi
fi

if [[ "$DELAY_MS" -gt 0 ]]; then
  echo "waiting ${DELAY_MS}ms before restart"
  sleep "$(awk "BEGIN { print $DELAY_MS / 1000 }")"
fi

# --- failure fallback: make the failure visible in the browser --------------
# When the new DSH process dies or never becomes ready, DSH and all plugin
# code are already gone; the only survivor is this detached bash chain, so the
# error page can only be served from here. See dsh-restart-error-server.js.
serve_error_page_and_fail() {
  local original_umask="${ORIG_UMASK:-$(umask)}"
  umask 077
  local script_dir="${SCRIPT_DIR:-$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)}"
  local script_path="${SCRIPT_PATH:-$script_dir/$(basename -- "$0")}"
  local reason="$1"
  local cfg="$PROFILE_HOME/restart-failed.json"
  json_escape() {
    local s="$1"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\n'/\\n}"
    s="${s//$'\r'/\\r}"
    s="${s//$'\t'/\\t}"
    printf '%s' "$s"
  }
  # Reconstruct the argv that reproduces this exact restart, including the
  # resolved absolute home it targeted: the retry button must restart the same
  # instance even after worker `cd` or when a relative home / DSH_HOME was used.
  local args_json="[" sep=""
  append_arg_json() {
    args_json+="${sep}\"$(json_escape "$1")\""
    sep=", "
  }
  if [[ "$MODE" == "dev" ]]; then
    append_arg_json "dev"
  elif [[ -n "${PORT_ARG:-}" ]]; then
    append_arg_json "--port"
    append_arg_json "$PORT_ARG"
  fi
  append_arg_json "--profile-home"
  append_arg_json "$PROFILE_HOME"
  args_json+="]"

  # Port probe WITHOUT -f: ANY http answer counts — a previous error page
  # instance, or an old DSH that survived the kill. Either way someone is
  # already answering on $PORT; do not fight over it (idempotency guard).
  if curl --noproxy '*' -sS -o /dev/null -m 2 "http://127.0.0.1:$PORT/" 2>/dev/null; then
    echo "note: port $PORT already answers, not starting the error page server"
    echo "error: $reason" >&2
    exit 1
  fi

  # State file doubles as the marker the plugin reads after a later successful
  # start, to tell the user "the previous restart had failed". Preserve the
  # retry counter: the error-page server increments it on every retry press,
  # and each repeated failure rewrites this file — without this the count
  # would reset to zero on every cycle.
  # `|| true` is load-bearing: sed exits 2 on a missing file and pipefail+set -e
  # would abort the whole worker here — before the marker is written and before
  # the error page starts. That is the normal first-failure case (a successful
  # restart removes the marker), so without this the fallback never runs at all.
  local prev_retries prev_last
  prev_retries="$(sed -n 's/.*"retryCount": *\([0-9]\{1,\}\).*/\1/p' "$cfg" 2>/dev/null | tail -1 || true)"
  prev_last="$(sed -n 's/.*"lastRetryAt": *"\([^"]*\)".*/\1/p' "$cfg" 2>/dev/null | tail -1 || true)"
  : >> "$cfg"
  chmod 600 "$cfg"
  cat > "$cfg" <<EOF
{
  "time": "$(date '+%Y-%m-%dT%H:%M:%S')",
  "mode": "$(json_escape "$MODE")",
  "port": $PORT,
  "reason": "$(json_escape "$reason")",
  "profileHome": "$(json_escape "$PROFILE_HOME")",
  "scriptPath": "$(json_escape "$script_path")",
  "args": $args_json,
  "workerPid": $$,
  "retryCount": ${prev_retries:-0},
  "lastRetryAt": "$(json_escape "${prev_last:-}")"
}
EOF

  local node_bin err_server err_log
  node_bin="${NODE_BIN:-$(command -v node 2>/dev/null || echo "$HOME/node/bin/node")}"
  err_server="$script_dir/dsh-restart-error-server.js"
  err_log="$PROFILE_HOME/dsh-restart-error-server.log"
  if [[ ! -x "$node_bin" || ! -f "$err_server" ]]; then
    echo "error: cannot start error page server (node=$node_bin server=$err_server)" >&2
    echo "error: $reason" >&2
    exit 1
  fi
  : > "$err_log"
  chmod 600 "$err_log"
  echo "serving failure report at http://127.0.0.1:$PORT/ (log: $err_log)"
  # The fallback's retry launcher must also inherit the original mask.
  (
    umask "$original_umask"
    exec nohup setsid "$node_bin" "$err_server" --config "$cfg"
  ) >>"$err_log" 2>&1 < /dev/null &
  sleep 1
  if curl --noproxy '*' -sS -o /dev/null -m 2 "http://127.0.0.1:$PORT/" 2>/dev/null; then
    echo "error page is live at http://127.0.0.1:$PORT/ (refresh the old DSH tab to see it)"
  else
    echo "warning: error page did not come up, see $err_log" >&2
  fi
  echo "error: $reason" >&2
  exit 1
}

# The plugin already detached its helper. Keep the original argv as JSON
# through both Bash invocations and hand it directly to the original Node.
if [[ -n "$TARGET_PLAN" ]]; then
  umask "$ORIG_UMASK"
  exec "$TARGET_NODE" "$WORKER" --target-plan "$PROFILE_HOME" "$TARGET_PLAN"
fi

if [[ ! -d "$PROFILE_DIR" ]]; then
  echo "error: profile directory not found: $PROFILE_DIR" >&2
  exit 1
fi

# Legacy manual invocation. Never signal the output of pgrep directly.
mapfile -t candidates < <(pgrep -f '[n]ode .*/dsh(/lib/bin.js)?( --profile[ =]web| web)( |$)' || true)
if (( ${#candidates[@]} )); then
  status=0
  (
    umask "$ORIG_UMASK"
    exec "${NODE_BIN:-node}" "$WORKER" --manual "$PROFILE_HOME" "$PORT" "${candidates[@]}"
  ) || status=$?
  if [[ "$status" != 3 ]]; then exit "$status"; fi
fi

if curl --noproxy '*' -sS -o /dev/null -m 2 "http://127.0.0.1:$PORT/" 2>/dev/null; then
  echo "error: port $PORT already answers without a verified DSH owner" >&2
  exit 1
fi

echo "no matching Web host found, starting fresh"
# Make Node's built-in fetch honor HTTP(S)_PROXY/NO_PROXY. This is required
# for providers such as Google Gemini that are only reachable through the
# local proxy (e.g. 127.0.0.1:10808). Node's fetch does not read proxy env
# vars unless --use-env-proxy is enabled. NODE_USE_ENV_PROXY is the primary
# switch: VS Code deletes NODE_OPTIONS from every child environment it spawns,
# so a dsh started by the IDE extension only inherits the plain variable.
export NODE_USE_ENV_PROXY=1
if [[ -z "${NODE_OPTIONS:-}" ]]; then
  export NODE_OPTIONS="--use-env-proxy"
else
  case " $NODE_OPTIONS " in
    *" --use-env-proxy "*) : ;;
    *) export NODE_OPTIONS="$NODE_OPTIONS --use-env-proxy" ;;
  esac
fi

echo "starting DSH ($MODE)  NODE_USE_ENV_PROXY=$NODE_USE_ENV_PROXY  NODE_OPTIONS=$NODE_OPTIONS"
DSH_EXEC="${DSH_BIN:-$(which dsh 2>/dev/null || echo "$HOME/node/bin/dsh")}"
: >> "$PROFILE_HOME/dsh-web.out.log"
chmod 600 "$PROFILE_HOME/dsh-web.out.log"
if [[ "$MODE" == "dev" ]]; then
  cd "${DSH_WORKSPACE:-$PWD}"
  WEB_ARGS=(web)
else
  cd "${DSH_WORKSPACE:-$HOME}"
  WEB_ARGS=(--profile web)
fi

# Open the log under 077, then restore the caller's mask in the child only.
# Clear restart markers so the next generation keeps its normal launch guards.
(
  umask "$ORIG_UMASK"
  export DSH_HOME="$PROFILE_HOME"
  exec nohup setsid env -u DSH_RESTART_DETACHED -u DSH_SHELL -u DSH_RESTART_ALLOWED \
    "$DSH_EXEC" "${WEB_ARGS[@]}" --no-open "${EXTRA_ARGS[@]}"
) >>"$PROFILE_HOME/dsh-web.out.log" 2>&1 < /dev/null &
NEW_PID=$!
echo "launched pid: $NEW_PID"
: >> "$PROFILE_HOME/dsh-restart.pid"
chmod 600 "$PROFILE_HOME/dsh-restart.pid"
echo "$NEW_PID" > "$PROFILE_HOME/dsh-restart.pid"

# A fresh manual start still needs a live process and a healthy listener.
for _ in $(seq 1 60); do
  if ! kill -0 "$NEW_PID" 2>/dev/null; then
    serve_error_page_and_fail "新进程启动即退出 (new DSH process exited during startup)"
  fi
  status="$(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' -m 2 "http://127.0.0.1:$PORT/" 2>/dev/null || true)"
  if [[ "$status" == 401 || "$status" == 2[0-9][0-9] ]]; then
    echo "DSH is up at http://127.0.0.1:$PORT/"
    # Restart succeeded: clear the failure marker so the plugin does not
    # report a stale failure on this boot.
    rm -f "$PROFILE_HOME/restart-failed.json"
    exit 0
  fi
  sleep 0.5
done
serve_error_page_and_fail "等待30秒后 Web 服务仍未就绪 (did not become ready within 30s)"
