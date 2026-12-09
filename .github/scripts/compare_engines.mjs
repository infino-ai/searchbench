#!/usr/bin/env node
// Compare driver results (lib/benchmark.sh output) of two or more engines as Markdown.
//
//   node .github/scripts/compare_engines.mjs <results.json>... > summary.md
//
// Each <results.json> may have a sibling <results>.results.log (the driver's query-output log).
// From it the table takes each engine's answer per query: the count itself for a count query (its
// result is one integer), else the number of rows returned, and flags queries where they differ.
//
// Ranking is the results page's: the geometric mean of (10 ms + engine) / (10 ms + fastest),
// over the queries every engine answered without a timeout (frontend/common_geomean.mjs).
// Hot = the fastest of tries 2..n, cold = try 1.

import { readFileSync, existsSync } from 'node:fs';
import { commonGeomean } from '../../frontend/common_geomean.mjs';

const paths = process.argv.slice(2);
if (paths.length < 2) {
  console.error('usage: compare_engines.mjs <results.json> <results.json>...');
  process.exit(2);
}

const cap = Number(process.env.SEARCHBENCH_QUERY_TIMEOUT || 60);

const engines = paths.map(path => {
  const r = JSON.parse(readFileSync(path, 'utf8'));
  const ids = r.query_tags.map(t => t.id);
  const tries = new Map(ids.map((id, i) => [id, r.result[i] || []]));
  const taskOf = new Map(r.query_tags.map(t => [t.id, t.task]));
  const answers = new Map();
  const log = path.replace(/\.json$/, '.results.log');
  if (existsSync(log)) {
    const text = readFileSync(log, 'utf8');
    const re = /^===== Q(\d+) \(rows: ([^)]*)\) =====\n[\s\S]*?^----- result -----\n([\s\S]*?)(?=^===== Q|(?![\s\S]))/gm;
    for (const m of text.matchAll(re)) {
      const id = `Q${m[1].padStart(2, '0')}`;
      const body = m[3].trim();
      answers.set(id, taskOf.get(id) === 'count' && /^\d+$/.test(body) ? body : m[2]);
    }
  }
  return { system: r.system, label: r.system.replace(/ \(.*\)$/, ''), raw: r, ids, tags: r.query_tags, tries, answers };
});

const ids = engines[0].ids;
const tagOf = new Map(engines[0].tags.map(t => [t.id, t]));
const num = v => (typeof v === 'number' ? v : null);
const cold = (e, id) => num((e.tries.get(id) || [])[0]);
const hot = (e, id) => {
  const vs = (e.tries.get(id) || []).slice(1).filter(v => typeof v === 'number');
  return vs.length ? Math.min(...vs) : null;
};
const isTimeout = v => v >= cap;
const answered = (e, f) => ids.filter(id => {
  const v = f(e, id);
  return v !== null && !isTimeout(v);
}).length;

const gHot = commonGeomean(engines, ids, hot, isTimeout);
const gCold = commonGeomean(engines, ids, cold, isTimeout);

const fmtS = v => (v === null ? '—' : v >= cap ? `>${cap} s` : v < 1 ? `${(v * 1000).toFixed(1)} ms` : `${v.toFixed(2)} s`);
const fmtX = v => (v === null || v === undefined ? '—' : `×${v.toFixed(2)}`);
const fmtBytes = b => (typeof b === 'number' ? `${(b / 2 ** 20).toFixed(0)} MiB` : '—');
const fmtLoad = s => (typeof s === 'number' ? `${s.toFixed(1)} s` : '—');

const out = [];
out.push(`### ${engines.map(e => e.system).join(' vs ')} — ${engines[0].raw.dataset}`);
out.push('');
out.push(`Geomean: ratio to the fastest engine on each query, 10 ms smoothing, over the queries every engine ` +
  `answered (hot ${gHot.common} of ${gHot.total}, cold ${gCold.common} of ${gCold.total}). ×1.00 is best.`);
out.push('');
out.push('| engine | version | geomean hot | geomean cold | answered (hot) | load | data size |');
out.push('|---|---|---|---|---|---|---|');
for (const e of engines) {
  out.push(`| ${e.system} | ${e.raw.version ?? '—'} | ${fmtX(gHot.get(e.system))} | ${fmtX(gCold.get(e.system))} | ` +
    `${answered(e, hot)} / ${ids.length} | ${fmtLoad(e.raw.load_time)} | ${fmtBytes(e.raw.data_size)} |`);
}
out.push('');

const [a, b] = engines;
const mismatches = [];
const header = ['query', 'shape', ...engines.flatMap(e => [`${e.label} hot`, `${e.label} cold`])];
if (engines.length === 2) header.push(`hot ${a.label} / ${b.label}`);
header.push('answer (count or rows)', 'agree');
const lines = [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`];
for (const id of ids) {
  const t = tagOf.get(id) || {};
  const shape = [t.task, t.filter, t.freq].filter(Boolean).join(' ');
  const cells = [id, shape, ...engines.flatMap(e => [fmtS(hot(e, id)), fmtS(cold(e, id))])];
  if (engines.length === 2) {
    const ha = hot(a, id), hb = hot(b, id);
    cells.push(ha === null || hb === null || isTimeout(ha) || isTimeout(hb) ? '—' : fmtX((0.01 + ha) / (0.01 + hb)));
  }
  // An answer counts only from a query the engine ran: an unsupported one has no time.
  const rs = engines.map(e => (hot(e, id) === null ? '—' : e.answers.get(id) ?? '—'));
  const numeric = rs.every(r => /^\d+$/.test(r));
  const agree = numeric ? (rs.every(r => r === rs[0]) ? 'yes' : 'NO') : '—';
  if (agree === 'NO') mismatches.push(id);
  cells.push(rs.join(' / '), agree);
  lines.push(`| ${cells.join(' | ')} |`);
}

const compared = ids.filter(id => engines.every(e => hot(e, id) !== null && /^\d+$/.test(e.answers.get(id) ?? ''))).length;
out.push(!compared
  ? 'Answers not compared: a results log is missing.'
  : mismatches.length
    ? `Answers differ on ${mismatches.length} of ${compared} queries: ${mismatches.join(', ')}. A count query compares ` +
      'the count; any other compares rows returned, so a top-k query agrees whenever both return k rows.'
    : `Answers agree on all ${compared} queries both engines answered.`);
out.push('');
out.push('<details><summary>Per-query times</summary>');
out.push('');
out.push(...lines);
out.push('');
out.push('</details>');
console.log(out.join('\n'));
