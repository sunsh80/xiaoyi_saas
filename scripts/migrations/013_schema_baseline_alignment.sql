-- ============================================================
-- 013_schema_baseline_alignment.sql
-- 基线漂移对齐（T2.5 发现 + T6.6 端到端验收实测）
--
-- 背景：docs/database/schema.sql 曾落后于现网——orders 缺 point_kind/plate_number
--       （现网靠 009/011 加列），tenants 缺 contact_email（AuthController 入驻、
--       Tenant.js、AdminTenantController、TenantController 均引用）。
--       只导 schema.sql 的新环境会 ER_BAD_FIELD_ERROR，导致"入驻→审批→派单"
--       全流程跑不通。本脚本把三列幂等补齐，与已同步的 schema.sql 基线对齐。
--
-- 幂等：information_schema.COLUMNS 判定 + PREPARE/EXECUTE/DEALLOCATE，可重复执行。
-- 红线：只加列，不 UPDATE 既有数据；不碰 payout_* / dry_run / 真钱。
-- 执行：mysql -u <user> -p <db> < scripts/migrations/013_schema_baseline_alignment.sql
-- ============================================================

SET @db_name = DATABASE();

-- ---------- tenants.contact_email ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'tenants'
     AND COLUMN_NAME = 'contact_email') = 0,
  'ALTER TABLE tenants ADD COLUMN contact_email VARCHAR(255) NULL DEFAULT NULL COMMENT ''联系邮箱（入驻与租户设置使用）'' AFTER email',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- orders.point_kind（与 009 同口径） ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'orders'
     AND COLUMN_NAME = 'point_kind') = 0,
  'ALTER TABLE orders ADD COLUMN point_kind VARCHAR(16) NULL DEFAULT NULL COMMENT ''逐点装卸点类型 pickup/delivery'' AFTER stop_point_id',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- orders.plate_number（与 011 同口径） ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'orders'
     AND COLUMN_NAME = 'plate_number') = 0,
  'ALTER TABLE orders ADD COLUMN plate_number VARCHAR(32) NULL DEFAULT NULL COMMENT ''进场车辆车牌'' AFTER point_kind',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SELECT '013_schema_baseline_alignment migration OK' AS result;
