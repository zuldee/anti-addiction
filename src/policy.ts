/**
 * 策略层：默认策略、深度合并、校验、限额解析。
 *
 * 设计要点：所有「无法判定」的情况一律 fail-closed（按最严格策略处理），
 * 绝不因为缺少配置而放开限制。
 */
import type {
  AgeGroup,
  AntiAddictionPolicy,
  AntiAddictionRuntimeConfig,
  CalendarRange,
  DeepPartial,
  PaymentLimitRule,
  TimeLimitRule,
} from './types.js';
import { ConfigError } from './errors.js';
import { MAX_CALENDAR_SPAN_DAYS, expandCalendarRange, isValidCalendarDate, isValidHm } from './time.js';

/* ------------------------------------------------------------------ *
 * 默认策略：落地中国现行未成年人网络游戏防沉迷要求
 * ------------------------------------------------------------------ */

export const DEFAULT_POLICY: AntiAddictionPolicy = {
  version: '1.0.0',
  effectiveFrom: '2020-01-01T00:00:00.000Z',

  curfew: {
    // 周五、周六、周日
    allowedDays: [5, 6, 7],
    // 每日 20:00 - 21:00
    allowedTimeRanges: [{ start: '20:00', end: '21:00' }],
    timezone: 'Asia/Shanghai',
  },

  timeLimits: [
    {
      ageGroup: 'minor',
      dailyMinutes: 60,
      weeklyMinutes: 180,
    },
    {
      ageGroup: 'adult',
      dailyMinutes: -1,
      weeklyMinutes: -1,
    },
  ],

  // 国新出发〔2019〕34号第三条，2021年通知未修改消费限额（来源见 README）。
  paymentLimits: [
    // 未满 8 周岁：不允许充值
    { ageRange: { min: 0, max: 7 }, singleLimit: 0, monthlyLimit: 0 },
    // 8 - 15 周岁：单笔 50 元 / 月 200 元
    { ageRange: { min: 8, max: 15 }, singleLimit: 5000, monthlyLimit: 20000 },
    // 16 - 17 周岁：单笔 100 元 / 月 400 元
    { ageRange: { min: 16, max: 17 }, singleLimit: 10000, monthlyLimit: 40000 },
    // 成年：不限制
    { ageRange: { min: 18, max: 200 }, singleLimit: -1, monthlyLimit: -1 },
  ],

  heartbeatIntervalSeconds: 30,
  warningThresholdSeconds: 300,
  ageOfMajority: 18,
};

export const DEFAULT_RUNTIME_CONFIG: Omit<
  AntiAddictionRuntimeConfig,
  'heartbeatTimeoutSeconds'
> = {
  mode: 'enforce',
  // 30 天：实名结论变化极慢（只有年龄跨档/身份纠正/撤销），
  // 拉长 TTL 可以把第三方核验调用量摊薄到「活跃玩家数 / 30 天」
  realNameCacheTtlSeconds: 30 * 24 * 60 * 60,
  playtimeTtlSeconds: 8 * 24 * 60 * 60,
  paymentLimitEnabled: true,
  forceDisconnectEnabled: true,
  realNameVerifyConcurrency: 20,
  unverifiedPolicy: 'deny',
  devFallbackAgeGroup: 'adult',
  forceDisconnectGraceMs: 3000,
  sessionTtlSeconds: 24 * 60 * 60,
  realNamePendingTtlSeconds: 5 * 60,
  paymentMonthTtlSeconds: 40 * 24 * 60 * 60,
  auditTtlSeconds: 180 * 24 * 60 * 60,
  maxAuditEvents: 50_000,
};

/** 默认心跳失联判定：心跳间隔的 2.5 倍 */
export function defaultHeartbeatTimeout(heartbeatIntervalSeconds: number): number {
  return Math.ceil(heartbeatIntervalSeconds * 2.5);
}

/* ------------------------------------------------------------------ *
 * 深拷贝 / 深合并
 * ------------------------------------------------------------------ */

