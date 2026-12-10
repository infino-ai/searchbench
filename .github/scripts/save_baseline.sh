#!/usr/bin/env bash
# Save one run's Datadog BYOC results as the baseline Infino-only runs compare against.
#
#   save_baseline.sh <run dir>/datadog-byoc <dataset> <run url> <rounds>
#
# Merges the rounds (each query's per-try median, merge_rounds.mjs) into
# baselines/datadog-byoc/<dataset>/: datadog-byoc.json, the first round's query log with each result
# cut to its first lines (answers), and
# baseline.json (which run, when, how many rounds).
set -euo pipefail
src=$1 dataset=$2 run_url=$3 rounds=$4
HERE="$(cd "$(dirname "$0")" && pwd)"
dst="$HERE/../../baselines/datadog-byoc/$dataset"
mkdir -p "$dst"
files=()
for i in $(seq 1 99); do
    [[ -f "$src/round$i/datadog-byoc.json" ]] || break
    files+=("$src/round$i/datadog-byoc.json")
done
[[ ${#files[@]} -gt 0 ]] || { echo "no Datadog BYOC rounds under $src" >&2; exit 1; }
node "$HERE/merge_rounds.mjs" "$dst/datadog-byoc.json" "${files[@]}"
# The query log, each result cut to its first lines: the comparison reads only each query's text,
# its row count and a count query's value.
node -e '
const fs = require("fs");
const lines = fs.readFileSync(process.argv[1], "utf8").split("\n");
const out = []; let inResult = false, kept = 0;
for (const l of lines) {
  if (l.startsWith("===== Q")) { inResult = false; out.push(l); continue; }
  if (l === "----- result -----") { inResult = true; kept = 0; out.push(l); continue; }
  if (!inResult) { out.push(l); continue; }
  if (kept < 3 || l === "") { out.push(l); kept++; }
}
fs.writeFileSync(process.argv[2], out.join("\n"));
' "$src/round1/datadog-byoc.results.log" "$dst/datadog-byoc.results.log"
version=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$dst/datadog-byoc.json')).version ?? '')")
cat > "$dst/baseline.json" <<JSON
{
  "dataset": "$dataset",
  "engine": "Datadog BYOC",
  "version": "$version",
  "run": "$run_url",
  "saved": "$(date -u +%F)",
  "rounds": $rounds,
  "machine": "AWS m8gd.4xlarge, us-east-1, index on S3"
}
JSON
echo "saved $dst"
