#!/usr/bin/env node
/**
 * 节假日 / 调休日历校验工具。
 *
 * 日历就是一个「跨年份的日期数组」：holidays 与 adjustedWorkdays 里直接放日期即可，
 * 不需要按年拆文件；次年公告发布后往数组里追加条目就行。
 *
 * 用法：
 *   node dist/tools/checkCalendar.js calendars/holidays.json
 *   node dist/tools/checkCalendar.js calendars/holidays.json --year 2026       # 只看某年
 *   node dist/tools/checkCalendar.js calendars/holidays.json --all-days        # 逐日明细
 *   node dist/tools/checkCalendar.js calendars/holidays.json --diff old.json   # 与上一版对比
 *
 * 输入文件格式（见 calendars/holidays.json）：
 *   {
 *     "calendarVersion": "2025-v1",             // 可选，仅用于留痕
 *     "timezone": "Asia/Shanghai",              // 可选，缺省沿用策略里的时区
 *     "holidays":        [{ "from": "2026-01-01", "to": "2026-01-03", "name": "元旦" }],
 *     "adjustedWorkdays":[{ "from": "2026-01-04", "name": "元旦调休补班" }]
 *   }
 *   也接受 { "curfew": { ... } } 形式。
 *
 * 退出码：0 = 校验通过；1 = 配置非法（会打印全部错误）。
 */
import { readFileSync } from 'node:fs';
import { buildPolicy } from '../policy.js';
import { expandCalendarRange, getCurfewStatus } from '../time.js';
import type { CalendarRange, CurfewPolicy, CurfewRange, HolidayRule } from '../types.js';

interface CalendarFile {
  calendarVersion?: string;
  source?: string;
  _comment?: string;
  timezone?: string;
  allowedDays?: number[];
  allowedTimeRanges?: CurfewRange[];
  holidays?: HolidayRule[];
  adjustedWorkdays?: CalendarRange[];
  curfew?: Partial<CurfewPolicy>;
}

interface DayRow {
  date: string;
  weekday: number;
  playable: boolean;
  kind: string;
  name?: string;
}

const WEEKDAY_LABEL = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];

interface Args {
  file?: string;
  year?: number;
  diff?: string;
  allDays: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { allDays: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--year') out.year = Number(argv[++i]);
    else if (arg === '--diff') out.diff = argv[++i];
    else if (arg === '--all-days') out.allDays = true;
    else if (!arg.startsWith('--')) out.file = arg;
  }
  return out;
}

/** 指定时区在某时刻的 UTC 偏移（分钟） */
function tzOffsetMinutes(timeZone: string, timestamp: number): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts: Record<string, number> = {};
  for (const part of dtf.formatToParts(new Date(timestamp))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour! % 24,
    parts.minute!,
    parts.second ?? 0
  );
  return Math.round((asUtc - timestamp) / 60_000);
}

/** 构造「某时区某本地时刻」的时间戳 */
function localTimestamp(
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number
): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - tzOffsetMinutes(timeZone, guess) * 60_000;
  return guess - tzOffsetMinutes(timeZone, first) * 60_000;
}

function isoWeekday(year: number, month: number, day: number): number {
  const jsDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return jsDay === 0 ? 7 : jsDay;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function readCalendar(file: string): CalendarFile {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as CalendarFile;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`${file} 不是合法的 JSON 对象`);
  }
  return parsed;
}

/** 把日历文件转成可直接放进 policy.curfew 的增量对象 */
export function toCurfewPatch(file: CalendarFile): Partial<CurfewPolicy> {
  if (file.curfew) return { ...file.curfew };
  const patch: Partial<CurfewPolicy> = {
    holidays: file.holidays ?? [],
    adjustedWorkdays: file.adjustedWorkdays ?? [],
  };
  if (file.timezone !== undefined) patch.timezone = file.timezone;
  if (file.allowedDays !== undefined) patch.allowedDays = file.allowedDays;
  if (file.allowedTimeRanges !== undefined) patch.allowedTimeRanges = file.allowedTimeRanges;
  return patch;
}

function ruleLabel(rule: CalendarRange): string {
  const range = rule.to && rule.to !== rule.from ? `${rule.from}~${rule.to}` : rule.from;
  return rule.name ? `${range}(${rule.name})` : range;
}

/** 展开后按日期统计出现次数，用于发现重复/重叠条目 */
function collectDateOwners(rules: CalendarRange[]): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const rule of rules) {
    let dates: string[];
    try {
      dates = expandCalendarRange(rule);
    } catch {
      continue; // 非法区间由 validatePolicy 报告
    }
    const label = ruleLabel(rule);
    for (const date of dates) {
      const list = owners.get(date);
      if (list) list.push(label);
      else owners.set(date, [label]);
    }
  }
  return owners;
}

