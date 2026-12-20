#!/usr/bin/env node
/**
 * 总后台首个管理员初始化 / 密码重置（幂等）。
 *
 * 背景：生产 admin_users 为空，admin/login.html 原先靠 mock token 免鉴权使用。
 * 接真实登录后必须有一个管理员账号，否则现网总后台会被锁死。
 *
 * 凭据纪律：本脚本不含任何真实密码；密码来自 --generate（随机，一次性打印）、
 * 环境变量 ADMIN_BOOTSTRAP_PASSWORD 或 --password 参数。**不要**把密码写进仓库或日志。
 *
 * 用法：
 *   node scripts/bootstrap-admin.js --username admin --role super_admin --generate
 *   ADMIN_BOOTSTRAP_PASSWORD=... node scripts/bootstrap-admin.js --username admin --role admin
 *   node scripts/bootstrap-admin.js --username admin --password '...'
 *
 * 运行：可重复执行（ON DUPLICATE KEY UPDATE），重复跑会重置密码与角色。
 */
'use strict';

const path = require('path');
const crypto = require('crypto');

// 依赖可能只装在 backend/node_modules（生产部署形态），做一次回退
function load(name) {
  try {
    return require(name);
  } catch (e) {
    return require(path.join(__dirname, '..', 'backend', 'node_modules', name));
  }
}

const mysql = load('mysql2/promise');
const bcrypt = load('bcryptjs');
try {
  load('dotenv').config({ path: path.join(__dirname, '..', 'backend', '.env') });
} catch (e) {
  // 生产可能已 source .env，忽略
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
}

function randomPassword() {
  // 24 字符，去易混淆字符，足够强且不进 shell history
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%';
  const bytes = crypto.randomBytes(24);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

async function main() {
  const username = arg('--username');
  const role = arg('--role') || 'super_admin';
  let password = process.env.ADMIN_BOOTSTRAP_PASSWORD || arg('--password');
  let generated = false;

  if (process.argv.includes('--generate')) {
    password = randomPassword();
    generated = true;
  }
  if (!username || !password) {
    console.error('FAIL 缺少 --username 或密码（--generate / ADMIN_BOOTSTRAP_PASSWORD / --password）');
    process.exit(1);
  }
  if (!['super_admin', 'admin'].includes(role)) {
    console.error('FAIL --role 只能是 super_admin 或 admin');
    process.exit(1);
  }

  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'xiaoyi_banyun',
    charset: 'utf8mb4',
  });

  try {
    const hash = await bcrypt.hash(password, 10);
    const [result] = await conn.execute(
      `INSERT INTO admin_users (username, password_hash, real_name, role, status)
       VALUES (?, ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE
         password_hash = VALUES(password_hash),
         role = VALUES(role),
         status = 1,
         updated_at = NOW()`,
      [username, hash, '系统管理员', role]
    );
    const [rows] = await conn.execute(
      'SELECT id, username, role, status FROM admin_users WHERE username = ?',
      [username]
    );
    console.log('OK', JSON.stringify({
      action: result.insertId ? 'created' : 'updated',
      admin: rows[0],
    }));
    if (generated) {
      // 一次性展示，之后不回显、不落盘
      console.log(`ONE_TIME_PASSWORD=${password}`);
      console.log('请立即保存并首次登录后修改；此密码不会再次显示，也不写入日志/仓库。');
    }
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error('FAIL bootstrap-admin:', e.message);
  process.exit(1);
});
