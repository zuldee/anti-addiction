import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRedisClient, RedisStore } from '../store/redis.js';
import { createStoreKeys } from '../store/keys.js';

// 显式启用时连接本地测试 Redis；只创建、清理本测试随机前缀下的键。
test('真实 Redis：Lua 原子记账、订单去重、冲突拒绝及异常账本保护', {
  skip: process.env.ANTI_ADDICTION_TEST_REDIS !== '1',
}, async () => {
  const client = createRedisClient({ host: '127.0.0.1', port: 6379 });
  const prefix = `aa-test:${randomUUID()}:`;
  const keys = createStoreKeys(prefix);
  const store = new RedisStore(client, { keyPrefix: prefix });
  const month = keys.payment(1, '2025-05');
  const nextMonth = keys.payment(1, '2025-06');
  const first = keys.paymentOrder(1, 'first');
  const second = keys.paymentOrder(1, 'second');
  const ttl = 40 * 86400;
  try {
    const results = await Promise.all([
      store.addPayment(1, '2025-05', 5000, ttl, 'first'),
      store.addPayment(1, '2025-05', 5000, ttl, 'first'),
      store.addPayment(1, '2025-05', 5000, ttl, 'second'),
    ]);
    assert.ok(results.every((value) => value === 5000 || value === 10000));
    assert.equal(await store.getPayment(1, '2025-05'), 10000);
    assert.ok(Number(await client.eval("return redis.call('TTL', KEYS[1])", 1, month)) > 31 * 86400);
    assert.equal(await client.eval("return redis.call('TTL', KEYS[1])", 1, first), -1);
    await assert.rejects(store.addPayment(1, '2025-05', 4999, ttl, 'first'), /订单/);
    await assert.rejects(store.addPayment(1, '2025-06', 5000, ttl, 'first'), /订单/);
    assert.equal(await store.getPayment(1, '2025-06'), 0);

    await client.del(month);
    assert.equal(await store.addPayment(1, '2025-05', 5000, ttl, 'first'), 0);
    assert.equal(await client.get(month), null);

    for (const invalid of ['bad-data', '-100', '1.5', '9007199254740992']) {
      await client.set(nextMonth, invalid);
      await assert.rejects(store.getPayment(1, '2025-06'), /金额/);
      await assert.rejects(store.addPayment(1, '2025-06', 1, ttl, 'new'), /金额/);
      assert.equal(await client.get(keys.paymentOrder(1, 'new')), null);
    }
    await client.set(nextMonth, String(Number.MAX_SAFE_INTEGER));
    await assert.rejects(store.addPayment(1, '2025-06', 1, ttl, 'new'), /金额/);
    assert.equal(await client.get(nextMonth), String(Number.MAX_SAFE_INTEGER));
  } finally {
    await client.del(month, nextMonth, first, second, keys.paymentOrder(1, 'new'));
    await client.quit?.();
  }
});
