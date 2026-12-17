#!/usr/bin/env node
/**
 * API 一致性简单检查（补齐 package.json 中 sync-api 引用的缺失脚本）
 *
 * 只读：核对 openapi/openapi.yaml 的路径 $ref 均可解析，且后端路由新增的
 * 商家转账相关路径都在契约中登记。不做破坏性校验，避免误伤存量路由/契约差异。
 *
 * 运行：npm run sync-api
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = __dirname;
const main = fs.readFileSync(path.join(root, 'openapi/openapi.yaml'), 'utf8');
const lines = main.split('\n');
const paths = [];
let inPaths = false;
for (const line of lines) {
  if (/^paths:/.test(line)) { inPaths = true; continue; }
  if (inPaths && /^[a-z]/.test(line)) break;
  if (inPaths) {
    const m = line.match(/^  (\/[^:]+):\s*$/);
    if (m) paths.push(m[1]);
    const r = line.match(/\$ref:\s*'([^']+)'/);
    if (r) {
      const [file, pointer] = r[1].split('#');
      const target = path.join(root, 'openapi', file);
      if (!fs.existsSync(target)) {
        console.error(`FAIL $ref 文件不存在: ${r[1]}`);
        process.exit(1);
      }
      const content = fs.readFileSync(target, 'utf8');
      const key = (pointer || '').replace(/^#?\/?paths\//, '').replace(/~1/g, '/').replace(/~0/g, '~');
      if (pointer && !content.includes(`${key}:`)) {
        console.error(`FAIL $ref 目标不存在: ${r[1]} (key=${key})`);
        process.exit(1);
      }
    }
  }
}

const routeFiles = ['backend/routes/v1.js', 'backend/routes/api.js', 'backend/routes/admin.js'];
const routeSrc = routeFiles.map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
const required = [
  '/v1/payments/wechat/transfer-notify',
  '/v1/payouts/requests',
  '/v1/webhook/incoming/saas/payable',
];
const missingContracts = required.filter(p => !paths.includes(p));
const missingRoutes = required.filter(p => !routeSrc.includes(`'${p.replace('/v1', '')}'`));

console.log(`契约路径数: ${paths.length}`);
console.log(`$ref 解析: 全部可解析`);
console.log(`X1 新增路由契约登记: ${required.length - missingContracts.length}/${required.length}`);
console.log(`X1 新增路由实现登记: ${required.length - missingRoutes.length}/${required.length}`);
if (missingContracts.length || missingRoutes.length) {
  console.error(`FAIL 缺失: contracts=${missingContracts.join(',')} routes=${missingRoutes.join(',')}`);
  process.exit(1);
}
console.log('PASS API 一致性检查通过');
