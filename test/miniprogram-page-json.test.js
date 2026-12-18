'use strict';

/**
 * 小程序页面注册判据（2026-12-18）
 *
 * 背景：开发者工具 2.02.2609231 / 基础库 3.18.2 打开项目报
 * 「页面 json 文件缺失，无法注册为页面」共 8 条：app.json 注册 15 页，
 * 其中 index/orders.list/orders.detail/profile/login/referral.{index,detail,share}
 * 缺同名 .json，导致首页都注册不了。补齐后锁死，防止再漂移。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MP = path.join(__dirname, '..', 'frontend', 'miniprogram');
const app = JSON.parse(fs.readFileSync(path.join(MP, 'app.json'), 'utf8'));
const pages = app.pages;

test('P1 app.json 注册的每个页面都有同名合法 .json', () => {
  assert.ok(pages.length >= 15);
  for (const p of pages) {
    const f = path.join(MP, p + '.json');
    assert.ok(fs.existsSync(f), `缺页面配置 ${p}.json`);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(f, 'utf8')), `${p}.json 非法`);
  }
});

test('P2 每个页面 .json 含 usingComponents（与存量页面同风格）', () => {
  for (const p of pages) {
    const j = JSON.parse(fs.readFileSync(path.join(MP, p + '.json'), 'utf8'));
    assert.ok(j.usingComponents && typeof j.usingComponents === 'object', `${p}.json 缺 usingComponents`);
  }
});

test('P3 每个注册页面 .js 与 .wxml 均在，且 tabBar 三个 pagePath 已注册', () => {
  for (const p of pages) {
    assert.ok(fs.existsSync(path.join(MP, p + '.js')), `缺 ${p}.js`);
    assert.ok(fs.existsSync(path.join(MP, p + '.wxml')), `缺 ${p}.wxml`);
  }
  for (const t of app.tabBar.list) assert.ok(pages.includes(t.pagePath), `tabBar 未注册 ${t.pagePath}`);
});
