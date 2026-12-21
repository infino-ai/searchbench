# Infino

[Infino](https://github.com/infino-ai/infino) is an embedded search and analytics engine (Rust,
Apache-2.0): full-text (BM25), vector and SQL (Apache DataFusion) over tables on local disk or
object storage. This adapter links the `infino` crate into one Rust binary (`worker/`): the
long-lived worker, the loader and the query client. `./install` builds it against the published
`infino` crate at the version `worker/Cargo.lock` pins (1.2.1), or against an infino checkout given
as `INFINO_SRC`.

## How it runs

- `./start` launches one long-lived worker (`infino-searchbench serve`) that holds an Infino connection;
  `./query` sends it SQL over a Unix socket. `./stop` ends it, so the driver's restart before each
  query makes try 1 cold; tries 2 and 3 reuse the connection's in-memory metadata. At start, untimed,
  the worker opens the table's metadata, runs `SELECT 1` to set up the SQL engine, and runs
  `SELECT count(*) FROM otel_logs`, a search matching every row: the same as the Datadog BYOC
  adapter's `./check`, which runs a `match_all` search with `size: 0` after every restart before the
  driver times the cold query. None reads table data (Infino answers the count from its manifest), as
  every engine has its metadata open and its query layer up before it serves.
- **Timing:** the worker times `query_sql` plus formatting the result rows; not process startup
  or the socket round trip.
- **Object-store requests:** each try also reports the GETs (foreground, background and HEADs;
  hedged duplicates are not counted) and bytes it caused, from the connection's usage ledger, as a
  `SEARCHBENCH_S3=<gets>,<bytes>` tag; the driver records them as `s3[]` beside `result[]`.
- **Storage:** `INFINO_URI` is a local directory (default `infino/.data/db`) or an object-store URI
  (`s3://bucket/prefix`, credentials from the usual AWS environment). With no `INFINO_CACHE_DIR`
  the engine reads object storage directly and caches no data on disk, so every try reads the
  store. With one, the cache is emptied on every `./start` (set `INFINO_KEEP_CACHE=yes` to keep it).
- **Load:** the seven columns the queries read (Timestamp, TraceId, SeverityText, SeverityNumber,
  ServiceName, Body, ScopeName); the three map-typed attribute columns are not loaded. The table
  indexes what Datadog BYOC's `index_config.json` does: Body full-text with positions (phrases);
  ServiceName, SeverityText and ScopeName as exact values (the `keyword` analyzer: filters and group
  keys); Timestamp and SeverityNumber with a range index (windows, `>=`, `ORDER BY Timestamp`). Rows are appended in source order,
  `INFINO_APPEND_ROWS` (4M) per append, then the table is optimized (merged); `load_time` includes
  both. `./watch-load` follows progress.
- **Tokens:** the bench's tokens are the maximal ASCII alphanumeric runs of the lowercased Body.
  Body's analyzer is `split_by_non_alpha`: it splits at every ASCII character outside `[A-Za-z0-9]`
  and lowercases, the same tokens.

## Queries

`queries.sql`, in plain Infino SQL: each query says what the bench asks, with no prefilter, rewrite
or shortcut standing in for an engine path, so a slow query is an engine finding.
All 92 run.

| shape | Infino |
|---|---|
| term, AND, OR, phrase, negation | `text_match(Body, 'a b' [, 'and'])`, a quoted query is a phrase; answered from the index |
| proximity (Q13) | `text_match(Body, '"failed order"~2')`: a phrase with slop, as Lucene's; answered from the index |
| fuzzy top-k (Q48–Q49) | `bm25_search(..., 'connection~1', 100)`: a fuzzy term, ranked as Lucene's fuzzy query (top 50 expansions, blended idf, edit boost) |
| prefix, suffix, `c.che` | `regexp_like(lower(Body), '(^\|[^a-z0-9])charg')`, with the bench's token boundaries; no prefilter |
| infix | `Body ILIKE '%nnec%'` |
| fuzzy | per-token `levenshtein` over `unnest(string_to_array(regexp_replace(lower(Body), '[^a-z0-9]+', ' ', 'g'), ' '))`; no prefilter |
| top-k (k = 100) | `bm25_search` / `bm25_search_prefix`; a `WHERE` on the function returns the top 100 among the rows it keeps (Q42, Q52, Q53) |
| group-by, recent, joins | plain SQL |

## Run

```bash
./install                                    # needs cargo; INFINO_SRC=<infino checkout> to build against one
# local disk
SEARCHBENCH_DATA_DIR=/data ./benchmark.sh --index
# S3, no data cache
INFINO_URI=s3://my-bucket/searchbench/otel_logs_1b AWS_REGION=us-east-1 \
  SEARCHBENCH_DATA_DIR=/data ./benchmark.sh --index
```

`SEARCHBENCH_VERSION` defaults to the storage (`local` or `s3`), so local and S3 results and load
records stay apart.

| env | default | |
|---|---|---|
| `INFINO_URI` | `infino/.data/db` | table root: a path or `s3://…` |
| `INFINO_CACHE_DIR` | unset | disk cache for object-store reads; unset = no data cache, and only metadata (manifest, footers, page and dictionary indexes) is kept between queries |
| `INFINO_CACHE_BUDGET_BYTES` | engine default | disk-cache budget |
| `INFINO_KEYWORD_COLUMNS` | `servicename,severitytext,scopename` | columns given a `keyword` full-text index |
| `INFINO_RANGE_COLUMNS` | `timestamp,severitynumber` | columns given a range index |
| `INFINO_APPEND_ROWS` | 4000000 | rows per append during load |
| `INFINO_TARGET_SUPERFILE_MB` | engine default | optimize's target file size |
| `INFINO_SRC` | unset | infino checkout `./install` builds against; unset, the crates.io release in `worker/Cargo.lock` |

## CI comparison with Datadog BYOC

`.github/workflows/searchbench-aws.yml` runs this adapter on the published run set's machine, one
AWS m8gd.4xlarge (us-east-1), corpus on the local NVMe disk, index on S3, a restart and page-cache
drop before every query. After the load, 3 query rounds (the `rounds` input) run, and each query's
per-try median across rounds is reported, as the published run sets do. It runs only when
dispatched by hand (Actions → SearchBench on AWS → Run workflow), with a dataset (`otel_logs_1m`,
`10m`, `100m` or `1b`) and an infino git ref to build (default `main`), or `release` for the published crate the lock pins.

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
results.

`.github/aws/` holds the box script and the launch, wait, fetch and terminate steps; the box powers
itself off after a time limit.
