# 第三方订单 API 接入指南

> ## ⚠️ 内部参考文档，请勿对外交付
>
> **对外交付请使用 [`第三方租户API接口文档.md`](./第三方租户API接口文档.md)（v3.2，唯一对外权威）。**
>
> 本文件同时记录了**遗留 SaaS 双轨链路**与**新增第三方租户 v2 契约**（附录 A/B/C），
> 正文的 `x-tenant-code` 认证方式与 §3 旧签名算法属于遗留链路，**不适用于新接入的第三方租户**；
> 文中还含内部实现细节（表名、服务文件路径、内部日志口径）。直接发给第三方会造成接驳错误。
> 如两者有出入，以对外文档为准。本文件保留作为内部历史链路与实现参考。

> 本文档介绍第三方平台如何通过 API 接入小蚁搬运平台，实现订单创建、状态查询、对账等功能。

## 概述

小蚁搬运提供 RESTful API 供第三方平台接入，主要功能包括：

- **创建订单** - 第三方平台推送订单到小蚁搬运
- **查询订单** - 查询订单状态和详情
- **取消订单** - 取消未完成的订单
- **对账查询** - 按日期范围查询订单，用于财务对账
- **状态回调** - 订单状态变更时主动通知第三方
- **微信支付** - 集成微信支付能力

## 接入流程

### 1. 申请接入

联系小蚁搬运平台管理员，提供以下信息：

- 平台名称
- 平台编码（英文，如 `huolala`）
- 回调地址（用于接收订单状态变更通知）

平台审核通过后，会分配：
- **API Key** - 用于接口认证
- **API Secret** - 用于回调签名验证

### 2. 认证方式

所有 API 请求需要在请求头中携带：

```
X-Api-Key: your_api_key_here
x-tenant-code: tenant_code_here
```

- `X-Api-Key`: 平台分配的 API Key
- `x-tenant-code`: 租户编码（订单归属的租户）

### 3. 签名验证（回调）

订单状态变更回调时，会在请求头中携带签名：

```
X-Callback-Signature: signature_hex
X-Callback-Timestamp: timestamp
```

签名算法：`HMAC-SHA256(event_type + "." + timestamp + "." + JSON.stringify(data), api_secret)`

## API 接口

### 基础信息

- **Base URL**: `https://api.xiaoyibanyun.com/api/v1`
- **认证方式**: API Key（请求头 `X-Api-Key`）
- **数据格式**: JSON
- **字符编码**: UTF-8

### 通用响应格式

```json
{
  "success": true,
  "message": "操作成功",
  "data": { ... }
}
```

错误响应：

```json
{
  "success": false,
  "message": "错误描述"
}
```

---

## 接口详情

### 1. 创建订单

**POST** `/v1/orders`

创建新订单并推送到小蚁搬运平台。

#### 请求参数

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| customer_name | string | 是 | 客户姓名 |
| phone | string | 是 | 客户电话 |
| address | string | 是 | 客户地址 |
| amount | number | 是 | 订单金额 |
| third_party_order_no | string | 否 | 第三方订单号（用于对账，不可重复） |
| title | string | 否 | 订单标题 |
| description | string | 否 | 订单描述 |
| pickup_address | string | 否 | 取货地址 |
| delivery_address | string | 否 | 送货地址 |
| pickup_time | datetime | 否 | 取货时间（ISO 8601） |
| delivery_time | datetime | 否 | 送货时间（ISO 8601） |
| distance | number | 否 | 距离(km) |
| weight | number | 否 | 重量(kg) |
| volume | number | 否 | 体积(m³) |
| items | array | 否 | 物品列表 `[{name, quantity}]` |
| notes | string | 否 | 备注 |
| callback_url | string | 否 | 状态回调地址（覆盖平台默认回调） |

#### 请求示例

