-- 小蚁搬运 SaaS 平台数据库设计

-- 租户表 (Tenants)
CREATE TABLE tenants (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    tenant_code VARCHAR(50) UNIQUE NOT NULL COMMENT '租户编码',
    name VARCHAR(255) NOT NULL COMMENT '租户名称',
    contact_person VARCHAR(100) COMMENT '联系人',
    contact_phone VARCHAR(20) COMMENT '联系电话',
    email VARCHAR(255) COMMENT '邮箱',
    -- 入驻/租户后台实际使用的联系邮箱字段（AuthController/Tenant.js/AdminTenantController 均引用）。
    -- 现网靠历史迁移补列，基线曾漏写导致全新环境 tenantRegister 报 ER_BAD_FIELD_ERROR（T6.6 实测）。
    contact_email VARCHAR(255) COMMENT '联系邮箱（入驻与租户设置使用）',
    address TEXT COMMENT '地址',
    logo_url VARCHAR(500) COMMENT 'LOGO地址',
    status TINYINT DEFAULT 1 COMMENT '状态: 0-禁用, 1-启用',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_tenant_code (tenant_code),
    INDEX idx_status (status)
);

-- 用户表 (Users)
CREATE TABLE users (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    tenant_id BIGINT COMMENT '租户ID；NULL=公共工人池（跨租户接单）',
    username VARCHAR(100) NOT NULL COMMENT '用户名',
    password_hash VARCHAR(255) NOT NULL COMMENT '密码哈希',
    phone VARCHAR(20) NOT NULL COMMENT '手机号',
    openid VARCHAR(128) COMMENT '微信 openid（SaaS 侧商家转账收款标识；工人入驻/绑定时写入）',
    email VARCHAR(255) COMMENT '邮箱',
    real_name VARCHAR(100) COMMENT '真实姓名',
    avatar_url VARCHAR(500) COMMENT '头像URL',
    role ENUM('tenant_admin', 'tenant_user', 'worker') NOT NULL COMMENT '角色',
    status TINYINT DEFAULT 1 COMMENT '状态: 0-禁用, 1-启用',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (tenant_id) REFERENCES tenants(id),
    INDEX idx_tenant_id (tenant_id),
    INDEX idx_username (username),
    INDEX idx_phone (phone),
    UNIQUE INDEX uk_openid (openid),
    INDEX idx_role (role)
);

