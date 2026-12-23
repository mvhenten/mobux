#!/usr/bin/env bash
# Runs a command against a throwaway mobux that belongs to this run alone.
#
#   test/run.sh test <command...>    start a server, run the command, clean up
#   test/run.sh podman <command...>  the same, with the server in a container
#   test/run.sh fleet <command...>   no server: the fleet specs start their own
#   test/run.sh start | stop         a server that stays up until you stop it
#   test/run.sh status | sweep       show runs, clean up the interrupted ones
#
# A run is a directory under .tmp/test-runs with a random name. That name is the
# user its server lets in, its tmux socket and the label on its containers; the
# path is on the command line of every mobux it starts. Cleaning up goes by those
# alone.
#
# A run is alive while its directory is locked. The kernel drops the lock when
# the holder dies, so what a crash or `kill -9` leaves behind is recognised.
set -euo pipefail
cd -P "$(dirname "$0")/.." # one path for a checkout, also through a symlink

# tmux would follow these to another server, or to another socket directory.
unset TMUX TMUX_PANE TMUX_TMPDIR

RUNS=$PWD/.tmp/test-runs
PORT=${MOBUX_SMOKE_PORT:-8281}
MODE=${1:?usage: test/run.sh test|podman|fleet|start|stop|status|sweep}
shift
CMD=
SERVER=
mkdir -p "$RUNS"

mobux_pids() {
  ps -ww -eo pid=,args= | MATCH="./target/debug/mobux --data-dir $1" awk '
    { pid = $1; sub(/^ *[0-9]+ /, "") }
    index($0, ENVIRON["MATCH"]) == 1 { print pid }'
}

# Stops at the first thing it cannot remove and keeps the directory, so that a
# later sweep finds the run again.
remove_run() {
  local run=$1 id pids socket
  id=$(basename "$run")
  pids=$(mobux_pids "$run")
  # shellcheck disable=SC2086
  [ -z "$pids" ] || kill -KILL $pids || return
  # podman makes the cid file before the container, and writes the id into it
  # later: the file says that there may be containers, the label says which.
  if [ -n "$(find "$run" -name '*.cid')" ]; then
    podman ps --all --quiet --filter "label=mobux-run=$id" |
      xargs --no-run-if-empty podman rm --force --time 0 --ignore >/dev/null || return
  fi
  for socket in "/tmp/tmux-$UID/$id"*; do
    tmux -S "$socket" kill-server 2>/dev/null || true # its server may be gone
    rm -f "$socket"
  done
  # mobux keeps its history pipes in /tmp, under the socket's name.
  rm -f "/tmp/mobux-histpipe-"*"${id//-/_}"*.fifo
  rm -rf "$run"
}

# Call with $RUNS locked: a run is made and locked under that same lock.
sweep() {
  local run failed=0
  for run in "$RUNS"/mobux-*; do
    [ -d "$run" ] && flock --nonblock "$run" true || continue
    if remove_run "$run"; then
      echo "cleaned up interrupted run $run"
    else
      echo "warning: could not clean up interrupted run $run" >&2
      failed=1
    fi
  done
  return "$failed"
}

close_run() {
  trap '' INT TERM HUP
  if [ -n "$CMD" ] && kill -TERM -- "-$CMD" 2>/dev/null; then
    for _ in {1..30}; do
      kill -0 -- "-$CMD" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL -- "-$CMD" 2>/dev/null || true
  fi
  remove_run "$RUN"
}

open_run() {
  exec 8<"$RUNS"
  flock 8
  sweep || true # its warning is enough; this run has nothing to do with it
  RUN=$(mktemp -d "$RUNS/$1-$PORT-XXXXXX")
  exec 9<"$RUN"
  flock 9
  exec 8<&-
  trap close_run EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP

  ID=$(basename "$RUN")
  mkdir "$RUN/home"
  export MOBUX_DATA_DIR=$RUN MOBUX_SMOKE_TMUX=$ID
  unset MOBUX_URL MOBUX_MCP_URL MOBUX_TEST_TMUX
}

# What the specs read. The ports beside the server's own sit 1000 apart, so runs
# on neighbouring ports do not meet.
export_server() {
  export MOBUX_URL=http://127.0.0.1:$PORT MOBUX_USER=$ID MOBUX_PASS=00000
  export MOBUX_PROXY_FIXTURE_PORT=$((PORT + 1000))
  export MOBUX_ACCESS_JWKS_PORT=$((PORT + 2000))
  export MOBUX_ACCESS_PORT=$((PORT + 3000))
  export MOBUX_ACCESS_AUD=mobux-smoke-aud MOBUX_ACCESS_EMAIL=smoke@example.com
}

