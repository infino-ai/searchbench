# Infino (main)

The [`infino/`](../infino/README.md) adapter built against infino's `main` branch, or against any
infino checkout (`INFINO_SRC`), to bench unreleased engine work. Everything but the build is
`infino/`'s: the scripts, `queries.sql` and the worker source are links to it, so both adapters run
the same queries the same way. Only `worker/Cargo.toml`, `worker/Cargo.lock`, `install` and
`benchmark.sh` (engine name `Infino main`) are its own.

```bash
./install                                    # infino main at the commit worker/Cargo.lock pins
INFINO_SRC=<infino checkout> ./install       # or an infino checkout
```

See [`infino/README.md`](../infino/README.md) for how it runs, the queries and the settings.

## CI comparison with Datadog BYOC

`.github/workflows/searchbench-aws.yml` runs either adapter on the published run set's machine, one
AWS m8gd.4xlarge (us-east-1), corpus on the local NVMe disk, index on S3, a restart and page-cache
drop before every query. It runs only when dispatched by hand (Actions → SearchBench on AWS → Run
workflow), with a dataset (`otel_logs_1m`, `10m`, `100m` or `1b`) and an adapter: `infino-main`,
built from an infino git ref (`infino_ref`, default `main`; `infino_repo` for a fork), or
`infino`, the published release. After the load, 3 query rounds (the `rounds` input) run, and each
query's per-try median across rounds is reported, as the published run sets do; CPU seconds are
recorded per try and for the load.

By default only Infino runs, compared with the saved Datadog BYOC baseline for the dataset
([`baselines/`](../baselines/README.md); at 1B the published column). With `engines=both`,
[`datadog-byoc/`](../datadog-byoc/README.md) runs on the same box too, the engines interleaved round
by round, and `update_baseline` pushes its results as the dataset's new baseline on a branch to open
a PR from.

Results stay on the workflow run. Its summary page is the report, headline first: Infino's time
relative to Datadog BYOC (×1.00; the geomean of the per-query ratios over their common queries,
below ×1 Infino is faster), cold and hot, then where Infino is slower (query shapes and queries)
and where it is faster, then collapsed details: ratios by query shape, the slowest queries hot and
cold with their SQL and S3 GETs and bytes, answer differences, unanswered queries, and every query
with its spread across rounds. The headline is also a notice on the run page. The `report` artifact
holds `report.md` and `report.json`, the same numbers per query for agents and scripts
(`gh run download <run id> --repo infino-ai/searchbench -n report`), and both engines' merged
results (Infino's as `infino.json`, whichever adapter ran).

`.github/aws/` holds the box script and the launch, wait, fetch and terminate steps; the box powers
itself off after a time limit.
