# infino-20261221 · m8gd.4xlarge · S3 · 1B · Infino 1.2.1

Infino 1.2.1, the published crate (`infino/` adapter), on the public bench setup: one AWS
m8gd.4xlarge (16 vCPU Graviton4, 64 GiB, us-east-1), table on S3, no data cache. Restart and
page-cache drop before every query, cold/hot/hot tries, 60 s cap, 3 rounds; each query takes its
median across rounds. CI run: https://github.com/infino-ai/searchbench/actions/runs/50756650181

| column | session | layout | median cold / hot (57 common queries) | answered | load | load CPU |
|---|---|--:|--:|--:|--:|--:|
| Infino 1.2.1 · S3 · no data cache | 2026-12-21 | 78 files, 72.0 GB | **381 / 202 ms** | 92 / 92 | 2,252 s | 8,935 s |

The 57 common queries are the ones every ranked engine of the public bench answers
(`hippo-20261105`); this set is shown beside those columns in `public-bench-with-infino`.

- `infino/results/infino_s3-release_otel_logs_1b.json`: the three rounds merged (median per query),
  with per-try S3 requests and CPU; `rounds.json` and `s3_requests.json` carry the per-round values.
- `infino/results/load/otel_logs_1b.s3.json`: the load record, rebuilt from the run log
  (`extra/box.log.gz`), since this run's box did not copy it back.
- `extra/round*.results.log.gz`: every query's answers per round; `extra/machine.txt`: the box.