function scanYear(curfew: CurfewPolicy, year: number): DayRow[] {
  const rows: DayRow[] = [];
  for (let month = 1; month <= 12; month += 1) {
    for (let day = 1; day <= daysInMonth(year, month); day += 1) {
      const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      // 取当天 20:30（默认允许时段内）判定「这一天能不能玩」
      const ts = localTimestamp(curfew.timezone, year, month, day, 20, 30);
      const status = getCurfewStatus(ts, curfew);
      const row: DayRow = {
        date,
        weekday: isoWeekday(year, month, day),
        playable: !status.inCurfew,
        kind: status.dayKind,
      };
      if (status.dayName !== undefined) row.name = status.dayName;
      rows.push(row);
    }
  }
  return rows;
}

function collectYears(curfew: CurfewPolicy): number[] {
  const years = new Set<number>();
  for (const rule of [...(curfew.holidays ?? []), ...(curfew.adjustedWorkdays ?? [])]) {
    if (/^\d{4}-/.test(rule.from)) years.add(Number(rule.from.slice(0, 4)));
    if (typeof rule.to === 'string' && /^\d{4}-/.test(rule.to)) years.add(Number(rule.to.slice(0, 4)));
  }
  return [...years].sort((a, b) => a - b);
}

function printYearSummary(year: number, rows: DayRow[]): void {
  const playable = rows.filter((row) => row.playable);
  const holidayDays = playable.filter((row) => row.kind === 'holiday');
  const workdays = rows.filter((row) => row.kind === 'workday');

  console.log(`\n--- ${year} 年（判定时点：每日 20:30）---`);
  console.log('   月份   可玩天数   其中节假日   补班日');
  for (let month = 1; month <= 12; month += 1) {
    const prefix = `${year}-${String(month).padStart(2, '0')}`;
    const monthRows = rows.filter((row) => row.date.startsWith(prefix));
    const monthPlayable = monthRows.filter((row) => row.playable);
    const monthHoliday = monthPlayable.filter((row) => row.kind === 'holiday');
    const monthWorkday = monthRows.filter((row) => row.kind === 'workday');
    console.log(
      `   ${String(month).padStart(2, '0')}月   ${String(monthPlayable.length).padStart(6)}   ` +
        `${String(monthHoliday.length).padStart(10)}   ${String(monthWorkday.length).padStart(6)}`
    );
  }
  console.log(
    `   合计：可玩 ${playable.length} 天（节假日 ${holidayDays.length} 天 + 按星期规则的普通允许日 ${playable.length - holidayDays.length} 天），补班 ${workdays.length} 天`
  );
  return;
}

