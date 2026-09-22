/**
 * 示例：节假日可玩 / 调休补班日不可玩。
 *
 * 运行：`node dist/examples/holidayCalendar.js`
 *
 * 规则（fail-closed 优先级）：
 *   1. adjustedWorkdays（调休补班日）→ 全天不可玩，覆盖星期规则与节假日；
 *   2. holidays（法定节假日）→ 可玩，时段缺省沿用 allowedTimeRanges，也可按假期自定义；
 *   3. 其余日期 → 按 allowedDays 星期规则（默认周五/六/日）。
 *
 * ⚠️ 示例中的 2025 年日期为国务院办公厅当年公告的放假安排，仅作演示；
 *    真实接入请以官方公告为准，并建议放配置中心，通过 updatePolicy() 热更新。
 */
import {
  createAntiAddictionModule,
  MemoryStore,
  getCurfewStatus,
  type AntiAddictionModule,
  type CurfewPolicy,
} from '../index.js';

const TZ = 'Asia/Shanghai';

/** 2025 年放假安排 */
const CURFEW_2025: CurfewPolicy = {
  allowedDays: [5, 6, 7], // 周五、周六、周日
  allowedTimeRanges: [{ start: '20:00', end: '21:00' }],
  timezone: TZ,
  holidays: [
    { from: '2025-01-01', name: '元旦' },
    { from: '2025-01-28', to: '2025-02-04', name: '春节' },
    { from: '2025-04-04', to: '2025-04-06', name: '清明节' },
    { from: '2025-05-01', to: '2025-05-05', name: '劳动节' },
    { from: '2025-05-31', to: '2025-06-02', name: '端午节' },
    { from: '2025-10-01', to: '2025-10-08', name: '国庆节、中秋节' },
  ],
  adjustedWorkdays: [
    { from: '2025-01-26', name: '春节调休补班' },
    { from: '2025-02-08', name: '春节调休补班' },
    { from: '2025-04-27', name: '劳动节调休补班' },
    { from: '2025-09-28', name: '国庆节调休补班' },
    { from: '2025-10-11', name: '国庆节调休补班' },
  ],
};

function at(year: number, month: number, day: number, hour: number, minute = 0): number {
  const pad = (value: number) => (value < 10 ? `0${value}` : String(value));
  return Date.parse(
    `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00+08:00`
  );
}

function describe(ts: number): string {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: TZ,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    weekday: 'short',
  }).format(new Date(ts));
  return parts;
}

/** 只做日历判定，不涉及实名/时长，便于快速核对某一天能不能玩 */
function printCalendarRow(label: string, ts: number): void {
  const status = getCurfewStatus(ts, CURFEW_2025);
  const kind =
    status.dayKind === 'holiday'
      ? `节假日${status.dayName ? `(${status.dayName})` : ''}`
      : status.dayKind === 'workday'
        ? `调休补班${status.dayName ? `(${status.dayName})` : ''}`
        : status.dayKind === 'weekday'
          ? '普通周末'
          : '普通工作日';
  const verdict = status.inCurfew
    ? `不可玩（距下次可玩 ${Math.round(status.secondsUntilNextWindow / 3600)} 小时）`
    : `可玩（剩余 ${Math.round(status.secondsUntilWindowEnd / 60)} 分钟）`;
  console.log(`  ${label.padEnd(22, ' ')} ${describe(ts).padEnd(18)} ${kind.padEnd(22)} ${verdict}`);
}

