#!/usr/bin/env bash
# 以 wuliu 身份重启 PM2 应用（固化 2026-12-20 生产事故纪律）
#
# 背景：root 身份执行 `pm2 restart --update-env` 会把 root 的 PATH（含 /root/.nvm/...）
#   与 uid 写进 wuliu daemon 的进程配置，导致 spawn node EACCES、3001 停摆、进程 user 变 root。
#   统一改为：wuliu 身份 + 显式 PATH=/opt/node22/bin:... + 不带 --update-env；
#   新键由 backend/.env 的 dotenv 绝对路径加载，不依赖进程环境变量刷新。
#
# 本脚本同时把 PM2 CLI 副本固化到 ${APP_HOME}/.pm2-cli（非 /tmp），
#   避免 /tmp 被系统清理后重启缺 CLI；CLI 副本仅复制文件，不改 daemon 配置。
#
# 用法（root）：bash scripts/pm2-restart-as-wuliu.sh [app名，默认 xiaoyi-banyun]
set -euo pipefail

APP="${1:-xiaoyi-banyun}"
APP_HOME="${APP_HOME:-/opt/xiaoyi-banyun}"
PM2_HOME_DIR="${PM2_HOME_DIR:-/home/wuliu/.pm2}"
CLI_DIR="${CLI_DIR:-${APP_HOME}/.pm2-cli}"
NODE_BIN="${NODE_BIN:-/opt/node22/bin/node}"
RUN_USER="${RUN_USER:-wuliu}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "FAIL 需 root 执行（脚本内部用 su 切换到 ${RUN_USER}）" >&2
  exit 1
fi
if [[ ! -x "${NODE_BIN}" ]]; then
  echo "FAIL node 不可执行：${NODE_BIN}" >&2
  exit 1
fi

if [[ ! -f "${CLI_DIR}/bin/pm2" ]]; then
  PM2_SRC="$(command -v pm2 || true)"
  if [[ -z "${PM2_SRC}" ]]; then
    echo "FAIL 找不到 pm2 CLI，无法固化副本" >&2
    exit 1
  fi
  PM2_REAL="$(readlink -f "${PM2_SRC}" 2>/dev/null || echo "${PM2_SRC}")"
  PM2_ROOT="$(cd "$(dirname "${PM2_REAL}")/.." && pwd)"
  mkdir -p "${CLI_DIR}"
  cp -a "${PM2_ROOT}/." "${CLI_DIR}/"
  chown -R "${RUN_USER}:${RUN_USER}" "${CLI_DIR}"
  echo "INFO 已固化 PM2 CLI 副本到 ${CLI_DIR}"
fi

su -s /bin/bash "${RUN_USER}" -c "export PATH=/opt/node22/bin:/usr/local/bin:/usr/bin:/bin; export HOME=/home/wuliu; PM2_HOME=${PM2_HOME_DIR} ${NODE_BIN} ${CLI_DIR}/bin/pm2 restart ${APP}"
