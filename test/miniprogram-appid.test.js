'use strict';

/**
 * 小蚁小程序 AppID 口径判据（2026-12-18）
 *
 * 拍板：小蚁前端使用 WMS 司机端 AppID wx8337b2680ffdd7c8 发布，
 * 使 wx.getAccountInfoSync().miniProgram.appId 与 WMS 的 openid 体系一致。
 *
 * 开源对比取舍（只借思路，不搬代码）：
 * - EastWorld/wechat-app-mall pages/asset/index.js：appId 由后端 res.data.appId 直传，
 *   无运行时一致性校验，且依赖 apifm-wxapi SDK（依赖成本高）⇒ 不采用；
 * - yudaocode/yudao-mall-uniapp sheep/platform/provider/wechat/miniProgram.js：
 *   appId 取 wx.getAccountInfoSync().miniProgram.appId（运行时），但 uni-app 技术栈不匹配，
 *   且无后端 r.app_id 防呆 ⇒ 只借鉴取值思路；
 * - 小蚁现实现 = 运行时取值 + 与后端 r.app_id 比对（比两者都严）⇒ 保留，仅对齐配置值。
 * 两仓维护状态：2026-11/12 均有提交，非停更仓库；stars 不作判优依据。
 *
 * 本测试锁死：项目配置、小程序内旧值残留、授权页防呆、后端配置事实源、预检夹具不漂移。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MP = path.join(ROOT, 'frontend', 'miniprogram');
const EXPECTED_APPID = 'wx8337b2680ffdd7c8';
const OLD_APPID = 'wxcaf2858a89da3d5b';
const read = p => fs.readFileSync(p, 'utf8');

test('D1 project.config.json appid 为 WMS 司机端 AppID 且格式合规', () => {
  const cfg = JSON.parse(read(path.join(MP, 'project.config.json')));
  assert.equal(cfg.appid, EXPECTED_APPID);
  assert.match(cfg.appid, /^wx[0-9a-f]{16}$/);
});

test('D2 小程序源码内无旧 AppID 残留（换壳不留双口径）', () => {
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|json|wxml|wxss)$/.test(e.name) && e.name !== 'project.config.json') files.push(p);
    }
  })(MP);
  assert.ok(files.length > 20, '小程序源码文件数异常，扫描范围失效');
  for (const f of files) assert.doesNotMatch(read(f), new RegExp(OLD_APPID), f);
});

test('D3 授权页 appId 取运行时值，且与后端 r.app_id 防呆比对', () => {
  const src = read(path.join(MP, 'pages/auth/payout-authorization/payout-authorization.js'));
  assert.match(src, /wx\.getAccountInfoSync\(\)\.miniProgram\.appId/);
  assert.match(src, /appId !== r\.app_id/);
  assert.match(src, /wx\.requestMerchantTransfer\(\{[\s\S]{0,400}appId:\s*appId/);
});

test('D4 后端授权 appid / app_id 均取自 wechat_mch_transfer_config，不硬编码', () => {
  const auth = read(path.join(ROOT, 'backend/services/MchTransferAuthorizationService.js'));
  assert.match(auth, /appid:\s*config\.app_id/);
  assert.match(auth, /app_id:\s*ctx\.config\.app_id/);
  const transfer = read(path.join(ROOT, 'backend/services/MchTransferService.js'));
  assert.match(transfer, /FROM wechat_mch_transfer_config/);
});

test('D5 预检 C6 格式判据接受新 appid，且夹具与发布口径一致', () => {
  const pre = read(path.join(ROOT, 'scripts/x3-payout-preflight.js'));
  assert.match(pre, /app_id:\s*'wx8337b2680ffdd7c8'/);
  assert.match(pre, /\/\^wx\[a-z0-9\]\{16,\}\$\/i/);
  assert.doesNotMatch(pre, new RegExp(OLD_APPID));
});

test('D6 三态均走 nginx /xy/ 公网入口，不因换 AppID 改回裸地址', () => {
  const env = read(path.join(MP, 'utils/config.js'));
  assert.match(env, /develop:\s*\{ apiBaseUrl: 'https:\/\/api\.ifyes\.top\/xy'/);
  assert.match(env, /trial:\s*\{ apiBaseUrl: 'https:\/\/api\.ifyes\.top\/xy'/);
  assert.match(env, /release:\s*\{ apiBaseUrl: 'https:\/\/api\.ifyes\.top\/xy'/);
  assert.match(env, /PUBLIC_PATH_PREFIX = '\/xy'/);
});
