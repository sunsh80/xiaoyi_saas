// pages/auth/tenant-register/tenant-register.js
const app = getApp();

Page({
  data: {
    tenant_name: '',
    address: '',
    contact_person: '',
    contact_phone: '',
    contact_email: '',
    admin_username: '',
    admin_password: '',
    confirm_password: '',
    // T6.1 入驻页扩展：勾选"我是派单方"后多填平台信息
    is_dispatch_platform: false,
    platform_name: '',
    platform_code: '',
    callback_url: ''
  },

  onLoad: function () {
    // 页面加载
  },

  // 输入处理
  onInput: function (e) {
    const field = e.currentTarget.dataset.field;
    const value = e.detail.value;
    
    const data = {};
    data[field] = value;
    this.setData(data);
  },

  // 勾选"我是派单方"（checkbox 的 value 走 e.detail.value）
  onSwitchDispatch: function (e) {
    // checkbox-group 的 detail.value 是数组，空数组 [] 也是 truthy，必须判长度
    const v = e.detail.value;
    this.setData({ is_dispatch_platform: Array.isArray(v) ? v.length > 0 : !!v });
  },

  // 验证表单
  validateForm: function () {
    const { 
      tenant_name, 
      contact_person, 
      contact_phone,
      admin_username,
      admin_password,
      confirm_password
    } = this.data;

    if (!tenant_name) {
      wx.showToast({ title: '请输入企业名称', icon: 'none' });
      return false;
    }

    if (!contact_person) {
      wx.showToast({ title: '请输入联系人姓名', icon: 'none' });
      return false;
    }

    if (!contact_phone || contact_phone.length !== 11) {
      wx.showToast({ title: '请输入正确的手机号', icon: 'none' });
      return false;
    }

    if (!admin_username) {
      wx.showToast({ title: '请设置用户名', icon: 'none' });
      return false;
    }

    if (!admin_password || admin_password.length < 6) {
      wx.showToast({ title: '密码至少 6 位', icon: 'none' });
      return false;
    }

    if (admin_password !== confirm_password) {
      wx.showToast({ title: '两次密码不一致', icon: 'none' });
      return false;
    }

    // T6.1 派单方扩展校验（与服务端 normalizePlatformParams 同口径）
    if (this.data.is_dispatch_platform) {
      if (!this.data.platform_name) {
        wx.showToast({ title: '请输入平台名称', icon: 'none' });
        return false;
      }
      const code = String(this.data.platform_code || '').trim();
      if (code && !/^[a-z0-9_]{2,50}$/.test(code)) {
        wx.showToast({ title: '平台编码需小写字母/数字/下划线', icon: 'none' });
        return false;
      }
      if (!/^https?:\/\/[^\s]+$/i.test(String(this.data.callback_url || '').trim())) {
        wx.showToast({ title: '请输入合法的回调地址', icon: 'none' });
        return false;
      }
    }

    return true;
  },

  // 提交注册
  submitRegister: function () {
    if (!this.validateForm()) {
      return;
    }

    wx.showLoading({ title: '提交中...' });

    const { 
      tenant_name, 
      address, 
      contact_person, 
      contact_phone, 
      contact_email,
      admin_username,
      admin_password,
      is_dispatch_platform,
      platform_name,
      platform_code,
      callback_url
    } = this.data;

    // 调用租户注册 API
    wx.request({
      url: `${app.globalData.apiBaseUrl}/api/auth/tenant-register`,
      method: 'POST',
      data: {
        tenant_name,
        address,
        contact_person,
        contact_phone,
        contact_email: contact_email || null,
        admin_username,
        admin_password,
        // T6.1：非派单方不传这些字段，服务端不会创建平台
        ...(is_dispatch_platform ? {
          is_dispatch_platform: true,
          platform_name,
          platform_code: platform_code || undefined,
          callback_url
        } : {})
      },
      success: (res) => {
        wx.hideLoading();
        
        if (res.data.success) {
          wx.showModal({
            title: '注册成功',
            content: '您的注册申请已提交，请等待总后台审批。审批通过后会通知您。',
            showCancel: false,
            success: () => {
              // 返回登录页
              wx.navigateBack({ delta: 2 });
            }
          });
        } else {
          wx.showToast({
            title: res.data.message || '注册失败',
            icon: 'none'
          });
        }
      },
      fail: (err) => {
        wx.hideLoading();
        console.error('注册失败:', err);
        
        // 演示模式：模拟成功
        wx.showModal({
          title: '注册成功（演示）',
          content: '演示模式下，租户注册申请已提交。实际项目中需连接后端 API。',
          showCancel: false,
          success: () => {
            wx.navigateBack({ delta: 2 });
          }
        });
      }
    });
  }
});
