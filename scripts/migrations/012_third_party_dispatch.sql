-- ============================================================
-- 012_third_party_dispatch.sql
-- 第三方租户派单 API 对接：数据模型增量（T1.3/T1.4）
--
-- 幂等设计：所有 ADD COLUMN 先查 information_schema.COLUMNS，
--          所有 CREATE TABLE 用 IF NOT EXISTS，可重复执行无报错。
-- 权威 DDL：docs/database/schema.sql（本脚本是增量迁移，不改生产库结构定义）
-- 执行：mysql -u <user> -p <db> < scripts/migrations/012_third_party_dispatch.sql
-- ============================================================

SET @db_name = DATABASE();

-- ---------- third_party_platforms 加列 ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'owner_tenant_id') = 0,
  'ALTER TABLE third_party_platforms ADD COLUMN owner_tenant_id BIGINT DEFAULT NULL COMMENT ''API Key 绑定的租户 id；NULL=存量未迁移，fail-closed'' AFTER adapter_class',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'subscribed_events') = 0,
  'ALTER TABLE third_party_platforms ADD COLUMN subscribed_events TEXT COMMENT ''JSON 数组：订阅的出站事件类型'' AFTER owner_tenant_id',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'api_secret_next') = 0,
  'ALTER TABLE third_party_platforms ADD COLUMN api_secret_next VARCHAR(255) DEFAULT NULL COMMENT ''密钥轮换新 secret'' AFTER subscribed_events',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'funding_mch_ref') = 0,
  'ALTER TABLE third_party_platforms ADD COLUMN funding_mch_ref VARCHAR(100) DEFAULT NULL COMMENT ''出资商户号配置引用'' AFTER api_secret_next',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'credit_limit_cents') = 0,
  'ALTER TABLE third_party_platforms ADD COLUMN credit_limit_cents INT DEFAULT 10000 COMMENT ''派单信用额度（整数分），默认 100 元'' AFTER funding_mch_ref',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'overdue_days') = 0,
  'ALTER TABLE third_party_platforms ADD COLUMN overdue_days INT DEFAULT 7 COMMENT ''账龄阈值（天）'' AFTER credit_limit_cents',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'rescue_after_days') = 0,
  'ALTER TABLE third_party_platforms ADD COLUMN rescue_after_days INT DEFAULT 15 COMMENT ''兜底代付触发天数'' AFTER overdue_days',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- status 注释扩展（0/1/2），MySQL 不改类型只改注释
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND COLUMN_NAME = 'status' AND COLUMN_COMMENT NOT LIKE '%SUSPENDED%') > 0,
  'ALTER TABLE third_party_platforms MODIFY COLUMN status TINYINT DEFAULT 1 COMMENT ''状态: 0-禁用, 1-启用, 2-欠付冻结(SUSPENDED)''',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- idx_owner_tenant 索引
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.STATISTICS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'third_party_platforms'
     AND INDEX_NAME = 'idx_owner_tenant') = 0,
  'ALTER TABLE third_party_platforms ADD INDEX idx_owner_tenant (owner_tenant_id)',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- orders 加列 ----------
SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'orders'
     AND COLUMN_NAME = 'source_platform_code') = 0,
  'ALTER TABLE orders ADD COLUMN source_platform_code VARCHAR(50) COMMENT ''派单方平台编码，回调路由依据'' AFTER callback_url',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'orders'
     AND COLUMN_NAME = 'payer_platform_code') = 0,
  'ALTER TABLE orders ADD COLUMN payer_platform_code VARCHAR(50) COMMENT ''出资方平台编码（可与派单方不同）'' AFTER source_platform_code',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'orders'
     AND COLUMN_NAME = 'loading_fee_cents') = 0,
  'ALTER TABLE orders ADD COLUMN loading_fee_cents INT COMMENT ''装卸费（整数分），派单即锁金额来源'' AFTER payer_platform_code',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @sql = (SELECT IF(
  (SELECT COUNT(*) FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = @db_name AND TABLE_NAME = 'orders'
     AND COLUMN_NAME = 'loading_event_id') = 0,
  'ALTER TABLE orders ADD COLUMN loading_event_id VARCHAR(128) COMMENT ''确定性幂等键'' AFTER loading_fee_cents',
  'SELECT 1'
));
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ---------- 新表 ----------
CREATE TABLE IF NOT EXISTS mch_bindings (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    platform_code VARCHAR(50) NOT NULL COMMENT '派单方平台编码',
    mch_id VARCHAR(64) NOT NULL COMMENT '微信商户号',
    app_id VARCHAR(64) NOT NULL COMMENT '微信 AppID',
    serial_no VARCHAR(128) COMMENT '证书序列号',
    key_ref VARCHAR(255) COMMENT '私钥/APIv3 key 的加密存储引用（不存明文）',
    entity_name VARCHAR(255) COMMENT '商户主体名称，审批时核验',
    status ENUM('pending', 'approved', 'rejected') DEFAULT 'pending' COMMENT '审批状态',
    approved_by BIGINT COMMENT '审批人',
    approved_at DATETIME COMMENT '审批时间',
    reject_reason VARCHAR(500) COMMENT '驳回原因',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_platform_status (platform_code, status),
    INDEX idx_mch_id (mch_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='商户号绑定审批表';

CREATE TABLE IF NOT EXISTS rescue_claims (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    platform_code VARCHAR(50) NOT NULL COMMENT '被追偿的出资平台编码',
    obligation_id BIGINT COMMENT '关联 payout_obligations.id',
    point_key VARCHAR(191) COMMENT '跨侧点键',
    rescue_out_bill_no VARCHAR(128) COMMENT '兜底代付的微信商户单号',
    amount_cents INT NOT NULL COMMENT '代付金额（整数分）',
    status ENUM('open', 'recovered', 'written_off') DEFAULT 'open' COMMENT '追偿状态；未 recovered 不解封平台',
    approved_by BIGINT COMMENT '兜底审批人',
    approved_at DATETIME COMMENT '审批时间',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_platform_status (platform_code, status),
    INDEX idx_obligation (obligation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='兜底代付追偿台账';

SELECT '012_third_party_dispatch migration OK' AS result;
