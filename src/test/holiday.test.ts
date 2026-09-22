/**
 * 节假日 / 调休补班日历测试。
 *
 * 使用 2025 年国务院办公厅公布的放假安排作为真实数据：
 *  - 元旦 1/1；春节 1/28~2/4（1/26、2/8 补班）；清明 4/4~4/6；劳动节 5/1~5/5（4/27 补班）；
 *    端午 5/31~6/2；国庆中秋 10/1~10/8（9/28、10/11 补班）。
 *
 * 规则：法定节假日可玩（沿用 20:00-21:00），调休补班日不可玩（优先级最高）。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MINOR_BIRTH_DATE, createHarness, cst } from './helpers.js';
import { compileCurfew, expandCalendarRange, getCurfewStatus, isValidCalendarDate } from '../time.js';
import { ConfigError } from '../errors.js';
import type { CurfewPolicy, DeepPartial, AntiAddictionPolicy } from '../types.js';

/** 2025 年放假安排（默认策略：周五/六/日 20:00-21:00） */
const CALENDAR_2025: CurfewPolicy = {
  allowedDays: [5, 6, 7],
  allowedTimeRanges: [{ start: '20:00', end: '21:00' }],
  timezone: 'Asia/Shanghai',
  holidays: [
    { from: '2025-01-01', name: '元旦' },
    { from: '2025-01-28', to: '2025-02-04', name: '春节' },
    { from: '2025-04-04', to: '2025-04-06', name: '清明节' },
    { from: '2025-05-01', to: '2025-05-05', name: '劳动节' },
    { from: '2025-05-31', to: '2025-06-02', name: '端午节' },
    { from: '2025-10-01', to: '2025-10-08', name: '国庆节、中秋节' },
  ],
  adjustedWorkdays: [
    { from: '2025-01-26', name: '春节调休补班' },
    { from: '2025-02-08', name: '春节调休补班' },
    { from: '2025-04-27', name: '劳动节调休补班' },
    { from: '2025-09-28', name: '国庆节调休补班' },
    { from: '2025-10-11', name: '国庆节调休补班' },
  ],
};

function policyWith(curfew: CurfewPolicy): DeepPartial<AntiAddictionPolicy> {
  return { version: 'holiday-test', curfew };
}

