#!/bin/bash
# EC2 user-data for a searchbench run (a template: .github/aws/bench.sh fills in the double-underscore names).
#
# One box for every engine of the run, so they are compared on the same hardware: the published run
# set's machine, m8gd.4xlarge (16 vCPU Graviton4, 64 GiB), Ubuntu 24.04 arm64, corpus on the local
# NVMe instance store, indexes on S3 in us-east-1. The engines run one after another, each alone:
# lib/benchmark.sh --index (round 1), then ROUNDS-1 more query passes, interleaved; between engines
# their containers and local data are removed and the page cache dropped. Results and logs go to
# s3://__BUCKET__/ci/__RUN_ID__/<engine>/round<k>/, the indexes are deleted, ok or error goes to the
# SSM parameter /searchbench/__RUN_ID__, and the box powers off (the instance terminates on shutdown).
set -Eeuo pipefail

RUN_ID=__RUN_ID__
ENGINES="__ENGINES__"
DATASET=__DATASET__
SB_SHA=__SB_SHA__
INFINO_REF=__INFINO_REF__
INFINO_REPO=__INFINO_REPO__
BUCKET=__BUCKET__
SAFETY_MINUTES=__SAFETY_MINUTES__
ROUNDS=__ROUNDS__

export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1 HOME=/root DEBIAN_FRONTEND=noninteractive
OUT=/mnt/local/out
LOG=/var/log/searchbench.log
INDEX_ROOT="s3://${BUCKET}/searchbench/${RUN_ID}"
DONE_PARAM="/searchbench/${RUN_ID}"
SB=/mnt/local/searchbench
exec > >(tee -a "$LOG") 2>&1

# A run that hangs still ends: the instance terminates on shutdown.
shutdown -h "+${SAFETY_MINUTES}" "searchbench safety limit"

stage() { echo "=== $(date -u +%FT%TZ) $*"; }

failed=""
finish() {
    local rc=$?
    trap - EXIT
    set +e
    [[ -n "$failed" && $rc -eq 0 ]] && rc=1
    stage "finish rc=$rc${failed:+ failed:$failed}"
    docker ps -q | xargs -r docker stop -t 30 >/dev/null 2>&1
    mkdir -p "$OUT"
    cp "$LOG" "$OUT/box.log"
    aws s3 cp --recursive --only-show-errors "$OUT" "s3://${BUCKET}/ci/${RUN_ID}/"
    aws s3 rm --recursive --only-show-errors "${INDEX_ROOT}/"
    aws ssm put-parameter --name "$DONE_PARAM" --type String --overwrite \
        --value "$([[ $rc -eq 0 ]] && echo ok || echo error)" >/dev/null
    shutdown -h now
}
trap finish EXIT

stage "local NVMe"
dev=$(lsblk -dno NAME,MODEL | awk '/Instance Storage/ {print "/dev/" $1; exit}')
[[ -n "$dev" ]] || { echo "no instance-store NVMe found"; exit 1; }
mkfs.ext4 -q -F "$dev"
mkdir -p /mnt/local
mount -o noatime "$dev" /mnt/local
mkdir -p "$OUT"

stage "packages"
apt-get update -q
apt-get install -y -q docker.io python3-venv python3-pip git jq unzip curl wget build-essential pkg-config
systemctl start docker
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip" -o /tmp/awscli.zip
unzip -q /tmp/awscli.zip -d /tmp && /tmp/aws/install
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
. /root/.cargo/env

stage "searchbench ${SB_SHA}"
git clone -q https://github.com/infino-ai/searchbench.git "$SB"
git -C "$SB" checkout -q "$SB_SHA"
python3 -m venv /opt/sbvenv
/opt/sbvenv/bin/pip install -q -r "$SB/lib/requirements.txt"

{
    echo "instance_type=$(curl -fsS -H "X-aws-ec2-metadata-token: $(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)" http://169.254.169.254/latest/meta-data/instance-type)"
    echo "searchbench=${SB_SHA}"
    echo "engines=${ENGINES}"
    lscpu | grep -E '^(Model name|CPU\(s\)):'
    free -g | head -2
} > "$OUT/machine.txt"

# Builds happen before any engine runs, so no build overlaps a timed load or query.
if [[ " $ENGINES " == *" infino "* ]]; then
    stage "build infino: the published release"
    mkdir -p "$OUT/infino"
    # The release adapter: the crates.io version its Cargo.lock pins.
    (cd "$SB/infino" && ./install)
    cp "$SB/infino/worker/target/infino-build.txt" "$OUT/infino/infino-commit.txt"
fi
if [[ " $ENGINES " == *" infino-main "* ]]; then
    stage "build infino ${INFINO_REPO}@${INFINO_REF}"
    git clone -q "https://github.com/${INFINO_REPO}.git" /mnt/local/infino-src
    git -C /mnt/local/infino-src checkout -q "$INFINO_REF"
    mkdir -p "$OUT/infino-main"
    git -C /mnt/local/infino-src rev-parse HEAD > "$OUT/infino-main/infino-commit.txt"
    # The infino-main adapter, built against the checkout at the ref.
    (cd "$SB/infino-main" && INFINO_SRC=/mnt/local/infino-src ./install)
