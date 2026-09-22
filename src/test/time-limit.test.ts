/**
 * 时长统计与限额测试：
 * 心跳计量、剩余时长、警告、强制下线、跨天/跨周重置、失联判定、单次连续在线冷却。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_DAY_CURFEW,
  FRIDAY_1200,
  MINOR_BIRTH_DATE,
  createHarness,
  cst,
  findAudit,
  type Harness,
} from './helpers.js';
import type { AntiAddictionPolicy, DeepPartial, HeartbeatResult } from '../types.js';

/** 以固定步长推进心跳，返回最后一次结果 */
async function play(
  h: Harness,
  userId: number,
  sessionId: string,
  seconds: number,
  stepSeconds = 60
): Promise<HeartbeatResult> {
  let elapsed = 0;
  let last: HeartbeatResult | undefined;
  while (elapsed < seconds) {
    const step = Math.min(stepSeconds, seconds - elapsed);
    last = await h.heartbeat(userId, sessionId, step);
    elapsed += step;
  }
  assert.ok(last, '至少需要一次心跳');
  return last;
}

function minorPolicy(overrides: Partial<AntiAddictionPolicy> = {}): DeepPartial<AntiAddictionPolicy> {
  return {
    version: 'test-1.0.0',
    curfew: ALL_DAY_CURFEW,
    timeLimits: [
      { ageGroup: 'minor', dailyMinutes: 60, weeklyMinutes: -1 },
      { ageGroup: 'adult', dailyMinutes: -1, weeklyMinutes: -1 },
    ],
    warningThresholdSeconds: 300,
    ...overrides,
  };
}

describe('时长限制：每日限额', () => {
  test('未成年连接时给出剩余时长，心跳按实际间隔累加', async () => {
    const h = createHarness({ policy: minorPolicy() });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    const connect = await h.connect(1, 's1');
    assert.equal(connect.allowed, true);
    assert.equal(connect.remainingSeconds, 3600);
    assert.equal(connect.todayPlayedSeconds, 0);

    const first = await play(h, 1, 's1', 60);
    assert.equal(first.allowed, true);
    assert.equal(first.action, 'none');
    assert.equal(first.todayPlayedSeconds, 60);
    assert.equal(first.weekPlayedSeconds, 60);
    assert.equal(first.currentSessionSeconds, 60);
    assert.equal(first.remainingSeconds, 3540);
  });

  test('剩余时长触及阈值时下发一次警告，不重复下发', async () => {
    const h = createHarness({ policy: minorPolicy() });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.connect(1, 's1');

    const before = await play(h, 1, 's1', 54 * 60);
    assert.equal(before.remainingSeconds, 360);
    assert.equal(before.action, 'none');
    assert.equal(h.calls.timeWarning.length, 0);

    const warning = await play(h, 1, 's1', 60);
    assert.equal(warning.action, 'warn');
    assert.equal(warning.remainingSeconds, 300);
    assert.deepEqual(h.calls.timeWarning, [{ sessionId: 's1', remainingSeconds: 300 }]);
    assert.equal(findAudit(h.auditEvents, 'time_warning')?.detail?.remainingSeconds, 300);

    // 已警告过，不再重复触发
    const next = await play(h, 1, 's1', 60);
    assert.equal(next.action, 'none');
    assert.equal(h.calls.timeWarning.length, 1);
  });

  test('时长耗尽触发 onForceDisconnect（含 grace period）', async () => {
    const h = createHarness({ policy: minorPolicy() });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.connect(1, 's1');
    await play(h, 1, 's1', 59 * 60);

    const exhausted = await play(h, 1, 's1', 60);
    assert.equal(exhausted.allowed, false);
    assert.equal(exhausted.action, 'force_disconnect');
    assert.equal(exhausted.denyReason, 'DAILY_LIMIT_EXCEEDED');
    assert.equal(exhausted.remainingSeconds, 0);
    assert.equal(exhausted.forceDisconnectAt, h.now() + 3000);
    assert.deepEqual(h.calls.forceDisconnect, [
      { sessionId: 's1', reason: 'DAILY_LIMIT_EXCEEDED', gracePeriodMs: 3000 },
    ]);
    assert.match(exhausted.clientMessage ?? '', /今日游戏时长已达上限/);

    // 已下发过强制下线，不重复下发
    const again = await play(h, 1, 's1', 60);
    assert.equal(again.action, 'none');
    assert.equal(h.calls.forceDisconnect.length, 1);
  });

  test('拒绝再次连接直到次日，断开时结算最后一段时长', async () => {
    const h = createHarness({ policy: minorPolicy() });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.connect(1, 's1');
    await play(h, 1, 's1', 60 * 60);

    // 断开事件里再结算 20 秒
    h.advance(20);
    await h.module.onPlayerDisconnect({ userId: 1, sessionId: 's1', timestamp: h.now() });
    const status = await h.admin.getPlayerStatus(1);
    assert.equal(status.todayPlayedSeconds, 3620);
    assert.equal(status.currentSessionSeconds, 0);
    assert.equal(status.sessionId, undefined);

    const reconnect = await h.connect(1, 's1');
    assert.equal(reconnect.allowed, false);
    assert.equal(reconnect.denyReason, 'DAILY_LIMIT_EXCEEDED');

    const disconnectAudit = findAudit(h.auditEvents, 'disconnect');
    assert.equal(disconnectAudit?.detail?.sessionSeconds, 3620);
  });

  test('成年人不受时长限制', async () => {
    const h = createHarness({ policy: minorPolicy() });
    await h.submit(1, { status: 'verified', birthDate: '1990-01-01' });
    const connect = await h.connect(1, 's1');
    assert.equal(connect.remainingSeconds, -1);

    // 连续在线 10 小时后仍无限制
    const last = await play(h, 1, 's1', 10 * 3600, 300);
    assert.equal(last.remainingSeconds, -1);
    assert.equal(last.action, 'none');
    assert.equal(last.ageGroup, 'adult');
    assert.equal(h.calls.forceDisconnect.length, 0);
  });
});