```bash
curl -X POST https://api.xiaoyibanyun.com/api/v1/orders \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: your_api_key" \
  -H "x-tenant-code: default" \
  -d '{
    "customer_name": "张三",
    "phone": "13800138000",
    "address": "北京市朝阳区xxx大厦",
    "title": "家庭搬迁",
    "pickup_address": "北京市朝阳区xxx大厦",
    "delivery_address": "北京市海淀区yyy园区",
    "amount": 280.00,
    "third_party_order_no": "TP202401230001",
    "callback_url": "https://your-domain.com/callback/order"
  }'
```

#### 响应示例

```json
{
  "success": true,
  "message": "订单创建成功",
  "data": {
    "id": 1,
    "order_no": "XY2401231015001234",
    "third_party_order_no": "TP202401230001",
    "source": "third_party",
    "customer_name": "张三",
    "phone": "13800138000",
    "address": "北京市朝阳区xxx大厦",
    "amount": 280.00,
    "status": "pending",
    "callback_url": "https://your-domain.com/callback/order",
    "created_at": "2024-01-23T10:15:00.000Z",
    "updated_at": "2024-01-23T10:15:00.000Z"
  }
}
```

#### 错误码

| HTTP 状态码 | 说明 |
|------------|------|
| 400 | 参数校验失败 |
| 401 | API Key 无效或平台已禁用 |
| 409 | 第三方订单号已存在 |

---

### 2. 查询订单

**GET** `/v1/orders/{order_no}`

查询订单状态和详情。

#### 路径参数

| 参数 | 说明 |
|------|------|
| order_no | 小蚁搬运订单号（创建时返回的 `order_no`） |

#### 请求示例

```bash
curl -X GET https://api.xiaoyibanyun.com/api/v1/orders/XY2401231015001234 \
  -H "X-Api-Key: your_api_key" \
  -H "x-tenant-code: default"
```

#### 响应示例

```json
{
  "success": true,
  "data": {
    "id": 1,
    "order_no": "XY2401231015001234",
    "third_party_order_no": "TP202401230001",
    "source": "third_party",
    "customer_name": "张三",
    "status": "in_progress",
    "amount": 280.00,
    ...
  }
}
```

#### 订单状态说明

| 状态 | 说明 |
|------|------|
| pending | 待处理 |
| assigned | 已分配（工人已接单） |
| in_progress | 进行中 |
| completed | 已完成 |
| cancelled | 已取消 |

---

### 3. 取消订单

**POST** `/v1/orders/{order_no}/cancel`

取消未完成的订单。

#### 请求参数

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| reason | string | 否 | 取消原因 |

#### 请求示例

```bash
curl -X POST https://api.xiaoyibanyun.com/api/v1/orders/XY2401231015001234/cancel \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: your_api_key" \
  -H "x-tenant-code: default" \
  -d '{"reason": "客户临时取消"}'
```

#### 响应示例

```json
{
  "success": true,
  "message": "订单已取消",
  "data": {
    "order_no": "XY2401231015001234",
    "status": "cancelled"
  }
}
```

#### 限制

- 已完成（completed）或已取消（cancelled）的订单无法再次取消

---

### 4. 对账查询

**GET** `/v1/orders/reconciliation`

按日期范围查询订单列表，用于财务对账。

#### 查询参数

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| startDate | date | 是 | 开始日期（YYYY-MM-DD） |
| endDate | date | 是 | 结束日期（YYYY-MM-DD） |
| page | int | 否 | 页码，默认 1 |
| limit | int | 否 | 每页数量，默认 20，最大 100 |

#### 请求示例

```bash
curl -X GET "https://api.xiaoyibanyun.com/api/v1/orders/reconciliation?startDate=2024-01-01&endDate=2024-01-31&page=1&limit=20" \
  -H "X-Api-Key: your_api_key" \
  -H "x-tenant-code: default"
```

#### 响应示例

```json
{
  "success": true,
  "data": {
    "orders": [
      {
        "order_no": "XY2401231015001234",
        "third_party_order_no": "TP202401230001",
        "amount": 280.00,
        "status": "completed",
        "created_at": "2024-01-23T10:15:00.000Z"
      }
    ],
    "pagination": {
      "page": 1,
      "pageSize": 20,
      "total": 100,
      "pages": 5
    },
    "summary": {
      "total_amount": 28000.00,
      "order_count": 100
    }
  }
}
```

