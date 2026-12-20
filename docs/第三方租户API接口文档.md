# 小蚁搬运 · 第三方租户派单 API 接口文档

> **对外交付版** ｜ 版本 **v3.5** ｜ 生效日期 **2026-12-20** ｜ 适用对象：接入小蚁搬运的第三方派单平台（技术对接人 / 后端开发 / 财务对账）
>
> 本文档是**唯一对外权威接口文档**，自包含、口径唯一。小蚁平台内部另有《第三方订单 API 接入指南》用于历史链路与实现参考，**不作为交付物**；如两者有出入，以本文档为准。
>
> 契约变更会提前通知并保留兼容窗口；签名算法、密钥轮换与回调重试口径见第 7 章。
>
> **v3.3 修订说明**：依据 2026-12-20 一次真实第三方接入联调（品牌键统一、派单即锁、状态回调、商户号路由全链实证）补齐 8 处口径 —— 品牌键与资金链前提（2.4）、平台归属错误码、自助配置响应示例、订阅事件的实际行为、商户主体名反查、状态回调端点要求、应付通知路由边界、联调前四项核对。均为口径澄清，接口与字段不变。
>
> **v3.4 修订说明（正式交付版）**：首个第三方接入方已由演练态升为**正式交付**，新增第 15 章「正式交付实例」——专属状态回调端点、v2 应付校准通道、凭据受控展示流程与验收口径；第 8 章明确 `amount_cents` 为校准必填字段（只发元金额会 400 `INVALID_AMOUNT`）。接口与字段不变，均为交付态口径补齐。
>
> **v3.5 修订说明（正向派单链路实证）**：对首个接入方做了一次**从派单方真实链路发出的端到端实证**，发现并修复了「请求能到达、订单却落不了库」的阻断：派单方 `is_loading=true` 时若漏传 `loading_fee_cents`，小蚁返回 400 `MISSING_LOADING_FEE`。新增 15.5 明确逐点装卸费的取值口径与 fail-closed 要求，5.1 补充实战约束，第 11 章联调清单增加对应核对项。**接口与字段不变**，均为口径澄清与交付态补齐。

---

## 0 阅读指引

| 你的角色 | 建议先读 |
|---|---|
| 后端对接 | 第 1、2、3、4、5、7 章 + 第 11 章检查清单 |
| 财务 / 结算 | 第 3 章金额口径、第 6.3 节、第 9 章 |
| 运维 / 安全 | 第 2、7、10 章 |

**四个最容易接错的地方**（务必先看）：

1. 租户身份**只由 `X-Api-Key` 决定**，不需要也不接受 `x-tenant-code` 请求头（详见 2.2）。
2. 回调签名是 **v2 `${timestamp}.${eventId}.${rawBody}`**，必须用**原始请求体**验签，不要重新序列化 JSON（详见 7.2）。
3. 装卸费 `loading_fee_cents` 单位是**整数分**，订单 `amount` 单位是**元**，两者不同（详见 3.2）。
4. **品牌键由小蚁服务端反查，不是你传的参数**：它决定商户号路由与欠付归属，接入前必须确认已绑定租户与商户主体一致（详见 2.4）。

**接入前四项核对**（缺一项就会出现「派单成功但资金链悬空 / 回调重投至死信」）：① 平台已激活且 Key 与 `{code}` 一致；② 商户号绑定已审批且品牌键匹配；③ `callback_url` 是能收 v2 状态回调的**专属端点**；④ 演练态 `dry_run=1` 已确认。自检步骤见第 11 章。

---

## 1 接入总览

### 1.1 五步接入流程

| 步 | 动作 | 谁做 | 产出 / 结果 |
|---|---|---|---|
| ① 入驻 | 在小程序「租户注册」勾选**我是派单方**，填平台名称、平台编码（可留空自动生成）、回调地址 | 第三方 | 平台记录进入**待审批**状态，此时凭据为无效占位，不能派单 |
| ② 审批与领凭据 | 小蚁总后台审核通过、激活平台 | 小蚁管理员 | 生成 `X-Api-Key` 与 `api_secret`，**仅在审批结果中一次性展示**，不回显、不进日志，请立即加密保管 |
| ③ 商户号绑定 | 调 `POST /api/v1/platforms/{code}/mch-apply` 提交商户号资料 | 第三方 | 申请进入 `pending`；小蚁**人工核验商户主体一致性**后通过，通过后**强制 `dry_run=1`（演练）** |
| ④ 联调 | 用 `X-Api-Key` 打第 5 章接口、接收第 7 章回调 | 第三方 | 演练态：可完整跑通派单、挂账、回调、对账，但**不产生真实出金** |
| ⑤ 开通真实派单 | 小蚁管理员单独关闭该品牌 `dry_run`，且全局真实出金开关打开 | 小蚁管理员 | 首笔真实派单生效；之后按第 9 章资金与风控规则运行 |

> 新接入默认 `dry_run=1`，第三方**不能自助关闭**，也不提供自助 `dry_run` 开关。真实出金需要「全局开关 + 品牌 `dry_run=0`」双条件同时满足。

### 1.2 服务地址

| 环境 | Base URL |
|---|---|
| 生产 | `https://api.xiaoyibanyun.com/api/v1` |
| 开发 | `http://localhost:3000/api/v1` |

- 协议 HTTPS；请求与响应 `Content-Type: application/json`，字符编码 UTF-8。
- 文中端点路径均相对 Base URL 书写，例如 `POST /orders` 即 `POST https://api.xiaoyibanyun.com/api/v1/orders`。
- 完整机器可读契约可参考小蚁侧 `openapi/paths/third-party.yaml` 与 `openapi/paths/platforms.yaml`（由小蚁提供，端点与字段和本文档一致）。

### 1.3 能力边界（第三方能做什么 / 不能做什么）

**能**：派单（含装卸单）、查单、取消、对账查询、查看与有限度维护本平台配置、提交商户号绑定申请、查本品牌发放汇总、接收状态回调、按需推送应付校准通知。

**不能**：
- 指定或切换租户身份（身份由 Key 绑定）；
- 修改 `status`、`credit_limit_cents`、`api_secret`、`dry_run` 等管理员专属字段（带这些字段直接 400）；
- 传参跨租户/跨品牌查询他人账本（品牌一律由服务端按 Key 反查）；
- 自助审批商户号、自助关闭演练、自助解封欠付冻结；
- 调用小蚁管理端接口（`/api/admin/**`）与工人端接口（`/api/finance/payable` 等）。

