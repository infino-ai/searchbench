#!/usr/bin/env node
// Compare an engine under test with a baseline from driver results (lib/benchmark.sh output): a
// Markdown report for people (headline first, details below) and a JSON report for agents, both from
// one data model, so they never disagree.
//
//   node .github/scripts/compare_engines.mjs <engine.json> <baseline.json> [--md report.md] [--json report.json]
//
// With neither option the Markdown goes to stdout. Optional context, from the environment, goes in
// the header and the JSON's `run`: RUN_URL, DATASET, ROUNDS, INFINO_REF, INFINO_COMMIT, NOTE,
// ARTIFACT_HINT (how to fetch the JSON).
//
// Each <results.json> may have a sibling <results>.results.log (the driver's query-output log). It
// gives each query's text and answer: the count itself for a count query (one integer), else the
// number of rows returned.
//
// The baseline (the second results file) is ×1.00. Every ratio is engine / baseline with 10 ms
// smoothing, (10 ms + engine) / (10 ms + baseline), the results page's per-query ratio: below ×1 the
// engine is faster, above ×1 slower. The headline is the geometric mean of the per-query ratios over
// the queries both answered without a timeout. Hot = the fastest of tries 2..n, cold = try 1. A
// results file merged from rounds (merge_rounds.mjs) also carries each round's [cold, hot].

import { readFileSync, existsSync, writeFileSync } from 'node:fs';

// --- arguments ---------------------------------------------------------------------------------

const args = process.argv.slice(2);
const opt = name => {
  const i = args.indexOf(name);
  if (i < 0) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const mdPath = opt('--md');
const jsonPath = opt('--json');
if (args.length !== 2) {
  console.error('usage: compare_engines.mjs <engine.json> <baseline.json> [--md out.md] [--json out.json]');
  process.exit(2);
}

const cap = Number(process.env.SEARCHBENCH_QUERY_TIMEOUT || 60);
const SMOOTH = 0.01;
/// Queries listed under "where to improve" and in the slowest-query tables.
const TOP = Number(process.env.COMPARE_TOP || 10);
const SLOWEST = Number(process.env.COMPARE_SLOWEST || 20);
/// A ratio this far from ×1 counts as a real difference in the headline lists.
const NOTABLE = 1.1;

// --- inputs ------------------------------------------------------------------------------------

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
  const rounds = r.rounds || null;
  return { system: r.system, label: r.system.replace(/ \(.*\)$/, ''), raw: r, ids, tags: r.query_tags, tries, answers, texts, outcomes, s3, rounds };
}

const engines = args.map(load);
const [eng, base] = engines;
const ids = eng.ids;
const tagOf = new Map(eng.tags.map(t => [t.id, t]));

// --- measures ----------------------------------------------------------------------------------

const num = v => (typeof v === 'number' ? v : null);
const cold = (e, id) => num((e.tries.get(id) || [])[0]);
const hot = (e, id) => {
  const vs = (e.tries.get(id) || []).slice(1).filter(v => typeof v === 'number');
  return vs.length ? Math.min(...vs) : null;
};
const isTimeout = v => v >= cap;
const ok = v => v !== null && !isTimeout(v);
// Object-store [gets, bytes] of a try (driver's s3[]). Hot = try 2, as the published run sets count.
const s3Of = (e, id, t) => {
  const v = (e.s3.get(id) || [])[t];
  return Array.isArray(v) ? v : null;
};
const hotGets = (e, id) => s3Of(e, id, 1)?.[0] ?? null;
const hotBytes = (e, id) => s3Of(e, id, 1)?.[1] ?? null;
const ratio = (f, id) => {
  const x = f(eng, id), y = f(base, id);
  return ok(x) && ok(y) ? (SMOOTH + x) / (SMOOTH + y) : null;
};
const geomean = xs => (xs.length ? Math.exp(xs.reduce((s, x) => s + Math.log(x), 0) / xs.length) : null);
const median = xs => {
  const v = xs.filter(x => x !== null).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : null;
};
const shapeOf = id => {
  const t = tagOf.get(id) || {};
  return [t.task, t.filter, t.freq].filter(Boolean).join(' ');
};
const whyMissing = (e, id) => {
  const h = hot(e, id);
  if (h !== null && isTimeout(h)) return 'timeout';
  if ((e.texts.get(id) || '').startsWith('UNSUPPORTED')) return 'unsupported';
  return e.outcomes.get(id) === 'err' ? 'error' : 'no time';
};
const answerOf = (e, id) => (ok(hot(e, id)) ? e.answers.get(id) ?? null : null);

