# Sourced by the release workflow. read_retry runs a read-only command up to 5 times and prints
# only the stdout of the attempt that succeeded, so an error body a failed attempt wrote to stdout
# (gh api does) never mixes into the result. It returns 1 when every attempt failed, or when
# printing the result failed (a full disk, say): set -e doesn't apply to a function called
# before "||", so the failure is returned here.
read_retry() {
  local attempt out
  for attempt in 1 2 3 4 5; do
    if out=$("$@"); then
      printf '%s\n' "$out" || return 1
      return 0
    fi
    if [ "$attempt" -lt 5 ]; then sleep "${READ_RETRY_DELAY:-$((attempt * 5))}"; fi
  done
  return 1
}
