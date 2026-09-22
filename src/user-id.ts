/**
 * userId 校验。
 *
 * 约定：`userId` 是**游戏侧的数字用户 ID**（正整数、安全整数范围内）。
 *
 * ⚠️ 若你们的 ID 是 64 位雪花号（超过 2^53-1），JS number 会丢精度，
 *    此时应改用 `bigint` 或字符串传递——模块内所有涉及 userId 的签名都集中在这里校验，
 *    换成 bigint 只需改本文件与类型定义。
 */
import { InvalidArgumentError } from './errors.js';

/** 最大安全整数（Number.MAX_SAFE_INTEGER） */
export const MAX_SAFE_USER_ID = Number.MAX_SAFE_INTEGER;

/** 是否为合法的 userId：正整数且是安全整数 */
export function isValidUserId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** 校验并返回 userId，非法时抛 InvalidArgumentError */
export function assertUserId(value: unknown, field = 'userId'): number {
  if (typeof value !== 'number') {
    throw new InvalidArgumentError(`${field} 必须是数字，当前为 ${typeof value}`);
  }
  if (!Number.isFinite(value)) {
    throw new InvalidArgumentError(`${field} 必须是有限数字，当前为 ${String(value)}`);
  }
  if (!Number.isInteger(value)) {
    throw new InvalidArgumentError(`${field} 必须是整数，当前为 ${value}`);
  }
  if (value <= 0) {
    throw new InvalidArgumentError(`${field} 必须是正整数，当前为 ${value}`);
  }
  if (!Number.isSafeInteger(value)) {
    throw new InvalidArgumentError(
      `${field} 超出 JS 安全整数范围（> ${MAX_SAFE_USER_ID}），若为雪花号请改用 bigint/字符串方案`
    );
  }
  return value;
}
