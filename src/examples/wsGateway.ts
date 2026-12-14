/**
 * 示例：WebSocket 游戏服务器（网关）如何集成防沉迷模块。
 *
 * 运行：`pnpm example`（或 `node dist/examples/wsGateway.js`）
 *
 * 该示例用「虚拟时钟 + 模拟网关」完整走一遍连接生命周期：
 *   连接被拒（未实名）→ 外部实名流程回填结果 → 重连 → 宵禁判定
 *   → 心跳计时 → 时长警告 → 强制下线 → 充值限制 → 审计导出。
 *
 * 说明：实名认证系统当前未实现，示例中用 `submitRealNameResult()` 模拟
 *      「外部认证系统返回结果」这一步。
 */
import {
  createAntiAddictionModule,
  MemoryStore,
  type AntiAddictionModule,
  type AuditEvent,
} from '../index.js';

/* ------------------------------------------------------------------ *
 * 1. 模拟一个最小 WebSocket 网关（真实项目里换成 ws / socket.io 的会话表）
 * ------------------------------------------------------------------ */

interface GatewaySocket {
  sessionId: string;
  userId: number;
  closed: boolean;
}

class FakeGateway {
  private readonly sockets = new Map<string, GatewaySocket>();

  open(sessionId: string, userId: number): GatewaySocket {
    const socket: GatewaySocket = { sessionId, userId, closed: false };
    this.sockets.set(sessionId, socket);
    return socket;
  }

  /** 由防沉迷模块回调触发：先发提示消息，宽限期后真正断开 */
  async forceDisconnect(sessionId: string, reason: string, gracePeriodMs: number): Promise<void> {
    const socket = this.sockets.get(sessionId);
    console.log(
      `  [网关] 收到强制下线请求 session=${sessionId} reason=${reason}，` +
        `向客户端发送 anti_addiction_force_logout，${gracePeriodMs}ms 后断开`
    );
    if (socket) socket.closed = true;
  }

  async sendTimeWarning(sessionId: string, remainingSeconds: number): Promise<void> {
    console.log(`  [网关] 向 session=${sessionId} 推送剩余时长提醒：${remainingSeconds} 秒`);
  }

  isOpen(sessionId: string): boolean {
    return this.sockets.get(sessionId)?.closed === false;
  }
}

/* ------------------------------------------------------------------ *
 * 2. 虚拟时钟（让示例在几秒内跑完一整天）
 * ------------------------------------------------------------------ */

const VIRTUAL_START = Date.parse('2025-05-02T19:50:00+08:00'); // 周五 19:50
let virtualNow = VIRTUAL_START;
const clock = () => virtualNow;

async function tick(seconds: number, realDelayMs = 0): Promise<void> {
  virtualNow += seconds * 1000;
  if (realDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, realDelayMs));
}

function localTime(timestamp: number): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(timestamp));
}

/* ------------------------------------------------------------------ *
 * 3. 组装模块
 * ------------------------------------------------------------------ */

const auditTrail: AuditEvent[] = [];
const gateway = new FakeGateway();

const antiAddiction: AntiAddictionModule = createAntiAddictionModule({
  env: 'development',
  // 实名认证服务参数先占位（当前版本不发起请求）
  realNameVerifyUrl: 'https://realname.example.com/verify',
  realNameSecretKey: 'demo-secret',
  policy: {
    version: '2025.05-demo',
    effectiveFrom: '2025-01-01T00:00:00+08:00',
  },
  // 生产环境传 redis: { host, port, keyPrefix: 'game:aa:' }，这里用内存存储跑演示
  store: new MemoryStore({ clock }),
  clock,
  logger: {
    level: 'warn',
    onAudit: (event) => auditTrail.push(event),
  },
  handlers: {
    onForceDisconnect: (sessionId, reason, gracePeriodMs) =>
      gateway.forceDisconnect(sessionId, reason, gracePeriodMs),
    onTimeWarning: (sessionId, remainingSeconds) =>
      gateway.sendTimeWarning(sessionId, remainingSeconds),
    onRealNameResult: async (userId, result) => {
      console.log(
        `  [实名回调] userId=${userId} status=${result.status} → 游戏服务器可放行/刷新权限`
      );
    },
  },
});

/* ------------------------------------------------------------------ *
 * 4. 走一遍连接生命周期
 * ------------------------------------------------------------------ */

/** 游戏侧的数字用户 ID */
const USER_ID = 10086;

function banner(title: string): void {
  const weekday = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    weekday: 'short',
  }).format(new Date(virtualNow));
  console.log(`\n=== ${title}（${weekday} ${localTime(virtualNow)}）===`);
}

async function tryConnect(sessionId: string, options: { token?: string } = {}): Promise<boolean> {
  const result = await antiAddiction.onPlayerConnect({
    userId: USER_ID,
    sessionId,
    clientIp: '203.0.113.24',
    deviceId: 'device-abc',
    timestamp: virtualNow,
    ...(options.token ? { realNameToken: options.token } : {}),
  });
  console.log(
    `  [登录] allowed=${result.allowed} 实名=${result.realNameVerified} ` +
      `年龄区间=${result.ageGroup} 拒绝原因=${result.denyReason ?? '-'} ` +
      `剩余=${result.remainingSeconds}s`
  );
  if (result.clientMessage) console.log(`  [提示客户端] ${result.clientMessage}`);
  if (result.monitorOnly) console.log('  [灰度] 本次判定本应拦截，monitor 模式下放行');
  return result.allowed;
}

