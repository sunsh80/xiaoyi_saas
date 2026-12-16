-- 006_add_order_stop_point_id.sql
-- 站点级装卸（一票多单）：小蚁 orders 加 stop_point_id，承接 SaaS 派发边界的 OpenAPI StopPoint.id。
-- 语义：每点一张作业单，third_party_order_no 含该 ID 仅作幂等键；跨系统站点语义以本列为准。
-- 兼容：订单级装卸（无站点）该列为 NULL，不影响存量。
-- 可重入：先判列再 ALTER（MySQL information_schema）。

SET @db := DATABASE();
SET @exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'stop_point_id'
);
SET @sql := IF(@exists = 0,
  'ALTER TABLE orders ADD COLUMN stop_point_id BIGINT NULL COMMENT ''站点级装卸停靠点 ID（SaaS StopPoint.id）'' AFTER is_loading',
  'SELECT ''skip: stop_point_id already exists'' AS msg'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 索引：按站点查作业单（逐点回传/转账取证用）
SET @idx := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'orders' AND INDEX_NAME = 'idx_stop_point_id'
);
SET @sql2 := IF(@idx = 0,
  'ALTER TABLE orders ADD INDEX idx_stop_point_id (stop_point_id)',
  'SELECT ''skip: idx_stop_point_id already exists'' AS msg'
);
PREPARE stmt2 FROM @sql2;
EXECUTE stmt2;
DEALLOCATE PREPARE stmt2;