---

## 状态回调

### 回调格式

订单状态变更时，系统会向配置的 `callback_url` 发送 POST 请求：

```json
{
  "event_type": "order_status_change",
  "timestamp": 1706000000,
  "data": {
    "order_no": "XY2401231015001234",
    "third_party_order_no": "TP202401230001",
    "status": "in_progress",
    "amount": 280.00,
    "updated_at": "2024-01-23T10:30:00.000Z"
  },
  "sign": "a1b2c3d4e5f6..."
}
```

### 事件类型

| event_type | 说明 |
|------------|------|
| order_status_change | 订单状态变更 |
| order_cancel | 订单取消 |

### 签名验证

```javascript
const crypto = require('crypto');

function verifySignature(eventType, timestamp, data, signature, apiSecret) {
  const signString = `${eventType}.${timestamp}.${JSON.stringify(data)}`;
  const expectedSignature = crypto
    .createHmac('sha256', apiSecret)
    .update(signString)
    .digest('hex');
  
  return crypto.timingSafeEqual(
    Buffer.from(signature),
    Buffer.from(expectedSignature)
  );
}
```

### 回调响应

第三方需返回 HTTP 200 表示接收成功，否则系统会重试（最多 3 次，退避 1s/2s/4s）。

> **注意**：下方「作业完成上报」方向与本章相反——本章是**小蚁 → 第三方**的状态回调（发往 `callback_url`），下章是**小蚁 → SaaS 平台**的装卸作业事实出站，签名串格式不同，不可混用。

---

## 作业完成上报（小蚁 → SaaS 平台）

第三方订单在小蚁侧完成装卸作业后，由小蚁主动向 SaaS 平台上报一条**作业事实**，不携带也不写入订单 `status`（两套 `completed` 语义不同）。实现见 `backend/services/LoadingReportService.js`，接收端见 SaaS 侧 `backend/api/handlers/webhook/xiaoyiLoadingCompleted.js`。

### 触发与目标

- 触发条件：`order.source === 'third_party'` 且 `order.is_loading` 为真；否则直接返回 `{ ok: true, skipped: true }`，不发请求。
- 目标地址：`https://api.ifyes.top/api/webhook/incoming/xiaoyi/loading-completed`，可用环境变量 `XIAOYI_LOADING_REPORT_URL` 覆盖。
- 密钥：取 `ThirdPartyPlatform.findByCode('saas')` 的 `api_secret`，且要求 `status === 1`；取不到或状态不对返回 `SAAS_PLATFORM_NOT_CONFIGURED`，fail-closed 不发请求。

### 请求头与签名

| Header | 值 |
|---|---|
| `Content-Type` | `application/json` |
| `X-Event-ID` | `${order_no}_loading_completed`，确定性生成，作为接收端幂等键 |
| `X-Timestamp` | 秒级 Unix 时间戳字符串 |
| `X-Signature` | `sha256=<hex>` |

签名与小蚁入站 `SaasWebhookAdapter.verifySignature` 对称，对**序列化后的原始 body** 计算：

```javascript
const signature = 'sha256=' + crypto
  .createHmac('sha256', apiSecret)
  .update(`${timestamp}.${JSON.stringify(payload)}`)
  .digest('hex');
```

接收端用 `headers['x-signature']` / `headers['x-timestamp']` / `headers['x-event-id']` 与原始 body 校验：时间戳与当前时间偏差不得超过 300 秒（防重放），原始 body 不得超过 256 KB，签名比对走 `timingSafeEqual`；校验失败返回 `401 INVALID_SIGNATURE`。**该签名串是 `${timestamp}.${rawBody}`，与上方「状态回调」的 `${eventType}.${timestamp}.${JSON.stringify(data)}` 不是同一算法**，接入方不要复用回调示例代码。

### 请求体