export function deepClone<T>(value: T): T {
  return structuredClone(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 深合并策略：数组整体替换（时段、限额列表语义上是「全量覆盖」）。
 */
export function mergeDeep<T>(base: T, patch: DeepPartial<T> | undefined): T {
  if (patch === undefined) return deepClone(base);
  const out = deepClone(base) as unknown as Record<string, unknown>;
  const src = patch as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(src)) {
    if (value === undefined) continue;
    const current = out[key];
    if (isPlainObject(value) && isPlainObject(current)) {
      out[key] = mergeDeep(current, value as DeepPartial<typeof current>);
    } else {
      out[key] = deepClone(value);
    }
  }
  return out as unknown as T;
}

/* ------------------------------------------------------------------ *
 * 策略构建与校验
 * ------------------------------------------------------------------ */

/** 用默认策略补齐增量配置，得到完整可用的策略对象 */
export function buildPolicy(patch?: DeepPartial<AntiAddictionPolicy>): AntiAddictionPolicy {
  const policy = mergeDeep(DEFAULT_POLICY, patch);
  const errors = validatePolicy(policy);
  if (errors.length > 0) {
    throw new ConfigError(`防沉迷策略配置非法: ${errors.join('; ')}`, { errors });
  }
  return policy;
}

/** 展开日历区间，非法时返回空数组（错误由 validateCalendarRule 报告，避免重复抛错） */
function safeExpand(rule: CalendarRange): string[] {
  try {
    return expandCalendarRange(rule);
  } catch {
    return [];
  }
}

/** 校验单条日历区间（节假日 / 调休补班通用） */
function validateCalendarRule(rule: CalendarRange, name: string): string[] {
  const errors: string[] = [];
  if (!rule || typeof rule !== 'object') {
    errors.push(`${name} 必须是对象（{ from, to? }）`);
    return errors;
  }
  if (!isValidCalendarDate(rule.from)) {
    errors.push(`${name}.from 非法: ${String(rule.from)}（应为 YYYY-MM-DD）`);
  }
  if (rule.to !== undefined && !isValidCalendarDate(rule.to)) {
    errors.push(`${name}.to 非法: ${String(rule.to)}（应为 YYYY-MM-DD）`);
  }
  if (isValidCalendarDate(rule.from) && (rule.to === undefined || isValidCalendarDate(rule.to))) {
    const from = Date.parse(`${rule.from}T00:00:00Z`);
    const to = Date.parse(`${rule.to ?? rule.from}T00:00:00Z`);
    if (to < from) {
      errors.push(`${name} 结束日期早于开始日期: ${rule.from} ~ ${rule.to}`);
    } else if ((to - from) / 86_400_000 + 1 > MAX_CALENDAR_SPAN_DAYS) {
      errors.push(`${name} 跨度超过 ${MAX_CALENDAR_SPAN_DAYS} 天: ${rule.from} ~ ${rule.to}`);
    }
  }
  return errors;
}

export function validatePolicy(policy: AntiAddictionPolicy): string[] {
  const errors: string[] = [];

  if (!policy.version || typeof policy.version !== 'string') {
    errors.push('version 必须是非空字符串');
  }
  if (!Number.isFinite(Date.parse(policy.effectiveFrom))) {
    errors.push(`effectiveFrom 不是合法时间: ${String(policy.effectiveFrom)}`);
  }
  if (policy.effectiveTo !== undefined && !Number.isFinite(Date.parse(policy.effectiveTo))) {
    errors.push(`effectiveTo 不是合法时间: ${String(policy.effectiveTo)}`);
  }
  if (
    policy.effectiveTo !== undefined &&
    Number.isFinite(Date.parse(policy.effectiveTo)) &&
    Date.parse(policy.effectiveTo) < Date.parse(policy.effectiveFrom)
  ) {
    errors.push('effectiveTo 早于 effectiveFrom');
  }

  // 宵禁
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: policy.curfew.timezone });
  } catch {
    errors.push(`curfew.timezone 非法: ${policy.curfew.timezone}`);
  }
  if (!Array.isArray(policy.curfew.allowedDays)) {
    errors.push('curfew.allowedDays 必须是数组');
  } else {
    for (const day of policy.curfew.allowedDays) {
      if (!Number.isInteger(day) || day < 1 || day > 7) {
        errors.push(`curfew.allowedDays 含非法星期: ${String(day)}（应为 1-7）`);
      }
    }
  }
  if (!Array.isArray(policy.curfew.allowedTimeRanges)) {
    errors.push('curfew.allowedTimeRanges 必须是数组');
  } else {
    for (const range of policy.curfew.allowedTimeRanges) {
      if (!isValidHm(range.start) || !isValidHm(range.end)) {
        errors.push(`curfew 时段格式非法: ${range.start}-${range.end}（应为 HH:mm）`);
      }
    }
  }

  // 节假日 / 调休补班日历
  const holidayDates = new Set<string>();
  const workdayDates = new Set<string>();

  if (policy.curfew.holidays !== undefined) {
    if (!Array.isArray(policy.curfew.holidays)) {
      errors.push('curfew.holidays 必须是数组');
    } else {
      policy.curfew.holidays.forEach((rule, index) => {
        for (const error of validateCalendarRule(rule, `curfew.holidays[${index}]`)) {
          errors.push(error);
        }
        if (rule.timeRanges !== undefined) {
          if (!Array.isArray(rule.timeRanges) || rule.timeRanges.length === 0) {
            errors.push(`curfew.holidays[${index}].timeRanges 必须是非空数组`);
          } else {
            for (const range of rule.timeRanges) {
              if (!isValidHm(range.start) || !isValidHm(range.end)) {
                errors.push(
                  `curfew.holidays[${index}] 时段格式非法: ${range.start}-${range.end}（应为 HH:mm）`
                );
              }
            }
          }
        }
        for (const date of safeExpand(rule)) {
          if (workdayDates.has(date)) {
            errors.push(`日期 ${date} 同时出现在 holidays 与 adjustedWorkdays 中（配置冲突）`);
          }
          holidayDates.add(date);
        }
      });
    }
  }

  if (policy.curfew.adjustedWorkdays !== undefined) {
    if (!Array.isArray(policy.curfew.adjustedWorkdays)) {
      errors.push('curfew.adjustedWorkdays 必须是数组');
    } else {
      policy.curfew.adjustedWorkdays.forEach((rule, index) => {
        for (const error of validateCalendarRule(rule, `curfew.adjustedWorkdays[${index}]`)) {
          errors.push(error);
        }
        for (const date of safeExpand(rule)) {
          if (holidayDates.has(date)) {
            errors.push(`日期 ${date} 同时出现在 holidays 与 adjustedWorkdays 中（配置冲突）`);
          }
          workdayDates.add(date);
        }
      });
    }
  }

  // 时长限制
  if (!Array.isArray(policy.timeLimits) || policy.timeLimits.length === 0) {
    errors.push('timeLimits 必须是非空数组');
  } else {
    for (const rule of policy.timeLimits) {
      if (rule.ageGroup !== 'minor' && rule.ageGroup !== 'adult') {
        errors.push(`timeLimits.ageGroup 非法: ${String(rule.ageGroup)}`);
      }
      if (typeof rule.dailyMinutes !== 'number' || rule.dailyMinutes < -1) {
        errors.push(`timeLimits.dailyMinutes 非法: ${String(rule.dailyMinutes)}（>= -1）`);
      }
      if (typeof rule.weeklyMinutes !== 'number' || rule.weeklyMinutes < -1) {
        errors.push(`timeLimits.weeklyMinutes 非法: ${String(rule.weeklyMinutes)}（>= -1）`);
      }
      if (rule.sessionMinutes !== undefined && rule.sessionMinutes < -1) {
        errors.push(`timeLimits.sessionMinutes 非法: ${String(rule.sessionMinutes)}`);
      }
      if (rule.cooldownMinutes !== undefined && rule.cooldownMinutes < 0) {
        errors.push(`timeLimits.cooldownMinutes 非法: ${String(rule.cooldownMinutes)}`);
      }
    }
  }

  // 充值限制
  if (!Array.isArray(policy.paymentLimits) || policy.paymentLimits.length === 0) {
    errors.push('paymentLimits 必须是非空数组');
  } else {
    for (const rule of policy.paymentLimits) {
      if (!rule || typeof rule !== 'object') {
        errors.push('paymentLimits 规则必须是对象');
        continue;
      }
      const { min, max } = rule.ageRange ?? { min: NaN, max: NaN };
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || min > max) {
        errors.push(`paymentLimits.ageRange 非法: ${JSON.stringify(rule.ageRange)}`);
      }
      if (!Number.isSafeInteger(rule.singleLimit) || rule.singleLimit < -1) {
        errors.push(`paymentLimits.singleLimit 非法: ${String(rule.singleLimit)}`);
      }
      if (!Number.isSafeInteger(rule.monthlyLimit) || rule.monthlyLimit < -1) {
        errors.push(`paymentLimits.monthlyLimit 非法: ${String(rule.monthlyLimit)}`);
      }
      if (min < 18) {
        const singleLimit = min < 8 ? 0 : min < 16 ? 5000 : 10000;
        const monthlyLimit = min < 8 ? 0 : min < 16 ? 20000 : 40000;
        if (rule.singleLimit < 0 || rule.singleLimit > singleLimit || rule.monthlyLimit < 0 || rule.monthlyLimit > monthlyLimit) {
          errors.push('paymentLimits 不得放宽国新出发〔2019〕34号规定的未成年人消费限额');
        }
      }
    }
    for (let age = 0; age < 18; age++) {
      if (!policy.paymentLimits.some((rule) => rule?.ageRange && age >= rule.ageRange.min && age <= rule.ageRange.max)) {
        errors.push(`paymentLimits 缺少 ${age} 周岁的规则`);
      }
    }
  }

  if (
    typeof policy.heartbeatIntervalSeconds !== 'number' ||
    policy.heartbeatIntervalSeconds <= 0
  ) {
    errors.push('heartbeatIntervalSeconds 必须为正数');
  }
  if (
    typeof policy.warningThresholdSeconds !== 'number' ||
    policy.warningThresholdSeconds < 0
  ) {
    errors.push('warningThresholdSeconds 必须 >= 0');
  }
  if (policy.ageOfMajority !== undefined && (policy.ageOfMajority <= 0 || policy.ageOfMajority > 150)) {
    errors.push(`ageOfMajority 非法: ${String(policy.ageOfMajority)}`);
  }

  return errors;
}

