#!/usr/bin/env node
// Compare an engine under test with a baseline from driver results (lib/benchmark.sh output), as
// Markdown for a CI run summary: what to work on, not only who wins.
//
//   node .github/scripts/compare_engines.mjs <engine.json> <baseline.json> > summary.md
//
// Each <results.json> may have a sibling <results>.results.log (the driver's query-output log). It
// gives each query's text and answer: the count itself for a count query (one integer), else the
// number of rows returned.
//
// The baseline (the second results file) is ×1.00. Every ratio is engine / baseline with 10 ms
// smoothing, (10 ms + engine) / (10 ms + baseline), the results page's per-query ratio: below ×1 the
// engine is faster, above ×1 slower. The headline is the geometric mean of the per-query ratios over
// the queries both answered without a timeout. Hot = the fastest of tries 2..n, cold = try 1.

import { readFileSync, existsSync } from 'node:fs';

const paths = process.argv.slice(2);
if (paths.length !== 2) {
  console.error('usage: compare_engines.mjs <engine.json> <baseline.json>');
  process.exit(2);
}

const cap = Number(process.env.SEARCHBENCH_QUERY_TIMEOUT || 60);
const SMOOTH = 0.01;
const SLOWEST = Number(process.env.COMPARE_SLOWEST || 20);

function load(path) {
  const r = JSON.parse(readFileSync(path, 'utf8'));
  const ids = r.query_tags.map(t => t.id);
  const tries = new Map(ids.map((id, i) => [id, r.result[i] || []]));
  const taskOf = new Map(r.query_tags.map(t => [t.id, t.task]));
  const answers = new Map(), texts = new Map(), outcomes = new Map();
  const log = path.replace(/\.json$/, '.results.log');
  if (existsSync(log)) {
    const re = /^===== Q(\d+) \(rows: ([^)]*)\) =====\n([\s\S]*?)^----- result -----\n([\s\S]*?)(?=^===== Q|(?![\s\S]))/gm;
    for (const m of readFileSync(log, 'utf8').matchAll(re)) {
      const id = `Q${m[1].padStart(2, '0')}`;
      const body = m[4].trim();
      texts.set(id, m[3].trim());
      outcomes.set(id, m[2]);
      answers.set(id, taskOf.get(id) === 'count' && /^\d+$/.test(body) ? body : m[2]);
    }
  }
  const s3 = new Map(ids.map((id, i) => [id, (r.s3 || [])[i] || null]));
  return { system: r.system, label: r.system.replace(/ \(.*\)$/, ''), raw: r, ids, tags: r.query_tags, tries, answers, texts, outcomes, s3 };
}

const engines = paths.map(load);
const [eng, base] = engines;
const ids = eng.ids;
const tagOf = new Map(eng.tags.map(t => [t.id, t]));
const num = v => (typeof v === 'number' ? v : null);
const cold = (e, id) => num((e.tries.get(id) || [])[0]);
const hot = (e, id) => {
  const vs = (e.tries.get(id) || []).slice(1).filter(v => typeof v === 'number');
  return vs.length ? Math.min(...vs) : null;
};
const isTimeout = v => v >= cap;
// Object-store [gets, bytes] of a try, when the adapter reports them (driver's s3[]). Hot = try 2,
// as the published run set counts it.
const s3Of = (e, id, t) => {
  const v = (e.s3.get(id) || [])[t];
  return Array.isArray(v) ? v : null;
};
const hotGets = (e, id) => s3Of(e, id, 1)?.[0] ?? null;
const hotBytes = (e, id) => s3Of(e, id, 1)?.[1] ?? null;
const fmtN = v => (v === null || v === undefined ? '—' : String(v));
const fmtMiB = v => (v === null || v === undefined ? '—' : `${(v / 2 ** 20).toFixed(1)}`);
const ok = v => v !== null && !isTimeout(v);
const ratio = (f, id) => {
  const x = f(eng, id), y = f(base, id);
  return ok(x) && ok(y) ? (SMOOTH + x) / (SMOOTH + y) : null;
};
const geomean = xs => (xs.length ? Math.exp(xs.reduce((s, x) => s + Math.log(x), 0) / xs.length) : null);
const shapeOf = id => {
  const t = tagOf.get(id) || {};
  return [t.task, t.filter, t.freq].filter(Boolean).join(' ');
};