describe('日历工具', () => {
  test('日期校验与区间展开', () => {
    assert.equal(isValidCalendarDate('2025-10-01'), true);
    assert.equal(isValidCalendarDate('2025-02-30'), false);
    assert.equal(isValidCalendarDate('2025/10/01'), false);
    assert.deepEqual(expandCalendarRange({ from: '2025-01-01' }), ['2025-01-01']);
    assert.equal(expandCalendarRange({ from: '2025-10-01', to: '2025-10-08' }).length, 8);
    assert.throws(() => expandCalendarRange({ from: '2025-10-08', to: '2025-10-01' }), /结束早于开始/);
    assert.throws(() => expandCalendarRange({ from: '2025-01-01', to: '2030-01-01' }), /过长/);
  });

  test('compileCurfew 展开节假日与补班日，补班优先级更高', () => {
    const compiled = compileCurfew(CALENDAR_2025) as unknown as {
      holidays: Map<string, unknown>;
      workdays: Map<string, unknown>;
    };
    assert.equal(compiled.holidays.size, 1 + 8 + 3 + 5 + 3 + 8);
    assert.equal(compiled.workdays.size, 5);

    // 同一日期同时在两个日历里时按补班处理（fail-closed）
    const conflict = compileCurfew({
      ...CALENDAR_2025,
      holidays: [{ from: '2025-10-11', name: '冲突日' }],
      adjustedWorkdays: [{ from: '2025-10-11' }],
    }) as unknown as { holidays: Map<string, unknown>; workdays: Map<string, unknown> };
    assert.equal(conflict.holidays.has('2025-10-11'), false);
    assert.equal(conflict.workdays.has('2025-10-11'), true);
  });

  test('getCurfewStatus 覆盖节假日、补班日与普通周末', () => {
    // 周三 10/01 国庆：20:30 可玩、12:00 不可玩
    const holidayNight = getCurfewStatus(cst(2025, 10, 1, 20, 30), CALENDAR_2025);
    assert.equal(holidayNight.inCurfew, false);
    assert.equal(holidayNight.dayKind, 'holiday');
    assert.equal(holidayNight.dayName, '国庆节、中秋节');
    assert.equal(holidayNight.windowKind, 'holiday');
    assert.equal(holidayNight.secondsUntilWindowEnd, 1800);

    const holidayNoon = getCurfewStatus(cst(2025, 10, 1, 12, 0), CALENDAR_2025);
    assert.equal(holidayNoon.inCurfew, true);
    assert.equal(holidayNoon.dayKind, 'holiday');
    assert.equal(holidayNoon.secondsUntilNextWindow, 8 * 3600);

    // 周六 10/11 补班：20:30 也不可玩
    const adjusted = getCurfewStatus(cst(2025, 10, 11, 20, 30), CALENDAR_2025);
    assert.equal(adjusted.inCurfew, true);
    assert.equal(adjusted.dayKind, 'workday');
    assert.equal(adjusted.dayName, '国庆节调休补班');
    // 下一个窗口：10/12（周日）20:00
    assert.equal(adjusted.secondsUntilNextWindow, 23.5 * 3600);

    // 周日 09/28 补班 → 下次可玩是 10/01（国庆）20:00
    const beforeNationalDay = getCurfewStatus(cst(2025, 9, 28, 20, 30), CALENDAR_2025);
    assert.equal(beforeNationalDay.inCurfew, true);
    assert.equal(beforeNationalDay.dayKind, 'workday');
    assert.equal(beforeNationalDay.secondsUntilNextWindow, (3 * 24 - 0.5) * 3600);

    // 普通周六 10/18 20:30 可玩
    const normalSaturday = getCurfewStatus(cst(2025, 10, 18, 20, 30), CALENDAR_2025);
    assert.equal(normalSaturday.inCurfew, false);
    assert.equal(normalSaturday.dayKind, 'weekday');

    // 普通周一 10/13 20:30 不可玩（非节假日）
    const normalMonday = getCurfewStatus(cst(2025, 10, 13, 20, 30), CALENDAR_2025);
    assert.equal(normalMonday.inCurfew, true);
    assert.equal(normalMonday.dayKind, 'blocked');
  });

  test('节假日的跨天时段归属「窗口开始的那一天」', () => {
    const curfew: CurfewPolicy = {
      allowedDays: [],
      allowedTimeRanges: [{ start: '20:00', end: '21:00' }],
      timezone: 'Asia/Shanghai',
      holidays: [
        { from: '2025-01-28', to: '2025-01-28', name: '除夕', timeRanges: [{ start: '22:00', end: '02:00' }] },
      ],
      adjustedWorkdays: [{ from: '2025-01-29', name: '补班' }],
    };

    // 除夕 22:30 可玩
    assert.equal(getCurfewStatus(cst(2025, 1, 28, 22, 30), curfew).inCurfew, false);
    // 次日（补班日）凌晨 01:00 仍处于除夕开启的窗口内
    const afterMidnight = getCurfewStatus(cst(2025, 1, 29, 1, 0), curfew);
    assert.equal(afterMidnight.inCurfew, false);
    assert.equal(afterMidnight.dayKind, 'workday');
    assert.equal(afterMidnight.secondsUntilWindowEnd, 3600);
    // 次日 02:00 之后关闭，且当天是补班日 → 下次可玩要等到下一个节假日/周末
    const closed = getCurfewStatus(cst(2025, 1, 29, 2, 30), curfew);
    assert.equal(closed.inCurfew, true);
    assert.equal(closed.dayKind, 'workday');
  });
});

