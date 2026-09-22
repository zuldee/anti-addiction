/**
 * 实名认证对外接口测试。
 *
 * 当前版本**没有实现真实核验**，测试重点：
 *  - 未实名/未接入时的 fail-closed 行为；
 *  - `submitRealNameResult()` 这个对外入口的正确性与幂等性；
 *  - 年龄区间推导；
 *  - 隐私约束：身份证号原文、姓名原文不得落库。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADULT_BIRTH_DATE,
  ALL_DAY_CURFEW,
  MINOR_BIRTH_DATE,
  createHarness,
  findAudit,
} from './helpers.js';
import {
  StaticRealNameProvider,
  REAL_NAME_SERVICE_NOT_IMPLEMENTED,
} from '../realname/provider.js';
import { maskRealName, parseBirthDateFromIdCard, hashIdCard } from '../realname/identity.js';

describe('实名认证：未接入时的默认行为', () => {
  test('未实名玩家连接被拒绝（NOT_VERIFIED，fail-closed）', async () => {
    const h = createHarness();
    const result = await h.connect(1, 's1');

    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'NOT_VERIFIED');
    assert.equal(result.realNameVerified, false);
    assert.equal(result.ageGroup, 'unknown');
    assert.equal(result.remainingSeconds, 0);
    assert.match(result.clientMessage ?? '', /实名认证/);

    const denied = findAudit(h.auditEvents, 'connect_denied');
    assert.ok(denied);
    assert.equal(denied.reason, 'NOT_VERIFIED');
    assert.equal(denied.enforcement, true);
    assert.equal(denied.detail?.realNameSource, 'none');
  });

  test('未实名时不创建会话记录', async () => {
    const h = createHarness();
    await h.connect(1, 's1');
    assert.equal(await h.store.getSession(1), null);
  });

  test('带客户端凭证时调用提供方，默认提供方只登记 pending、不发起真实核验', async () => {
    const h = createHarness();
    const result = await h.connect(1, 's1', { realNameToken: 'client-token-abc' });

    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'NOT_VERIFIED');

    const request = findAudit(h.auditEvents, 'real_name_request');
    assert.ok(request);
    assert.equal(request.reason, REAL_NAME_SERVICE_NOT_IMPLEMENTED);
    assert.equal(request.detail?.provider, 'unimplemented');
    assert.equal(request.detail?.status, 'pending');

    const record = await h.store.getRealName(1);
    assert.ok(record);
    assert.equal(record.status, 'pending');
    assert.equal(record.ageGroup, 'unknown');
    // 凭证只保留摘要
    assert.notEqual(record.tokenDigest, 'client-token-abc');
    assert.ok(record.tokenDigest);
  });

  test('unverifiedPolicy=minor：未实名可进入但按未成年策略限制', async () => {
    const h = createHarness({
      runtime: { unverifiedPolicy: 'minor' },
      policy: { curfew: ALL_DAY_CURFEW },
    });
    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, true);
    assert.equal(result.ageGroup, 'minor');
    // 默认策略未成年人每日 60 分钟
    assert.equal(result.remainingSeconds, 3600);
  });

  test('devMode：跳过实名核验，按 devFallbackAgeGroup 处理', async () => {
    const h = createHarness({ devMode: true });
    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, true);
    assert.equal(result.ageGroup, 'adult');
    assert.equal(result.remainingSeconds, -1);
  });

  test('可注入自研实名提供方（后续接入正式实名服务的入口）', async () => {
    const provider = new StaticRealNameProvider({
      status: 'verified',
      birthDate: ADULT_BIRTH_DATE,
      provider: 'fake-eid',
    });
    const h = createHarness({ realNameProvider: provider });
    const result = await h.connect(1, 's1', { realNameToken: 'tok' });

    assert.equal(result.allowed, true);
    assert.equal(result.realNameVerified, true);
    assert.equal(result.ageGroup, 'adult');

    const record = await h.store.getRealName(1);
    assert.equal(record?.provider, 'fake-eid');
  });
});

describe('实名认证：submitRealNameResult 对外入口', () => {
  test('回填成年结果后允许连接，并返回年龄区间', async () => {
    const h = createHarness();
    const ack = await h.submit(1, {
      status: 'verified',
      birthDate: ADULT_BIRTH_DATE,
      provider: 'manual',
      requestId: 'req-1',
    });

    assert.equal(ack.accepted, true);
    assert.equal(ack.status, 'verified');
    assert.equal(ack.ageGroup, 'adult');
    assert.equal(ack.realNameVerified, true);
    assert.equal(ack.age, 35);
    assert.ok(ack.cachedUntil > h.now());

    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, true);
    assert.equal(result.ageGroup, 'adult');
    assert.equal(result.remainingSeconds, -1);
  });

  test('回填未成年结果后按未成年策略限制（周五 12:00 宵禁中）', async () => {
    const h = createHarness();
    const ack = await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });
    assert.equal(ack.ageGroup, 'minor');
    assert.equal(ack.age, 13);

    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'CURFEW');
    assert.equal(result.ageGroup, 'minor');
  });

  test('触发 onRealNameResult 回调，便于游戏服务器放行/重新鉴权', async () => {
    const h = createHarness();
    await h.submit(1, { status: 'verified', birthDate: ADULT_BIRTH_DATE });
    assert.deepEqual(h.calls.realNameResult, [{ userId: 1, status: 'verified' }]);
  });

  test('支持异步 pending → verified 两段式回填', async () => {
    const h = createHarness();
    const pending = await h.submit(1, { status: 'pending', requestId: 'req-2' });
    assert.equal(pending.accepted, true);
    assert.equal(pending.realNameVerified, false);
    assert.equal(pending.ageGroup, 'unknown');

    const rejectedConnect = await h.connect(1, 's1');
    assert.equal(rejectedConnect.allowed, false);
    assert.equal(rejectedConnect.denyReason, 'NOT_VERIFIED');

    const verified = await h.submit(1, {
      status: 'verified',
      birthDate: ADULT_BIRTH_DATE,
      requestId: 'req-2',
    });
    assert.equal(verified.realNameVerified, true);

    const allowedConnect = await h.connect(1, 's1');
    assert.equal(allowedConnect.allowed, true);
  });

  test('认证失败（rejected）仍按未实名处理', async () => {
    const h = createHarness();
    const ack = await h.submit(1, {
      status: 'rejected',
      reason: 'ID_CARD_MISMATCH',
      idCardNumber: '110101199003070000',
    });
    assert.equal(ack.accepted, true);
    assert.equal(ack.realNameVerified, false);
    assert.equal(ack.ageGroup, 'unknown');

    const result = await h.connect(1, 's1');
    assert.equal(result.allowed, false);
    assert.equal(result.denyReason, 'NOT_VERIFIED');

    const record = await h.store.getRealName(1);
    assert.equal(record?.reason, 'ID_CARD_MISMATCH');
  });

  test('入参非法时返回 accepted=false 而不是抛错', async () => {
    const h = createHarness();
    const bad = await h.module.submitRealNameResult({
      userId: 0,
      status: 'verified',
    });
    assert.equal(bad.accepted, false);
    assert.equal(bad.reason, 'INVALID_USER_ID');

    const badType = await h.module.submitRealNameResult({
      // 故意传入字符串（历史 bug：userId 曾是 string）
      userId: '10086' as unknown as number,
      status: 'verified',
    });
    assert.equal(badType.accepted, false);
    assert.equal(badType.reason, 'INVALID_USER_ID');

    const badStatus = await h.module.submitRealNameResult({
      userId: 1,
      // 故意传入非法状态
      status: 'whatever' as unknown as 'verified',
    });
    assert.equal(badStatus.accepted, false);
    assert.equal(badStatus.reason, 'INVALID_STATUS');
  });

  test('身份证号推导出生日期与年龄（18 位 / 15 位）', async () => {
    const h = createHarness();
    const ack = await h.submit(1, {
      status: 'verified',
      idCardNumber: '110101199003070000',
      realName: '张三',
    });
    assert.equal(ack.ageGroup, 'adult');
    const record = await h.store.getRealName(1);
    assert.equal(record?.birthDate, '1990-03-07');
    assert.equal(record?.maskedRealName, '张*');

    assert.equal(parseBirthDateFromIdCard('110101900307000'), '1990-03-07');
    assert.equal(parseBirthDateFromIdCard('not-an-id'), undefined);
  });

  test('隐私：身份证号与姓名原文不落库，只保留哈希与脱敏串', async () => {
    const h = createHarness({ idCardHashSalt: 'unit-test-salt' });
    const idCard = '110101201205010011';
    await h.submit(1, {
      status: 'verified',
      idCardNumber: idCard,
      realName: '李小明',
    });

    const dumped = JSON.stringify(h.store.dumpRaw());
    assert.equal(dumped.includes(idCard), false, '身份证号原文不得落库');
    assert.equal(dumped.includes('李小明'), false, '姓名原文不得落库');
    assert.equal(dumped.includes('李*明'), true);

    const record = await h.store.getRealName(1);
    assert.equal(record?.idCardHash, hashIdCard(idCard, 'unit-test-salt'));
    assert.equal(record?.birthDate, '2012-05-01');
    assert.equal(record?.ageGroup, 'minor');

    // 审计日志同样不能出现原文
    const auditDump = JSON.stringify(h.auditEvents);
    assert.equal(auditDump.includes(idCard), false);
    assert.equal(auditDump.includes('李小明'), false);
  });

  test('实名结果缓存 TTL：默认 30 天，可按运行时配置覆盖', async () => {
    const h = createHarness();
    const ack = await h.submit(1, { status: 'verified', birthDate: ADULT_BIRTH_DATE });
    assert.equal(ack.cachedUntil - h.now(), 30 * 24 * 3600 * 1000);

    // pending 使用短 TTL（默认 5 分钟），避免异步结果被长期挡住
    const pending = await h.submit(2, { status: 'pending' });
    assert.equal(pending.cachedUntil - h.now(), 5 * 60 * 1000);

    const custom = createHarness({ runtime: { realNameCacheTtlSeconds: 86400 } });
    const ackCustom = await custom.submit(1, {
      status: 'verified',
      birthDate: ADULT_BIRTH_DATE,
    });
    assert.equal(ackCustom.cachedUntil - custom.now(), 86400 * 1000);
  });

  test('缓存到期后自动回到未实名状态（无需人工清理）', async () => {
    const h = createHarness();
    await h.submit(1, { status: 'verified', birthDate: ADULT_BIRTH_DATE });
    assert.equal((await h.connect(1, 's1')).allowed, true);

    // 跳到 30 天 + 1 秒之后
    h.advance(30 * 24 * 3600 + 1);
    assert.equal((await h.module.getRealNameStatus(1)).status, 'none');
    const expired = await h.connect(1, 's2');
    assert.equal(expired.allowed, false);
    assert.equal(expired.denyReason, 'NOT_VERIFIED');
  });

  test('getRealNameStatus / clearRealNameCache', async () => {
    const h = createHarness();
    const before = await h.module.getRealNameStatus(1);
    assert.equal(before.status, 'none');
    assert.equal(before.cached, false);

    await h.submit(1, {
      status: 'verified',
      birthDate: ADULT_BIRTH_DATE,
      realName: '王五',
      provider: 'manual',
    });
    const view = await h.module.getRealNameStatus(1);
    assert.equal(view.status, 'verified');
    assert.equal(view.ageGroup, 'adult');
    assert.equal(view.cached, true);
    assert.equal(view.maskedRealName, '王*');
    assert.equal(view.idCardHashPrefix, undefined);

    await h.module.clearRealNameCache(1);
    const cleared = await h.module.getRealNameStatus(1);
    assert.equal(cleared.status, 'none');
    assert.equal(await h.store.getRealName(1), null);
  });

  test('maskRealName 脱敏规则', () => {
    assert.equal(maskRealName('张'), '张');
    assert.equal(maskRealName('张三'), '张*');
    assert.equal(maskRealName('欧阳小明'), '欧**明');
    assert.equal(maskRealName('  '), '');
  });
});