---

## 2 认证与凭据

### 2.1 请求头

所有第三方可调用接口都必须携带：

```
X-Api-Key: <你的 API Key>
Content-Type: application/json
```

响应为 401 时通常是 Key 缺失、无效或平台已禁用。

### 2.2 身份模型（重要）

- **API Key 唯一决定租户身份**：Key 绑定平台所归属的租户，订单归属、回调路由、商户号路由、账本品牌全部据此反查。
- **不接受 `x-tenant-code` 请求头**。传了会被忽略，不会改变租户归属；请勿依赖它做多租户切换。
- 路径参数 `{code}` 必须等于 Key 所属平台编码，否则返回 **403 `PLATFORM_CODE_MISMATCH`**（防止 A 平台改 B 平台配置）。例如用 A 的 Key 调 `GET /platforms/b_code` 会被拒，即使 b_code 真实存在。

失败判定一律 **fail-closed**：

| 情况 | HTTP | code |
|---|---|---|
| 平台未绑定租户 | 403 | `PLATFORM_NOT_MIGRATED` |
| 平台处于欠付冻结 | 403 | `PLATFORM_SUSPENDED` |
| 绑定租户不存在或已禁用 | 403 | `TENANT_NOT_ACTIVE` |

### 2.3 凭据保管与轮换

- `X-Api-Key` 用于**调用小蚁接口**；`api_secret` 用于**校验小蚁回调签名**与**签署你发给小蚁的应付通知**，两者用途不同、不要混用。
- 两者只在审批结果中一次性展示，之后任何接口都不回显（含 `GET /platforms/{code}`）。请存入密钥管理系统，不要写进代码仓库、前端或日志。
- 支持**双密钥轮换**：轮换窗口内小蚁接收端同时接受新旧 `api_secret`，你侧可先配置新密钥再切换，无需停机。轮换排期请与小蚁管理员约定。
- 凭据疑似泄露时立即联系小蚁管理员重置，重置后旧凭据即时失效。

### 2.4 品牌键与资金链前提（接入前必读）

小蚁侧有一个**品牌键**：`brand_tenant_id`。它由服务端反查得出，**不接受第三方以任何请求参数指定**：

```
brand_tenant_id ≡ 你的 API Key 所属平台绑定的租户 id
```

它同时决定四件事，任何一件对不上，链路就会「看起来成功、实际悬空」：

| 由品牌键决定 | 具体表现 |
|---|---|
| 派单即锁的应付归属 | `loading_fee_cents` 锁定的应付挂在该品牌名下 |
| 商户号路由 | 发放时按品牌键查找商户号配置；查不到则该品牌资金链不可用 |
| 欠付 / 停派 / 追偿归属 | 敞口按平台维度汇总，追偿台账与解封判定都依赖该归属 |
| 发放汇总 | `GET /platforms/{code}/payouts` 返回的 `brand_tenant_id` 即此值 |

**因此接入前必须完成**：

1. 小蚁侧已存在与你企业主体一致的**绑定租户**，且你的平台 Key 绑定到该租户（由小蚁管理员在入驻 / 审批环节完成）。
2. 商户号绑定申请已通过**人工审批**，且商户主体名称与小蚁侧绑定租户名称一致；主体名由小蚁服务端反查核验，不接受自行声明（见 6.2）。
3. 若通过 `payer_platform_code` 指定其他出资方，品牌键取**该出资方平台**绑定的租户，同样要求该平台已激活且已绑定租户。

**自检口径**（两处返回值必须一致，且与你侧预期的品牌主体一致）：

- `GET /api/v1/platforms/{code}` → `data.platform.owner_tenant_id`
- `GET /api/v1/platforms/{code}/payouts` → `data.brand_tenant_id`

未绑定租户时，派单接口会返回 403 `PLATFORM_NOT_MIGRATED`；商户号配置缺失时**派单与挂账仍会成功**，但发放路由找不到配置，请在联调阶段用 `GET /platforms/{code}/payouts` 与小蚁管理员共同确认，不要把「派单 201」当成资金链已打通。

---

## 3 通用约定

### 3.1 响应格式

成功：

```json
{ "success": true, "message": "订单创建成功", "data": { } }
```

失败：

```json
{ "success": false, "code": "PLATFORM_SUSPENDED", "message": "平台因欠付已被冻结，暂停派单" }
```

部分入站 Webhook 端点使用 `error` 字段代替 `code`（见第 8 章），以各章节示例为准。

### 3.2 金额、时间与幂等

| 项 | 口径 |
|---|---|
| `amount` | **元**，人民币，最多两位小数，必须 > 0 |
| `loading_fee_cents` / `*_cents` | **整数分**，如 `1000` = 10.00 元 |
| 时间戳 | 签名用**秒级 Unix 时间戳**字符串；业务时间用 ISO 8601（北京时间 `+08:00`） |
| 幂等 | `third_party_order_no` 为第三方订单号，传入时做唯一性校验，重复返回 409；回调用 `X-Event-ID` 做幂等键 |
| 重试退避 | 出站回调 `[1000, 2000, 4000]` **毫秒**（1s / 2s / 4s），最多 3 次 |

### 3.3 订单状态机

| 状态 | 含义 | 是否可取消 |
|---|---|---|
| `pending` | 已创建，待处理 | 可 |
| `assigned` | 已分配（工人已接单） | 可 |
| `in_progress` | 作业进行中 | 可（按业务规则） |
| `completed` | 已完成 | 否 |
| `cancelled` | 已取消 | 否 |

状态变更会触发第 7 章回调，不要以轮询代替回调做状态同步。

---

## 4 端点速查

全部端点均需 `X-Api-Key`。`{code}` = 你的平台编码，`{order_no}` = 小蚁订单号。

