# TypeScript 防沉迷模块设计：接口与配置方案

以下方案面向 WebSocket 长连接游戏服务器，涵盖模块对外接口、配置结构以及集成要点。模块的核心设计原则是：**合规判断在服务端强制执行，客户端不可绕过**，同时通过心跳机制维持精确的在线时长统计。


## 一、核心接口设计

### 1. 模块初始化接口

模块初始化时需要接收游戏服务器的基础配置和外部依赖。

```typescript
interface AntiAddictionConfig {
  /** 环境标识 */
  env: 'production' | 'staging' | 'development';
  /** 实名认证服务地址（公安部eID/第三方实名接口） */
  realNameVerifyUrl: string;
  /** 实名认证服务密钥 */
  realNameSecretKey: string;
  /** 防沉迷策略（可远程拉取，也可本地兜底） */
  policy: AntiAddictionPolicy;
  /** Redis 连接配置，用于会话与时长状态存储 */
  redis: {
    host: string;
    port: number;
    password?: string;
    db?: number;
    keyPrefix?: string;
  };
  /** 日志配置 */
  logger?: {
    level: 'debug' | 'info' | 'warn' | 'error';
    onAudit?: (event: AuditEvent) => void;
  };
  /** 是否启用开发模式（跳过真实实名核验，便于本地调试） */
  devMode?: boolean;
}

function createAntiAddictionModule(
  config: AntiAddictionConfig
): AntiAddictionModule;
```

关键设计点：Redis 用于存储玩家的在线时长累计、会话状态和实名核验缓存，TTL 可设为 7 天以便复用核验结果。

### 2. 核心业务接口

模块需要暴露以下核心方法，供 WebSocket 游戏服务器在连接生命周期中调用：

```typescript
interface AntiAddictionModule {
  /** 玩家连接建立后调用，完成实名状态检查和防沉迷初始化 */
  onPlayerConnect(params: PlayerConnectParams): Promise<ConnectResult>;

  /** WebSocket 心跳时调用，更新在线时长并检查是否超限 */
  onHeartbeat(params: HeartbeatParams): Promise<HeartbeatResult>;

  /** 玩家断开连接时调用，结算本次会话时长 */
  onPlayerDisconnect(params: DisconnectParams): Promise<void>;

  /** 充值前调用，检查该玩家是否允许本次消费 */
  checkPayment(params: PaymentCheckParams): Promise<PaymentCheckResult>;

  /** 充值完成后上报，更新累计消费金额 */
  reportPayment(params: PaymentReportParams): Promise<void>;

  /** 动态更新策略（不重启服务） */
  updatePolicy(policy: Partial<AntiAddictionPolicy>): void;

  /** 强制踢出指定玩家（供管理后台使用） */
  forceKick(playerId: string, reason: string): Promise<void>;
}

interface PlayerConnectParams {
  playerId: string;        // 游戏内玩家唯一标识
  sessionId: string;       // WebSocket 会话 ID
  realNameToken?: string;  // 客户端上报的实名凭证（如果有）
  clientIp: string;        // 用于风控
  deviceId?: string;       // 设备指纹
  timestamp: number;       // 服务器收到连接的时间戳
}

interface ConnectResult {
  allowed: boolean;
  /** 是否已通过实名认证 */
  realNameVerified: boolean;
  /** 玩家年龄区间（仅用于服务端策略判断，不返回给客户端） */
  ageGroup: 'adult' | 'minor' | 'unknown';
  /** 若不允许连接，给出原因 */
  denyReason?: 'NOT_VERIFIED' | 'CURFEW' | 'DAILY_LIMIT_EXCEEDED' | 'WEEKLY_LIMIT_EXCEEDED';
  /** 剩余可玩时长（秒），-1 表示无限制 */
  remainingSeconds: number;
  /** 建议客户端展示的提示（可选） */
  clientMessage?: string;
}
```

`onPlayerConnect` 是整个流程的入口，内部依次执行：实名状态查询（优先读 Redis 缓存，未命中则调用实名服务）→ 年龄区间判定 → 宵禁时段检查 → 当日/当周累计时长检查。

`onHeartbeat` 是维持精确时长统计的关键。游戏服务器每次收到客户端心跳时调用此方法，模块在 Redis 中原子性地累加时长并返回剩余时间，同时判断是否需要触发下线通知。

### 3. 事件回调接口

