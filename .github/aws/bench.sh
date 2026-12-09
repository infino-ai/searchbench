#!/bin/bash
# Runner side of an AWS searchbench run: one m8gd.4xlarge per engine (.github/aws/box.sh runs on it).
#
#   bench.sh launch <engine>              create the box, print its instance id
#   bench.sh wait <engine>                poll the box's done signal until ok or error
#   bench.sh fetch <engine> <dir>         download the box's results and logs
#   bench.sh terminate <instance-id>      terminate the box (idempotent)
#
# Env: RUN_ID, DATASET, SB_SHA, INFINO_REF, INFINO_ANALYZER; AWS credentials for us-east-1.
# DRY_RUN=1 makes launch ask EC2 whether it would succeed, without starting a box.
set -euo pipefail

REGION=us-east-1
BUCKET=infino-searchbench
INSTANCE_TYPE=m8gd.4xlarge
INSTANCE_PROFILE=searchbench-bench-instance
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export AWS_REGION=$REGION AWS_DEFAULT_REGION=$REGION

die() { echo "::error::$*" >&2; exit 1; }

# Minutes before a box powers itself off, whatever happens on it.
safety_minutes() {
    case "$DATASET" in
        otel_logs_1b) echo 330 ;;
        otel_logs_100m) echo 180 ;;
        *) echo 90 ;;
    esac
}

launch() {
    local engine="$1" ud ami
    : "${RUN_ID:?}" "${DATASET:?}" "${SB_SHA:?}" "${INFINO_REF:?}" "${INFINO_ANALYZER:?}"
    ud=$(mktemp)
    sed -e "s|__RUN_ID__|${RUN_ID}|g" -e "s|__ENGINE__|${engine}|g" -e "s|__DATASET__|${DATASET}|g" \
        -e "s|__SB_SHA__|${SB_SHA}|g" -e "s|__INFINO_REF__|${INFINO_REF}|g" \
        -e "s|__INFINO_ANALYZER__|${INFINO_ANALYZER}|g" -e "s|__BUCKET__|${BUCKET}|g" \
        -e "s|__SAFETY_MINUTES__|$(safety_minutes)|g" "$HERE/box.sh" > "$ud"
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
        --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=searchbench-${engine}-${RUN_ID}},{Key=purpose,Value=searchbench},{Key=run-id,Value=${RUN_ID}}]" \
        --query 'Instances[0].InstanceId' --output text
}

wait_done() {
    local engine="$1" param="/searchbench/${RUN_ID}/${1}" out
    echo "Polling ${param} every 60 s"
    while true; do
        if out=$(aws ssm get-parameter --name "$param" --query Parameter.Value --output text 2>&1); then
            echo "$(date -u +%H:%M:%S) ${out}"
            aws ssm delete-parameter --name "$param" >/dev/null 2>&1 || true
            [[ "$out" == ok ]] && return 0
            die "the ${engine} box reported ${out}: see its box.log in the results artifact"
        elif grep -q ParameterNotFound <<< "$out"; then
            echo "$(date -u +%H:%M:%S) running"
        else
            die "reading ${param} failed: ${out}"
        fi
        sleep 60
    done
}

fetch() {
    local engine="$1" dir="$2"
    mkdir -p "$dir"
    aws s3 cp --recursive --only-show-errors "s3://${BUCKET}/ci/${RUN_ID}/${engine}/" "$dir/"
    ls -la "$dir"
}

terminate() {
    local id="${1:-}"
    [[ -n "$id" ]] || { echo "no instance to terminate"; return 0; }
    aws ec2 terminate-instances --instance-ids "$id" >/dev/null && echo "terminated $id"
}

case "${1:?usage: bench.sh launch|wait|fetch|terminate}" in
    launch) launch "${2:?engine}" ;;
    wait) wait_done "${2:?engine}" ;;
    fetch) fetch "${2:?engine}" "${3:?dir}" ;;
    terminate) terminate "${2:-}" ;;
    *) die "unknown verb: $1" ;;
esac
