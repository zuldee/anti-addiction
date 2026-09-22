/**
 * 充值限制测试：按年龄段的单笔/月度限额、未实名拒绝、成年人不限制、上报累计。
 * 金额单位统一为「分」。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADULT_BIRTH_DATE,
  MINOR_BIRTH_DATE,
  TEEN_BIRTH_DATE,
  createHarness,
  findAudit,
} from './helpers.js';

describe('充值限制：未实名', () => {
  test('未实名玩家不允许充值', async () => {
    const h = createHarness();
    const result = await h.module.checkPayment({ userId: 1, amount: 100 });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'NOT_VERIFIED');
    assert.match(result.clientMessage ?? '', /实名认证/);
    assert.ok(findAudit(h.auditEvents, 'payment_denied'));
  });

  test('unverifiedPolicy=minor 且年龄未知时按最严档（不可充值）处理', async () => {
    const h = createHarness({ runtime: { unverifiedPolicy: 'minor' } });
    const result = await h.module.checkPayment({ userId: 1, amount: 100 });
    assert.equal(result.allowed, false);
    assert.equal(result.ageGroup, 'minor');
    assert.equal(result.singleLimit, 0);
    assert.equal(result.monthlyLimit, 0);
  });

  test('devMode 下未实名按成年处理', async () => {
    const h = createHarness({ devMode: true });
    const result = await h.module.checkPayment({ userId: 1, amount: 10000 });
    assert.equal(result.allowed, true);
    assert.equal(result.monthlyLimit, -1);
  });
});

describe('充值限制：未成年人档位', () => {
  test('13 岁（8-15 档）：单笔 50 元、月累计 200 元', async () => {
    const h = createHarness();
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    const tooMuch = await h.module.checkPayment({ userId: 1, amount: 6000 });
    assert.equal(tooMuch.allowed, false);
    assert.equal(tooMuch.reason, 'SINGLE_LIMIT_EXCEEDED');
    assert.equal(tooMuch.singleLimit, 5000);
    assert.equal(tooMuch.monthlyLimit, 20000);
    assert.match(tooMuch.clientMessage ?? '', /单笔限额/);

    const ok = await h.module.checkPayment({ userId: 1, amount: 5000 });
    assert.equal(ok.allowed, true);
    assert.equal(ok.monthSpent, 0);
    assert.equal(ok.remainingMonthlyQuota, 20000);
  });

  test('月度累计：上报后额度递减，超出后拒绝', async () => {
    const h = createHarness();
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    await h.module.reportPayment({ userId: 1, amount: 5000, orderId: 'o1' });
    await h.module.reportPayment({ userId: 1, amount: 5000, orderId: 'o2' });

    const afterTwo = await h.module.checkPayment({ userId: 1, amount: 5000 });
    assert.equal(afterTwo.allowed, true);
    assert.equal(afterTwo.monthSpent, 10000);
    assert.equal(afterTwo.remainingMonthlyQuota, 10000);

    await h.module.reportPayment({ userId: 1, amount: 10000, orderId: 'o3' });
    const exhausted = await h.module.checkPayment({ userId: 1, amount: 100 });
    assert.equal(exhausted.allowed, false);
    assert.equal(exhausted.reason, 'MONTHLY_LIMIT_EXCEEDED');
    assert.equal(exhausted.monthSpent, 20000);
    assert.equal(exhausted.remainingMonthlyQuota, 0);
    assert.match(exhausted.clientMessage ?? '', /本月累计充值已达上限/);

    const report = findAudit(h.auditEvents, 'payment_reported');
    assert.equal(report?.detail?.monthSpent, 5000);
  });

  test('17 岁（16-17 档）：单笔 100 元、月累计 400 元', async () => {
    const h = createHarness();
    await h.submit(1, { status: 'verified', birthDate: TEEN_BIRTH_DATE });

    const result = await h.module.checkPayment({ userId: 1, amount: 10000 });
    assert.equal(result.allowed, true);
    assert.equal(result.age, 16);
    assert.equal(result.singleLimit, 10000);
    assert.equal(result.monthlyLimit, 40000);

    const tooMuch = await h.module.checkPayment({ userId: 1, amount: 10001 });
    assert.equal(tooMuch.allowed, false);
    assert.equal(tooMuch.reason, 'SINGLE_LIMIT_EXCEEDED');
  });

  test('未满 8 周岁不可充值', async () => {
    const h = createHarness();
    await h.submit(1, { status: 'verified', birthDate: '2020-03-01' });
    const result = await h.module.checkPayment({ userId: 1, amount: 100 });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'SINGLE_LIMIT_EXCEEDED');
    assert.equal(result.singleLimit, 0);
  });
});

describe('充值限制：成年人与开关', () => {
  test('成年人不限制单笔与月度额度', async () => {
    const h = createHarness();
    await h.submit(1, { status: 'verified', birthDate: ADULT_BIRTH_DATE });
    const result = await h.module.checkPayment({ userId: 1, amount: 100_000_00 });
    assert.equal(result.allowed, true);
    assert.equal(result.singleLimit, -1);
    assert.equal(result.monthlyLimit, -1);
    assert.equal(result.remainingMonthlyQuota, -1);
  });

  test('paymentLimitEnabled=false 时直接放行', async () => {
    const h = createHarness({ runtime: { paymentLimitEnabled: false } });
    const result = await h.module.checkPayment({ userId: 1, amount: 100_000_00 });
    assert.equal(result.allowed, true);
    assert.equal(result.monthlyLimit, -1);
  });

  test('月累计按自然月隔离（跨月重置）', async () => {
    const h = createHarness();
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.module.reportPayment({ userId: 1, amount: 20000 });

    const may = await h.module.checkPayment({ userId: 1, amount: 100 });
    assert.equal(may.allowed, false);
    assert.equal(may.reason, 'MONTHLY_LIMIT_EXCEEDED');

    // 跨到下个月：月累计重置；实名缓存在默认 30 天 TTL 内仍有效（无需重新核验）
    h.setTime(Date.parse('2025-06-01T10:00:00+08:00'));
    assert.equal((await h.module.getRealNameStatus(1)).status, 'verified');
    const june = await h.module.checkPayment({ userId: 1, amount: 5000 });
    assert.equal(june.allowed, true);
    assert.equal(june.monthSpent, 0);
    assert.equal(june.remainingMonthlyQuota, 20000);
  });

  test('金额非法时抛 InvalidArgumentError', async () => {
    const h = createHarness();
    await assert.rejects(
      () => h.module.checkPayment({ userId: 1, amount: -1 }),
      /amount 必须是正数/
    );
    await assert.rejects(
      () => h.module.checkPayment({ userId: 1, amount: 1.5 }),
      /amount 必须是整数/
    );
    await assert.rejects(
      () => h.module.reportPayment({ userId: 0, amount: 100 }),
      /userId 必须是正整数/
    );
    await assert.rejects(
      () => h.module.reportPayment({ userId: 1.5, amount: 100 }),
      /userId 必须是整数/
    );
    await assert.rejects(
      () => h.module.reportPayment({ userId: '10086' as unknown as number, amount: 100 }),
      /userId 必须是数字/
    );
  });
});

describe('模块运行模式：disabled 时充值不拦截', () => {
  test('disabled 模式直接放行', async () => {
    const h = createHarness({ runtime: { mode: 'disabled' } });
    const result = await h.module.checkPayment({ userId: 1, amount: 100 });
    assert.equal(result.allowed, true);
    assert.equal(result.singleLimit, -1);
  });
});
