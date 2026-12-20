// backend/models/ThirdPartyPlatform.js

const { getTenantConnection } = require('../middleware/tenant');
const Crypto = require('../utils/platformCrypto');

class ThirdPartyPlatform {
  static tableName = 'third_party_platforms';

  constructor(data = {}) {
    this.id = data.id;
    this.name = data.name;
    this.code = data.code;
    this.api_key = data.api_key;
    this.api_key_hash = data.api_key_hash;
    this.api_key_prefix = data.api_key_prefix;
    this.api_secret = data.api_secret;
    this.callback_url = data.callback_url;
    this.adapter_class = data.adapter_class;
    // T1.3 增量字段必须映射到实例：apiKeyAuth 依赖 owner_tenant_id 定租户身份，
    // T5 风控/密钥轮换依赖其余字段。漏映射会让 findByApiKey 返回的对象
    // owner_tenant_id=undefined → 任何平台都被判 403 PLATFORM_NOT_MIGRATED（T5.6 E2E 实测发现）。
    this.owner_tenant_id = data.owner_tenant_id;
    this.subscribed_events = data.subscribed_events;
    this.api_secret_next = data.api_secret_next;
    this.funding_mch_ref = data.funding_mch_ref;
    this.credit_limit_cents = data.credit_limit_cents;
    this.overdue_days = data.overdue_days;
    this.rescue_after_days = data.rescue_after_days;
    this.status = data.status;
    this.created_at = data.created_at;
    this.updated_at = data.updated_at;
  }

  /**
   * 根据 API Key 查找平台（凭据加密灰度双读）
   *
   * T1.1：status IN (1, 2) —— 欠付冻结(2)的平台也要能查到，
   * 让 apiKeyAuth 返回明确的 403 PLATFORM_SUSPENDED 而非笼统 401。
   * status=0（禁用）仍视为无效 key。
   *
   * 灰度双读顺序：
   *   ① 按 api_key_hash = SHA256(明文) 查（加密后的新行，不可逆）
   *   ② 查不到再按 api_key 明文直查（存量未回填行，不中断现网鉴权）
   * 任一步解密 secret 失败都会抛错（fail-closed），绝不拿密文当 HMAC 密钥。
   */
  static async findByApiKey(apiKey) {
    const pool = getTenantConnection('global');
    const connection = await pool.getConnection();
    try {
      const where = 'status IN (1, 2)';
      let [rows] = await connection.execute(
        `SELECT * FROM ${this.tableName} WHERE api_key_hash = ? AND ${where}`,
        [Crypto.hashApiKey(apiKey)]
      );
      if (rows.length === 0) {
        [rows] = await connection.execute(
          `SELECT * FROM ${this.tableName} WHERE api_key = ? AND ${where}`,
          [apiKey]
        );
      }
      return rows.length > 0 ? new ThirdPartyPlatform(Crypto.decryptPlatformRow(rows[0])) : null;
    } finally {
      connection.release();
    }
  }

  /**
   * 根据 ID 查找平台
   */
  static async findById(id) {
    const pool = getTenantConnection('global');
    const connection = await pool.getConnection();
    try {
      const [rows] = await connection.execute(
        `SELECT * FROM ${this.tableName} WHERE id = ?`,
        [id]
      );
      return rows.length > 0 ? new ThirdPartyPlatform(Crypto.decryptPlatformRow(rows[0])) : null;
    } finally {
      connection.release();
    }
  }

  /**
   * 根据编码查找平台
   */
  static async findByCode(code) {
    const pool = getTenantConnection('global');
    const connection = await pool.getConnection();
    try {
      const [rows] = await connection.execute(
        `SELECT * FROM ${this.tableName} WHERE code = ?`,
        [code]
      );
      return rows.length > 0 ? new ThirdPartyPlatform(Crypto.decryptPlatformRow(rows[0])) : null;
    } finally {
      connection.release();
    }
  }

  /**
   * 获取所有启用的平台列表
   */
  static async findAll() {
    const pool = getTenantConnection('global');
    const connection = await pool.getConnection();
    try {
      const [rows] = await connection.execute(
        `SELECT * FROM ${this.tableName} WHERE status = 1 ORDER BY created_at DESC`
      );
      return rows.map(row => new ThirdPartyPlatform(Crypto.decryptPlatformRow(row)));
    } finally {
      connection.release();
    }
  }

  /**
   * 创建平台
   */
  static async create(platformData) {
    const pool = getTenantConnection('global');
    const connection = await pool.getConnection();
    try {
      // 走同一套灰度口径：有密钥则密文 + hash + 前缀，无密钥仍写明文（可读双兼容）
      const cred = Crypto.prepareCredentialFields({
        apiKey: platformData.api_key,
        apiSecret: platformData.api_secret,
      });
      const [result] = await connection.execute(
        `INSERT INTO ${this.tableName}
        (name, code, api_key, api_key_hash, api_key_prefix, api_secret, callback_url, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          platformData.name,
          platformData.code,
          cred.api_key,
          cred.api_key_hash,
          cred.api_key_prefix,
          cred.api_secret,
          platformData.callback_url || null,
          platformData.status !== undefined ? platformData.status : 1
        ]
      );
      return result.insertId;
    } finally {
      connection.release();
    }
  }

  /**
   * 更新平台
   */
  static async update(id, updateData) {
    const pool = getTenantConnection('global');
    const connection = await pool.getConnection();
    try {
      const fields = [];
      const values = [];

      if (updateData.name !== undefined) {
        fields.push('name = ?');
        values.push(updateData.name);
      }
      if (updateData.callback_url !== undefined) {
        fields.push('callback_url = ?');
        values.push(updateData.callback_url);
      }
      if (updateData.status !== undefined) {
        fields.push('status = ?');
        values.push(updateData.status);
      }

      if (fields.length === 0) return false;

      values.push(id);
      await connection.execute(
        `UPDATE ${this.tableName} SET ${fields.join(', ')} WHERE id = ?`,
        values
      );
      return true;
    } finally {
      connection.release();
    }
  }
}

module.exports = ThirdPartyPlatform;
