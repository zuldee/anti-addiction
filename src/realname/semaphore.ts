/**
 * 并发限流信号量。
 *
 * 用途：实名核验并发控制（config.runtime.realNameVerifyConcurrency）。
 * 当前版本实名核验尚未实现，但接口与限流骨架先就位，接入后可直接生效。
 */
export class Semaphore {
  private available: number;
  private readonly queue: Array<() => void> = [];

  constructor(permits: number) {
    if (!Number.isInteger(permits) || permits <= 0) {
      throw new Error('Semaphore permits 必须为正整数');
    }
    this.available = permits;
  }

  get pending(): number {
    return this.queue.length;
  }

  get free(): number {
    return this.available;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available -= 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      next();
      return;
    }
    this.available += 1;
  }

  /** 在限流保护下执行任务 */
  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }
}
