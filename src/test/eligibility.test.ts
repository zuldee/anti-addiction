import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FRIDAY_1200,
  FRIDAY_2030,
  MINOR_BIRTH_DATE,
  createHarness,
} from './helpers.js';

describe('短连接准入判定', () => {
  test('未成年人在宵禁时拒绝，允许窗口内放行，且不创建会话', async () => {
    const h = createHarness({ startTime: FRIDAY_1200 });
    await h.submit(1, { status: 'verified', birthDate: MINOR_BIRTH_DATE });

    const denied = await h.module.checkPlayEligibility({ userId: 1 });
    assert.equal(denied.allowed, false);
    assert.equal(denied.denyReason, 'CURFEW');
    assert.equal(denied.remainingSeconds, 0);
    assert.equal(denied.isInCurfew, true);
    assert.equal(await h.store.getSession(1), null);

    h.setTime(FRIDAY_2030);
    const allowed = await h.module.checkPlayEligibility({ userId: 1 });
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.denyReason, undefined);
    assert.ok(allowed.remainingSeconds > 0);
    assert.equal(allowed.isInCurfew, false);
    assert.equal(await h.store.getSession(1), null);
  });

  test('未实名用户被拒绝，disabled 模式直接放行', async () => {
    const enforced = createHarness({ startTime: FRIDAY_2030 });
    const denied = await enforced.module.checkPlayEligibility({ userId: 2 });
    assert.equal(denied.allowed, false);
    assert.equal(denied.denyReason, 'NOT_VERIFIED');

    const disabled = createHarness({ runtime: { mode: 'disabled' } });
    const allowed = await disabled.module.checkPlayEligibility({ userId: 2 });
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.remainingSeconds, -1);
  });
});
