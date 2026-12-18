-- 011_add_order_plate_number.sql
-- 逐点 5km 邻近派发：小蚁侧承接 SaaS 派单带来的车辆车牌（2026-12-18 22:2x 用户拍板）
--
-- 背景：旧链路「下单即透传」，派单 body 无车牌；新链路要求「承运商派车 + 距目的地 5km」
--   才让小蚁侧看见装卸点，且必须给出明确的地点 / 时间 / 车牌才能进行卸货。
--   SaaS 侧由 XiaoyiProximityDispatchService 从 tenant_vehicles.plate_number 取值放进 body，
--   本侧 orders 原无该列，故只加一列承载，不改任何既有行。
-- 口径：plate_number 属于「进场车辆标识」，不是工人身份、不是资金字段；可空（存量订单级装卸兼容）。
-- 可重入：MySQL 无 ADD COLUMN IF NOT EXISTS，用 information_schema + PREPARE 判定（沿用 009 风格）。
-- 红线：只加列，不 UPDATE 既有数据；不碰 dry_run、不碰 payout_* 三表、不碰真钱。

SET @db_name = DATABASE();

SET @ddl_plate_number = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE orders ADD COLUMN plate_number VARCHAR(32) NULL DEFAULT NULL COMMENT ''进场车辆车牌（SaaS 邻近派发透传）'' AFTER point_kind',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'plate_number'
);
PREPARE stmt FROM @ddl_plate_number;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