| 方法 | 路径 | 用途 | 章节 |
|---|---|---|---|
| POST | `/api/v1/orders` | 创建订单（派单） | 5.1 |
| GET | `/api/v1/orders/reconciliation` | 对账查询 | 5.4 |
| GET | `/api/v1/orders/{order_no}` | 查询订单状态 | 5.2 |
| POST | `/api/v1/orders/{order_no}/cancel` | 取消订单 | 5.3 |
| POST | `/api/v1/payments/wechat/create` | 创建微信支付（可选能力） | 5.5 |
| POST | `/api/v1/payouts/requests` | 发放请求（资金链路内部端点，第三方一般不调用，如需请与小蚁协商） | — |
| GET | `/api/v1/platforms/{code}` | 查看本平台配置 | 6.1 |
| PUT | `/api/v1/platforms/{code}` | 维护本平台配置 | 6.1 |
| POST | `/api/v1/platforms/{code}/mch-apply` | 提交商户号绑定申请 | 6.2 |
| GET | `/api/v1/platforms/{code}/payouts` | 本品牌发放汇总（对账） | 6.3 |

**入站方向（你发给小蚁）**：`POST /api/v1/webhook/incoming/{platform_code}/payable`，见第 8 章。
**出站方向（小蚁发给你）**：状态回调 POST 到你配置的 `callback_url`，见第 7 章。

---

## 5 订单接口

### 5.1 创建订单 `POST /orders`

#### 请求字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `customer_name` | string | 是 | 客户姓名 |
| `phone` | string | 是 | 客户电话 |
| `address` | string | 是 | 客户地址 |
| `amount` | number | 是 | 订单金额（**元**，> 0） |
| `title` | string | 否 | 订单标题 |
| `description` | string | 否 | 订单描述 |
| `pickup_address` | string | 否 | 取货地址 |
| `delivery_address` | string | 否 | 送货地址 |
| `pickup_time` | datetime | 否 | 取货时间（ISO 8601） |
| `delivery_time` | datetime | 否 | 送货时间（ISO 8601） |
| `distance` | number | 否 | 距离（km） |
| `weight` | number | 否 | 重量（kg） |
| `volume` | number | 否 | 体积（m³） |
| `items` | array | 否 | 物品列表 `[{name, quantity}]` |
| `notes` | string | 否 | 备注 |
| `third_party_order_no` | string | 否 | 第三方订单号，**强烈建议传**，用于对账与幂等（不可重复） |
| `callback_url` | string | 否 | 覆盖平台默认回调地址（仅对本次订单生效） |
| `is_loading` | boolean | 否 | 是否需要装卸服务，默认 `false` |
| `loading_fee_cents` | integer | `is_loading=true` 时**必填** | 装卸费（**整数分**），> 0 且 ≤ 订单金额转分 |
| `payer_platform_code` | string | 否 | 出资方平台编码，**默认等于派单方**；填其他平台时须为已激活且已绑定租户的平台，此时品牌键取该出资方平台绑定的租户（见 2.4） |
| `stop_point_id` | integer | 否 | 站点级装卸的停靠点 ID（一票多单时每点一张作业单）；无站点（订单级装卸）时缺省 |
| `point_kind` | `pickup` / `delivery` | 否 | 逐点装卸点类型；同一停靠点可同时有装货点与卸货点，配合 `stop_point_id` 精确关账；存量订单级装卸可缺省 |
| `plate_number` | string | 否 | 进场车辆车牌（邻近派发场景透传），最长 32 字符 |

> **派单即锁**：`is_loading=true` 时，小蚁在创建订单的同时锁定该笔装卸费应付（工人出发前资金承诺已确立）。挂账失败会回滚订单为 `cancelled`，不会留下「有单无账」；取消订单时同步解锁应付。
>
> **实战约束（首个接入方真实踩坑）**：`loading_fee_cents` 是**每张作业单各自的装卸费**，不是订单总额，也不是整单装卸费合计。一票多单（`stop_point_id` / `point_kind` 逐点派发）时，每张单必须带**该点**的金额，取自你侧逐点账本；拿不到权威金额就**不要发这一单**（fail-closed），不要用订单金额兜底、不要让字段缺省。缺省时小蚁直接 400 `MISSING_LOADING_FEE`，表现为「HTTP 通了、鉴权过了、订单却没建起来」。锁定金额还须与你后续应付校准的 `amount_cents` 一致（见第 8 章）。

#### 请求示例

```bash
curl -X POST https://api.xiaoyibanyun.com/api/v1/orders \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: <你的 API Key>" \
  -d '{
    "customer_name": "张三",
    "phone": "13800138000",
    "address": "北京市朝阳区xxx大厦",
    "title": "家庭搬迁",
    "pickup_address": "北京市朝阳区xxx大厦",
    "delivery_address": "北京市海淀区yyy园区",
    "amount": 280.00,
    "third_party_order_no": "TP202612200001",
    "is_loading": true,
    "loading_fee_cents": 10000,
    "stop_point_id": 51,
    "point_kind": "pickup",
    "callback_url": "https://your-domain.com/callback/order"
  }'
```

#### 响应示例（201）

```json
{
  "success": true,
  "message": "订单创建成功",
  "data": {
    "id": 1,
    "order_no": "XY202612201015001234",
    "third_party_order_no": "TP202612200001",
    "source": "third_party",
    "customer_name": "张三",
    "phone": "13800138000",
    "address": "北京市朝阳区xxx大厦",
    "amount": 280.00,
    "status": "pending",
    "is_loading": true,
    "loading_fee_cents": 10000,
    "stop_point_id": 51,
    "point_kind": "pickup",
    "callback_url": "https://your-domain.com/callback/order",
    "source_platform_code": "partner_a",
    "payer_platform_code": "partner_a",
    "created_at": "2026-12-20T10:15:00+08:00",
    "updated_at": "2026-12-20T10:15:00+08:00"
  }
}
```

#### 主要错误

| HTTP | code | 说明 |
|---|---|---|
| 400 | `MISSING_LOADING_FEE` | 装卸单未提供 `loading_fee_cents` |
| 400 | `INVALID_LOADING_FEE` | 装卸费非正整数分 |
| 400 | `LOADING_FEE_EXCEEDS_AMOUNT` | 装卸费超过订单金额 |
| 400 | `PAYER_BRAND_UNRESOLVED` | 出资方平台未绑定有效租户，无法挂账，订单已取消 |
| 400/500 | `OBLIGATION_RECORD_FAILED` | 装卸费挂账失败，订单已取消，可重试 |
| 401 | — | API Key 缺失或无效 |
| 403 | `PLATFORM_SUSPENDED` / `PLATFORM_NOT_MIGRATED` / `TENANT_NOT_ACTIVE` | 见 2.2 |
| 409 | — | `third_party_order_no` 已存在 |

