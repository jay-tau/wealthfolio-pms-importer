#!/bin/sh

set -- PATH="$PATH" HOME="$HOME"
[ -z "${PMS_PROOF_OFFLINE_ONLY:-}" ] || set -- "$@" PMS_PROOF_OFFLINE_ONLY="$PMS_PROOF_OFFLINE_ONLY"
[ -z "${PMS_PROOF_DEBUG_CONSOLE:-}" ] || set -- "$@" PMS_PROOF_DEBUG_CONSOLE="$PMS_PROOF_DEBUG_CONSOLE"
[ -z "${PMS_SPIKE_IMAGE:-}" ] || set -- "$@" PMS_SPIKE_IMAGE="$PMS_SPIKE_IMAGE"
[ -z "${PMS_SPIKE_PORT:-}" ] || set -- "$@" PMS_SPIKE_PORT="$PMS_SPIKE_PORT"
[ -z "${DOCKER_HOST:-}" ] || set -- "$@" DOCKER_HOST="$DOCKER_HOST"
[ -z "${DOCKER_CONTEXT:-}" ] || set -- "$@" DOCKER_CONTEXT="$DOCKER_CONTEXT"
[ -z "${DOCKER_CONFIG:-}" ] || set -- "$@" DOCKER_CONFIG="$DOCKER_CONFIG"
[ -z "${PLAYWRIGHT_BROWSERS_PATH:-}" ] || set -- "$@" PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH"
printf '%s' "${PMS_PROOF_DIR:-}" | (
  unset PMS_PROOF_DIR
  exec env -i "$@" node --disable-warning=ExperimentalWarning spike/proof.mjs
)