| 字段 | 类型 | 说明 |
|---|---|---|
| `event_type` | string | 固定 `loading.completed` |
| `third_party_order_no` | string | 第三方订单号，接收端据此定位订单 |
| `is_loading` | boolean | 固定 `true` |
| `stop_point_id` | number / null | 站点级逐点标识（OpenAPI `StopPoint.id`）；订单级装卸无站点时为 `null` |
| `point_kind` | `pickup` / `delivery` / null | 逐点点类型；同站点 pickup/delivery 靠它精确关账，存量订单级装卸为 `null` |
| `completed_at` | string | 北京时间 ISO `+08:00` |
| `evidence_urls` | string[] | 服务端签名的相对路径 `/api/v1/evidence/<token>`（由 `/v1/evidence/upload` 返回的 `url` 取得，绝不塞 base64 原文），最多 9 条；非数组收敛为空数组 |
| `operator` | object | `{ type: 'xiaoyi_worker', id, openid }` |

示例：

```json
{
  "event_type": "loading.completed",
  "third_party_order_no": "TP202401230001",
  "is_loading": true,
  "stop_point_id": 51,
  "point_kind": "pickup",
  "completed_at": "2026-12-18T15:30:00+08:00",
  "evidence_urls": ["/api/v1/evidence/<token>"],
  "operator": { "type": "xiaoyi_worker", "id": 7, "openid": "oXXXX" }
}
```

### `operator.{id,openid}` 防呆（P2-3）

`operator.openid` 是 SaaS 侧商家转账的收款标识，从小蚁 `users` 表按 `assignee_user_id` 查询；未迁移 004、查不到或查询异常时返回 `null`，**不阻断上报**（装卸事实不能丢），但必须显式告警：

- `operator.id` 缺失：告警「接单工人 id 缺失，上报 operator.id=null」。
- `operator.openid` 缺失：告警「工人 openid 未绑定，SaaS 侧将跳过 identity 通知」——此时账本会停在「未绑身份」，工人钱发不出去，告警不可静默。
- 查询异常：告警带 `userId` 与 `message`，仍带 `null` 上报。

接收端 `diagnosePayload` 对形状做独立校验：非对象/数组、`id` 非整数、`openid` 非非空字符串，一律生成 `payload_warnings` 条目；`workerId` / `workerOpenid` 由 handler 另行落 `null`，主链路不中断、异常显式可见。`openid` 为 `null` 时**不推 identity 通知**，让账本停在「未绑身份」以便对账发现，补绑后重推。

### 逐点字段与接收端校验

- `stop_point_id` 只认正整数（含纯数字字符串）；**缺省 `null` 合法**（订单级装卸），传了脏值才算异常并落 `null`。
- `point_kind` 只认 `pickup` / `delivery`，脏值落 `null`。
- 接收端按点键 `<order_id>-<stop|order>-<point_kind>` 定位逐点账本，并校验 payload 的 `stop_point_id` / `point_kind` 与后缀一致，不一致返回 `400 POINT_KEY_MISMATCH`；兼容存量两段后缀 `<order_id>-<stop_point_id>`（不校验点类型）。
- 同站点存在 pickup/delivery 多点且回传缺 `point_kind` 时，接收端 fail-closed 跳过按点关账并留可查告警，**不猜点**。

### 幂等、重试与响应

- 幂等：`X-Event-ID` 唯一，重复上报返回 `200 { success: true, duplicate: true }`，不重复关账。
- 重试：`[1000, 2000, 4000]` 毫秒指数退避，最多 4 次尝试；单次超时 15s；成功判据为 `status === 200 && data.success`。
- 成功响应可带 `payload_warnings` 数组；小蚁侧会把它透传给调用方并打印告警，不能只留在对方日志里。
- 出站全过程落 `incoming_webhook_logs`（`platform_code='xiaoyi_outbound'`、`event_type='loading.completed'`），失败可见、不静默丢事件。

---

## 微信支付

### 发起支付

**POST** `/v1/payments/wechat/create`

#### 请求参数

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| order_no | string | 是 | 订单号 |
| open_id | string | 否 | 用户 openId（JSAPI 支付必填） |
| trade_type | string | 否 | 交易类型：JSAPI/NATIVE，默认 JSAPI |

