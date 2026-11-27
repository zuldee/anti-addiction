/**
 * 防沉迷模块主实现。
 *
 * 设计原则（对应设计文档「关键实现注意事项」）：
 *  1. 合规判断全部在服务端完成，客户端上报的任何"剩余时长/已实名"都不可信；
 *  2. 模块不直接操作 WebSocket，只通过 sessionId + 事件回调驱动游戏服务器执行断开/提醒；
 *  3. 时长统计以心跳为计量单位，落到 Redis 原子累加，多节点共享；
 *  4. 无法判定的一律 fail-closed（视同未成年人）；
 *  5. **实名认证系统当前未实现**：只保留 `RealNameProvider` 扩展点与
 *     `submitRealNameResult()` 结果入口，模块内部不发起任何实名核验请求。
 *
 * 失败策略：
 *  - 连接阶段（onPlayerConnect）：存储/内部异常 → 拒绝进入（fail-closed）；
 *  - 心跳阶段（onHeartbeat）：存储异常 → 不下发强制下线（fail-soft），仅告警与审计，
 *    避免 Redis 抖动导致全体玩家被踢下线。
 */
import { randomUUID } from 'node:crypto';
import type {
  AgeGroup,
  AntiAddictionAdmin,
  AntiAddictionConfig,
  AntiAddictionModule,
  AntiAddictionPolicy,
  AntiAddictionRuntimeConfig,
  AuditEvent,
  AuditEventType,
  AuditLog,
  ConnectResult,
  DeepPartial,
  DenyReason,
  DisconnectParams,
  HeartbeatParams,
  HeartbeatResult,
  PartialEventHandlers,
  PlayEligibilityCheckParams,
  PlayEligibilityResult,
  PaymentCheckParams,
  PaymentCheckResult,
  PaymentDenyReason,
  PaymentReportParams,
  UserAntiAddictionStatus,
  UserConnectParams,
  RealNameProvider,
  RealNameResult,
  RealNameResultAck,
  RealNameStatusView,
  StoredRealNameRecord,
  StoredSessionState,
} from './types.js';
import type { InternalConfig } from './config.js';
import { ConfigError, InvalidArgumentError, AntiAddictionError } from './errors.js';
import { assertUserId, isValidUserId } from './user-id.js';
import { normalizeConfig, validateRuntimeConfig } from './config.js';
import { createStore, type CreatedStore } from './store/index.js';
import { Semaphore } from './realname/semaphore.js';
import {
  digestToken,
  hashIdCard,
  idCardHashPrefix,
  maskRealName,
  parseBirthDateFromIdCard,
} from './realname/identity.js';
import {
  ageFromBirthDate,
  dayKeyOf,
  formatDuration,
  getCurfewStatus,
  monthKeyOf,
  weekKeyOf,
  type CurfewDayKind,
  type CurfewStatus,
} from './time.js';
import {
  ageGroupOf,
  deepClone,
  defaultHeartbeatTimeout,
  isPolicyEffective,
  mergeDeep,
  resolvePaymentLimit,
  resolveTimeLimits,
  validatePolicy,
  type ResolvedTimeLimits,
} from './policy.js';

/* ------------------------------------------------------------------ *
 * 内部辅助类型
 * ------------------------------------------------------------------ */

interface RealNameResolution {
  record: StoredRealNameRecord | null;
  source: 'cache' | 'provider' | 'repository' | 'none' | 'error';
}

interface LimitAssessment {
  /** -1 表示无限制 */
  remainingSeconds: number;
  /** 命中的拒绝原因（undefined 表示未命中任何限制） */
  denyReason?: DenyReason;
  /** 宵禁中的提示信息所需：距下一个可玩窗口的秒数 */
  secondsUntilNextWindow: number;
  isInCurfew: boolean;
  /** 今天的日历归类（节假日 / 调休补班 / 普通日） */
  dayKind?: CurfewDayKind;
  /** 今天的节假日或调休名称 */
  dayName?: string;
}

/* ------------------------------------------------------------------ *
 * 模块实现
 * ------------------------------------------------------------------ */

class AntiAddictionModuleImpl implements AntiAddictionModule, AntiAddictionAdmin {
  private readonly cfg: InternalConfig;
  private readonly store: CreatedStore;
  private readonly semaphore: Semaphore;
  private policy: AntiAddictionPolicy;
  private runtime: AntiAddictionRuntimeConfig;
  private heartbeatTimeoutExplicit: boolean;
  private handlers: PartialEventHandlers;
  private closed = false;
  readonly admin: AntiAddictionAdmin;

  constructor(cfg: InternalConfig, store: CreatedStore) {
    this.cfg = cfg;
    this.store = store;
    this.policy = cfg.policy;
    this.runtime = cfg.runtime;
    this.heartbeatTimeoutExplicit = cfg.heartbeatTimeoutExplicit;
    this.handlers = cfg.handlers;
    this.semaphore = new Semaphore(this.runtime.realNameVerifyConcurrency);
    this.admin = this;
  }

  get storeKind(): CreatedStore['kind'] {
    return this.store.kind;
  }

  async ready(): Promise<void> {
    await this.store.ready;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.handlers = {};
    await this.store.store.close?.();
  }

  setEventHandlers(handlers: PartialEventHandlers): void {
    this.handlers = { ...this.handlers, ...handlers };
  }

  getPolicy(): AntiAddictionPolicy {
    return deepClone(this.policy);
  }

  getRuntimeConfig(): AntiAddictionRuntimeConfig {
    return deepClone(this.runtime);
  }

  /* ================================================================ *
   * 连接生命周期
   * ================================================================ */

  async checkPlayEligibility(
    params: PlayEligibilityCheckParams
  ): Promise<PlayEligibilityResult> {
    this.assertOpen();
    assertUserId(params?.userId);
    const ts = this.now(params.timestamp);
    const { userId } = params;

    if (this.runtime.mode === 'disabled') {
      return {
        allowed: true,
        realNameVerified: false,
        ageGroup: 'unknown',
        remainingSeconds: -1,
        todayPlayedSeconds: 0,
        weekPlayedSeconds: 0,
        isInCurfew: false,
        clientMessage: '防沉迷模块已关闭',
        monitorOnly: false,
      };
    }

    try {
      const resolution = await this.resolveRealName({ userId, timestamp: ts });
      const realName = resolution.record;
      const verified = realName?.status === 'verified';
      const ageGroup: AgeGroup = this.effectiveAgeGroup(
        verified,
        realName?.ageGroup
      );
      const exemption = await this.store.store.getExemption(userId);
      const exemptionActive = exemption !== null && exemption.expiresAt > ts;
      const cooldownUntil = await this.store.store.getCooldown(userId);
      const timezone = this.policy.curfew.timezone;
      const keys = {
        dayKey: dayKeyOf(ts, timezone),
        weekKey: weekKeyOf(ts, timezone),
      };
      const playtime = await this.store.store.getPlaytime(userId, keys);
      const curfew = getCurfewStatus(ts, this.policy.curfew);
      const assessment = this.assessLimits({
        ts,
        ageGroup,
        limits: resolveTimeLimits(this.policy, ageGroup),
        curfew,
        todaySeconds: playtime.todaySeconds,
        weekSeconds: playtime.weekSeconds,
        sessionSeconds: 0,
        cooldownUntil,
        realNameVerified: verified,
        bypassed: this.isBypassed(params.roles) || exemptionActive,
        checkSessionLimit: false,
      });
      const enforce = this.runtime.mode === 'enforce';
      const wouldDeny = assessment.denyReason !== undefined;
      const result: PlayEligibilityResult = {
        allowed: !wouldDeny || !enforce,
        realNameVerified: verified,
        ageGroup,
        remainingSeconds: wouldDeny ? 0 : assessment.remainingSeconds,
        todayPlayedSeconds: playtime.todaySeconds,
        weekPlayedSeconds: playtime.weekSeconds,
        isInCurfew: ageGroup !== 'adult' && curfew.inCurfew,
      };
      if (assessment.denyReason !== undefined) {
        result.denyReason = assessment.denyReason;
      }
      const message = this.buildClientMessage(assessment, ageGroup, verified);
      if (message !== undefined) result.clientMessage = message;
      if (wouldDeny && !enforce) result.monitorOnly = true;
      if (
        ageGroup !== 'adult' &&
        curfew.inCurfew &&
        curfew.secondsUntilNextWindow > 0
      ) {
        result.secondsUntilNextWindow = curfew.secondsUntilNextWindow;
      }
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const unavailable =
        err instanceof AntiAddictionError && err.code === 'STORE_UNAVAILABLE';
      const enforce = this.runtime.mode === 'enforce';
      this.cfg.logger.error('checkPlayEligibility 异常', {
        userId,
        error: message,
      });
      return {
        allowed: !enforce,
        realNameVerified: false,
        ageGroup: 'unknown',
        remainingSeconds: 0,
        todayPlayedSeconds: 0,
        weekPlayedSeconds: 0,
        isInCurfew: false,
        ...(enforce
          ? { denyReason: unavailable ? 'STORE_UNAVAILABLE' : 'INTERNAL_ERROR' }
          : { monitorOnly: true }),
        clientMessage: '服务暂时不可用，请稍后再试',
      };
    }
  }

