/**
 * 防沉迷模块对外类型定义。
 *
 * 与设计文档《TypeScript 防沉迷模块设计：接口与配置方案》保持一致；
 * 文档未覆盖但实现必需的字段，统一用注释标注「扩展」。
 */

/* ------------------------------------------------------------------ *
 * 基础枚举
 * ------------------------------------------------------------------ */

/** 环境标识 */
export type Env = 'production' | 'staging' | 'development';

/**
 * 年龄区间。**仅用于服务端策略判断，不允许返回给客户端**。
 * unknown 表示无法判定，策略层按最严格方式处理（视同 minor）。
 */
export type AgeGroup = 'adult' | 'minor' | 'unknown';

/** 模块运行模式 */
export type ModuleMode =
  /** 强制执行限制 */
  | 'enforce'
  /** 只记录不拦截（灰度阶段） */
  | 'monitor'
  /** 完全关闭 */
  | 'disabled';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** 拒绝连接 / 强制下线的原因 */
export type DenyReason =
  | 'NOT_VERIFIED'
  | 'CURFEW'
  | 'DAILY_LIMIT_EXCEEDED'
  | 'WEEKLY_LIMIT_EXCEEDED'
  // ↓ 以下为扩展原因（文档 denyReason 联合类型之外的补充）
  | 'SESSION_LIMIT_EXCEEDED'
  | 'COOLDOWN_ACTIVE'
  | 'FORCE_KICKED'
  | 'MODULE_DISABLED'
  | 'SESSION_NOT_FOUND'
  // 存储/内部异常：连接阶段 fail-closed 时使用
  | 'STORE_UNAVAILABLE'
  | 'INTERNAL_ERROR';

/** 拒绝充值的原因（扩展：文档未定义具体联合类型） */
export type PaymentDenyReason =
  | 'NOT_VERIFIED'
  | 'SINGLE_LIMIT_EXCEEDED'
  | 'MONTHLY_LIMIT_EXCEEDED';

/* ------------------------------------------------------------------ *
 * 通用工具类型
 * ------------------------------------------------------------------ */

/** 深可选，用于策略热更新的增量入参 */
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends (infer U)[]
    ? U[]
    : T[K] extends object | undefined
      ? DeepPartial<NonNullable<T[K]>>
      : T[K];
};

/* ------------------------------------------------------------------ *
 * 策略配置（规则是什么）
 * ------------------------------------------------------------------ */

export interface CurfewRange {
  /** 24 小时制，如 '20:00' */
  start: string;
  /**
   * 24 小时制，如 '21:00'。
   *  - end > start：同一天内的时段；
   *  - end < start：跨天时段（如 22:00-02:00）；
   *  - end === start：全天开放（00:00-24:00）。
   */
  end: string;
}

/**
 * 日历区间（扩展）：用于描述一段连续的日期，如国庆 10-01 ~ 10-08。
 * 日期一律按 `curfew.timezone` 解析。
 */
export interface CalendarRange {
  /** 起始日期，YYYY-MM-DD（含） */
  from: string;
  /** 结束日期，YYYY-MM-DD（含）；缺省表示只有 from 这一天 */
  to?: string;
  /** 备注名，如 '国庆节'、'春节调休补班' */
  name?: string;
}

/** 法定节假日（扩展）：这些日期视为「可玩日」 */
export interface HolidayRule extends CalendarRange {
  /**
   * 该假期内的可玩时段，缺省沿用 `curfew.allowedTimeRanges`。
   * 例如春节想多开一段，可写成 `[{ start: '19:00', end: '21:00' }]`。
   */
  timeRanges?: CurfewRange[];
}

export interface CurfewPolicy {
  /** 允许游戏的星期（1=周一 ... 7=周日），默认 [5, 6, 7] */
  allowedDays: number[];
  /** 允许游戏的时间段（24 小时制，策略时区） */
  allowedTimeRanges: CurfewRange[];
  /** 时区，默认 Asia/Shanghai */
  timezone: string;
  /**
   * 扩展：法定节假日日历 —— 这些日期即使不是周五/六/日也可玩（沿用时段规则）。
   * 国务院每年发布次年放假安排，建议放配置中心，通过 `updatePolicy()` 热更新。
   */
  holidays?: HolidayRule[];
  /**
   * 扩展：调休补班日日历 —— 这些日期即使是周六/周日也不可玩（优先级最高，fail-closed）。
   * 同一日期不允许同时出现在 holidays 与 adjustedWorkdays 中（配置校验会拒绝）。
   */
  adjustedWorkdays?: CalendarRange[];
}