// --- the model ---------------------------------------------------------------------------------

const relative = f => {
  const rs = ids.map(id => ratio(f, id)).filter(v => v !== null);
  return { ratio: geomean(rs), queries: rs.length };
};
const s3Common = ids.filter(id => engines.every(e => ok(hot(e, id)) && hotGets(e, id) !== null));
const sumOver = (e, f) => (s3Common.length ? s3Common.reduce((a, id) => a + f(e, id), 0) : null);
const coldPenalty = e => median(ids.filter(id => ok(hot(e, id)) && ok(cold(e, id))).map(id => cold(e, id) - hot(e, id)));

const engineSummary = (e, isBase) => ({
  label: e.label,
  system: e.system,
  version: e.raw.version ?? null,
  baseline: isBase,
  answered: ids.filter(id => ok(hot(e, id))).length,
  load_time_s: num(e.raw.load_time),
  data_size_bytes: num(e.raw.data_size),
  median_cold_minus_hot_s: coldPenalty(e),
  hot_gets_common: sumOver(e, hotGets),
  hot_bytes_common: sumOver(e, hotBytes),
  rounds: e.rounds ? Object.values(e.rounds)[0]?.length ?? null : 1,
});

function byShape(key) {
  const groups = new Map();
  for (const id of ids) {
    for (const k of String((tagOf.get(id) || {})[key] ?? '').split(',').filter(Boolean)) {
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(id);
    }
  }
  return [...groups]
    .map(([k, qs]) => {
      const h = qs.map(id => ratio(hot, id)).filter(v => v !== null);
      const c = qs.map(id => ratio(cold, id)).filter(v => v !== null);
      const s3 = qs.filter(id => s3Common.includes(id));
      const sum = (e, f) => (s3.length ? s3.reduce((a, id) => a + f(e, id), 0) : null);
      return {
        key: k, queries: qs, compared: h.length, hot_ratio: geomean(h), cold_ratio: geomean(c),
        s3_queries: s3.length,
        hot_gets: { engine: sum(eng, hotGets), baseline: sum(base, hotGets) },
        hot_bytes: { engine: sum(eng, hotBytes), baseline: sum(base, hotBytes) },
      };
    })
    .sort((a, b) => (b.hot_ratio ?? 0) - (a.hot_ratio ?? 0));
}

const side = (e, id) => ({
  cold_s: cold(e, id),
  hot_s: hot(e, id),
  hot_by_round_s: e.rounds?.[id]?.map(r => r[1]) ?? null,
  hot_gets: hotGets(e, id),
  hot_bytes: hotBytes(e, id),
  answer: answerOf(e, id),
  status: ok(hot(e, id)) ? 'ok' : whyMissing(e, id),
});

const queries = ids.map(id => {
  const t = tagOf.get(id) || {};
  const a = answerOf(eng, id), b = answerOf(base, id);
  const numeric = /^\d+$/.test(a ?? '') && /^\d+$/.test(b ?? '');
  return {
    id,
    task: t.task ?? null,
    filter: t.filter ?? null,
    freq: t.freq ?? null,
    sql: eng.texts.get(id) ?? null,
    baseline_query: base.texts.get(id) ?? null,
    engine: side(eng, id),
    baseline: side(base, id),
    hot_ratio: ratio(hot, id),
    cold_ratio: ratio(cold, id),
    answers_agree: numeric ? a === b : null,
  };
});
const qById = new Map(queries.map(q => [q.id, q]));

