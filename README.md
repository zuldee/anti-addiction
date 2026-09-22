# anti-addiction —— WebSocket 长连接游戏服务器防沉迷模块

按《TypeScript 防沉迷模块设计：接口与配置方案》实现的防沉迷模块。核心设计原则：**合规判断在服务端强制执行，客户端不可绕过**；模块本身不直接操作 WebSocket，通过 `sessionId` + 事件回调驱动游戏服务器执行断开与提醒。

> 模块不内置具体实名认证供应商。生产环境推荐注入 `RealNameRepository`，从账号系统的永久身份库读取认证事实；也支持注入 `RealNameProvider` 或在未启用持久化仓储时通过 `submitRealNameResult()` 回填结果。详见 §4「实名认证接入模式」，测试期手工填数据见 §5。

---

## 1. 目录结构

```
src/
├── index.ts                  # 包出口
├── module.ts                 # 模块主实现 + createAntiAddictionModule 工厂
├── types.ts                  # 全部对外类型（对应设计文档的接口定义）
├── config.ts                 # 配置归一化与校验（含运行时配置热更新校验）
├── policy.ts                 # 默认策略、深合并、策略校验、限额解析（fail-closed）
├── time.ts                   # 时区/日周月键/宵禁窗口/年龄推导
├── logger.ts                 # 日志 + 敏感字段二次脱敏 + 审计回调
├── errors.ts                 # 稳定错误码
├── store/
│   ├── index.ts              # 存储工厂（redis / memory / 注入）
│   ├── keys.ts               # Redis 键布局
│   ├── memory.ts             # 内存实现（开发/测试）
│   └── redis.ts              # Redis 实现（Lua 原子累加时长）
├── realname/
│   ├── provider.ts           # RealNameProvider 扩展点（默认实现只登记 pending）
│   ├── identity.ts           # 身份证哈希/出生日期解析/姓名脱敏
│   └── semaphore.ts          # 核验并发限流
├── examples/
│   ├── wsGateway.ts          # 网关集成示例：完整连接生命周期（pnpm example）
│   ├── manualRealName.ts     # 手动填写实名信息的场景集合（pnpm example:realname）
│   └── holidayCalendar.ts    # 节假日可玩 / 调休补班不可玩（pnpm example:holiday）
├── tools/checkCalendar.ts    # 节假日日历校验工具（pnpm calendar:check）
└── test/                     # node:test 单元测试（112 个用例）

calendars/
└── holidays.json             # 节假日 + 调休日历（跨年份，往数组里追加即可）
```

## 2. 快速开始

```bash
pnpm install        # 仅需 @types/node / typescript / ioredis（可选）
pnpm build          # 产出 dist/esm 与 dist/cjs
pnpm test           # 运行 112 个单元测试
pnpm example        # 运行网关集成示例（虚拟时钟，几秒跑完一整天）
pnpm example:realname   # 运行「手动填实名信息」示例
pnpm example:holiday    # 运行「节假日 / 调休补班」日历示例
pnpm calendar:check calendars/holidays.json              # 校验日历（发布前必跑）
```

```ts
import { createAntiAddictionModule } from 'anti-addiction';

const antiAddiction = createAntiAddictionModule({
  env: 'production',
  // 生产环境由账号系统实现并注入永久身份仓储
  realNameRepository: identityRepository,

  // 只需给增量，内部与默认策略（周五/六/日 20:00-21:00、未成年 60 分钟/日 180 分钟/周）深合并
  policy: { version: '2025.05.01', effectiveFrom: '2025-05-01T00:00:00+08:00' },

  redis: { host: '127.0.0.1', port: 6379, password: process.env.REDIS_PWD, keyPrefix: 'game:aa:' },

  logger: { level: 'info', onAudit: (event) => auditBus.send(event) },
  handlers: {
    onForceDisconnect: (sessionId, reason, gracePeriodMs) => gateway.delayClose(sessionId, reason, gracePeriodMs),
    onTimeWarning: (sessionId, remaining) => gateway.send(sessionId, { type: 'time_warning', remaining }),
    onRealNameResult: (userId, result) => playerService.refreshIdentity(userId, result),
  },
});

await antiAddiction.ready();   // 等待 Redis 就绪（可选但推荐）

// ---- WebSocket 连接生命周期 ----
// userId 是**数字**用户 ID（正整数，且在 JS 安全整数范围内），模块内部会校验
const userId = 10086;

// HTTP 登录或状态查询：只读判断当前时刻能否进入，不创建游戏会话
const eligibility = await antiAddiction.checkPlayEligibility({ userId });

// 1) 连接
const connect = await antiAddiction.onPlayerConnect({
  userId, sessionId, realNameToken: clientToken, clientIp, deviceId, timestamp: Date.now(),
});
if (!connect.allowed) {
  socket.send({ type: 'login_denied', reason: connect.denyReason, message: connect.clientMessage });
  socket.close();
}
// 2) 心跳（游戏服务器现有心跳里调用）
const beat = await antiAddiction.onHeartbeat({ userId, sessionId, timestamp: Date.now() });
// beat.action === 'warn' | 'force_disconnect' 时模块已经回调过 handlers，这里可只做日志
// 3) 断开
await antiAddiction.onPlayerDisconnect({ userId, sessionId, timestamp: Date.now(), reason: 'client_close' });

// 4) 充值前 / 充值后
const pay = await antiAddiction.checkPayment({ userId, amount: 5000 /* 分 */, orderId });
if (pay.allowed) { /* 走支付 */ await antiAddiction.reportPayment({ userId, amount: 5000, orderId }); }
```

