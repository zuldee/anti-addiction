/**
 * 示例：当前版本（实名认证系统未接入）如何手动填入实名认证信息。
 *
 * 运行：`node dist/examples/manualRealName.js`
 *
 * 覆盖 5 种手动途径：
 *   A. submitRealNameResult()  —— 主途径：直接回填权威认证结果
 *   B. devMode: true           —— 本地开发跳过实名核验
 *   C. unverifiedPolicy: 'minor' —— 不填也能进，但按未成年限制
 *   D. StaticRealNameProvider  —— 走「客户端带 token → 提供方核验」链路
 *   E. 自定义 RealNameProvider  —— 后续接入真实实名服务的位置
 * 以及「如何确认填进去了」：ack / getRealNameStatus / admin.getPlayerStatus / 审计日志。
 */
import {
  createAntiAddictionModule,
  MemoryStore,
  StaticRealNameProvider,
  type AntiAddictionConfig,
  type DeepPartial,
  type AntiAddictionPolicy,
  type RealNameProvider,
  type RealNameVerifyRequest,
  type RealNameResult,
} from '../index.js';

/* 周五 20:30 = 未成年人允许游戏时段内；周五 12:00 = 宵禁中 */
const FRIDAY_2030 = Date.parse('2025-05-02T20:30:00+08:00');
const FRIDAY_1200 = Date.parse('2025-05-02T12:00:00+08:00');

interface ScenarioOptions {
  title: string;
  startTime?: number;
  policy?: DeepPartial<AntiAddictionPolicy>;
  config?: Partial<AntiAddictionConfig>;
  /** 手动回填的实名结果（途径 A/B/C 用），userId 由示例自动注入 */
  submit?: Omit<RealNameResult, 'userId'>;
  /** 连接时是否携带客户端凭证（途径 D 用） */
  token?: string;
}

let userSeq = 100000;

async function scenario(options: ScenarioOptions): Promise<void> {
  const userId = (userSeq += 1); // 数字 userId，如 100001、100002…
  const sessionId = `session-${userId}`;
  const startTime = options.startTime ?? FRIDAY_2030;

  const module = createAntiAddictionModule({
    env: 'development',
    policy: options.policy ?? {},
    store: new MemoryStore({ clock: () => startTime }),
    clock: () => startTime,
    logger: { level: 'error' },
    ...options.config,
  });

  console.log(`\n──── ${options.title} ────`);

  if (options.config?.realNameProvider === undefined && options.submit) {
    const ack = await module.submitRealNameResult({ userId, ...options.submit });
    console.log(
      `  ① submitRealNameResult → accepted=${ack.accepted} status=${ack.status} ` +
        `ageGroup=${ack.ageGroup} age=${ack.age ?? '-'} realNameVerified=${ack.realNameVerified} ` +
        `cachedUntil=${ack.cachedUntil ? new Date(ack.cachedUntil).toISOString() : '-'}`
    );
  }

  const view = await module.getRealNameStatus(userId);
  console.log(
    `  ② getRealNameStatus → status=${view.status} ageGroup=${view.ageGroup} age=${view.age ?? '-'} ` +
      `maskedRealName=${view.maskedRealName ?? '-'} hashPrefix=${view.idCardHashPrefix ?? '-'}`
  );

  const connect = await module.onPlayerConnect({
    userId,
    sessionId,
    clientIp: '203.0.113.9',
    timestamp: startTime,
    ...(options.token ? { realNameToken: options.token } : {}),
  });
  console.log(
    `  ③ onPlayerConnect → allowed=${connect.allowed} realNameVerified=${connect.realNameVerified} ` +
      `ageGroup=${connect.ageGroup} denyReason=${connect.denyReason ?? '-'} ` +
      `remainingSeconds=${connect.remainingSeconds}`
  );
  if (connect.clientMessage) console.log(`     客户端提示：${connect.clientMessage}`);

  const status = await module.admin.getPlayerStatus(userId);
  console.log(
    `  ④ admin.getPlayerStatus → realNameVerified=${status.realNameVerified} ` +
      `ageGroup=${status.ageGroup} remainingTodaySeconds=${status.remainingTodaySeconds} ` +
      `isInCurfew=${status.isInCurfew}`
  );

  const audit = await module.admin.exportAuditLogs(0, startTime + 1000);
  console.log(`  ⑤ 审计日志类型：${audit.map((event) => event.type).join(' → ')}`);

  await module.close();
}