#### 响应示例

```json
{
  "success": true,
  "data": {
    "order_no": "XY2401231015001234",
    "amount": 280.00,
    "pay_params": {
      "appId": "wx...",
      "timeStamp": "1706000000",
      "nonceStr": "xxx",
      "package": "prepay_id=xxx",
      "signType": "MD5",
      "paySign": "xxx"
    }
  }
}
```

### 支付回调

支付成功后，微信会通知小蚁搬运，系统自动更新订单状态为已完成。

---

## 错误码汇总

| HTTP 状态码 | 说明 |
|------------|------|
| 200 | 成功 |
| 201 | 创建成功 |
| 400 | 参数错误 |
| 401 | 未认证（API Key 无效） |
| 403 | 无权限 |
| 404 | 资源不存在 |
| 409 | 资源冲突（如订单号重复） |
| 500 | 服务器内部错误 |

---

## SDK 示例

### Node.js

```javascript
const axios = require('axios');

const client = axios.create({
  baseURL: 'https://api.xiaoyibanyun.com/api/v1',
  headers: {
    'X-Api-Key': 'your_api_key',
    'x-tenant-code': 'default'
  }
});

// 创建订单
const order = await client.post('/orders', {
  customer_name: '张三',
  phone: '13800138000',
  address: '北京市朝阳区xxx大厦',
  amount: 280.00,
  third_party_order_no: 'TP001'
});

// 查询订单
const detail = await client.get(`/orders/${order.data.data.order_no}`);

// 对账查询
const reconciliation = await client.get('/orders/reconciliation', {
  params: {
    startDate: '2024-01-01',
    endDate: '2024-01-31'
  }
});
```

### Python

```python
import requests

headers = {
    'X-Api-Key': 'your_api_key',
    'x-tenant-code': 'default'
}

# 创建订单
resp = requests.post('https://api.xiaoyibanyun.com/api/v1/orders', json={
    'customer_name': '张三',
    'phone': '13800138000',
    'address': '北京市朝阳区xxx大厦',
    'amount': 280.00,
    'third_party_order_no': 'TP001'
}, headers=headers)

# 查询订单
order_no = resp.json()['data']['order_no']
detail = requests.get(f'https://api.xiaoyibanyun.com/api/v1/orders/{order_no}', headers=headers)
```

---

## 常见问题

### Q: 第三方订单号有什么用？

A: `third_party_order_no` 用于第三方平台与小蚁搬运的订单对账，确保订单唯一性。如果传入，系统会检查是否重复。

### Q: 回调失败怎么办？

A: 系统会自动重试，最多 3 次，退避间隔为 1 秒、2 秒、4 秒（不是分钟）。详见附录 A.4。

### Q: 如何测试回调？

A: 可以使用 ngrok 等工具将本地服务暴露到公网，配置为回调地址进行测试。

### Q: 订单金额单位是什么？

A: 元（人民币），保留两位小数。

---

## 技术支持

如有问题，请联系：
- 邮箱: support@xiaoyibanyun.com
- 电话: 400-xxx-xxxx

---

**文档版本**: v1.0  
**最后更新**: 2026-07-24

---

## 附录 A：第三方租户派单扩展（2026-12-20，v2 契约）

> 本章描述**新增第三方租户**的派单 + 资金闭环能力。上方正文的 SaaS 链路保持不变（双轨并存）。

### A.1 身份模型（重要变更）

- 租户身份由 **API Key 唯一决定**（平台 `owner_tenant_id`），**不再接受 `x-tenant-code` 请求头**。传了也会被忽略。
- 平台欠付冻结（status=2）或未绑定租户 → 403 fail-closed。

### A.2 派单即锁（装卸单）

`POST /api/v1/orders` 新增字段：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `loading_fee_cents` | integer | is_loading=true 时必填 | 装卸费（整数分），`>0` 且 ≤ 订单金额转分。派单时即锁定应付，工人出发前资金承诺已确立 |
| `payer_platform_code` | string | 否 | 出资方平台编码，默认等于派单方；服务端据此反查品牌（商户号路由键） |