const env = process.env;
const report = {
  run: {
    url: env.RUN_URL || null,
    dataset: env.DATASET || eng.raw.dataset || null,
    rounds: env.ROUNDS ? Number(env.ROUNDS) : null,
    infino_ref: env.INFINO_REF || null,
    infino_commit: env.INFINO_COMMIT || null,
    note: env.NOTE || null,
  },
  method: {
    baseline: base.label,
    ratio: 'engine / baseline per query, (0.01 s + engine) / (0.01 s + baseline); below 1 the engine is faster',
    headline: 'geometric mean of the per-query ratios over the queries both answered without a timeout',
    hot: 'fastest of tries 2..n (per-try median across rounds when merged)',
    cold: 'try 1, after a restart and page-cache drop',
    s3: 'try 2 object-store GETs and bytes, as each adapter reports them',
    timeout_s: cap,
  },
  headline: {
    engine: eng.label,
    baseline: base.label,
    hot_ratio: relative(hot).ratio,
    cold_ratio: relative(cold).ratio,
    hot_queries: relative(hot).queries,
    cold_queries: relative(cold).queries,
    queries_total: ids.length,
    s3_common_queries: s3Common.length,
  },
  engines: [engineSummary(eng, false), engineSummary(base, true)],
  by_task: byShape('task'),
  by_filter: byShape('filter'),
  slowest_hot: queries.filter(q => q.hot_ratio !== null).sort((a, b) => b.hot_ratio - a.hot_ratio).slice(0, SLOWEST).map(q => q.id),
  slowest_cold: queries.filter(q => q.cold_ratio !== null).sort((a, b) => b.cold_ratio - a.cold_ratio).slice(0, SLOWEST).map(q => q.id),
  fastest_hot: queries.filter(q => q.hot_ratio !== null).sort((a, b) => a.hot_ratio - b.hot_ratio).slice(0, TOP).map(q => q.id),
  answer_differences: queries.filter(q => q.answers_agree === false).map(q => q.id),
  answers_compared: queries.filter(q => q.answers_agree !== null).length,
  not_answered: {
    engine: queries.filter(q => q.engine.status !== 'ok').map(q => ({ id: q.id, why: q.engine.status })),
    baseline: queries.filter(q => q.baseline.status !== 'ok').map(q => ({ id: q.id, why: q.baseline.status })),
  },
  queries,
};

// --- Markdown ----------------------------------------------------------------------------------