## 3. 对外接口一览

| 分类 | 方法 | 说明 |
| --- | --- | --- |
| 短连接准入 | `checkPlayEligibility(params)` | 检查实名、宵禁、日/周额度、冷却和豁免；不创建会话、不累计时长、不预留额度 |
| 连接生命周期 | `onPlayerConnect(params)` | 实名状态 → 年龄区间 → 宵禁 → 当日/当周/单次在线时长，返回 `ConnectResult` |
| | `onHeartbeat(params)` | Redis 原子累加时长、判定剩余时长、必要时回调强制下线/预警 |
| | `onPlayerDisconnect(params)` | 结算最后一段时长并清理会话 |
| 充值 | `checkPayment(params)` / `reportPayment(params)` | 单笔与月度累计限额校验 / 上报累计 |
| 策略 | `updatePolicy(patch)` / `updateRuntimeConfig(patch)` | 策略与运行时配置热更新（无需重启） |
| 实名 | `submitRealNameResult(result)` | 兼容模式下接收认证结果；配置 `RealNameRepository` 后禁用 |
| | `getRealNameStatus(userId, {token?})` / `clearRealNameCache(userId)` | 查询实名状态；持久化仓储模式下缓存失效由仓储实现负责 |
| 管理 | `admin.getPlayerStatus(userId)` | 玩家防沉迷状态总览 |
| | `admin.grantExemption(userId, minutes, operator)` | 手动解除时长限制（强制审计） |
| | `admin.exportAuditLogs(start, end)` | 导出合规审计日志 |
| | `forceKick(userId, reason)` | 强制踢出（供后台使用） |
| 运维 | `ready()` / `close()` / `setEventHandlers()` / `getPolicy()` / `getRuntimeConfig()` | 生命周期与配置读取 |

事件回调（模块 → 游戏服务器）：`onForceDisconnect(sessionId, reason, gracePeriodMs)`、`onTimeWarning(sessionId, remainingSeconds)`、`onRealNameResult(userId, result)`。

### 3.1 关于 `userId`

- 所有接口中的 `userId` 都是**数字**（`number`），要求**正整数且在 JS 安全整数范围内**（≤ `Number.MAX_SAFE_INTEGER`）；非法值统一抛 `InvalidArgumentError`（区分"必须是数字/整数/正整数/超出安全整数范围"），`submitRealNameResult()` 则以 `accepted:false + reason:'INVALID_USER_ID'` 返回而不抛错。
- 校验工具对外导出：`isValidUserId(value)` / `assertUserId(value)` / `MAX_SAFE_USER_ID`。
- Redis 键直接使用该数字：`aa:rn:10086`、`aa:session:10086`、`aa:pt:10086:d:2025-05-02`。
- ⚠️ **雪花号注意**：如果你们的用户 ID 是 64 位雪花号（超过 2^53-1 = 9007199254740991），`number` 会丢精度。这种情况请把 `userId` 改为 `bigint`（或字符串）——模块内所有校验与类型声明都集中在 `src/user-id.ts` 与 `src/types.ts`，替换成本可控；目前实现按需求使用 `number`。

## 4. 实名认证接入模式

模块不内置具体供应商请求代码，使用方可以选择以下模式：

1. **持久化仓储模式（生产推荐）**：注入 `realNameRepository`。模块在登录准入、游戏连接和充值检查时调用 `getRealName(userId, at)` 读取权威认证事实。Redis 缓存过期、模块重启都不会让玩家变回未认证；管理员要求重新认证时，仓储返回 `null` 或非 `verified` 状态即可阻止下次连接。
2. **Provider 模式**：注入 `RealNameProvider`，客户端提供新 token 时由模块调用 `verify()`。默认的 `UnimplementedRealNameProvider` 只返回 `pending`，不会发起网络请求。
3. **模块内缓存兼容模式**：不配置 `realNameRepository`，由外部认证流程调用 `submitRealNameResult()` 回填。认证结果保存在 `AntiAddictionStore`，受 `realNameCacheTtlSeconds` 影响。

