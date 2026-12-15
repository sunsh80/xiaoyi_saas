-- ============================================================
-- 迁移脚本 004: users 表新增微信 openid（商家转账收款标识）
-- 日期: 2026-12-15
-- 背景: SaaS 侧分账采用「商家转账到零钱」直接转给装卸工人，
--       需要收款人 openid。小蚁 users 表原无此字段，回传
--       loading.completed 的 operator 无法携带收款标识。
-- 说明: MySQL 8.0 不支持 ADD COLUMN IF NOT EXISTS；重复执行会报
--       Duplicate column name，属预期，可忽略。全新安装以
--       docs/database/schema.sql 为准（已同步该字段与唯一索引）。
-- ============================================================

ALTER TABLE users
  ADD COLUMN openid VARCHAR(128) NULL COMMENT '微信 openid（SaaS 侧商家转账收款标识；工人入驻/绑定时写入）' AFTER phone,
  ADD UNIQUE INDEX uk_openid (openid);
