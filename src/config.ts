/**
 * 配置归一化与校验。
 *
 * 输入是对外声明的 AntiAddictionConfig（允许部分字段），
 * 输出是模块内部使用的完整配置（InternalConfig）。
 */
import type {
  AntiAddictionConfig,
  AntiAddictionPolicy,
  AntiAddictionRuntimeConfig,
  AntiAddictionStore,
  DeepPartial,
  Env,
  PartialEventHandlers,
  RealNameProvider,
  RealNameRepository,
  RedisConfig,
} from './types.js';
import { ConfigError } from './errors.js';
import { Logger } from './logger.js';
import {
  DEFAULT_RUNTIME_CONFIG,
  buildPolicy,
  deepClone,
  defaultHeartbeatTimeout,
  mergeDeep,
} from './policy.js';
import { UnimplementedRealNameProvider } from './realname/provider.js';

const VALID_ENVS: Env[] = ['production', 'staging', 'development'];
const VALID_MODES = ['enforce', 'monitor', 'disabled'];

/** 身份证号哈希缺省盐值（仅用于降低彩虹表命中概率，不承担密钥职责） */
const FALLBACK_ID_CARD_SALT = 'anti-addiction::id-card::v1';

export interface InternalConfig {
  env: Env;
  devMode: boolean;
  nodeId: string;
  policy: AntiAddictionPolicy;
  runtime: AntiAddictionRuntimeConfig;
  /** 使用方显式指定过 heartbeatTimeoutSeconds，策略热更新时不覆盖 */
  heartbeatTimeoutExplicit: boolean;
  store?: AntiAddictionStore;
  realNameRepository?: RealNameRepository;
  redis?: RedisConfig;
  handlers: PartialEventHandlers;
  logger: Logger;
  clock: () => number;
  realNameProvider: RealNameProvider;
  idCardHashSalt: string;
  /** 预留：实名认证服务地址（当前不发起请求） */
  realNameVerifyUrl?: string;
}

function assertPositiveNumber(value: unknown, name: string, allowZero = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConfigError(`${name} 必须是数字，当前为 ${String(value)}`);
  }
  if (allowZero ? value < 0 : value <= 0) {
    throw new ConfigError(`${name} 必须${allowZero ? ' >= 0' : ' > 0'}，当前为 ${value}`);
  }
  return value;
}

/**
 * 校验运行时配置。初始化与热更新（updateRuntimeConfig）共用，
 * 保证任何时刻生效的配置都是自洽的。
 */
