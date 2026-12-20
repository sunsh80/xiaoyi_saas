-- 010_payout_authorizations.sql
-- A2 甲：微信商家转账「免确认收款授权」持久化（2026-12-18 14:12 用户拍板）
--
-- 官方口径（doc 4015901167 / 4014399423）：商户系统必须持久化
--   out_authorization_no（商户侧授权单号）与 authorization_id（微信授权单号），
--   丢失后无法再向该用户发起免确认转账。授权长期有效，直至用户/商户主动解除。
-- 设计口径：
--   · out_authorization_no = XYAUTH{sha256(brand:workerUserId)} 稳定哈希，键内不含 PII；
--   · 一个用户账号对应唯一一个生效中的授权（UNIQUE out_authorization_no）；
--   · state 与微信对齐：WAIT_USER_CONFIRM / TAKING_EFFECT / CLOSED；
--   · 不存 package_info（10 分钟有效期的短凭据，落库即过期，无留存价值）；
--   · 不存密钥/PII 明文之外的内容；表结构可重入。

CREATE TABLE IF NOT EXISTS payout_authorizations (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    brand_tenant_id BIGINT NOT NULL COMMENT '按品牌租户路由商户号（服务端环境取，不接受前端）',
    worker_user_id BIGINT NOT NULL COMMENT '小蚁 users.id，登录工人',
    out_authorization_no VARCHAR(32) NOT NULL COMMENT '商户侧授权单号 XYAUTH{hash}',
    openid VARCHAR(128) COMMENT '小蚁 AppID 下 openid（由 users 表读取）',
    authorization_id VARCHAR(128) COMMENT '微信免确认收款授权单号，生效后不可被清空',
    state VARCHAR(32) NOT NULL DEFAULT 'WAIT_USER_CONFIRM' COMMENT 'WAIT_USER_CONFIRM/TAKING_EFFECT/CLOSED',
    transfer_scene_id VARCHAR(16) NOT NULL DEFAULT '1009',
    authorize_time VARCHAR(64) COMMENT '用户确认授权时间（rfc3339）',
    close_reason VARCHAR(64) COMMENT 'CLOSED 时的关闭原因',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_payout_auth_no (out_authorization_no),
    INDEX idx_payout_auth_worker (brand_tenant_id, worker_user_id),
    INDEX idx_payout_auth_state (state)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='微信免确认收款授权单（A2 甲）';