-- 订单表 (Orders)
CREATE TABLE orders (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    tenant_id BIGINT NOT NULL COMMENT '租户ID',
    order_no VARCHAR(50) UNIQUE NOT NULL COMMENT '订单号',
    -- ThirdPartyOrderCreate 契约必填；Order.create 的 21 列 INSERT 依赖这三列。
    -- 2026-12-15 正向链路联调实测：缺列会让 POST /api/v1/orders 报 ER_BAD_FIELD_ERROR(1054) → HTTP 500。
    customer_name VARCHAR(100) COMMENT '客户姓名',
    phone VARCHAR(20) COMMENT '客户电话',
    address VARCHAR(500) COMMENT '客户地址',
    title VARCHAR(255) NOT NULL COMMENT '订单标题',
    description TEXT COMMENT '订单描述',
    pickup_address TEXT NOT NULL COMMENT '取货地址',
    delivery_address TEXT NOT NULL COMMENT '送货地址',
    pickup_time DATETIME COMMENT '取货时间',
    delivery_time DATETIME COMMENT '送达时间',
    distance DECIMAL(10,2) COMMENT '距离(公里)',
    weight DECIMAL(10,2) COMMENT '重量(公斤)',
    volume DECIMAL(10,2) COMMENT '体积(立方米)',
    amount DECIMAL(10,2) NOT NULL COMMENT '金额',
    status ENUM('pending', 'assigned', 'in_progress', 'completed', 'cancelled') DEFAULT 'pending' COMMENT '订单状态',
    assignee_user_id BIGINT COMMENT '接单用户ID',
    assign_time DATETIME COMMENT '分配时间',
    complete_time DATETIME COMMENT '完成时间',
    created_by BIGINT COMMENT '创建人ID',
    source ENUM('app', 'third_party') DEFAULT 'app' COMMENT '订单来源: app-小程序, third_party-第三方',
    third_party_order_no VARCHAR(100) COMMENT '第三方平台订单号',
    is_loading TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否需要装卸服务（命名权威源=wuliu-saas loading词根）',
    stop_point_id BIGINT COMMENT '站点级装卸停靠点 ID（对应 SaaS StopPoint.id）；一票多单时每点一单，订单级装卸可 NULL',
    -- 补齐 T2.5 发现的基线漂移：现网靠迁移 009/011 加列，只导 schema.sql 的新环境会 ER_BAD_FIELD_ERROR。
    point_kind VARCHAR(16) COMMENT '逐点装卸点类型 pickup/delivery（SaaS point_key 同源）',
    plate_number VARCHAR(32) COMMENT '进场车辆车牌（SaaS 邻近派发透传）',
    callback_url VARCHAR(500) COMMENT '状态回调地址',
    -- 第三方派单扩展（T1.3）。source_platform_code=谁派的；payer_platform_code=谁出钱（可不同）。
    -- loading_fee_cents 是派单即锁的金额来源（整数分），给不出装卸费的第三方不允许派装卸单。
    source_platform_code VARCHAR(50) COMMENT '派单方平台编码，回调路由依据',
    payer_platform_code VARCHAR(50) COMMENT '出资方平台编码（可与派单方不同），品牌反查依据',
    loading_fee_cents INT COMMENT '装卸费（整数分），is_loading=true 时必填，>0 且 ≤ 订单金额转分',
    loading_event_id VARCHAR(128) COMMENT '确定性幂等键（现由 order_no 推导，显式落库）',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (tenant_id) REFERENCES tenants(id),
    FOREIGN KEY (assignee_user_id) REFERENCES users(id),
    INDEX idx_tenant_id (tenant_id),
    INDEX idx_order_no (order_no),
    INDEX idx_status (status),
    INDEX idx_assignee_user_id (assignee_user_id),
    INDEX idx_created_at (created_at),
    INDEX idx_source (source),
    INDEX idx_third_party_order_no (third_party_order_no)
);

-- 接单人员表 (Workers)
CREATE TABLE workers (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    user_id BIGINT NOT NULL COMMENT '用户ID',
    worker_no VARCHAR(50) UNIQUE COMMENT '工号',
    identity_card VARCHAR(20) COMMENT '身份证号',
    license_plate VARCHAR(20) COMMENT '车牌号',
    vehicle_type VARCHAR(50) COMMENT '车辆类型',
    vehicle_photo VARCHAR(500) COMMENT '车辆照片',
    driving_license_photo VARCHAR(500) COMMENT '驾驶证照片',
    work_status TINYINT DEFAULT 1 COMMENT '工作状态: 0-休息, 1-工作中',
    rating DECIMAL(3,2) DEFAULT 5.00 COMMENT '评分',
    total_orders INT DEFAULT 0 COMMENT '总完成订单数',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    INDEX idx_user_id (user_id),
    INDEX idx_worker_no (worker_no),
    INDEX idx_work_status (work_status)
);

-- 订单操作记录表 (Order Logs)
CREATE TABLE order_logs (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    order_id BIGINT NOT NULL COMMENT '订单ID',
    operator_id BIGINT NOT NULL COMMENT '操作人ID',
    operation_type VARCHAR(50) NOT NULL COMMENT '操作类型',
    description TEXT COMMENT '操作描述',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (order_id) REFERENCES orders(id),
    FOREIGN KEY (operator_id) REFERENCES users(id),
    INDEX idx_order_id (order_id),
    INDEX idx_operator_id (operator_id)
);

