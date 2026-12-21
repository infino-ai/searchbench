#!/usr/bin/env node
// The leaderboard page: who is faster, at a glance, over one run set's columns.
//
//   node leaderboard/build.mjs runs/<set> <out.html>        (from the repository root)
//
// A run set is a directory of columns (<engine>/results/*.json, names.json, rounds.json,
// s3_requests.json; see runs/README.md) or a composed one (run.json "compose": [<set>, ...]).
// Per query and engine: cold and hot are the medians across rounds (hot = the faster of tries 2-3
// in each round) when rounds.json has them, else the per-try medians in the results file. The
// ranking is the geomean over the queries every ranked column answers, as the published run set
// computes it. A column run with a longer timeout cap than the others is shown, not ranked; a
// column whose hot tries make no object-store requests is ranked cold only.

import fs from 'node:fs';
import path from 'node:path';

const [setArg, outPath] = process.argv.slice(2);
if (!setArg || !outPath) {
  console.error('usage: node leaderboard/build.mjs runs/<set> <out.html>');
  process.exit(2);
}
const runsDir = path.dirname(path.resolve(setArg));
const readJson = (p, fallback = null) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback);

function sources(dir) {
  const run = readJson(path.join(dir, 'run.json'), {});
  if (!Array.isArray(run.compose)) return [{ dir, columns: null }];
  return run.compose.flatMap(src => {
    const id = typeof src === 'string' ? src : src.run;
    const cols = typeof src === 'string' ? null : src.columns;
    return sources(path.join(runsDir, id)).map(s => ({ ...s, columns: cols ?? s.columns }));
  });
}

const median = xs => {
  const v = xs.filter(x => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};
const minOf = xs => {
  const v = xs.filter(x => typeof x === 'number');
  return v.length ? Math.min(...v) : null;
};
const shortName = (display, version) => {
  const first = display.split(' · ')[0].trim();
  if (/\d/.test(first)) return first;
  const v = String(version || '').split(/[\s(]/)[0].replace(/^v/, '');
  return v ? `${first} ${v.split('.').slice(0, 2).join('.')}` : first;
};

const engines = [];
const runSet = readJson(path.join(setArg, 'run.json'), {});
for (const { dir, columns } of sources(path.resolve(setArg))) {
  const names = readJson(path.join(dir, 'names.json'), {});
  const rounds = readJson(path.join(dir, 'rounds.json'), {});
  const s3req = readJson(path.join(dir, 's3_requests.json'), {});
  const details = readJson(path.join(dir, 'details.json'), {});
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const resDir = path.join(dir, ent.name, 'results');
    if (!ent.isDirectory() || ent.name === 'extra' || !fs.existsSync(resDir)) continue;
    for (const file of fs.readdirSync(resDir).filter(f => f.endsWith('.json'))) {
      const r = readJson(path.join(resDir, file));
      const key = `${r.dataset}/${r.system}`;
      const display = names[key] || names[r.system] || r.system;
      if (columns && !columns.includes(display)) continue;
      const loadDir = path.join(resDir, 'load');
      const load = fs.existsSync(loadDir)
        ? fs.readdirSync(loadDir).filter(f => f.endsWith('.json')).map(f => readJson(path.join(loadDir, f)))[0]
        : null;
      const rq = (rounds[key] || {}).queries || r.rounds || null;
      const s3q = (s3req[key] || {}).queries || null;
      const queries = {};
      r.query_tags.forEach((t, i) => {
        const tries = r.result[i];
        if (!Array.isArray(tries) || typeof tries[0] !== 'number') return;
        let cold = tries[0], hot = minOf(tries.slice(1));
        if (rq && Array.isArray(rq[t.id])) {
          cold = median(rq[t.id].map(x => x[0])) ?? cold;
          hot = median(rq[t.id].map(x => x[1])) ?? hot;
        }
        const s3 = s3q ? s3q[t.id] : Array.isArray(r.s3) ? r.s3[i] : null;
        const cpu = Array.isArray(r.cpu) ? r.cpu[i] : null;
        queries[t.id] = {
          task: t.task, filter: t.filter, cold, hot,
          gets: Array.isArray(s3) && Array.isArray(s3[0]) ? s3[0][0] : null,
          bytes: Array.isArray(s3) && Array.isArray(s3[0]) ? s3[0][1] : null,
          hotGets: Array.isArray(s3) && Array.isArray(s3[1]) ? s3[1][0] : null,
          cpu: Array.isArray(cpu) && typeof cpu[0] === 'number' ? cpu[0] : null,
        };
      });
      const cap = r.timeout_cap || null;
      engines.push({
        key, display, name: shortName(display, r.version), version: r.version, date: r.date,
        details: details[key] || '', cap,
        loadTime: r.load_time, dataSize: r.data_size,
        units: r.storage_units || (load && load.storage_units) || null,
        loadCpu: (load && load.load_cpu) ?? r.load_cpu ?? null,
        queries,
      });
    }
  }
}

// Ranked columns: the 60 s cap the others ran with (a longer cap answers queries the others time out on).
const caps = engines.map(e => e.cap).filter(Boolean);
for (const e of engines) e.ranked = !e.cap || caps.length === engines.length;
const ranked = engines.filter(e => e.ranked);
// A column whose hot tries read no object storage at all serves them from a local cache.
for (const e of engines) {
  const q = Object.values(e.queries);
  const cold = q.reduce((s, x) => s + (x.gets || 0), 0), hot = q.reduce((s, x) => s + (x.hotGets || 0), 0);
  e.hotFromLocalCache = q.some(x => x.hotGets !== null) && cold > 0 && hot === 0;
}

const allIds = [...new Set(engines.flatMap(e => Object.keys(e.queries)))].sort();
const taskOf = id => engines.map(e => e.queries[id]).find(Boolean).task;
const answeredBy = (id, cols) => cols.every(e => e.queries[id] && typeof e.queries[id].hot === 'number');
const common = allIds.filter(id => answeredBy(id, ranked));

const out = {
  title: 'SearchBench',
  dataset: '1 billion OpenTelemetry log rows on S3',
  runSet: path.basename(path.resolve(setArg)),
  label: runSet.label || '',
  description: runSet.description || '',
  common,
  tasks: Object.fromEntries(allIds.map(id => [id, taskOf(id)])),
  engines,
};
const html = fs.readFileSync(new URL('./template.html', import.meta.url), 'utf8')
  .replace('/*__DATA__*/null', () => JSON.stringify(out).replace(/</g, '\\u003c'));
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, html);
const gm = xs => Math.exp(xs.reduce((s, x) => s + Math.log(x), 0) / xs.length);
console.log(`leaderboard: ${engines.length} columns, ${ranked.length} ranked, ${common.length} common queries -> ${outPath}`);
for (const e of ranked) {
  console.log(`  ${e.name.padEnd(24)} cold ${(gm(common.map(id => e.queries[id].cold)) * 1e3).toFixed(0).padStart(6)} ms  hot ${(gm(common.map(id => e.queries[id].hot)) * 1e3).toFixed(0).padStart(6)} ms${e.hotFromLocalCache ? '  (hot from local cache)' : ''}`);
}
