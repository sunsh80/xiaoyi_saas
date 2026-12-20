#!/usr/bin/env bash
# 生产 .env 键位核对（运维配置备份清单的只读判据，绝不打印任何值）
#
# 用途：生产新增的 6 个 .env 键必须纳入运维配置备份清单；本脚本只核对「键是否存在」
#   并列出全部键名，供备份/恢复核对，不回显、不落盘任何密钥值。
#   另含「密钥优先级漂移哨兵」：configEncryption.getKey() 优先 CONFIG_ENCRYPTION_KEY、
#   回落 TMS_CREDENTIAL_ENCRYPTION_KEY。两者同设但值不同时实际生效的是前者，
#   若只按回落别名备份，重建机器后 enc:v2 已加密行不可解（2026-12-20 生产实证）。
#
# 用法：bash scripts/check-production-env-keys.sh
set -euo pipefail

XIAOYI_ENV="${XIAOYI_ENV:-/opt/xiaoyi-banyun/backend/.env}"
SAAS_ENV="${SAAS_ENV:-/opt/wuliu-saas/.env}"

# 清单：文件 | 键 | 用途（键名与用途可安全打印）
ENTRIES=(
  "${XIAOYI_ENV}|XIAOYI_PLATFORM_ENCRYPTION_KEY|小蚁第三方平台凭据 enc:v2 加解密主密钥"
  "${XIAOYI_ENV}|XIAOYI_WEBHOOK_SIGN_V2|小蚁发送端切 v2 签名开关"
  "${SAAS_ENV}|XIAOYI_WEBHOOK_REQUIRE_V2|SaaS 接收端撤旧（拒 legacy）开关"
  "${SAAS_ENV}|WEBHOOK_CONFIG_ENCRYPT_WRITE|SaaS webhook 配置写侧加密开关（灰度第④步）"
  "${SAAS_ENV}|CONFIG_ENCRYPTION_KEY|SaaS configEncryption 实际生效主密钥（enc:v2 解密依赖，getKey 优先）"
  "${SAAS_ENV}|TMS_CREDENTIAL_ENCRYPTION_KEY|SaaS configEncryption 回落别名（当前生产与 CONFIG 不同值，不用于 enc:v2 解密）"
)

MISS=0
for entry in "${ENTRIES[@]}"; do
  IFS='|' read -r file key desc <<<"${entry}"
  if [[ ! -r "${file}" ]]; then
    echo "MISS ${file} 不可读"
    MISS=1
    continue
  fi
  if grep -qE "^${key}=" "${file}"; then
    echo "OK   ${file}  ${key}  # ${desc}"
  else
    echo "MISS ${file}  ${key}  # ${desc}"
    MISS=1
  fi
done

# 密钥优先级漂移哨兵：读值只用于比较，绝不回显
env_value() {
  local file="$1" key="$2" line
  [[ -r "${file}" ]] || return 0
  line="$(grep -m1 "^${key}=" "${file}" || true)"
  [[ -n "${line}" ]] || return 0
  printf '%s' "${line#*=}"
}
CFG_VAL="$(env_value "${SAAS_ENV}" CONFIG_ENCRYPTION_KEY)"
TMS_VAL="$(env_value "${SAAS_ENV}" TMS_CREDENTIAL_ENCRYPTION_KEY)"
if [[ -n "${CFG_VAL}" && -n "${TMS_VAL}" && "${CFG_VAL}" != "${TMS_VAL}" ]]; then
  echo "WARN 密钥优先级漂移：CONFIG_ENCRYPTION_KEY 与 TMS_CREDENTIAL_ENCRYPTION_KEY 值不同；"
  echo "     configEncryption.getKey() 优先前者，enc:v2 解密实际依赖 CONFIG_ENCRYPTION_KEY；"
  echo "     运维备份必须包含 CONFIG_ENCRYPTION_KEY 的值，仅备份回落别名会导致已加密行不可解。"
elif [[ -z "${CFG_VAL}" && -n "${TMS_VAL}" ]]; then
  echo "WARN 未设 CONFIG_ENCRYPTION_KEY，当前由 TMS_CREDENTIAL_ENCRYPTION_KEY 回落生效；备份须含该值。"
else
  echo "OK   密钥优先级无漂移（CONFIG 生效或两键同值；缺失由上方 MISS 判据覆盖）"
fi

echo "--- 现有键名清单（仅键名，供运维备份核对） ---"
for file in "${XIAOYI_ENV}" "${SAAS_ENV}"; do
  if [[ -r "${file}" ]]; then
    echo "[${file}]"
    grep -oE '^[A-Za-z0-9_]+=' "${file}" | tr -d '=' | sort
  fi
done

if [[ "${MISS}" -ne 0 ]]; then
  echo "FAIL 存在缺失键，请补齐并纳入运维配置备份" >&2
  exit 1
fi
echo "OK ${#ENTRIES[@]} 个配置键全部在清单内"