- 派单落库时同步写 `payout_obligations`（`status=payable`、无身份）。挂账失败订单回滚为 cancelled，不会留"有单无账"。
- 取消订单同步 `voidObligation`，防止工人没干活却挂着应付。

### A.3 统一回调签名 v2（新第三方）

出站回调 Header：`X-Timestamp` / `X-Event-ID` / `X-Signature`

```
signed = `${timestamp}.${eventId}.${rawBody}`
sig    = sha256=<HMAC-SHA256(api_secret, signed).hex()>
```

- 时间戳双向容差 300 秒（太旧/太新都拒）。
- 原始 body 字节级签名，接收端必须用 rawBody 验签，不要重新序列化 JSON。
- `timingSafeEqual` 常量时间比较。
- 密钥轮换：接收端可配置新旧两个 secret，任一验过即可。
- **注意**：上方正文 §3 与「状态回调」的旧算法 `${eventType}.${timestamp}.${JSON(data)}` 是 SaaS 遗留链路，不可与本 v2 混用。

### A.4 状态回调事件（已接通）

`order.assigned` / `order.in_progress` / `order.completed` / `order.cancelled` 四类事件由小蚁主动推送到平台 `callback_url`。
失败重投：退避 `[1000, 2000, 4000]` 毫秒（即 1s/2s/4s，**不是分钟**），3 次后转死信可由管理员重放。

### A.5 应付通知与校准（平台→小蚁）

`POST /api/v1/webhook/incoming/:platform_code/payable`（v2 签名，品牌服务端反查）：

| 场景 | 处理 |
|---|---|
| 金额 == 已锁金额 | no-op 幂等回放 |
| 差额 ≤ ±10% | void 原应付 + 按通知金额重挂，写审计 |
| 差额 > ±10% | 挂起等待管理员审批，不动账本 |
| 已 paid/void 的应付 | 409 不允许校准 |

body 若带 `brand_tenant_id` 且与平台绑定租户不符 → 400。

### A.6 资金闭环

- 谁给钱谁用自己商户号（`wechat_mch_transfer_config` 按 `brand_tenant_id` 路由），小蚁不垫资不托管。
- 真实出金需**双开关**：全局 `XIAOYI_PAYOUT_REAL=true` **且** 该品牌 `dry_run=0`；新接入默认 `dry_run=1`（演练）。
- 商户号绑定走**人工审批**，不自助；审批通过后默认仍是演练，真发需管理员单独打开。
- 欠付风控：累计应付达信用额度（默认 100 元）→ 平台冻结停派；工人可查应付、平台催缴、必要时管理员审批兜底代付并向出资方追偿。

---

## 附录 B：欠付风控与工人救济（2026-12-20，T5 对外承诺）

> 前提：账本锁只是承诺，承诺会违约。本节是"违约后会发生什么"的对外说明，与附录 A.6 的资金闭环配套阅读。

### B.1 失败标记与风险视图

发放失败会在小蚁侧留三处可查事实，平台侧聚合视图不再让违约"隐形"：

| 标记 | 含义 |
|---|---|
| `payout.auto.failed` 审计 | 发放尝试失败，detail 记 code/状态，不落 PII |
| `payout_orders.state=failed` | 微信回执 FAILED/CANCELLED 终态 |
| obligation 回退 `payable` | 关账失败后重新可发，未丢失、可重试 |

小蚁管理端 `GET /api/admin/payout/risks` 聚合上述标记、按平台汇总应付敞口与账龄。**该端点是管理端能力，第三方不直接调用**；第三方通过回调事件与对账接口感知自身风险状态。

### B.2 停派规则（务必按此设计重试与告警）

