/**
 * 运行模式（enforce / monitor / disabled）与热更新测试。
 * monitor 用于灰度：只记录「如果强制执行会拦截多少玩家」，不真正拦截。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_DAY_CURFEW,
  FRIDAY_1200,
  MINOR_BIRTH_DATE,
  createHarness,
  findAudit,
  type Harness,
} from './helpers.js';
import { ConfigError } from '../errors.js';
import type { DeepPartial, AntiAddictionPolicy } from '../types.js';

function minorPolicy(minutes = 60): DeepPartial<AntiAddictionPolicy> {
  return {
    version: 'mode-test-1.0.0',
    curfew: ALL_DAY_CURFEW,
    timeLimits: [
      { ageGroup: 'minor', dailyMinutes: minutes, weeklyMinutes: -1 },
      { ageGroup: 'adult', dailyMinutes: -1, weeklyMinutes: -1 },
    ],
    warningThresholdSeconds: 300,
  };
}

async function play(
  h: Harness,
  userId: number,
  sessionId: string,
  seconds: number,
  stepSeconds = 60
): Promise<import('../types.js').HeartbeatResult> {
  let elapsed = 0;
  let last: import('../types.js').HeartbeatResult | undefined;
  while (elapsed < seconds) {
    const step = Math.min(stepSeconds, seconds - elapsed);
    last = await h.heartbeat(userId, sessionId, step);
    elapsed += step;
  }
  assert.ok(last);
  return last;
}

describe('monitor 模式（灰度，只记录不拦截）', () => {
  test('未实名玩家可进入，但返回本应拦截的原因', async () => {
    const h = createHarness({ runtime: { mode: 'monitor' } });
    const result = await h.connect(1, 's1');

    assert.equal(result.allowed, true);
    assert.equal(result.monitorOnly, true);
    assert.equal(result.denyReason, 'NOT_VERIFIED');

    const denied = findAudit(h.auditEvents, 'connect_denied');
    assert.equal(denied?.enforcement, false);
    assert.equal(denied?.mode, 'monitor');
    assert.equal(denied?.detail?.monitorOnly, true);
  });

  test('超时的未成年人不被强制下线，但审计记录拦截量', async () => {
    const h = createHarness({ policy: minorPolicy(1), runtime: { mode: 'monitor' } });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    const connect = await h.connect(1, 's1');
    assert.equal(connect.allowed, true);
    assert.equal(connect.remainingSeconds, 60);

    const last = await play(h, 1, 's1', 120);
    assert.equal(last.allowed, true);
    assert.equal(last.action, 'none');
    assert.equal(last.monitorOnly, true);
    assert.equal(last.denyReason, 'DAILY_LIMIT_EXCEEDED');
    assert.equal(h.calls.forceDisconnect.length, 0);
    assert.equal(findAudit(h.auditEvents, 'force_disconnect'), undefined);
  });

  test('充值拦截在 monitor 模式下同样只记录', async () => {
    const h = createHarness({ runtime: { mode: 'monitor' } });
    const result = await h.module.checkPayment({ userId: 1, amount: 100 });
    assert.equal(result.allowed, true);
    assert.equal(result.monitorOnly, true);
    assert.equal(result.reason, 'NOT_VERIFIED');
    const denied = findAudit(h.auditEvents, 'payment_denied');
    assert.equal(denied?.enforcement, false);
  });
});

describe('disabled 模式', () => {
  test('连接、心跳与充值全部放行并留痕', async () => {
    const h = createHarness({ runtime: { mode: 'disabled' } });

    const connect = await h.connect(1, 's1');
    assert.equal(connect.allowed, true);
    assert.equal(connect.remainingSeconds, -1);
    assert.equal(findAudit(h.auditEvents, 'module_disabled')?.detail?.phase, 'connect');

    const beat = await h.heartbeat(1, 's1', 60);
    assert.equal(beat.allowed, true);
    assert.equal(beat.remainingSeconds, -1);
    assert.equal(beat.sessionActive, false);

    const payment = await h.module.checkPayment({ userId: 1, amount: 100 });
    assert.equal(payment.allowed, true);
  });
});

describe('策略热更新（updatePolicy）', () => {
  test('收紧每日限额后立即生效，会话中也会被拦下', async () => {
    const h = createHarness({ policy: minorPolicy(60) });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.connect(1, 's1');
    await play(h, 1, 's1', 10 * 60);

    let status = await h.admin.getPlayerStatus(1);
    assert.equal(status.remainingTodaySeconds, 3000);

    h.module.updatePolicy({
      version: 'mode-test-2.0.0',
      timeLimits: [
        { ageGroup: 'minor', dailyMinutes: 10, weeklyMinutes: -1 },
        { ageGroup: 'adult', dailyMinutes: -1, weeklyMinutes: -1 },
      ],
    });
    await new Promise((resolve) => setImmediate(resolve));

    status = await h.admin.getPlayerStatus(1);
    assert.equal(status.policyVersion, 'mode-test-2.0.0');
    assert.equal(status.remainingTodaySeconds, 0);
    assert.ok(findAudit(h.auditEvents, 'policy_updated'));

    const last = await play(h, 1, 's1', 60);
    assert.equal(last.action, 'force_disconnect');
    assert.equal(last.denyReason, 'DAILY_LIMIT_EXCEEDED');
  });

  test('深合并保留未覆盖字段', async () => {
    const h = createHarness({ policy: minorPolicy(60) });
    h.module.updatePolicy({ version: '2.0.0' });
    const policy = h.module.getPolicy();
    assert.equal(policy.version, '2.0.0');
    assert.deepEqual(policy.curfew, ALL_DAY_CURFEW);
    assert.equal(policy.warningThresholdSeconds, 300);
    assert.equal(policy.timeLimits[0]?.dailyMinutes, 60);
    // 返回的是副本，外部修改不影响内部状态
    policy.version = 'mutated';
    assert.equal(h.module.getPolicy().version, '2.0.0');
  });

  test('心跳间隔变化时同步推导失联判定阈值', async () => {
    const h = createHarness({ policy: minorPolicy(60) });
    assert.equal(h.module.getRuntimeConfig().heartbeatTimeoutSeconds, 75);

    h.module.updatePolicy({ heartbeatIntervalSeconds: 40 });
    assert.equal(h.module.getRuntimeConfig().heartbeatTimeoutSeconds, 100);
  });

  test('非法策略被拒绝且不生效', () => {
    const h = createHarness({ policy: minorPolicy(60) });
    assert.throws(
      () => h.module.updatePolicy({ heartbeatIntervalSeconds: -1 }),
      ConfigError
    );
    assert.equal(h.module.getPolicy().heartbeatIntervalSeconds, 30);
  });
});

describe('运行时配置热更新（updateRuntimeConfig）', () => {
  test('monitor → enforce 灰度切换', async () => {
    const h = createHarness({ runtime: { mode: 'monitor' } });
    const before = await h.connect(1, 's1');
    assert.equal(before.allowed, true);

    h.module.updateRuntimeConfig({ mode: 'enforce' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.module.getRuntimeConfig().mode, 'enforce');

    const after = await h.connect(2, 's2');
    assert.equal(after.allowed, false);
    assert.equal(after.denyReason, 'NOT_VERIFIED');
  });

  test('可以关闭强制下线，校验非法取值', async () => {
    const h = createHarness({ policy: minorPolicy(60) });
    h.module.updateRuntimeConfig({ forceDisconnectEnabled: false });
    assert.equal(h.module.getRuntimeConfig().forceDisconnectEnabled, false);

    assert.throws(
      () => h.module.updateRuntimeConfig({ heartbeatTimeoutSeconds: 1 }),
      ConfigError
    );
    assert.throws(
      () => h.module.updateRuntimeConfig({ mode: 'nonsense' as unknown as 'enforce' }),
      ConfigError
    );
  });
});

describe('生命周期', () => {
  test('close 之后拒绝调用', async () => {
    const h = createHarness();
    await h.module.close();
    await assert.rejects(() => h.admin.getPlayerStatus(1), /已关闭/);
    // 重复 close 幂等
    await h.module.close();
  });

  test('节点时钟与策略生效期告警不阻塞流程', async () => {
    const h = createHarness({
      policy: { version: 'future', effectiveFrom: '2099-01-01T00:00:00Z' },
      startTime: FRIDAY_1200,
    });
    const status = await h.admin.getPlayerStatus(1);
    assert.equal(status.policyVersion, 'future');
    assert.equal(status.mode, 'enforce');
  });
});