---

### 5.2 查询订单 `GET /orders/{order_no}`

```bash
curl https://api.xiaoyibanyun.com/api/v1/orders/XY202612201015001234 \
  -H "X-Api-Key: <你的 API Key>"
```

返回 `data` 为订单对象（字段同 5.1 响应）。仅可查询第三方来源且属本 Key 绑定租户的订单；查不到返回 404，越权返回 403。

### 5.3 取消订单 `POST /orders/{order_no}/cancel`

```bash
curl -X POST https://api.xiaoyibanyun.com/api/v1/orders/XY202612201015001234/cancel \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: <你的 API Key>" \
  -d '{"reason": "客户临时取消"}'
```

- `reason` 选填。
- `completed` / `cancelled` 状态不可再取消（400）。
- 取消会同步解锁已锁定的应付，避免工人未作业却挂着应付。

### 5.4 对账查询 `GET /orders/reconciliation`

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `startDate` | date | 是 | 开始日期 `YYYY-MM-DD` |
| `endDate` | date | 是 | 结束日期 `YYYY-MM-DD` |
| `page` | int | 否 | 页码，默认 1 |
| `limit` | int | 否 | 每页数量，默认 20，最大 100 |

```bash
curl "https://api.xiaoyibanyun.com/api/v1/orders/reconciliation?startDate=2026-12-01&endDate=2026-12-31&page=1&limit=20" \
  -H "X-Api-Key: <你的 API Key>"
```

```json
{
  "success": true,
  "data": {
    "orders": [
      {
        "order_no": "XY202612201015001234",
        "third_party_order_no": "TP202612200001",
        "amount": 280.00,
        "status": "completed",
        "created_at": "2026-12-20T10:15:00+08:00"
      }
    ],
    "pagination": { "page": 1, "pageSize": 20, "total": 100, "pages": 5 },
    "summary": { "total_amount": 28000.00, "order_count": 100 }
  }
}
```

### 5.5 创建微信支付 `POST /payments/wechat/create`（可选）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `order_no` | string | 是 | 小蚁订单号 |
| `open_id` | string | 否 | 用户 openId（JSAPI 支付必填） |
| `trade_type` | string | 否 | `JSAPI` / `NATIVE`，默认 `JSAPI` |

成功返回 `data.pay_params`（`appId` / `timeStamp` / `nonceStr` / `package` / `signType` / `paySign`）供前端唤起支付。订单状态非 `pending`/`assigned` 时返回 400。支付成功后由微信回调小蚁，无需第三方上报。

---

## 6 派单方自助接口

### 6.1 查看与维护本平台配置

`GET /platforms/{code}` 返回本平台配置（**不含** `api_key` / `api_secret` / 轮换密钥）。`PUT /platforms/{code}` **仅允许**修改：

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string | 平台名称 |
| `callback_url` | string \| null | 默认回调地址 |
| `subscribed_events` | string[] | **预留的出站事件声明**；当前出站回调按 7.3 的事件全集推送，**不以此字段过滤**，请勿依赖它裁剪事件 |

带 `status`、`credit_limit_cents`、`overdue_days`、`rescue_after_days`、`api_key`、`api_secret`、`dry_run` 等字段**一律 400**（管理员专属）。`{code}` 与 Key 所属平台不符返回 403 `PLATFORM_CODE_MISMATCH`。

`GET /api/v1/platforms/{code}` 响应示例（**不回显任何密钥**）：

```json
{
  "success": true,
  "data": {
    "platform": {
      "id": 4,
      "code": "partner_a",
      "name": "示例派单平台",
      "owner_tenant_id": 10,
      "callback_url": "https://your-domain.com/callback/order",
      "subscribed_events": ["order.assigned", "order.in_progress", "order.completed", "order.cancelled", "order.loading.payable.overdue"],
      "credit_limit_cents": 10000,
      "overdue_days": 7,
      "rescue_after_days": 15,
      "status": 1
    }
  }
}
```

其中 `owner_tenant_id` 就是 2.4 的品牌键，是接入自检的第一处真值。

### 6.2 提交商户号绑定申请 `POST /platforms/{code}/mch-apply`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `mch_id` | string | 是 | 微信商户号 |
| `app_id` | string | 是 | 微信 AppID |
| `entity_name` | string | 否 | 商户主体名称。**服务端按平台绑定租户反查**，建议不传；传入时必须与反查值一致，否则 400 `ENTITY_NAME_MISMATCH` |
| `serial_no` | string | 否 | 证书序列号 |
| `key_ref` | string | 否 | 私钥 / APIv3 key 在**你侧密钥管理系统**中的加密引用名 |

> **不要把私钥或 APIv3 key 明文传过来**：凭证请在外部密钥管理系统加密，只提交引用名 `key_ref`；body 带 `encrypted_key` 直接 400 `CREDENTIAL_NOT_ACCEPTED`。商户主体名称由小蚁服务端按平台绑定租户（即 2.4 的品牌键租户）反查核验，不接受自行声明（防冒绑），申请记录与管理端审批都会再次比对。

返回 `201`，`data.status = "pending"`。小蚁管理员**人工核验主体一致性**后通过/驳回；已有 pending 申请或商户号已被绑定返回 409。通过后写入商户号配置并**强制 `dry_run=1`**。

### 6.3 发放汇总 `GET /platforms/{code}/payouts`

返回本平台绑定品牌的应付各状态与发放单各状态的**计数 / 金额（整数分）**，用于对账，例如：

```json
{
  "success": true,
  "data": {
    "brand_tenant_id": 10,
    "obligations": [{ "status": "payable", "n": 2, "total": 20000 }],
    "orders": [{ "state": "success", "dry_run": 1, "n": 5, "total": 50000 }]
  }
}
```

品牌由服务端反查，**不接受传参跨租户查询**。

---

## 7 状态回调（小蚁 → 第三方）

### 7.1 触发与应答

订单状态变更时，小蚁向 `callback_url`（优先订单级，其次平台默认）发送 `POST`。

