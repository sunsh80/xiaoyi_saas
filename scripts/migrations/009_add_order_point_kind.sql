-- 009_add_order_point_kind.sql
-- 资金链审查 §4 ①：逐点装卸点类型落库（装货/卸货），不碰钱、不改任何既有行。
--
-- 背景：SaaS 派发幂等键改为 <order_id>-<stop|order>-<point_kind>，
-- 小蚁 orders 只有 stop_point_id，同站点 pickup/delivery 两张作业单无法区分；
-- 完单回传必须带 point_kind，SaaS 才能精确关账与推 identity。
-- 可重入：MySQL 无 ADD COLUMN IF NOT EXISTS，用 information_schema + PREPARE 判定。
-- 红线：只加列，不 UPDATE 既有数据；存量行为 NULL（订单级装卸兼容），dry_run 默认仍为 1。

SET @db_name = DATABASE();

SET @ddl_point_kind = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE orders ADD COLUMN point_kind VARCHAR(16) NULL DEFAULT NULL COMMENT ''逐点装卸点类型 pickup/delivery（SaaS point_key 同源）'' AFTER stop_point_id',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'point_kind'
);
PREPARE stmt FROM @ddl_point_kind;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
