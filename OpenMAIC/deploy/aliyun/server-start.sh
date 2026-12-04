#!/usr/bin/env bash
set -eu
cd /opt/pedametri
export COMPOSE_PARALLEL_LIMIT=1
compose() { sudo docker compose --env-file .env.production -f deploy/aliyun/compose.yml "$@"; }
chmod 600 .env.production
compose config --quiet
if [ "$#" -gt 0 ]; then
  sudo docker load --input "$1"
fi
sudo docker image inspect pedametri-app:aliyun >/dev/null
if ! sudo docker image inspect pedametri-voice:aliyun >/dev/null 2>&1 || \
   ! sudo docker image inspect pedametri-documents:aliyun >/dev/null 2>&1; then
  bash deploy/aliyun/server-support.sh
fi
if ! sudo docker image inspect public.ecr.aws/docker/library/postgres:16-alpine >/dev/null 2>&1; then
  compose pull postgres
fi
compose up -d --no-build postgres documents app voice
compose ps
