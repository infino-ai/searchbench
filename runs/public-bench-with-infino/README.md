# public-bench-with-infino · m8gd.4xlarge · S3 · 1B

The public bench's S3 columns ([`hippo-20261105`](../hippo-20261105/README.md)) with Infino 1.2.1
([`infino-20261221`](../infino-20261221/README.md)) added. Composed, not copied: `run.json` lists the
two sets. Every engine ran on its own m8gd.4xlarge with the same protocol. This set is the one the
leaderboard (`leaderboard/run-set`) shows.

Geomean over the 57 queries every ranked engine answers:

| engine | median cold / hot | answered |
|---|--:|--:|
| Infino 1.2.1 | **381 / 202 ms** | 92 / 92 |
| Datadog BYOC 0.1.36 | 515 / 338 ms | 77 / 92 |
| ClickHouse 26.10 | 1,343 / 894 ms | 70 / 92 |
| OpenSearch 3.8 | 6,089 / 265 ms\* | 83 / 92 |
| DuckDB 2.0 | 7,769 / 6,683 ms | 70 / 92 |

\* OpenSearch's hot tries read its local file cache, not S3; compare its cold figure. Loki 3.7.9 ran
with a 600 s cap and is not ranked.
