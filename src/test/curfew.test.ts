/**
 * 宵禁时段测试：默认策略为「周五/周六/周日 20:00-21:00 允许未成年人游戏」。
 * 成年人不宵禁；无法判定年龄者按未成年人处理（fail-closed）。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADULT_BIRTH_DATE,
  FRIDAY_1200,
  FRIDAY_2030,
  MINOR_BIRTH_DATE,
  MONDAY_2030,
  SATURDAY_2030,
  createHarness,
  cst,
} from './helpers.js';

describe('宵禁：未成年人', () => {
  test('周五 12:00（非允许时段）拒绝连接，并给出下次可玩时间', async () => {
    const h = createHarness({ startTime: FRIDAY_1200 });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'CURFEW');
    assert.equal(result.remainingSeconds, 0);
    assert.equal(result.secondsUntilNextWindow, 8 * 3600);
    assert.match(result.clientMessage ?? '', /不在允许游戏时段/);
  });

  test('周五 20:30 允许连接，剩余时长受窗口结束时间约束', async () => {
    const h = createHarness({ startTime: FRIDAY_2030 });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, true);
    // 每日 60 分钟，但窗口只剩 30 分钟
    assert.equal(result.remainingSeconds, 30 * 60);
  });
});

describe('宵禁：允许的星期与时段', () => {
  test('周六 / 周日 20:30 允许连接', async () => {
    for (const startTime of [SATURDAY_2030, cst(2025, 5, 4, 20, 30, 0)]) {
      const h = createHarness({ startTime });
      await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
      const result = await h.connect(1, 's1');
      assert.equal(result.allowed, true, `startTime=${new Date(startTime).toISOString()}`);
      assert.equal(result.remainingSeconds, 1800);
    }
  });

  test('周一 20:30 仍属宵禁（仅周五/六/日开放）', async () => {
    const h = createHarness({ startTime: MONDAY_2030 });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'CURFEW');
    // 下次可玩：本周五 20:00（周一 20:30 → 4 天差 30 分钟）
    assert.equal(result.secondsUntilNextWindow, (4 * 24 - 0.5) * 3600);
  });

  test('周六 21:30 已超出允许时段', async () => {
    const h = createHarness({ startTime: cst(2025, 5, 3, 21, 30, 0) });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'CURFEW');
    // 下次窗口：周日 20:00
    assert.equal(result.secondsUntilNextWindow, 22.5 * 3600);
  });
});

describe('宵禁：成年人 ', () => {
  test('成年人在宵禁时段不受限制', async () => {
    const h = createHarness({ startTime: FRIDAY_1200 });
    await h.submit(1, { status: 'verified', birthDate: ADULT_BIRTH_DATE });

    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, true);
    assert.equal(result.ageGroup, 'adult');
    assert.equal(result.remainingSeconds, -1);
    assert.equal(result.secondsUntilNextWindow, undefined);

    const beat = await h.heartbeat(1, 's1', 60);
    assert.equal(beat.isInCurfew, false);
    assert.equal(beat.remainingSeconds, -1);
    assert.equal(beat.action, 'none');
  });

  test('无法判定年龄（无实名且策略允许进入）按未成年人处理', async () => {
    const h = createHarness({
      runtime: { unverifiedPolicy: 'minor' },
      startTime: FRIDAY_1200,
    });
    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'CURFEW');
  });
});

describe('宵禁：会话中进入宵禁', () => {
  test('20:30 进入游戏，到 21:00 被强制下线', async () => {
    const h = createHarness({ startTime: FRIDAY_2030 });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    const connect = await h.connect(1, 's1');
    assert.equal(connect.allowed, true);

    // 20:30 → 21:00，共 30 次 60 秒心跳
    let last = await h.heartbeat(1, 's1', 60);
    for (let i = 1; i < 30; i += 1) {
      last = await h.heartbeat(1, 's1', 60);
    }

    assert.equal(last.action, 'force_disconnect');
    assert.equal(last.denyReason, 'CURFEW');
    assert.equal(last.isInCurfew, true);
    assert.equal(h.calls.forceDisconnect[0]?.reason, 'CURFEW');
    assert.equal(h.now(), cst(2025, 5, 2, 21, 0, 0));
    // 期间应当先收到剩余 5 分钟警告
    assert.ok(h.calls.timeWarning.some((call) => call.remainingSeconds === 300));
  });
});