describe('模块接入：节假日可玩 / 调休不可玩', () => {
  test('国庆节（周三）未成年人可玩，但需在允许时段内', async () => {
    const h = createHarness({
      policy: policyWith(CALENDAR_2025),
      startTime: cst(2025, 10, 1, 20, 30),
    });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    const allowed = await h.connect(1, 's1');
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.denyReason, undefined);
    assert.equal(allowed.remainingSeconds, 1800);

    const beat = await h.heartbeat(1, 's1', 60);
    assert.equal(beat.allowed, true);
    assert.equal(beat.isInCurfew, false);
  });

  test('调休补班日（周六）未成年人被拒绝，提示语区分补班', async () => {
    const h = createHarness({
      policy: policyWith(CALENDAR_2025),
      startTime: cst(2025, 10, 11, 20, 30),
    });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'CURFEW');
    assert.match(result.clientMessage ?? '', /调休补班日/);
    assert.equal(result.secondsUntilNextWindow, 23.5 * 3600);
  });

  test('节假日中午（非允许时段）仍被拒绝', async () => {
    const h = createHarness({
      policy: policyWith(CALENDAR_2025),
      startTime: cst(2025, 5, 1, 12, 0),
    });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'CURFEW');
    assert.match(result.clientMessage ?? '', /劳动节/);
  });

  test('成年人不受节假日与调休日历影响', async () => {
    const h = createHarness({
      policy: policyWith(CALENDAR_2025),
      startTime: cst(2025, 10, 11, 12, 0),
    });
    await h.submit(1, { status: 'verified', birthDate: '1990-01-01' });

    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, true);
    assert.equal(result.remainingSeconds, -1);
    const beat = await h.heartbeat(1, 's1', 60);
    assert.equal(beat.isInCurfew, false);
  });

  test('支持按假期自定义时段（如春节 19:00-21:00）', async () => {
    const springFestival: CurfewPolicy = {
      ...CALENDAR_2025,
      holidays: [{ from: '2025-01-28', to: '2025-02-04', name: '春节', timeRanges: [{ start: '19:00', end: '21:00' }] }],
    };

    const inWindow = createHarness({
      policy: policyWith(springFestival),
      startTime: cst(2025, 1, 29, 19, 30),
    });
    await inWindow.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    const allowed = await inWindow.connect(1, 's1');
    assert.equal(allowed.allowed, true);
    // 窗口放宽到 90 分钟后，剩余时长仍受「每日 60 分钟」约束
    assert.equal(allowed.remainingSeconds, 3600);

    const outOfWindow = createHarness({
      policy: policyWith(springFestival),
      startTime: cst(2025, 1, 29, 21, 30),
    });
    await outOfWindow.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    const denied = await outOfWindow.connect(1, 's1');
    assert.equal(denied.allowed, false);
    assert.equal(denied.denyReason, 'CURFEW');
  });

  test('updatePolicy 推送次年日历立即生效', async () => {
    const h = createHarness({
      // 先不带日历：10/11 是周六 → 可玩
      policy: {
        version: 'no-calendar',
        curfew: { allowedDays: [5, 6, 7], allowedTimeRanges: [{ start: '20:00', end: '21:00' }] },
      },
      startTime: cst(2025, 10, 11, 20, 30),
    });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    const before = await h.connect(1, 's1');
    assert.equal(before.allowed, true);

    h.module.updatePolicy({ version: 'with-calendar', curfew: CALENDAR_2025 });
    await new Promise((resolve) => setImmediate(resolve));

    const after = await h.connect(1, 's2');
    assert.equal(after.allowed, false);
    assert.equal(after.denyReason, 'CURFEW');
    assert.match(after.clientMessage ?? '', /调休补班日/);
  });
});

describe('策略校验：日历配置', () => {
  test('非法日期 / 跨度过长 / 起止颠倒 / 冲突日期都会被拒绝', () => {
    const bad = (curfew: Partial<CurfewPolicy>): void => {
      assert.throws(
        () => createHarness({ policy: { curfew: { ...CALENDAR_2025, ...curfew } } }),
        ConfigError
      );
    };
    bad({ holidays: [{ from: '2025-13-01' }] });
    bad({ holidays: [{ from: '2025-10-08', to: '2025-10-01' }] });
    bad({ holidays: [{ from: '2025-01-01', to: '2030-01-01' }] });
    bad({ adjustedWorkdays: [{ from: '20251011' }] });
    bad({
      holidays: [{ from: '2025-10-11' }],
      adjustedWorkdays: [{ from: '2025-10-11' }],
    });
    bad({ holidays: [{ from: '2025-10-01', timeRanges: [{ start: '25:00', end: '26:00' }] }] });
  });

  test('合法日历不产生校验错误', () => {
    const h = createHarness({ policy: policyWith(CALENDAR_2025) });
    assert.deepEqual(h.module.getPolicy().curfew.holidays?.length, 6);
    assert.equal(h.module.getPolicy().curfew.adjustedWorkdays?.length, 5);
  });
});
