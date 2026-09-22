/**
 * 时区与时段工具。
 *
 * 防沉迷的「当日/当周」与宵禁判定必须以**策略时区**（默认 Asia/Shanghai）为准，
 * 不能依赖服务器本地时区，否则跨地域部署会出现统计口径不一致。
 *
 * 实现说明：
 *  - 日/周/月 Key 通过 `Intl.DateTimeFormat` 取策略时区的日历字段；
 *  - 宵禁窗口判定则把「本地日期 + 本地分钟」换算为「自 1970-01-01 起的天数 * 1440 + 分钟」，
 *    用纯数值运算完成，避免逐分钟调用 Intl 带来的性能与 DST 复杂度问题。
 */
import type { CalendarRange, CurfewPolicy, CurfewRange } from './types.js';

const DAY_MS = 86_400_000;
const MINUTES_PER_DAY = 1440;
/** 单条日历区间最多展开的天数，防止写错年份导致 OOM */
export const MAX_CALENDAR_SPAN_DAYS = 366;
/** 「距下次可玩时间」向前搜索的最大天数（日历可能连续屏蔽多个周末） */
const MAX_NEXT_WINDOW_SEARCH_DAYS = 366;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  formatterCache.set(timeZone, formatter);
  return formatter;
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** ISO 星期：1=周一 ... 7=周日 */
  weekday: number;
  /** 'YYYY-MM-DD' */
  ymd: string;
  /** 'HH:mm' */
  hm: string;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 自 1970-01-01 起的天数（按公历日期计算，与时区无关） */
export function daysSinceEpoch(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

/** 由天数反推公历日期 */
export function dateFromDays(days: number): { year: number; month: number; day: number } {
  const dt = new Date(days * DAY_MS);
  return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate() };
}

/** ISO 星期：1=周一 ... 7=周日。1970-01-01 是周四 */
export function isoWeekdayOfDays(days: number): number {
  return (((days + 3) % 7) + 7) % 7 + 1;
}

/** 取时间戳在指定时区下的日历字段 */
export function getZonedParts(timestamp: number, timeZone: string): ZonedParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(timestamp));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        // 某些 ICU 版本 hour12:false 会给出 '24'
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
      default:
        break;
    }
  }
  const days = daysSinceEpoch(year, month, day);
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday: isoWeekdayOfDays(days),
    ymd: `${year}-${pad2(month)}-${pad2(day)}`,
    hm: `${pad2(hour)}:${pad2(minute)}`,
  };
}

/** 当日日期键：'YYYY-MM-DD' */
export function dayKeyOf(timestamp: number, timeZone: string): string {
  return getZonedParts(timestamp, timeZone).ymd;
}

/** ISO 周键：'YYYY-Www' */
export function weekKeyOf(timestamp: number, timeZone: string): string {
  const { year, month, day } = getZonedParts(timestamp, timeZone);
  const target = new Date(Date.UTC(year, month - 1, day));
  const dayNum = (target.getUTCDay() + 6) % 7; // 周一=0
  target.setUTCDate(target.getUTCDate() - dayNum + 3); // 该周周四
  const isoYear = target.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
  const firstDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNum + 3);
  const week =
    1 + Math.round((target.getTime() - firstThursday.getTime()) / (7 * DAY_MS));
  return `${isoYear}-W${pad2(week)}`;
}

/** 月度键：'YYYY-MM'（充值累计用） */
export function monthKeyOf(timestamp: number, timeZone: string): string {
  const { year, month } = getZonedParts(timestamp, timeZone);
  return `${year}-${pad2(month)}`;
}

/** 'HH:mm' → 自当日 00:00 起的分钟数 */
export function parseHmToMinutes(hm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hm.trim());
  if (!match) {
    throw new Error(`非法的时间段格式: ${hm}（应为 HH:mm）`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59) {
    throw new Error(`非法的时间段: ${hm}`);
  }
  return hour * 60 + minute;
}

export function isValidHm(hm: string): boolean {
  try {
    parseHmToMinutes(hm);
    return true;
  } catch {
    return false;
  }
}