async function main(): Promise<void> {
  banner('1. 未实名玩家连接（应当被拒）');
  await tryConnect('session-a', { token: 'client-realname-token' });

  banner('2. 外部实名认证系统回填结果（玩家 13 岁）');
  const ack = await antiAddiction.submitRealNameResult({
    userId: USER_ID,
    status: 'verified',
    birthDate: '2012-05-01',
    realName: '小明',
    idCardNumber: '110101201205010011',
    provider: 'demo-eid',
    requestId: 'rn-20250502-0001',
  });
  console.log(
    `  [实名结果] accepted=${ack.accepted} 年龄区间=${ack.ageGroup} 年龄=${ack.age} ` +
      `缓存至=${new Date(ack.cachedUntil).toISOString()}`
  );

  banner('3. 已实名但处于宵禁时段');
  await tryConnect('session-a');

  banner('4. 等到 20:05（允许时段内）重新连接');
  await tick(15 * 60, 200);
  const connected = await tryConnect('session-b');
  if (!connected) return;

  banner('5. 心跳计时（每 30 秒一次）');
  let heartbeatCount = 0;
  for (;;) {
    await tick(30, 60); // 虚拟时间 30 秒，真实等待 60ms 便于观察
    heartbeatCount += 1;
    const beat = await antiAddiction.onHeartbeat({
      userId: USER_ID,
      sessionId: 'session-b',
      timestamp: virtualNow,
      // 客户端自报的剩余时长不可信：这里在第 5 次心跳故意上报一个异常值，
      // 服务端会记录 heartbeat_anomaly 审计但不采信
      ...(heartbeatCount === 5 ? { clientReportedRemainingSeconds: 999_999 } : {}),
    });
    if (heartbeatCount % 20 === 0 || beat.action !== 'none') {
      console.log(
        `  [心跳#${heartbeatCount}] 今日已玩=${beat.todayPlayedSeconds}s ` +
          `本会话=${beat.currentSessionSeconds}s 剩余=${beat.remainingSeconds}s ` +
          `动作=${beat.action}`
      );
    }
    if (beat.action === 'force_disconnect') {
      console.log(`  [客户端] 收到 anti_addiction_force_logout: ${beat.clientMessage ?? ''}`);
      break;
    }
    if (heartbeatCount > 400) {
      console.log('  [示例] 心跳次数超过预期，提前结束');
      break;
    }
  }

  if (!gateway.isOpen('session-b')) {
    await antiAddiction.onPlayerDisconnect({
      userId: USER_ID,
      sessionId: 'session-b',
      timestamp: virtualNow,
      reason: 'anti_addiction_force_logout',
    });
  }

  banner('6. 充值限制');
  for (const amount of [6000, 5000, 100]) {
    const createdAt = virtualNow;
    const check = await antiAddiction.checkPayment({
      userId: USER_ID,
      amount,
      orderId: `order-${amount}`,
      timestamp: createdAt,
    });
    console.log(
      `  [充值校验] 金额=${(amount / 100).toFixed(2)}元 allowed=${check.allowed} ` +
        `原因=${check.reason ?? '-'} 单笔限额=${(check.singleLimit / 100).toFixed(2)}元 ` +
        `本月已充=${(check.monthSpent / 100).toFixed(2)}元`
    );
    if (check.allowed) {
      await antiAddiction.reportPayment({
        userId: USER_ID,
        amount,
        orderId: `order-${amount}`,
        timestamp: createdAt,
      });
      console.log('  [充值上报] 已累计到本月消费');
    }
  }

  banner('7. 运营查询与审计导出');
  const status = await antiAddiction.admin.getPlayerStatus(USER_ID);
  console.log('  [玩家状态]', {
    realNameVerified: status.realNameVerified,
    ageGroup: status.ageGroup,
    todayPlayedSeconds: status.todayPlayedSeconds,
    remainingTodaySeconds: status.remainingTodaySeconds,
    isInCurfew: status.isInCurfew,
    lastHeartbeatAt: status.lastHeartbeatAt > 0 ? localTime(status.lastHeartbeatAt) : '(会话已结束)',
  });

  await antiAddiction.admin.grantExemption(USER_ID, 30, 'gm-007');
  console.log('  [豁免] 已为玩家开通 30 分钟时长豁免（已审计）');

  const logs = await antiAddiction.admin.exportAuditLogs(VIRTUAL_START, virtualNow + 1000);
  const summary = logs.reduce<Record<string, number>>((acc, event) => {
    acc[event.type] = (acc[event.type] ?? 0) + 1;
    return acc;
  }, {});
  console.log('  [审计日志] 共', logs.length, '条 →', summary);

  await antiAddiction.close();
  console.log('\n示例结束：所有合规判定（登录、宵禁、时长、充值）均由服务端完成，客户端无法绕过。');
}

await main();