- **你需返回 2xx** 表示接收成功；非 2xx 视为失败并重投。
- 重试退避 `[1000, 2000, 4000]` 毫秒（1s / 2s / 4s），最多 3 次，之后转死信可由小蚁管理员重放。
- 回调是 **fire-and-forget**：你侧回调失败不影响工人作业主流程，请做好幂等与补查（用 5.2 / 5.4 兜底）。**业务响应（如取消订单返回 200）不代表回调已送达**，回调与业务处理异步发生，请勿在业务响应内等待回调结果。
- 单次投递超时 10 秒，请快速应答后再异步处理业务逻辑。
- **`callback_url` 必须是专门接收本类状态回调的端点**：按 7.2 验签、按 7.3 解析 `event_type`、按 7.4 幂等后返回 2xx。**不要复用小蚁遗留的「装卸完成上报」「发放结果上报」等入站端点**——它们验签密钥可能相同，能验过 v2 签名，但业务载荷形状不同，会返回 4xx 并让本回调一路重投到死信。这是真实接入中最常见的「签名都对了却一直收不到状态」的原因。
- 端点需公网可达、支持 HTTPS、能接收 `X-Timestamp` / `X-Event-ID` / `X-Signature` 三个请求头，且能拿到**原始请求体字节**。

### 7.2 v2 签名（必须按原始 body 验签）

请求头：

| Header | 说明 |
|---|---|
| `Content-Type` | `application/json` |
| `X-Timestamp` | 秒级 Unix 时间戳字符串 |
| `X-Event-ID` | 事件幂等键，重复投递时保持一致 |
| `X-Signature` | `sha256=<hex>` |

签名串与算法：

```
signed = `${timestamp}.${eventId}.${rawBody}`
sig    = "sha256=" + HMAC-SHA256(api_secret, signed).hex()
```

- `rawBody` 是**收到的原始请求体字节**，不要 `JSON.parse` 后重新序列化（键序/空格/转义变化会导致验签失败）。
- 时间戳**双向容差 300 秒**：太旧或太新都拒（请保证服务器时钟同步，建议 NTP）。
- 原始 body 上限 256 KB。
- 使用**常量时间比较**（`timingSafeEqual` 等）比对签名，避免时序侧信道。
- 轮换窗口内小蚁可能用新 `api_secret` 签发，你侧可同时配置新旧两把密钥，任一验过即通过。

Node.js 验签示例（Express，需保留 rawBody）：

```javascript
const crypto = require('crypto');
const TOLERANCE = 300;

function verify(req, rawBody, secrets /* ['新密钥', '旧密钥'] */) {
  const ts = req.headers['x-timestamp'];
  const eventId = req.headers['x-event-id'];
  const signature = String(req.headers['x-signature'] || '').replace(/^sha256=/, '');
  if (!ts || !eventId || !signature) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > TOLERANCE) return false;
  if (Buffer.byteLength(rawBody, 'utf8') > 256 * 1024) return false;

  const expected = secrets.map((s) =>
    crypto.createHmac('sha256', s)
      .update(`${ts}.${eventId}.${rawBody}`)
      .digest('hex')
  );
  const actual = Buffer.from(signature);
  return expected.some((e) => {
    const b = Buffer.from(e);
    return actual.length === b.length && crypto.timingSafeEqual(actual, b);
  });
}
```

Python 验签示例：

```python
import hashlib, hmac, time

def verify(headers, raw_body: bytes, secrets: list[str]) -> bool:
    ts = headers.get('X-Timestamp')
    event_id = headers.get('X-Event-ID')
    sig = (headers.get('X-Signature') or '').removeprefix('sha256=')
    if not ts or not event_id or not sig:
        return False
    if abs(int(time.time()) - int(ts)) > 300 or len(raw_body) > 256 * 1024:
        return False
    signed = f"{ts}.{event_id}.".encode() + raw_body
    return any(hmac.compare_digest(
        hmac.new(s.encode(), signed, hashlib.sha256).hexdigest(), sig
    ) for s in secrets)
```

> 小蚁另有一条**遗留 SaaS 双轨链路**使用不同的旧签名串，那不是本文档所述的第三方契约。**不要复用任何 `${event_type}.${timestamp}.${JSON.stringify(data)}` 形式的旧示例代码**来验本回调。

### 7.3 事件与载荷

| `event_type` | 触发 |
|---|---|
| `order.assigned` | 订单已分配（工人接单） |
| `order.in_progress` | 作业开始 |
| `order.completed` | 作业完成 |
| `order.cancelled` | 订单取消 |
| `order.loading.payable.overdue` | 应付逾期催缴（见 9.3） |

状态事件载荷：

```json
{
  "event_type": "order.assigned",
  "order_no": "XY202612201015001234",
  "third_party_order_no": "TP202612200001",
  "source_platform_code": "partner_a",
  "status": "assigned"
}
```

`status` 等附加字段随事件类型变化；请以 `event_type` 分支处理，未识别的事件类型返回 2xx 并忽略（便于后续扩展）。

催缴事件载荷（只通知、不动钱、不自动解封）：

| 字段 | 说明 |
|---|---|
| `event_type` | `order.loading.payable.overdue` |
| `platform_code` | 出资方平台编码 |
| `exposure_cents` | 当前应付敞口（整数分） |
| `oldest_order_no` | 最早一笔逾期对应的小蚁订单号 |
| `note` | 催缴备注（可选） |

### 7.4 幂等

`X-Event-ID` 是事件幂等键。请按它做去重（例如落一张已处理事件表），重复投递直接返回 2xx，避免重复关账或重复通知。

---

## 8 应付通知（第三方 → 小蚁，可选校准通道）

派单时小蚁已按 `loading_fee_cents` 锁定应付（**主路径**）。若你侧装卸费金额在派单后发生变化，可通过本端点做**校准**，不是常规必调接口。

`POST /api/v1/webhook/incoming/{platform_code}/payable`

- 鉴权：URL 中的 `platform_code` **必须填你自己的平台编码** + **第 7.2 节同款 v2 签名**（用你的 `api_secret` 签发），Header 同为 `X-Timestamp` / `X-Event-ID` / `X-Signature`。
- **`saas` 是遗留专用路由，不属于第三方契约**：`/api/v1/webhook/incoming/saas/payable` 使用旧签名串与单值密钥，仅供小蚁与既有 SaaS 双轨链路内部使用；第三方一律用 `/incoming/{platform_code}/payable` 的 v2 口径，不要照搬旧链路的示例。
- 品牌由服务端按平台绑定租户反查（见 2.4）；body 若带 `brand_tenant_id` 且与绑定租户不符 → 400 `BRAND_MISMATCH`。
- 验签失败 → 401 `INVALID_SIGNATURE`；平台不存在或未激活 → 404 `PLATFORM_NOT_FOUND`。

