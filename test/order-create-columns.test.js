/**
 * test/order-create-columns.test.js
 * 静态契约：Order.create 的 INSERT 列数 === VALUES 占位符数 === 绑定值数。
 *
 * 事故背景（2026-12-17）：加 stop_point_id 时多写了一个 `?`（23 vs 22），
 * 单元测试因 mock 掉 Order.create 未发现，生产建单直接 ER_WRONG_VALUE_COUNT_ON_ROW。
 * 本测试不连库、不发网，纯源码静态计数，专门锁这类「列/值不匹配」。
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '../backend/models/Order.js'), 'utf8');

function counts() {
  const lines = src.split('\n');
  // 列清单：INSERT INTO ${this.tableName} 后紧接的括号段
  const colsLineStart = lines.findIndex(l => /INSERT INTO \$\{this\.tableName\}/.test(l));
  assert.ok(colsLineStart >= 0, '应找到 INSERT INTO 语句');
  let colText = '';
  for (let i = colsLineStart; i < lines.length; i++) {
    const open = lines[i].indexOf('(');
    if (open >= 0) {
      colText = lines[i].slice(open + 1);
      for (let j = i + 1; j < lines.length; j++) {
        colText += lines[j];
        if (lines[j].includes(')')) break;
      }
      break;
    }
  }
  const cols = colText
    .split(')')[0]
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const valuesLine = lines.find(l => l.trim().startsWith('VALUES ('));
  assert.ok(valuesLine, '应找到 VALUES 行');
  const placeholders = (valuesLine.match(/\?/g) || []).length;

  // 绑定值：VALUES 行之后到 connection.release 前的 orderData.*/orderNo 行
  const vIdx = lines.indexOf(valuesLine);
  let bindings = 0;
  for (let i = vIdx + 1; i < lines.length; i++) {
    if (lines[i].includes('connection.release')) break;
    const t = lines[i].trim();
    if (/^(orderData\.|orderNo)/.test(t)) bindings++;
  }
  return { cols: cols.length, placeholders, bindings, colNames: cols };
}

test('Order.create 列数 = 占位符数 = 绑定值数', () => {
  const c = counts();
  assert.strictEqual(c.placeholders, c.cols, `VALUES 占位符(${c.placeholders}) 应等于列数(${c.cols})`);
  assert.strictEqual(c.bindings, c.cols, `绑定值(${c.bindings}) 应等于列数(${c.cols})`);
});

test('Order.create 含站点级 stop_point_id 列', () => {
  const c = counts();
  assert.ok(c.colNames.includes('stop_point_id'), 'INSERT 应包含 stop_point_id 列');
});