未实名玩家由 `runtime.unverifiedPolicy` 处理：`deny`（默认）返回 `NOT_VERIFIED`；`minor` 允许进入但按最严格的未成年策略执行。无法判定年龄时始终 fail-closed。

### 4.1 持久化身份仓储

```ts
import type { RealNameRepository, StoredRealNameRecord } from 'anti-addiction';

const realNameRepository: RealNameRepository = {
  async getRealName(userId, at): Promise<StoredRealNameRecord | null> {
    const profile = await identityDatabase.findByUserId(userId);
    if (!profile || profile.state !== 'VERIFIED') return null;
    return {
      userId,
      status: 'verified',
      ageGroup: calculateAgeGroup(profile.birthDate, at),
      birthDate: profile.birthDate,
      verifiedAt: profile.verifiedAt,
      updatedAt: profile.updatedAt,
    };
  },
};

const antiAddiction = createAntiAddictionModule({
  env: 'production',
  redis: redisConfig,
  realNameRepository,
});
```

持久化模式下有三项约束：

- `submitRealNameResult()` 被拒绝，认证结果只能由权威身份库更新。
- `clearRealNameCache()` 被拒绝，缓存失效应由仓储实现或业务服务处理。
- `getRealNameStatus()` 返回 `cached: false`，不返回 `expiresAt`，因为认证事实没有模块级有效期。

已建立的游戏会话不会因为管理员随后将账号标为需要重新认证而立即断开；玩家断线后的下一次连接会重新读取仓储并被拒绝。未成年人跨日时模块会重新读取身份记录，以便满 18 周岁后自动切换为成人策略。

### 4.2 Provider 或外部回填

```ts
// Provider 模式：实现 RealNameProvider，挂在 config.realNameProvider
class EidRealNameProvider implements RealNameProvider {
  readonly name = 'eid';
  constructor(private readonly url: string, private readonly secret: string) {}
  async verify(req: RealNameVerifyRequest): Promise<RealNameResult> {
    const resp = await postJson(this.url, { token: req.token, ip: req.clientIp }, this.secret);
    return {
      userId: req.userId,
      status: resp.ok ? 'verified' : 'rejected',
      birthDate: resp.birthDate,        // 或 idCardNumber / age
      idCardNumber: resp.idCard,
      realName: resp.name,
      provider: this.name,
      requestId: resp.requestId,
      reason: resp.reason,
      verifiedAt: req.timestamp,
    };
  }
}

// 兼容模式：外部认证流程完成后回填，不要同时配置 realNameRepository
await antiAddiction.submitRealNameResult({
  userId, status: 'verified', birthDate: '2012-05-01',
  idCardNumber: '110101201205010011', realName: '小明',
  provider: 'eid', requestId: 'rn-0001',
});
// → { accepted: true, ageGroup: 'minor', age: 13, realNameVerified: true, cachedUntil }
```

**隐私约束**：兼容模式中，身份证号只做 `sha256(salt + 号码)` 单向哈希后落入模块存储，姓名只保留脱敏串，客户端凭证只保留摘要。持久化仓储中的加密、摘要和脱敏规则由仓储实现负责；仓储返回给模块的记录不应包含身份证号或姓名原文。日志层还会通过 `sanitizeDetail()` 兜底脱敏。

## 5. 手动填入实名信息（兼容模式测试）

未配置 `realNameRepository` 时，可以由服务端代码手工灌入实名结果。可运行 `pnpm example:realname` 查看完整场景；生产环境应优先使用持久化身份仓储。

### 5.1 使用 `submitRealNameResult()`

```ts
const ack = await antiAddiction.submitRealNameResult({
  userId: 10086,                         // 数字用户 ID（正整数）
  status: 'verified',                    // 'verified' | 'rejected' | 'pending'
  birthDate: '2012-05-01',               // 或 idCardNumber（服务端解析出生日期）或 age
  realName: '李小明',                     // 可选，仅存脱敏串
  idCardNumber: '110101201205010011',    // 可选，仅存哈希，可推导出生日期
  provider: 'manual',                    // 可选，留痕用
  requestId: 'rn-20250502-0001',         // 可选，对账用
});
// → { accepted: true, status: 'verified', ageGroup: 'minor', age: 13,
//     realNameVerified: true, cachedUntil: <30 天后> }
```

