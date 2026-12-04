#!/usr/bin/env bash
set -eu
cd /opt/pedametri
trap 'printf "%s\n" "$?" > deploy-support.exit' EXIT
compose() { sudo docker compose --env-file .env.production -f deploy/aliyun/compose.yml "$@"; }
compose config --quiet
cgroup=/sys/fs/cgroup/pedametri-support-build
sudo mkdir -p "$cgroup"
printf 536870912 | sudo tee "$cgroup/memory.high" >/dev/null
printf 805306368 | sudo tee "$cgroup/memory.max" >/dev/null
printf 1073741824 | sudo tee "$cgroup/memory.swap.max" >/dev/null
printf '100000 100000' | sudo tee "$cgroup/cpu.max" >/dev/null
sudo docker buildx build --progress plain --load --cgroup-parent pedametri-support-build \
  --file deploy/aliyun/voice.Dockerfile \
  --build-arg NODE_IMAGE=public.ecr.aws/docker/library/node:22-alpine \
  --build-arg ALPINE_MIRROR=mirrors.aliyun.com \
  --build-arg NPM_REGISTRY=https://registry.npmmirror.com \
  -t pedametri-voice:aliyun .
sudo docker buildx build --progress plain --load --cgroup-parent pedametri-support-build \
  --build-arg PYTHON_IMAGE=public.ecr.aws/docker/library/python:3.11-slim \
  --build-arg PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple/ \
  -t pedametri-documents:aliyun document-converter
compose pull postgres
compose up -d --no-build postgres documents voice
compose ps
