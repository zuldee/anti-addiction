/**
 * 实名信息的隐私处理工具。
 *
 * 合规要求（对应设计文档「实名信息的存储与隐私」）：
 *  - 身份证号只做单向哈希，**原文不落库、不入日志**；
 *  - 姓名只保存脱敏串；
 *  - 客户端凭证只保存摘要，用于缓存命中判断。
 */
import { createHash } from 'node:crypto';

/** sha256(salt + idCardNumber)，返回 64 位十六进制串 */
export function hashIdCard(idCardNumber: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${idCardNumber.trim().toUpperCase()}`).digest('hex');
}

/** 凭证摘要：仅用于「同一个 token 是否已经问过认证服务」的判断 */
export function digestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 32);
}

/**
 * 从身份证号解析出生日期（YYYY-MM-DD）。
 * 支持 18 位与 15 位（老号段）；校验位不做强校验，仅用于年龄区间推导。
 * 解析失败返回 undefined —— 调用方应按「年龄未知」处理（fail-closed）。
 */
export function parseBirthDateFromIdCard(idCardNumber: string): string | undefined {
  const id = idCardNumber.trim().toUpperCase();
  if (/^\d{17}[\dX]$/.test(id)) {
    const year = Number(id.slice(6, 10));
    const month = Number(id.slice(10, 12));
    const day = Number(id.slice(12, 14));
    return formatIfValid(year, month, day);
  }
  if (/^\d{15}$/.test(id)) {
    const year = 1900 + Number(id.slice(6, 8));
    const month = Number(id.slice(8, 10));
    const day = Number(id.slice(10, 12));
    return formatIfValid(year, month, day);
  }
  return undefined;
}

function formatIfValid(year: number, month: number, day: number): string | undefined {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1900 ||
    year > 2200 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return undefined;
  }
  const pad = (value: number) => (value < 10 ? `0${value}` : String(value));
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** 姓名脱敏：'张三' → '张*'，'欧阳小明' → '欧**明' */
export function maskRealName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.length === 1) return trimmed;
  if (trimmed.length === 2) return `${trimmed[0]}*`;
  return `${trimmed[0]}${'*'.repeat(trimmed.length - 2)}${trimmed[trimmed.length - 1]}`;
}

/** 身份证号哈希前缀（仅用于人工排查比对，不可逆） */
export function idCardHashPrefix(hash: string): string {
  return hash.slice(0, 16);
}
