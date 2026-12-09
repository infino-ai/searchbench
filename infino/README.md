# Infino

[Infino](https://github.com/infino-ai/infino) is an embedded search and analytics engine (Rust,
Apache-2.0): full-text (BM25), vector and SQL (Apache DataFusion) over tables on local disk or
object storage. This adapter runs it through its Python package, `infino`, pinned in
`requirements.txt`.

## How it runs

- `./start` launches one long-lived worker (`adapter.py serve`) that holds an Infino connection;
  `./query` sends it SQL over a Unix socket. `./stop` ends it, so the driver's restart before each
  query makes try 1 cold; tries 2 and 3 reuse the connection's in-memory metadata.
- **Timing:** the worker times `query_sql` plus turning the Arrow result into rows; not process
  startup or the socket round trip.
- **Storage:** `INFINO_URI` is a local directory (default `infino/.data/db`) or an object-store URI
  (`s3://bucket/prefix`, credentials from the usual AWS environment). With no `INFINO_CACHE_DIR`
  the engine reads object storage directly and caches no data on disk, so every try reads the
  store. With one, the cache is emptied on every `./start` (set `INFINO_KEEP_CACHE=yes` to keep it).
- **Load:** the seven columns the queries read (Timestamp, TraceId, SeverityText, SeverityNumber,
  ServiceName, Body, ScopeName); the three map-typed attribute columns are not loaded. Body is
  full-text indexed with positions (phrases). Rows are appended in source order,
  `INFINO_APPEND_ROWS` (4M) per append, then the table is optimized (merged); `load_time` includes
  both. `./watch-load` follows progress.
- **Tokens:** the bench's tokens are the maximal ASCII alphanumeric runs of the lowercased Body.
  `INFINO_ANALYZER` picks Body's analyzer (default `pattern`: splits at characters outside
  `[A-Za-z0-9_]`, so it keeps `_` inside a token, unlike the bench).

## Queries

`queries.sql`, in Infino SQL. 89 of 92 run; Q13 (proximity) and Q48–Q49 (fuzzy top-k) are
unsupported.

| shape | Infino |
|---|---|
| term, AND, OR, phrase, negation | `text_match(Body, 'a b' [, 'and'])`, a quoted query is a phrase; answered from the index |
| prefix, suffix, infix, `c.che` | `Body ILIKE '%x%'` (answered from the term dictionary), then a token-boundary `regexp_like` |
| fuzzy | `sb_fuzzy(Body, 'connection', d)`, expanded by `adapter.py`: an `ILIKE` prefilter on 2d+1 pieces of the term, then one regex over every token within Damerau-Levenshtein distance d (`./adapter.py expand < queries.sql` prints the SQL) |
| top-k (k = 100) | `bm25_search` / `bm25_search_prefix`; a `WHERE` on the function returns the top 100 among the rows it keeps (Q42, Q52, Q53) |
| group-by, recent, joins | plain SQL |

## Run

```bash
./install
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
| `INFINO_CACHE_DIR` | unset | disk cache for object-store reads; unset = no data cache |
| `INFINO_CACHE_BUDGET_BYTES` | engine default | disk-cache budget |
| `INFINO_ANALYZER` | `pattern` | Body's analyzer |
| `INFINO_APPEND_ROWS` | 4000000 | rows per append during load |
| `INFINO_TARGET_SUPERFILE_MB` | engine default | optimize's target file size |
| `INFINO_PYTHON` | `infino/.venv/bin/python` | interpreter with `infino` and `pyarrow` |

## CI comparison with Datadog BYOC

`.github/workflows/infino-vs-datadog.yml` runs this adapter and [`datadog-byoc/`](../datadog-byoc/README.md)
on separate GitHub-hosted runners of one class (ubuntu-24.04: 4 vCPU, 16 GiB) over a corpus slice
(`otel_logs_1m` by default; 100k and 10m on dispatch), restarting each engine before every query so
try 1 is cold. The run summary ranks the two with the results page's geomean over their common
queries and compares their answers: the count for a count query, else the rows returned.
It runs on pull requests that touch either adapter or `lib/`, and on dispatch, where
`infino_ref` builds any infino branch, tag or SHA instead of the pinned release and
`infino_analyzer` picks Body's analyzer. Shared runners are noisy: these numbers are a regression
and correctness check, not the published benchmark.
