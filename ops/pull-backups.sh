#!/usr/bin/env bash
# Off-site copy: run on YOUR machine. Pulls only (the server holds no credential for this machine) and never deletes.
# Uses the ops key and the EasyTier address; files already present are skipped. Keeps everything it has pulled.
set -euo pipefail
DEST="${1:?usage: pull-backups.sh <local-folder>}"
KEY="${GZBZ_OPS_KEY:-$HOME/.ssh/gzbz_ops_20261117}"
HOST="${GZBZ_HOST:-root@10.10.1.20}"
SSH_OPTS=(-i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes)

pull_dir() {
  local remote_dir="$1"
  local local_dir="$2"
  mkdir -p "$local_dir"
  local files
  files="$(ssh "${SSH_OPTS[@]}" "$HOST" "find '$remote_dir' -maxdepth 1 -type f -name '*.sqlite' -printf '%f\n' 2>/dev/null | sort" || true)"
  for file in $files; do
    if [ ! -e "$local_dir/$file" ]; then
      scp -q "${SSH_OPTS[@]}" "$HOST:$remote_dir/$file" "$local_dir/$file.part"
      mv "$local_dir/$file.part" "$local_dir/$file"
    fi
  done
}

# Legacy DB backups (including the live stcw-license license.db) stay at the root of $DEST for compatibility.
pull_dir "/var/backups/gzbz-db" "$DEST"
# Unified platform daily VACUUM INTO backups (platform-*.sqlite and invoice-*.sqlite).
pull_dir "/var/backups/platform/daily" "$DEST/platform-daily"

echo "gzbz-db files: $(find "$DEST" -maxdepth 1 -type f | wc -l)"
echo "platform-daily files: $(find "$DEST/platform-daily" -maxdepth 1 -type f | wc -l)"
