-- ============================================================
-- 015_platform_credential_encryption.sql
-- 第三方派单平台 API 凭据落库加密（遗留项①，灰度）
--
-- 背景：third_party_platforms.api_key / api_secret 明文，只靠「一次性展示 +
--       不回显 + 不进日志」约束。对标 wuliu-saas apiKeyCrypto 的 hash + 密文 +
--       前缀三件套，新增 api_key_hash（鉴权查找）/ api_key_prefix（展示），
--       api_key 与 api_secret 允许存 enc:v2: 密文。
--
-- 灰度纪律：
--   · 读永远双兼容（先 hash，后明文直查）；本脚本只加结构，不改任何存量数据，
--     因此执行后现网鉴权与跨仓库 HMAC 签名链路完全不变。
--   · 存量明文由 scripts/backfill-platform-credentials.js --apply 幂等回填；
--     写加密由 XIAOYI_PLATFORM_ENCRYPTION_KEY 是否配置决定（无密钥仍写明文）。
--   · api_key 需扩到 VARCHAR(255)：enc:v2: + base64(iv|tag|ct) 约 115 字符，
--     原 VARCHAR(100) 放不下 51 字节明文的密文。
--
-- 幂等：information_schema 判定 + PREPARE/EXECUTE/DEALLOCATE，可重复执行。
-- 显式 COLLATE 跟随库默认（014 教训：MySQL 8 不写 COLLATE 会取 0900_ai_ci）。
-- 注意：CHARACTER SET / COLLATE 必须紧跟列类型，不能放在 COMMENT 之后（MySQL 8 语法）。
-- 执行：mysql -u <user> -p <db> < scripts/migrations/015_platform_credential_encryption.sql
-- ============================================================

SET @db_name = DATABASE();
SET @target_charset = (SELECT DEFAULT_CHARACTER_SET_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = @db_name);
SET @target_collation = (SELECT DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = @db_name);

-- ---------- api_key 扩列（密文需要 255） ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'api_key'
     AND (CHARACTER_MAXIMUM_LENGTH < 255 OR COLLATION_NAME <> @target_collation)) > 0,
  CONCAT('ALTER TABLE third_party_platforms MODIFY COLUMN api_key VARCHAR(255) CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation, ' NOT NULL COMMENT ''API Key; enc:v2 密文或历史明文; 鉴权改走 api_key_hash'''),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- api_key_hash ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'api_key_hash') = 0,
  CONCAT('ALTER TABLE third_party_platforms ADD COLUMN api_key_hash VARCHAR(64) CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation, ' DEFAULT NULL COMMENT ''SHA-256(明文 API Key); 鉴权查找用; 不可逆'' AFTER api_key'),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- api_key_prefix ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'api_key_prefix') = 0,
  CONCAT('ALTER TABLE third_party_platforms ADD COLUMN api_key_prefix VARCHAR(24) CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation, ' DEFAULT NULL COMMENT ''明文 API Key 前 20 位; 仅用于展示'' AFTER api_key_hash'),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- 唯一索引（api_key_hash 可空，MySQL 允许多个 NULL） ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND INDEX_NAME = 'uk_api_key_hash') = 0,
  'ALTER TABLE third_party_platforms ADD UNIQUE INDEX uk_api_key_hash (api_key_hash)',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- api_secret / api_secret_next 列注释与排序规则对齐（255 已够放密文） ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'api_secret' AND COLLATION_NAME <> @target_collation) > 0,
  CONCAT('ALTER TABLE third_party_platforms MODIFY COLUMN api_secret VARCHAR(255) CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation, ' NOT NULL COMMENT ''API Secret; enc:v2 密文或历史明文; 运行时解密'''),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'api_secret_next' AND COLLATION_NAME <> @target_collation) > 0,
  CONCAT('ALTER TABLE third_party_platforms MODIFY COLUMN api_secret_next VARCHAR(255) CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation, ' DEFAULT NULL COMMENT ''密钥轮换新 secret; 可存 enc:v2 密文'''),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