  async onPlayerConnect(params: UserConnectParams): Promise<ConnectResult> {
    this.assertOpen();
    this.assertConnectParams(params);
    const ts = this.now(params.timestamp);
    const { userId, sessionId } = params;

    if (this.runtime.mode === 'disabled') {
      await this.audit('module_disabled', {
        userId,
        sessionId,
        reason: 'MODULE_DISABLED',
        enforcement: false,
        detail: { phase: 'connect' },
      });
      return {
        allowed: true,
        realNameVerified: false,
        ageGroup: 'unknown',
        remainingSeconds: -1,
        clientMessage: '防沉迷模块已关闭',
        monitorOnly: false,
      };
    }

    try {
      /* 1. 实名状态：优先读缓存，未命中且带凭证时走提供方（当前默认未实现，只登记 pending） */
      const resolution = await this.resolveRealName({
        userId,
        token: params.realNameToken,
        clientIp: params.clientIp,
        deviceId: params.deviceId,
        timestamp: ts,
      });
      const realName = resolution.record;
      const verified = realName?.status === 'verified';
      const ageGroup: AgeGroup = this.effectiveAgeGroup(verified, realName?.ageGroup);

      /* 2. 白名单（GM）与时长豁免 */
      const bypassed = this.isBypassed(params.roles);
      const exemption = await this.store.store.getExemption(userId);
      const exemptionActive = exemption !== null && exemption.expiresAt > ts;

      /* 3. 冷却（单次连续在线超时后的强制休息） */
      const cooldownUntil = await this.store.store.getCooldown(userId);

      /* 4. 已有会话（同 sessionId 视为续用，否则为其它节点的旧会话） */
      const existing = await this.store.store.getSession(userId);
      const resumed = existing !== null && existing.sessionId === sessionId ? existing : null;

      /* 5. 当日/当周累计时长 */
      const timezone = this.policy.curfew.timezone;
      const keys = { dayKey: dayKeyOf(ts, timezone), weekKey: weekKeyOf(ts, timezone) };
      const playtime = await this.store.store.getPlaytime(userId, keys);
      const curfew = getCurfewStatus(ts, this.policy.curfew);
      // 宵禁只约束未成年人（含无法判定年龄者），成年人不算「处于宵禁」
      const isInCurfew = ageGroup !== 'adult' && curfew.inCurfew;
      const limits = resolveTimeLimits(this.policy, ageGroup);

      const assessment = this.assessLimits({
        ts,
        ageGroup,
        limits,
        curfew,
        todaySeconds: playtime.todaySeconds,
        weekSeconds: playtime.weekSeconds,
        sessionSeconds: resumed ? resumed.sessionSeconds : 0,
        cooldownUntil,
        realNameVerified: verified,
        bypassed: bypassed || exemptionActive,
        checkSessionLimit: true,
      });

      const enforce = this.runtime.mode === 'enforce';
      const wouldDeny = assessment.denyReason !== undefined;
      const allowed = !wouldDeny || !enforce;
      const monitorOnly = wouldDeny && !enforce;

      if (wouldDeny) {
        await this.audit('connect_denied', {
          userId,
          sessionId,
          ageGroup,
          reason: assessment.denyReason,
          enforcement: enforce,
          detail: {
            todayPlayedSeconds: playtime.todaySeconds,
            weekPlayedSeconds: playtime.weekSeconds,
            isInCurfew,
            realNameVerified: verified,
            realNameSource: resolution.source,
            clientIp: params.clientIp,
            deviceId: params.deviceId,
            monitorOnly,
          },
        });
      }

      if (allowed) {
        // 记录/替换会话，供多节点共享与心跳计时
        if (existing && existing.sessionId !== sessionId) {
          await this.audit('session_replaced', {
            userId,
            sessionId,
            reason: 'NEW_SESSION_ON_SAME_PLAYER',
            enforcement: false,
            detail: {
              previousSessionId: existing.sessionId,
              previousNodeId: existing.nodeId,
              previousLastHeartbeatAt: existing.lastHeartbeatAt,
            },
          });
        }
        const session: StoredSessionState = {
          userId,
          sessionId,
          nodeId: params.nodeId ?? this.cfg.nodeId,
          startedAt: resumed ? resumed.startedAt : ts,
          lastHeartbeatAt: ts,
          sessionSeconds: resumed ? resumed.sessionSeconds : 0,
          dayKey: keys.dayKey,
          weekKey: keys.weekKey,
          todayPlayedSeconds: playtime.todaySeconds,
          weekPlayedSeconds: playtime.weekSeconds,
          ageGroup,
          realNameVerified: verified,
          warned: false,
          forceDisconnectIssued: false,
          inCurfew: isInCurfew,
        };
        if (params.clientIp !== undefined) session.clientIp = params.clientIp;
        if (params.deviceId !== undefined) session.deviceId = params.deviceId;
        if (params.roles !== undefined) session.roles = [...params.roles];
        await this.store.store.setSession(userId, session, this.runtime.sessionTtlSeconds);

        await this.audit('connect', {
          userId,
          sessionId,
          ageGroup,
          enforcement: false,
          detail: {
            realNameVerified: verified,
            realNameSource: resolution.source,
            remainingSeconds: assessment.remainingSeconds,
            todayPlayedSeconds: playtime.todaySeconds,
            weekPlayedSeconds: playtime.weekSeconds,
            isInCurfew,
            nodeId: session.nodeId,
          },
        });
      }

      const result: ConnectResult = {
        allowed,
        realNameVerified: verified,
        ageGroup,
        remainingSeconds: wouldDeny ? 0 : assessment.remainingSeconds,
        todayPlayedSeconds: playtime.todaySeconds,
        weekPlayedSeconds: playtime.weekSeconds,
      };
      if (assessment.denyReason !== undefined) result.denyReason = assessment.denyReason;
      const message = this.buildClientMessage(assessment, ageGroup, verified);
      if (message !== undefined) result.clientMessage = message;
      if (monitorOnly) result.monitorOnly = true;
      if (ageGroup !== 'adult' && curfew.inCurfew && curfew.secondsUntilNextWindow > 0) {
        result.secondsUntilNextWindow = curfew.secondsUntilNextWindow;
      }
      return result;
    } catch (err) {
      return this.handleConnectFailure(err, userId, sessionId);
    }
  }

