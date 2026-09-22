/**
 * 模块内部错误类型。
 * 所有错误都携带稳定的 code，便于游戏服务器按 code 做差异化处理（而不是解析 message）。
 */

export type AntiAddictionErrorCode =
  /** 配置非法（缺字段、类型错误、取值越界等） */
  | 'CONFIG_INVALID'
  /** 模块已被 close()，不能继续调用 */
  | 'MODULE_CLOSED'
  /** 存储层不可用（Redis 断开、命令失败等） */
  | 'STORE_UNAVAILABLE'
  /** 入参非法 */
  | 'INVALID_ARGUMENT';

export class AntiAddictionError extends Error {
  readonly code: AntiAddictionErrorCode;
  /** 附带的结构化细节（不含任何敏感信息） */
  readonly detail?: Record<string, unknown>;

  constructor(
    code: AntiAddictionErrorCode,
    message: string,
    detail?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'AntiAddictionError';
    this.code = code;
    this.detail = detail;
  }
}

export class ConfigError extends AntiAddictionError {
  constructor(message: string, detail?: Record<string, unknown>) {
    super('CONFIG_INVALID', message, detail);
    this.name = 'ConfigError';
  }
}

export class StoreError extends AntiAddictionError {
  constructor(message: string, detail?: Record<string, unknown>) {
    super('STORE_UNAVAILABLE', message, detail);
    this.name = 'StoreError';
  }
}

export class InvalidArgumentError extends AntiAddictionError {
  constructor(message: string, detail?: Record<string, unknown>) {
    super('INVALID_ARGUMENT', message, detail);
    this.name = 'InvalidArgumentError';
  }
}