/** 判断给定时间是否落在某个时段内（用于策略自检） */
export function isWithinRanges(hm: string, ranges: CurfewRange[]): boolean {
  const minute = parseHmToMinutes(hm);
  return ranges.some((range) => {
    const start = parseHmToMinutes(range.start);
    let end = parseHmToMinutes(range.end);
    if (end <= start) end += MINUTES_PER_DAY;
    return minute >= start && minute < end;
  });
}

/** 出生日期 → 周岁。非法日期返回 undefined（fail-closed，由调用方决定策略） */
export function ageFromBirthDate(birthDate: string, now: number, timeZone: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthDate.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const nowParts = getZonedParts(now, timeZone);
  const nowMinutes = daysSinceEpoch(nowParts.year, nowParts.month, nowParts.day);
  const birthMinutes = daysSinceEpoch(year, month, day);
  if (!Number.isFinite(birthMinutes)) return undefined;
  const age = Math.floor((nowMinutes - birthMinutes) / 365.2425);
  if (age < 0 || age > 150) return undefined;
  return age;
}

/** 秒 → 友好时长文案（客户端提示用） */
export function formatDuration(seconds: number): string {
  if (seconds < 0) return '不限';
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours > 0) return minutes > 0 ? `${hours}小时${minutes}分钟` : `${hours}小时`;
  if (minutes > 0) return `${minutes}分钟`;
  return `${total}秒`;
}

/* ------------------------------------------------------------------ *
 * 节假日 / 调休补班日历
 * ------------------------------------------------------------------ */

/** 校验 YYYY-MM-DD，且必须是真实存在的日期 */
export function isValidCalendarDate(value: string): boolean {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day
  );
}

function dateToDays(ymd: string): number {
  const [year, month, day] = ymd.trim().split('-').map(Number);
  return daysSinceEpoch(year!, month!, day!);
}