  async onHeartbeat(params: HeartbeatParams): Promise<HeartbeatResult> {
    this.assertOpen();
    this.assertHeartbeatParams(params);
    const ts = this.now(params.timestamp);
    const { userId, sessionId } = params;
    const heartbeatInterval = this.policy.heartbeatIntervalSeconds;

    if (this.runtime.mode === 'disabled') {
      return this.disabledHeartbeatResult();
    }

    let session: StoredSessionState | null;
    try {
      session = await this.store.store.getSession(userId);
    } catch (err) {
      this.cfg.logger.error('读取会话失败，本次心跳不下发强制下线（fail-soft）', {
        userId,
        sessionId,
        error: String(err),
      });
      return {
        allowed: true,
        sessionActive: false,
        action: 'none',
        remainingSeconds: -1,
        todayPlayedSeconds: 0,
        weekPlayedSeconds: 0,
        currentSessionSeconds: 0,
        ageGroup: 'unknown',
        realNameVerified: false,
        isInCurfew: false,
        nextHeartbeatIntervalSeconds: heartbeatInterval,
        clientMessage: '防沉迷服务暂不可用，本次心跳未做时长结算',
      };
    }

    if (!session || session.sessionId !== sessionId) {
      return {
        allowed: false,
        sessionActive: false,
        action: 'none',
        remainingSeconds: 0,
        todayPlayedSeconds: session?.todayPlayedSeconds ?? 0,
        weekPlayedSeconds: session?.weekPlayedSeconds ?? 0,
        currentSessionSeconds: session?.sessionSeconds ?? 0,
        ageGroup: session?.ageGroup ?? 'unknown',
        realNameVerified: session?.realNameVerified ?? false,
        isInCurfew: false,
        denyReason: 'SESSION_NOT_FOUND',
        clientMessage: '会话已失效，请重新登录',
        nextHeartbeatIntervalSeconds: heartbeatInterval,
      };
    }

    try {
      /* 1. 累加实际间隔时长（客户端心跳驱动，反映真实在线状态） */
      const lastTick = session.lastHeartbeatAt || session.startedAt;
      const rawDeltaSeconds = Math.max(0, Math.floor((ts - lastTick) / 1000));
      let deltaSeconds = rawDeltaSeconds;
      if (rawDeltaSeconds > this.runtime.heartbeatTimeoutSeconds) {
        // 超过失联判定阈值：视为离线，只按一个心跳间隔计量，避免把离线时间算成游戏时长
        deltaSeconds = Math.min(rawDeltaSeconds, heartbeatInterval);
        await this.audit('heartbeat_gap', {
          userId,
          sessionId,
          reason: 'HEARTBEAT_TIMEOUT',
          enforcement: false,
          detail: {
            gapSeconds: rawDeltaSeconds,
            timeoutSeconds: this.runtime.heartbeatTimeoutSeconds,
            countedSeconds: deltaSeconds,
          },
        });
      }

      const timezone = this.policy.curfew.timezone;
      const keys = { dayKey: dayKeyOf(ts, timezone), weekKey: weekKeyOf(ts, timezone) };
      const previousDayKey = session.dayKey;
      const playtime = await this.store.store.addPlaytime(
        userId,
        keys,
        deltaSeconds,
        this.runtime.playtimeTtlSeconds
      );

      session.sessionSeconds += deltaSeconds;
      session.lastHeartbeatAt = ts;
      session.dayKey = keys.dayKey;
      session.weekKey = keys.weekKey;
      session.todayPlayedSeconds = playtime.todaySeconds;
      session.weekPlayedSeconds = playtime.weekSeconds;

      /* 2. 会话内补一次实名状态（外部刚回填结果时立即生效，无需重连） */
      let realNameVerified = session.realNameVerified;
      let ageGroup = session.ageGroup;
      if (this.cfg.realNameRepository && realNameVerified && ageGroup === 'minor' && previousDayKey !== keys.dayKey) {
        const current = await this.cfg.realNameRepository.getRealName(userId, ts);
        // An administrator's re-verification flag affects only the next connection.
        if (current?.status === 'verified' && current.ageGroup === 'adult') {
          ageGroup = 'adult';
          session.ageGroup = 'adult';
        }
      } else if (!realNameVerified) {
        const cached = await this.store.store.getRealName(userId);
        if (cached && cached.status === 'verified') {
          realNameVerified = true;
          ageGroup = cached.ageGroup;
          session.realNameVerified = true;
          session.ageGroup = cached.ageGroup;
        }
      }

      /* 3. 限制判定 */
      const exemption = await this.store.store.getExemption(userId);
      const exemptionActive = exemption !== null && exemption.expiresAt > ts;
      const bypassed = this.isBypassed(session.roles) || exemptionActive;
      const cooldownUntil = await this.store.store.getCooldown(userId);
      const curfew = getCurfewStatus(ts, this.policy.curfew);
      // 宵禁只约束未成年人（含无法判定年龄者），成年人不算「处于宵禁」
      const isInCurfew = ageGroup !== 'adult' && curfew.inCurfew;
      const limits = resolveTimeLimits(this.policy, ageGroup);

      const assessment = this.assessLimits({
        ts,
        ageGroup,
        limits,
        curfew,
        todaySeconds: playtime.todaySeconds,
        weekSeconds: playtime.weekSeconds,
        sessionSeconds: session.sessionSeconds,
        cooldownUntil,
        realNameVerified,
        bypassed,
        checkSessionLimit: true,
      });

      const enforce = this.runtime.mode === 'enforce';
      const wouldDeny = assessment.denyReason !== undefined;
      const allowed = !wouldDeny || !enforce;
      const monitorOnly = wouldDeny && !enforce;

      /* 4. 决定动作并回调游戏服务器 */
      let action: HeartbeatResult['action'] = 'none';
      if (wouldDeny) {
        session.warned = false;
        if (enforce && this.runtime.forceDisconnectEnabled && !session.forceDisconnectIssued) {
          action = 'force_disconnect';
          session.forceDisconnectIssued = true;
          const reason = assessment.denyReason as DenyReason;
          await this.audit('force_disconnect', {
            userId,
            sessionId,
            ageGroup,
            reason,
            enforcement: true,
            detail: {
              gracePeriodMs: this.runtime.forceDisconnectGraceMs,
              todayPlayedSeconds: playtime.todaySeconds,
              weekPlayedSeconds: playtime.weekSeconds,
              sessionSeconds: session.sessionSeconds,
              isInCurfew,
            },
          });
          await this.invokeHandler('onForceDisconnect', () =>
            this.handlers.onForceDisconnect?.(
              sessionId,
              reason,
              this.runtime.forceDisconnectGraceMs
            )
          );
          // 单次连续在线超时 → 进入强制休息冷却
          if (reason === 'SESSION_LIMIT_EXCEEDED' && limits.cooldownMinutes > 0) {
            const until = ts + limits.cooldownMinutes * 60_000;
            await this.store.store.setCooldown(userId, until, limits.cooldownMinutes * 60);
            session.forceDisconnectIssued = true;
            await this.audit('cooldown_started', {
              userId,
              sessionId,
              ageGroup,
              reason: 'SESSION_LIMIT_EXCEEDED',
              detail: { cooldownMinutes: limits.cooldownMinutes, until },
            });
          }
        }
      } else if (
        assessment.remainingSeconds >= 0 &&
        assessment.remainingSeconds <= this.policy.warningThresholdSeconds
      ) {
        if (!session.warned) {
          action = 'warn';
          session.warned = true;
          await this.audit('time_warning', {
            userId,
            sessionId,
            ageGroup,
            enforcement: false,
            detail: { remainingSeconds: assessment.remainingSeconds },
          });
          await this.invokeHandler('onTimeWarning', () =>
            this.handlers.onTimeWarning?.(sessionId, assessment.remainingSeconds)
          );
        }
      } else {
        session.warned = false;
      }

      session.inCurfew = isInCurfew;
      await this.store.store.setSession(userId, session, this.runtime.sessionTtlSeconds);

      /* 5. 客户端自报剩余时长的偏差监控（不信任客户端，仅留痕） */
      let clientDriftSeconds: number | undefined;
      if (
        params.clientReportedRemainingSeconds !== undefined &&
        assessment.remainingSeconds >= 0
      ) {
        clientDriftSeconds =
          Math.floor(params.clientReportedRemainingSeconds) - assessment.remainingSeconds;
        if (Math.abs(clientDriftSeconds) > heartbeatInterval * 3) {
          await this.audit('heartbeat_anomaly', {
            userId,
            sessionId,
            ageGroup,
            reason: 'CLIENT_REPORTED_REMAINING_MISMATCH',
            enforcement: false,
            detail: {
              clientReportedRemainingSeconds: Math.floor(
                params.clientReportedRemainingSeconds
              ),
              serverRemainingSeconds: assessment.remainingSeconds,
              driftSeconds: clientDriftSeconds,
            },
          });
        }
      }

      const result: HeartbeatResult = {
        allowed,
        sessionActive: true,
        action,
        remainingSeconds: wouldDeny ? 0 : assessment.remainingSeconds,
        todayPlayedSeconds: playtime.todaySeconds,
        weekPlayedSeconds: playtime.weekSeconds,
        currentSessionSeconds: session.sessionSeconds,
        ageGroup,
        realNameVerified,
        isInCurfew,
        nextHeartbeatIntervalSeconds: heartbeatInterval,
      };
      if (assessment.denyReason !== undefined) result.denyReason = assessment.denyReason;
      const message = this.buildClientMessage(assessment, ageGroup, realNameVerified);
      if (message !== undefined) result.clientMessage = message;
      if (action === 'force_disconnect') {
        result.forceDisconnectAt = ts + this.runtime.forceDisconnectGraceMs;
      }
      if (monitorOnly) result.monitorOnly = true;
      if (clientDriftSeconds !== undefined) result.clientDriftSeconds = clientDriftSeconds;
      return result;
    } catch (err) {
      // 心跳阶段 fail-soft：不下发强制下线，避免存储抖动导致全体掉线
      this.cfg.logger.error('心跳处理异常，本次未做限制判定（fail-soft）', {
        userId,
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        allowed: true,
        sessionActive: true,
        action: 'none',
        remainingSeconds: -1,
        todayPlayedSeconds: session.todayPlayedSeconds,
        weekPlayedSeconds: session.weekPlayedSeconds,
        currentSessionSeconds: session.sessionSeconds,
        ageGroup: session.ageGroup,
        realNameVerified: session.realNameVerified,
        isInCurfew: session.inCurfew,
        nextHeartbeatIntervalSeconds: heartbeatInterval,
        clientMessage: '防沉迷服务暂不可用，本次心跳未做时长结算',
      };
    }
  }

  async onPlayerDisconnect(params: DisconnectParams): Promise<void> {
    this.assertOpen();
    this.assertDisconnectParams(params);
    const ts = this.now(params.timestamp);
    const { userId, sessionId } = params;

    const session = await this.store.store.getSession(userId);
    if (!session) {
      this.cfg.logger.debug('断开事件未找到会话记录，忽略', { userId, sessionId });
      return;
    }
    if (session.sessionId !== sessionId) {
      // 玩家已在新会话中（旧连接的 close 事件迟到），不能误删新会话
      this.cfg.logger.debug('断开事件 sessionId 不匹配（可能是迟到的旧连接事件），忽略', {
        userId,
        sessionId,
        currentSessionId: session.sessionId,
      });
      return;
    }

    // 结算最后一次心跳到断开之间的时长
    const lastTick = session.lastHeartbeatAt || session.startedAt;
    const rawDeltaSeconds = Math.max(0, Math.floor((ts - lastTick) / 1000));
    const deltaSeconds =
      rawDeltaSeconds > this.runtime.heartbeatTimeoutSeconds
        ? Math.min(rawDeltaSeconds, this.policy.heartbeatIntervalSeconds)
        : rawDeltaSeconds;

    const timezone = this.policy.curfew.timezone;
    const keys = { dayKey: dayKeyOf(ts, timezone), weekKey: weekKeyOf(ts, timezone) };
    const playtime = await this.store.store.addPlaytime(
      userId,
      keys,
      deltaSeconds,
      this.runtime.playtimeTtlSeconds
    );
    session.sessionSeconds += deltaSeconds;

    await this.store.store.deleteSession(userId);

    await this.audit('disconnect', {
      userId,
      sessionId,
      ageGroup: session.ageGroup,
      enforcement: false,
      reason: params.reason ?? 'CLIENT_DISCONNECT',
      detail: {
        sessionSeconds: session.sessionSeconds,
        todayPlayedSeconds: playtime.todaySeconds,
        weekPlayedSeconds: playtime.weekSeconds,
      },
    });
  }

  /* ================================================================ *
   * 充值
   * ================================================================ */

  async checkPayment(params: PaymentCheckParams): Promise<PaymentCheckResult> {
    this.assertOpen();
    this.assertPaymentParams(params);
    const ts = this.now(params.timestamp);
    const { userId, amount } = params;

    if (!this.runtime.paymentLimitEnabled || this.runtime.mode === 'disabled') {
      return {
        allowed: true,
        ageGroup: 'unknown',
        singleLimit: -1,
        monthlyLimit: -1,
        monthSpent: 0,
        remainingMonthlyQuota: -1,
      };
    }

    const record = this.cfg.realNameRepository
      ? await this.cfg.realNameRepository.getRealName(userId, ts)
      : await this.store.store.getRealName(userId);
    const verified = record?.status === 'verified';
    const age = verified
      ? record.birthDate
        ? ageFromBirthDate(record.birthDate, ts, 'Asia/Shanghai')
        : record.age
      : undefined;
    const ageGroup = this.effectiveAgeGroup(
      verified,
      age !== undefined ? ageGroupOf(age, 18) : record?.birthDate ? 'unknown' : record?.ageGroup
    );

    const limit = resolvePaymentLimit(this.policy, { age, ageGroup });
    const monthKey = monthKeyOf(ts, 'Asia/Shanghai');
    const monthSpent = await this.store.store.getPayment(userId, monthKey);

    let reason: PaymentDenyReason | undefined;
    if (!verified && !this.cfg.devMode) {
      reason = 'NOT_VERIFIED';
    } else if (limit.singleLimit >= 0 && amount > limit.singleLimit) {
      reason = 'SINGLE_LIMIT_EXCEEDED';
    } else if (limit.monthlyLimit >= 0 && amount > limit.monthlyLimit - monthSpent) {
      reason = 'MONTHLY_LIMIT_EXCEEDED';
    }

    const enforce = this.runtime.mode === 'enforce';
    const allowed = reason === undefined || !enforce;
    const monitorOnly = reason !== undefined && !enforce;
    const remainingMonthlyQuota =
      limit.monthlyLimit < 0 ? -1 : Math.max(0, limit.monthlyLimit - monthSpent);

    const result: PaymentCheckResult = {
      allowed,
      ageGroup,
      singleLimit: limit.singleLimit,
      monthlyLimit: limit.monthlyLimit,
      monthSpent,
      remainingMonthlyQuota,
    };
    if (age !== undefined) result.age = age;
    if (reason !== undefined) result.reason = reason;
    if (monitorOnly) result.monitorOnly = true;
    const message = this.buildPaymentMessage(reason, limit.singleLimit, remainingMonthlyQuota);
    if (message !== undefined) result.clientMessage = message;

    await this.audit('payment_check', {
      userId,
      ageGroup,
      reason,
      enforcement: enforce && reason !== undefined,
      detail: {
        amount,
        orderId: params.orderId,
        singleLimit: limit.singleLimit,
        monthlyLimit: limit.monthlyLimit,
        monthSpent,
        allowed,
        monitorOnly,
      },
    });
    if (reason !== undefined) {
      await this.audit('payment_denied', {
        userId,
        ageGroup,
        reason,
        enforcement: enforce,
        detail: { amount, orderId: params.orderId, monitorOnly },
      });
    }
    return result;
  }

  async reportPayment(params: PaymentReportParams): Promise<void> {
    this.assertOpen();
    this.assertPaymentParams(params);
    if (typeof params.orderId !== 'string' || !params.orderId.trim() || params.orderId.length > 128) {
      throw new InvalidArgumentError('orderId 必须是 1–128 字符的非空订单号');
    }
    if (params.timestamp === undefined || params.timestamp > this.cfg.clock()) {
      throw new InvalidArgumentError('timestamp 必须是已发生的实际支付时间（毫秒）');
    }
    const ts = this.now(params.timestamp);
    const monthKey = monthKeyOf(ts, 'Asia/Shanghai');
    const total = await this.store.store.addPayment(
      params.userId,
      monthKey,
      params.amount,
      this.runtime.paymentMonthTtlSeconds,
      params.orderId
    );
    await this.audit('payment_reported', {
      userId: params.userId,
      enforcement: false,
      detail: {
        amount: params.amount,
        orderId: params.orderId,
        monthKey,
        monthSpent: total,
      },
    });
  }

  /* ================================================================ *
   * 实名认证对外接口（当前版本唯一的实名入口）
   * ================================================================ */

  async submitRealNameResult(result: RealNameResult): Promise<RealNameResultAck> {
    if (this.cfg.realNameRepository) {
      throw new InvalidArgumentError('Persistent identity mode only accepts results through the repository');
    }
    this.assertOpen();
    if (!isValidUserId(result?.userId)) {
      return this.rejectAck(undefined, 'INVALID_USER_ID');
    }
    const userId = result.userId;
    if (result.status !== 'verified' && result.status !== 'rejected' && result.status !== 'pending') {
      return this.rejectAck(userId, 'INVALID_STATUS');
    }

    const ts = result.verifiedAt ?? this.now();
    const record = await this.applyRealNameResult(result, ts, { notify: true });
    const ttl =
      record.status === 'pending'
        ? this.runtime.realNamePendingTtlSeconds
        : this.runtime.realNameCacheTtlSeconds;

    const ack: RealNameResultAck = {
      accepted: true,
      userId,
      status: record.status,
      ageGroup: record.ageGroup,
      realNameVerified: record.status === 'verified',
      cachedUntil: ts + ttl * 1000,
    };
    if (record.age !== undefined) ack.age = record.age;
    return ack;
  }

  async getRealNameStatus(
    userId: number,
    options: { token?: string; clientIp?: string; deviceId?: string } = {}
  ): Promise<RealNameStatusView> {
    this.assertOpen();
    assertUserId(userId);
    const ts = this.now();
    let record = this.cfg.realNameRepository
      ? await this.cfg.realNameRepository.getRealName(userId, ts)
      : await this.store.store.getRealName(userId);
    if ((!record || record.status !== 'verified') && options.token) {
      const resolution = await this.resolveRealName({
        userId,
        token: options.token,
        clientIp: options.clientIp,
        deviceId: options.deviceId,
        timestamp: ts,
      });
      record = resolution.record;
    }
    if (!record) {
      return { userId, status: 'none', ageGroup: 'unknown', cached: false };
    }
    const ttl =
      record.status === 'pending'
        ? this.runtime.realNamePendingTtlSeconds
        : this.runtime.realNameCacheTtlSeconds;
    const view: RealNameStatusView = {
      userId,
      status: record.status,
      ageGroup: record.ageGroup,
      cached: !this.cfg.realNameRepository,
    };
    if (!this.cfg.realNameRepository) view.expiresAt = record.updatedAt + ttl * 1000;
    if (record.age !== undefined) view.age = record.age;
    if (record.maskedRealName !== undefined) view.maskedRealName = record.maskedRealName;
    if (record.verifiedAt !== undefined) view.verifiedAt = record.verifiedAt;
    if (record.idCardHash !== undefined) {
      view.idCardHashPrefix = idCardHashPrefix(record.idCardHash);
    }
    if (record.provider !== undefined) view.provider = record.provider;
    return view;
  }

  async clearRealNameCache(userId: number): Promise<void> {
    this.assertOpen();
    assertUserId(userId);
    if (this.cfg.realNameRepository) {
      throw new InvalidArgumentError('Persistent identity mode manages cache invalidation in the repository');
    }
    await this.store.store.deleteRealName(userId);
    await this.audit('real_name_result', {
      userId,
      reason: 'CACHE_CLEARED',
      enforcement: false,
      detail: { action: 'clear' },
    });
  }

  /** 实名认证提供方（只读，便于排查当前接入状态） */
  get realNameProvider(): RealNameProvider {
    return this.cfg.realNameProvider;
  }

  /* ================================================================ *
   * 策略与运行时配置热更新
   * ================================================================ */

  updatePolicy(patch: DeepPartial<AntiAddictionPolicy>): void {
    this.assertOpen();
    const next = mergeDeep(this.policy, patch);
    const errors = validatePolicy(next);
    if (errors.length > 0) {
      throw new ConfigError(`策略热更新被拒绝: ${errors.join('; ')}`, { errors });
    }
    const previousVersion = this.policy.version;
    this.policy = next;
    if (!this.heartbeatTimeoutExplicit) {
      this.runtime.heartbeatTimeoutSeconds = defaultHeartbeatTimeout(
        next.heartbeatIntervalSeconds
      );
    }
    this.fireAndForgetAudit('policy_updated', {
      enforcement: false,
      detail: { from: previousVersion, to: next.version },
    });
  }

  updateRuntimeConfig(patch: DeepPartial<AntiAddictionRuntimeConfig>): void {
    this.assertOpen();
    const next = mergeDeep(this.runtime, patch);
    const errors = validateRuntimeConfig(next, this.policy);
    if (errors.length > 0) {
      throw new ConfigError(`运行时配置热更新被拒绝: ${errors.join('; ')}`, { errors });
    }
    const previousMode = this.runtime.mode;
    this.runtime = next;
    if (patch.heartbeatTimeoutSeconds !== undefined) {
      this.heartbeatTimeoutExplicit = true;
    }
    this.fireAndForgetAudit('policy_updated', {
      enforcement: false,
      detail: { runtimeConfig: true, fromMode: previousMode, toMode: next.mode },
    });
  }

  /* ================================================================ *
   * 管理 / 运营接口
   * ================================================================ */

  async forceKick(userId: number, reason: string): Promise<void> {
    this.assertOpen();
    assertUserId(userId);
    const session = await this.store.store.getSession(userId);
    await this.audit('force_kick', {
      userId,
      sessionId: session?.sessionId,
      reason,
      enforcement: true,
      detail: { hasSession: session !== null },
    });
    if (!session) return;
    await this.store.store.deleteSession(userId);
    await this.invokeHandler('onForceDisconnect', () =>
      this.handlers.onForceDisconnect?.(
        session.sessionId,
        `FORCE_KICK:${reason}`,
        this.runtime.forceDisconnectGraceMs
      )
    );
  }

  async getPlayerStatus(userId: number): Promise<UserAntiAddictionStatus> {
    this.assertOpen();
    assertUserId(userId);
    const ts = this.now();
    const timezone = this.policy.curfew.timezone;
    const keys = { dayKey: dayKeyOf(ts, timezone), weekKey: weekKeyOf(ts, timezone) };
    const [record, session, playtime, exemption, cooldownUntil] = await Promise.all([
      this.cfg.realNameRepository
        ? this.cfg.realNameRepository.getRealName(userId, ts)
        : this.store.store.getRealName(userId),
      this.store.store.getSession(userId),
      this.store.store.getPlaytime(userId, keys),
      this.store.store.getExemption(userId),
      this.store.store.getCooldown(userId),
    ]);
    const curfew = getCurfewStatus(ts, this.policy.curfew);
    const realNameVerified = session?.realNameVerified ?? record?.status === 'verified';
    const ageGroup = session?.ageGroup ?? record?.ageGroup ?? 'unknown';
    const limits = resolveTimeLimits(this.policy, ageGroup);
    const exemptionActive = exemption !== null && exemption.expiresAt > ts;
    const bypassed = this.isBypassed(session?.roles) || exemptionActive;

    const assessment = this.assessLimits({
      ts,
      ageGroup,
      limits,
      curfew,
      todaySeconds: playtime.todaySeconds,
      weekSeconds: playtime.weekSeconds,
      sessionSeconds: session?.sessionSeconds ?? 0,
      cooldownUntil,
      realNameVerified,
      bypassed,
      checkSessionLimit: true,
    });

    const status: UserAntiAddictionStatus = {
      userId,
      realNameVerified,
      ageGroup,
      todayPlayedSeconds: playtime.todaySeconds,
      weekPlayedSeconds: playtime.weekSeconds,
      currentSessionSeconds: session?.sessionSeconds ?? 0,
      remainingTodaySeconds:
        limits.dailyMinutes < 0
          ? -1
          : Math.max(0, limits.dailyMinutes * 60 - playtime.todaySeconds),
      isInCurfew: ageGroup !== 'adult' && curfew.inCurfew,
      lastHeartbeatAt: session?.lastHeartbeatAt ?? 0,
      policyVersion: this.policy.version,
      mode: this.runtime.mode,
    };
    status.remainingSeconds = assessment.remainingSeconds;
    status.remainingWeekSeconds =
      limits.weeklyMinutes < 0
        ? -1
        : Math.max(0, limits.weeklyMinutes * 60 - playtime.weekSeconds);
    if (session) {
      status.sessionId = session.sessionId;
      status.sessionStartedAt = session.startedAt;
    }
    if (exemptionActive && exemption) status.exemptionUntil = exemption.expiresAt;
    if (cooldownUntil !== null && cooldownUntil > ts) status.cooldownUntil = cooldownUntil;
    return status;
  }

  async grantExemption(
    userId: number,
    durationMinutes: number,
    operator: string
  ): Promise<void> {
    this.assertOpen();
    assertUserId(userId);
    if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
      throw new InvalidArgumentError('durationMinutes 必须为正数');
    }
    if (typeof operator !== 'string' || operator.length === 0) {
      throw new InvalidArgumentError('operator 不能为空（豁免必须留痕）');
    }
    const ts = this.now();
    const expiresAt = ts + Math.floor(durationMinutes * 60_000);
    await this.store.store.setExemption(userId, {
      userId,
      expiresAt,
      operator,
      grantedAt: ts,
    });
    await this.audit('exemption_granted', {
      userId,
      operator,
      enforcement: false,
      detail: { durationMinutes, expiresAt },
    });
  }

