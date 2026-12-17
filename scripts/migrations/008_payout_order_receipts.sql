-- 008_payout_order_receipts.sql
-- P2-6d X2b：真实出金前置的凭证列（不碰钱、不改任何既有行）
--
-- 背景：007 的 payout_orders 只有 notify_payload（微信回执解密明文），
--   真实发起转账后返回的 transfer_bill_no / package_info 无处结构化留存。
--   package_info 是 openid 降级路径唤起「用户确认收款」的必需凭据，
--   transfer_bill_no 是零申报/凭证链与人工追回的检索键。
-- 可重入：MySQL 无 ADD COLUMN IF NOT EXISTS，用 information_schema + PREPARE 判定。
-- 红线：只加列，不 UPDATE 任何既有数据，dry_run 默认仍为 1。

SET @db_name = DATABASE();

SET @ddl_transfer_bill_no = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE payout_orders ADD COLUMN transfer_bill_no VARCHAR(128) DEFAULT NULL COMMENT ''微信转账单据号'' AFTER notify_payload',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'payout_orders' AND COLUMN_NAME = 'transfer_bill_no'
);
PREPARE stmt FROM @ddl_transfer_bill_no;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl_package_info = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE payout_orders ADD COLUMN package_info TEXT DEFAULT NULL COMMENT ''确认收款 package_info（凭证留存）'' AFTER transfer_bill_no',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'payout_orders' AND COLUMN_NAME = 'package_info'
);
PREPARE stmt FROM @ddl_package_info;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl_wx_state = (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE payout_orders ADD COLUMN wx_state VARCHAR(32) DEFAULT NULL COMMENT ''微信回执原始 state（四态留痕）'' AFTER package_info',
    'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'payout_orders' AND COLUMN_NAME = 'wx_state'
);
PREPARE stmt FROM @ddl_wx_state;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
