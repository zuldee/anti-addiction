/**
 * userId 校验测试：userId 是数字（正整数、安全整数范围内）。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './helpers.js';
import { MAX_SAFE_USER_ID, assertUserId, isValidUserId } from '../user-id.js';
import { InvalidArgumentError } from '../errors.js';

describe('userId 校验工具', () => {
  test('合法：正整数', () => {
    for (const value of [1, 2, 10086, MAX_SAFE_USER_ID]) {
      assert.equal(isValidUserId(value), true, String(value));
      assert.equal(assertUserId(value), value);
    }
  });

  test('非法：字符串 / 0 / 负数 / 小数 / 非安全整数 / NaN / null', () => {
    const invalid: unknown[] = [
      '10086',
      '',
      0,
      -1,
      1.5,
      MAX_SAFE_USER_ID + 2,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      null,
      undefined,
      {},
    ];
    for (const value of invalid) {
      assert.equal(isValidUserId(value), false, String(value));
      assert.throws(() => assertUserId(value), InvalidArgumentError, String(value));
    }
  });

  test('字符串 ID 的报错信息会指出类型问题', () => {
    assert.throws(() => assertUserId('10086' as unknown as number), /必须是数字/);
    assert.throws(() => assertUserId(0), /必须是正整数/);
    assert.throws(() => assertUserId(1.5), /必须是整数/);
    assert.throws(() => assertUserId(MAX_SAFE_USER_ID + 2), /安全整数/);
  });
});

describe('模块接口拒绝非法 userId', () => {
  test('onPlayerConnect / onHeartbeat / checkPayment 都会抛 InvalidArgumentError', async () => {
    const h = createHarness();
    await assert.rejects(
      () => h.module.onPlayerConnect({ userId: 0, sessionId: 's1', clientIp: '10.0.0.1' }),
      /userId 必须是正整数/
    );
    await assert.rejects(
      () =>
        h.module.onPlayerConnect({
          userId: '10086' as unknown as number,
          sessionId: 's1',
          clientIp: '10.0.0.1',
        }),
      /userId 必须是数字/
    );
    await assert.rejects(
      () => h.module.onHeartbeat({ userId: 1.5, sessionId: 's1' }),
      /userId 必须是整数/
    );
    await assert.rejects(
      () => h.module.checkPayment({ userId: -1, amount: 100 }),
      /userId 必须是正整数/
    );
    await assert.rejects(() => h.admin.getPlayerStatus(0), /userId 必须是正整数/);
    await assert.rejects(() => h.module.forceKick(1.5, 'GM'), /userId 必须是整数/);
  });

  test('合法数字 userId 正常走通（含大整数 ID）', async () => {
    const h = createHarness();
    const bigId = 9007199254740991; // MAX_SAFE_INTEGER
    const ack = await h.submit(bigId, { status: 'verified', birthDate: '1990-01-01' });
    assert.equal(ack.accepted, true);
    assert.equal(ack.userId, bigId);

    const connect = await h.connect(bigId, 's1');
    assert.equal(connect.allowed, true);
    const status = await h.admin.getPlayerStatus(bigId);
    assert.equal(status.userId, bigId);
    assert.equal(status.realNameVerified, true);
  });
});
