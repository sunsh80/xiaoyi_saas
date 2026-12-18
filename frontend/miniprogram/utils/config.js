/**
 * 小蚁搬运小程序环境配置（零依赖，与 wuliu-saas/wx-program/utils/config.js 同构）
 *
 * 2026-12-18 开源对比取舍（只借鉴思路，不搬代码）：
 * - 三态映射 + getEnvVersion() try/catch：参考 itwanger/paicoding 的 paicoding-miniapp/utils/config.js
 * - "正式版不回退地址" + 非 develop 强制 HTTPS：参考 dudke/Frame 的 app/services/request.js
 * - 不引入构建期环境注入：paicoding 2026-07 已移除 weapp-vite；小蚁为原生 CommonJS 小程序，无构建链
 * - 不采用 SaaS 的 CURRENT_ENV 手动常量：发版前手改正是本次 localhost:4000 上线的根因
 *
 * 异常时按 release 处理（参考 ONTHEREIN/GZUS-PRO 口径），不回落到 localhost：
 * 真机上基础库异常应走生产域名并明确报错，绝不能静默连手机本地端口。
 */

// 各环境 API 基址。app.js 请求格式为 `${baseUrl}/api${path}`。
// 三态统一走公网 HTTPS 入口（2026-12-18 19:0x 拍板：develop 由本机 4000 改指公网）。
// 依赖 nginx `location ^~ /xy/ { proxy_pass http://127.0.0.1:3001/; }`（已上线，见《装卸费分账链-设计与TODO.md》§7.27）。
// 注意：envVersion 由微信运行时打标，开发者工具模拟器恒为 develop；改指公网后开发态请求会落生产后端。
const ENV_CONFIG = {
  develop: { apiBaseUrl: 'https://api.ifyes.top/xy', allowHttp: false },
  trial:   { apiBaseUrl: 'https://api.ifyes.top/xy', allowHttp: false },
  release: { apiBaseUrl: 'https://api.ifyes.top/xy', allowHttp: false }
};

const PUBLIC_PATH_PREFIX = '/xy';

/** 读取微信运行版本；异常或非小程序环境按正式版处理（fail-closed）。 */
function getEnvVersion() {
  try {
    const info = wx.getAccountInfoSync();
    const v = info && info.miniProgram && info.miniProgram.envVersion;
    return v === 'develop' || v === 'trial' || v === 'release' ? v : 'release';
  } catch (e) {
    return 'release';
  }
}

/** 当前环境配置对象。 */
function getEnvConfig() {
  return ENV_CONFIG[getEnvVersion()] || ENV_CONFIG.release;
}

/**
 * 取 API 基址并做协议校验。
 * 三态均必须 HTTPS（develop 改指公网后不再允许明文 http）。
 * 校验不过抛明确错误，由 app.js 启动时捕获并提示，绝不静默回落 localhost。
 */
function getApiBaseUrl() {
  const env = getEnvVersion();
  const cfg = ENV_CONFIG[env] || ENV_CONFIG.release;
  const url = (cfg.apiBaseUrl || '').replace(/\/$/, '');
  if (!url) throw new Error('[config] ' + env + ' 未配置 API 基址，请先补 nginx /xy/ 转发与配置');
  if (!/^https:\/\//.test(url) && !cfg.allowHttp) {
    throw new Error('[config] ' + env + ' 仅允许 HTTPS 接口地址，当前为 ' + url);
  }
  if (/^http:\/\//.test(url) && !cfg.allowHttp) {
    throw new Error('[config] ' + env + ' 禁止 HTTP 明文接口地址');
  }
  return url;
}

/** 是否允许明文 HTTP（三态均 false，保留供请求层做二次防呆）。 */
function allowsHttp() {
  return getEnvConfig().allowHttp === true;
}

module.exports = {
  ENV_CONFIG,
  PUBLIC_PATH_PREFIX,
  getEnvVersion,
  getEnvConfig,
  getApiBaseUrl,
  allowsHttp
};