export interface TimeLimitRule {
  ageGroup: 'minor' | 'adult';
  /** 每日最大时长（分钟），-1 为无限制 */
  dailyMinutes: number;
  /** 每周最大时长（分钟），-1 为无限制 */
  weeklyMinutes: number;
  /** 单次连续在线最大时长（分钟），超时需休息；不配置表示不限制 */
  sessionMinutes?: number;
  /** 超时后的强制休息时长（分钟） */
  cooldownMinutes?: number;
}

export interface PaymentLimitRule {
  ageRange: { min: number; max: number };
  /** 单笔限额（分），-1 为无限制 */
  singleLimit: number;
  /** 月度累计限额（分），-1 为无限制 */
  monthlyLimit: number;
}

export interface AntiAddictionPolicy {
  /** 策略版本号，用于灰度追踪 */
  version: string;
  /** 策略生效时间范围（ISO 8601 字符串） */
  effectiveFrom: string;
  effectiveTo?: string;

  /** 宵禁时段：每周几 + 时间段 */
  curfew: CurfewPolicy;

  /** 时长限制（按年龄区间） */
  timeLimits: TimeLimitRule[];

  /** 充值限制 */
  paymentLimits: PaymentLimitRule[];

  /** 心跳上报间隔（秒），服务端据此判断会话是否活跃 */
  heartbeatIntervalSeconds: number;

  /** 剩余时长不足多少秒时触发警告 */
  warningThresholdSeconds: number;

  /** 绕过名单（如 GM 账号） */
  bypassRoles?: string[];

  /**
   * 扩展：成年年龄阈值（周岁），默认 18。
   * 实名结果只给出出生日期/年龄时，用它划分 minor / adult。
   */
  ageOfMajority?: number;
}

/* ------------------------------------------------------------------ *
 * 运行时配置（模块怎么运行）
 * ------------------------------------------------------------------ */

/** 未实名/无法判定年龄时的处理策略（扩展） */
export type UnverifiedPolicy =
  /** 直接拒绝进入游戏（默认，最严格） */
  | 'deny'
  /** 允许进入，但按未成年策略限制 */
  | 'minor';

export interface AntiAddictionRuntimeConfig {
  /** 模块运行模式 */
  mode: ModuleMode;

  /**
   * 实名核验缓存 TTL（秒），默认 2592000（30 天）。
   * 仅影响「多久向实名服务重新核验一次」，不影响判定本身；
   * 缩短会成倍增加第三方调用量与登录延迟，延长会让身份纠正/撤销的传播变慢。
   */
  realNameCacheTtlSeconds: number;

  /** Redis 中时长数据的 TTL（秒），默认 86400 * 8（覆盖一周） */
  playtimeTtlSeconds: number;

  /** 心跳失联判定：超过此时间未收到心跳则认为玩家离线。默认 heartbeatIntervalSeconds * 2.5 */
  heartbeatTimeoutSeconds: number;

  /** 是否启用支付限制 */
  paymentLimitEnabled: boolean;

  /** 是否启用强制下线 */
  forceDisconnectEnabled: boolean;

  /** 并发核验限流 */
  realNameVerifyConcurrency: number;

  /** 扩展：未实名/无法判定年龄时的处理策略，默认 'deny' */
  unverifiedPolicy: UnverifiedPolicy;

  /** 扩展：devMode 下实名结果缺失时假定的年龄区间，默认 'adult' */
  devFallbackAgeGroup: 'adult' | 'minor';

  /** 扩展：强制下线的宽限期（毫秒），默认 3000，用于客户端保存进度 */
  forceDisconnectGraceMs: number;

  /** 扩展：会话记录 TTL（秒），默认 86400 */
  sessionTtlSeconds: number;

  /** 扩展：实名结果 pending 状态的缓存 TTL（秒），默认 300，避免重复请求认证服务 */
  realNamePendingTtlSeconds: number;

  /** 月度累计消费数据 TTL（整数秒），至少 31 天，默认 40 天；订单去重记录不自动过期 */
  paymentMonthTtlSeconds: number;

  /** 扩展：审计日志 TTL（秒），默认 180 天（监管留痕） */
  auditTtlSeconds: number;

