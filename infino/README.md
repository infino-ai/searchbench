# Infino

[Infino](https://github.com/infino-ai/infino) is an embedded search and analytics engine (Rust,
Apache-2.0): full-text (BM25), vector and SQL (Apache DataFusion) over tables on local disk or
object storage. This adapter links the `infino` crate into one Rust binary (`worker/`): the
long-lived worker, the loader and the query client. `./install` builds it against the infino
commit pinned in `worker/Cargo.lock`, or against an infino checkout given as `INFINO_SRC`.

## How it runs

- `./start` launches one long-lived worker (`infino-searchbench serve`) that holds an Infino connection;
  `./query` sends it SQL over a Unix socket. `./stop` ends it, so the driver's restart before each
  query makes try 1 cold; tries 2 and 3 reuse the connection's in-memory metadata.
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
  ServiceName, Body, ScopeName); the three map-typed attribute columns are not loaded. Body is
  full-text indexed with positions (phrases). Rows are appended in source order,
  `INFINO_APPEND_ROWS` (4M) per append, then the table is optimized (merged); `load_time` includes
  both. `./watch-load` follows progress.
- **Tokens:** the bench's tokens are the maximal ASCII alphanumeric runs of the lowercased Body.
  `INFINO_ANALYZER` picks Body's analyzer; the default, `split_by_non_alpha`, splits at every
  ASCII character outside `[A-Za-z0-9]` and lowercases, the same tokens.

## Queries

`queries.sql`, in Infino SQL. 89 of 92 run; Q13 (proximity) and Q48–Q49 (fuzzy top-k) are
unsupported.

| shape | Infino |
|---|---|
| term, AND, OR, phrase, negation | `text_match(Body, 'a b' [, 'and'])`, a quoted query is a phrase; answered from the index |
| prefix, suffix, infix, `c.che` | `Body ILIKE '%x%'` (answered from the term dictionary), then a token-boundary `regexp_like` |
| fuzzy | `sb_fuzzy(Body, 'connection', d)`, expanded by the adapter: an `ILIKE` prefilter on 2d+1 pieces of the term, then one regex over every token within Damerau-Levenshtein distance d (`./run expand < queries.sql` prints the SQL) |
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
| `INFINO_CACHE_DIR` | unset | disk cache for object-store reads; unset = no data cache |
| `INFINO_CACHE_BUDGET_BYTES` | engine default | disk-cache budget |
| `INFINO_ANALYZER` | `split_by_non_alpha` | Body's analyzer |
| `INFINO_APPEND_ROWS` | 4000000 | rows per append during load |
| `INFINO_TARGET_SUPERFILE_MB` | engine default | optimize's target file size |
| `INFINO_SRC` | unset | infino checkout `./install` builds against; unset, the commit in `worker/Cargo.lock` |

## CI comparison with Datadog BYOC

`.github/workflows/searchbench-aws.yml` runs this adapter and [`datadog-byoc/`](../datadog-byoc/README.md)
on the published run set's machine: one AWS m8gd.4xlarge (us-east-1) runs both engines one after
the other, corpus on the local NVMe disk, index on S3, a restart and page-cache drop before every
query. Dispatch it with a dataset (`otel_logs_1m`, `10m`, `100m` or `1b`), the engines, an infino
git ref to build (default `main`) and Body's analyzer (default `split_by_non_alpha`). At 1B, an
Infino-only run compares against the published Datadog BYOC column.

Results stay on the workflow run. The run summary has both engines' geomeans (the results page's,
over their common queries), load time and size, the median cold-minus-hot cost, Infino / Datadog
ratios by query shape, the slowest queries hot and cold with their SQL, answers that differ and
queries an engine did not answer; the artifacts hold the raw results and logs. `.github/aws/` holds
the box script and the launch, wait, fetch and terminate steps; the box powers itself off after a
time limit.
