/**
 * Redis / 内存存储的键名规则。
 *
 * 统一在存储层做前缀拼接，业务层只关心 userId 与逻辑键（day/week/month），
 * 便于多环境共用同一个 Redis 实例（不同 keyPrefix 隔离）。
 */
export const DEFAULT_KEY_PREFIX = 'aa:';

export interface StoreKeys {
  readonly prefix: string;
  realName(userId: number): string;
  session(userId: number): string;
  dayPlaytime(userId: number, dayKey: string): string;
  weekPlaytime(userId: number, weekKey: string): string;
  payment(userId: number, monthKey: string): string;
  paymentOrder(userId: number, orderId: string): string;
  cooldown(userId: number): string;
  exemption(userId: number): string;
  audit(): string;
}

export function createStoreKeys(prefix: string = DEFAULT_KEY_PREFIX): StoreKeys {
  const p = prefix;
  return {
    prefix: p,
    realName: (userId) => `${p}rn:${userId}`,
    session: (userId) => `${p}session:${userId}`,
    dayPlaytime: (userId, dayKey) => `${p}pt:${userId}:d:${dayKey}`,
    weekPlaytime: (userId, weekKey) => `${p}pt:${userId}:w:${weekKey}`,
    payment: (userId, monthKey) => `${p}pay:${userId}:${monthKey}`,
    paymentOrder: (userId, orderId) => `${p}pay-order:${userId}:${orderId}`,
    cooldown: (userId) => `${p}cd:${userId}`,
    exemption: (userId) => `${p}ex:${userId}`,
    audit: () => `${p}audit`,
  };
}