  /** 扩展：审计日志最大保留条数（内存/Redis 裁剪），默认 50000 */
  maxAuditEvents: number;
}

/* ------------------------------------------------------------------ *
 * 日志与审计
 * ------------------------------------------------------------------ */

export type AuditEventType =
  | 'connect'
  | 'connect_denied'
  | 'session_replaced'
  | 'heartbeat_gap'
  | 'time_warning'
  | 'force_disconnect'
  | 'heartbeat_anomaly'
  | 'disconnect'
  | 'real_name_result'
  | 'real_name_request'
  | 'payment_check'
  | 'payment_denied'
  | 'payment_reported'
  | 'policy_updated'
  | 'exemption_granted'
  | 'force_kick'
  | 'cooldown_started'
  | 'module_disabled';

export interface AuditEvent {
  /** 扩展：事件唯一 ID */
  id: string;
  type: AuditEventType;
  timestamp: number;
  env: Env;
  /** 扩展：处理该事件的节点 ID（分布式排查用） */
  nodeId: string;
  /** 扩展：命中的策略版本 */
  policyVersion: string;
  /** 扩展：当时的运行模式 */
  mode: ModuleMode;
  /** 扩展：本次判定是否真的执行了拦截动作（monitor 模式下为 false） */
  enforcement: boolean;
  userId?: number;
  sessionId?: string;
  ageGroup?: AgeGroup;
  reason?: string;
  operator?: string;
  /** 结构化细节。**禁止写入身份证号等敏感原文** */
  detail?: Record<string, unknown>;
}

export type AuditLog = AuditEvent;

/* ------------------------------------------------------------------ *
 * 核心业务入参 / 出参
 * ------------------------------------------------------------------ */

export interface UserConnectParams {
  /** 数字用户 ID（正整数，且在 JS 安全整数范围内） */
  userId: number;
  /** WebSocket 会话 ID */
  sessionId: string;
  /** 客户端上报的实名凭证（如果有）。服务端只接受凭证，由服务端向实名服务验证 */
  realNameToken?: string;
  /** 用于风控 */
  clientIp: string;
  /** 设备指纹 */
  deviceId?: string;
  /** 服务器收到连接的时间戳（毫秒）。缺省时取模块时钟（扩展） */
  timestamp?: number;
  /** 玩家角色（用于 bypassRoles 白名单判定）（扩展） */
  roles?: string[];
  /** 扩展：当前连接所在节点 ID，用于分布式会话一致性排查 */
  nodeId?: string;
}

export interface ConnectResult {
  allowed: boolean;
  /** 是否已通过实名认证 */
  realNameVerified: boolean;
  /** 玩家年龄区间（仅用于服务端策略判断，不返回给客户端） */
  ageGroup: AgeGroup;
  /** 若不允许连接，给出原因 */
  denyReason?: DenyReason;
  /** 剩余可玩时长（秒），-1 表示无限制 */
  remainingSeconds: number;
  /** 建议客户端展示的提示（可选） */
  clientMessage?: string;
  /** 扩展：monitor 模式下 allowed 恒为 true，此处标记本次判定本来会被拦截 */
  monitorOnly?: boolean;
  /** 扩展：本日/本周已玩时长，便于网关侧展示与排查 */
  todayPlayedSeconds?: number;
  weekPlayedSeconds?: number;
  /** 扩展：宵禁中，距下次可玩时间的秒数（仅玩家提示用） */
  secondsUntilNextWindow?: number;
}

/** HTTP 等短连接场景的只读准入检查参数，不创建游戏会话。 */
export interface PlayEligibilityCheckParams {
  userId: number;
  /** 缺省时使用模块时钟。 */
  timestamp?: number;
  /** GM 等白名单角色，语义与 onPlayerConnect 一致。 */
  roles?: string[];
}

/** 当前时刻是否允许进入游戏；结果只代表查询时刻，不预留游戏时长。 */
export interface PlayEligibilityResult extends ConnectResult {
  todayPlayedSeconds: number;
  weekPlayedSeconds: number;
  isInCurfew: boolean;
}

export interface HeartbeatParams {
  userId: number;
  sessionId: string;
  /** 服务器收到心跳的时间戳（毫秒）。缺省时取模块时钟（扩展） */
  timestamp?: number;
  /**
   * 扩展：客户端自报的剩余时长（秒）。
   * **服务端不信任该值**，仅用于监控比对（写入审计 heartbeat_anomaly）。
   */
  clientReportedRemainingSeconds?: number;
}