-- 系统管理员表 (Admin Users)
CREATE TABLE admin_users (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    username VARCHAR(100) UNIQUE NOT NULL COMMENT '用户名',
    password_hash VARCHAR(255) NOT NULL COMMENT '密码哈希',
    real_name VARCHAR(100) COMMENT '真实姓名',
    phone VARCHAR(20) COMMENT '手机号',
    email VARCHAR(255) COMMENT '邮箱',
    role ENUM('super_admin', 'admin', 'operator') DEFAULT 'admin' COMMENT '角色',
    status TINYINT DEFAULT 1 COMMENT '状态: 0-禁用, 1-启用',
    last_login_at TIMESTAMP NULL COMMENT '最后登录时间',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_username (username),
    INDEX idx_role (role)
);

-- 账户表 (Accounts)
CREATE TABLE accounts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    user_id BIGINT COMMENT '用户ID (NULL表示平台账户)',
    tenant_id BIGINT COMMENT '租户ID (NULL表示平台账户)',
    account_type ENUM('platform', 'tenant', 'user') NOT NULL COMMENT '账户类型',
    balance DECIMAL(10,2) DEFAULT 0.00 COMMENT '余额',
    frozen_amount DECIMAL(10,2) DEFAULT 0.00 COMMENT '冻结金额',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (tenant_id) REFERENCES tenants(id),
    INDEX idx_user_id (user_id),
    INDEX idx_tenant_id (tenant_id),
    INDEX idx_account_type (account_type)
);

-- 支付记录表 (Payments)
CREATE TABLE payments (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    order_id BIGINT NOT NULL COMMENT '订单ID',
    payer_id BIGINT NOT NULL COMMENT '付款方用户ID',
    payee_id BIGINT NOT NULL COMMENT '收款方用户ID',
    amount DECIMAL(10,2) NOT NULL COMMENT '支付金额',
    payment_method ENUM('wechat_pay', 'alipay', 'balance') DEFAULT 'wechat_pay' COMMENT '支付方式',
    transaction_no VARCHAR(64) COMMENT '第三方交易号',
    status ENUM('pending', 'paid', 'failed', 'refunded') DEFAULT 'pending' COMMENT '支付状态',
    payment_time TIMESTAMP NULL COMMENT '支付时间',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (order_id) REFERENCES orders(id),
    FOREIGN KEY (payer_id) REFERENCES users(id),
    FOREIGN KEY (payee_id) REFERENCES users(id),
    INDEX idx_order_id (order_id),
    INDEX idx_transaction_no (transaction_no),
    INDEX idx_status (status)
);

-- 提现申请表 (Withdrawals)
CREATE TABLE withdrawals (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    user_id BIGINT NOT NULL COMMENT '申请提现的用户ID',
    amount DECIMAL(10,2) NOT NULL COMMENT '提现金额',
    account_info JSON COMMENT '提现账户信息 (银行卡号、支付宝账号、微信等)',
    status ENUM('pending', 'processing', 'completed', 'rejected') DEFAULT 'pending' COMMENT '状态',
    remark TEXT COMMENT '备注',
    processed_by BIGINT COMMENT '处理人ID',
    processed_at TIMESTAMP NULL COMMENT '处理时间',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (processed_by) REFERENCES admin_users(id),
    INDEX idx_user_id (user_id),
    INDEX idx_status (status),
    INDEX idx_created_at (created_at)
);

-- 佣金记录表 (Commissions)
CREATE TABLE commissions (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    order_id BIGINT NOT NULL COMMENT '订单ID',
    admin_user_id BIGINT COMMENT '操作管理员ID',
    commission_rate DECIMAL(5,4) NOT NULL COMMENT '抽佣比例',
    commission_amount DECIMAL(10,2) NOT NULL COMMENT '抽佣金额',
    platform_revenue DECIMAL(10,2) NOT NULL COMMENT '平台收入',
    description TEXT COMMENT '描述',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (order_id) REFERENCES orders(id),
    FOREIGN KEY (admin_user_id) REFERENCES admin_users(id),
    INDEX idx_order_id (order_id),
    INDEX idx_created_at (created_at)
);

