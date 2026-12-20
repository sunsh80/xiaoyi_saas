-- 007_create_payout_ledger.sql
-- P2-6d X1：小蚁侧「商家转账」通用发放账本（不碰真钱，dry_run 默认开）
--
-- 设计口径（见工作区《装卸费分账链-设计与TODO.md》§7）：
--   · 品牌商应分配给小蚁的钱，在小蚁侧发放；装卸只是 biz_type 的第一条业务线。
--   · 商户凭证不落明文：wechat_mch_transfer_config 只存证书路径与 APIv3 密钥的环境变量
--     引用名（api_v3_key_ref），私钥文件与密钥值由小蚁侧部署环境自持。
--   · 跨侧 point_key 是「占用/已付」事实源：与 SaaS loading_fee_points.point_key 同构
--     （<order_id>:<stop_point_id|order>:<point_kind>），一条应付只能被一条通道 claim。
--   · 幂等：request_no / out_bill_no 双唯一；同键不同参视为误用（Stripe 契约）。
--   · 表结构可重入：全部 CREATE TABLE IF NOT EXISTS。

CREATE TABLE IF NOT EXISTS wechat_mch_transfer_config (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    brand_tenant_id BIGINT NOT NULL COMMENT 'SaaS 品牌租户 ID，按此路由商户号',
    mch_id VARCHAR(32) NOT NULL COMMENT '微信商户号',
    app_id VARCHAR(64) NOT NULL COMMENT '本侧小程序 AppID（须已绑定到 mch_id）',
    serial_no VARCHAR(128) NOT NULL COMMENT '商户证书序列号',
    key_path VARCHAR(512) NOT NULL COMMENT '商户私钥文件路径（小蚁侧磁盘自持）',
    api_v3_key_ref VARCHAR(128) NOT NULL DEFAULT 'WECHAT_API_V3_KEY' COMMENT 'APIv3 密钥的环境变量名，不存密钥值',
    transfer_scene_id VARCHAR(16) NOT NULL DEFAULT '1009' COMMENT '转账场景 ID，生产在用 1009',
    transfer_notify_url VARCHAR(512) COMMENT '转账回执地址，必须与支付回调分开',
    payout_channel VARCHAR(32) NOT NULL DEFAULT 'xiaoyi' COMMENT 'xiaoyi=本侧发放；saas_legacy=人工应急通道',
    dry_run TINYINT NOT NULL DEFAULT 1 COMMENT '1=只校验不调用微信；默认开',
    status TINYINT NOT NULL DEFAULT 1 COMMENT '0=停用 1=启用',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_mch_transfer_brand (brand_tenant_id),
    INDEX idx_mch_transfer_mch (mch_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='商家转账商户配置（按品牌租户路由）';

CREATE TABLE IF NOT EXISTS payout_obligations (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    biz_type VARCHAR(32) NOT NULL COMMENT '业务线：loading_fee 为第一条',
    biz_ref VARCHAR(128) NOT NULL COMMENT '业务单号，如 SaaS order_id',
    point_key VARCHAR(191) NOT NULL COMMENT '跨侧唯一键，与 SaaS loading_fee_points.point_key 同构',
    worker_user_id BIGINT COMMENT '小蚁 users.id',
    worker_openid VARCHAR(128) COMMENT '小蚁 AppID 下 openid（路径内降级用）',
    authorization_id VARCHAR(128) COMMENT '免确认收款授权单号（推荐路径）',
    amount_cents INT NOT NULL COMMENT '按分计，禁止浮点累加',
    brand_tenant_id BIGINT NOT NULL,
    payout_channel VARCHAR(32) NOT NULL DEFAULT 'xiaoyi',
    source_event_id VARCHAR(128) COMMENT '小蚁完单上报 event_id',
    status VARCHAR(24) NOT NULL DEFAULT 'payable' COMMENT 'payable/claimed/paid/void',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_obligation (biz_type, biz_ref, point_key),
    INDEX idx_obligation_status (status),
    INDEX idx_obligation_brand (brand_tenant_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='通用业务应付单（装卸费只是其中一条业务线）';

CREATE TABLE IF NOT EXISTS payout_orders (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    request_no VARCHAR(128) NOT NULL COMMENT '幂等键，同键同参回放；键不含 PII',
    out_bill_no VARCHAR(128) NOT NULL COMMENT '微信商户单号，按点唯一，SYSTEM_ERROR 不换号',
    obligation_ids TEXT COMMENT 'JSON 数组：本次发放覆盖的 obligation id',
    amount_cents INT NOT NULL,
    brand_tenant_id BIGINT NOT NULL,
    payout_channel VARCHAR(32) NOT NULL DEFAULT 'xiaoyi',
    receiver_type VARCHAR(24) NOT NULL DEFAULT 'authorization_id' COMMENT 'authorization_id / openid',
    receiver_ref VARCHAR(128) COMMENT '授权单号或 openid（非手机号明文）',
    state VARCHAR(32) NOT NULL DEFAULT 'created' COMMENT 'created/processing/success/failed',
    dry_run TINYINT NOT NULL DEFAULT 1,
    notify_payload TEXT COMMENT '微信回执解密后的明文（凭证留存）',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_payout_request (request_no),
    UNIQUE KEY uk_payout_out_bill_no (out_bill_no),
    INDEX idx_payout_state (state)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='发放单（一笔商家转账对应一行）';

CREATE TABLE IF NOT EXISTS payout_audit (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    event_type VARCHAR(64) NOT NULL COMMENT 'obligation.record/void、order.create/close、notify.received 等',
    request_no VARCHAR(128),
    out_bill_no VARCHAR(128),
    point_keys TEXT COMMENT 'JSON 数组，跨侧 point_key 占用/已付事实留痕',
    detail TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_payout_audit_event (event_type),
    INDEX idx_payout_audit_request (request_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='发放账本审计流水';
