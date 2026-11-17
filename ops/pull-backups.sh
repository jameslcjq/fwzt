#!/usr/bin/env bash
# Off-site copy: run on YOUR machine. Pulls only (the server holds no credential for this machine) and never deletes.
# Uses the ops key and the EasyTier address; files already present are skipped. Keeps everything it has pulled.
set -euo pipefail
DEST="${1:?usage: pull-backups.sh <local-folder>}"
KEY="${GZBZ_OPS_KEY:-$HOME/.ssh/gzbz_ops_20261117}"
HOST="${GZBZ_HOST:-root@10.10.1.20}"
mkdir -p "$DEST"
for file in $(ssh -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes "$HOST" 'ls /var/backups/gzbz-db'); do
  if [ ! -e "$DEST/$file" ]; then
    scp -q -i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes "$HOST:/var/backups/gzbz-db/$file" "$DEST/$file.part"
    mv "$DEST/$file.part" "$DEST/$file"
  fi
done
ls -1 "$DEST" | wc -l
