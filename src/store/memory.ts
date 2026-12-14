/**
 * 内存存储实现。
 *
 * 用途：
 *  - 单元测试；
 *  - 单机开发环境（env=development 且未配置 redis 时模块会自动降级到这里并告警）。
 *
 * 语义与 Redis 实现保持一致：所有值都以 JSON 字符串保存，支持 TTL 过期。
 * **禁止**在生产多节点环境使用——时长与会话状态无法跨节点共享。
 */
import type {
  AntiAddictionStore,
  AuditEvent,
  AuditLog,
  PlaytimeKeys,
  PlaytimeSnapshot,
  StoredExemption,
  StoredRealNameRecord,
  StoredSessionState,
} from '../types.js';
import { createStoreKeys, type StoreKeys } from './keys.js';
import { InvalidArgumentError, StoreError } from '../errors.js';

interface Entry {
  value: string;
  /** 过期时间戳（毫秒），0 表示永不过期 */
  expiresAt: number;
}

export interface MemoryStoreOptions {
  keyPrefix?: string;
  /** 内存中保留的最大审计条数，默认 50000 */
  maxAuditEvents?: number;
  /** 时钟注入，便于测试 */
  clock?: () => number;
}

export class MemoryStore implements AntiAddictionStore {
  private readonly map = new Map<string, Entry>();
  private readonly auditLog: AuditEvent[] = [];
  private readonly keys: StoreKeys;
  private readonly maxAuditEvents: number;
  private readonly clock: () => number;

  constructor(options: MemoryStoreOptions = {}) {
    this.keys = createStoreKeys(options.keyPrefix);
    this.maxAuditEvents = options.maxAuditEvents ?? 50_000;
    this.clock = options.clock ?? (() => Date.now());
  }

  private now(): number {
    return this.clock();
  }

  /** 便于断言与排查：当前键数量 */
  get size(): number {
    return this.map.size;
  }

