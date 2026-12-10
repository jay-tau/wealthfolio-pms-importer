#!/bin/sh

set -f
IFS='
'
# List names only. A newline or empty name cannot be represented in this list.
names=$(awk 'BEGIN { for (k in ENVIRON) { if (k == "" || index(k, "\n")) exit 1; print k } }') || exit 1
set --
for name in $names; do
  case "$name" in
    PATH|HOME|DOCKER_HOST|DOCKER_CONTEXT|DOCKER_CONFIG|PLAYWRIGHT_BROWSERS_PATH) continue ;;
    PMS_PROOF_DIR) [ -n "$PMS_PROOF_DIR" ] && continue ;;
    PMS_PROOF_OFFLINE_ONLY) [ -n "$PMS_PROOF_OFFLINE_ONLY" ] && continue ;;
    PMS_PROOF_DEBUG_CONSOLE) [ -n "$PMS_PROOF_DEBUG_CONSOLE" ] && continue ;;
    PMS_SPIKE_IMAGE) [ -n "$PMS_SPIKE_IMAGE" ] && continue ;;
    PMS_SPIKE_PORT) [ -n "$PMS_SPIKE_PORT" ] && continue ;;
  esac
  set -- "$@" -u "$name"
done
exec env "$@" node --disable-warning=ExperimentalWarning spike/proof.mjs
