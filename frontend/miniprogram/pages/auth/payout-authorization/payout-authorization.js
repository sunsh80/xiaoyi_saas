/**
 * 免确认收款授权页（A2 甲，2026-12-18 14:12 拍板）
 *
 * 官方链路：后端发起授权 → package_info → wx.requestMerchantTransfer 拉起授权页
 *   → 回到本页后主动调 confirm 端点查微信授权结果（展示成功 ≠ 授权成功）。
 * 防呆：appId 必须与后端返回的 app_id 一致才允许调起，避免绑错商户号 AppID。
 */
const app = getApp();

Page({
  data: {
    state: 'NONE',
    effective: false,
    loading: false,
    message: ''
  },

  onLoad: function () {
    this.loadState();
  },

  apiUrl: function (path) {
    return app.globalData.baseUrl + '/api/v1' + path;
  },

  requestApi: function (path, method) {
    return new Promise((resolve, reject) => {
      wx.request({
        url: this.apiUrl(path),
        method: method || 'GET',
        header: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + app.globalData.token
        },
        success: (res) => {
          if (res.statusCode === 200 && res.data && res.data.ok) resolve(res.data);
          else reject(res.data || { code: 'HTTP_' + res.statusCode });
        },
        fail: (err) => reject(err)
      });
    });
  },

  loadState: function () {
    this.requestApi('/payout-authorizations/state')
      .then((r) => {
        this.setData({
          state: r.state,
          effective: !!r.effective,
          message: r.effective ? '已开通免确认收款，完单后自动到账' : '尚未开通免确认收款'
        });
      })
      .catch(() => this.setData({ message: '授权状态读取失败，请检查网络或登录态' }));
  },

  startAuthorization: function () {
    if (this.data.loading) return;
    this.setData({ loading: true, message: '正在申请授权…' });
    this.requestApi('/payout-authorizations', 'POST')
      .then((r) => {
        if (r.alreadyEffective) {
          this.setData({ loading: false, effective: true, state: 'TAKING_EFFECT', message: '已开通免确认收款' });
          return;
        }
        const appId = wx.getAccountInfoSync().miniProgram.appId;
        if (appId !== r.app_id) {
          this.setData({ loading: false, message: '小程序 AppID 与商户配置不一致，请联系管理员' });
          return;
        }
        if (!wx.canIUse('requestMerchantTransfer')) {
          this.setData({ loading: false, message: '微信版本过低，请升级后重试' });
          return;
        }
        wx.requestMerchantTransfer({
          mchId: r.mch_id,
          appId: appId,
          package: r.package_info,
          success: () => this.confirmAuthorization(),
          fail: () => this.setData({ loading: false, message: '授权页调起失败或已取消，可重试' })
        });
      })
      .catch((e) => {
        this.setData({ loading: false, message: '授权申请失败：' + ((e && e.code) || 'NETWORK_ERROR') });
      });
  },

  confirmAuthorization: function () {
    this.setData({ message: '正在核实授权结果…' });
    this.requestApi('/payout-authorizations/confirm', 'POST')
      .then(() => {
        this.setData({ loading: false, effective: true, state: 'TAKING_EFFECT', message: '已开通免确认收款，完单后自动到账' });
      })
      .catch((e) => {
        this.setData({
          loading: false,
          message: '授权尚未生效：' + ((e && e.code) || 'UNKNOWN') + '，可稍后点「查询授权结果」'
        });
      });
  }
});
