#!/usr/bin/env bash
# 生产历史备份按保留策略清理（遗留项③）
#
# 只读盘点结论（2026-12-20）：/opt/xiaoyi-banyun/backups 共 2.3M，
# 12 个 code-predeploy-* 目录合计约 2.0M，DB/JSON 备份约 300K；
# 顶层 xy-5km-deploy.tgz 9.6K + xy-5km.sha256 399B。
# 磁盘 79%（14G 可用），大头在 /root 21G、/opt/wuliu-saas 11G、/var/log 3.5G，
# 本项不构成空间压力，属于「按保留策略定期收敛」，不应急删。
#
# 保留策略：
#   · code-predeploy-* 目录：保留最近 3 个（按 mtime），其余可清理
#   · *.sql / *.sql.gz / *.json（含 pre-migrate-*）：一律保留（回滚/审计依据）
#   · xy-5km-* 顶层历史包：只列出待人工确认，脚本绝不自动删
#
# 用法（在生产机 /opt/xiaoyi-banyun 下执行）：
#   bash scripts/prune-production-backups.sh                 # 默认 dry-run，只打印
#   bash scripts/prune-production-backups.sh --apply        # 实际删除（限白名单目录）
#
# 纪律：默认只读；--apply 才删；删除前逐个校验路径前缀；不用通配符裸删。
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-/opt/xiaoyi-banyun/backups}"
KEEP=3
APPLY=0
[[ "${1:-}" == "--apply" ]] && APPLY=1

if [[ ! -d "$BACKUP_DIR" ]]; then
  echo "FAIL 备份目录不存在：$BACKUP_DIR"
  exit 1
fi

mapfile -t dirs < <(find "$BACKUP_DIR" -maxdepth 1 -type d -name 'code-predeploy-*' -printf '%T@ %p\n' \
  | sort -rn | awk '{ $1=""; sub(/^ /, ""); print }')

echo "== 备份盘点（dry-run=$([[ $APPLY -eq 0 ]] && echo yes || echo no)）=="
echo "备份目录总大小: $(du -sh "$BACKUP_DIR" | awk '{print $1}')"
echo "code-predeploy 目录数: ${#dirs[@]}；保留最近 $KEEP 个"
echo "-- 保留 --"
for d in "${dirs[@]:0:$KEEP}"; do echo "KEEP  $d"; done
echo "-- 待清理（仅 code-predeploy-* 白名单目录）--"
prune=()
for d in "${dirs[@]:$KEEP}"; do
  case "$d" in
    "$BACKUP_DIR"/code-predeploy-*) prune+=("$d"); echo "PRUNE $d" ;;
    *) echo "SKIP  路径不匹配白名单，拒绝处理: $d" ;;
  esac
done
echo "-- 一律保留 --"
find "$BACKUP_DIR" -maxdepth 1 -type f \( -name '*.sql' -o -name '*.sql.gz' -o -name '*.json' \) \
  -printf 'KEEP  %p (%s bytes)\n' | sort
echo "-- 顶层历史包（只列出，需人工确认后单独处理）--"
ls -lah /opt/xiaoyi-banyun/xy-5km-* 2>/dev/null || true

if [[ $APPLY -eq 0 ]]; then
  echo "== dry-run 完成：未删除任何文件；确认后加 --apply =="
  exit 0
fi

for d in "${prune[@]}"; do
  [[ -d "$d" && "$d" == "$BACKUP_DIR"/code-predeploy-* ]] || { echo "SKIP 非白名单: $d"; continue; }
  rm -rf -- "$d"
  echo "DELETED $d"
done
echo "== 清理完成，剩余备份大小: $(du -sh "$BACKUP_DIR" | awk '{print $1}') =="