-- 系统配置表 (System Configurations)
CREATE TABLE system_configs (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    config_key VARCHAR(100) UNIQUE NOT NULL COMMENT '配置键',
    config_value TEXT COMMENT '配置值',
    description VARCHAR(255) COMMENT '描述',
    updated_by BIGINT COMMENT '更新人ID',
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (updated_by) REFERENCES admin_users(id),
    INDEX idx_config_key (config_key)
);

-- 拉新活动表 (Referral Campaigns)
CREATE TABLE referral_campaigns (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    campaign_name VARCHAR(255) NOT NULL COMMENT '活动名称',
    campaign_title VARCHAR(255) NOT NULL COMMENT '活动标题',
    campaign_description TEXT COMMENT '活动描述',
    share_title VARCHAR(255) NOT NULL COMMENT '分享标题',
    share_desc VARCHAR(500) COMMENT '分享描述',
    share_image VARCHAR(500) COMMENT '分享图片',
    referral_reward_type ENUM('fixed', 'percentage') NOT NULL DEFAULT 'fixed' COMMENT '奖励类型: 固定金额/百分比',
    referral_reward_amount DECIMAL(10,2) COMMENT '推荐奖励金额',
    referral_reward_percentage DECIMAL(5,2) COMMENT '推荐奖励百分比',
    referee_reward_type ENUM('fixed', 'percentage') NOT NULL DEFAULT 'fixed' COMMENT '被推荐人奖励类型',
    referee_reward_amount DECIMAL(10,2) COMMENT '被推荐人奖励金额',
    referee_reward_percentage DECIMAL(5,2) COMMENT '被推荐人奖励百分比',
    reward_limit_per_referrer INT DEFAULT NULL COMMENT '推荐人奖励上限次数',
    reward_limit_per_referee INT DEFAULT NULL COMMENT '被推荐人奖励上限次数',
    start_time DATETIME NOT NULL COMMENT '活动开始时间',
    end_time DATETIME NOT NULL COMMENT '活动结束时间',
    status ENUM('draft', 'active', 'paused', 'ended') DEFAULT 'draft' COMMENT '活动状态',
    created_by BIGINT COMMENT '创建人ID',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (created_by) REFERENCES admin_users(id),
    INDEX idx_status (status),
    INDEX idx_start_end_time (start_time, end_time)
);

-- 推荐关系表 (Referral Relations)
CREATE TABLE referrals (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    referrer_user_id BIGINT NOT NULL COMMENT '推荐人用户ID',
    referee_user_id BIGINT NOT NULL COMMENT '被推荐人用户ID',
    campaign_id BIGINT NOT NULL COMMENT '活动ID',
    referral_code VARCHAR(50) NOT NULL COMMENT '推荐码',
    status ENUM('pending', 'confirmed', 'rewarded', 'expired') DEFAULT 'pending' COMMENT '状态',
    confirmed_at TIMESTAMP NULL COMMENT '确认时间',
    rewarded_at TIMESTAMP NULL COMMENT '奖励发放时间',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (referrer_user_id) REFERENCES users(id),
    FOREIGN KEY (referee_user_id) REFERENCES users(id),
    FOREIGN KEY (campaign_id) REFERENCES referral_campaigns(id),
    INDEX idx_referrer_user_id (referrer_user_id),
    INDEX idx_referee_user_id (referee_user_id),
    INDEX idx_campaign_id (campaign_id),
    INDEX idx_referral_code (referral_code),
    UNIQUE KEY uk_referrer_referee_campaign (referrer_user_id, referee_user_id, campaign_id)
);

