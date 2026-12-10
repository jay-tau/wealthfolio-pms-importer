#!/bin/sh

set -- PATH="$PATH" HOME="$HOME"
[ -z "${PMS_PROOF_DIR:-}" ] || set -- "$@" PMS_PROOF_DIR="$PMS_PROOF_DIR"
[ -z "${PMS_PROOF_OFFLINE_ONLY:-}" ] || set -- "$@" PMS_PROOF_OFFLINE_ONLY="$PMS_PROOF_OFFLINE_ONLY"
[ -z "${PMS_PROOF_DEBUG_CONSOLE:-}" ] || set -- "$@" PMS_PROOF_DEBUG_CONSOLE="$PMS_PROOF_DEBUG_CONSOLE"
[ -z "${PMS_SPIKE_IMAGE:-}" ] || set -- "$@" PMS_SPIKE_IMAGE="$PMS_SPIKE_IMAGE"
[ -z "${PMS_SPIKE_PORT:-}" ] || set -- "$@" PMS_SPIKE_PORT="$PMS_SPIKE_PORT"
exec env -i "$@" node --disable-warning=ExperimentalWarning spike/proof.mjs