function formatDateFromDays(days: number): string {
  const { year, month, day } = dateFromDays(days);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * 把日历区间展开为日期字符串数组（含首尾）。
 * 非法日期、结束早于开始、跨度超过 366 天都会抛错（由 validatePolicy 提前拦截）。
 */
export function expandCalendarRange(rule: CalendarRange): string[] {
  if (!isValidCalendarDate(rule.from)) {
    throw new Error(`非法日期: ${String(rule.from)}（应为 YYYY-MM-DD）`);
  }
  const to = rule.to ?? rule.from;
  if (!isValidCalendarDate(to)) {
    throw new Error(`非法日期: ${String(to)}（应为 YYYY-MM-DD）`);
  }
  const startDays = dateToDays(rule.from);
  const endDays = dateToDays(to);
  if (endDays < startDays) {
    throw new Error(`日历区间结束早于开始: ${rule.from} ~ ${to}`);
  }
  if (endDays - startDays + 1 > MAX_CALENDAR_SPAN_DAYS) {
    throw new Error(`日历区间过长（> ${MAX_CALENDAR_SPAN_DAYS} 天）: ${rule.from} ~ ${to}`);
  }
  const out: string[] = [];
  for (let day = startDays; day <= endDays; day += 1) {
    out.push(formatDateFromDays(day));
  }
  return out;
}

/** 某一天的日历归类 */
export type CurfewDayKind =
  /** 法定节假日（可玩） */
  | 'holiday'
  /** 调休补班日（不可玩） */
  | 'workday'
  /** 普通星期规则允许的日子 */
  | 'weekday'
  /** 普通星期规则不允许的日子 */
  | 'blocked';

interface CompiledCurfew {
  allowedDays: Set<number>;
  defaultRanges: CurfewRange[];
  holidays: Map<string, { name?: string; timeRanges?: CurfewRange[] }>;
  workdays: Map<string, { name?: string }>;
}

const compiledCurfewCache = new WeakMap<CurfewPolicy, CompiledCurfew>();

/**
 * 编译宵禁策略（含节假日/调休日历）。
 *
 * 同一份策略对象会被缓存（WeakMap），因此心跳热路径不会重复展开日历；
 * `updatePolicy()` 生成的是新对象，日历变更会自然失效旧缓存。
 */
export function compileCurfew(curfew: CurfewPolicy): CompiledCurfew {
  const cached = compiledCurfewCache.get(curfew);
  if (cached) return cached;

  const holidays = new Map<string, { name?: string; timeRanges?: CurfewRange[] }>();
  for (const rule of curfew.holidays ?? []) {
    for (const date of expandCalendarRange(rule)) {
      const entry: { name?: string; timeRanges?: CurfewRange[] } = {};
      if (rule.name !== undefined) entry.name = rule.name;
      if (rule.timeRanges !== undefined) entry.timeRanges = rule.timeRanges;
      holidays.set(date, entry);
    }
  }

  const workdays = new Map<string, { name?: string }>();
  for (const rule of curfew.adjustedWorkdays ?? []) {
    for (const date of expandCalendarRange(rule)) {
      const entry: { name?: string } = {};
      if (rule.name !== undefined) entry.name = rule.name;
      // 调休优先（fail-closed）：同一日期同时出现在两个日历里时按补班处理
      workdays.set(date, entry);
      holidays.delete(date);
    }
  }

  const compiled: CompiledCurfew = {
    allowedDays: new Set(curfew.allowedDays),
    defaultRanges: curfew.allowedTimeRanges,
    holidays,
    workdays,
  };
  compiledCurfewCache.set(curfew, compiled);
  return compiled;
}

interface DayInfo {
  playable: boolean;
  ranges: CurfewRange[];
  kind: CurfewDayKind;
  name?: string;
}

/** 判定某一天（自 epoch 起的天数）的日历归类与可玩时段 */
function dayInfoOf(compiled: CompiledCurfew, day: number): DayInfo {
  const ymd = formatDateFromDays(day);

  const workday = compiled.workdays.get(ymd);
  if (workday) {
    return workday.name === undefined
      ? { playable: false, ranges: [], kind: 'workday' }
      : { playable: false, ranges: [], kind: 'workday', name: workday.name };
  }

  const holiday = compiled.holidays.get(ymd);
  if (holiday) {
    return holiday.name === undefined
      ? { playable: true, ranges: holiday.timeRanges ?? compiled.defaultRanges, kind: 'holiday' }
      : {
          playable: true,
          ranges: holiday.timeRanges ?? compiled.defaultRanges,
          kind: 'holiday',
          name: holiday.name,
        };
  }

  if (compiled.allowedDays.has(isoWeekdayOfDays(day))) {
    return { playable: true, ranges: compiled.defaultRanges, kind: 'weekday' };
  }
  return { playable: false, ranges: [], kind: 'blocked' };
}

interface ResolvedWindow {
  /** 窗口所属日期（自 epoch 起的天数） */
  day: number;
  /** 窗口起点：day * 1440 + startMinutes */
  start: number;
  /** 窗口终点（可能跨到第二天） */
  end: number;
  kind: CurfewDayKind;
  name?: string;
}

/** 把策略时段展开为「绝对本地分钟」区间；end <= start 视为跨天 */
function resolveWindow(day: number, range: CurfewRange, info: DayInfo): ResolvedWindow {
  const startMinutes = parseHmToMinutes(range.start);
  let endMinutes = parseHmToMinutes(range.end);
  if (endMinutes <= startMinutes) endMinutes += MINUTES_PER_DAY;
  const base = day * MINUTES_PER_DAY;
  const window: ResolvedWindow = { day, start: base + startMinutes, end: base + endMinutes, kind: info.kind };
  if (info.name !== undefined) window.name = info.name;
  return window;
}

export interface CurfewStatus {
  /** 当前是否处于宵禁（禁止游戏）时段 */
  inCurfew: boolean;
  /** 当前是否落在允许游戏的窗口内 */
  inAllowedWindow: boolean;
  /** 当前窗口结束还剩多少秒；不在窗口内时为 0 */
  secondsUntilWindowEnd: number;
  /** 距下一个允许窗口开始还剩多少秒；已在窗口内时为 0 */
  secondsUntilNextWindow: number;
  /** 今天的日历归类（扩展） */
  dayKind: CurfewDayKind;
  /** 今天对应的节假日/调休名称（扩展） */
  dayName?: string;
  /** 当前所在窗口的日历归类（扩展）：窗口可能由昨天（跨天时段）开启 */
  windowKind?: CurfewDayKind;
  /** 当前所在窗口对应的节假日/调休名称（扩展） */
  windowName?: string;
  /** 当前时区的本地时间信息 */
  parts: ZonedParts;
}

/**
 * 计算宵禁状态。
 *
 * 判定优先级（fail-closed）：
 *  1. `adjustedWorkdays`（调休补班日）→ 全天不可玩，覆盖星期与节假日；
 *  2. `holidays`（法定节假日）→ 可玩，时段缺省沿用 `allowedTimeRanges`；
 *  3. 其余日期 → 按 `allowedDays` 星期规则。
 *
 * 其他约定：
 *  - `allowedDays` 为空 或 `allowedTimeRanges` 为空 → 任何时间都是宵禁；
 *  - 跨天时段归属于「窗口开始的那一天」（如除夕 22:00-02:00，次日凌晨仍可玩）。
 */
export function getCurfewStatus(timestamp: number, curfew: CurfewPolicy): CurfewStatus {
  const compiled = compileCurfew(curfew);
  const parts = getZonedParts(timestamp, curfew.timezone);
  const todayDays = daysSinceEpoch(parts.year, parts.month, parts.day);
  const nowMinutes =
    todayDays * MINUTES_PER_DAY + parts.hour * 60 + parts.minute + parts.second / 60;

  const todayInfo = dayInfoOf(compiled, todayDays);

  // 今天与昨天（跨天时段）都需要展开
  const windows: ResolvedWindow[] = [];
  for (const dayDelta of [-1, 0]) {
    const day = todayDays + dayDelta;
    const info = day === todayDays ? todayInfo : dayInfoOf(compiled, day);
    if (!info.playable) continue;
    for (const range of info.ranges) {
      windows.push(resolveWindow(day, range, info));
    }
  }

  const active = windows.find((w) => nowMinutes >= w.start && nowMinutes < w.end);
  if (active) {
    const status: CurfewStatus = {
      inCurfew: false,
      inAllowedWindow: true,
      secondsUntilWindowEnd: Math.max(0, Math.round((active.end - nowMinutes) * 60)),
      secondsUntilNextWindow: 0,
      dayKind: todayInfo.kind,
      windowKind: active.kind,
      parts,
    };
    if (todayInfo.name !== undefined) status.dayName = todayInfo.name;
    if (active.name !== undefined) status.windowName = active.name;
    return status;
  }

  // 找下一个允许窗口起点（日历可能连续屏蔽多个周末，因此向前搜索更长时间）
  let nextStartMinutes: number | undefined;
  for (let dayDelta = 0; dayDelta <= MAX_NEXT_WINDOW_SEARCH_DAYS; dayDelta += 1) {
    const info = dayInfoOf(compiled, todayDays + dayDelta);
    if (!info.playable) continue;
    for (const range of info.ranges) {
      const window = resolveWindow(todayDays + dayDelta, range, info);
      if (window.start > nowMinutes) {
        nextStartMinutes = window.start;
        break;
      }
    }
    if (nextStartMinutes !== undefined) break;
  }

  const status: CurfewStatus = {
    inCurfew: true,
    inAllowedWindow: false,
    secondsUntilWindowEnd: 0,
    secondsUntilNextWindow:
      nextStartMinutes === undefined
        ? -1
        : Math.max(0, Math.round((nextStartMinutes - nowMinutes) * 60)),
    dayKind: todayInfo.kind,
    parts,
  };
  if (todayInfo.name !== undefined) status.dayName = todayInfo.name;
  return status;
}
