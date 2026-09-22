/**
 * 管理/运营接口测试：状态查询、时长豁免、审计导出、强制踢人、GM 白名单。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_DAY_CURFEW,
  FRIDAY_1200,
  MINOR_BIRTH_DATE,
  createHarness,
  findAudit,
} from './helpers.js';
import type { DeepPartial, AntiAddictionPolicy } from '../types.js';

function minorPolicy(): DeepPartial<AntiAddictionPolicy> {
  return {
    version: 'admin-test-1.0.0',
    curfew: ALL_DAY_CURFEW,
    timeLimits: [
      { ageGroup: 'minor', dailyMinutes: 60, weeklyMinutes: -1 },
      { ageGroup: 'adult', dailyMinutes: -1, weeklyMinutes: -1 },
    ],
    warningThresholdSeconds: 300,
  };
}

describe('管理接口：getPlayerStatus', () => {
  test('汇总实名、时长、会话与宵禁状态', async () => {
    const h = createHarness({ policy: minorPolicy() });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.connect(1, 's1');
    for (let i = 0; i < 10; i += 1) {
      await h.heartbeat(1, 's1', 60);
    }

    const status = await h.admin.getPlayerStatus(1);
    assert.equal(status.userId, 1);
    assert.equal(status.realNameVerified, true);
    assert.equal(status.ageGroup, 'minor');
    assert.equal(status.todayPlayedSeconds, 600);
    assert.equal(status.weekPlayedSeconds, 600);
    assert.equal(status.currentSessionSeconds, 600);
    assert.equal(status.remainingTodaySeconds, 3000);
    assert.equal(status.remainingSeconds, 3000);
    assert.equal(status.remainingWeekSeconds, -1);
    assert.equal(status.isInCurfew, false);
    assert.equal(status.sessionId, 's1');
    assert.equal(status.lastHeartbeatAt, h.now());
    assert.equal(status.policyVersion, 'admin-test-1.0.0');
    assert.equal(status.mode, 'enforce');
  });

  test('未实名且无会话时给出安全默认值', async () => {
    const h = createHarness({ policy: minorPolicy() });
    const status = await h.admin.getPlayerStatus(999999);
    assert.equal(status.realNameVerified, false);
    assert.equal(status.ageGroup, 'unknown');
    assert.equal(status.todayPlayedSeconds, 0);
    assert.equal(status.sessionId, undefined);
    assert.equal(status.lastHeartbeatAt, 0);
  });
});

describe('管理接口：grantExemption（需审计）', () => {
  test('豁免后可在宵禁时段进入且不受时长限制', async () => {
    const h = createHarness({ startTime: FRIDAY_1200 });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    const before = await h.connect(1, 's1');
    assert.equal(before.allowed, false);
    assert.equal(before.denyReason, 'CURFEW');

    await h.admin.grantExemption(1, 60, 'gm-001');
    const exemptionAudit = findAudit(h.auditEvents, 'exemption_granted');
    assert.equal(exemptionAudit?.operator, 'gm-001');
    assert.equal(exemptionAudit?.detail?.durationMinutes, 60);

    const after = await h.connect(1, 's1');
    assert.equal(after.allowed, true);
    assert.equal(after.remainingSeconds, -1);

    const status = await h.admin.getPlayerStatus(1);
    assert.ok(status.exemptionUntil && status.exemptionUntil > h.now());

    const beat = await h.heartbeat(1, 's1', 60);
    assert.equal(beat.allowed, true);
    assert.equal(beat.action, 'none');
    assert.equal(beat.remainingSeconds, -1);
  });

  test('豁免到期后恢复限制', async () => {
    const h = createHarness({ startTime: FRIDAY_1200 });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.admin.grantExemption(1, 10, 'gm-001');

    h.advance(10 * 60 + 1);
    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'CURFEW');
  });

  test('参数校验：时长与操作人必填', async () => {
    const h = createHarness();
    await assert.rejects(() => h.admin.grantExemption(1, 0, 'gm'), /durationMinutes/);
    await assert.rejects(() => h.admin.grantExemption(1, 10, ''), /operator/);
  });
});

describe('管理接口：exportAuditLogs', () => {
  test('按时间范围导出，且包含拦截留痕', async () => {
    const h = createHarness({ policy: minorPolicy() });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.connect(1, 's1');
    const connectAt = h.now();

    h.advance(3600);
    await h.connect(2, 's2'); // 未实名 → 被拒

    const all = await h.admin.exportAuditLogs(0, h.now() + 1000);
    assert.ok(all.length >= 3);
    assert.ok(all.some((event) => event.type === 'connect'));
    assert.ok(all.some((event) => event.type === 'connect_denied'));
    assert.ok(all.every((event) => typeof event.id === 'string' && event.id.length > 0));

    const narrow = await h.admin.exportAuditLogs(connectAt, connectAt + 10);
    assert.ok(narrow.every((event) => event.timestamp <= connectAt + 10));
    assert.equal(narrow.some((event) => event.type === 'connect_denied'), false);

    await assert.rejects(() => h.admin.exportAuditLogs(100, 50), /startTime/);
  });
});

describe('管理接口：forceKick', () => {
  test('清除会话并驱动游戏服务器断开连接', async () => {
    const h = createHarness({ policy: minorPolicy() });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.connect(1, 's1');

    await h.module.forceKick(1, 'GM_ACTION');
    assert.deepEqual(h.calls.forceDisconnect, [
      { sessionId: 's1', reason: 'FORCE_KICK:GM_ACTION', gracePeriodMs: 3000 },
    ]);
    assert.equal(await h.store.getSession(1), null);
    assert.ok(findAudit(h.auditEvents, 'force_kick'));

    // 无会话时也留痕，但不报错
    await h.module.forceKick(1, 'GM_ACTION_2');
    assert.equal(h.calls.forceDisconnect.length, 1);
  });
});

describe('策略白名单：bypassRoles', () => {
  test('GM 角色不受实名校验、宵禁与时长限制', async () => {
    const h = createHarness({
      startTime: FRIDAY_1200,
      policy: { bypassRoles: ['gm'] },
    });
    const result = await h.connect(1, 's1', { roles: ['gm'] });
    assert.equal(result.allowed, true);
    assert.equal(result.remainingSeconds, -1);

    const beat = await h.heartbeat(1, 's1', 60 * 60);
    assert.equal(beat.allowed, true);
    assert.equal(beat.action, 'none');
  });
});