  async exportAuditLogs(startTime: number, endTime: number): Promise<AuditLog[]> {
    this.assertOpen();
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) {
      throw new InvalidArgumentError('startTime/endTime 必须是时间戳');
    }
    if (startTime > endTime) {
      throw new InvalidArgumentError('startTime 不能晚于 endTime');
    }
    return this.store.store.queryAudit(startTime, endTime);
  }

  /* ================================================================ *
   * 内部实现
   * ================================================================ */

  private now(timestamp?: number): number {
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) return timestamp;
    return this.cfg.clock();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new AntiAddictionError('MODULE_CLOSED', '防沉迷模块已关闭（已调用 close()）');
    }
  }

  private assertConnectParams(params: UserConnectParams): void {
    if (!params || typeof params !== 'object') {
      throw new InvalidArgumentError('onPlayerConnect 需要参数对象');
    }
    assertUserId(params.userId);
    if (typeof params.sessionId !== 'string' || params.sessionId.length === 0) {
      throw new InvalidArgumentError('sessionId 不能为空');
    }
  }

  private assertHeartbeatParams(params: HeartbeatParams): void {
    if (!params || typeof params !== 'object') {
      throw new InvalidArgumentError('onHeartbeat 需要参数对象');
    }
    assertUserId(params.userId);
    if (typeof params.sessionId !== 'string' || params.sessionId.length === 0) {
      throw new InvalidArgumentError('sessionId 不能为空');
    }
  }

  private assertDisconnectParams(params: DisconnectParams): void {
    if (!params || typeof params !== 'object') {
      throw new InvalidArgumentError('onPlayerDisconnect 需要参数对象');
    }
    assertUserId(params.userId);
    if (typeof params.sessionId !== 'string' || params.sessionId.length === 0) {
      throw new InvalidArgumentError('sessionId 不能为空');
    }
  }

  private assertPaymentParams(params: PaymentCheckParams | PaymentReportParams): void {
    if (!params || typeof params !== 'object') {
      throw new InvalidArgumentError('充值接口需要参数对象');
    }
    assertUserId(params.userId);
    if (!Number.isFinite(params.amount) || params.amount <= 0) {
      throw new InvalidArgumentError(`amount 必须是正数（单位：分），当前为 ${String(params.amount)}`);
    }
    if (!Number.isSafeInteger(params.amount)) {
      throw new InvalidArgumentError(`amount 必须是整数且处于安全范围（单位：分），当前为 ${params.amount}`);
    }
    if (params.timestamp !== undefined &&
      (!Number.isSafeInteger(params.timestamp) || params.timestamp < 0 || params.timestamp > 8640000000000000)) {
      throw new InvalidArgumentError('timestamp 必须是有效的非负整数毫秒时间戳');
    }
  }

  /** 事件处理器异常不能影响主流程 */
  private async invokeHandler(
    name: keyof PartialEventHandlers,
    fn: () => Promise<void> | undefined
  ): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.cfg.logger.error(`事件回调 ${String(name)} 执行失败`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async audit(
    type: AuditEventType,
    fields: {
      userId?: number;
      sessionId?: string;
      ageGroup?: AgeGroup;
      reason?: string;
      operator?: string;
      enforcement?: boolean;
      detail?: Record<string, unknown>;
    } = {}
  ): Promise<void> {
    const event = this.buildAuditEvent(type, fields);
    try {
      await this.store.store.appendAudit(
        event,
        this.runtime.auditTtlSeconds,
        this.runtime.maxAuditEvents
      );
    } catch (err) {
      this.cfg.logger.error('审计日志写入失败', {
        type,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.cfg.logger.audit(event);
  }

  /** 同步接口（updatePolicy 等）无法 await 审计写入时使用 */
  private fireAndForgetAudit(
    type: AuditEventType,
    fields: Parameters<AntiAddictionModuleImpl['audit']>[1] = {}
  ): void {
    void this.audit(type, fields).catch(() => undefined);
  }

  private buildAuditEvent(
    type: AuditEventType,
    fields: {
      userId?: number;
      sessionId?: string;
      ageGroup?: AgeGroup;
      reason?: string;
      operator?: string;
      enforcement?: boolean;
      detail?: Record<string, unknown>;
    }
  ): AuditEvent {
    const mode = this.runtime.mode;
    const event: AuditEvent = {
      id: randomUUID(),
      type,
      timestamp: this.cfg.clock(),
      env: this.cfg.env,
      nodeId: this.cfg.nodeId,
      policyVersion: this.policy.version,
      mode,
      enforcement: fields.enforcement ?? mode === 'enforce',
    };
    if (fields.userId !== undefined) event.userId = fields.userId;
    if (fields.sessionId !== undefined) event.sessionId = fields.sessionId;
    if (fields.ageGroup !== undefined) event.ageGroup = fields.ageGroup;
    if (fields.reason !== undefined) event.reason = fields.reason;
    if (fields.operator !== undefined) event.operator = fields.operator;
    if (fields.detail !== undefined) event.detail = fields.detail;
    return event;
  }

  private isBypassed(roles?: string[]): boolean {
    const whitelist = this.policy.bypassRoles;
    if (!whitelist || whitelist.length === 0 || !roles || roles.length === 0) return false;
    return roles.some((role) => whitelist.includes(role));
  }

  /**
   * 计算实际生效的年龄区间。
   * devMode 下未实名按配置降级（默认成年）；否则未实名按 unverifiedPolicy 处理。
   */
  private effectiveAgeGroup(
    verified: boolean,
    recordAgeGroup: AgeGroup | undefined
  ): AgeGroup {
    if (verified) return recordAgeGroup ?? 'unknown';
    if (this.cfg.devMode) return this.runtime.devFallbackAgeGroup;
    if (this.runtime.unverifiedPolicy === 'minor') return 'minor';
    return 'unknown';
  }

  /**
   * 限制判定：宵禁 → 冷却 → 当日 → 当周 → 单次连续在线。
   * 返回最小剩余时长与命中的拒绝原因。
   */
  private assessLimits(input: {
    ts: number;
    ageGroup: AgeGroup;
    limits: ResolvedTimeLimits;
    curfew: CurfewStatus;
    todaySeconds: number;
    weekSeconds: number;
    sessionSeconds: number;
    cooldownUntil: number | null;
    realNameVerified: boolean;
    bypassed: boolean;
    checkSessionLimit: boolean;
  }): LimitAssessment {
    const { limits, curfew, ts } = input;

    if (input.bypassed) {
      return {
        remainingSeconds: -1,
        secondsUntilNextWindow: 0,
        isInCurfew: false,
      };
    }

    // 未实名（且策略为拒绝）时，连接阶段即拒绝
    if (
      !input.realNameVerified &&
      !this.cfg.devMode &&
      this.runtime.unverifiedPolicy === 'deny'
    ) {
      return {
        remainingSeconds: 0,
        denyReason: 'NOT_VERIFIED',
        secondsUntilNextWindow: 0,
        isInCurfew: false,
      };
    }

    if (input.cooldownUntil !== null && input.cooldownUntil > ts) {
      return {
        remainingSeconds: 0,
        denyReason: 'COOLDOWN_ACTIVE',
        secondsUntilNextWindow: 0,
        isInCurfew: false,
      };
    }

    // 宵禁只约束未成年人（含无法判定年龄者）
    const minorLike = input.ageGroup !== 'adult';
    if (minorLike && curfew.inCurfew) {
      const denied: LimitAssessment = {
        remainingSeconds: 0,
        denyReason: 'CURFEW',
        secondsUntilNextWindow: curfew.secondsUntilNextWindow,
        isInCurfew: true,
        dayKind: curfew.dayKind,
      };
      if (curfew.dayName !== undefined) denied.dayName = curfew.dayName;
      return denied;
    }

    const candidates: number[] = [];
    let denyReason: DenyReason | undefined;

    if (limits.dailyMinutes >= 0) {
      const remaining = Math.max(0, limits.dailyMinutes * 60 - input.todaySeconds);
      candidates.push(remaining);
      if (remaining <= 0) denyReason = 'DAILY_LIMIT_EXCEEDED';
    }
    if (limits.weeklyMinutes >= 0) {
      const remaining = Math.max(0, limits.weeklyMinutes * 60 - input.weekSeconds);
      candidates.push(remaining);
      if (remaining <= 0 && denyReason === undefined) denyReason = 'WEEKLY_LIMIT_EXCEEDED';
    }
    if (
      input.checkSessionLimit &&
      limits.sessionMinutes >= 0 &&
      limits.sessionMinutes > 0
    ) {
      const remaining = Math.max(0, limits.sessionMinutes * 60 - input.sessionSeconds);
      candidates.push(remaining);
      if (remaining <= 0 && denyReason === undefined) {
        denyReason = 'SESSION_LIMIT_EXCEEDED';
      }
    }

    let remainingSeconds =
      candidates.length === 0 ? -1 : Math.min(...candidates);

    // 未成年人即使未超时长，也不允许玩到允许窗口之外
    if (
      minorLike &&
      curfew.inAllowedWindow &&
      curfew.secondsUntilWindowEnd > 0 &&
      (remainingSeconds < 0 || curfew.secondsUntilWindowEnd < remainingSeconds)
    ) {
      remainingSeconds = curfew.secondsUntilWindowEnd;
    }

    const assessment: LimitAssessment = {
      remainingSeconds,
      secondsUntilNextWindow: curfew.secondsUntilNextWindow,
      isInCurfew: false,
    };
    if (denyReason !== undefined) assessment.denyReason = denyReason;
    return assessment;
  }

  private buildClientMessage(
    assessment: LimitAssessment,
    ageGroup: AgeGroup,
    verified: boolean
  ): string | undefined {
    if (assessment.denyReason === undefined) {
      if (assessment.remainingSeconds > 0 && ageGroup !== 'adult') {
        return `今日剩余可游戏时长 ${formatDuration(assessment.remainingSeconds)}`;
      }
      return undefined;
    }
    switch (assessment.denyReason) {
      case 'NOT_VERIFIED':
        return '根据国家新闻出版署规定，游戏账号须完成实名认证后方可登录，请先完成实名认证';
      case 'CURFEW': {
        if (assessment.dayKind === 'workday') {
          const label = assessment.dayName ? `（${assessment.dayName}）` : '';
          return `今日为调休补班日${label}，不在允许游戏时段内`;
        }
        const holiday = assessment.dayKind === 'holiday' && assessment.dayName
          ? `（${assessment.dayName}）`
          : '';
        return assessment.secondsUntilNextWindow > 0
          ? `当前不在允许游戏时段${holiday}，距离下次可游戏时间还有 ${formatDuration(
              assessment.secondsUntilNextWindow
            )}`
          : '当前不在允许游戏时段';
      }
      case 'DAILY_LIMIT_EXCEEDED':
        return '今日游戏时长已达上限，请明天再来';
      case 'WEEKLY_LIMIT_EXCEEDED':
        return '本周游戏时长已达上限，请下周再来';
      case 'SESSION_LIMIT_EXCEEDED':
        return '本次连续在线时间过长，请休息后再来';
      case 'COOLDOWN_ACTIVE':
        return '强制休息中，请稍后再试';
      case 'FORCE_KICKED':
        return '你已被管理员强制下线';
      case 'MODULE_DISABLED':
        return '防沉迷模块已关闭';
      case 'SESSION_NOT_FOUND':
        return '会话已失效，请重新登录';
      case 'STORE_UNAVAILABLE':
      case 'INTERNAL_ERROR':
        return '服务暂时不可用，请稍后再试';
      default:
        return verified ? undefined : '登录受限';
    }
  }

  private buildPaymentMessage(
    reason: PaymentDenyReason | undefined,
    singleLimit: number,
    remainingMonthlyQuota: number
  ): string | undefined {
    if (reason === undefined) return undefined;
    switch (reason) {
      case 'NOT_VERIFIED':
        return '根据规定，未完成实名认证的账号无法进行充值';
      case 'SINGLE_LIMIT_EXCEEDED':
        return `本次充值金额超过单笔限额（${(singleLimit / 100).toFixed(2)} 元）`;
      case 'MONTHLY_LIMIT_EXCEEDED':
        return `本月累计充值已达上限，剩余额度 ${(Math.max(0, remainingMonthlyQuota) / 100).toFixed(
          2
        )} 元`;
      default:
        return '当前无法充值';
    }
  }

  private disabledHeartbeatResult(): HeartbeatResult {
    return {
      allowed: true,
      sessionActive: false,
      action: 'none',
      remainingSeconds: -1,
      todayPlayedSeconds: 0,
      weekPlayedSeconds: 0,
      currentSessionSeconds: 0,
      ageGroup: 'unknown',
      realNameVerified: false,
      isInCurfew: false,
      nextHeartbeatIntervalSeconds: this.policy.heartbeatIntervalSeconds,
      clientMessage: '防沉迷模块已关闭',
    };
  }

  /** 连接阶段异常：fail-closed（除非处于 monitor/disabled 模式） */
  private async handleConnectFailure(
    err: unknown,
    userId: number,
    sessionId: string
  ): Promise<ConnectResult> {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err instanceof AntiAddictionError && err.code === 'STORE_UNAVAILABLE'
        ? 'STORE_UNAVAILABLE'
        : 'INTERNAL_ERROR';
    this.cfg.logger.error('onPlayerConnect 异常', { userId, sessionId, error: message });

    const enforce = this.runtime.mode === 'enforce';
    await this.audit('connect_denied', {
      userId,
      sessionId,
      reason: code,
      enforcement: enforce,
      detail: { error: message },
    });
    const result: ConnectResult = {
      allowed: !enforce,
      realNameVerified: false,
      ageGroup: 'unknown',
      remainingSeconds: 0,
    };
    if (enforce) result.denyReason = code === 'STORE_UNAVAILABLE' ? 'STORE_UNAVAILABLE' : 'INTERNAL_ERROR';
    result.clientMessage = '服务暂时不可用，请稍后再试';
    return result;
  }

  private rejectAck(userId: number | undefined, reason: string): RealNameResultAck {
    const ack: RealNameResultAck = {
      accepted: false,
      status: 'pending',
      ageGroup: 'unknown',
      realNameVerified: false,
      cachedUntil: 0,
      reason,
    };
    if (userId !== undefined) ack.userId = userId;
    return ack;
  }

  /**
   * 读取实名状态：优先缓存；带凭证且缓存无有效结论时调用提供方。
   * 当前默认提供方不做真实核验，只登记 pending。
   */
  private async resolveRealName(input: {
    userId: number;
    token?: string;
    clientIp?: string;
    deviceId?: string;
    timestamp: number;
  }): Promise<RealNameResolution> {
    if (this.cfg.realNameRepository) {
      const record = await this.cfg.realNameRepository.getRealName(input.userId, input.timestamp);
      return { record, source: 'repository' };
    }
    const cached = await this.store.store.getRealName(input.userId);
    const tokenDigest = input.token ? digestToken(input.token) : undefined;

    if (cached) {
      if (cached.status === 'verified') return { record: cached, source: 'cache' };
      if (tokenDigest !== undefined && cached.tokenDigest === tokenDigest) {
        // 同一凭证：沿用已有结论（含 pending），避免重复请求认证服务
        return { record: cached, source: 'cache' };
      }
      if (!input.token) {
        // 没有新凭证，沿用已有 rejected/pending 结论
        return { record: cached, source: 'cache' };
      }
    }

    if (!input.token) {
      return { record: null, source: 'none' };
    }

    const request = {
      userId: input.userId,
      timestamp: input.timestamp,
      ...(input.token !== undefined ? { token: input.token } : {}),
      ...(input.clientIp !== undefined ? { clientIp: input.clientIp } : {}),
      ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
    };

    try {
      const result = await this.semaphore.run(() => this.cfg.realNameProvider.verify(request));
      await this.audit('real_name_request', {
        userId: input.userId,
        enforcement: false,
        reason: result.reason,
        detail: {
          provider: this.cfg.realNameProvider.name,
          status: result.status,
          clientIp: input.clientIp,
          deviceId: input.deviceId,
        },
      });
      const record = await this.applyRealNameResult(result, input.timestamp, {
        notify: false,
      });
      return { record, source: 'provider' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.cfg.logger.error('实名认证提供方调用失败（按未实名处理）', {
        userId: input.userId,
        provider: this.cfg.realNameProvider.name,
        error: message,
      });
      await this.audit('real_name_request', {
        userId: input.userId,
        enforcement: false,
        reason: 'PROVIDER_ERROR',
        detail: { provider: this.cfg.realNameProvider.name, error: message },
      });
      return { record: null, source: 'error' };
    }
  }

  /**
   * 落地实名结果：计算年龄区间、身份证号哈希，写缓存。
   * 隐私：身份证号原文与姓名原文不落库；姓名仅保存脱敏串。
   */
  private async applyRealNameResult(
    result: RealNameResult,
    timestamp: number,
    options: { notify: boolean }
  ): Promise<StoredRealNameRecord> {
    const timezone = this.policy.curfew.timezone;
    const ageOfMajority = this.policy.ageOfMajority ?? 18;

    let birthDate = result.birthDate;
    let idCardHash: string | undefined;
    if (result.idCardNumber) {
      idCardHash = hashIdCard(result.idCardNumber, this.cfg.idCardHashSalt);
      if (!birthDate) {
        birthDate = parseBirthDateFromIdCard(result.idCardNumber);
      }
    }

    let age: number | undefined;
    if (typeof result.age === 'number' && Number.isFinite(result.age) && result.age >= 0) {
      age = Math.floor(result.age);
    } else if (birthDate) {
      age = ageFromBirthDate(birthDate, timestamp, timezone);
    }

    const verified = result.status === 'verified';
    const record: StoredRealNameRecord = {
      userId: result.userId,
      status: result.status,
      ageGroup: verified ? ageGroupOf(age, ageOfMajority) : 'unknown',
      verifiedAt: result.verifiedAt ?? timestamp,
      updatedAt: this.cfg.clock(),
    };
    if (age !== undefined) record.age = age;
    if (birthDate !== undefined) record.birthDate = birthDate;
    if (idCardHash !== undefined) record.idCardHash = idCardHash;
    if (result.realName) {
      const masked = maskRealName(result.realName);
      if (masked.length > 0) record.maskedRealName = masked;
    }
    if (result.provider !== undefined) record.provider = result.provider;
    if (result.requestId !== undefined) record.requestId = result.requestId;
    if (result.reason !== undefined) record.reason = result.reason;
    if (result.tokenDigest !== undefined) {
      record.tokenDigest = result.tokenDigest;
    }

    const ttl =
      record.status === 'pending'
        ? this.runtime.realNamePendingTtlSeconds
        : this.runtime.realNameCacheTtlSeconds;
    await this.store.store.setRealName(result.userId, record, ttl);

    await this.audit('real_name_result', {
      userId: result.userId,
      ageGroup: record.ageGroup,
      enforcement: false,
      reason: record.reason,
      detail: {
        status: record.status,
        age,
        provider: record.provider,
        requestId: record.requestId,
        hasIdCardHash: idCardHash !== undefined,
        ttlSeconds: ttl,
      },
    });

    if (options.notify) {
      await this.invokeHandler('onRealNameResult', () =>
        this.handlers.onRealNameResult?.(result.userId, result)
      );
    }
    return record;
  }

  /** 当前策略是否在有效期内（超期时按内置默认策略告警，但判定逻辑不放松） */
  isPolicyInEffect(): boolean {
    return isPolicyEffective(this.policy, this.cfg.clock());
  }
}

/* ------------------------------------------------------------------ *
 * 工厂函数
 * ------------------------------------------------------------------ */

/**
 * 创建防沉迷模块。
 *
 * 注意：实名认证系统当前**未实现**，模块内部不会发起任何实名核验请求。
 * 接入方式二选一：
 *  1. 外部认证流程完成后调用 `module.submitRealNameResult(result)` 回填；
 *  2. 实现 `RealNameProvider` 并通过 `config.realNameProvider` 注入。
 */
export function createAntiAddictionModule(
  config: AntiAddictionConfig
): AntiAddictionModule {
  const cfg = normalizeConfig(config);
  const store = createStore({
    env: cfg.env,
    devMode: cfg.devMode,
    ...(cfg.store !== undefined ? { store: cfg.store } : {}),
    ...(cfg.redis !== undefined ? { redis: cfg.redis } : {}),
    logger: cfg.logger,
    maxAuditEvents: cfg.runtime.maxAuditEvents,
  });
  const module = new AntiAddictionModuleImpl(cfg, store);
  if (!isPolicyEffective(cfg.policy, cfg.clock())) {
    cfg.logger.warn('当前策略不在生效期内，请检查 policy.effectiveFrom / effectiveTo', {
      version: cfg.policy.version,
      effectiveFrom: cfg.policy.effectiveFrom,
      effectiveTo: cfg.policy.effectiveTo,
    });
  }
  if (cfg.realNameProvider.name === 'unimplemented') {
    cfg.logger.warn(
      '实名认证系统尚未实现：未实名玩家将按 unverifiedPolicy 处理，请通过 submitRealNameResult() 回填认证结果',
      { unverifiedPolicy: cfg.runtime.unverifiedPolicy, devMode: cfg.devMode }
    );
  }
  return module;
}

/** 便于测试与排查：暴露具体实现类型 */
export { AntiAddictionModuleImpl };