async function main(): Promise<void> {
  console.log('================ 途径 A：submitRealNameResult()（推荐） ================');

  await scenario({
    title: 'A1 成年玩家：只填出生日期',
    submit: { status: 'verified', birthDate: '1990-01-01', provider: 'manual', requestId: 'req-a1' },
  });

  await scenario({
    title: 'A2 未成年玩家（13 岁）：允许时段内，剩余时长受每日 60 分钟限制',
    submit: { status: 'verified', birthDate: '2012-05-01' },
  });

  await scenario({
    title: 'A3 未成年玩家 + 宵禁时段（周五 12:00）',
    startTime: FRIDAY_1200,
    submit: { status: 'verified', birthDate: '2012-05-01' },
  });

  await scenario({
    title: 'A4 只填身份证号（服务端解析出生日期，原文不落库）',
    submit: { status: 'verified', idCardNumber: '110101201205010011', realName: '李小明' },
  });

  await scenario({
    title: 'A5 只填年龄（age 优先于 birthDate）',
    submit: { status: 'verified', age: 9 },
  });

  await scenario({
    title: 'A6 认证失败（rejected）→ 仍按未实名处理',
    submit: { status: 'rejected', reason: 'ID_CARD_MISMATCH' },
  });

  await scenario({
    title: 'A7 异步受理中（pending）→ 仍按未实名处理',
    submit: { status: 'pending', requestId: 'req-a7' },
  });

  await scenario({
    title: 'A8 验证通过但没有任何年龄信息 → fail-closed 按未成年处理',
    submit: { status: 'verified', realName: '王五' },
  });

  console.log('\n================ 途径 B/C：不填实名的两种放行方式 ================');

  await scenario({
    title: 'B1 devMode=true：跳过实名核验，按 devFallbackAgeGroup（默认 adult）处理',
    config: { devMode: true },
  });

  await scenario({
    title: 'B2 devMode=true + devFallbackAgeGroup=minor：按未成年限制',
    config: { devMode: true, runtime: { devFallbackAgeGroup: 'minor' } },
  });

  await scenario({
    title: 'C1 unverifiedPolicy=minor：不填实名也放行，但按未成年受限',
    config: { runtime: { unverifiedPolicy: 'minor' } },
  });

  await scenario({
    title: 'C2 默认 unverifiedPolicy=deny：不填实名直接拒绝',
  });

  console.log('\n================ 途径 D：客户端带 token，由提供方核验 ================');

  await scenario({
    title: 'D1 StaticRealNameProvider（联调用）：token 任意，提供方固定返回成年结果',
    config: {
      realNameProvider: new StaticRealNameProvider({
        status: 'verified',
        birthDate: '2000-01-01',
        provider: 'static-demo',
      }),
    },
    token: 'client-token-abc',
  });

  await scenario({
    title: 'D2 默认 UnimplementedRealNameProvider：只登记 pending，不核验',
    token: 'client-token-abc',
  });

  await scenario({
    title: 'D3 自定义 RealNameProvider：这是后续接入真实实名服务的位置',
    config: {
      realNameProvider: new (class implements RealNameProvider {
        readonly name = 'my-realname-service';
        async verify(request: RealNameVerifyRequest): Promise<RealNameResult> {
          // 真实接入时：用 request.token 调用公安部 eID / 第三方实名 HTTP 接口
          const isAdult = request.token === 'adult-token';
          return {
            userId: request.userId,
            status: 'verified',
            provider: this.name,
            birthDate: isAdult ? '1988-03-03' : '2013-09-09',
            verifiedAt: request.timestamp,
          };
        }
      })(),
    },
    token: 'adult-token',
  });

  console.log('\n================ 改完怎么撤销 / 重新测 ================');
  const module = createAntiAddictionModule({
    env: 'development',
    policy: {},
    store: new MemoryStore({ clock: () => FRIDAY_2030 }),
    clock: () => FRIDAY_2030,
    logger: { level: 'error' },
  });
  await module.submitRealNameResult({ userId: 1, status: 'verified', birthDate: '1990-01-01' });
  console.log('  填入后：', (await module.getRealNameStatus(1)).status);
  await module.clearRealNameCache(1);
  console.log('  clearRealNameCache 后：', (await module.getRealNameStatus(1)).status);
  // 直接覆盖也是允许的（无需先清除）
  await module.submitRealNameResult({ userId: 1, status: 'verified', birthDate: '2012-05-01' });
  console.log('  再次覆盖填入 13 岁后：', (await module.getRealNameStatus(1)).ageGroup);
  await module.close();
}

await main();
