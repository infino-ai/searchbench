#!/bin/bash
# Runner side of an AWS searchbench run: one m8gd.4xlarge runs every engine in turn (.github/aws/box.sh).
#
#   bench.sh launch                       create the box, print its instance id
#   bench.sh wait                         poll the box's done signal until ok or error
#   bench.sh fetch <dir>                  move the box's results and logs from S3 to <dir>/<engine>/round<k>/...
#   bench.sh terminate <instance-id>      terminate the box (idempotent)
#
# Env: RUN_ID, ENGINES (space-separated), DATASET, ROUNDS, SB_SHA, INFINO_REF, INFINO_REPO; AWS
# credentials for us-east-1.
# DRY_RUN=1 makes launch ask EC2 whether it would succeed, without starting a box.
set -euo pipefail

REGION=us-east-1
BUCKET=infino-searchbench
INSTANCE_TYPE=m8gd.4xlarge
INSTANCE_PROFILE=searchbench-bench-instance
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export AWS_REGION=$REGION AWS_DEFAULT_REGION=$REGION

die() { echo "::error::$*" >&2; exit 1; }

# Minutes before the box powers itself off, whatever happens on it: set-up and loads, plus each
# round's query passes.
safety_minutes() {
    local base per
    case "$DATASET" in
        otel_logs_1b) base=240; per=120 ;;
        otel_logs_100m) base=120; per=60 ;;
        otel_logs_10m) base=60; per=25 ;;
        *) base=45; per=15 ;;
    esac
    echo $((base + per * ROUNDS))
}

launch() {
    local ud ami
    : "${RUN_ID:?}" "${ENGINES:?}" "${DATASET:?}" "${ROUNDS:?}" "${SB_SHA:?}" "${INFINO_REF:?}"
    : "${INFINO_REPO:=infino-ai/infino}"
    ud=$(mktemp)
    sed -e "s|__RUN_ID__|${RUN_ID}|g" -e "s|__ENGINES__|${ENGINES}|g" -e "s|__DATASET__|${DATASET}|g" \
        -e "s|__SB_SHA__|${SB_SHA}|g" -e "s|__INFINO_REF__|${INFINO_REF}|g" -e "s|__INFINO_REPO__|${INFINO_REPO}|g" \
        -e "s|__BUCKET__|${BUCKET}|g" \
        -e "s|__ROUNDS__|${ROUNDS}|g" -e "s|__SAFETY_MINUTES__|$(safety_minutes)|g" "$HERE/box.sh" > "$ud"
    grep -q '__[A-Z_]*__' "$ud" && die "unfilled placeholder in user-data"
    bash -n "$ud" || die "user-data is not valid bash"
    ami=$(aws ec2 describe-images --owners 099720109477 \
        --filters "Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*" "Name=state,Values=available" \
        --query 'sort_by(Images, &CreationDate)[-1].ImageId' --output text)
    aws ec2 run-instances ${DRY_RUN:+--dry-run} \
        --image-id "$ami" --instance-type "$INSTANCE_TYPE" \
        --iam-instance-profile "Name=${INSTANCE_PROFILE}" \
        --instance-initiated-shutdown-behavior terminate \
        --metadata-options HttpTokens=required,HttpPutResponseHopLimit=2 \
        --user-data "file://${ud}" \
        --block-device-mappings '[{"DeviceName":"/dev/sda1","Ebs":{"VolumeSize":100,"VolumeType":"gp3","DeleteOnTermination":true}}]' \
        --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=searchbench-${RUN_ID}},{Key=purpose,Value=searchbench},{Key=run-id,Value=${RUN_ID}}]" \
        --query 'Instances[0].InstanceId' --output text
}

wait_done() {
    local param="/searchbench/${RUN_ID}" out
    echo "Polling ${param} every 60 s"
    while true; do
        if out=$(aws ssm get-parameter --name "$param" --query Parameter.Value --output text 2>&1); then
            echo "$(date -u +%H:%M:%S) ${out}"
            aws ssm delete-parameter --name "$param" >/dev/null 2>&1 || true
            [[ "$out" == ok ]] && return 0
            die "the box reported ${out}: see box.log in the results artifact"
        elif grep -q ParameterNotFound <<< "$out"; then
            echo "$(date -u +%H:%M:%S) running"
        else
            die "reading ${param} failed: ${out}"
        fi
        sleep 60
    done
}

fetch() {
    local dir="$1"
    mkdir -p "$dir"
    aws s3 cp --recursive --only-show-errors "s3://${BUCKET}/ci/${RUN_ID}/" "$dir/"
    find "$dir" -type f | sort
    # S3 only carries the results from the box to the runner: the run's artifacts keep them.
    aws s3 rm --recursive --only-show-errors "s3://${BUCKET}/ci/${RUN_ID}/"
}

terminate() {
    local id="${1:-}"
    [[ -n "$id" ]] || { echo "no instance to terminate"; return 0; }
    aws ec2 terminate-instances --instance-ids "$id" >/dev/null && echo "terminated $id"
}

case "${1:?usage: bench.sh launch|wait|fetch|terminate}" in
    launch) launch ;;
    wait) wait_done ;;
    fetch) fetch "${2:?dir}" ;;
    terminate) terminate "${2:-}" ;;
    *) die "unknown verb: $1" ;;
esac
