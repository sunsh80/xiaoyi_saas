-- ============================================================
-- 迁移脚本 005: users.tenant_id 改可空（公共工人池）
-- 日期: 2026-12-16
-- 背景: 权威 schema.sql 原写 tenant_id NOT NULL，但文档《租户注册审批系统说明》
--       与 workerRegister/publicWorkerLogin 的实际设计是：工人入驻后
--       users.tenant_id = NULL，属公共工人池、可跨租户接单。
--       2026-12-16 注册测试工人「小板凳」时实测撞 ERROR 1048
--       (Column 'tenant_id' cannot be null) → 全新安装无法建公共工人。
-- 影响: 只放宽约束；NULL 不受外键 users_ibfk_1 约束，存量数据不变。
-- 说明: 重复执行安全（MODIFY 幂等）。全新安装以 schema.sql 为准（已同步）。
-- ============================================================

ALTER TABLE users
  MODIFY COLUMN tenant_id BIGINT NULL COMMENT '租户ID；NULL=公共工人池（跨租户接单）';
