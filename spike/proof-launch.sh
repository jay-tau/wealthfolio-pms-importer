#!/bin/sh

set -- PATH="$PATH" HOME="$HOME"
[ -z "${PMS_PROOF_OFFLINE_ONLY:-}" ] || set -- "$@" PMS_PROOF_OFFLINE_ONLY="$PMS_PROOF_OFFLINE_ONLY"
[ -z "${PMS_PROOF_DEBUG_CONSOLE:-}" ] || set -- "$@" PMS_PROOF_DEBUG_CONSOLE="$PMS_PROOF_DEBUG_CONSOLE"
[ -z "${PMS_SPIKE_IMAGE:-}" ] || set -- "$@" PMS_SPIKE_IMAGE="$PMS_SPIKE_IMAGE"
[ -z "${PMS_SPIKE_PORT:-}" ] || set -- "$@" PMS_SPIKE_PORT="$PMS_SPIKE_PORT"

launcher_pid=
first_signal=
interrupted=
forward() {
  interrupted=1
  [ -z "$first_signal" ] || return 0
  first_signal=$1
  [ -z "$launcher_pid" ] || kill -s "$first_signal" "$launcher_pid" 2>/dev/null
}
trap 'forward INT' INT
trap 'forward TERM' TERM
trap 'forward HUP' HUP

# Environment values cannot contain NUL. This framing preserves whitespace verbatim.
printf '%s\000' "${PMS_PROOF_DIR:-}" "${DOCKER_HOST:-}" "${DOCKER_CONTEXT:-}" \
  "${DOCKER_CONFIG:-}" "${PLAYWRIGHT_BROWSERS_PATH:-}" | (
  unset PMS_PROOF_DIR DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG PLAYWRIGHT_BROWSERS_PATH
  exec env -i "$@" node --disable-warning=ExperimentalWarning spike/proof.mjs
) &
launcher_pid=$!
[ -z "$first_signal" ] || kill -s "$first_signal" "$launcher_pid" 2>/dev/null

# A trapped signal interrupts wait. Wait again for the launcher to finish cleaning up.
while :; do
  interrupted=
  wait "$launcher_pid"
  status=$?
  [ -z "$interrupted" ] && exit "$status"
done