年龄推导优先级：`age` > `birthDate` > 由 `idCardNumber` 解析（18 位取第 7-14 位，15 位按 1900+ 处理；只校验格式，**不校验校验位**，随便造数字即可）。

| 填入内容 | `ageGroup` | 连接结果（默认策略） |
| --- | --- | --- |
| `status:'verified', birthDate:'1990-01-01'` | `adult` | 允许，`remainingSeconds: -1` |
| `status:'verified', birthDate:'2012-05-01'` | `minor` | 允许时段内可玩，受 60 分钟/日、180 分钟/周限制 |
| `status:'verified', idCardNumber:'110101201205010011'` | `minor`（解析出 2012-05-01） | 同上；原文不落库，`getRealNameStatus().idCardHashPrefix` 可见哈希前缀 |
| `status:'verified', age: 9` | `minor` | 同上 |
| `status:'verified'`（无任何年龄信息） | `unknown` | 允许但 **fail-closed 按未成年限制** |
| `status:'rejected'` | `unknown` | 拒绝，`denyReason: 'NOT_VERIFIED'` |
| `status:'pending'` | `unknown` | 拒绝，`denyReason: 'NOT_VERIFIED'`（缓存 5 分钟后过期） |

### 5.2 其余途径

| 途径 | 配置 | 效果 |
| --- | --- | --- |
| 跳过核验 | `devMode: true` | 未实名也放行，按 `runtime.devFallbackAgeGroup`（默认 `adult`）计算 |
| 不填也放行 | `runtime: { unverifiedPolicy: 'minor' }` | 未实名可进入，但按未成年限制（年龄未知 → 充值限额取最严档 0 元） |
| 提供方固定返回 | `realNameProvider: new StaticRealNameProvider({ status: 'verified', birthDate: '2000-01-01' })` | 客户端带 `realNameToken` 连接时走该提供方（联调/压测用，禁止生产） |
| 自定义提供方 | `realNameProvider: new MyRealNameProvider()` | **后续接入真实实名服务的位置**，实现 `RealNameProvider.verify()` |
| 预置存储 | `store: seededStore`，或直接写 Redis 键 `aa:rn:{userId}` | 批量造数据/自动化测试，值为 `StoredRealNameRecord` 的 JSON |

### 5.3 如何确认已经填进去

1. `submitRealNameResult()` 返回值：`accepted / status / ageGroup / age / cachedUntil`；
2. `getRealNameStatus(userId)` → `status / ageGroup / maskedRealName / idCardHashPrefix`；
3. `admin.getPlayerStatus(userId)` → `realNameVerified / ageGroup / remainingTodaySeconds`；
4. `onPlayerConnect()` → `allowed / realNameVerified / ageGroup / denyReason`；
5. `admin.exportAuditLogs(start, end)` → `real_name_result` 事件（含 status、age、ttlSeconds，**不含身份证号原文**）。

### 5.4 测试时容易踩的坑

- **两种模式不要混用**：配置 `realNameRepository` 后，`submitRealNameResult()` 和 `clearRealNameCache()` 会抛出 `InvalidArgumentError`。测试持久化模式时，应修改仓储返回的数据。
- **兼容模式缓存 30 天**：只有未配置 `realNameRepository` 时，`verified` 结果才按 `realNameCacheTtlSeconds` 缓存并在到期后回到未实名。该模式适合测试和旧系统兼容，不适合作为永久实名权威数据源。
- **持久化认证不会随 Redis TTL 失效**：仓储模式始终回源 `RealNameRepository`，模块重启或 Redis 数据过期不改变认证事实。
- **`rejected` / `pending` 会挡住重新核验**：缓存里已有结论且客户端没带新 token 时，连接不会再询问提供方；带**不同** token 才会重新走提供方。
- **首次带 token 连接会得到 pending**：默认提供方只登记 pending（审计 `real_name_request`，`reason: REAL_NAME_SERVICE_NOT_IMPLEMENTED`），这是当前版本的预期行为，不是 bug。
- **测试时间点影响结论**：默认策略下未成年人在周五/六/日 20:00-21:00 之外一律 `CURFEW`；示例脚本用虚拟时钟固定到「周五 20:30」来隔离宵禁影响。
- **生产环境**（`env: 'production'` 且非 `devMode`）必须配置 `redis` 或注入 `store`，否则创建模块直接抛 `ConfigError`；测试请用 `env: 'development'` 或注入 `MemoryStore`。

## 6. 配置说明