export interface HeartbeatResult {
  /** 当前会话是否仍可继续（enforce 模式下的最终结论） */
  allowed: boolean;
  /** 扩展：会话记录是否存在且 sessionId 匹配 */
  sessionActive: boolean;
  /** 本次心跳建议游戏服务器执行的动作 */
  action: 'none' | 'warn' | 'force_disconnect';
  /** 剩余可玩时长（秒），-1 表示无限制 */
  remainingSeconds: number;
  todayPlayedSeconds: number;
  weekPlayedSeconds: number;
  currentSessionSeconds: number;
  ageGroup: AgeGroup;
  realNameVerified: boolean;
  isInCurfew: boolean;
  denyReason?: DenyReason;
  clientMessage?: string;
  /** 建议客户端下次心跳间隔（秒） */
  nextHeartbeatIntervalSeconds: number;
  /** 扩展：强制下线的时间点（action = force_disconnect 时给出） */
  forceDisconnectAt?: number;
  /** 扩展：monitor 模式下标记「本应拦截」 */
  monitorOnly?: boolean;
  /** 扩展：客户端自报剩余时长与服务端的差值（秒），仅监控 */
  clientDriftSeconds?: number;
}

export interface DisconnectParams {
  userId: number;
  sessionId: string;
  /** 服务器收到断开的时间戳（毫秒）。缺省时取模块时钟（扩展） */
  timestamp?: number;
  /** 断开原因（如 client_close / network_error / force_logout） */
  reason?: string;
}

export interface PaymentCheckParams {
  userId: number;
  /** 本次充值金额（分） */
  amount: number;
  orderId?: string;
  /** 缺省时取模块时钟（扩展） */
  timestamp?: number;
}

export interface PaymentReportParams {
  userId: number;
  /** 本次充值金额（分） */
  amount: number;
  /** 同一用户内唯一的支付订单号，成功回调重试必须复用 */
  orderId: string;
  /** 游戏服订单创建时间（毫秒），检查与记账使用同一值，重试时保持不变 */
  timestamp: number;
}

export interface PaymentCheckResult {
  allowed: boolean;
  /** 不允许时的原因 */
  reason?: PaymentDenyReason;
  ageGroup: AgeGroup;
  /** 扩展：命中的年龄段（实名结果可推导出年龄时给出） */
  age?: number;
  /** 命中的单笔限额（分），-1 为无限制 */
  singleLimit: number;
  /** 命中的月度累计限额（分），-1 为无限制 */
  monthlyLimit: number;
  /** 本月已累计消费（分） */
  monthSpent: number;
  /** 本月剩余额度（分），-1 为无限制 */
  remainingMonthlyQuota: number;
  /** 建议客户端展示的提示 */
  clientMessage?: string;
  /** 扩展：monitor 模式下标记「本应拦截」 */
  monitorOnly?: boolean;
}

/* ------------------------------------------------------------------ *
 * 实名认证（当前版本不实现真实核验，仅保留接口）
 * ------------------------------------------------------------------ */

/** 实名认证状态 */
export type RealNameStatus =
  /** 已通过认证 */
  | 'verified'
  /** 认证失败（信息不匹配 / 被风控拒绝） */
  | 'rejected'
  /** 已受理但结果未回（异步认证流程中） */
  | 'pending';

/**
 * 实名认证结果。
 *
 * 该结构是模块**唯一的实名信息入口**：外部认证系统（或游戏服务器）拿到结果后
 * 通过 `module.submitRealNameResult(result)` 回填，模块据此计算年龄区间并落缓存。
 *
 * 隐私约束：身份证号原文只做单向哈希，**不落库、不入日志**；
 * 出生日期与年龄区间可用于策略判断，其中年龄区间会被缓存。
 */
export interface RealNameResult {
  userId: number;
  status: RealNameStatus;
  /** 扩展：认证渠道标识（如 'eid' / 'third-party-xxx'），仅留痕用 */
  provider?: string;
  /** 扩展：认证请求 ID / 流水号，便于对账 */
  requestId?: string;