模块通过事件回调通知游戏服务器执行具体动作，这样模块本身不直接操作 WebSocket 连接，保持解耦：

```typescript
interface AntiAddictionEventHandlers {
  /** 需要在指定时间后强制断开玩家连接 */
  onForceDisconnect: (
    sessionId: string,
    reason: string,
    gracePeriodMs: number
  ) => Promise<void>;

  /** 通知客户端即将超时（如剩余5分钟时） */
  onTimeWarning: (
    sessionId: string,
    remainingSeconds: number
  ) => Promise<void>;

  /** 实名认证结果回调（异步） */
  onRealNameResult: (
    playerId: string,
    result: RealNameResult
  ) => Promise<void>;
}
```

这种事件驱动设计意味着：模块只做合规判断和时长计算，具体的连接断开、消息推送由游戏服务器通过回调来执行。防沉迷模块不需要知道 WebSocket 库是 `ws` 还是 `socket.io`，只依赖抽象的 `sessionId`。

### 4. 管理/运营接口

```typescript
interface AntiAddictionAdmin {
  /** 查询玩家当前防沉迷状态 */
  getPlayerStatus(playerId: string): Promise<PlayerAntiAddictionStatus>;

  /** 手动解除某个玩家的时长限制（需审计） */
  grantExemption(playerId: string, durationMinutes: number, operator: string): Promise<void>;

  /** 导出合规审计日志 */
  exportAuditLogs(startTime: number, endTime: number): Promise<AuditLog[]>;
}

interface PlayerAntiAddictionStatus {
  playerId: string;
  realNameVerified: boolean;
  ageGroup: 'adult' | 'minor' | 'unknown';
  todayPlayedSeconds: number;
  weekPlayedSeconds: number;
  currentSessionSeconds: number;
  remainingTodaySeconds: number;
  isInCurfew: boolean;
  lastHeartbeatAt: number;
}
```


## 二、配置结构设计

配置分为**策略配置**和**运行时配置**两层。策略配置定义“规则是什么”，运行时配置定义“模块怎么运行”。

### 1. 策略配置（防沉迷规则）

```typescript
interface AntiAddictionPolicy {
  /** 策略版本号，用于灰度追踪 */
  version: string;
  /** 策略生效时间范围 */
  effectiveFrom: string;
  effectiveTo?: string;

  /** 宵禁时段：每周几 + 时间段 */
  curfew: {
    /** 允许游戏的星期（1=周一 ... 7=周日），默认 [5,6,7] */
    allowedDays: number[];
    /** 允许游戏的时间段（24小时制，本地时区） */
    allowedTimeRanges: Array<{ start: string; end: string }>;
    /** 时区，默认 Asia/Shanghai */
    timezone: string;
  };

  /** 时长限制（按年龄区间） */
  timeLimits: Array<{
    ageGroup: 'minor' | 'adult';
    /** 每日最大时长（分钟），-1 为无限制 */
    dailyMinutes: number;
    /** 每周最大时长（分钟），-1 为无限制 */
    weeklyMinutes: number;
    /** 单次连续在线最大时长（分钟），超时需休息 */
    sessionMinutes?: number;
    /** 超时后的强制休息时长（分钟） */
    cooldownMinutes?: number;
  }>;

  /** 充值限制 */
  paymentLimits: Array<{
    ageRange: { min: number; max: number };
    /** 单笔限额（分） */
    singleLimit: number;
    /** 月度累计限额（分） */
    monthlyLimit: number;
  }>;

  /** 心跳上报间隔（秒），服务端据此判断会话是否活跃 */
  heartbeatIntervalSeconds: number;

  /** 剩余时长不足多少秒时触发警告 */
  warningThresholdSeconds: number;

  /** 绕过名单（如 GM 账号） */
  bypassRoles?: string[];
}
```

策略配置建议通过外部配置中心（Consul、Nacos 或简单的 JSON 文件）动态加载，避免硬编码。策略变更时通过 `updatePolicy` 热更新，无需重启服务。

### 2. 运行时配置

