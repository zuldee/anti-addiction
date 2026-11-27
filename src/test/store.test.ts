/**
 * 存储层测试：
 *  - RedisStore 的键布局、原子累加、JSON 序列化、审计查询（用假客户端驱动）；
 *  - 通过 createAntiAddictionModule 注入 redis 客户端的端到端路径；
 *  - 生产环境缺少持久化存储时 fail-closed。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { RedisLikeClient, StoredSessionState } from '../types.js';
import { RedisStore } from '../store/redis.js';
import { createAntiAddictionModule } from '../module.js';
import { ConfigError } from '../errors.js';
import { ALL_DAY_CURFEW, MINOR_BIRTH_DATE, cst } from './helpers.js';

/** 只实现模块真正用到命令的假 Redis 客户端 */
class FakeRedis implements RedisLikeClient {
  readonly strings = new Map<string, string>();
  readonly ttls = new Map<string, number>();
  readonly zsets = new Map<string, Array<{ score: number; member: string }>>();
  readonly evalCalls: Array<{ numKeys: number; args: Array<string | number> }> = [];
  quitCalls = 0;

  async get(key: string): Promise<string | null> {
    return this.strings.get(key) ?? null;
  }

  async set(key: string, value: string, ...rest: unknown[]): Promise<unknown> {
    this.strings.set(key, value);
    if (typeof rest[0] === 'string' && rest[0].toUpperCase() === 'EX') {
      this.ttls.set(key, Number(rest[1]));
    }
    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    let removed = 0;
    for (const key of keys) {
      if (this.strings.delete(key)) removed += 1;
      this.ttls.delete(key);
      this.zsets.delete(key);
    }
    return removed;
  }

  async incrby(key: string, increment: number): Promise<number> {
    const next = Number(this.strings.get(key) ?? 0) + increment;
    this.strings.set(key, String(next));
    return next;
  }

  async expire(key: string, seconds: number): Promise<unknown> {
    this.ttls.set(key, seconds);
    return 1;
  }