async function main(): Promise<void> {
  console.log('=== 一、日历判定（未成年人）===');
  console.log(`  ${'日期'.padEnd(20, ' ')} ${'本地时间'.padEnd(16)} ${'日历归类'.padEnd(20)} 结论`);
  printCalendarRow('2025-10-01 国庆(周三) 20:30', at(2025, 10, 1, 20, 30));
  printCalendarRow('2025-10-01 国庆(周三) 12:00', at(2025, 10, 1, 12, 0));
  printCalendarRow('2025-10-11 补班(周六) 20:30', at(2025, 10, 11, 20, 30));
  printCalendarRow('2025-09-28 补班(周日) 20:30', at(2025, 9, 28, 20, 30));
  printCalendarRow('2025-10-18 普通周六 20:30', at(2025, 10, 18, 20, 30));
  printCalendarRow('2025-10-13 普通周一 20:30', at(2025, 10, 13, 20, 30));
  printCalendarRow('2025-01-26 补班(周日) 20:00', at(2025, 1, 26, 20, 0));

  console.log('\n=== 二、模块端到端（未实名）===');
  let now = at(2025, 10, 1, 20, 30);
  const module: AntiAddictionModule = createAntiAddictionModule({
    env: 'development',
    policy: { version: 'holiday-demo', curfew: CURFEW_2025 },
    store: new MemoryStore({ clock: () => now }),
    clock: () => now,
    logger: { level: 'error' },
  });

  await module.submitRealNameResult({
    userId: 1001,
    status: 'verified',
    birthDate: '2012-05-01', // 13 岁
  });

  const scenarios: Array<[string, number]> = [
    ['国庆 20:30 登录', at(2025, 10, 1, 20, 30)],
    ['国庆 12:00 登录', at(2025, 10, 1, 12, 0)],
    ['补班周六 20:30 登录', at(2025, 10, 11, 20, 30)],
    ['普通周六 20:30 登录', at(2025, 10, 18, 20, 30)],
  ];

  for (const [label, ts] of scenarios) {
    now = ts;
    const result = await module.onPlayerConnect({
      userId: 1001,
      sessionId: `s-${ts}`,
      clientIp: '203.0.113.9',
      timestamp: ts,
    });
    console.log(
      `  ${label.padEnd(20, ' ')} ${describe(ts)} → allowed=${result.allowed} ` +
        `denyReason=${result.denyReason ?? '-'} remaining=${result.remainingSeconds}s`
    );
    if (result.clientMessage) console.log(`     提示：${result.clientMessage}`);
    if (result.allowed) {
      await module.onPlayerDisconnect({
        userId: 1001,
        sessionId: `s-${ts}`,
        timestamp: ts,
      });
    }
  }

  console.log('\n=== 三、热更新次年日历（无需重启）===');
  // 真实接入时：从配置中心拉取国务院办公厅最新公告后推送
  module.updatePolicy({
    version: 'holiday-demo-2026',
    curfew: {
      ...CURFEW_2025,
      holidays: [{ from: '2026-01-01', to: '2026-01-03', name: '元旦' }],
      adjustedWorkdays: [{ from: '2026-01-04', name: '元旦调休补班' }],
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  // 跨年后实名缓存（默认 30 天）已过期，玩家需重新核验 —— 这是 TTL 的预期行为
  now = at(2026, 1, 1, 10, 0);
  const expired = await module.getRealNameStatus(1001);
  console.log(`  跨年后再查实名缓存：status=${expired.status}（默认 30 天 TTL 已过期）`);
  await module.submitRealNameResult({
    userId: 1001,
    status: 'verified',
    birthDate: '2012-05-01',
  });

  now = at(2026, 1, 1, 20, 30); // 周四，但属于元旦假期
  let beat = await module.onPlayerConnect({
    userId: 1001,
    sessionId: 's-2026-holiday',
    clientIp: '203.0.113.9',
    timestamp: now,
  });
  console.log(
    `  2026-01-01（元旦假期，周四）→ allowed=${beat.allowed} denyReason=${beat.denyReason ?? '-'}`
  );

  now = at(2026, 1, 4, 20, 30); // 周日，但为补班日
  beat = await module.onPlayerConnect({
    userId: 1001,
    sessionId: 's-2026-workday',
    clientIp: '203.0.113.9',
    timestamp: now,
  });
  console.log(
    `  2026-01-04（调休补班，周日）→ allowed=${beat.allowed} denyReason=${beat.denyReason ?? '-'}`
  );
  console.log(`  提示：${beat.clientMessage ?? '-'}`);

  await module.close();
  console.log('\n示例结束：节假日与调休日历可通过 updatePolicy() 每年热更新。');
}

await main();