支持的事件类型：

| `event_type` | 用途 |
|---|---|
| `order.loading.payable` | 金额校准 |
| `order.loading.payable.void` | 冲销应付 |
| `order.loading.payable.identity` | 补绑收款身份（只补身份、不改金额/状态） |

校准规则：

| 场景 | 处理 |
|---|---|
| 通知金额 == 已锁金额 | no-op，幂等回放 |
| 差额 ≤ ±10% | 冲销原应付 + 按通知金额重挂，并写审计 |
| 差额 > ±10% | 挂起等待小蚁管理员审批，**不动账本** |
| 已发放 / 已冲销的应付 | 409 `OBLIGATION_NOT_CALIBRATABLE` |

常用字段：`event_type`、`biz_type`（装卸费固定 `loading_fee`）、`biz_ref`（小蚁订单号）、`point_key`（跨侧点键）、`amount_cents`（**整数分，校准必填**）、`source_event_id`。

> **金额单位口径（正式交付实测）**：`order.loading.payable` 校准只认 `amount_cents`（正整数分），不接受元金额：只传 `amount` 或 `amount_cents` 为 0/非整数 → 400 `INVALID_AMOUNT`。你侧账本若以元存储，须 `Math.round(amount × 100)` 转成整数分再发；`amount`（元）可并存作兼容字段，但**不参与校准**。同额校准为幂等 no-op，不会重复挂账。

---

## 9 资金、风控与工人救济（对外承诺）

### 9.1 出资与商户号

- **给谁干活，谁给钱**：出资方可以 ≠ 派单方（通过 `payer_platform_code` 指定），默认相等；此时品牌键取出资方平台绑定的租户（见 2.4）。
- **谁给钱谁用自己商户号**：商户号配置按 2.4 的品牌键路由，小蚁不垫资、不托管资金；该键由服务端反查，第三方不能传参指定。
- 商户号绑定走**人工审批**，通过后默认演练；真实出金需「全局真实出金开关 + 品牌 `dry_run=0`」双条件，由小蚁管理员单独打开。

### 9.2 停派规则

- 敞口按**平台维度**汇总其名下所有出资品牌的应付（整数分）。
- 触发：`敞口 ≥ 信用额度`（默认 10000 分 = 100 元）**且**最早一笔账龄 > `overdue_days`（默认 7 天，给正常结算留窗口）。
- 动作：平台冻结，`POST /api/v1/orders` 返回 **403 `PLATFORM_SUSPENDED`**。已派单、已抢单、已完单不受影响，回款 / 关账 / 追偿在冻结期间照常可用，不会死锁。
- 恢复**不自动**：敞口降到额度以下 + 追偿台账无未结记录 + 小蚁管理员显式解封，三者缺一不可；违约方不能自助解封。

### 9.3 催缴

逾期时小蚁按 7.3 推送 `order.loading.payable.overdue`，重试口径与状态回调一致。**只通知、不动钱、不自动解封**；超时未补付升级人工介入。

### 9.4 工人救济三层（不依赖第三方自觉）

| 层 | 机制 |
|---|---|
| 可查 | 工人端可查看应付金额、出资平台、账龄、是否逾期；金额只从账本整数分派生 |
| 可催 | 9.3 催缴事件 |
| 可兜底 | 平台已冻结且逾期超过 `rescue_after_days`（默认 15 天）时，由**小蚁管理员显式审批**，小蚁用自有资金代付工人，并生成追偿台账；常规发放不再碰该点，防重复出金 |

代付是**唯一**允许小蚁碰钱的场景，系统不自动扣款，只保证记录完整、可查、并在追偿结清前阻断解封。

---

## 10 错误码汇总

| HTTP | code / error | 含义与建议动作 |
|---|---|---|
| 200 | — | 成功 |
| 201 | — | 创建成功 |
| 400 | `MISSING_LOADING_FEE` / `INVALID_LOADING_FEE` / `LOADING_FEE_EXCEEDS_AMOUNT` | 装卸费字段不合法，按 3.2 单位修正 |
| 400 | `PAYER_BRAND_UNRESOLVED` / `BRAND_MISMATCH` / `INVALID_AMOUNT` / `MISSING_OR_INVALID_PARAMS` | 出资方 / 品牌 / 金额 / 参数问题，订单可能已回滚为 `cancelled` |
| 400 | `ENTITY_NAME_MISMATCH` / `CREDENTIAL_NOT_ACCEPTED` / `INVALID_MCH_ID` / `INVALID_APP_ID` / `INVALID_KEY_REF` | 商户号申请的主体名或资料不合法；主体名由服务端反查，密钥只交 `key_ref` |
| 400 | `UNSUPPORTED_EVENT` | 应付通知事件类型不支持 |
| 400 | — | 含禁止字段（`PUT /platforms/{code}`）、订单状态不允许操作、参数校验失败 |
| 401 | — | `X-Api-Key` 缺失 / 无效 / 平台已禁用 |
| 401 | `INVALID_SIGNATURE` | v2 验签失败（检查 rawBody、时间戳、密钥） |
| 403 | `PLATFORM_SUSPENDED` | 欠付冻结停派，联系小蚁处理敞口与追偿 |
| 403 | `PLATFORM_NOT_MIGRATED` / `TENANT_NOT_ACTIVE` | 平台未绑定租户或租户不可用，联系管理员 |
| 403 | `PLATFORM_CODE_MISMATCH` / `OWNER_TENANT_NOT_BOUND` | `{code}` 与 Key 所属平台不符，或平台未绑定品牌租户（见 2.4） |
| 403 | — | 越权查询他人订单 |
| 404 | `PLATFORM_NOT_FOUND` | 应付通知的平台编码不存在或未激活 |
| 404 | — | 订单不存在 |
| 409 | — | `third_party_order_no` 重复 / 已有 pending 商户号申请 / 商户号已被绑定 |
| 409 | `OBLIGATION_NOT_CALIBRATABLE` | 应付已发放或已冲销，不允许校准 |
| 500 | `OBLIGATION_RECORD_FAILED` | 挂账失败，订单已取消，可重试；持续失败联系小蚁 |

