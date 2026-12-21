#!/usr/bin/env node
// Merge several rounds of one engine's driver results into one, as the published run sets do: each
// query's time on each try is the median across rounds, and so are its object-store GETs and bytes
// and its CPU seconds.
//
//   node .github/scripts/merge_rounds.mjs <out.json> <round1.json> <round2.json>...
//
// Load time, data size and the other fields come from the first round (the one that loaded). A try
// takes the median of the rounds that have a number for it, when at least half of them do; a
// timed-out try counts as its cap. `rounds` records each round's per-query [cold, hot] for the
// spread.

import { readFileSync, writeFileSync } from 'node:fs';

const [outPath, ...paths] = process.argv.slice(2);
if (!outPath || !paths.length) {
  console.error('usage: merge_rounds.mjs <out.json> <round.json>...');
  process.exit(2);
}
const rounds = paths.map(p => JSON.parse(readFileSync(p, 'utf8')));
const first = rounds[0];
const ids = first.query_tags.map(t => t.id);
for (const r of rounds.slice(1)) {
  const other = r.query_tags.map(t => t.id).join();
  if (other !== ids.join()) throw new Error('rounds ran different query lists');
}

const median = xs => {
  const v = xs.filter(x => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length || v.length * 2 < xs.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

const merged = { ...first };
merged.result = ids.map((_, q) => {
  const tries = Math.max(...rounds.map(r => (r.result[q] || []).length));
  return Array.from({ length: tries }, (_, t) => median(rounds.map(r => (r.result[q] || [])[t])));
});
if (rounds.some(r => Array.isArray(r.s3))) {
  merged.s3 = ids.map((_, q) => {
    const tries = Math.max(...rounds.map(r => ((r.s3 || [])[q] || []).length), 0);
    if (!tries) return null;
    return Array.from({ length: tries }, (_, t) => {
      const at = rounds.map(r => ((r.s3 || [])[q] || [])[t]);
      const gets = median(at.map(v => (Array.isArray(v) ? v[0] : null)));
      const bytes = median(at.map(v => (Array.isArray(v) ? v[1] : null)));
      return gets === null || bytes === null ? null : [Math.round(gets), Math.round(bytes)];
    });
  });
}
if (rounds.some(r => Array.isArray(r.cpu))) {
  merged.cpu = ids.map((_, q) => {
    const tries = Math.max(...rounds.map(r => ((r.cpu || [])[q] || []).length), 0);
    return Array.from({ length: tries }, (_, t) => median(rounds.map(r => ((r.cpu || [])[q] || [])[t])));
  });
}
const hotOf = tries => {
  const v = (tries || []).slice(1).filter(x => typeof x === 'number');
  return v.length ? Math.min(...v) : null;
};
merged.rounds = Object.fromEntries(ids.map((id, q) => [id, rounds.map(r => [(r.result[q] || [])[0] ?? null, hotOf(r.result[q])])]));
merged.comment = `Per-query, per-try median of ${rounds.length} round(s).`;
writeFileSync(outPath, JSON.stringify(merged, null, 1));
console.log(`merged ${rounds.length} round(s) of ${ids.length} queries -> ${outPath}`);