  async eval(_script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown> {
    this.evalCalls.push({ numKeys, args });
    const keys = args.slice(0, numKeys).map((value) => String(value));
    const argv = args.slice(numKeys);
    const delta = Number(argv[0]);
    const ttl = Number(argv[1]);
    if (argv.length === 3) {
      const receipt = String(argv[2]);
      const previous = this.strings.get(keys[1]!);
      const spent = Number(this.strings.get(keys[0]!) ?? 0);
      if (previous !== undefined) return previous === receipt ? spent : -1;
      const total = spent + delta;
      if (!Number.isSafeInteger(total) || total < 0) return -2;
      this.strings.set(keys[0]!, String(total));
      this.strings.set(keys[1]!, receipt);
      this.ttls.set(keys[0]!, ttl);
      return total;
    }
    return keys.map((key) => {
      const next = Number(this.strings.get(key) ?? 0) + delta;
      this.strings.set(key, String(next));
      this.ttls.set(key, ttl);
      return next;
    });
  }

  async zadd(key: string, score: number, member: string): Promise<unknown> {
    const list = this.zsets.get(key) ?? [];
    if (!list.some((item) => item.member === member)) list.push({ score, member });
    list.sort((a, b) => a.score - b.score);
    this.zsets.set(key, list);
    return 1;
  }

  async zrangebyscore(
    key: string,
    min: string | number,
    max: string | number,
    _limitFlag?: string,
    offset = 0,
    count = -1
  ): Promise<string[]> {
    const list = (this.zsets.get(key) ?? []).filter(
      (item) => item.score >= Number(min) && item.score <= Number(max)
    );
    const sliced = count >= 0 ? list.slice(offset, offset + count) : list.slice(offset);
    return sliced.map((item) => item.member);
  }

  async zremrangebyscore(
    key: string,
    min: string | number,
    max: string | number
  ): Promise<unknown> {
    const list = (this.zsets.get(key) ?? []).filter(
      (item) => !(item.score >= Number(min) && item.score <= Number(max))
    );
    this.zsets.set(key, list);
    return 0;
  }

  async zremrangebyrank(key: string, start: number, stop: number): Promise<unknown> {
    const list = this.zsets.get(key) ?? [];
    const from = start < 0 ? Math.max(0, list.length + start) : start;
    let to = stop < 0 ? list.length + stop : stop;
    if (to >= list.length) to = list.length - 1;
    if (to < from || from >= list.length) return 0;
    list.splice(from, to - from + 1);
    this.zsets.set(key, list);
    return to - from + 1;
  }

  async quit(): Promise<unknown> {
    this.quitCalls += 1;
    return 'OK';
  }
}

describe('RedisStore：键布局与原子累加', () => {
  test('addPlaytime 用 Lua 脚本同时累加当日/当周并刷新 TTL', async () => {
    const client = new FakeRedis();
    const store = new RedisStore(client, { keyPrefix: 'aa:' });

    const snapshot = await store.addPlaytime(
      1,
      { dayKey: '2025-05-02', weekKey: '2025-W18' },
      30,
      8 * 24 * 3600
    );

    assert.deepEqual(snapshot, { todaySeconds: 30, weekSeconds: 30 });
    assert.equal(client.strings.get('aa:pt:1:d:2025-05-02'), '30');
    assert.equal(client.strings.get('aa:pt:1:w:2025-W18'), '30');
    assert.equal(client.ttls.get('aa:pt:1:d:2025-05-02'), 8 * 24 * 3600);
    assert.equal(client.evalCalls.length, 1);
    assert.equal(client.evalCalls[0]?.numKeys, 2);
    assert.deepEqual(client.evalCalls[0]?.args, [
      'aa:pt:1:d:2025-05-02',
      'aa:pt:1:w:2025-W18',
      30,
      8 * 24 * 3600,
    ]);

    const second = await store.addPlaytime(
      1,
      { dayKey: '2025-05-02', weekKey: '2025-W18' },
      45,
      8 * 24 * 3600
    );
    assert.deepEqual(second, { todaySeconds: 75, weekSeconds: 75 });

    const read = await store.getPlaytime(1, {
      dayKey: '2025-05-02',
      weekKey: '2025-W18',
    });
    assert.deepEqual(read, { todaySeconds: 75, weekSeconds: 75 });

    // 跨天：新的一天从 0 开始，周累计保留
    const nextDay = await store.addPlaytime(
      1,
      { dayKey: '2025-05-03', weekKey: '2025-W18' },
      10,
      8 * 24 * 3600
    );
    assert.deepEqual(nextDay, { todaySeconds: 10, weekSeconds: 85 });
  });

  test('会话与实名记录按 JSON 往返，删除干净', async () => {
    const client = new FakeRedis();
    const store = new RedisStore(client);

    const session: StoredSessionState = {
      userId: 1,
      sessionId: 's1',
      nodeId: 'node-a',
      startedAt: 1000,
      lastHeartbeatAt: 2000,
      sessionSeconds: 42,
      dayKey: '2025-05-02',
      weekKey: '2025-W18',
      todayPlayedSeconds: 42,
      weekPlayedSeconds: 42,
      ageGroup: 'minor',
      realNameVerified: true,
      warned: false,
      forceDisconnectIssued: false,
      inCurfew: false,
    };
    await store.setSession(1, session, 3600);
    assert.equal(client.ttls.get('aa:session:1'), 3600);
    assert.deepEqual(await store.getSession(1), session);
    await store.deleteSession(1);
    assert.equal(await store.getSession(1), null);

    await store.setRealName(
      1,
      {
        userId: 1,
        status: 'verified',
        ageGroup: 'adult',
        age: 35,
        verifiedAt: 1000,
        updatedAt: 1000,
      },
      30 * 24 * 3600
    );
    assert.equal((await store.getRealName(1))?.ageGroup, 'adult');
    await store.deleteRealName(1);
    assert.equal(await store.getRealName(1), null);
  });

  test('充值累计、冷却与豁免', async () => {
    const client = new FakeRedis();
    const store = new RedisStore(client);

    assert.equal(await store.addPayment(1, '2025-05', 5000, 40 * 24 * 3600, 'first'), 5000);
    assert.equal(await store.addPayment(1, '2025-05', 1500, 40 * 24 * 3600, 'second'), 6500);
    assert.equal(await store.getPayment(1, '2025-05'), 6500);
    assert.equal(await store.getPayment(1, '2025-06'), 0);
    assert.equal(client.ttls.get('aa:pay:1:2025-05'), 40 * 24 * 3600);

    await store.setCooldown(1, 1_700_000_000_000, 300);
    assert.equal(await store.getCooldown(1), 1_700_000_000_000);
    await store.clearCooldown(1);
    assert.equal(await store.getCooldown(1), null);

    await store.setExemption(1, {
      userId: 1,
      expiresAt: Date.now() + 60_000,
      operator: 'gm',
      grantedAt: Date.now(),
    });
    assert.equal((await store.getExemption(1))?.operator, 'gm');
    await store.clearExemption(1);
    assert.equal(await store.getExemption(1), null);
  });

  test('审计日志按分数区间查询并裁剪', async () => {
    const client = new FakeRedis();
    const store = new RedisStore(client);
    const base = { env: 'production' as const, nodeId: 'n1', policyVersion: '1', mode: 'enforce' as const, enforcement: true };

    await store.appendAudit({ ...base, id: 'a', type: 'connect', timestamp: 1000 }, 3600, 100);
    await store.appendAudit({ ...base, id: 'b', type: 'connect_denied', timestamp: 2000 }, 3600, 100);
    await store.appendAudit({ ...base, id: 'c', type: 'force_disconnect', timestamp: 3000 }, 3600, 100);

    const ranged = await store.queryAudit(1500, 2500);
    assert.deepEqual(ranged.map((event) => event.id), ['b']);

    // 超出上限时裁剪最早的记录
    await store.appendAudit({ ...base, id: 'd', type: 'connect', timestamp: 4000 }, 3600, 3);
    const all = await store.queryAudit(0, 10_000);
    assert.deepEqual(all.map((event) => event.id), ['b', 'c', 'd']);

    // 超期记录被清理
    await store.appendAudit({ ...base, id: 'e', type: 'connect', timestamp: 10_000_000 }, 10, 100);
    const afterTtl = await store.queryAudit(0, 20_000_000);
    assert.equal(afterTtl.some((event) => event.id === 'a'), false);
    assert.equal(afterTtl.some((event) => event.id === 'e'), true);
  });
});

describe('存储注入：通过 config.redis.client 复用已有连接', () => {
  test('端到端跑通连接/心跳，键带自定义前缀', async () => {
    const client = new FakeRedis();
    const module = createAntiAddictionModule({
      env: 'production',
      policy: { version: 'redis-test', curfew: ALL_DAY_CURFEW },
      redis: { host: '127.0.0.1', port: 6379, keyPrefix: 'game:aa:', client },
      clock: () => cst(2025, 5, 2, 12, 0, 0),
      logger: { level: 'error' },
    });
    await module.ready();

    await module.submitRealNameResult({
      userId: 1,
      status: 'verified',
      birthDate: MINOR_BIRTH_DATE,
    });
    assert.ok(client.strings.has('game:aa:rn:1'));

    const connect = await module.onPlayerConnect({
      userId: 1,
      sessionId: 's1',
      clientIp: '10.0.0.1',
      timestamp: cst(2025, 5, 2, 12, 0, 0),
    });
    assert.equal(connect.allowed, true);
    assert.ok(client.strings.has('game:aa:session:1'));

    const beat = await module.onHeartbeat({
      userId: 1,
      sessionId: 's1',
      timestamp: cst(2025, 5, 2, 12, 1, 0),
    });
    assert.equal(beat.todayPlayedSeconds, 60);
    assert.equal(client.strings.get('game:aa:pt:1:d:2025-05-02'), '60');
    assert.equal(client.strings.get('game:aa:pt:1:w:2025-W18'), '60');

    // 注入的客户端由使用方管理生命周期，模块不应关闭它
    await module.close();
    assert.equal(client.quitCalls, 0);
  });

  test('生产环境缺少 redis/store 时 fail-closed（拒绝创建模块）', () => {
    assert.throws(
      () =>
        createAntiAddictionModule({
          env: 'production',
          policy: {},
          logger: { level: 'error' },
        }),
      ConfigError
    );
  });

  test('开发环境允许内存降级', async () => {
    const module = createAntiAddictionModule({
      env: 'development',
      policy: { curfew: ALL_DAY_CURFEW },
      clock: () => cst(2025, 5, 2, 12, 0, 0),
      logger: { level: 'error' },
    });
    const status = await module.admin.getPlayerStatus(1);
    assert.equal(status.todayPlayedSeconds, 0);
    await module.close();
  });
});