  /** 姓名原文（可选，模块不做任何持久化） */
  realName?: string;
  /** 身份证号原文（可选，模块仅计算哈希后立即丢弃） */
  idCardNumber?: string;
  /** 出生日期，格式 YYYY-MM-DD */
  birthDate?: string;
  /** 认证方直接给出的年龄（周岁）；与 birthDate 同时存在时以 age 为准 */
  age?: number;

  /** 认证完成时间戳（毫秒），缺省取模块时钟 */
  verifiedAt?: number;
  /** 扩展：客户端上报凭证的摘要（用于缓存命中判断，不存原文） */
  tokenDigest?: string;
  /** 扩展：失败/待定原因（如 'NOT_FOUND'、'ID_CARD_MISMATCH'） */
  reason?: string;
}

/** submitRealNameResult 的回执 */
export interface RealNameResultAck {
  /** 结果是否被接受（userId/status 非法时为 false） */
  accepted: boolean;
  /** userId 合法时给出；userId 本身非法时缺省 */
  userId?: number;
  /** 落库后的状态 */
  status: RealNameStatus;
  /** 计算出的年龄区间；无法判定为 'unknown' */
  ageGroup: AgeGroup;
  /** 扩展：可推导出的年龄（周岁） */
  age?: number;
  /** 扩展：是否被视为已实名 */
  realNameVerified: boolean;
  /** 扩展：缓存过期时间戳（毫秒）；0 表示未缓存 */
  cachedUntil: number;
  /** 扩展：被拒绝时的原因 */
  reason?: string;
}

/** 供游戏服务器查询实名状态的视图（扩展，不含身份证号） */
export interface RealNameStatusView {
  userId: number;
  status: RealNameStatus | 'none';
  ageGroup: AgeGroup;
  age?: number;
  /** 扩展：姓名脱敏后的展示串，如 '张*'；未提供时为 undefined */
  maskedRealName?: string;
  verifiedAt?: number;
  /** 扩展：身份证号哈希（前 16 位，用于排查，不可逆） */
  idCardHashPrefix?: string;
  provider?: string;
  cached: boolean;
  expiresAt?: number;
}

/* ------------------------------------------------------------------ *
 * 事件回调（模块 → 游戏服务器）
 * ------------------------------------------------------------------ */

export interface AntiAddictionEventHandlers {
  /** 需要在指定时间后强制断开玩家连接 */
  onForceDisconnect: (
    sessionId: string,
    reason: string,
    gracePeriodMs: number
  ) => Promise<void>;

  /** 通知客户端即将超时（如剩余 5 分钟时） */
  onTimeWarning: (
    sessionId: string,
    remainingSeconds: number
  ) => Promise<void>;

  /** 实名认证结果回调（异步） */
  onRealNameResult: (
    userId: number,
    result: RealNameResult
  ) => Promise<void>;
}

export type PartialEventHandlers = Partial<AntiAddictionEventHandlers>;

/* ------------------------------------------------------------------ *
 * 管理 / 运营接口
 * ------------------------------------------------------------------ */

export interface UserAntiAddictionStatus {
  userId: number;
  realNameVerified: boolean;
  ageGroup: AgeGroup;
  todayPlayedSeconds: number;
  weekPlayedSeconds: number;
  currentSessionSeconds: number;
  remainingTodaySeconds: number;
  isInCurfew: boolean;
  lastHeartbeatAt: number;
  /** 扩展：会话 ID（无会话时为 undefined） */
  sessionId?: string;
  /** 扩展：本次会话开始时间 */
  sessionStartedAt?: number;
  /** 扩展：本周剩余时长（秒），-1 无限制 */
  remainingWeekSeconds?: number;
  /** 扩展：综合剩余时长（秒），-1 无限制 */
  remainingSeconds?: number;
  /** 扩展：生效中的时长豁免到期时间 */
  exemptionUntil?: number;
  /** 扩展：强制休息冷却到期时间 */
  cooldownUntil?: number;
  /** 扩展：当前命中的策略版本 */
  policyVersion: string;
  /** 扩展：当前运行模式 */
  mode: ModuleMode;
}

export interface AntiAddictionAdmin {
  /** 查询玩家当前防沉迷状态 */
  getPlayerStatus(userId: number): Promise<UserAntiAddictionStatus>;

  /** 手动解除某个玩家的时长限制（需审计） */
  grantExemption(
    userId: number,
    durationMinutes: number,
    operator: string
  ): Promise<void>;