const fmtS = v => (v === null || v === undefined ? '—' : v >= cap ? `>${cap} s` : v < 1 ? `${(v * 1000).toFixed(1)} ms` : `${v.toFixed(2)} s`);
const fmtX = v => (v === null || v === undefined ? '—' : `×${v.toFixed(2)}`);
const fmtN = v => (v === null || v === undefined ? '—' : String(v));
const fmtMiB = v => (v === null || v === undefined ? '—' : (v / 2 ** 20).toFixed(1));
const fmtBytes = b => (typeof b === 'number' ? `${(b / 2 ** 20).toFixed(0)} MiB` : '—');
const fmtLoad = s => (typeof s === 'number' ? `${s.toFixed(1)} s` : '—');
const cell = s => String(s).replace(/\s+/g, ' ').replace(/\|/g, '\\|');
const code = (s, n = 140) => {
  if (!s) return '—';
  const t = cell(s);
  return '`' + (t.length > n ? t.slice(0, n - 1) + '…' : t).replace(/`/g, "'") + '`';
};
const spread = xs => {
  const v = (xs || []).filter(x => typeof x === 'number');
  return v.length > 1 ? `${fmtS(Math.min(...v))}–${fmtS(Math.max(...v))}` : '—';
};
const verdict = r => (r === null ? '—' : r < 1 / NOTABLE ? 'faster' : r > NOTABLE ? 'slower' : 'on par');

const H = report.headline, E = eng.label, B = base.label, run = report.run;
const md = [];
md.push(`## ${E} ${fmtX(H.hot_ratio)} hot · ${fmtX(H.cold_ratio)} cold vs ${B} (×1.00)`);
md.push('');
const ctx = [
  run.dataset,
  run.rounds ? `median of ${run.rounds} round${run.rounds > 1 ? 's' : ''}` : null,
  run.infino_ref ? `${E} \`${run.infino_ref}\`${run.infino_commit ? ` (\`${run.infino_commit.slice(0, 10)}\`)` : ''}` : null,
  run.url ? `[run](${run.url})` : null,
].filter(Boolean);
md.push(`${ctx.join(' · ')}. Below ×1 ${E} is faster. Hot: ${E} is ${verdict(H.hot_ratio)}; cold: ${verdict(H.cold_ratio)}.` +
  (run.note ? ` ${run.note}` : ''));
md.push('');
md.push(`| | hot vs ${B} | cold vs ${B} | median cold − hot | hot GETs | hot MiB | answered | load | size |`);
md.push('|---|---|---|---|---|---|---|---|---|');
for (const s of report.engines) {
  md.push(`| **${s.label}** | ${s.baseline ? '×1.00' : fmtX(H.hot_ratio)} | ${s.baseline ? '×1.00' : fmtX(H.cold_ratio)} | ` +
    `${fmtS(s.median_cold_minus_hot_s)} | ${fmtN(s.hot_gets_common)} | ${fmtMiB(s.hot_bytes_common)} | ` +
    `${s.answered} / ${ids.length} | ${fmtLoad(s.load_time_s)} | ${fmtBytes(s.data_size_bytes)} |`);
}
md.push('');
md.push(`Ratios over the ${H.hot_queries} queries both answered (cold ${H.cold_queries}); GETs and MiB summed over the ` +
  `${H.s3_common_queries} both reported. Answers ${report.answer_differences.length ? `differ on **${report.answer_differences.length}** of ${report.answers_compared}: ${report.answer_differences.join(', ')}` : `agree on all ${report.answers_compared} compared`}.`);
md.push('');

// By category: each task's geomean ratios and its object-store reads, in the summary itself.
md.push('### By category');
md.push('');
md.push(`| category | queries | hot vs ${B} | cold vs ${B} | hot | hot GETs (${E} / ${B}) | hot MiB (${E} / ${B}) |`);
md.push('|---|---|---|---|---|---|---|');
for (const g of report.by_task) {
  md.push(`| **${g.key}** | ${g.compared} / ${g.queries.length} | ${fmtX(g.hot_ratio)} | ${fmtX(g.cold_ratio)} | ` +
    `${g.compared ? verdict(g.hot_ratio) : 'not compared'} | ` +
    `${fmtN(g.hot_gets.engine)} / ${fmtN(g.hot_gets.baseline)} | ${fmtMiB(g.hot_bytes.engine)} / ${fmtMiB(g.hot_bytes.baseline)} |`);
}
md.push(`| **all** | ${H.hot_queries} / ${ids.length} | ${fmtX(H.hot_ratio)} | ${fmtX(H.cold_ratio)} | ${verdict(H.hot_ratio)} | ` +
  `${fmtN(report.engines[0].hot_gets_common)} / ${fmtN(report.engines[1].hot_gets_common)} | ` +
  `${fmtMiB(report.engines[0].hot_bytes_common)} / ${fmtMiB(report.engines[1].hot_bytes_common)} |`);
md.push('');
md.push(`Geomean of the per-query ratios within each category, over the queries both answered (compared / total); below ×1 ${E} is faster. ` +
  `GETs and MiB summed over the queries both reported.`);
md.push('');

// Where to improve: the slowest query shapes and queries, hot and cold.
const slowTasks = report.by_task.filter(g => (g.hot_ratio ?? 0) > NOTABLE);
const slowFilters = report.by_filter.filter(g => (g.hot_ratio ?? 0) > NOTABLE);
md.push(`### Where ${E} is slower`);
md.push('');
const shapeLine = (g, kind) => `${kind} **${g.key}** ${fmtX(g.hot_ratio)} hot, ${fmtX(g.cold_ratio)} cold (${g.compared} q)`;
const shapes = [...slowTasks.map(g => shapeLine(g, 'task')), ...slowFilters.map(g => shapeLine(g, 'filter'))];
md.push(shapes.length ? `- Shapes: ${shapes.join('; ')}.` : `- No query shape is more than ${fmtX(NOTABLE)} slower hot.`);
const worst = report.slowest_hot.slice(0, TOP).map(id => qById.get(id)).filter(q => q.hot_ratio > NOTABLE);
if (worst.length) {
  md.push(`- Queries (hot): ${worst.map(q => `${q.id} ${fmtX(q.hot_ratio)}`).join(', ')}.`);
}
const worstCold = report.slowest_cold.slice(0, TOP).map(id => qById.get(id));
if (worstCold.length) {
  md.push(`- Queries (cold): ${worstCold.map(q => `${q.id} ${fmtX(q.cold_ratio)}`).join(', ')}.`);
}
const best = report.fastest_hot.map(id => qById.get(id)).filter(q => q.hot_ratio < 1 / NOTABLE);
if (best.length) {
  md.push(`- ${E} is faster (hot) on: ${best.map(q => `${q.id} ${fmtX(q.hot_ratio)}`).join(', ')}.`);
}
md.push('');
if (env.ARTIFACT_HINT) {
  md.push(`Machine-readable: \`report.json\` (every number on this page, per query): ${env.ARTIFACT_HINT}`);
  md.push('');
}

// Details, collapsed.
const details = (summary, lines) => {
  md.push(`<details><summary>${summary}</summary>`, '', ...lines, '', '</details>', '');
};
const shapeTable = (key, rows) => [
  `| ${key} | queries (compared) | hot | cold | queries |`,
  '|---|---|---|---|---|',
  ...rows.map(g => `| ${g.key} | ${g.queries.length} (${g.compared}) | ${fmtX(g.hot_ratio)} | ${fmtX(g.cold_ratio)} | ${g.queries.join(' ')} |`),
];
details(`By query shape (${E} / ${B})`, [
  `Geomean of the per-query ratios over the queries both answered; above ×1 ${E} is slower. A filter like \`or,minmatch\` counts under each part.`,
  '',
  ...shapeTable('task', report.by_task),
  '',
  ...shapeTable('filter', report.by_filter),
]);
const slowRow = q => `| ${q.id} | ${shapeOf(q.id)} | ${fmtS(q.engine.hot_s)} | ${fmtS(q.baseline.hot_s)} | ${fmtX(q.hot_ratio)} | ` +
  `${fmtN(q.engine.hot_gets)} / ${fmtN(q.baseline.hot_gets)} | ${fmtMiB(q.engine.hot_bytes)} / ${fmtMiB(q.baseline.hot_bytes)} | ` +
  `${fmtS(q.engine.cold_s)} | ${fmtS(q.baseline.cold_s)} | ${fmtX(q.cold_ratio)} | ${code(q.sql)} |`;
const slowHead = [
  `| query | shape | ${E} hot | ${B} hot | hot ratio | hot GETs | hot MiB | ${E} cold | ${B} cold | cold ratio | ${E} SQL |`,
  '|---|---|---|---|---|---|---|---|---|---|---|',
];
details(`Slowest ${report.slowest_hot.length} queries, hot (with SQL, GETs and MiB: ${E} / ${B})`, [
  ...slowHead, ...report.slowest_hot.map(id => slowRow(qById.get(id))),
]);
details(`Slowest ${report.slowest_cold.length} queries, cold`, [
  ...slowHead, ...report.slowest_cold.map(id => slowRow(qById.get(id))),
]);
if (report.answer_differences.length) {
  details(`Answer differences (${report.answer_differences.length})`, [
    'A count query compares the count; any other compares rows returned, so a top-k query agrees whenever both return k rows.',
    '',
    `| query | shape | ${E} | ${B} | ${E} SQL |`,
    '|---|---|---|---|---|',
    ...report.answer_differences.map(id => qById.get(id)).map(q => `| ${q.id} | ${shapeOf(q.id)} | ${q.engine.answer} | ${q.baseline.answer} | ${code(q.sql)} |`),
  ]);
}
details('Not answered', [
  `- **${E}:** ${report.not_answered.engine.map(x => `${x.id} (${shapeOf(x.id)}: ${x.why})`).join(', ') || 'none'}`,
  `- **${B}:** ${report.not_answered.baseline.map(x => `${x.id} (${shapeOf(x.id)}: ${x.why})`).join(', ') || 'none'}`,
]);
details('Every query', [
  `| query | shape | ${E} hot | ${E} hot, rounds | ${B} hot | ${B} hot, rounds | hot ratio | ${E} cold | ${B} cold | cold ratio | hot GETs | hot MiB | answers |`,
  '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ...queries.map(q => `| ${q.id} | ${shapeOf(q.id)} | ${fmtS(q.engine.hot_s)} | ${spread(q.engine.hot_by_round_s)} | ${fmtS(q.baseline.hot_s)} | ` +
    `${spread(q.baseline.hot_by_round_s)} | ${fmtX(q.hot_ratio)} | ${fmtS(q.engine.cold_s)} | ${fmtS(q.baseline.cold_s)} | ${fmtX(q.cold_ratio)} | ` +
    `${fmtN(q.engine.hot_gets)} / ${fmtN(q.baseline.hot_gets)} | ${fmtMiB(q.engine.hot_bytes)} / ${fmtMiB(q.baseline.hot_bytes)} | ` +
    `${fmtN(q.engine.answer)} / ${fmtN(q.baseline.answer)} |`),
]);
md.push(`<sub>Method: ${report.method.ratio}; headline = ${report.method.headline}. Hot = ${report.method.hot}; cold = ${report.method.cold}. ` +
  `GETs = ${report.method.s3}. Timeout ${cap} s.</sub>`);

const text = md.join('\n') + '\n';
if (mdPath) writeFileSync(mdPath, text);
if (jsonPath) writeFileSync(jsonPath, JSON.stringify(report, null, 1) + '\n');
if (!mdPath && !jsonPath) process.stdout.write(text);
