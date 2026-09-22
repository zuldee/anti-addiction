/**
 * 测试脚手架：可控时钟 + 内存存储 + 事件回调打点。
 */
import type {
  AntiAddictionConfig,
  AntiAddictionModule,
  AntiAddictionPolicy,
  AntiAddictionRuntimeConfig,
  AuditEvent,
  DeepPartial,
  Env,
  RealNameProvider,
} from '../types.js';
import { MemoryStore } from '../store/memory.js';
import { createAntiAddictionModule } from '../module.js';
import type { CurfewPolicy } from '../types.js';

/** 东八区固定偏移（Asia/Shanghai 无夏令时），便于写可读的时间断言 */
export function cst(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0
): number {
  const pad = (v: number) => (v < 10 ? `0${v}` : String(v));
  return Date.parse(
    `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}+08:00`
  );
}

/** 2025-05-02 是周五 */
export const FRIDAY_1200 = cst(2025, 5, 2, 12, 0, 0);
/** 周五 20:30 —— 未成年人允许时段内 */
export const FRIDAY_2030 = cst(2025, 5, 2, 20, 30, 0);
/** 周六 20:30 */
export const SATURDAY_2030 = cst(2025, 5, 3, 20, 30, 0);
/** 周一 20:30 */
export const MONDAY_2030 = cst(2025, 5, 5, 20, 30, 0);

/** 「全时段开放」宵禁配置：隔离测试时长逻辑，避免宵禁干扰（end === start 表示全天） */
export const ALL_DAY_CURFEW: CurfewPolicy = {
  allowedDays: [1, 2, 3, 4, 5, 6, 7],
  allowedTimeRanges: [{ start: '00:00', end: '00:00' }],
  timezone: 'Asia/Shanghai',
};

export interface HandlerCalls {
  forceDisconnect: Array<{ sessionId: string; reason: string; gracePeriodMs: number }>;
  timeWarning: Array<{ sessionId: string; remainingSeconds: number }>;
  realNameResult: Array<{ userId: number; status: string }>;
}

export interface Harness {
  module: AntiAddictionModule;
  /** 管理/运营接口（module.admin 的快捷方式） */
  admin: import('../types.js').AntiAddictionAdmin;
  store: MemoryStore;
  auditEvents: AuditEvent[];
  calls: HandlerCalls;
  now(): number;
  setTime(timestamp: number): void;
  advance(seconds: number): void;
  /** 便捷方法：按当前时间产生一个心跳 */
  heartbeat(
    userId: number,
    sessionId: string,
    extraSeconds?: number
  ): Promise<import('../types.js').HeartbeatResult>;
  connect(
    userId: number,
    sessionId: string,
    extra?: Partial<import('../types.js').UserConnectParams>
  ): Promise<import('../types.js').ConnectResult>;
  /** 便捷方法：已实名玩家 */
  submit(
    userId: number,
    result: Partial<import('../types.js').RealNameResult> & {
      status: import('../types.js').RealNameStatus;
    }
  ): Promise<import('../types.js').RealNameResultAck>;
}

export interface HarnessOptions {
  policy?: DeepPartial<AntiAddictionPolicy>;
  runtime?: DeepPartial<AntiAddictionRuntimeConfig>;
  env?: Env;
  devMode?: boolean;
  startTime?: number;
  handlers?: boolean;
  realNameProvider?: RealNameProvider;
  idCardHashSalt?: string;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  let now = options.startTime ?? FRIDAY_1200;
  const clock = () => now;
  const store = new MemoryStore({ clock });
  const auditEvents: AuditEvent[] = [];
  const calls: HandlerCalls = {
    forceDisconnect: [],
    timeWarning: [],
    realNameResult: [],
  };

  const config: AntiAddictionConfig = {
    env: options.env ?? 'development',
    policy: options.policy ?? {},
    store,
    clock,
    logger: { level: 'error', onAudit: (event) => auditEvents.push(event) },
  };
  if (options.runtime) config.runtime = options.runtime;
  if (options.devMode !== undefined) config.devMode = options.devMode;
  if (options.realNameProvider) config.realNameProvider = options.realNameProvider;
  if (options.idCardHashSalt) config.idCardHashSalt = options.idCardHashSalt;

  if (options.handlers !== false) {
    config.handlers = {
      onForceDisconnect: async (sessionId, reason, gracePeriodMs) => {
        calls.forceDisconnect.push({ sessionId, reason, gracePeriodMs });
      },
      onTimeWarning: async (sessionId, remainingSeconds) => {
        calls.timeWarning.push({ sessionId, remainingSeconds });
      },
      onRealNameResult: async (userId, result) => {
        calls.realNameResult.push({ userId, status: result.status });
      },
    };
  }

  const module = createAntiAddictionModule(config);

  return {
    module,
    admin: module.admin,
    store,
    auditEvents,
    calls,
    now: () => now,
    setTime: (timestamp) => {
      now = timestamp;
    },
    advance: (seconds) => {
      now += seconds * 1000;
    },
    async heartbeat(userId, sessionId, extraSeconds = 0) {
      if (extraSeconds > 0) now += extraSeconds * 1000;
      return module.onHeartbeat({ userId, sessionId, timestamp: now });
    },
    async connect(userId, sessionId, extra = {}) {
      return module.onPlayerConnect({
        userId,
        sessionId,
        clientIp: '10.0.0.1',
        timestamp: now,
        ...extra,
      });
    },
    async submit(userId, result) {
      return module.submitRealNameResult({ userId, ...result });
    },
  };
}

/** 成年人实名：1990-01-01 → 35 岁 */
export const ADULT_BIRTH_DATE = '1990-01-01';
/** 未成年人实名：2012-05-01 → 13 岁 */
export const MINOR_BIRTH_DATE = '2012-05-01';
/** 16 岁（合规的 16-17 岁充值档） */
export const TEEN_BIRTH_DATE = '2008-06-01';

export function findAudit(
  events: AuditEvent[],
  type: AuditEvent['type'],
  predicate?: (event: AuditEvent) => boolean
): AuditEvent | undefined {
  return events.find((event) => event.type === type && (predicate ? predicate(event) : true));
}

export function filterAudit(
  events: AuditEvent[],
  type: AuditEvent['type']
): AuditEvent[] {
  return events.filter((event) => event.type === type);
}