const fmtS = v => (v === null ? '—' : v >= cap ? `>${cap} s` : v < 1 ? `${(v * 1000).toFixed(1)} ms` : `${v.toFixed(2)} s`);
const fmtX = v => (v === null || v === undefined ? '—' : `×${v.toFixed(2)}`);
const fmtBytes = b => (typeof b === 'number' ? `${(b / 2 ** 20).toFixed(0)} MiB` : '—');
const fmtLoad = s => (typeof s === 'number' ? `${s.toFixed(1)} s` : '—');
const cell = s => String(s).replace(/\s+/g, ' ').replace(/\|/g, '\\|');
const code = (s, n = 140) => {
  if (!s) return '—';
  const t = cell(s);
  return '`' + (t.length > n ? t.slice(0, n - 1) + '…' : t).replace(/`/g, "'") + '`';
};

const out = [];
// Engine / baseline over the queries both answered (no timeout).
const relative = f => {
  const rs = ids.map(id => ratio(f, id)).filter(v => v !== null);
  return { value: geomean(rs), common: rs.length };
};
const rHot = relative(hot), rCold = relative(cold);
const relOf = (e, r) => (e === base ? 1 : r.value);
const answered = e => ids.filter(id => ok(hot(e, id))).length;
// Median of cold - hot over answered queries: a large, uniform value is a fixed per-restart cost
// (process start, table open, metadata), not search work.
const coldPenalty = e => {
  const d = ids.filter(id => ok(hot(e, id)) && ok(cold(e, id))).map(id => cold(e, id) - hot(e, id)).sort((x, y) => x - y);
  return d.length ? d[Math.floor(d.length / 2)] : null;
};

out.push(`### ${eng.label} vs ${base.label} — ${eng.raw.dataset}`);
out.push('');
out.push(`${base.label} = ×1.00. ${eng.label}'s time relative to it: the geometric mean of ${eng.label} / ${base.label} per query, ` +
  `10 ms smoothing, over the queries both answered (hot ${rHot.common}, cold ${rCold.common} of ${ids.length}). ` +
  `Below ×1 ${eng.label} is faster.`);
out.push('');
// Hot GETs and MiB summed over the queries both engines answered with a hot count.
const s3Common = ids.filter(id => engines.every(e => ok(hot(e, id)) && hotGets(e, id) !== null));
const sumOf = (e, f) => (s3Common.length ? s3Common.reduce((a, id) => a + f(e, id), 0) : null);
out.push('| engine | version | hot vs baseline | cold vs baseline | median cold − hot | hot GETs | hot MiB | answered | load | data size |');
out.push('|---|---|---|---|---|---|---|---|---|---|');
for (const e of engines) {
  out.push(`| ${cell(e.system)} | ${cell(e.raw.version ?? '—')} | ${fmtX(relOf(e, rHot))} | ${fmtX(relOf(e, rCold))} | ${fmtS(coldPenalty(e))} | ${fmtN(sumOf(e, hotGets))} | ${fmtMiB(sumOf(e, hotBytes))} | ` +
    `${answered(e)} / ${ids.length} | ${fmtLoad(e.raw.load_time)} | ${fmtBytes(e.raw.data_size)} |`);
}
out.push('');
out.push(s3Common.length
  ? `Hot GETs and MiB: try 2's object-store requests and bytes, summed over the ${s3Common.length} queries both engines answered and reported.`
  : 'Object-store requests: not reported by both engines.');
out.push('');

// Answers.
const mismatches = ids.filter(id => {
  if (!ok(hot(eng, id)) || !ok(hot(base, id))) return false;
  const x = eng.answers.get(id), y = base.answers.get(id);
  return /^\d+$/.test(x ?? '') && /^\d+$/.test(y ?? '') && x !== y;
});
const compared = ids.filter(id => ok(hot(eng, id)) && ok(hot(base, id)) &&
  [eng, base].every(e => /^\d+$/.test(e.answers.get(id) ?? ''))).length;

// By shape: engine / baseline geomean per task and per filter (a filter like "or,minmatch" counts
// under each of its parts), slowest first.
function byShape(key) {
  const groups = new Map();
  for (const id of ids) {
    const t = tagOf.get(id) || {};
    for (const k of String(t[key] ?? '').split(',').filter(Boolean)) {
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(id);
    }
  }
  const rows = [...groups].map(([k, qs]) => {
    const h = qs.map(id => ratio(hot, id)).filter(v => v !== null);
    const c = qs.map(id => ratio(cold, id)).filter(v => v !== null);
    return { k, n: qs.length, both: h.length, hot: geomean(h), cold: geomean(c), qs };
  });
  return rows.sort((x, y) => (y.hot ?? 0) - (x.hot ?? 0));
}
out.push(`#### By query shape: ${eng.label} / ${base.label}`);
out.push('');
out.push(`Geomean of the per-query ratio over the queries both answered; above ×1 ${eng.label} is slower.`);
out.push('');
for (const key of ['task', 'filter']) {
  out.push(`| ${key} | queries (both answered) | hot | cold | queries |`);
  out.push('|---|---|---|---|---|');
  for (const r of byShape(key)) {
    out.push(`| ${r.k} | ${r.n} (${r.both}) | ${fmtX(r.hot)} | ${fmtX(r.cold)} | ${r.qs.join(' ')} |`);
  }
  out.push('');
}

// Slowest queries.
const ranked = ids.map(id => ({ id, h: ratio(hot, id), c: ratio(cold, id) }))
  .filter(r => r.h !== null || r.c !== null)
  .sort((x, y) => (y.h ?? 0) - (x.h ?? 0));
out.push(`#### Where ${eng.label} is slowest (hot)`);
out.push('');
out.push(`The ${Math.min(SLOWEST, ranked.length)} queries with the highest hot ratio.`);
out.push('');
out.push(`| query | shape | ${eng.label} hot | ${base.label} hot | hot ratio | hot GETs | hot MiB | ${eng.label} cold | ${base.label} cold | cold ratio | ${eng.label} query |`);
out.push('|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of ranked.slice(0, SLOWEST)) {
  out.push(`| ${r.id} | ${shapeOf(r.id)} | ${fmtS(hot(eng, r.id))} | ${fmtS(hot(base, r.id))} | ${fmtX(r.h)} | ${fmtN(hotGets(eng, r.id))} / ${fmtN(hotGets(base, r.id))} | ${fmtMiB(hotBytes(eng, r.id))} / ${fmtMiB(hotBytes(base, r.id))} | ` +
    `${fmtS(cold(eng, r.id))} | ${fmtS(cold(base, r.id))} | ${fmtX(r.c)} | ${code(eng.texts.get(r.id))} |`);
}
out.push('');
const coldRanked = [...ranked].filter(r => r.c !== null).sort((x, y) => y.c - x.c).slice(0, 10);
out.push(`#### Where ${eng.label} is slowest (cold)`);
out.push('');
out.push(`| query | shape | ${eng.label} cold | ${base.label} cold | cold ratio | hot ratio |`);
out.push('|---|---|---|---|---|---|');
for (const r of coldRanked) {
  out.push(`| ${r.id} | ${shapeOf(r.id)} | ${fmtS(cold(eng, r.id))} | ${fmtS(cold(base, r.id))} | ${fmtX(r.c)} | ${fmtX(r.h)} |`);
}
out.push('');

// Answers that differ.
out.push('#### Answers');
out.push('');
out.push(!compared
  ? 'Not compared: a results log is missing.'
  : mismatches.length
    ? `Differ on ${mismatches.length} of ${compared} queries. A count query compares the count; any other compares ` +
      'rows returned, so a top-k query agrees whenever both return k rows.'
    : `Agree on all ${compared} queries both engines answered.`);
out.push('');
if (mismatches.length) {
  out.push(`| query | shape | ${eng.label} | ${base.label} | ${eng.label} query |`);
  out.push('|---|---|---|---|---|');
  for (const id of mismatches) {
    out.push(`| ${id} | ${shapeOf(id)} | ${eng.answers.get(id)} | ${base.answers.get(id)} | ${code(eng.texts.get(id))} |`);
  }
  out.push('');
}

// Queries an engine did not answer.
out.push('#### Not answered');
out.push('');
for (const e of engines) {
  const missing = ids.filter(id => !ok(hot(e, id)));
  if (!missing.length) { out.push(`- **${e.label}:** none`); continue; }
  const why = id => {
    const h = hot(e, id);
    if (h !== null && isTimeout(h)) return 'timeout';
    if ((e.texts.get(id) || '').startsWith('UNSUPPORTED')) return 'unsupported';
    return e.outcomes.get(id) === 'err' ? 'error' : 'no time';
  };
  out.push(`- **${e.label}:** ${missing.map(id => `${id} (${shapeOf(id)}: ${why(id)})`).join(', ')}`);
}
out.push('');

// Every query.
out.push('<details><summary>Per-query times and answers</summary>');
out.push('');
out.push(`| query | shape | ${eng.label} hot | ${eng.label} cold | ${base.label} hot | ${base.label} cold | hot ratio | cold ratio | hot GETs | hot MiB | answers |`);
out.push('|---|---|---|---|---|---|---|---|---|---|---|');
for (const id of ids) {
  const ans = [eng, base].map(e => (ok(hot(e, id)) ? e.answers.get(id) ?? '—' : '—')).join(' / ');
  out.push(`| ${id} | ${shapeOf(id)} | ${fmtS(hot(eng, id))} | ${fmtS(cold(eng, id))} | ${fmtS(hot(base, id))} | ` +
    `${fmtS(cold(base, id))} | ${fmtX(ratio(hot, id))} | ${fmtX(ratio(cold, id))} | ` +
    `${fmtN(hotGets(eng, id))} / ${fmtN(hotGets(base, id))} | ${fmtMiB(hotBytes(eng, id))} / ${fmtMiB(hotBytes(base, id))} | ${ans} |`);
}
out.push('');
out.push('</details>');
console.log(out.join('\n'));
