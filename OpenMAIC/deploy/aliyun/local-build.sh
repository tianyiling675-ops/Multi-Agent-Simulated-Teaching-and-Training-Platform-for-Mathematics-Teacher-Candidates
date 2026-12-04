#!/usr/bin/env bash
set -eu
source_root="$1"
build_root=/opt/pedametri-image-build
mkdir -p "$build_root"
tar -xzf "$source_root/.local-logs/deploy-aliyun/pedametri-source.tar.gz" -C "$build_root"
for item in Dockerfile next.config.ts .dockerignore packages/@openmaic/importer/rollup.config.js document-converter/Dockerfile document-converter/server.py; do
  cp "$source_root/$item" "$build_root/$item"
done
cd "$build_root"
trap 'printf "%s\n" "$?" > local-build.exit' EXIT
cgroup=/sys/fs/cgroup/pedametri-local-build
mkdir -p "$cgroup"
printf 1610612736 > "$cgroup/memory.high"
printf 1879048192 > "$cgroup/memory.max"
printf 3221225472 > "$cgroup/memory.swap.max"
printf '200000 100000' > "$cgroup/cpu.max"
systemctl set-property --runtime docker.service MemoryHigh=384M MemoryMax=512M
/usr/bin/docker buildx build --progress plain --load --cgroup-parent pedametri-local-build \
  --build-arg NODE_IMAGE=public.ecr.aws/docker/library/node:22-alpine \
  --build-arg ALPINE_MIRROR=mirrors.aliyun.com \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
  --build-arg OPENMAIC_LOW_MEMORY_BUILD=1 \
  --build-arg BUILD_NODE_OPTIONS=--max-old-space-size=3072 \
  -t pedametri-app:aliyun .
/usr/bin/docker save pedametri-app:aliyun | gzip > "$source_root/.local-logs/deploy-aliyun/pedametri-app-linux.tar.gz"