```typescript
interface AntiAddictionRuntimeConfig {
  /** 模块运行模式 */
  mode: 'enforce' | 'monitor' | 'disabled';
  // enforce: 强制执行限制
  // monitor: 只记录不拦截（用于灰度阶段）
  // disabled: 完全关闭

  /** 实名核验缓存 TTL（秒），默认 604800（7天） */
  realNameCacheTtlSeconds: number;

  /** Redis 中时长数据的 TTL（秒），默认 86400 * 8（覆盖一周） */
  playtimeTtlSeconds: number;

  /** 心跳失联判定：超过此时间未收到心跳则认为玩家离线 */
  heartbeatTimeoutSeconds: number;
  // 默认 heartbeatIntervalSeconds * 2.5

  /** 是否启用支付限制 */
  paymentLimitEnabled: boolean;

  /** 是否启用强制下线 */
  forceDisconnectEnabled: boolean;

  /** 并发核验限流 */
  realNameVerifyConcurrency: number;
}
```


## 三、与 WebSocket 游戏服务器的集成要点

### 1. 连接生命周期钩子

游戏服务器需要在 WebSocket 连接的各阶段调用防沉迷模块：

```
客户端 WebSocket 连接
  → 服务器 onConnection
    → antiAddiction.onPlayerConnect()   // 判断是否允许连接
      ├─ allowed=false → 发送拒绝消息 + 关闭连接
      └─ allowed=true  → 进入游戏
  → 客户端心跳 → 服务器 onHeartbeat
    → antiAddiction.onHeartbeat()       // 更新时长 + 检查限制
      ├─ remaining ≤ 0 → 触发 onForceDisconnect 回调
      └─ remaining ≤ warning → 触发 onTimeWarning 回调
  → 连接断开 → antiAddiction.onPlayerDisconnect()
```

### 2. 心跳作为时长计量单位

WebSocket 长连接天然适合做心跳计时。建议游戏服务器在现有心跳机制中集成防沉迷检查：客户端每 N 秒发送一次心跳，服务器收到后调用 `onHeartbeat`，模块在 Redis 中累加实际间隔时间。如果客户端超过 `heartbeatTimeoutSeconds` 未发送心跳，视为离线，停止计时。这种方式比纯服务端定时器更精确——它反映的是客户端实际在线状态。

### 3. 强制下线的 graceful 处理

当模块判断玩家时长耗尽时，不应直接 `socket.close()`，而应：

1. 先通过 WebSocket 发送 `anti_addiction_force_logout` 消息给客户端，附带原因和剩余时间（通常为 0）。
2. 等待短暂 grace period（如 3 秒）让客户端保存进度。
3. 调用 `onForceDisconnect` 回调，由游戏服务器执行实际的断开操作。

如果模块与游戏服务器在同一进程内，回调可以直接操作 socket；如果跨进程，可通过内部消息总线（如 Redis Pub/Sub）通知 WebSocket 网关。

### 4. 多节点部署的会话一致性

在分布式游戏服务器中，同一玩家的连接可能落在不同节点。建议：

- **会话状态**统一存储在 Redis 中，以 `playerId` 为 key，包含 `sessionId`、`nodeId`、`lastHeartbeatAt`、`todayPlayedSeconds` 等字段。
- 使用 Redis 的 `INCRBY` 和 `EXPIRE` 命令原子性地累加时长，避免并发读写问题。
- 如果玩家在新节点重连，先从 Redis 加载其累计时长，再继续计时。旧节点的会话记录通过 TTL 自动过期。


## 四、关键实现注意事项

### 1. 合规判断不可绕过

所有防沉迷决策（是否允许连接、是否超时、是否允许充值）必须在服务端完成。客户端上报的任何“剩余时长”或“已通过实名”信息都不可信，服务端只接受客户端的实名凭证（token），由服务端向实名服务验证。

### 2. 实名信息的存储与隐私

实名核验结果（身份证号哈希、年龄区间）存储时应对身份证号做单向哈希，仅保留年龄区间用于策略判断。不要在日志中输出完整身份证号。核验结果缓存 7 天可减少对实名服务的重复调用。

### 3. 灰度与监控模式

新策略上线时，先以 `mode: 'monitor'` 运行一段时间，记录“如果强制执行会拦截多少玩家”，观察误判率。确认策略合理后再切换为 `enforce`。同时通过 audit log 记录所有拦截事件，便于事后追溯和监管上报。

### 4. 游客账号的处理

未实名或游客账号应按照最严格的策略处理：禁止进入游戏或限制极短时长。可以在 `onPlayerConnect` 中返回 `denyReason: 'NOT_VERIFIED'`，由游戏服务器引导玩家完成实名认证后再重连。