export function validateRuntimeConfig(
  runtime: AntiAddictionRuntimeConfig,
  policy: AntiAddictionPolicy
): string[] {
  const errors: string[] = [];
  const check = (value: number, name: string, allowZero = false): void => {
    try {
      assertPositiveNumber(value, name, allowZero);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  };

  if (!VALID_MODES.includes(runtime.mode)) {
    errors.push(`runtime.mode 非法: ${String(runtime.mode)}（应为 ${VALID_MODES.join(' / ')}）`);
  }
  check(runtime.realNameCacheTtlSeconds, 'runtime.realNameCacheTtlSeconds');
  check(runtime.playtimeTtlSeconds, 'runtime.playtimeTtlSeconds');
  check(runtime.heartbeatTimeoutSeconds, 'runtime.heartbeatTimeoutSeconds');
  check(runtime.sessionTtlSeconds, 'runtime.sessionTtlSeconds');
  check(runtime.realNamePendingTtlSeconds, 'runtime.realNamePendingTtlSeconds');
  check(runtime.paymentMonthTtlSeconds, 'runtime.paymentMonthTtlSeconds');
  if (!Number.isSafeInteger(runtime.paymentMonthTtlSeconds) || runtime.paymentMonthTtlSeconds < 31 * 86400) {
    errors.push('runtime.paymentMonthTtlSeconds 必须是至少 31 天的整数秒，不能在自然月内丢失累计额度');
  }
  check(runtime.auditTtlSeconds, 'runtime.auditTtlSeconds');
  check(runtime.forceDisconnectGraceMs, 'runtime.forceDisconnectGraceMs', true);
  check(runtime.maxAuditEvents, 'runtime.maxAuditEvents');
  check(runtime.realNameVerifyConcurrency, 'runtime.realNameVerifyConcurrency');

  if (runtime.unverifiedPolicy !== 'deny' && runtime.unverifiedPolicy !== 'minor') {
    errors.push(`runtime.unverifiedPolicy 非法: ${String(runtime.unverifiedPolicy)}`);
  }
  if (runtime.devFallbackAgeGroup !== 'adult' && runtime.devFallbackAgeGroup !== 'minor') {
    errors.push(`runtime.devFallbackAgeGroup 非法: ${String(runtime.devFallbackAgeGroup)}`);
  }
  if (
    typeof runtime.heartbeatTimeoutSeconds === 'number' &&
    runtime.heartbeatTimeoutSeconds < policy.heartbeatIntervalSeconds
  ) {
    errors.push(
      `runtime.heartbeatTimeoutSeconds(${runtime.heartbeatTimeoutSeconds}) 不能小于 policy.heartbeatIntervalSeconds(${policy.heartbeatIntervalSeconds})`
    );
  }
  if (runtime.paymentLimitEnabled !== true && runtime.paymentLimitEnabled !== false) {
    errors.push('runtime.paymentLimitEnabled 必须是布尔值');
  }
  if (runtime.forceDisconnectEnabled !== true && runtime.forceDisconnectEnabled !== false) {
    errors.push('runtime.forceDisconnectEnabled 必须是布尔值');
  }

  return errors;
}

function resolveNodeId(config: AntiAddictionConfig): string {
  const fromEnv =
    (typeof process !== 'undefined' && process.env
      ? process.env.AA_NODE_ID ?? process.env.HOSTNAME
      : undefined) ?? undefined;
  return config.nodeId ?? fromEnv ?? 'local';
}

export function normalizeConfig(config: AntiAddictionConfig): InternalConfig {
  if (!config || typeof config !== 'object') {
    throw new ConfigError('createAntiAddictionModule 需要传入配置对象');
  }
  if (!VALID_ENVS.includes(config.env)) {
    throw new ConfigError(`env 非法: ${String(config.env)}（应为 ${VALID_ENVS.join(' / ')}）`);
  }
  if (config.policy === undefined) {
    throw new ConfigError('必须提供 policy（防沉迷策略）');
  }

  const policy = buildPolicy(config.policy);

  const runtimeBase: AntiAddictionRuntimeConfig = {
    ...DEFAULT_RUNTIME_CONFIG,
    heartbeatTimeoutSeconds: defaultHeartbeatTimeout(policy.heartbeatIntervalSeconds),
  };
  const runtimePatch: DeepPartial<AntiAddictionRuntimeConfig> | undefined = config.runtime;
  const runtime = mergeDeep(runtimeBase, runtimePatch);

  const runtimeErrors = validateRuntimeConfig(runtime, policy);
  if (runtimeErrors.length > 0) {
    throw new ConfigError(`运行时配置非法: ${runtimeErrors.join('; ')}`, {
      errors: runtimeErrors,
    });
  }

  if (config.redis !== undefined) {
    if (typeof config.redis.host !== 'string' || config.redis.host.length === 0) {
      throw new ConfigError('redis.host 不能为空');
    }
    if (
      config.redis.port !== undefined &&
      (!Number.isInteger(config.redis.port) || config.redis.port <= 0 || config.redis.port > 65535)
    ) {
      throw new ConfigError(`redis.port 非法: ${String(config.redis.port)}`);
    }
  }

  // 生产环境必须提供持久化存储，避免多节点时长统计失真（fail-closed）
  if (!config.store && !config.redis) {
    if (config.env === 'production' && !config.devMode) {
      throw new ConfigError(
        '生产环境必须提供 redis 配置或注入 store：防沉迷时长/会话状态需要跨节点共享存储'
      );
    }
  }

  const logger = new Logger({
    level: config.logger?.level ?? (config.env === 'production' ? 'info' : 'debug'),
    onAudit: config.logger?.onAudit,
  });

  const idCardHashSalt =
    config.idCardHashSalt ?? config.realNameSecretKey ?? FALLBACK_ID_CARD_SALT;

  if (config.env === 'production' && config.devMode) {
    logger.warn('devMode 在 production 环境下被启用：实名核验将被跳过，请确认这是有意的');
  }

  const realNameProvider =
    config.realNameProvider ?? new UnimplementedRealNameProvider(logger);

  const internal: InternalConfig = {
    env: config.env,
    devMode: config.devMode === true,
    nodeId: resolveNodeId(config),
    policy,
    runtime,
    heartbeatTimeoutExplicit: config.runtime?.heartbeatTimeoutSeconds !== undefined,
    handlers: config.handlers ? { ...config.handlers } : {},
    logger,
    clock: config.clock ?? (() => Date.now()),
    realNameProvider,
    idCardHashSalt,
  };
  if (config.store !== undefined) internal.store = config.store;
  if (config.realNameRepository !== undefined) internal.realNameRepository = config.realNameRepository;
  if (config.redis !== undefined) internal.redis = config.redis;
  if (config.realNameVerifyUrl !== undefined) {
    internal.realNameVerifyUrl = config.realNameVerifyUrl;
  }
  return internal;
}

/** 导出策略快照（深拷贝，防止外部改动内部状态） */
export function snapshotPolicy(policy: AntiAddictionPolicy): AntiAddictionPolicy {
  return deepClone(policy);
}

export function snapshotRuntime(
  runtime: AntiAddictionRuntimeConfig
): AntiAddictionRuntimeConfig {
  return deepClone(runtime);
}
