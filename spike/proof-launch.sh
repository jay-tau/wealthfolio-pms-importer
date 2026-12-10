#!/bin/sh

set -- PATH="$PATH" HOME="$HOME"
[ -z "${PMS_PROOF_OFFLINE_ONLY:-}" ] || set -- "$@" PMS_PROOF_OFFLINE_ONLY="$PMS_PROOF_OFFLINE_ONLY"
[ -z "${PMS_PROOF_DEBUG_CONSOLE:-}" ] || set -- "$@" PMS_PROOF_DEBUG_CONSOLE="$PMS_PROOF_DEBUG_CONSOLE"
[ -z "${PMS_SPIKE_IMAGE:-}" ] || set -- "$@" PMS_SPIKE_IMAGE="$PMS_SPIKE_IMAGE"
[ -z "${PMS_SPIKE_PORT:-}" ] || set -- "$@" PMS_SPIKE_PORT="$PMS_SPIKE_PORT"

launcher_pid=
launcher_ready=
sent_start=
first_signal=
first_status=
interrupted=
notify_launcher() {
  [ -n "$launcher_pid" ] && [ -n "$launcher_ready" ] || return 0
  if [ -n "$first_signal" ]; then
    kill -s "$first_signal" "$launcher_pid" 2>/dev/null
  elif [ -z "$sent_start" ]; then
    sent_start=1
    kill -s USR2 "$launcher_pid" 2>/dev/null
  fi
}
forward() {
  interrupted=1
  [ -z "$first_signal" ] || return 0
  first_signal=$1
  first_status=$2
  notify_launcher
}
trap 'forward INT 130' INT
trap 'forward TERM 143' TERM
trap 'forward HUP 129' HUP
trap 'launcher_ready=1; interrupted=1; notify_launcher' USR1

[ -z "$first_signal" ] || exit "$first_status"

# Environment values cannot contain NUL. This framing preserves whitespace verbatim.
printf '%s\000' "${PMS_PROOF_DIR:-}" "${DOCKER_HOST:-}" "${DOCKER_CONTEXT:-}" \
  "${DOCKER_CONFIG:-}" "${PLAYWRIGHT_BROWSERS_PATH:-}" | (
  unset PMS_PROOF_DIR DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG PLAYWRIGHT_BROWSERS_PATH
  exec env -i "$@" node --disable-warning=ExperimentalWarning spike/proof.mjs "$$"
) &
launcher_pid=$!
notify_launcher

# A trapped signal interrupts wait. Wait again for the launcher to finish cleaning up.
while :; do
  interrupted=
  wait "$launcher_pid"
  status=$?
  [ -z "$interrupted" ] && exit "$status"
done
