/**
 * anti-addiction —— WebSocket 长连接游戏服务器防沉迷模块
 *
 * 快速开始：
 * ```ts
 * import { createAntiAddictionModule, MemoryStore } from 'anti-addiction';
 *
 * const antiAddiction = createAntiAddictionModule({
 *   env: 'production',
 *   realNameVerifyUrl: 'https://realname.example.com/verify', // 预留，当前不发起请求
 *   realNameSecretKey: process.env.REAL_NAME_SECRET!,
 *   policy: { version: '2025.01', effectiveFrom: '2025-01-01T00:00:00Z' },
 *   redis: { host: '127.0.0.1', port: 6379, keyPrefix: 'game:aa:' },
 *   logger: { level: 'info', onAudit: (event) => auditBus.push(event) },
 * });
 *
 * await antiAddiction.onPlayerConnect({ userId, sessionId, clientIp, timestamp: Date.now() });
 * ```
 *
 * 实名认证系统**当前未实现**：外部认证完成后调用
 * `antiAddiction.submitRealNameResult({ userId, status: 'verified', birthDate: '2010-05-20' })` 回填。
 */
export * from './types.js';
export { createAntiAddictionModule, AntiAddictionModuleImpl } from './module.js';
export {
  ConfigError,
  StoreError,
  InvalidArgumentError,
  AntiAddictionError,
  type AntiAddictionErrorCode,
} from './errors.js';
export { assertUserId, isValidUserId, MAX_SAFE_USER_ID } from './user-id.js';
export { Logger, sanitizeDetail, type LoggerOptions, type LoggerSink } from './logger.js';
export {
  DEFAULT_POLICY,
  DEFAULT_RUNTIME_CONFIG,
  buildPolicy,
  mergeDeep,
  validatePolicy,
  isPolicyEffective,
  resolveTimeLimits,
  resolvePaymentLimit,
  ageGroupOf,
  defaultHeartbeatTimeout,
  type ResolvedTimeLimits,
  type ResolvedPaymentLimit,
} from './policy.js';
export {
  normalizeConfig,
  validateRuntimeConfig,
  snapshotPolicy,
  snapshotRuntime,
  type InternalConfig,
} from './config.js';
export {
  getZonedParts,
  getCurfewStatus,
  compileCurfew,
  expandCalendarRange,
  isValidCalendarDate,
  dayKeyOf,
  weekKeyOf,
  monthKeyOf,
  parseHmToMinutes,
  ageFromBirthDate,
  formatDuration,
  MAX_CALENDAR_SPAN_DAYS,
  type CurfewStatus,
  type CurfewDayKind,
  type ZonedParts,
} from './time.js';
export { MemoryStore, RedisStore, createRedisClient, createStoreKeys } from './store/index.js';
export {
  UnimplementedRealNameProvider,
  StaticRealNameProvider,
  REAL_NAME_SERVICE_NOT_IMPLEMENTED,
} from './realname/provider.js';
export { Semaphore } from './realname/semaphore.js';
export {
  hashIdCard,
  digestToken,
  parseBirthDateFromIdCard,
  maskRealName,
} from './realname/identity.js';