wait_for_server() {
  local why
  for _ in {1..100}; do
    if why=$(node test/lib/own-server.cjs 2>&1); then return; fi
    [ -z "$SERVER" ] || kill -0 "$SERVER" 2>/dev/null || break
    sleep 0.1
  done
  printf 'the test server on port %s did not start\n%s\n' "$PORT" "$why" >&2
  [ -z "$SERVER" ] || tail "$RUN/mobux.log" >&2
  exit 1
}

start_server() {
  local mcp_port=$((PORT + 4000))
  local clean=(env -i PATH="$PATH" HOME="$RUN/home" SHELL="$BASH" LANG=C.UTF-8
    HISTFILE=/dev/null)
  export_server
  export MOBUX_MCP_URL=http://127.0.0.1:$mcp_port/mcp

  # The tests create and kill sessions on this server; with exit-empty on,
  # killing the last one would take the server down under the next test.
  "${clean[@]}" tmux -L "$ID" start-server \; set-option -s exit-empty off 9<&-

  (
    # A started server holds the run's lock itself; under a test the test does.
    [ "$MODE" = start ] || exec 9<&-
    exec "${clean[@]}" \
      MOBUX_PORT="$PORT" MOBUX_AUTH_USER="$ID" MOBUX_PIN="$MOBUX_PASS" \
      MOBUX_TMUX_SOCKET="$ID" \
      MOBUX_UPDATE_TEST_INDEX='{"name":"mobux","vers":"999.0.0","yanked":false}' \
      MOBUX_UPDATE_CHECK_URL="$MOBUX_URL/api/update/test-index" \
      MOBUX_UPDATE_DISABLE_RUN=1 \
      MOBUX_FILES="site=$PWD/test/assets/files-site" MOBUX_FILES_LISTING=1 \
      MOBUX_PROXY="up=$MOBUX_PROXY_FIXTURE_PORT" \
      MOBUX_MCP_PORT="$mcp_port" \
      MOBUX_ACCESS_PORT="$MOBUX_ACCESS_PORT" \
      MOBUX_ACCESS_TEAM_DOMAIN="http://127.0.0.1:$MOBUX_ACCESS_JWKS_PORT" \
      MOBUX_ACCESS_AUD="$MOBUX_ACCESS_AUD" \
      MOBUX_ACCESS_ALLOWED_EMAILS="$MOBUX_ACCESS_EMAIL" \
      setsid ./target/debug/mobux --data-dir "$RUN" \
      >"$RUN/mobux.log" 2>&1 </dev/null
  ) &
  SERVER=$!
  disown "$SERVER" # no job report when cleaning up kills it
  wait_for_server
}

# The run directory has the same path inside, for the specs that look into it.
start_container() {
  export_server
  export MOBUX_TEST_TMUX="podman exec $ID tmux"
  # Without the lock: podman's monitor keeps what it inherits for as long as the
  # container lives.
  podman run --detach --name "$ID" --label "mobux-run=$ID" \
    --cidfile "$RUN/server.cid" \
    --publish "127.0.0.1:$PORT:8080" --volume "$RUN:$RUN" \
    --env HOME="$RUN/home" --env MOBUX_DATA_DIR="$RUN" \
    --env MOBUX_AUTH_USER="$ID" --env MOBUX_PIN="$MOBUX_PASS" \
    "$PODMAN_IMAGE" >/dev/null 9<&-
  wait_for_server
}

# In a process group of its own, so that cleaning up can end all of it: a spec
# that lives on would start the run's tmux server again.
run_command() {
  set -m
  "$@" </dev/null &
  CMD=$!
  set +m
  wait "$CMD"
}

if ((PORT <= 5151 && 5151 <= PORT + 4000)) && [ $(((5151 - PORT) % 1000)) = 0 ]; then
  echo "MOBUX_SMOKE_PORT=$PORT would use port 5151, the live instance" >&2
  exit 1
fi

case $MODE in
  test)
    open_run mobux-test
    start_server
    run_command "$@"
    ;;
  podman)
    open_run mobux-test
    start_container
    run_command "$@"
    ;;
  fleet)
    open_run mobux-test
    run_command "$@"
    ;;
  start)
    open_run mobux-smoke
    start_server
    trap - EXIT
    echo "smoke mobux on $MOBUX_URL, user $MOBUX_USER, pin $MOBUX_PASS (data $RUN)"
    ;;
  stop)
    for run in "$RUNS/mobux-smoke-$PORT-"*; do
      [ -d "$run" ] || continue
      remove_run "$run"
      echo "stopped $run"
    done
    ;;
  status)
    for run in "$RUNS"/mobux-*; do
      [ -d "$run" ] || continue
      flock --nonblock "$run" true && state=interrupted || state=running
      echo "$state $run"
    done
    ;;
  sweep)
    exec 8<"$RUNS"
    flock 8
    sweep
    ;;
esac
