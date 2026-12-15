-- ============================================================
-- 迁移脚本 002: 新增装卸标记字段
-- 日期: 2026-12-15
-- 说明: orders 表增加 is_loading（是否需要装卸）。
--       命名权威源 = wuliu-saas（loading 词根），小蚁对齐不自定别名。
--       小蚁订单无站点级结构，故 is_loading 仅落订单级。
-- ============================================================

ALTER TABLE orders
  ADD COLUMN is_loading TINYINT(1) NOT NULL DEFAULT 0 COMMENT '是否需要装卸服务；true时生成搬运作业标记';

-- 索引：第三方下单/上报关联键（已存在 idx_third_party_order_no，此处不重复建）
