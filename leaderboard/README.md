# Leaderboard

The results site's front page: who is faster, at a glance, over one run set's columns, with the
typical query per kind of query and what each engine spends to answer (S3 requests and bytes, CPU,
storage, load). The per-query tables of every run set are under `details/`.

```bash
node leaderboard/build.mjs runs/<set> <out.html>   # from the repository root
```

`run-set` names the set the published page shows. `build.mjs` reads the set's columns (a composed
set's `compose` list included; see [`runs/README.md`](../runs/README.md)) and embeds them in
`template.html`, one self-contained file. Per query, cold and hot are the medians across rounds
(hot = the faster of tries 2-3 in each round); an engine's typical time is the geometric mean over
the queries every ranked column answers, as the published run set computes it. A column run with a
longer timeout cap is shown but not ranked, and a column whose hot tries make no S3 requests (a
local file cache) is ranked on first runs only.