/** 策略是否在当前时刻生效 */
export function isPolicyEffective(policy: AntiAddictionPolicy, timestamp: number): boolean {
  const from = Date.parse(policy.effectiveFrom);
  if (Number.isFinite(from) && timestamp < from) return false;
  if (policy.effectiveTo !== undefined) {
    const to = Date.parse(policy.effectiveTo);
    if (Number.isFinite(to) && timestamp > to) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * 限额解析
 * ------------------------------------------------------------------ */

export interface ResolvedTimeLimits {
  /** 实际采用的年龄区间（unknown 会按 minor 处理） */
  resolvedGroup: 'minor' | 'adult';
  /** -1 表示无限制 */
  dailyMinutes: number;
  weeklyMinutes: number;
  /** -1 表示不限制单次连续在线时长 */
  sessionMinutes: number;
  /** 超时后的强制休息时长（分钟），0 表示不设置冷却 */
  cooldownMinutes: number;
}

function findRule(
  rules: TimeLimitRule[],
  group: 'minor' | 'adult'
): TimeLimitRule | undefined {
  return rules.find((rule) => rule.ageGroup === group);
}

/** 取「更严格」的一条规则：有具体上限的优先，上限更小的更严格 */
function strictestRule(rules: TimeLimitRule[]): TimeLimitRule | undefined {
  const scored = rules
    .map((rule) => ({
      rule,
      daily: rule.dailyMinutes < 0 ? Number.POSITIVE_INFINITY : rule.dailyMinutes,
      weekly: rule.weeklyMinutes < 0 ? Number.POSITIVE_INFINITY : rule.weeklyMinutes,
    }))
    .sort((a, b) => a.daily + a.weekly - (b.daily + b.weekly));
  return scored[0]?.rule;
}

/**
 * 解析年龄区间对应的时长限制。
 *
 * fail-closed 说明：
 *  - ageGroup = 'unknown'（无法判定年龄）按 minor 处理；
 *  - 策略里没有 minor 规则时，回退到内置未成年人默认限制（60/180 分钟），而不是放开。
 */
export function resolveTimeLimits(
  policy: AntiAddictionPolicy,
  ageGroup: AgeGroup
): ResolvedTimeLimits {
  const group: 'minor' | 'adult' = ageGroup === 'adult' ? 'adult' : 'minor';
  let rule: TimeLimitRule | undefined;

  if (group === 'minor') {
    const minorRule = findRule(policy.timeLimits, 'minor');
    if (minorRule) {
      rule = minorRule;
    } else {
      // 没有显式 minor 规则时取最严格的一条；若全都"无限制"，说明配置缺失，回退内置未成年限制
      const strict = strictestRule(policy.timeLimits);
      rule =
        strict && (strict.dailyMinutes >= 0 || strict.weeklyMinutes >= 0)
          ? strict
          : DEFAULT_POLICY.timeLimits[0]!;
    }
  } else {
    rule = findRule(policy.timeLimits, 'adult');
  }

  if (!rule) {
    // 兜底：策略异常时按未成年人默认限制，绝不放开
    rule = DEFAULT_POLICY.timeLimits[0]!;
  }

  return {
    resolvedGroup: group,
    dailyMinutes: rule.dailyMinutes,
    weeklyMinutes: rule.weeklyMinutes,
    sessionMinutes: rule.sessionMinutes ?? -1,
    cooldownMinutes: rule.cooldownMinutes ?? 0,
  };
}

export interface ResolvedPaymentLimit {
  singleLimit: number;
  monthlyLimit: number;
  /** 命中的年龄段配置 */
  rule: PaymentLimitRule;
}

function strictestPaymentRule(rules: PaymentLimitRule[]): PaymentLimitRule {
  const scored = [...rules].sort((a, b) => {
    const aLimit = a.monthlyLimit < 0 ? Number.POSITIVE_INFINITY : a.monthlyLimit;
    const bLimit = b.monthlyLimit < 0 ? Number.POSITIVE_INFINITY : b.monthlyLimit;
    if (aLimit !== bLimit) return aLimit - bLimit;
    const aSingle = a.singleLimit < 0 ? Number.POSITIVE_INFINITY : a.singleLimit;
    const bSingle = b.singleLimit < 0 ? Number.POSITIVE_INFINITY : b.singleLimit;
    return aSingle - bSingle;
  });
  return scored[0] ?? { ageRange: { min: 0, max: 0 }, singleLimit: 0, monthlyLimit: 0 };
}

/**
 * 解析充值限额。
 * 年龄不明时取最严格的规则（fail-closed）；仅有 ageGroup=adult 时按成年规则。
 */
export function resolvePaymentLimit(
  policy: AntiAddictionPolicy,
  options: { age?: number; ageGroup: AgeGroup }
): ResolvedPaymentLimit {
  const { age, ageGroup } = options;

  if (age !== undefined && Number.isFinite(age)) {
    const exact = policy.paymentLimits.find(
      (rule) => age >= rule.ageRange.min && age <= rule.ageRange.max
    );
    if (exact) {
      return { singleLimit: exact.singleLimit, monthlyLimit: exact.monthlyLimit, rule: exact };
    }
    return (() => {
      const rule = strictestPaymentRule(policy.paymentLimits);
      return { singleLimit: rule.singleLimit, monthlyLimit: rule.monthlyLimit, rule };
    })();
  }

  if (ageGroup === 'adult') {
    const majority = policy.ageOfMajority ?? 18;
    const adultRule = policy.paymentLimits.find(
      (rule) => majority >= rule.ageRange.min && majority <= rule.ageRange.max
    );
    if (adultRule) {
      return {
        singleLimit: adultRule.singleLimit,
        monthlyLimit: adultRule.monthlyLimit,
        rule: adultRule,
      };
    }
  }

  const rule = strictestPaymentRule(policy.paymentLimits);
  return { singleLimit: rule.singleLimit, monthlyLimit: rule.monthlyLimit, rule };
}

/** 由年龄推导年龄区间 */
export function ageGroupOf(age: number | undefined, ageOfMajority: number): AgeGroup {
  if (age === undefined || !Number.isFinite(age)) return 'unknown';
  return age >= ageOfMajority ? 'adult' : 'minor';
}