### 6.1 策略配置 `policy`（可增量传入）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `version` / `effectiveFrom` / `effectiveTo` | `1.0.0` / `2020-01-01` / — | 灰度追踪与生效期；不在生效期会告警 |
| `curfew.allowedDays` | `[5,6,7]` | ISO 星期，1=周一；空数组=全天宵禁 |
| `curfew.allowedTimeRanges` | `[{20:00, 21:00}]` | `end < start` 为跨天时段，`end === start` 为全天开放 |
| `curfew.holidays`（扩展） | `[]` | 法定节假日日历：这些日期即使不是周五/六/日也可玩，时段缺省沿用 `allowedTimeRanges`，可按假期覆盖，详见 §7 |
| `curfew.adjustedWorkdays`（扩展） | `[]` | 调休补班日日历：这些日期即使是周六/周日也不可玩（优先级最高） |
| `curfew.timezone` | `Asia/Shanghai` | 所有「当日/当周/宵禁」判定均以此为准 |
| `timeLimits[]` | minor 60/180，adult 无限制 | `dailyMinutes` / `weeklyMinutes` 为 -1 表示无限制；可配 `sessionMinutes` + `cooldownMinutes`（单次连续在线上限与强制休息） |
| `paymentLimits[]` | <8 岁 0 元；8-15 岁 50/200 元；16-17 岁 100/400 元；成年不限 | 单位：分 |
| `heartbeatIntervalSeconds` | `30` | 同时也用于计算失联判定阈值 |
| `warningThresholdSeconds` | `300` | 剩余时长低于该值时触发 `onTimeWarning` |
| `bypassRoles` | — | 白名单角色（如 GM），不受实名校验/宵禁/时长限制 |
| `ageOfMajority`（扩展） | `18` | 成年阈值，用于由年龄推导年龄区间 |

### 6.2 运行时配置 `runtime`（可增量传入，并支持热更新）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `mode` | `enforce` | `enforce` 强制执行 / `monitor` 只记录不拦截（灰度）/ `disabled` 完全关闭 |
| `realNameCacheTtlSeconds` | 30 天 | 模块内缓存兼容模式的实名结果 TTL；配置 `RealNameRepository` 时不决定认证事实有效期 |
| `playtimeTtlSeconds` | 8 天 | Redis 时长数据 TTL（覆盖一周） |
| `heartbeatTimeoutSeconds` | 心跳间隔 × 2.5 | 超过此间隔未心跳视为离线，停止计时 |
| `paymentLimitEnabled` / `forceDisconnectEnabled` | `true` | 支付限制 / 强制下线开关 |
| `realNameVerifyConcurrency` | `20` | 实名核验并发上限（信号量） |
| `unverifiedPolicy`（扩展） | `deny` | 未实名处理：`deny` / `minor` |
| `devFallbackAgeGroup`（扩展） | `adult` | `devMode` 下实名结果缺失时假定的年龄区间 |
| `forceDisconnectGraceMs`（扩展） | `3000` | 强制下线的宽限期，透传给 `onForceDisconnect` |
| `sessionTtlSeconds` / `realNamePendingTtlSeconds` / `paymentMonthTtlSeconds` / `auditTtlSeconds` / `maxAuditEvents`（扩展） | 1 天 / 5 分钟 / 40 天 / 180 天 / 50000 | 各数据的 TTL 与审计容量 |

环境标识 `env: 'production' | 'staging' | 'development'`；`devMode: true` 会跳过实名核验（生产环境启用时会打印告警）。

## 7. 节假日可玩 / 调休补班不可玩

除「周五/六/日 20:00-21:00」之外，策略支持按**法定节假日**放开、按**调休补班日**封闭。判定优先级（fail-closed）：

1. `curfew.adjustedWorkdays`（调休补班日）→ **全天不可玩**，覆盖星期规则与节假日；
2. `curfew.holidays`（法定节假日）→ **可玩**，时段缺省沿用 `allowedTimeRanges`，也可按假期单独指定；
3. 其余日期 → 按 `curfew.allowedDays` 星期规则。

```ts
const antiAddiction = createAntiAddictionModule({
  env: 'production',
  policy: {
    version: '2025.01',
    curfew: {
      allowedDays: [5, 6, 7],
      allowedTimeRanges: [{ start: '20:00', end: '21:00' }],
      timezone: 'Asia/Shanghai',
      // 法定节假日（可玩）：支持区间，可带自定义时段
      holidays: [
        { from: '2025-01-01', name: '元旦' },
        { from: '2025-01-28', to: '2025-02-04', name: '春节' },
        { from: '2025-10-01', to: '2025-10-08', name: '国庆节、中秋节' },
        // 想让春节多开一段：timeRanges: [{ start: '19:00', end: '21:00' }]
      ],
      // 调休补班日（不可玩）：即使是周六/周日也不可玩
      adjustedWorkdays: [
        { from: '2025-01-26', name: '春节调休补班' },
        { from: '2025-02-08', name: '春节调休补班' },
        { from: '2025-09-28', name: '国庆节调休补班' },
        { from: '2025-10-11', name: '国庆节调休补班' },
      ],
    },
  },
  // ...
});

// 每年国务院办公厅发布次年安排后，从配置中心拉取并热更新（数组为整体替换）
antiAddiction.updatePolicy({ version: '2026.01', curfew: calendarFromConfigCenter });
```

