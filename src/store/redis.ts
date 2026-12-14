/**
 * Redis 存储实现。
 *
 * 要点（对应设计文档「多节点部署的会话一致性」）：
 *  - 会话状态与时长统一存 Redis，以 userId 为键，多节点共享；
 *  - 时长累加使用 Lua 脚本一次完成 INCRBY + EXPIRE，保证原子性且不会产生"无 TTL 的脏键"；
 *  - 所有值以 JSON 字符串保存，便于人工排查，也避免哈希字段漂移。
 *
 * 客户端可以是：
 *  1) 直接注入的 ioredis / node-redis 客户端（推荐：复用连接池）；
 *  2) 由模块通过动态 require('ioredis') 创建（需安装可选依赖 ioredis）。
 */
import { createRequire } from 'node:module';
import type {
  AntiAddictionStore,
  AuditEvent,
  AuditLog,
  PlaytimeKeys,
  PlaytimeSnapshot,
  RedisConfig,
  RedisLikeClient,
  StoredExemption,
  StoredRealNameRecord,
  StoredSessionState,
} from '../types.js';
import { InvalidArgumentError, StoreError } from '../errors.js';
import { createStoreKeys, type StoreKeys } from './keys.js';

/**
 * 原子累加当日 + 当周时长，并同步刷新 TTL。
 * KEYS[1] = 当日键, KEYS[2] = 当周键；ARGV[1] = 增量秒数, ARGV[2] = TTL 秒
 */
const ADD_PLAYTIME_LUA = `
local delta = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
local day = redis.call('INCRBY', KEYS[1], delta)
redis.call('EXPIRE', KEYS[1], ttl)
local week = redis.call('INCRBY', KEYS[2], delta)
redis.call('EXPIRE', KEYS[2], ttl)
return {day, week}
`;

// 同时保存月累计与永久订单凭证，避免回调重试重复记账；仅月累计设置 TTL。
const ADD_PAYMENT_LUA = `
local previous = redis.call('GET', KEYS[2])
local spent = tonumber(redis.call('GET', KEYS[1]) or '0')
if not spent or spent < 0 or spent % 1 ~= 0 or spent > 9007199254740991 then return -2 end
if previous then
  if previous ~= ARGV[3] then return -1 end
  return spent
end
local total = spent + tonumber(ARGV[1])
if total > 9007199254740991 then return -2 end
redis.call('MSET', KEYS[1], string.format('%.0f', total), KEYS[2], ARGV[3])
redis.call('EXPIRE', KEYS[1], ARGV[2])
return total
`;

export interface RedisStoreOptions extends RedisConfig {
  keyPrefix?: string;
}

export class RedisStore implements AntiAddictionStore {
  private readonly client: RedisLikeClient;
  private readonly keys: StoreKeys;
  private readonly ownsClient: boolean;

  constructor(client: RedisLikeClient, options: { keyPrefix?: string; ownsClient?: boolean } = {}) {
    if (!client) {
      throw new StoreError('RedisStore 需要一个 Redis 客户端');
    }
    this.client = client;
    this.keys = createStoreKeys(options.keyPrefix);
    this.ownsClient = options.ownsClient === true;
  }

  async init(): Promise<void> {
    // ioredis 在构造时自动连接；这里只做一次可用性探测
    try {
      await this.client.get(`${this.keys.prefix}__healthcheck__`);
    } catch (err) {
      throw new StoreError('Redis 不可用', { error: String(err) });
    }
  }

  async close(): Promise<void> {
    if (!this.ownsClient) return;
    try {
      if (this.client.quit) {
        await this.client.quit();
      } else if (this.client.disconnect) {
        this.client.disconnect();
      }
    } catch {
      // 关闭失败不影响主流程
    }
  }

  /* ---------------- 内部工具 ---------------- */

