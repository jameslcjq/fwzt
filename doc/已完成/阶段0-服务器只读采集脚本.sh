#!/usr/bin/env bash
# 阶段 0 服务器只读采集脚本（2026-11-15）
#
# 用途：收集线上各服务的进程、目录、源码文件哈希、nginx/systemd 配置哈希、
#       SQLite 库的表结构和行数，用来和本地源码比对。
#
# 只读：不写任何业务目录，不重启服务，不读取 .env、密钥、证书的内容，
#       不输出任何表里的数据，只输出表名、建表语句和行数。
# 结果只写到 /tmp/stage0-<时间>.txt 一个文件。
#
# 用法（建议 root，否则看不到其他用户进程的工作目录）：
#   bash 阶段0-服务器只读采集脚本.sh
# 运行后把 /tmp/stage0-*.txt 取回本机即可。

set -u
OUT="/tmp/stage0-$(date +%Y%m%d-%H%M%S).txt"
PORTS="3800 3900 3990 4000 8788"
exec >"$OUT" 2>&1

section() { printf '\n===== %s =====\n' "$1"; }

section "主机"
date -Is
uname -sr
command -v node >/dev/null && node -v
free -m 2>/dev/null | head -2
df -h / /opt 2>/dev/null

section "监听端口与进程"
declare -A DIRS
for p in $PORTS; do
  pid=$(ss -ltnpH "sport = :$p" 2>/dev/null | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2)
  if [ -z "${pid:-}" ]; then echo "port $p: 无监听"; continue; fi
  cwd=$(readlink -f "/proc/$pid/cwd" 2>/dev/null)
  # 只输出命令行，不输出环境变量
  cmd=$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | cut -c1-200)
  started=$(ps -o lstart= -p "$pid" 2>/dev/null)
  unit=$(systemctl status "$pid" 2>/dev/null | head -1 | cut -c1-120)
  echo "port $p: pid=$pid cwd=$cwd"
  echo "  cmd: $cmd"
  echo "  started: $started"
  echo "  unit: $unit"
  [ -n "${cwd:-}" ] && DIRS["$p"]="$cwd"
done

section "systemd 单元与 pm2"
systemctl list-units --type=service --state=running --no-pager 2>/dev/null \
  | grep -iE 'travel|bureau|license|collect|portal|jyj|stcw|node|pm2' || echo "(无匹配)"
command -v pm2 >/dev/null && pm2 jlist 2>/dev/null \
  | grep -oE '"name":"[^"]+"|"pm_cwd":"[^"]+"|"pm_exec_path":"[^"]+"' || true

section "定时任务（只列命令行）"
for f in /etc/crontab /etc/cron.d/* /var/spool/cron/crontabs/* /var/spool/cron/*; do
  [ -f "$f" ] && { echo "--- $f"; grep -vE '^\s*(#|$)' "$f" | cut -c1-200; }
done 2>/dev/null
systemctl list-timers --no-pager 2>/dev/null | head -20

section "nginx 与 systemd 配置文件哈希"
for f in /etc/nginx/nginx.conf /etc/nginx/conf.d/* /etc/nginx/sites-enabled/* \
         /etc/systemd/system/*.service /etc/nftables.conf /etc/nftables.d/*; do
  [ -f "$f" ] && sha256sum "$f"
done 2>/dev/null

section "nginx 路由（location 与 proxy_pass）"
grep -rhnE '^\s*(server_name|listen|location|proxy_pass)\b' /etc/nginx/conf.d /etc/nginx/sites-enabled 2>/dev/null \
  | sed 's/^\s*//' | cut -c1-200