-- 推荐奖励记录表 (Referral Rewards)
CREATE TABLE referral_rewards (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    referral_id BIGINT NOT NULL COMMENT '推荐关系ID',
    user_id BIGINT NOT NULL COMMENT '获奖用户ID',
    reward_type ENUM('referrer', 'referee') NOT NULL COMMENT '奖励类型: 推荐人/被推荐人',
    reward_amount DECIMAL(10,2) NOT NULL COMMENT '奖励金额',
    reward_description VARCHAR(255) COMMENT '奖励描述',
    status ENUM('pending', 'paid', 'failed') DEFAULT 'pending' COMMENT '状态',
    paid_at TIMESTAMP NULL COMMENT '支付时间',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (referral_id) REFERENCES referrals(id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    INDEX idx_referral_id (referral_id),
    INDEX idx_user_id (user_id),
    INDEX idx_status (status)
);

-- 第三方平台配置表 (Third Party Platforms)
CREATE TABLE third_party_platforms (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    name VARCHAR(100) NOT NULL COMMENT '平台名称',
    code VARCHAR(50) UNIQUE NOT NULL COMMENT '平台编码',
    -- 凭据加密灰度（015）：api_key 存 enc:v2: 密文或历史明文，鉴权改走 api_key_hash
    api_key VARCHAR(255) UNIQUE NOT NULL COMMENT 'API Key；enc:v2 密文或历史明文；鉴权改走 api_key_hash',
    api_key_hash VARCHAR(64) DEFAULT NULL COMMENT 'SHA-256(明文 API Key)，鉴权查找用；不可逆',
    api_key_prefix VARCHAR(24) DEFAULT NULL COMMENT '明文 API Key 前 20 位，仅用于展示',
    api_secret VARCHAR(255) NOT NULL COMMENT 'API Secret (用于签名验证)；enc:v2 密文或历史明文，运行时解密',
    callback_url VARCHAR(500) COMMENT '默认回调地址',
    adapter_class VARCHAR(100) DEFAULT NULL COMMENT '适配器类名，如 SaasWebhookAdapter',
    -- 第三方派单扩展（T1.3）。owner_tenant_id 是身份权威源：API Key 唯一决定租户，
    -- 不再读请求头 x-tenant-code（对抗式审查：消除越权面）。
    owner_tenant_id BIGINT DEFAULT NULL COMMENT '该平台 API Key 绑定的租户 id；NULL=存量平台未迁移，apiKeyAuth 将 fail-closed',
    subscribed_events TEXT COMMENT 'JSON 数组：订阅的出站事件类型',
    api_secret_next VARCHAR(255) DEFAULT NULL COMMENT '密钥轮换：新 secret，双签并存窗口',
    funding_mch_ref VARCHAR(100) DEFAULT NULL COMMENT '出资商户号配置引用（按 brand_tenant_id 路由）',
    credit_limit_cents INT DEFAULT 10000 COMMENT '派单信用额度（整数分），默认 100 元；累计应付达阈值触发 SUSPENDED',
    overdue_days INT DEFAULT 7 COMMENT '账龄阈值（天），超时计入欠付敞口',
    rescue_after_days INT DEFAULT 15 COMMENT '兜底代付触发天数',
    status TINYINT DEFAULT 1 COMMENT '状态: 0-禁用, 1-启用, 2-欠付冻结(SUSPENDED)',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_code (code),
    INDEX idx_api_key (api_key),
    UNIQUE INDEX uk_api_key_hash (api_key_hash),
    INDEX idx_status (status),
    INDEX idx_owner_tenant (owner_tenant_id)
);

-- 订单回调日志表 (Order Callbacks)
CREATE TABLE order_callbacks (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    order_id BIGINT NOT NULL COMMENT '订单ID',
    callback_url VARCHAR(500) NOT NULL COMMENT '回调地址',
    event_type VARCHAR(50) NOT NULL COMMENT '事件类型: status_change/payment/cancel',
    payload JSON NOT NULL COMMENT '回调数据',
    response_code INT COMMENT '响应状态码',
    response_body TEXT COMMENT '响应内容',
    status ENUM('pending', 'success', 'failed') DEFAULT 'pending' COMMENT '回调状态',
    retry_count INT DEFAULT 0 COMMENT '重试次数',
    next_retry_at TIMESTAMP NULL COMMENT '下次重试时间',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (order_id) REFERENCES orders(id),
    INDEX idx_order_id (order_id),
    INDEX idx_status (status),
    INDEX idx_next_retry_at (next_retry_at)
);

-- 商户号绑定审批表 (T1.3)：派单方提交绑定申请，管理员审批后才写 wechat_mch_transfer_config
CREATE TABLE mch_bindings (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    platform_code VARCHAR(50) NOT NULL COMMENT '派单方平台编码',
    mch_id VARCHAR(64) NOT NULL COMMENT '微信商户号',
    app_id VARCHAR(64) NOT NULL COMMENT '微信 AppID',
    serial_no VARCHAR(128) COMMENT '证书序列号',
    key_ref VARCHAR(255) COMMENT '私钥/APIv3 key 的加密存储引用（不存明文）',
    entity_name VARCHAR(255) COMMENT '商户主体名称，审批时核验与派单方企业主体一致',
    status ENUM('pending', 'approved', 'rejected') DEFAULT 'pending' COMMENT '审批状态',
    approved_by BIGINT COMMENT '审批人',
    approved_at DATETIME COMMENT '审批时间',
    reject_reason VARCHAR(500) COMMENT '驳回原因',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_platform_status (platform_code, status),
    INDEX idx_mch_id (mch_id)
);

-- 兜底代付追偿台账 (T1.3)：违约兜底后向出资平台追偿的记录
CREATE TABLE rescue_claims (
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
);

-- 插入默认配置
INSERT INTO system_configs (config_key, config_value, description) VALUES
('commission_rate', '0.1000', '默认抽佣比例 10%'),
('payment_methods', '["wechat_pay", "alipay"]', '可用支付方式'),
('min_withdrawal_amount', '10.00', '最小提现金额'),
('default_referral_campaign_id', '1', '默认推荐活动ID');

-- Webhook 状态映射配置表 (Webhook Status Mappings)
CREATE TABLE webhook_status_mappings (
    id INT PRIMARY KEY AUTO_INCREMENT,
    platform_code VARCHAR(50) NOT NULL COMMENT '平台编码，如 saas/huolala',
    external_status VARCHAR(50) NOT NULL COMMENT '外部系统状态值',
    external_label VARCHAR(100) COMMENT '外部系统状态中文标签',
    internal_status VARCHAR(50) NOT NULL COMMENT '小蚁内部状态值',
    description VARCHAR(200) COMMENT '说明',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    deleted_at TIMESTAMP NULL DEFAULT NULL COMMENT '软删除',
    UNIQUE KEY uk_platform_external (platform_code, external_status)
) COMMENT='Webhook 状态映射配置表';

-- 外部 Webhook 接收日志表 (Incoming Webhook Logs)
CREATE TABLE incoming_webhook_logs (
    id INT PRIMARY KEY AUTO_INCREMENT,
    platform_code VARCHAR(50) NOT NULL COMMENT '来源平台编码',
    event_type VARCHAR(100) NOT NULL COMMENT '事件类型',
    event_id VARCHAR(100) COMMENT '事件唯一 ID',
    raw_body TEXT NOT NULL COMMENT '原始请求体',
    mapped_order_id INT COMMENT '关联的小蚁订单 ID',
    external_order_no VARCHAR(100) COMMENT '外部订单号',
    external_old_status VARCHAR(50) COMMENT '变更前状态',
    external_new_status VARCHAR(50) COMMENT '变更后状态',
    mapped_status VARCHAR(50) COMMENT '映射后的内部状态',
    processing_status ENUM('success', 'failed', 'ignored') DEFAULT 'success' COMMENT '处理结果',
    error_message TEXT COMMENT '错误信息',
    signature_valid TINYINT(1) DEFAULT 0 COMMENT '签名是否验证通过',
    response_time_ms INT COMMENT '处理耗时（毫秒）',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_platform (platform_code),
    INDEX idx_order (mapped_order_id),
    INDEX idx_event_id (event_id),
    INDEX idx_created (created_at)
) COMMENT='外部 Webhook 接收日志表';