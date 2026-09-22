/**
 * 存储工厂：根据配置选择 Redis / 内存实现。
 */
import type { AntiAddictionStore, Env, RedisConfig, LoggerConfig } from '../types.js';
import type { Logger } from '../logger.js';
import { MemoryStore } from './memory.js';
import { RedisStore, createRedisClient } from './redis.js';

export interface CreateStoreOptions {
  env: Env;
  devMode: boolean;
  store?: AntiAddictionStore;
  redis?: RedisConfig;
  logger: Logger;
  /** 内存实现的审计条数上限 */
  maxAuditEvents: number;
  logConfig?: LoggerConfig;
}

export interface CreatedStore {
  store: AntiAddictionStore;
  /** 存储类型，便于排查与审计 */
  kind: 'redis' | 'memory' | 'injected';
  /** 需要调用 ready() 等待初始化的异步存储（redis） */
  ready: Promise<void>;
}

export function createStore(options: CreateStoreOptions): CreatedStore {
  if (options.store) {
    return {
      store: options.store,
      kind: 'injected',
      ready: Promise.resolve(options.store.init?.() ?? undefined),
    };
  }

  if (options.redis) {
    const client = createRedisClient(options.redis);
    const store = new RedisStore(client, {
      keyPrefix: options.redis.keyPrefix,
      ownsClient: options.redis.client === undefined,
    });
    return {
      store,
      kind: 'redis',
      ready: Promise.resolve(store.init()).catch((err) => {
        options.logger.error('Redis 存储初始化失败，防沉迷模块将不可用', { error: String(err) });
        throw err;
      }),
    };
  }

  // 走到这里说明是 development/staging 或 devMode 且未配置 redis（normalizeConfig 已拦住 production）
  options.logger.warn(
    '未配置 redis，防沉迷模块降级为内存存储：仅适用于单机开发/调试，重启即丢失且无法跨节点共享',
    { env: options.env, devMode: options.devMode }
  );
  const store = new MemoryStore({ maxAuditEvents: options.maxAuditEvents });
  return { store, kind: 'memory', ready: Promise.resolve() };
}

export { MemoryStore } from './memory.js';
export { RedisStore, createRedisClient } from './redis.js';
export { createStoreKeys, DEFAULT_KEY_PREFIX, type StoreKeys } from './keys.js';
