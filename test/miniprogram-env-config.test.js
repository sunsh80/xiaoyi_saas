'use strict';

/**
 * 小蚁小程序环境配置判据（2026-12-18）
 * 背景：app.js:17 原硬编码 setBaseUrl('http://localhost:4000')，真机必连不上生产。
 * 本测试锁死三态映射、异常 fail-closed、正式版 HTTPS 强制，以及 app.js 不再硬编码本机端口。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const CONFIG = path.join(ROOT, 'frontend', 'miniprogram', 'utils', 'config.js');
const APP = path.join(ROOT, 'frontend', 'miniprogram', 'app.js');

/** 用指定 envVersion 装载配置（每次清 cache，模拟独立启动）。 */
function load(envVersion, opts = {}) {
  delete require.cache[require.resolve(CONFIG)];
  global.wx = {
    getAccountInfoSync: () => {
      if (opts.throwOnAccountInfo) throw new Error('base library unavailable');
      return { miniProgram: { envVersion } };
    }
  };
  return require(CONFIG);
}

test.afterEach(() => { delete global.wx; });

test('P1 develop：改指公网 HTTPS，禁止明文，不回落 localhost', () => {
  const c = load('develop');
  assert.equal(c.getEnvVersion(), 'develop');
  assert.equal(c.getApiBaseUrl(), 'https://api.ifyes.top/xy');
  assert.equal(c.allowsHttp(), false);
});

test('P11 静态：三态基址统一公网 HTTPS，且配置内无 localhost 明文基址', () => {
  const src = fs.readFileSync(CONFIG, 'utf8');
  assert.match(src, /develop:\s*\{ apiBaseUrl: 'https:\/\/api\.ifyes\.top\/xy', allowHttp: false \}/);
  assert.match(src, /trial:\s*\{ apiBaseUrl: 'https:\/\/api\.ifyes\.top\/xy', allowHttp: false \}/);
  assert.match(src, /release:\s*\{ apiBaseUrl: 'https:\/\/api\.ifyes\.top\/xy', allowHttp: false \}/);
  assert.doesNotMatch(src, /apiBaseUrl:\s*'http:\/\/localhost:4000'/);
});

test('P2 trial：走公网 HTTPS，禁止明文', () => {
  const c = load('trial');
  assert.equal(c.getApiBaseUrl(), 'https://api.ifyes.top/xy');
  assert.equal(c.allowsHttp(), false);
});

test('P3 release：走公网 HTTPS，禁止明文', () => {
  const c = load('release');
  assert.equal(c.getApiBaseUrl(), 'https://api.ifyes.top/xy');
  assert.equal(c.allowsHttp(), false);
});

test('P4 基础库异常：按 release 处理，绝不回落 localhost', () => {
  const c = load('develop', { throwOnAccountInfo: true });
  assert.equal(c.getEnvVersion(), 'release');
  assert.equal(c.getApiBaseUrl(), 'https://api.ifyes.top/xy');
});

test('P5 非法/缺失 envVersion：按 release 处理', () => {
  assert.equal(load('unknown').getEnvVersion(), 'release');
  assert.equal(load(undefined).getEnvVersion(), 'release');
});

test('P6 正式版被改成 http：getApiBaseUrl 抛明确错误（fail-closed）', () => {
  const c = load('release');
  c.ENV_CONFIG.release.apiBaseUrl = 'http://49.232.171.135:3001';
  assert.throws(() => c.getApiBaseUrl(), /仅允许 HTTPS/);
});

test('P7 正式版基址为空：抛明确错误，不静默回落', () => {
  const c = load('release');
  c.ENV_CONFIG.release.apiBaseUrl = '';
  assert.throws(() => c.getApiBaseUrl(), /未配置 API 基址/);
});

test('P8 app.js 已改为读配置，且无 localhost:4000 硬编码', () => {
  const src = fs.readFileSync(APP, 'utf8');
  assert.match(src, /require\('\.\/utils\/config\.js'\)/);
  assert.match(src, /config\.getApiBaseUrl\(\)/);
  assert.doesNotMatch(src, /setBaseUrl\('http:\/\/localhost:4000'\)/);
});

test('P9 静态：app.js 启动失败分支不回落本机端口、有明确提示', () => {
  const src = fs.readFileSync(APP, 'utf8');
  assert.match(src, /catch \(err\)/);
  assert.match(src, /接口地址未就绪/);
  assert.doesNotMatch(src, /setBaseUrl\('http:\/\/localhost/);
});

test('P10 配置无新增依赖、保持 CommonJS', () => {
  const src = fs.readFileSync(CONFIG, 'utf8');
  assert.match(src, /module\.exports/);
  assert.doesNotMatch(src, /require\('(?!node:)/);
});