行为细节：

- **日期按 `curfew.timezone` 解析**（默认 `Asia/Shanghai`），与时长统计口径一致；
- **同一日期不允许同时出现在两个日历**（策略校验直接拒绝 `ConfigError`）；若手工构造数据导致冲突，按补班日处理（更严）；
- **跨天时段归属于窗口开始的那一天**：如除夕设为 `22:00-02:00`，次日凌晨仍可玩，即使次日是补班日；窗口关闭后即按次日归类封闭；
- **只影响「能不能玩」，不影响时长上限**：节假日放宽时段后，未成年人每日/每周时长仍受 `timeLimits` 约束（示例脚本里春节时段放宽至 90 分钟，剩余时长仍是 60 分钟）；
- **只约束未成年人**（含年龄无法判定者），成年人不受影响；
- **提示语会区分场景**：补班日返回「今日为调休补班日（…），不在允许游戏时段内」，节假日非时段内返回带假期名的提示；
- `getCurfewStatus(ts, policy.curfew)` 额外返回 `dayKind`（`holiday` / `workday` / `weekday` / `blocked`）与 `dayName`，可直接用于运营后台展示；
- **日历数据建议放配置中心**：`holidays` / `adjustedWorkdays` 是数组，`updatePolicy()` 为整体替换，每年公告发布后推一次即可；`calendars/holidays.json` 当前包含 2025、2026 年数据（`pnpm example:holiday`）。

### 7.1 次年节假日与调休怎么更新

**数据形态**：日历就是两个**跨年份的日期数组**，日期自带年份，所以不需要按年拆文件、也不需要年度结构——次年安排公布后，往同一个文件的数组里追加条目即可。过期日期留在数组里不影响判定（永远匹配不到当前日期），可以保留作审计留痕，也可以删掉。

**数据来源与时间点**：国务院办公厅每年第四季度发布次年《关于XXXX年部分节假日安排的通知》，同时给出「放假日期」（填 `holidays`）与「调休上班日期」（填 `adjustedWorkdays`）。建议**每年 12 月中旬前追加完**，避免 1 月 1 日之后新一年的日历为空（空日历会让元旦/春节按普通工作日处理→不可玩，周末仍可玩）。

```jsonc
// calendars/holidays.json —— 直接往后追加，不需要新建文件
{
  "calendarVersion": "2025-v1+2026-v1",     // 可选，仅留痕
  "timezone": "Asia/Shanghai",
  "holidays": [
    { "from": "2025-01-01", "name": "元旦" },
    { "from": "2025-01-28", "to": "2025-02-04", "name": "春节" },
    // ↓ 次年公告发布后追加下面这些，旧的条目保留即可
    { "from": "2026-01-01", "to": "2026-01-03", "name": "元旦" },
    { "from": "2026-02-15", "to": "2026-02-23", "name": "春节" }
  ],
  "adjustedWorkdays": [
    { "from": "2025-01-26", "name": "春节调休补班" },
    { "from": "2026-02-14", "name": "春节调休补班" }
  ]
}
```

**更新步骤**

1. 拿到官方公告 → 往 `calendars/holidays.json` 的两个数组末尾追加条目（单日写 `{from}`，连续假期写 `{from,to}`，`name` 可选、只用于展示与排查）。
2. **本地校验**（发布前必跑，能挡住写错的日期、重复条目、异常补班）：

   ```bash
   pnpm calendar:check calendars/holidays.json                 # 校验 + 各年概况 + 最新一年明细
   pnpm calendar:check calendars/holidays.json --year 2026     # 只看某年
   pnpm calendar:check calendars/holidays.json --all-days      # 逐日明细
   pnpm calendar:check calendars/holidays.json --diff backups/holidays.prev.json   # 与上一版比可玩日差异
   ```

   输出包含：配置校验结果、覆盖年份与连续性（含"当前覆盖到 X 年，请追加 X+1 年"的提示）、各年每月可玩/节假日/补班统计、最新一年的节假日与补班清单、`--diff` 时可玩日的新增/取消、以及需要人工确认的告警（重复日期、补班日落在工作日、某年 1 月无节假日等）。校验失败以非 0 退出码结束并列出全部错误。
