// backend/models/ThirdPartyPlatform.js

const { getTenantConnection } = require('../middleware/tenant');

class ThirdPartyPlatform {
  static tableName = 'third_party_platforms';

  constructor(data = {}) {
    this.id = data.id;
    this.name = data.name;
    this.code = data.code;
    this.api_key = data.api_key;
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
   * 根据 API Key 查找平台
   *
   * T1.1：status IN (1, 2) —— 欠付冻结(2)的平台也要能查到，
   * 让 apiKeyAuth 返回明确的 403 PLATFORM_SUSPENDED 而非笼统 401。
   * status=0（禁用）仍视为无效 key。
   */
  static async findByApiKey(apiKey) {
    const pool = getTenantConnection('global');
    const connection = await pool.getConnection();
    try {
      const [rows] = await connection.execute(
        `SELECT * FROM ${this.tableName} WHERE api_key = ? AND status IN (1, 2)`,
        [apiKey]
      );
      return rows.length > 0 ? new ThirdPartyPlatform(rows[0]) : null;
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
      return rows.length > 0 ? new ThirdPartyPlatform(rows[0]) : null;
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
      return rows.length > 0 ? new ThirdPartyPlatform(rows[0]) : null;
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
      return rows.map(row => new ThirdPartyPlatform(row));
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
      const [result] = await connection.execute(
        `INSERT INTO ${this.tableName}
        (name, code, api_key, api_secret, callback_url, status)
        VALUES (?, ?, ?, ?, ?, ?)`,
        [
          platformData.name,
          platformData.code,
          platformData.api_key,
          platformData.api_secret,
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
