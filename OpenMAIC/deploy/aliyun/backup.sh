#!/usr/bin/env bash
set -eu
cd /opt/pedametri
umask 077
sudo install -d -m 700 -o "$(id -u)" -g "$(id -g)" /opt/pedametri-backups
destination="/opt/pedametri-backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$destination"
sudo docker compose --env-file .env.production -f deploy/aliyun/compose.yml exec -T postgres pg_dump -U pedametri -d pedametri -Fc > "$destination/database.dump"
sudo docker compose --env-file .env.production -f deploy/aliyun/compose.yml exec -T app tar -czf - -C /app/data . > "$destination/app-data.tar.gz"
printf '%s\n' "$destination"