3. 推送：进程启动时加载该文件（或配置中心里的同结构数据），变更时热更新（数组整体替换，直接把整份数组推上去即可）。

   ```ts
   import { readFileSync } from 'node:fs';
   import { createAntiAddictionModule, mergeDeep } from 'anti-addiction';

   function loadCalendar(file: string) {
     const { calendarVersion, source, _comment, curfew, ...dates } = JSON.parse(readFileSync(file, 'utf8'));
     return { curfew: curfew ?? dates, version: calendarVersion as string | undefined };
   }

   // ① 启动时（buildPolicy 会完整校验，非法直接拒绝启动）
   const cal = loadCalendar(process.env.HOLIDAY_CALENDAR_FILE!);
   const antiAddiction = createAntiAddictionModule({
     env: 'production',
     policy: mergeDeep(basePolicy, { version: `2026.01+${cal.version}`, curfew: cal.curfew }),
     redis: { host: '127.0.0.1', port: 6379 },
   });

   // ② 文件/配置中心变更时（无需重启，立即生效）
   antiAddiction.updatePolicy({ curfew: loadCalendar(file).curfew });
   ```
4. 观察一天：`admin.exportAuditLogs()` 里筛 `reason='CURFEW'` 的 `connect_denied`，确认拒绝量符合预期；不放心可先 `updateRuntimeConfig({ mode: 'monitor' })` 灰度一轮。

**注意事项**

- **数组整体替换**：`updatePolicy` 的深合并对数组是覆盖而非追加，所以推送时必须给「完整数组」；想清空就传 `[]`。
- **跨年衔接**：若元旦假期包含上一年 12 月 31 日，把这个日期也追加进去即可（它是普通的一条 `{from,to}` 或 `{from}`）。
- **更新失败不破坏现状**：`updatePolicy()` 内部走 `validatePolicy()`，非法配置抛 `ConfigError` 且**旧日历继续生效**；建议在调用处 try/catch 并告警。
- **多节点不自动同步**：policy 在各节点进程内，需让所有节点都加载同一份数据；建议把日历版本写进 `policy.version`（如 `2026.01+cal2026v1`），审计日志里即可看出每个节点当时用的是哪版。
- **临时增补/调整**（临时新增纪念日放假等）同样追加条目并调用 `updatePolicy()`，秒级生效；进行中的会话会在下一次心跳被判定。
- **忘记更新的后果是"偏严"**：新一年的法定节假日不被识别 → 按普通工作日处理（不可玩），周末照旧可玩，不会放开限制。

## 8. 心跳计时语义与失败策略

- **计费口径**：每次心跳按「距上次心跳的实际间隔」累加，反映客户端真实在线状态；间隔超过 `heartbeatTimeoutSeconds` 时视为离线，**只按一个心跳间隔计量**（避免把离线时间算作游戏时长），并写入 `heartbeat_gap` 审计。
- **时间归属**：一段时长计入该次心跳所在时区的当日/当周键；跨天时当日计数自动归零、周累计保留（已有测试覆盖）。
- **客户端自报不可信**：`clientReportedRemainingSeconds` 只用于服务端比对，偏差超过 3 个心跳间隔时写 `heartbeat_anomaly` 审计，不作任何判定依据。
- **失败策略**：
  - 连接阶段（`onPlayerConnect`）存储/内部异常 → **fail-closed**，拒绝进入（`denyReason: 'STORE_UNAVAILABLE' | 'INTERNAL_ERROR'`）；
  - 心跳阶段（`onHeartbeat`）存储异常 → **fail-soft**，不下发强制下线、只告警，避免 Redis 抖动造成全体玩家掉线。
- **强制下线流程**：模块先回调 `onForceDisconnect(sessionId, reason, gracePeriodMs)`，由游戏服务器发送 `anti_addiction_force_logout`、等待宽限期后再断开（模块不直接 `socket.close()`）。

## 9. 多节点部署

- 会话（`aa:session:{userId}`）、时长（`aa:pt:{userId}:d:{YYYY-MM-DD}` / `:w:{YYYY-Www}`）、月度充值（`aa:pay:{userId}:{YYYY-MM}`）、冷却/豁免和审计（`aa:audit`，ZSET）存 Redis，以 `userId` 为键并由节点共享。兼容模式的实名结果也存为 `aa:rn:{userId}`；持久化模式则由所有节点共享同一个 `RealNameRepository` 权威身份库。
- 时长累加使用 Lua 脚本一次完成 `INCRBY` + `EXPIRE`，保证原子性且不会留下「无 TTL 的脏键」。
- 同一玩家在新节点重连时以 `sessionId` 区分：`sessionId` 相同视为续用（保留会话时长），不同则记 `session_replaced` 审计并开启新会话；旧节点迟到的断连事件（`sessionId` 不匹配）会被忽略，避免误删新会话。
- 可注入已有连接池：`redis: { host, port, client: existingRedisClient }`（此时模块不会关闭该客户端）；也可完全替换存储：`store: myStore`（实现 `AntiAddictionStore`）。
- 生产环境未配置 `redis` 且未注入 `store` 时，模块**拒绝创建**（fail-closed），避免时长统计失真。