function printDetail(year: number, rows: DayRow[], allDays: boolean): void {
  const holidayDays = rows.filter((row) => row.playable && row.kind === 'holiday');
  const workdays = rows.filter((row) => row.kind === 'workday');

  console.log(`\n--- ${year} 年节假日清单（${holidayDays.length} 天）---`);
  for (const row of holidayDays) {
    console.log(`   ${row.date} ${WEEKDAY_LABEL[row.weekday]}  ${row.name ?? ''}`);
  }
  console.log(`--- ${year} 年调休补班清单（不可玩，${workdays.length} 天）---`);
  for (const row of workdays) {
    console.log(`   ${row.date} ${WEEKDAY_LABEL[row.weekday]}  ${row.name ?? ''}`);
  }
  if (allDays) {
    console.log(`--- ${year} 年逐日明细 ---`);
    for (const row of rows) {
      console.log(
        `   ${row.date} ${WEEKDAY_LABEL[row.weekday]}  ${row.playable ? '可玩' : '不可玩'}` +
          `  ${row.kind}${row.name ? `(${row.name})` : ''}`
      );
    }
  }
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file) {
    console.error(
      '用法: node dist/tools/checkCalendar.js <calendar.json> [--year 2026] [--all-days] [--diff <old.json>]'
    );
    process.exit(1);
  }

  let file: CalendarFile;
  try {
    file = readCalendar(args.file);
  } catch (err) {
    console.error(`✖ 读取失败: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  console.log(
    `📄 数据文件: ${args.file}${file.calendarVersion ? `（${file.calendarVersion}）` : ''}`
  );
  if (file.source) console.log(`   来源: ${file.source}`);

  /* ---------- 1. 校验（复用策略校验，确保能安全推送） ---------- */
  let policy;
  try {
    policy = buildPolicy({ curfew: toCurfewPatch(file) });
  } catch (err) {
    console.error(
      `\n✖ 校验失败，禁止推送:\n   ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  }

  const curfew = policy.curfew;
  const holidayRules = curfew.holidays ?? [];
  const workdayRules = curfew.adjustedWorkdays ?? [];
  const holidayOwners = collectDateOwners(holidayRules);
  const workdayOwners = collectDateOwners(workdayRules);

  console.log(
    `\n=== 1. 配置校验 ===\n✔ 通过：holidays ${holidayRules.length} 条（共 ${holidayOwners.size} 天）、` +
      `adjustedWorkdays ${workdayRules.length} 条（共 ${workdayOwners.size} 天）`
  );

  /* ---------- 2. 覆盖年份与追加提示 ---------- */
  const years = collectYears(curfew);
  if (years.length === 0) {
    console.error('✖ 日历为空：既没有 holidays 也没有 adjustedWorkdays');
    process.exit(1);
  }
  const gaps: string[] = [];
  for (let i = 1; i < years.length; i += 1) {
    if (years[i]! - years[i - 1]! > 1) gaps.push(`${years[i - 1]}→${years[i]}`);

  }
  const maxYear = years[years.length - 1]!;
  console.log(`\n=== 2. 覆盖年份 ===\n   ${years.join(', ')}${gaps.length === 0 ? '（连续）' : `（存在断层: ${gaps.join(', ')}）`}`);
  console.log(
    `   ℹ 当前覆盖到 ${maxYear} 年；${maxYear + 1} 年放假安排公布后，直接往 holidays / adjustedWorkdays 数组里追加条目即可`
  );
  if (args.year && !years.includes(args.year)) {
    console.log(`   ⚠ 请求校验的年份 ${args.year} 不在数据中`);
  }

  /* ---------- 3. 各年每月概况 ---------- */
  const rowsByYear = new Map<number, DayRow[]>();
  for (const year of years) rowsByYear.set(year, scanYear(curfew, year));
  console.log('\n=== 3. 各年每月概况 ===');
  for (const year of years) printYearSummary(year, rowsByYear.get(year)!);

  /* ---------- 4~6. 明细（默认只看最新一年，--year 指定则只看该年） ---------- */
  const detailYears = args.year ? [args.year] : [maxYear];
  for (const year of detailYears) {
    const rows = rowsByYear.get(year);
    if (rows) printDetail(year, rows, args.allDays);
  }

  /* ---------- 7. 与上一版对比 ---------- */
  if (args.diff) {
    try {
      const previousPolicy = buildPolicy({ curfew: toCurfewPatch(readCalendar(args.diff)) });
      const before = new Set<string>();
      const after = new Set<string>();
      for (const year of years) {
        for (const row of scanYear(previousPolicy.curfew, year)) {
          if (row.playable) before.add(row.date);
        }
        for (const row of rowsByYear.get(year)!) {
          if (row.playable) after.add(row.date);
        }
      }
      const added = [...after].filter((date) => !before.has(date)).sort();
      const removed = [...before].filter((date) => !after.has(date)).sort();
      console.log(`\n=== 7. 与 ${args.diff} 对比（可玩日变化）===`);
      console.log(`   新增可玩 ${added.length} 天: ${added.slice(0, 30).join(', ') || '-'}`);
      console.log(`   取消可玩 ${removed.length} 天: ${removed.slice(0, 30).join(', ') || '-'}`);
    } catch (err) {
      console.log(
        `\n⚠ 对比文件读取失败，已跳过: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /* ---------- 8. 人工确认事项 ---------- */
  const warnings: string[] = [];
  for (const [date, owners] of holidayOwners) {
    if (owners.length > 1) warnings.push(`日期 ${date} 在 holidays 中重复出现：${owners.join(' / ')}`);
  }
  for (const [date, owners] of workdayOwners) {
    if (owners.length > 1) {
      warnings.push(`日期 ${date} 在 adjustedWorkdays 中重复出现：${owners.join(' / ')}`);
    }
  }
  for (const [date, owners] of workdayOwners) {
    for (const owner of owners) {
      const [y, m, d] = date.split('-').map(Number);
      const weekday = isoWeekday(y!, m!, d!);
      if (weekday <= 5) {
        warnings.push(`补班日 ${date} 是${WEEKDAY_LABEL[weekday]}（工作日），通常应为周末，请核对（${owner}）`);
      }
    }
  }
  for (const year of years) {
    const januaryHolidays = holidayRules.filter(
      (rule) => rule.from.startsWith(`${year}-01`) || (rule.to ?? '').startsWith(`${year}-01`)
    );
    if (januaryHolidays.length === 0) {
      warnings.push(`${year} 年 1 月没有任何节假日，请确认元旦安排是否遗漏`);
    }
  }
  if (holidayOwners.size < 5 || holidayOwners.size > 400) {
    warnings.push(`节假日总天数 ${holidayOwners.size} 天偏离常见区间（5~400），请核对`);
  }

  if (warnings.length > 0) {
    console.log('\n=== ⚠ 需要人工确认的事项 ===');
    for (const warning of warnings.slice(0, 40)) console.log(`   - ${warning}`);
    if (warnings.length > 40) console.log(`   ... 其余 ${warnings.length - 40} 条已省略`);
  } else {
    console.log('\n✔ 未发现异常，可推送到配置中心');
  }
}

main();
