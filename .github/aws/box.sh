#!/bin/bash
# EC2 user-data for one engine's searchbench run (a template: .github/aws/bench.sh fills in the double-underscore names).
#
# One engine per box, on the published run set's machine: m8gd.4xlarge (16 vCPU Graviton4, 64 GiB),
# Ubuntu 24.04 arm64, corpus on the local NVMe instance store, index on S3 in us-east-1.
# It runs lib/benchmark.sh --index for the engine, uploads results and logs to
# s3://__BUCKET__/ci/__RUN_ID__/__ENGINE__/, deletes the index, writes ok or error to the SSM
# parameter /searchbench/__RUN_ID__/__ENGINE__ and powers off (the instance terminates on shutdown).
set -Eeuo pipefail

RUN_ID=__RUN_ID__
ENGINE=__ENGINE__
DATASET=__DATASET__
SB_SHA=__SB_SHA__
INFINO_REF=__INFINO_REF__
INFINO_ANALYZER=__INFINO_ANALYZER__
BUCKET=__BUCKET__
SAFETY_MINUTES=__SAFETY_MINUTES__

export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1 HOME=/root DEBIAN_FRONTEND=noninteractive
OUT=/mnt/local/out
LOG=/var/log/searchbench.log
INDEX_ROOT="s3://${BUCKET}/searchbench/${RUN_ID}/${ENGINE}"
DONE_PARAM="/searchbench/${RUN_ID}/${ENGINE}"
exec > >(tee -a "$LOG") 2>&1

# A run that hangs still ends: the instance terminates on shutdown.
shutdown -h "+${SAFETY_MINUTES}" "searchbench safety limit"

stage() { echo "=== $(date -u +%FT%TZ) $*"; }

finish() {
    local rc=$?
    trap - EXIT
    set +e
    stage "finish rc=$rc"
    docker ps -q | xargs -r docker stop -t 30 >/dev/null 2>&1
    mkdir -p "$OUT"
    cp "$LOG" "$OUT/box.log"
    aws s3 cp --recursive --only-show-errors "$OUT" "s3://${BUCKET}/ci/${RUN_ID}/${ENGINE}/"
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
git clone -q https://github.com/infino-ai/searchbench.git /mnt/local/searchbench
git -C /mnt/local/searchbench checkout -q "$SB_SHA"
python3 -m venv /opt/sbvenv
/opt/sbvenv/bin/pip install -q -r /mnt/local/searchbench/lib/requirements.txt

{
    echo "instance_type=$(curl -fsS -H "X-aws-ec2-metadata-token: $(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)" http://169.254.169.254/latest/meta-data/instance-type)"
    echo "searchbench=${SB_SHA}"
    lscpu | grep -E '^(Model name|CPU\(s\)):'
    free -g | head -2
} > "$OUT/machine.txt"

export SEARCHBENCH_PYTHON=/opt/sbvenv/bin/python
export SEARCHBENCH_DATASET="$DATASET" SEARCHBENCH_DATA_DIR=/mnt/local/corpus
export SEARCHBENCH_RESULTS="$OUT/${ENGINE}.json"
export SEARCHBENCH_RESTART=yes SEARCHBENCH_TRIES=3 SEARCHBENCH_QUERY_TIMEOUT=60 SEARCHBENCH_COLD_TIMEOUT=60

case "$ENGINE" in
    infino)
        stage "infino ${INFINO_REF}"
        git clone -q https://github.com/infino-ai/infino.git /mnt/local/infino-src
        git -C /mnt/local/infino-src checkout -q "$INFINO_REF"
        git -C /mnt/local/infino-src rev-parse HEAD > "$OUT/infino-commit.txt"
        python3 -m venv /opt/infino-venv
        /opt/infino-venv/bin/pip install -q 'maturin>=1.7,<2.0'
        # The toolchain infino pins in rust-toolchain.toml (rustup no longer installs it on first use).
        (cd /mnt/local/infino-src && rustup toolchain install && /opt/infino-venv/bin/maturin build --release \
            --manifest-path infino-python/Cargo.toml --out /mnt/local/wheel)
        /opt/infino-venv/bin/pip install -q /mnt/local/wheel/*.whl pyarrow==24.0.0
        export INFINO_PYTHON=/opt/infino-venv/bin/python
        export INFINO_URI="${INDEX_ROOT}/db" INFINO_ANALYZER
        ;;
    datadog-byoc)
        # The published column's ingest path: the Rust client, 16 processes, in-memory indexing.
        export QW_STORAGE=s3 QW_S3_ROOT="$INDEX_ROOT" QW_DATA_DIR=/mnt/local/qw-data
        export QW_INGEST=http SEARCHBENCH_LOAD_CLIENT=rust SEARCHBENCH_LOAD_PROCESSES=16
        export QW_ENABLE_IN_MEMORY_INDEXING=true
        if [[ "$DATASET" == otel_logs_1b ]]; then
            # The published 1B column's index settings (runs/hippo-20261105/extra/datadog-byoc-c30/run.sh).
            export QW_MIN_SHARDS=48 QW_SHARD_THROUGHPUT_LIMIT=20mb QW_COMMIT_TIMEOUT_SECS=30
            export QW_SPLIT_NUM_DOCS=10000000 QW_MERGE_POLICY=stable_log QW_VALIDATE_DOCS=off
            export QW_INGEST_QUEUE_MEMORY=32GiB QW_INGEST_QUEUE_DISK=80GiB
        fi
        ;;
    *) echo "unknown engine: $ENGINE"; exit 1 ;;
esac

env | grep -E '^(SEARCHBENCH_|QW_|INFINO_|AWS_REGION)' | sort > "$OUT/environment.txt"

stage "benchmark ${ENGINE} ${DATASET}"
cd "/mnt/local/searchbench/${ENGINE}"
./benchmark.sh --index
stage "done"