---

## 11 联调与上线检查清单

**接入前四项核对（来自真实接入实证，缺一项就会出现「派单成功但链路悬空」）**
- [ ] 小蚁侧已存在与企业主体一致的**绑定租户**，且平台 Key 绑定到该租户；`GET /platforms/{code}` 的 `data.platform.owner_tenant_id` 与预期一致
- [ ] `GET /platforms/{code}/payouts` 的 `data.brand_tenant_id` 与上项一致（品牌键自检，见 2.4）
- [ ] 商户号绑定申请已审批通过、主体名核验通过，当前 `dry_run=1`
- [ ] `callback_url` 是**专门接收 v2 状态回调的端点**，不是遗留的完单 / 发放结果上报端点（见 7.1）

**最小鉴权自检（六例，全部只读、零业务数据）**
- [ ] 正确 Key → `GET /platforms/{code}` 200，且 `owner_tenant_id` 为预期品牌键
- [ ] 错误 Key → 401
- [ ] 正确 Key + 其它平台 `{code}` → 403 `PLATFORM_CODE_MISMATCH`
- [ ] 带伪造 `x-tenant-code` 头 → 200 且 `owner_tenant_id` 不变（该头被忽略）
- [ ] `PUT /platforms/{code}` 带管理员专属字段 → 400
- [ ] `GET /orders/reconciliation` 不带日期 → 400 业务参数校验（说明鉴权已通过）

**凭据与环境**
- [ ] `X-Api-Key` 与 `api_secret` 已从审批结果保存进密钥管理系统，未写入代码仓库/前端/日志
- [ ] 确认请求**不带** `x-tenant-code`
- [ ] 服务器时钟已 NTP 同步（签名容差 300 秒）

**接口**
- [ ] `GET /platforms/{code}` 返回 200 且 `code` 与 Key 所属平台一致
- [ ] `POST /orders` 能创建普通单；`is_loading=true` 时带 `loading_fee_cents`（整数分）
- [ ] 一票多单时**每张作业单**都带该点的 `loading_fee_cents`，金额来自你侧逐点账本、不用订单总额兜底；缺金额的单直接不发（否则 400 `MISSING_LOADING_FEE`）
- [ ] 锁定金额与后续应付校准 `amount_cents` 一致；漏传校准金额确认 400 `INVALID_AMOUNT`
- [ ] 重复 `third_party_order_no` 返回 409，确认你侧幂等处理
- [ ] `GET /orders/{order_no}`、`POST /orders/{order_no}/cancel`、`GET /orders/reconciliation` 通
- [ ] `PUT /platforms/{code}` 只改 `name` / `callback_url` / `subscribed_events`；带禁止字段确认返回 400

**回调**
- [ ] 回调地址公网可达、10 秒内返回 2xx，且是**专属状态回调端点**（未复用遗留上报端点）
- [ ] 已确认回调是异步送达，业务响应 200 不等于回调已收到（见 7.1）
- [ ] 验签使用**原始 body**，签名串 `${timestamp}.${eventId}.${rawBody}`
- [ ] 常量时间比较；新旧双密钥已配置
- [ ] 按 `X-Event-ID` 去重，重复投递返回 2xx
- [ ] 未识别的 `event_type` 返回 2xx 并忽略

**资金与上线**
- [ ] 商户号申请已审批通过，确认当前 `dry_run=1`
- [ ] 演练态跑通派单 → 挂账 → 回调 → 对账全链路
- [ ] `GET /platforms/{code}/payouts` 汇总与你侧账本一致
- [ ] 与小蚁管理员确认关闭 `dry_run` 的时间点后再发首笔真实派单
- [ ] 欠付告警联系人与催缴接收地址已登记

---

## 12 SDK 示例

### Node.js（axios）

```javascript
const axios = require('axios');

const client = axios.create({
  baseURL: 'https://api.xiaoyibanyun.com/api/v1',
  headers: { 'X-Api-Key': process.env.XIAOYI_API_KEY },
});

// 派单（装卸单，装卸费 10000 分 = 100.00 元）
const { data: created } = await client.post('/orders', {
  customer_name: '张三',
  phone: '13800138000',
  address: '北京市朝阳区xxx大厦',
  amount: 280.0,
  third_party_order_no: 'TP202612200001',
  is_loading: true,
  loading_fee_cents: 10000,
});
const orderNo = created.data.order_no;

// 查单 / 对账
const { data: detail } = await client.get(`/orders/${orderNo}`);
const { data: recon } = await client.get('/orders/reconciliation', {
  params: { startDate: '2026-12-01', endDate: '2026-12-31' },
});
```

### Python（requests）

```python
import os, requests

BASE = 'https://api.xiaoyibanyun.com/api/v1'
HEADERS = {'X-Api-Key': os.environ['XIAOYI_API_KEY']}

created = requests.post(f'{BASE}/orders', headers=HEADERS, json={
    'customer_name': '张三',
    'phone': '13800138000',
    'address': '北京市朝阳区xxx大厦',
    'amount': 280.00,
    'third_party_order_no': 'TP202612200001',
    'is_loading': True,
    'loading_fee_cents': 10000,
}).json()
order_no = created['data']['order_no']

detail = requests.get(f'{BASE}/orders/{order_no}', headers=HEADERS).json()
```

---

## 13 常见问题

**Q：不传 `third_party_order_no` 可以吗？**
A：可以，但强烈建议传。它是你侧与小蚁对账的主键，也用于幂等去重；重复会返回 409。

**Q：回调验签总是失败？**
A：九成是重新序列化了 JSON。必须用**原始请求体字符串**参与签名；其次检查服务器时钟（300 秒容差）、`X-Event-ID` 是否原样取用、密钥是否处于轮换窗口。

**Q：回调失败会丢事件吗？**
A：不会立即丢。按 1s / 2s / 4s 重投 3 次，之后转死信，可由小蚁管理员重放。你侧也应保留 `X-Event-ID` 去重记录，并用查单 / 对账接口补查。

