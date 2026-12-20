// test/order-plate-number.test.js
/**
 * 逐点 5km 邻近派发的小蚁侧承接：车牌列 / 接单透传 / 前端展示 静态判据
 * 不连库、不发网络、不碰钱：防 INSERT 列与占位符错位、防丢列、防前端看不到车牌。
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('Q1 迁移 011 可重入、只加列不改数据', () => {
  const sql = read('scripts/migrations/011_add_order_plate_number.sql');
  assert.match(sql, /information_schema\.COLUMNS/);
  assert.match(sql, /PREPARE stmt FROM/);
  assert.match(sql, /COLUMN_NAME = 'plate_number'/);
  assert.match(sql, /ALTER TABLE orders ADD COLUMN plate_number VARCHAR\(32\)/);
  assert.doesNotMatch(sql, /UPDATE orders SET/i);
  assert.doesNotMatch(sql, /DROP|DELETE FROM/i);
});

test('Q2 Order.create 的 INSERT 列与占位符数量严格一致（错位会 500）', () => {
  const src = read('backend/models/Order.js');
  const block = src.slice(src.indexOf('static async create'), src.indexOf('return result.insertId'));
  const cols = block.match(/INSERT INTO \$\{this\.tableName\}\s*([\s\S]*?)\)\s*VALUES/);
  const values = block.match(/VALUES \(([\s\S]*?)\)`/);
  assert.ok(cols && values, '必须能定位 INSERT 列清单与 VALUES');
  const colCount = cols[1].split(',').map(s => s.trim()).filter(Boolean).length;
  const placeholderCount = (values[1].match(/\?/g) || []).length;
  assert.strictEqual(colCount, placeholderCount, `列 ${colCount} vs 占位符 ${placeholderCount}`);
  // T2.2 派单即锁新增 4 列（source/payer platform, loading_fee_cents, loading_event_id）：24 → 28
  assert.strictEqual(colCount, 28);
  assert.match(cols[1], /plate_number/);
  assert.ok(block.includes('orderData.plate_number || null'));
});

test('Q3 Order 构造函数暴露 plate_number（详情接口能返回给小程序）', () => {
  const src = read('backend/models/Order.js');
  assert.match(src, /this\.plate_number = data\.plate_number \|\| null/);
});

test('Q4 ThirdPartyOrderController 接收并归一 plate_number，空值落 null', () => {
  const src = read('backend/controllers/ThirdPartyOrderController.js');
  // T2.2 解构新增 loading_fee_cents/payer_platform_code，plate_number 不再是最后一项
  assert.match(src, /plate_number\s*,/m);
  assert.match(src, /plate_number: plate_number \? String\(plate_number\)\.trim\(\)\.slice\(0, 32\) : null/);
  assert.match(src, /pickup_time: pickup_time \|\| null/);
  assert.match(src, /delivery_time: delivery_time \|\| null/);
});

test('Q5 详情页展示车牌 + 时间口径（预计抵达，不是实际到达）', () => {
  const wxml = read('frontend/miniprogram/pages/orders/detail.wxml');
  assert.match(wxml, /进场车辆车牌/);
  assert.match(wxml, /\{\{order\.plate_number\}\}/);
  assert.match(wxml, /预计抵达（20km\/h 测算，非实际到达）/);
  assert.match(wxml, /\{\{order\.pickup_time \|\| '待定'\}\}/);
  assert.match(wxml, /\{\{order\.delivery_time \|\| '待定'\}\}/);
});

test('Q6 车牌不落到资金表 / 不动 dry_run', () => {
  // 只检查可执行 SQL，注释里记录了红线说明，不该被当成违规语句
  const statements = read('scripts/migrations/011_add_order_plate_number.sql')
    .split('\n').filter(line => !line.trim().startsWith('--')).join('\n');
  assert.doesNotMatch(statements, /payout_|dry_run|wechat_mch_transfer_config/);
  const ctrl = read('backend/controllers/ThirdPartyOrderController.js');
  assert.doesNotMatch(ctrl, /dry_run|payout_authorization/);
});
