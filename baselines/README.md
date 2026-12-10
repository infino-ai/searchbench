# Baselines

Saved results Infino-only runs of `.github/workflows/searchbench-aws.yml` compare against, one
directory per engine and dataset. Each holds:

- `<engine>.json`: the driver's results, each query's per-try median across the run's rounds;
- `<engine>.results.log`: the first round's query log, each result cut to its first lines (the
  comparison reads only a query's text, its row count and a count query's value);
- `baseline.json`: which run produced it, when, and how many rounds.

A run with `engines=both` and `update_baseline` pushes a branch that replaces the dataset's
directory; open its PR to adopt it. At 1B, Infino-only runs use the published column in
`runs/hippo-20261105` instead.

| dataset | engine | run |
|---|---|---|
| otel_logs_1m | Datadog BYOC 0.1.36 | [48362624304](https://github.com/infino-ai/searchbench/actions/runs/48362624304), 3 rounds |
| otel_logs_10m | Datadog BYOC 0.1.36 | [48455464211](https://github.com/infino-ai/searchbench/actions/runs/48455464211), 3 rounds |