**Q：为什么派单返回 403 `PLATFORM_SUSPENDED`？**
A：累计应付敞口达到信用额度且账龄超阈值。已派订单不受影响，回款 / 关账照常；请按 9.2 处理敞口与追偿后由小蚁管理员解封。

**Q：`dry_run` 能自己关吗？**
A：不能。商户号审批通过后强制演练，真实出金需小蚁管理员同时打开全局开关和品牌开关。

**Q：`amount` 和 `loading_fee_cents` 怎么换算？**
A：`amount` 单位元（如 `280.00`），`loading_fee_cents` 单位整数分（如 `10000` = 100.00 元），且必须 ≤ 订单金额转分。

**Q：出资方不是派单方怎么填？**
A：在派单请求里传 `payer_platform_code`，默认不填即等于派单方。出资方平台须已激活且已绑定租户，否则订单会回滚为 `cancelled` 并返回 `PAYER_BRAND_UNRESOLVED`。

**Q：如何测试回调地址？**
A：演练态（`dry_run=1`）可完整触发状态回调但不出金；本地开发可用内网穿透工具将服务暴露到公网后配置为 `callback_url`。

---

## 14 技术支持与变更

- 接口问题、密钥轮换、关 `dry_run`、解封申请：联系小蚁平台管理员。
- 契约变更会提前通知并保留兼容窗口；签名密钥轮换采用双密钥并行（见 2.3、7.2）。
- 文档版本 **v3.5** ｜ 最后更新 **2026-12-20**。

---

## 15 正式交付实例（首个接入方：绿能品牌商）

> 本章是**已交付实例的对外口径示例**，不是新接口。你的接入参数以小蚁管理员审批后下发为准；字段名与契约与前文完全一致。

### 15.1 实例身份

| 项 | 值 | 说明 |
|---|---|---|
| 平台编码 `platform_code` | `luneng` | 路径参数 `{code}` 与 `X-Api-Key` 所属平台必须一致 |
| 品牌键 | `76` | 与出资品牌、商户号路由、风控归属统一口径，见 2.4 |
| 商户号 | `1623979720` | 谁给钱谁用自己商户号；绑定走人工审批 |
| 演练态 | `dry_run=1` | 正式交付默认演练，不出金；关闭需小蚁管理员同时打开全局与品牌开关 |

### 15.2 已交付的两条通道

| 方向 | 端点 | 契约 |
|---|---|---|
| 小蚁 → 你（状态回调） | `https://api.ifyes.top/api/webhook/incoming/xiaoyi/order-status` | 专属状态回调端点；按 7.2 用原始 body 验 v2，按 7.3 分支 `event_type`，按 7.4 用 `X-Event-ID` 幂等，10 秒内返回 2xx |
| 你 → 小蚁（应付校准） | `/api/v1/webhook/incoming/luneng/payable` | 同款 v2 签名；`amount_cents` 整数分必填，见第 8 章 |

**为什么必须是专属端点**（首个接入方的真实教训）：曾把 `callback_url` 指向遗留的「装卸完成上报」端点，验签密钥同源、v2 签名也验得过，但载荷形状不同 → 400 → 1s/2s/4s 重投到死信。表现为「订单业务操作都成功、状态却一直收不到」。正式交付后 `callback_url` 已切到专属端点，`order.cancelled` 实测 `2xx` 且零重投。

### 15.3 凭据交付（受控一次性展示）

- 审批激活后由小蚁管理员在受控终端**一次性展示** `X-Api-Key` 与 `api_secret`；不进日志、不进工单、不进仓库、不通过即时消息转发。
- 你侧收到后立即存入自己的密钥管理系统，之后无法再次查询完整值；疑似泄露立即联系管理员重置，旧凭据即时失效。
- 轮换窗口内可同时配置新旧两把密钥，任一验过即通过（见 2.3、7.2）。

### 15.4 验收口径（首个实例实测）

| 项 | 结果 |
|---|---|
| 正确 Key 自助查询 | 200 且 `owner_tenant_id` 与品牌键一致 |
| 伪造身份头 / 错 Key / 越权查他人平台 | 身份不变 / 401 / 403 `PLATFORM_CODE_MISMATCH` |
| 派单即锁 → 品牌反查命中商户号 | 挂账品牌键一致、`dry_run=1` |
| 状态回调 | `2xx`、`retry=0`、无死信；重复投递幂等返回 |
| 应付校准通道 | v2 验签通过；legacy 签名 401；`amount_cents` 缺失 400 `INVALID_AMOUNT` |
| 正向派单真实链路 | 派单方 `201`，落单品牌键与出资平台一致，锁定应付金额与逐点账本一致 |
| 演练数据 | 清理后零残留 |

### 15.5 正向派单链路实证与装卸费口径

首个接入方在正式交付后做了一次**从派单方真实链路发出**的端到端验证，结论与处理如下（供你侧自查同类问题）：

| 阶段 | 事实 |
|---|---|
| 通道 | 请求到达小蚁 `POST /api/v1/orders`，`X-Api-Key` 鉴权通过、路由与网络均正常（无鉴权时 401 fail-closed） |
| 现象 | 派单方真实 payload 未带 `loading_fee_cents` → 400 `MISSING_LOADING_FEE`，订单未落库、无应付挂账 |
| 根因 | 派单方按点拆单时只映射了地址/联系人/点类型，漏映射**逐点装卸费**；而小蚁 T2.2「派单即锁」要求工人出发前资金承诺已确立 |
| 修复 | 派单方按 `point_key` 从自己的逐点账本读金额（元）→ `Math.round(amount × 100)` 整数分 → 写进每张作业单；查不到权威金额的点 fail-closed 跳过，不猜金额、不按订单总额兜底 |
| 复验 | 派单 `201` → 落单品牌键/出资平台一致 → 锁定应付金额与逐点账本一致 → 派发日志 `success`；演练数据零残留 |

**你侧必须照此实现**：`loading_fee_cents` 的取值口径是「该点装卸费，整数分」，不是订单 `amount`，也不是整单装卸费合计；它与第 8 章应付校准的 `amount_cents` 必须同源，否则会出现两侧金额对不上、挂账无法校准。字段缺失时不要指望小蚁给默认值——服务端明确拒绝。

你侧联调请按第 11 章「接入前四项核对」与「最小鉴权自检（六例）」逐项执行；任一不满足都会出现「派单成功但资金链悬空 / 回调重投至死信」。
