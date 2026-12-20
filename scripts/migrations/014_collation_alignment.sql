-- ============================================================
-- 014_collation_alignment.sql
-- 库排序规则对齐（2026-12-20 生产部署回归实测）
--
-- 背景：生产库 xiaoyi_banyun 默认 utf8mb4_unicode_ci，历史表（orders /
--       third_party_platforms 等）都是该规则；但 007 / 010 / 012 迁移只写了
--       DEFAULT CHARSET=utf8mb4 未写 COLLATE，MySQL 8 建表时取 collation_server
--       默认 0900_ai_ci，导致 PayoutRiskService.collectExposure 里
--         JOIN orders ord ON ord.order_no = ob.biz_ref
--       报 1267 Illegal mix of collations，风控扫描器每 5 分钟失败一次，
--       T5 阈值停派实际失效。
--
-- 处置：把 7 张漂移表统一到"当前库的默认 collation"（动态取，不硬编码，
--       兼容默认 0900_ai_ci 的本地验证库）；同时修 007/010/012 显式带
--       COLLATE=utf8mb4_unicode_ci 与权威基线一致，避免新环境再漂移。
--       CONVERT TO 只改排序规则与列声明，不改数据，不碰金额/status/dry_run。
--
-- 幂等：information_schema 判定 + PREPARE/EXECUTE/DEALLOCATE，可重复执行。
-- 执行：mysql -u <user> -p <db> < scripts/migrations/014_collation_alignment.sql
-- ============================================================

SET @db_name = DATABASE();
SET @target_charset = (SELECT DEFAULT_CHARACTER_SET_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = @db_name);
SET @target_collation = (SELECT DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = @db_name);

-- ---------- wechat_mch_transfer_config ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.TABLES
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'wechat_mch_transfer_config'
     AND TABLE_COLLATION <> @target_collation) = 1,
  CONCAT('ALTER TABLE wechat_mch_transfer_config CONVERT TO CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- payout_obligations ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.TABLES
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'payout_obligations'
     AND TABLE_COLLATION <> @target_collation) = 1,
  CONCAT('ALTER TABLE payout_obligations CONVERT TO CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- payout_orders ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.TABLES
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'payout_orders'
     AND TABLE_COLLATION <> @target_collation) = 1,
  CONCAT('ALTER TABLE payout_orders CONVERT TO CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- payout_audit ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.TABLES
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'payout_audit'
     AND TABLE_COLLATION <> @target_collation) = 1,
  CONCAT('ALTER TABLE payout_audit CONVERT TO CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- payout_authorizations ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.TABLES
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'payout_authorizations'
     AND TABLE_COLLATION <> @target_collation) = 1,
  CONCAT('ALTER TABLE payout_authorizations CONVERT TO CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- mch_bindings ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.TABLES
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'mch_bindings'
     AND TABLE_COLLATION <> @target_collation) = 1,
  CONCAT('ALTER TABLE mch_bindings CONVERT TO CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- rescue_claims ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.TABLES
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'rescue_claims'
     AND TABLE_COLLATION <> @target_collation) = 1,
  CONCAT('ALTER TABLE rescue_claims CONVERT TO CHARACTER SET ', @target_charset, ' COLLATE ', @target_collation),
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SELECT '014_collation_alignment migration OK' AS result,
       @target_charset AS aligned_charset,
       @target_collation AS aligned_collation;
