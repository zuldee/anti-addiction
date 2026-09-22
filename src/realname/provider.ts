/**
 * 实名认证提供方（当前版本：**未实现真实核验**）。
 *
 * 设计约定：
 *  - 模块内部**不直接**发起任何实名核验网络请求；
 *  - 默认提供方只返回 `pending`，表示「已受理但结果未回」；
 *  - 真正的结果由外部认证流程/游戏服务器调用 `module.submitRealNameResult()` 回填；
 *  - 后续接入公安部 eID 或第三方实名接口时，实现 `RealNameProvider`
 *    并通过 `config.realNameProvider` 注入即可，模块主流程无需改动。
 */
import type { RealNameProvider, RealNameResult, RealNameVerifyRequest } from '../types.js';
import type { Logger } from '../logger.js';
import { digestToken } from './identity.js';

export const REAL_NAME_SERVICE_NOT_IMPLEMENTED = 'REAL_NAME_SERVICE_NOT_IMPLEMENTED';

/** 默认提供方：不做核验，只登记一次「待认证」请求 */
export class UnimplementedRealNameProvider implements RealNameProvider {
  readonly name = 'unimplemented';

  constructor(private readonly logger: Logger) {}

  async verify(request: RealNameVerifyRequest): Promise<RealNameResult> {
    this.logger.warn(
      '实名认证系统尚未实现：本次仅登记待认证请求，请通过 submitRealNameResult() 回填结果',
      {
        userId: request.userId,
        hasToken: Boolean(request.token),
        clientIp: request.clientIp,
        deviceId: request.deviceId,
      }
    );

    const result: RealNameResult = {
      userId: request.userId,
      status: 'pending',
      provider: this.name,
      reason: REAL_NAME_SERVICE_NOT_IMPLEMENTED,
      verifiedAt: request.timestamp,
    };
    if (request.token) {
      result.tokenDigest = digestToken(request.token);
    }
    return result;
  }
}

/**
 * 便捷实现：固定结果提供方（联调 / 压测 / 本地开发用）。
 * 生产环境禁止使用——它会无条件返回预设结果。
 */
export class StaticRealNameProvider implements RealNameProvider {
  readonly name = 'static';

  constructor(
    private readonly preset: Omit<RealNameResult, 'userId'>,
    private readonly logger?: Logger
  ) {}

  async verify(request: RealNameVerifyRequest): Promise<RealNameResult> {
    this.logger?.warn('StaticRealNameProvider 正在返回固定实名结果，禁止用于生产环境', {
      userId: request.userId,
      status: this.preset.status,
    });
    return { ...this.preset, userId: request.userId };
  }
}
