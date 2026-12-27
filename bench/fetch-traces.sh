#!/usr/bin/env bash
# Download real-world editing traces from josephg/editing-traces (CC BY 4.0).
set -euo pipefail
cd "$(dirname "$0")/data"
base=https://raw.githubusercontent.com/josephg/editing-traces/master/sequential_traces/ascii_only
for name in automerge-paper seph-blog1; do
  if [ ! -f "$name.json.gz" ]; then
    echo "fetching $name"
    curl -sSfL -o "$name.json.gz" "$base/$name.json.gz"
  fi
done