for p in $PORTS; do
  d="${DIRS[$p]:-}"
  [ -z "$d" ] && continue
  # 服务从 dist/ 之类子目录启动时，向上取到含 package.json 的目录
  root="$d"
  while [ "$root" != "/" ] && [ ! -f "$root/package.json" ]; do root=$(dirname "$root"); done
  [ "$root" = "/" ] && root="$d"

  section "port $p 源码文件哈希：$root"
  [ -f "$root/package.json" ] && grep -E '"(name|version)"' "$root/package.json"
  ( cd "$root" && find . -type f \
      -not -path './node_modules/*' -not -path './.git/*' \
      -not -path './data/*' -not -path './uploads/*' -not -path './backups/*' \
      -not -path './logs/*' -not -path './attachments/*' \
      \( -name '*.js' -o -name '*.cjs' -o -name '*.mjs' -o -name '*.ts' -o -name '*.vue' \
         -o -name '*.html' -o -name '*.css' -o -name '*.json' -o -name '*.py' -o -name '*.sh' \) \
      -size -5M -print0 | sort -z | xargs -0 sha256sum 2>/dev/null )

  section "port $p 配置与敏感文件（只列名称、大小、权限，不读内容）"
  ( cd "$root" && find . -maxdepth 3 -type f \
      \( -name '.env*' -o -name '*.pem' -o -name '*.key' -o -name '*.p12' \) \
      -not -path './node_modules/*' -printf '%M %u:%g %s %TY-%Tm-%Td %p\n' 2>/dev/null )

  section "port $p 数据库与附件目录"
  ( cd "$root" && find . -type f \( -name '*.sqlite' -o -name '*.db' \) \
      -not -path './node_modules/*' -printf '%s %TY-%Tm-%Td %p\n' 2>/dev/null )
  for sub in data uploads attachments backups; do
    [ -d "$root/$sub" ] && echo "$sub: $(find "$root/$sub" -type f | wc -l) 个文件，$(du -sh "$root/$sub" 2>/dev/null | cut -f1)"
  done

  if command -v sqlite3 >/dev/null; then
    ( cd "$root" && find . -type f \( -name '*.sqlite' -o -name '*.db' \) \
        -not -path './node_modules/*' -not -path './backups/*' 2>/dev/null ) | while read -r db; do
      section "port $p 库结构与行数：$root/$db"
      uri="file:$root/${db#./}?mode=ro"
      sqlite3 "$uri" "PRAGMA journal_mode; PRAGMA user_version;" 2>&1
      sqlite3 "$uri" "SELECT sql FROM sqlite_master WHERE type IN ('table','index','trigger') AND sql IS NOT NULL ORDER BY type DESC, name;" 2>&1
      echo "--- 行数"
      sqlite3 "$uri" "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;" 2>/dev/null \
        | while read -r t; do
            printf '%s\t%s\n' "$t" "$(sqlite3 "$uri" "SELECT count(*) FROM \"$t\";" 2>&1)"
          done
    done
  else
    echo "(未安装 sqlite3 命令，库结构与行数未采集)"
  fi
done

section "密码哈希算法（只取算法前缀的种类与数量，不输出哈希）"
if command -v sqlite3 >/dev/null; then
  for p in $PORTS; do
    d="${DIRS[$p]:-}"; [ -z "$d" ] && continue
    find "$d" "$(dirname "$d")" -maxdepth 3 -type f \( -name '*.sqlite' -o -name '*.db' \) \
      -not -path '*/node_modules/*' -not -path '*/backups/*' 2>/dev/null | sort -u | while read -r db; do
      uri="file:$db?mode=ro"
      sqlite3 "$uri" "SELECT m.name||'.'||p.name FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type='table' AND (p.name LIKE '%password%' OR p.name LIKE '%passwd%');" 2>/dev/null \
        | while IFS=. read -r t c; do
            echo "--- $db $t.$c"
            sqlite3 "$uri" "SELECT substr(\"$c\",1,4), length(\"$c\"), count(*) FROM \"$t\" WHERE \"$c\" IS NOT NULL GROUP BY 1,2;" 2>&1
          done
    done
  done
fi

section "结束"
date -Is
echo "$OUT" >/dev/tty 2>/dev/null || true