  /** 导出合规审计日志 */
  exportAuditLogs(startTime: number, endTime: number): Promise<AuditLog[]>;
}

/* ------------------------------------------------------------------ *
 * Redis / 日志配置
 * ------------------------------------------------------------------ */

export interface RedisConfig {
  host: string;
  port: number;
  password?: string;
  db?: number;
  keyPrefix?: string;
  /** 扩展：是否使用 TLS */
  tls?: boolean;
  /** 扩展：键默认 TTL 之外的重连等参数由使用方自行注入 client 时控制 */
  client?: RedisLikeClient;
}

/**
 * Redis 客户端最小鸭子类型（扩展）。
 * 只声明模块真正用到的命令，便于：
 *  1) 直接注入已有 ioredis / node-redis 客户端；
 *  2) 单元测试用内存假实现替换。
 */
export interface RedisLikeClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...rest: unknown[]): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  incrby(key: string, increment: number): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  eval(
    script: string,
    numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown>;
  zadd(key: string, score: number, member: string): Promise<unknown>;
  zrangebyscore(
    key: string,
    min: string | number,
    max: string | number,
    limitFlag?: string,
    offset?: number,
    count?: number
  ): Promise<string[]>;
  zremrangebyscore(key: string, min: string | number, max: string | number): Promise<unknown>;
  zremrangebyrank(key: string, start: number, stop: number): Promise<unknown>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface LoggerConfig {
  level: LogLevel;
  /**
   * 审计事件回调。模块内所有合规相关动作都会回调该方法，
   * 使用方可在此接 ELK / Kafka / 监管上报通道。
   */
  onAudit?: (event: AuditEvent) => void;
}

/* ------------------------------------------------------------------ *
 * 模块初始化配置
 * ------------------------------------------------------------------ */

/**
 * 会话/时长/审计的持久化存储抽象（扩展）。
 * 不传时由模块根据 `redis` 自动创建 `RedisStore`；
 * 开发/测试环境可传 `MemoryStore`。
 */
export interface AntiAddictionStore {
  init?(): Promise<void>;
  close?(): Promise<void>;

  getRealName(userId: number): Promise<StoredRealNameRecord | null>;
  setRealName(
    userId: number,
    record: StoredRealNameRecord,
    ttlSeconds: number
  ): Promise<void>;
  deleteRealName(userId: number): Promise<void>;

  getSession(userId: number): Promise<StoredSessionState | null>;
  setSession(
    userId: number,
    session: StoredSessionState,
    ttlSeconds: number
  ): Promise<void>;
  deleteSession(userId: number): Promise<void>;

  /** 原子累加在线时长，返回累加后的当日/当周总量 */
  addPlaytime(
    userId: number,
    keys: PlaytimeKeys,
    deltaSeconds: number,
    ttlSeconds: number
  ): Promise<PlaytimeSnapshot>;
  getPlaytime(userId: number, keys: PlaytimeKeys): Promise<PlaytimeSnapshot>;

  /** 原子累计并按 userId + orderId 永久去重；相同订单的金额或月份不一致时必须拒绝 */
  addPayment(
    userId: number,
    monthKey: string,
    amountCents: number,
    ttlSeconds: number,
    orderId: string
  ): Promise<number>;
  getPayment(userId: number, monthKey: string): Promise<number>;

  getCooldown(userId: number): Promise<number | null>;
  setCooldown(userId: number, untilTs: number, ttlSeconds: number): Promise<void>;
  clearCooldown(userId: number): Promise<void>;

  getExemption(userId: number): Promise<StoredExemption | null>;
  setExemption(userId: number, record: StoredExemption): Promise<void>;
  clearExemption(userId: number): Promise<void>;

  appendAudit(event: AuditEvent, ttlSeconds: number, maxEvents: number): Promise<void>;
  queryAudit(startTime: number, endTime: number, limit?: number): Promise<AuditLog[]>;
}

export interface PlaytimeKeys {
  /** 本地时区日期键，形如 '2025-05-02' */
  dayKey: string;
  /** 本地时区 ISO 周键，形如 '2025-W18' */
  weekKey: string;
}

export interface PlaytimeSnapshot {
  todaySeconds: number;
  weekSeconds: number;
}

/** 存储中的实名记录：只留哈希与年龄区间，不留原文 */
export interface StoredRealNameRecord {
  userId: number;
  status: RealNameStatus;
  ageGroup: AgeGroup;
  /** 可推导出的年龄（周岁） */
  age?: number;
  /** 出生日期 YYYY-MM-DD（策略判断与审计可用） */
  birthDate?: string;
  /** sha256(salt + idCardNumber)，单向哈希 */
  idCardHash?: string;
  /** 姓名脱敏串，如 '张*' */
  maskedRealName?: string;
  provider?: string;
  requestId?: string;
  reason?: string;
  tokenDigest?: string;
  verifiedAt: number;
  /** 记录写入时间 */
  updatedAt: number;
}

/** 永久身份仓储；缓存失效不改变实名认证事实。 */
export interface RealNameRepository {
  getRealName(userId: number, at: number): Promise<StoredRealNameRecord | null>;
}

/** 存储中的会话状态（多节点共享） */
export interface StoredSessionState {
  userId: number;
  sessionId: string;
  /** 处理该会话的节点 ID */
  nodeId: string;
  clientIp?: string;
  deviceId?: string;
  roles?: string[];
  startedAt: number;
  lastHeartbeatAt: number;
  /** 本会话累计在线秒数 */
  sessionSeconds: number;
  /** 会话活跃期间使用的日/周键，用于跨天重置 */
  dayKey: string;
  weekKey: string;
  /** 缓存：最近一次统计到的当日/当周时长 */
  todayPlayedSeconds: number;
  weekPlayedSeconds: number;
  ageGroup: AgeGroup;
  realNameVerified: boolean;
  /** 是否已下发过时长警告 */
  warned: boolean;
  /** 是否已下发过强制下线 */
  forceDisconnectIssued: boolean;
  inCurfew: boolean;
}

/** 时长豁免（管理后台手动解除限制，需审计） */
export interface StoredExemption {
  userId: number;
  /** 豁免到期时间戳（毫秒） */
  expiresAt: number;
  operator: string;
  reason?: string;
  grantedAt: number;
}

/* ------------------------------------------------------------------ *
 * 模块配置
 * ------------------------------------------------------------------ */

export interface AntiAddictionConfig {
  /** 环境标识 */
  env: Env;

  /**
   * 实名认证服务地址（公安部 eID / 第三方实名接口）。
   * **当前版本不实现真实核验，该字段仅保留**，接入时由 `realNameProvider` 使用。
   */
  realNameVerifyUrl?: string;
  /** 实名认证服务密钥。当前版本仅用作身份证号哈希盐值，**不发起网络请求** */
  realNameSecretKey?: string;

  /** 防沉迷策略（可远程拉取，也可本地兜底）。内部与默认策略深度合并 */
  policy: DeepPartial<AntiAddictionPolicy>;

  /** Redis 连接配置，用于会话与时长状态存储 */
  redis?: RedisConfig;

  /** 扩展：直接注入存储实现（测试/自定义后端）。与 redis 二选一，store 优先 */
  store?: AntiAddictionStore;
  realNameRepository?: RealNameRepository;

  /** 日志配置 */
  logger?: LoggerConfig;

  /** 是否启用开发模式（跳过真实实名核验，便于本地调试） */
  devMode?: boolean;

  /** 扩展：运行时配置增量覆盖 */
  runtime?: DeepPartial<AntiAddictionRuntimeConfig>;

  /** 扩展：事件回调，等价于后续调用 setEventHandlers */
  handlers?: PartialEventHandlers;

  /** 扩展：本节点 ID（默认取环境变量 AA_NODE_ID / HOSTNAME / 'local'） */
  nodeId?: string;

  /** 扩展：模块时钟，便于测试注入；默认 Date.now */
  clock?: () => number;

  /**
   * 扩展：实名认证提供方。
   * 默认使用 `UnimplementedRealNameProvider`——不做真实核验，
   * 只返回 pending 并产生审计事件，等外部通过 `submitRealNameResult` 回填结果。
   */
  realNameProvider?: RealNameProvider;

  /** 扩展：身份证号哈希盐值，缺省使用 realNameSecretKey，再缺省用固定内置盐 */
  idCardHashSalt?: string;
}

/* ------------------------------------------------------------------ *
 * 实名认证提供方扩展点（当前默认未实现）
 * ------------------------------------------------------------------ */

export interface RealNameVerifyRequest {
  userId: number;
  /** 客户端上报的凭证（服务端拿它去实名服务核验，客户端自报的"已实名"不可信） */
  token?: string;
  clientIp?: string;
  deviceId?: string;
  timestamp: number;
}

/**
 * 实名认证提供方接口。
 *
 * 当前版本**没有**任何实现会真正发起核验：
 *  - 默认 `UnimplementedRealNameProvider` 返回 `{ status: 'pending', reason: 'REAL_NAME_SERVICE_NOT_IMPLEMENTED' }`；
 *  - 后续接入公安部 eID / 第三方实名 HTTP 接口时，实现本接口并挂在 config.realNameProvider 即可，
 *    也可以用外部认证流程 + `module.submitRealNameResult()` 回填结果。
 */
export interface RealNameProvider {
  readonly name: string;
  /**
   * 用客户端凭证核验实名信息。
   * 返回 `verified` 时模块会缓存结果；返回 `pending` 表示结果异步回填。
   */
  verify(request: RealNameVerifyRequest): Promise<RealNameResult>;
}

/* ------------------------------------------------------------------ *
 * 模块主接口
 * ------------------------------------------------------------------ */

export interface AntiAddictionModule {
  /** 短连接只读判定：不创建会话、不累计时长，用于登录或 HTTP 状态查询。 */
  checkPlayEligibility(params: PlayEligibilityCheckParams): Promise<PlayEligibilityResult>;

  /** 玩家连接建立后调用，完成实名状态检查和防沉迷初始化 */
  onPlayerConnect(params: UserConnectParams): Promise<ConnectResult>;

  /** WebSocket 心跳时调用，更新在线时长并检查是否超限 */
  onHeartbeat(params: HeartbeatParams): Promise<HeartbeatResult>;

  /** 玩家断开连接时调用，结算本次会话时长 */
  onPlayerDisconnect(params: DisconnectParams): Promise<void>;

  /** 充值前只读检查，不预占额度；调用方须串行完成同一用户的检查、支付、上报 */
  checkPayment(params: PaymentCheckParams): Promise<PaymentCheckResult>;

  /** 充值成功后按订单幂等记账，不重新拒绝已发生的消费；必须携带游戏服订单创建时间 */
  reportPayment(params: PaymentReportParams): Promise<void>;

  /** 动态更新策略（不重启服务） */
  updatePolicy(policy: DeepPartial<AntiAddictionPolicy>): void;

  /** 强制踢出指定玩家（供管理后台使用） */
  forceKick(userId: number, reason: string): Promise<void>;

  /* ---------------- 扩展：运行与灰度控制 ---------------- */

  /**
   * 扩展：热更新运行时配置。
   * 用于 enforce ↔ monitor 灰度切换、调整心跳失联判定等，无需重启服务。
   */
  updateRuntimeConfig(patch: DeepPartial<AntiAddictionRuntimeConfig>): void;

  /** 扩展：等待存储层就绪（Redis 连接可用）。初始化后建议 await 一次 */
  ready(): Promise<void>;

  /* ---------------- 实名认证对外接口（当前版本唯一的实名入口） ---------------- */

  /**
   * **接收实名认证结果**。
   * 外部认证系统（或游戏服务器）拿到实名结果后调用本方法回填，
   * 模块会：计算年龄区间 → 落缓存（TTL realNameCacheTtlSeconds）→ 触发 `onRealNameResult` 回调。
   */
  submitRealNameResult(result: RealNameResult): Promise<RealNameResultAck>;

  /** 查询玩家实名状态（只读，可选带 token 触发异步核验） */
  getRealNameStatus(
    userId: number,
    options?: { token?: string; clientIp?: string; deviceId?: string }
  ): Promise<RealNameStatusView>;

  /** 清除实名缓存（如监管要求删除个人信息时使用） */
  clearRealNameCache(userId: number): Promise<void>;

  /* ---------------- 管理与运维 ---------------- */

  /** 管理/运营接口集合 */
  readonly admin: AntiAddictionAdmin;

  /** 注册 / 覆盖事件处理器（可多次调用，按字段合并） */
  setEventHandlers(handlers: PartialEventHandlers): void;

  /** 读取当前生效策略（深拷贝） */
  getPolicy(): AntiAddictionPolicy;

  /** 读取当前运行时配置（深拷贝） */
  getRuntimeConfig(): AntiAddictionRuntimeConfig;

  /** 释放资源（关闭 Redis 连接等） */
  close(): Promise<void>;
}