describe('时长限制：每周限额与跨周期重置', () => {
  test('周限额耗尽时给出 WEEKLY_LIMIT_EXCEEDED', async () => {
    const h = createHarness({
      policy: minorPolicy({
        timeLimits: [
          { ageGroup: 'minor', dailyMinutes: -1, weeklyMinutes: 60 },
          { ageGroup: 'adult', dailyMinutes: -1, weeklyMinutes: -1 },
        ],
      }),
    });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    const connect = await h.connect(1, 's1');
    assert.equal(connect.remainingSeconds, 3600);

    const last = await play(h, 1, 's1', 60 * 60);
    assert.equal(last.action, 'force_disconnect');
    assert.equal(last.denyReason, 'WEEKLY_LIMIT_EXCEEDED');
  });

  test('跨天时当日时长清零、周累计保留', async () => {
    const h = createHarness({
      policy: minorPolicy({
        timeLimits: [
          { ageGroup: 'minor', dailyMinutes: -1, weeklyMinutes: -1 },
          { ageGroup: 'adult', dailyMinutes: -1, weeklyMinutes: -1 },
        ],
      }),
      startTime: FRIDAY_1200,
    });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.connect(1, 's1');

    // 从周五 12:00 连续玩到周六 00:05（跨天）
    const last = await play(h, 1, 's1', (12 * 60 + 5) * 60, 60);
    // 跨过 00:00 的那一次心跳（间隔 23:59→00:00）整段计入新的一天
    assert.equal(last.todayPlayedSeconds, 6 * 60);
    assert.equal(last.weekPlayedSeconds, (12 * 60 + 5) * 60);
    assert.ok(h.now() >= cst(2025, 5, 3, 0, 5, 0));
  });

  test('心跳间隔超过失联阈值时只计一个心跳间隔，并留痕', async () => {
    const h = createHarness({ policy: minorPolicy() });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.connect(1, 's1');

    // 默认 heartbeatTimeoutSeconds = 30 * 2.5 = 75
    const result = await h.heartbeat(1, 's1', 300);
    assert.equal(result.todayPlayedSeconds, 30);
    const gap = findAudit(h.auditEvents, 'heartbeat_gap');
    assert.ok(gap);
    assert.equal(gap.detail?.gapSeconds, 300);
    assert.equal(gap.detail?.countedSeconds, 30);
  });
});

describe('时长限制：单次连续在线与强制休息冷却', () => {
  const sessionPolicy = minorPolicy({
    timeLimits: [
      { ageGroup: 'minor', dailyMinutes: -1, weeklyMinutes: -1, sessionMinutes: 10, cooldownMinutes: 5 },
      { ageGroup: 'adult', dailyMinutes: -1, weeklyMinutes: -1 },
    ],
  });

  test('连续在线超时后强制下线，并在冷却期内拒绝重连', async () => {
    const h = createHarness({ policy: sessionPolicy });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    const connect = await h.connect(1, 's1');
    assert.equal(connect.allowed, true);
    assert.equal(connect.remainingSeconds, 600);

    const last = await play(h, 1, 's1', 10 * 60);
    assert.equal(last.action, 'force_disconnect');
    assert.equal(last.denyReason, 'SESSION_LIMIT_EXCEEDED');
    assert.equal(h.calls.forceDisconnect[0]?.reason, 'SESSION_LIMIT_EXCEEDED');
    assert.ok(findAudit(h.auditEvents, 'cooldown_started'));

    const status = await h.admin.getPlayerStatus(1);
    assert.ok(status.cooldownUntil && status.cooldownUntil > h.now());

    // 游戏服务器执行断开
    h.advance(3);
    await h.module.onPlayerDisconnect({ userId: 1, sessionId: 's1', timestamp: h.now() });

    const duringCooldown = await h.connect(1, 's2');
    assert.equal(duringCooldown.allowed, false);
    assert.equal(duringCooldown.denyReason, 'COOLDOWN_ACTIVE');
    assert.match(duringCooldown.clientMessage ?? '', /休息/);

    // 冷却结束后（5 分钟）可再次进入，且会话时长重新计算
    h.advance(5 * 60);
    const afterCooldown = await h.connect(1, 's3');
    assert.equal(afterCooldown.allowed, true);
    assert.equal(afterCooldown.remainingSeconds, 600);
  });

  test('forceDisconnectEnabled=false 时只拒绝心跳、不驱动断开', async () => {
    const h = createHarness({
      policy: sessionPolicy,
      runtime: { forceDisconnectEnabled: false },
    });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.connect(1, 's1');

    const last = await play(h, 1, 's1', 10 * 60);
    assert.equal(last.action, 'none');
    assert.equal(last.allowed, false);
    assert.equal(last.denyReason, 'SESSION_LIMIT_EXCEEDED');
    assert.equal(h.calls.forceDisconnect.length, 0);
  });
});