## 10. 灰度与审计

- 新策略先以 `mode: 'monitor'` 运行：放行但返回 `monitorOnly: true` 与 `denyReason`，审计事件 `enforcement: false`，可直接统计「本应拦截多少玩家」。
- 审计事件类型：`connect` / `connect_denied` / `session_replaced` / `heartbeat_gap` / `heartbeat_anomaly` / `time_warning` / `force_disconnect` / `cooldown_started` / `disconnect` / `real_name_request` / `real_name_result` / `payment_check` / `payment_denied` / `payment_reported` / `policy_updated` / `exemption_granted` / `force_kick` / `module_disabled`。
- 每条审计含 `nodeId`、`policyVersion`、`mode`、`enforcement`、`timestamp`，便于事前灰度与事后追溯/监管上报；`admin.exportAuditLogs(start, end)` 可导出。

## 11. 与设计文档的差异说明

| 项 | 说明 |
| --- | --- |
| 实名核验 | 不内置具体供应商；支持 `RealNameRepository` 永久身份仓储、`RealNameProvider` 扩展点和兼容模式的 `submitRealNameResult()` 回填 |
| `denyReason` | 文档的 4 种之外补充 `SESSION_LIMIT_EXCEEDED` / `COOLDOWN_ACTIVE` / `FORCE_KICKED` / `MODULE_DISABLED` / `SESSION_NOT_FOUND` / `STORE_UNAVAILABLE` / `INTERNAL_ERROR` |
| `ConnectResult` / `HeartbeatResult` | 增加 `monitorOnly`、`todayPlayedSeconds`、`weekPlayedSeconds`、`forceDisconnectAt`、`clientDriftSeconds`、`secondsUntilNextWindow` 等扩展字段 |
| `AntiAddictionModule` | 增加 `checkPlayEligibility()`、`ready()`、`updateRuntimeConfig()`、`getRealNameStatus()`、`clearRealNameCache()`、`setEventHandlers()` 等扩展方法 |
| 存储抽象 | 文档直接用 Redis；实现上抽象出 `AntiAddictionStore`，便于测试与替换后端 |
| 单次连续在线 | 文档 `sessionMinutes` / `cooldownMinutes` 可选字段已实现（超时强制下线并进入冷却） |
| 节假日 / 调休 | 文档只定义了「每周几 + 时间段」；实现上扩展了 `curfew.holidays`（法定节假日可玩）与 `curfew.adjustedWorkdays`（调休补班不可玩）日历，支持区间、按假期覆盖时段、`updatePolicy()` 每年热更新 |
| 实名缓存 TTL | 仅用于未配置 `RealNameRepository` 的兼容模式；持久化模式下缓存过期不改变认证事实 |
| `playerId` → `userId` | 文档中的 `playerId: string` 按需求改为 `userId: number`（正整数、安全整数范围内），所有接口、存储键、审计事件与回调签名同步调整 |
| 类型名同步 | `PlayerConnectParams` → `UserConnectParams`、`PlayerAntiAddictionStatus` → `UserAntiAddictionStatus`；方法名 `onPlayerConnect` / `onPlayerDisconnect` / `getPlayerStatus` 保持与设计文档一致 |

## 12. 测试

```bash
pnpm test              # 112 个单元测试
pnpm example           # 网关集成示例（含强制下线、充值限制、审计导出）
pnpm example:realname  # 手动填写实名信息的场景演示
pnpm example:holiday   # 节假日 / 调休补班日历演示
pnpm calendar:check calendars/holidays.json   # 日历校验工具（各年概况 + 告警 + 可选 diff）
```

单元测试覆盖：短连接准入且不创建会话、持久化实名跨缓存 TTL 与重新认证标记、兼容模式实名入口与隐私、年龄推导、每日/每周/单次在线限额、警告与强制下线时序、冷却与重连、跨天/跨周键切换、失联判定、宵禁（含跨天时段与星期边界）、2025/2026 节假日与调休、充值分档与月度累计、管理接口、三种运行模式与策略热更新、Redis 键布局与 Lua 原子累加、生产环境 fail-closed。
