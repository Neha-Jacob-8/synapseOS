#!/usr/bin/env bash
# Object storage for CI: RustFS on :9000 with the two buckets the API expects.
# Mirrors storage + storage-init in docker-compose.yml. Needs AWS_* in the
# environment (the AWS CLI ships on GitHub's runners).
set -euo pipefail

docker run -d --name storage -p 9000:9000 \
  -e RUSTFS_ACCESS_KEY=synapseos \
  -e RUSTFS_SECRET_KEY=synapseos_dev_password \
  -e RUSTFS_VOLUMES=/data \
  rustfs/rustfs:1.0.7

aws configure set default.s3.addressing_style path
ready=no
for _ in $(seq 1 30); do
  if aws s3api list-buckets >/dev/null 2>&1; then ready=yes; break; fi
  sleep 1
done
if [ "$ready" != yes ]; then docker logs storage; exit 1; fi

for bucket in synapseos-documents synapseos-audio; do
  aws s3api create-bucket --bucket "$bucket"
done