fi
if [[ " $ENGINES " == *" datadog-byoc "* ]]; then
    stage "build the Datadog BYOC ingest client"
    (cd "$SB/datadog-byoc" && ./client/build.sh)
fi

# Corpus once, shared by every engine.
stage "corpus ${DATASET}"
export SEARCHBENCH_PYTHON=/opt/sbvenv/bin/python
export SEARCHBENCH_DATASET="$DATASET"
SEARCHBENCH_DATA_DIR="/mnt/local/corpus/${DATASET}" "$SB/lib/download-otel-logs"

run_engine() {   # $1 engine, $2 round; runs in a subshell so its settings stay its own
    local engine="$1" round="$2"
    export SEARCHBENCH_DATA_DIR=/mnt/local/corpus SEARCHBENCH_SKIP_DOWNLOAD=yes
    export SEARCHBENCH_RESULTS="$OUT/${engine}/round${round}/${engine}.json"
    # CPU seconds per try and for the load, as the published columns record them.
    export SEARCHBENCH_RESTART=yes SEARCHBENCH_TRIES=3 SEARCHBENCH_QUERY_TIMEOUT=60 SEARCHBENCH_COLD_TIMEOUT=60 SEARCHBENCH_CPU=on
    case "$engine" in
        infino)
            export INFINO_URI="${INDEX_ROOT}/infino/db"
            ;;
        infino-main)
            # lib/benchmark.sh --index runs ./install again: build against the same checkout.
            export INFINO_SRC=/mnt/local/infino-src
            export INFINO_URI="${INDEX_ROOT}/infino-main/db"
            ;;
        datadog-byoc)
            # The published column's ingest path: the Rust client, 16 processes, in-memory indexing.
            export QW_STORAGE=s3 QW_S3_ROOT="${INDEX_ROOT}/datadog-byoc" QW_DATA_DIR=/mnt/local/qw-data
            export QW_INGEST=http SEARCHBENCH_LOAD_CLIENT=rust SEARCHBENCH_LOAD_PROCESSES=16
            export QW_ENABLE_IN_MEMORY_INDEXING=true
            if [[ "$DATASET" != otel_logs_1m ]]; then
                # The published 1B column's ingest and index settings
                # (runs/hippo-20261105/extra/datadog-byoc-c30/run.sh). From 10M up, the defaults'
                # shard throughput cannot keep up with 16 ingest processes ("no shards available").
                export QW_MIN_SHARDS=48 QW_SHARD_THROUGHPUT_LIMIT=20mb QW_COMMIT_TIMEOUT_SECS=30
                export QW_SPLIT_NUM_DOCS=10000000 QW_MERGE_POLICY=stable_log QW_VALIDATE_DOCS=off
                export QW_INGEST_QUEUE_MEMORY=32GiB QW_INGEST_QUEUE_DISK=80GiB
            fi
            # A query-only round serves the loaded index (on S3) from a searcher and metastore node.
            if (( round > 1 )); then mkdir -p "$QW_DATA_DIR"; touch "$QW_DATA_DIR/.searchbench-loaded"; fi
            ;;
        *) echo "unknown engine: $engine"; return 1 ;;
    esac
    mkdir -p "$OUT/$engine/round${round}"
    env | grep -E '^(SEARCHBENCH_|QW_|INFINO_|AWS_REGION)' | sort > "$OUT/${engine}/round${round}/environment.txt"
    cd "$SB/$engine"
    if (( round == 1 )); then ./benchmark.sh --index; else ./benchmark.sh; fi
    # The load record (load CPU, storage units) is written next to the adapter, not to
    # SEARCHBENCH_RESULTS: keep the loading round's copy.
    if (( round == 1 )) && [[ -d results/load ]]; then cp -r results/load "$OUT/$engine/load"; fi
}

# Leave nothing of one engine behind for the next: processes, containers, local data, page cache.
# The indexes stay on S3 for the next round.
clean_after() {   # $1 engine
    (cd "$SB/$1" && ./stop) >/dev/null 2>&1 || true
    docker ps -aq | xargs -r docker rm -f >/dev/null 2>&1 || true
    rm -rf /mnt/local/qw-data "$SB/infino/.data" "$SB/infino-main/.data"
    sync; echo 3 > /proc/sys/vm/drop_caches
}

# Round 1 loads each engine and queries it; rounds 2..ROUNDS query the loaded indexes again, the
# engines interleaved, so a slow stretch of S3 falls on both. The CI summary takes each query's
# per-try median across rounds, as the published run sets do.
for round in $(seq 1 "$ROUNDS"); do
    for engine in $ENGINES; do
        [[ " $failed " == *" $engine "* ]] && continue
        stage "round ${round}: ${engine} ${DATASET}"
        if ( run_engine "$engine" "$round" ); then
            stage "round ${round}: ${engine} done"
        else
            stage "round ${round}: ${engine} FAILED"
            failed+=" $engine"
        fi
        clean_after "$engine"
    done
done
