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
  cst,
} from './helpers.js';
import { DEFAULT_POLICY } from '../policy.js';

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

    await h.module.reportPayment({ userId: 1, amount: 5000, orderId: 'o1', timestamp: h.now() });
    await h.module.reportPayment({ userId: 1, amount: 5000, orderId: 'o2', timestamp: h.now() });

    const afterTwo = await h.module.checkPayment({ userId: 1, amount: 5000 });
    assert.equal(afterTwo.allowed, true);
    assert.equal(afterTwo.monthSpent, 10000);
    assert.equal(afterTwo.remainingMonthlyQuota, 10000);

    await h.module.reportPayment({ userId: 1, amount: 10000, orderId: 'o3', timestamp: h.now() });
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
    await h.module.reportPayment({ userId: 1, amount: 20000, orderId: 'may', timestamp: h.now() });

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
      () => h.module.reportPayment({ userId: 0, amount: 100, orderId: 'invalid', timestamp: h.now() }),
      /userId 必须是正整数/
    );
    await assert.rejects(
      () => h.module.reportPayment({ userId: 1.5, amount: 100, orderId: 'invalid', timestamp: h.now() }),
      /userId 必须是整数/
    );
    await assert.rejects(
      () => h.module.reportPayment({ userId: '10086' as unknown as number, amount: 100, orderId: 'invalid', timestamp: h.now() }),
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

describe('消费额度边界与订单记账', () => {
  test('生日当天按北京时间切换 8、16、18 周岁档位，缓存年龄不阻止切档', async () => {
    for (const [birthDate, before, after] of [
      ['2017-05-02', 0, 5000],
      ['2009-05-02', 5000, 10000],
      ['2007-05-02', 10000, -1],
    ] as const) {
      const h = createHarness({ startTime: cst(2025, 5, 1, 23, 59, 59) });
      await h.submit(1, { status: 'verified', birthDate });
      assert.equal((await h.module.checkPayment({ userId: 1, amount: 1 })).singleLimit, before);
      h.advance(1);
      const result = await h.module.checkPayment({ userId: 1, amount: 1 });
      assert.equal(result.singleLimit, after);
      assert.equal(result.ageGroup, after === -1 ? 'adult' : 'minor');
    }
  });

  test('同一订单重复上报只扣一次额度，金额或订单创建月份冲突时拒绝', async () => {
    const h = createHarness();
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    const payment = { userId: 1, amount: 5000, orderId: 'paid-once', timestamp: h.now() };
    await Promise.all([h.module.reportPayment(payment), h.module.reportPayment(payment)]);
    await h.module.reportPayment(payment);
    assert.equal((await h.module.checkPayment({ userId: 1, amount: 1 })).monthSpent, 5000);
    await assert.rejects(h.module.reportPayment({ ...payment, amount: 4999 }), /订单/);
    h.setTime(cst(2025, 6, 1));
    await h.module.reportPayment(payment);
    await assert.rejects(h.module.reportPayment({ ...payment, timestamp: h.now() }), /订单/);
    assert.equal((await h.module.checkPayment({ userId: 1, amount: 1 })).monthSpent, 0);
  });

  test('支付按北京时间自然月归属，不随游戏宵禁时区变化', async () => {
    const h = createHarness({ policy: { curfew: { timezone: 'UTC' } }, startTime: cst(2025, 6, 1) });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    await h.module.reportPayment({ userId: 1, amount: 5000, orderId: 'may', timestamp: cst(2025, 5, 31, 23, 59, 59) });
    assert.equal((await h.module.checkPayment({ userId: 1, amount: 5000 })).monthSpent, 0);
    await h.module.reportPayment({ userId: 1, amount: 5000, orderId: 'june', timestamp: h.now() });
    assert.equal((await h.module.checkPayment({ userId: 1, amount: 5000 })).monthSpent, 5000);
  });

  test('游戏服回拨时间后仍按订单创建月份记账，重复上报只累计一次', async () => {
    const h = createHarness({ startTime: cst(2025, 6, 1) });
    const payment = { userId: 1, amount: 5000, orderId: 'clock-rollback', timestamp: h.now() };
    h.setTime(cst(2025, 5, 31));
    await h.module.reportPayment(payment);
    await h.module.reportPayment(payment);
    assert.equal(await h.store.getPayment(1, '2025-06'), 5000);
    assert.equal(await h.store.getPayment(1, '2025-05'), 0);
  });

  test('月账本到期后，迟到的重复通知也不会重新累计', async () => {
    const h = createHarness();
    const payment = { userId: 1, amount: 5000, orderId: 'late-retry', timestamp: h.now() };
    await h.module.reportPayment(payment);
    h.advance(41 * 86400);
    await h.module.reportPayment(payment);
    assert.equal(await h.store.getPayment(1, '2025-05'), 0);
  });

  test('写入已成功但响应丢失，重试仍只累计一次', async () => {
    const h = createHarness();
    const payment = { userId: 1, amount: 5000, orderId: 'lost-ack', timestamp: h.now() };
    const addPayment = h.store.addPayment.bind(h.store);
    h.store.addPayment = async (...args) => { await addPayment(...args); throw new Error('ack lost'); };
    await assert.rejects(h.module.reportPayment(payment), /ack lost/);
    h.store.addPayment = addPayment;
    await h.module.reportPayment(payment);
    assert.equal(await h.store.getPayment(1, '2025-05'), 5000);
  });

  test('年龄已知但实名失败时，minor 降级策略也不能放行充值', async () => {
    const h = createHarness({ runtime: { unverifiedPolicy: 'minor' } });
    await h.submit(1, { status: 'rejected', age: 30 });
    const result = await h.module.checkPayment({ userId: 1, amount: 100 });
    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'NOT_VERIFIED');
  });

  test('拒绝不安全整数、非法时间和缺少订单身份的上报', async () => {
    const h = createHarness();
    await assert.rejects(h.module.checkPayment({ userId: 1, amount: Number.MAX_SAFE_INTEGER + 1 }), /amount/);
    for (const timestamp of [NaN, Infinity, -1, 1.5, 8640000000000001]) {
      await assert.rejects(h.module.checkPayment({ userId: 1, amount: 1, timestamp }), /timestamp/);
    }
    for (const orderId of ['', ' ', 12, undefined]) {
      await assert.rejects(h.module.reportPayment({ userId: 1, amount: 1, orderId, timestamp: h.now() } as any), /orderId/);
    }
    await assert.rejects(h.module.reportPayment({ userId: 1, amount: 1, orderId: 'missing-time' } as any), /timestamp/);
    for (const timestamp of [NaN, Infinity, -1, 1.5, 8640000000000001]) {
      await assert.rejects(h.module.reportPayment({ userId: 1, amount: 1, orderId: 'invalid-time', timestamp }), /timestamp/);
    }
  });

  test('配置与热更新不能放宽官方限额，非法金额不能绕过比较', async () => {
    const h = createHarness();
    for (const singleLimit of [NaN, Infinity, 1.5, -0.5, -1, 5001]) {
      const paymentLimits = structuredClone(DEFAULT_POLICY.paymentLimits);
      paymentLimits[1]!.singleLimit = singleLimit;
      assert.throws(() => h.module.updatePolicy({ paymentLimits }), /paymentLimits/);
    }
    const paymentLimits = structuredClone(DEFAULT_POLICY.paymentLimits);
    paymentLimits[1]!.singleLimit = 3000;
    paymentLimits[1]!.monthlyLimit = 12000;
    h.module.updatePolicy({ paymentLimits });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    assert.equal((await h.module.checkPayment({ userId: 1, amount: 3001 })).allowed, false);
    assert.throws(() => h.module.updateRuntimeConfig({ paymentMonthTtlSeconds: 60 }), /paymentMonthTtlSeconds/);
  });
});