  /**
   * 调试用：导出所有键值（含过期键）。
   * 主要用于单元测试断言"敏感原文没有落库"，请勿在生产逻辑中使用。
   */
  dumpRaw(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, entry] of this.map) {
      out[key] = entry.value;
    }
    return out;
  }

  async init(): Promise<void> {
    // 内存实现无需初始化
  }

  async close(): Promise<void> {
    this.map.clear();
    this.auditLog.length = 0;
  }

  /* ---------------- 通用 KV ---------------- */

  private read<T>(key: string, now = this.now()): T | null {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== 0 && entry.expiresAt <= now) {
      this.map.delete(key);
      return null;
    }
    try {
      return JSON.parse(entry.value) as T;
    } catch {
      this.map.delete(key);
      return null;
    }
  }

  private write(key: string, value: unknown, ttlSeconds?: number): void {
    const expiresAt =
      ttlSeconds && ttlSeconds > 0 ? this.now() + Math.floor(ttlSeconds * 1000) : 0;
    this.map.set(key, { value: JSON.stringify(value), expiresAt });
  }

  private remove(key: string): void {
    this.map.delete(key);
  }

  /** 清理过期键（避免长跑进程内存增长） */
  sweep(now = this.now()): void {
    for (const [key, entry] of this.map) {
      if (entry.expiresAt !== 0 && entry.expiresAt <= now) {
        this.map.delete(key);
      }
    }
  }

  /* ---------------- 实名 ---------------- */

  async getRealName(userId: number): Promise<StoredRealNameRecord | null> {
    return this.read<StoredRealNameRecord>(this.keys.realName(userId));
  }

  async setRealName(
    userId: number,
    record: StoredRealNameRecord,
    ttlSeconds: number
  ): Promise<void> {
    this.write(this.keys.realName(userId), record, ttlSeconds);
  }

  async deleteRealName(userId: number): Promise<void> {
    this.remove(this.keys.realName(userId));
  }

  /* ---------------- 会话 ---------------- */

  async getSession(userId: number): Promise<StoredSessionState | null> {
    return this.read<StoredSessionState>(this.keys.session(userId));
  }

  async setSession(
    userId: number,
    session: StoredSessionState,
    ttlSeconds: number
  ): Promise<void> {
    this.write(this.keys.session(userId), session, ttlSeconds);
  }

  async deleteSession(userId: number): Promise<void> {
    this.remove(this.keys.session(userId));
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
    const today = (this.read<number>(dayKey) ?? 0) + Math.max(0, Math.floor(deltaSeconds));
    const week = (this.read<number>(weekKey) ?? 0) + Math.max(0, Math.floor(deltaSeconds));
    this.write(dayKey, today, ttlSeconds);
    this.write(weekKey, week, ttlSeconds);
    return { todaySeconds: today, weekSeconds: week };
  }

  async getPlaytime(userId: number, keys: PlaytimeKeys): Promise<PlaytimeSnapshot> {
    return {
      todaySeconds: this.read<number>(this.keys.dayPlaytime(userId, keys.dayKey)) ?? 0,
      weekSeconds: this.read<number>(this.keys.weekPlaytime(userId, keys.weekKey)) ?? 0,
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
    const orderKey = this.keys.paymentOrder(userId, orderId);
    const receipt = JSON.stringify({ monthKey, amount: amountCents });
    const previous = this.read<string>(orderKey);
    if (previous !== null) {
      if (previous !== receipt) throw new InvalidArgumentError('订单已上报，金额或订单创建月份不一致');
      return this.read<number>(key) ?? 0;
    }
    const total = (this.read<number>(key) ?? 0) + amountCents;
    if (!Number.isSafeInteger(total) || total < 0) throw new StoreError('月消费累计金额超出安全整数范围');
    this.write(key, total, ttlSeconds);
    // 订单回调可以晚于月账本 TTL，去重凭证不能随月账本过期。
    this.write(orderKey, receipt);
    return total;
  }

  async getPayment(userId: number, monthKey: string): Promise<number> {
    return this.read<number>(this.keys.payment(userId, monthKey)) ?? 0;
  }

  /* ---------------- 冷却 / 豁免 ---------------- */

  async getCooldown(userId: number): Promise<number | null> {
    return this.read<number>(this.keys.cooldown(userId));
  }

  async setCooldown(userId: number, untilTs: number, ttlSeconds: number): Promise<void> {
    this.write(this.keys.cooldown(userId), untilTs, ttlSeconds);
  }

  async clearCooldown(userId: number): Promise<void> {
    this.remove(this.keys.cooldown(userId));
  }

  async getExemption(userId: number): Promise<StoredExemption | null> {
    return this.read<StoredExemption>(this.keys.exemption(userId));
  }

  async setExemption(userId: number, record: StoredExemption): Promise<void> {
    const ttl = Math.max(1, Math.ceil((record.expiresAt - this.now()) / 1000));
    this.write(this.keys.exemption(userId), record, ttl);
  }

  async clearExemption(userId: number): Promise<void> {
    this.remove(this.keys.exemption(userId));
  }

  /* ---------------- 审计 ---------------- */

  async appendAudit(
    event: AuditEvent,
    ttlSeconds: number,
    maxEvents: number
  ): Promise<void> {
    this.auditLog.push(event);
    const cutoff = event.timestamp - ttlSeconds * 1000;
    while (this.auditLog.length > 0 && this.auditLog[0]!.timestamp < cutoff) {
      this.auditLog.shift();
    }
    const cap = Math.min(maxEvents, this.maxAuditEvents);
    while (this.auditLog.length > cap) {
      this.auditLog.shift();
    }
  }

  async queryAudit(startTime: number, endTime: number, limit = 1000): Promise<AuditLog[]> {
    return this.auditLog
      .filter((event) => event.timestamp >= startTime && event.timestamp <= endTime)
      .slice(0, limit)
      .map((event) => structuredClone(event));
  }
}
