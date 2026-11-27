/**
 * 时间/策略工具单元测试：时区键、宵禁窗口（含跨天）、年龄推导、策略合并与 fail-closed 解析。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ageFromBirthDate,
  dayKeyOf,
  formatDuration,
  getCurfewStatus,
  monthKeyOf,
  parseHmToMinutes,
  weekKeyOf,
} from '../time.js';
import {
  DEFAULT_POLICY,
  buildPolicy,
  mergeDeep,
  resolvePaymentLimit,
  resolveTimeLimits,
  validatePolicy,
} from '../policy.js';
import { ConfigError } from '../errors.js';
import { ALL_DAY_CURFEW, cst } from './helpers.js';
import type { AntiAddictionPolicy } from '../types.js';

describe('时区键计算', () => {
  test('按策略时区计算日期/周/月键', () => {
    const fridayNoon = cst(2025, 5, 2, 12, 0, 0);
    assert.equal(dayKeyOf(fridayNoon, 'Asia/Shanghai'), '2025-05-02');
    assert.equal(weekKeyOf(fridayNoon, 'Asia/Shanghai'), '2025-W18');
    assert.equal(monthKeyOf(fridayNoon, 'Asia/Shanghai'), '2025-05');

    // 07:00 CST = 前一天 23:00 UTC，时区不同结果不同
    const early = cst(2025, 5, 2, 7, 0, 0);
    assert.equal(dayKeyOf(early, 'Asia/Shanghai'), '2025-05-02');
    assert.equal(dayKeyOf(early, 'UTC'), '2025-05-01');
  });

  test('ISO 周边界（跨年周归属）', () => {
    assert.equal(weekKeyOf(cst(2024, 12, 30, 10, 0, 0), 'Asia/Shanghai'), '2025-W01');
    assert.equal(weekKeyOf(cst(2025, 1, 5, 10, 0, 0), 'Asia/Shanghai'), '2025-W01');
    assert.equal(weekKeyOf(cst(2025, 1, 6, 10, 0, 0), 'Asia/Shanghai'), '2025-W02');
    assert.equal(weekKeyOf(cst(2025, 12, 29, 10, 0, 0), 'Asia/Shanghai'), '2026-W01');
  });

  test('时间段解析与展示', () => {
    assert.equal(parseHmToMinutes('20:00'), 1200);
    assert.equal(parseHmToMinutes('0:30'), 30);
    assert.throws(() => parseHmToMinutes('25:00'));
    assert.throws(() => parseHmToMinutes('abc'));
    assert.equal(formatDuration(3660), '1小时1分钟');
    assert.equal(formatDuration(1800), '30分钟');
    assert.equal(formatDuration(45), '45秒');
    assert.equal(formatDuration(-1), '不限');
  });
});

describe('宵禁窗口', () => {
  const curfew = {
    allowedDays: [5, 6, 7],
    allowedTimeRanges: [{ start: '20:00', end: '21:00' }],
    timezone: 'Asia/Shanghai',
  };

  test('窗口内 / 窗口外的判定与倒计时', () => {
    const inside = getCurfewStatus(cst(2025, 5, 2, 20, 30, 0), curfew);
    assert.equal(inside.inCurfew, false);
    assert.equal(inside.inAllowedWindow, true);
    assert.equal(inside.secondsUntilWindowEnd, 1800);

    const before = getCurfewStatus(cst(2025, 5, 2, 19, 30, 0), curfew);
    assert.equal(before.inCurfew, true);
    assert.equal(before.secondsUntilNextWindow, 1800);

    const after = getCurfewStatus(cst(2025, 5, 2, 21, 30, 0), curfew);
    assert.equal(after.inCurfew, true);
    assert.equal(after.secondsUntilNextWindow, 22.5 * 3600);
  });

  test('非允许星期全天宵禁', () => {
    const monday = getCurfewStatus(cst(2025, 5, 5, 20, 30, 0), curfew);
    assert.equal(monday.inCurfew, true);
    // 下一个允许窗口：周五 20:00
    assert.equal(monday.secondsUntilNextWindow, (4 * 24 - 0.5) * 3600);
  });

  test('跨天时段（22:00-02:00）', () => {
    const crossMidnight = {
      allowedDays: [6],
      allowedTimeRanges: [{ start: '22:00', end: '02:00' }],
      timezone: 'Asia/Shanghai',
    };
    // 周六 23:00 在窗口内
    assert.equal(getCurfewStatus(cst(2025, 5, 3, 23, 0, 0), crossMidnight).inCurfew, false);
    // 周日 01:00 仍属于周六开启的窗口
    const afterMidnight = getCurfewStatus(cst(2025, 5, 4, 1, 0, 0), crossMidnight);
    assert.equal(afterMidnight.inCurfew, false);
    assert.equal(afterMidnight.secondsUntilWindowEnd, 3600);
    // 周日 03:00 已结束，下一个窗口是下周六 22:00（6 天 19 小时）
    const closed = getCurfewStatus(cst(2025, 5, 4, 3, 0, 0), crossMidnight);
    assert.equal(closed.inCurfew, true);
    assert.equal(closed.secondsUntilNextWindow, (7 * 24 - 5) * 3600);
  });

  test('空配置按最严格处理（全天宵禁）', () => {
    const empty = getCurfewStatus(cst(2025, 5, 2, 20, 30, 0), {
      allowedDays: [],
      allowedTimeRanges: [],
      timezone: 'Asia/Shanghai',
    });
    assert.equal(empty.inCurfew, true);
    assert.equal(empty.secondsUntilNextWindow, -1);
  });

  test('全天开放（end === start）', () => {
    const allDay = getCurfewStatus(cst(2025, 5, 2, 3, 0, 0), ALL_DAY_CURFEW);
    assert.equal(allDay.inCurfew, false);
    assert.equal(allDay.inAllowedWindow, true);
  });
});

describe('年龄推导', () => {
  test('周岁按生日当天进位', () => {
    assert.equal(ageFromBirthDate('2012-05-01', cst(2025, 5, 2, 0, 0, 0), 'Asia/Shanghai'), 13);
    assert.equal(ageFromBirthDate('2012-05-01', cst(2025, 5, 1, 0, 0, 0), 'Asia/Shanghai'), 13);
    assert.equal(ageFromBirthDate('2012-05-01', cst(2025, 4, 30, 23, 59, 59), 'Asia/Shanghai'), 12);
    assert.equal(ageFromBirthDate('2012-02-30', cst(2025, 5, 2), 'Asia/Shanghai'), undefined);
    assert.equal(ageFromBirthDate('1990-01-01', cst(2025, 5, 2, 0, 0, 0), 'Asia/Shanghai'), 35);
  });

  test('非法生日返回 undefined（由策略层 fail-closed 处理）', () => {
    assert.equal(ageFromBirthDate('2012/05/01', cst(2025, 5, 2, 0, 0, 0), 'Asia/Shanghai'), undefined);
    assert.equal(ageFromBirthDate('2012-13-01', cst(2025, 5, 2, 0, 0, 0), 'Asia/Shanghai'), undefined);
    assert.equal(ageFromBirthDate('2200-01-01', cst(2025, 5, 2, 0, 0, 0), 'Asia/Shanghai'), undefined);
  });
});

describe('策略合并与解析', () => {
  test('buildPolicy 用默认值补齐，数组整体覆盖', () => {
    const policy = buildPolicy({
      version: '2.0.0',
      curfew: { allowedDays: [1, 2] },
    });
    assert.equal(policy.version, '2.0.0');
    assert.deepEqual(policy.curfew.allowedDays, [1, 2]);
    // 未覆盖字段沿用默认值
    assert.deepEqual(policy.curfew.allowedTimeRanges, DEFAULT_POLICY.curfew.allowedTimeRanges);
    assert.equal(policy.curfew.timezone, 'Asia/Shanghai');
    assert.equal(policy.heartbeatIntervalSeconds, 30);
  });

  test('mergeDeep 深层合并、数组替换、undefined 不覆盖', () => {
    const base = { a: 1, nested: { x: 1, y: 2 }, list: [1, 2, 3] };
    const merged = mergeDeep(base, { nested: { y: 9 }, list: [7] });
    assert.deepEqual(merged, { a: 1, nested: { x: 1, y: 9 }, list: [7] });
    assert.deepEqual(base, { a: 1, nested: { x: 1, y: 2 }, list: [1, 2, 3] });
  });

  test('未成年与成年人时长限额解析', () => {
    const policy = buildPolicy({});
    const minor = resolveTimeLimits(policy, 'minor');
    assert.equal(minor.dailyMinutes, 60);
    assert.equal(minor.weeklyMinutes, 180);

    const adult = resolveTimeLimits(policy, 'adult');
    assert.equal(adult.dailyMinutes, -1);

    // 年龄无法判定 → 按未成年处理
    const unknown = resolveTimeLimits(policy, 'unknown');
    assert.equal(unknown.resolvedGroup, 'minor');
    assert.equal(unknown.dailyMinutes, 60);
  });

  test('缺少 minor 规则时回退内置未成年限制（不放开）', () => {
    const policy = buildPolicy({
      timeLimits: [{ ageGroup: 'adult', dailyMinutes: -1, weeklyMinutes: -1 }],
    });
    const unknown = resolveTimeLimits(policy, 'unknown');
    assert.equal(unknown.dailyMinutes, 60);
    assert.equal(unknown.weeklyMinutes, 180);
  });

  test('充值限额：按年龄精确匹配，年龄未知取最严档', () => {
    const policy = buildPolicy({});
    assert.deepEqual(
      { single: resolvePaymentLimit(policy, { age: 13, ageGroup: 'minor' }).singleLimit },
      { single: 5000 }
    );
    assert.equal(resolvePaymentLimit(policy, { age: 17, ageGroup: 'minor' }).singleLimit, 10000);
    assert.equal(resolvePaymentLimit(policy, { age: 30, ageGroup: 'adult' }).singleLimit, -1);
    // 年龄未知 → 最严（0 元）
    const unknown = resolvePaymentLimit(policy, { ageGroup: 'unknown' });
    assert.equal(unknown.singleLimit, 0);
    assert.equal(unknown.monthlyLimit, 0);
    // 仅知成年 → 成年档
    assert.equal(resolvePaymentLimit(policy, { ageGroup: 'adult' }).monthlyLimit, -1);
  });

  test('validatePolicy 捕获常见配置错误', () => {
    const base = buildPolicy({});
    const bad = (patch: Partial<AntiAddictionPolicy>): string[] =>
      validatePolicy({ ...base, ...patch });

    assert.ok(bad({ version: '' }).length > 0);
    assert.ok(bad({ effectiveFrom: 'not-a-date' }).length > 0);
    assert.ok(
      bad({ curfew: { ...base.curfew, allowedDays: [0, 8] } }).some((e) => e.includes('星期'))
    );
    assert.ok(
      bad({ curfew: { ...base.curfew, allowedTimeRanges: [{ start: '25:00', end: '26:00' }] } }).length > 0
    );
    assert.ok(bad({ curfew: { ...base.curfew, timezone: 'Not/AZone' } }).length > 0);
    assert.ok(bad({ heartbeatIntervalSeconds: 0 }).length > 0);
    assert.ok(bad({ warningThresholdSeconds: -1 }).length > 0);
    assert.ok(
      bad({
        paymentLimits: [{ ageRange: { min: 20, max: 10 }, singleLimit: 1, monthlyLimit: 1 }],
      }).length > 0
    );
    assert.equal(validatePolicy(base).length, 0);
  });

  test('buildPolicy 遇到非法配置直接抛 ConfigError', () => {
    assert.throws(() => buildPolicy({ curfew: { allowedDays: [9] } }), ConfigError);
  });
});
