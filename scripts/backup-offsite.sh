#!/usr/bin/env bash
# Copia os backups diários (data/backups) para FORA da VPS. Rode todo dia pelo cron do servidor, ex.:
#   30 5 * * *  /home/usuario/restaurante-pdv/scripts/backup-offsite.sh >> /var/log/pdv-backup.log 2>&1
# Escolha UM destino editando as variáveis abaixo ou exportando-as no cron.
set -euo pipefail
DIR="$(cd "$(dirname "$0")/.." && pwd)/data/backups"
LATEST="$(ls -1 "$DIR"/restaurante-*.db 2>/dev/null | sort | tail -n 1 || true)"
[ -n "$LATEST" ] || { echo "nenhum backup em $DIR"; exit 1; }

if [ -n "${RCLONE_REMOTE:-}" ]; then            # ex.: RCLONE_REMOTE=meudrive:pdv-backups  (rclone config)
  rclone copy "$LATEST" "$RCLONE_REMOTE"
elif [ -n "${RSYNC_DEST:-}" ]; then             # ex.: RSYNC_DEST=usuario@outro-servidor:/backups/pdv/
  rsync -az "$LATEST" "$RSYNC_DEST"
else
  echo "Defina RCLONE_REMOTE ou RSYNC_DEST."; exit 2
fi
echo "$(date -Is) enviado: $(basename "$LATEST")"