- 敞口按**平台维度**汇总该平台名下所有出资品牌的应付（`status IN (payable, claimed)`，整数分），按品牌分别计会漏。
- 触发条件：`敞口 ≥ credit_limit_cents`（默认 10000 分 = 100 元）**且**最早一笔账龄 > `overdue_days`（默认 7 天，给正常结算留窗口）。
- 动作：平台 `status=2 SUSPENDED`，`X-Api-Key` 调 `POST /api/v1/orders` 返回 **403 `PLATFORM_SUSPENDED`**。已派单、已抢单、已完单不受影响，回款/关账/追偿在冻结期间照常可用（不会死锁）。
- 恢复**不自动**：敞口降到额度以下 + 追偿台账无 `open` + 平台管理员显式解封，三者缺一不可。违约方不能自助解封。

### B.3 催缴事件 `order.loading.payable.overdue`

逾期时小蚁按 A.3 的 v2 签名向平台 `callback_url` 推送：

| 字段 | 说明 |
|---|---|
| `event_type` | `order.loading.payable.overdue` |
| `platform_code` | 出资方平台编码 |
| `exposure_cents` | 当前应付敞口（整数分） |
| `oldest_order_no` | 最早一笔逾期对应的小蚁订单号 |
| `note` | 催缴备注（可选） |

重投口径与 A.4 一致（1s/2s/4s，3 次死信）。**只通知、不动钱、不自动解封**；超时未补付升级人工介入。

### B.4 工人救济三层（对外承诺，不依赖第三方自觉）

| 层 | 机制 |
|---|---|
| ① 可查 | 工人端 `GET /api/finance/payable`（JWT）：金额、出资平台、账龄、是否逾期。金额只从账本整数分派生，不接受调用方传入 |
| ② 可催 | 见 B.3 |
| ③ 可兜底 | 平台已冻结且逾期超过 `rescue_after_days`（默认 15 天）时，由**平台管理员显式审批**，小蚁用自有资金代付工人，通道转 `xiaoyi_rescue`（常规发放不再碰该点，防重复出金），并生成追偿台账 `open` |

追偿记录 `open → recovered` 前不解封平台。代付是**唯一**允许小蚁碰钱的场景，常规仍是出资方商户号直付（A.6 不变）。系统不自动扣款，只保证记录完整、可查、阻断解封。

---

## 附录 C：入驻、审批与自助入口（2026-12-20，T6）

### C.1 入驻（小程序）

在「租户注册」勾选 **我是派单方**，补平台名称、平台编码（留空自动生成）、回调地址。提交后 `tenants` / `users` / `third_party_platforms` 三表同事务落 `status=0`（待审批），此时 API Key 为无效占位，不能派单。

### C.2 审批与凭据

总后台审批通过后，平台激活并生成 `X-Api-Key` 与 `api_secret`：

- **凭据只在审批响应里一次性展示**，之后不回显、不进日志，请立即保存。
- 租户身份由 API Key 绑定的 `owner_tenant_id` 唯一决定，`x-tenant-code` 不再作为身份依据（见 A.1）。
- 入驻页可自助维护 `GET/PUT /api/v1/platforms/{code}`，路径里的 `code` 必须等于 Key 所属平台；只允许改 `name` / `callback_url` / `subscribed_events`，带 `status`、`credit_limit_cents`、`api_secret`、`dry_run` 等字段一律 400。

### C.3 商户号绑定（人工审批）

1. `POST /api/v1/platforms/{code}/mch-apply` 提交 `mch_id` / `app_id` / `serial_no` / `key_ref`。
   - **不接受 `encrypted_key`**：凭证请在外部密钥管理系统加密，只提交引用名 `key_ref`。
   - 商户主体名称由服务端按平台绑定租户反查，不接受自行声明（防冒绑）。
2. 管理员在总后台「第三方接入 → 商户号绑定审批」人工核验主体一致性后通过/驳回。
3. 通过后写 `wechat_mch_transfer_config` 并**强制 `dry_run=1`**（演练）；真实出金需全局 `XIAOYI_PAYOUT_REAL=true` 且该品牌 `dry_run=0`，由管理员单独打开（见 A.6）。

### C.4 对账

`GET /api/v1/platforms/{code}/payouts` 返回本平台绑定品牌的 `payout_obligations` 各状态与 `payout_orders` 各状态的计数/金额（整数分）。品牌由服务端反查，不接受传参跨租户查询。
