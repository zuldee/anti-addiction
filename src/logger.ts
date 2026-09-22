/**
 * 极简日志器：不引入第三方依赖，只做级别过滤 + 前缀 + 敏感字段保护。
 * 生产环境建议通过 config.logger.onAudit 把审计事件转发到正式日志通道。
 */
import type { AuditEvent, LogLevel } from './types.js';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LoggerSink {
  debug(message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
}

/** 会被自动脱敏的字段名（大小写不敏感） */
const SENSITIVE_KEYS = [
  'idcardnumber',
  'idcard',
  'idcardhash',
  'realname',
  'token',
  'realnametoken',
  'secret',
  'secretkey',
  'password',
];

function maskValue(value: string): string {
  if (value.length <= 2) return '*'.repeat(value.length);
  return `${value.slice(0, 1)}${'*'.repeat(Math.max(1, value.length - 2))}${value.slice(-1)}`;
}

/**
 * 递归脱敏：身份证号、姓名、token、密钥等字段只保留形态，不输出原文。
 * 注意：模块自身也保证不把原文写进存储，这里是第二道防线。
 */
export function sanitizeDetail(input: unknown, depth = 0): unknown {
  if (input === null || input === undefined) return input;
  if (depth > 4) return '[depth-limit]';
  if (typeof input === 'string') return input;
  if (typeof input === 'number' || typeof input === 'boolean') return input;
  if (Array.isArray(input)) return input.map((item) => sanitizeDetail(item, depth + 1));
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.includes(key.toLowerCase().replace(/[_-]/g, ''))) {
        out[key] = typeof value === 'string' ? maskValue(value) : '[redacted]';
      } else {
        out[key] = sanitizeDetail(value, depth + 1);
      }
    }
    return out;
  }
  return String(input);
}

export interface LoggerOptions {
  level: LogLevel;
  /** 是否输出到 stdout/stderr，默认 true */
  output?: boolean;
  /** 审计事件回调（对应 config.logger.onAudit） */
  onAudit?: (event: AuditEvent) => void;
  /** 审计日志是否也打印到控制台，默认 false（生产由 onAudit 接管） */
  printAudit?: boolean;
}

export class Logger {
  private level: LogLevel;
  private readonly output: boolean;
  private readonly onAudit?: (event: AuditEvent) => void;
  private readonly printAudit: boolean;

  constructor(options: LoggerOptions) {
    this.level = options.level;
    this.output = options.output !== false;
    this.onAudit = options.onAudit;
    this.printAudit = options.printAudit === true;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  isEnabled(level: LogLevel): boolean {
    return LEVEL_WEIGHT[level] >= LEVEL_WEIGHT[this.level];
  }

  debug(message: string, detail?: unknown): void {
    this.write('debug', message, detail);
  }

  info(message: string, detail?: unknown): void {
    this.write('info', message, detail);
  }

  warn(message: string, detail?: unknown): void {
    this.write('warn', message, detail);
  }

  error(message: string, detail?: unknown): void {
    this.write('error', message, detail);
  }

  /** 审计事件统一出口：先脱敏，再回调使用方通道，最后按需打印 */
  audit(event: AuditEvent): void {
    const safe = sanitizeDetail(event) as AuditEvent;
    try {
      this.onAudit?.(safe);
    } catch (err) {
      this.write('error', 'logger.onAudit 回调抛错', { error: String(err) });
    }
    if (this.printAudit) {
      this.write('info', `[audit] ${event.type}`, safe);
    }
  }

  private write(level: LogLevel, message: string, detail?: unknown): void {
    if (!this.isEnabled(level)) return;
    if (!this.output) return;
    const line = `[anti-addiction][${level}] ${message}`;
    const payload = detail === undefined ? undefined : sanitizeDetail(detail);
    const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    if (payload === undefined) {
      sink(line);
    } else {
      sink(line, payload);
    }
  }
}