  private async readJson<T>(key: string): Promise<T | null> {
    const raw = await this.client.get(key);
    if (raw === null || raw === undefined) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  private async writeJson(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
    const payload = JSON.stringify(value);
    if (ttlSeconds && ttlSeconds > 0) {
      await this.client.set(key, payload, 'EX', Math.max(1, Math.floor(ttlSeconds)));
    } else {
      await this.client.set(key, payload);
    }
  }

  /* ---------------- 实名 ---------------- */

  async getRealName(userId: number): Promise<StoredRealNameRecord | null> {
    return this.readJson<StoredRealNameRecord>(this.keys.realName(userId));
  }

  async setRealName(
    userId: number,
    record: StoredRealNameRecord,
    ttlSeconds: number
  ): Promise<void> {
    await this.writeJson(this.keys.realName(userId), record, ttlSeconds);
  }

  async deleteRealName(userId: number): Promise<void> {
    await this.client.del(this.keys.realName(userId));
  }

  /* ---------------- 会话 ---------------- */

  async getSession(userId: number): Promise<StoredSessionState | null> {
    return this.readJson<StoredSessionState>(this.keys.session(userId));
  }

  async setSession(
    userId: number,
    session: StoredSessionState,
    ttlSeconds: number
  ): Promise<void> {
    await this.writeJson(this.keys.session(userId), session, ttlSeconds);
  }

  async deleteSession(userId: number): Promise<void> {
    await this.client.del(this.keys.session(userId));
  }

  /* ---------------- 时长 ---------------- */

  async addPlaytime(
    userId: number,
    keys: PlaytimeKeys,
    deltaSeconds: number,
    ttlSeconds: number
  ): Promise<PlaytimeSnapshot> {
    const dayKey = this.keys.dayPlaytime(userId, keys.dayKey);
    const weekKey = this.keys.weekPlaytime(userId, keys.weekKey);
    const delta = Math.max(0, Math.floor(deltaSeconds));
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const raw = await this.client.eval(ADD_PLAYTIME_LUA, 2, dayKey, weekKey, delta, ttl);
    const tuple = Array.isArray(raw) ? (raw as Array<number | string>) : [];
    return {
      todaySeconds: Number(tuple[0] ?? 0),
      weekSeconds: Number(tuple[1] ?? 0),
    };
  }

  async getPlaytime(userId: number, keys: PlaytimeKeys): Promise<PlaytimeSnapshot> {
    const [today, week] = await Promise.all([
      this.client.get(this.keys.dayPlaytime(userId, keys.dayKey)),
      this.client.get(this.keys.weekPlaytime(userId, keys.weekKey)),
    ]);
    return {
      todaySeconds: Number(today ?? 0) || 0,
      weekSeconds: Number(week ?? 0) || 0,
    };
  }

  /* ---------------- 充值 ---------------- */

  async addPayment(
    userId: number,
    monthKey: string,
    amountCents: number,
    ttlSeconds: number,
    orderId: string
  ): Promise<number> {
    const key = this.keys.payment(userId, monthKey);
    const total = Number(await this.client.eval(
      ADD_PAYMENT_LUA,
      2,
      key,
      this.keys.paymentOrder(userId, orderId),
      amountCents,
      Math.max(1, Math.floor(ttlSeconds)),
      JSON.stringify({ monthKey, amount: amountCents })
    ));
    if (total === -1) throw new InvalidArgumentError('订单已上报，金额或订单创建月份不一致');
    if (!Number.isSafeInteger(total) || total < 0) throw new StoreError('月消费累计金额非法或超出安全整数范围');
    return total;
  }

  async getPayment(userId: number, monthKey: string): Promise<number> {
    const raw = await this.client.get(this.keys.payment(userId, monthKey));
    const total = Number(raw ?? 0);
    if ((raw !== null && !/^\d+$/.test(raw)) || !Number.isSafeInteger(total) || total < 0) {
      throw new StoreError('月消费累计金额非法');
    }
    return total;
  }

  /* ---------------- 冷却 / 豁免 ---------------- */

  async getCooldown(userId: number): Promise<number | null> {
    const raw = await this.client.get(this.keys.cooldown(userId));
    if (raw === null || raw === undefined) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  async setCooldown(userId: number, untilTs: number, ttlSeconds: number): Promise<void> {
    await this.writeJson(this.keys.cooldown(userId), untilTs, ttlSeconds);
  }

  async clearCooldown(userId: number): Promise<void> {
    await this.client.del(this.keys.cooldown(userId));
  }

  async getExemption(userId: number): Promise<StoredExemption | null> {
    return this.readJson<StoredExemption>(this.keys.exemption(userId));
  }

  async setExemption(userId: number, record: StoredExemption): Promise<void> {
    const ttl = Math.max(1, Math.ceil((record.expiresAt - Date.now()) / 1000));
    await this.writeJson(this.keys.exemption(userId), record, ttl);
  }

  async clearExemption(userId: number): Promise<void> {
    await this.client.del(this.keys.exemption(userId));
  }

  /* ---------------- 审计 ---------------- */

  async appendAudit(
    event: AuditEvent,
    ttlSeconds: number,
    maxEvents: number
  ): Promise<void> {
    const key = this.keys.audit();
    await this.client.zadd(key, event.timestamp, JSON.stringify(event));
    // 裁剪：过期数据 + 超出上限的数据
    await this.client.zremrangebyscore(key, 0, event.timestamp - ttlSeconds * 1000);
    await this.client.zremrangebyrank(key, 0, -(Math.max(1, maxEvents) + 1));
  }

  async queryAudit(startTime: number, endTime: number, limit = 1000): Promise<AuditLog[]> {
    const raw = await this.client.zrangebyscore(
      this.keys.audit(),
      startTime,
      endTime,
      'LIMIT',
      0,
      limit
    );
    const out: AuditLog[] = [];
    for (const item of raw) {
      try {
        out.push(JSON.parse(item) as AuditLog);
      } catch {
        // 忽略脏数据
      }
    }
    return out;
  }
}

/**
 * 用 RedisConfig 创建客户端。
 * 优先使用注入的 client；否则动态 require('ioredis')（可选依赖）。
 */
export function createRedisClient(config: RedisConfig): RedisLikeClient {
  if (config.client) return config.client;
  let mod: unknown;
  try {
    // 使用 createRequire 以便在 ESM 下同步加载 CJS 依赖；避免把 ioredis 变成硬依赖
    const requireFn = createRequire(`${process.cwd()}/package.json`);
    mod = requireFn('ioredis');
  } catch (err) {
    throw new StoreError(
      '未找到 ioredis：请安装可选依赖 ioredis，或通过 redis.client 注入已有 Redis 客户端',
      { error: String(err) }
    );
  }
  const ctor = (mod as { default?: unknown }).default ?? mod;
  if (typeof ctor !== 'function') {
    throw new StoreError('ioredis 模块结构异常，无法创建客户端');
  }
  const options: Record<string, unknown> = {
    host: config.host,
    port: config.port,
  };
  if (config.password !== undefined) options.password = config.password;
  if (config.db !== undefined) options.db = config.db;
  if (config.tls === true) options.tls = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (ctor as new (opts: Record<string, unknown>) => RedisLikeClient)(options);
}
