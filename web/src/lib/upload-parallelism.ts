type Probe = { limit: number; rate: number };

const probeGain = 1.12;
const comparableRate = 0.95;
const significantSlowdown = 0.75;
const pauseWindows = 2;

export class UploadParallelism {
  readonly maximum: number;
  private current: number;
  private active = 0;
  private generation = 0;
  private readonly waiters = new Set<() => void>();
  private measureOne: boolean;
  private pause = 0;
  private previousRate?: number;
  private probe?: Probe;
  private startedAt?: number;
  private bytes = 0;
  private parts = 0;

  constructor(maximum: number | undefined) {
    this.maximum = maximum !== undefined && Number.isInteger(maximum) ? Math.max(1, Math.min(4, maximum)) : 1;
    this.current = Math.min(2, this.maximum);
    this.measureOne = this.current > 1;
  }

  get limit() {
    return this.current;
  }

  async acquire(signal: AbortSignal): Promise<number> {
    while (this.active >= this.current) {
      signal.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          this.waiters.delete(wake);
          reject(signal.reason);
        };
        const wake = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        this.waiters.add(wake);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    signal.throwIfAborted();
    this.active++;
    return this.generation;
  }

  release() {
    this.active--;
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  accepted(bytes: number, generation: number, now = performance.now()) {
    if (this.maximum === 1 || generation !== this.generation) return;
    if (this.startedAt === undefined) {
      this.startedAt = now;
      return;
    }
    this.bytes += bytes;
    this.parts++;
    if (this.parts < 2 * this.current || now <= this.startedAt) return;
    const rate = this.bytes / (now - this.startedAt);
    this.resetSample(now);
    if (this.probe) {
      const prior = this.probe;
      this.probe = undefined;
      const increasing = this.current > prior.limit;
      const keep = rate >= prior.rate * (increasing ? probeGain : comparableRate);
      this.previousRate = keep ? rate : prior.rate;
      if (!keep) this.setLimit(prior.limit);
      if ((increasing && !keep) || (!increasing && keep)) this.pause = pauseWindows;
      return;
    }
    if (this.measureOne) {
      this.measureOne = false;
      this.startProbe(1, rate);
      return;
    }
    if (this.current > 1 && this.previousRate !== undefined && rate < this.previousRate * significantSlowdown) {
      this.previousRate = undefined;
      this.pause = pauseWindows;
      this.setLimit(this.current - 1);
      return;
    }
    this.previousRate = rate;
    if (this.pause > 0) {
      this.pause--;
    } else if (this.current < this.maximum) {
      this.startProbe(this.current + 1, rate);
    }
  }

  retry() {
    if (this.maximum === 1) return;
    this.measureOne = false;
    this.probe = undefined;
    this.previousRate = undefined;
    this.pause = pauseWindows;
    this.setLimit(Math.ceil(this.current / 2));
  }

  private startProbe(limit: number, rate: number) {
    this.probe = { limit: this.current, rate };
    this.setLimit(limit);
  }

  private setLimit(limit: number) {
    this.current = limit;
    this.generation++;
    this.resetSample();
  }

  private resetSample(now?: number) {
    this.startedAt = now;
    this.bytes = 0;
    this.parts = 0;
  }
}
