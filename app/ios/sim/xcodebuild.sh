#!/usr/bin/env bash
# xcodebuild.sh <log> <arguments of xcodebuild>: keeps the log, and leaves what went wrong as annotations.
set -uo pipefail
log=$1
shift
xcodebuild "$@" 2>&1 | tee "$log"
status=${PIPESTATUS[0]}
if [ "$status" -ne 0 ]; then
  # What a test says of itself is left out: it comes out in the report.
  wrong=$(grep -E "error:|xcodebuild: |Could not" "$log" | grep -v -e "-\[SimTests" | sort -u | head -8)
  [ -n "$wrong" ] || wrong=$(grep -v '^[[:space:]]*$' "$log" | tail -1)
  while IFS= read -r line; do
    echo "::error title=xcodebuild::${line:0:400}"
  done <<<"$wrong"
fi
exit "$status"
