import { abortError } from './MediaTools';
import type { Mp4SeekOverlay } from './Mp4SeekRange';

interface Trial {
  file: string;
  identity: string;
  index: Mp4SeekOverlay;
  confirmed: boolean;
}

/** 未确认的播放地址仅供对应窗口的本次请求使用。确认后保留地址直到播放器释放。 */
export class Mp4PreviewRequests {
  private jobs = new Map<string, AbortController>();
  private trials = new Map<string, Trial>();
  private confirmed = new Map<string, Mp4SeekOverlay>();

  async run<T>(key: string, work: (signal: AbortSignal) => Promise<T>) {
    if (this.jobs.has(key)) throw new Error('重复的预览请求');
    const controller = new AbortController();
    this.jobs.set(key, controller);
    try {
      const result = await work(controller.signal);
      if (controller.signal.aborted) throw abortError();
      return result;
    } finally { this.jobs.delete(key); }
  }
  stage(key: string, file: string, identity: string, index: Mp4SeekOverlay) {
    const job = this.jobs.get(key);
    if (!job || job.signal.aborted || this.trials.has(key)) throw abortError();
    this.trials.set(key, { file, identity, index, confirmed: false });
  }
  remember(identity: string, index: Mp4SeekOverlay) {
    this.confirmed.delete(identity);
    if (this.confirmed.size >= 4) this.confirmed.delete(this.confirmed.keys().next().value!);
    this.confirmed.set(identity, index);
  }
  read(identity: string, key?: string) {
    if (!key) return this.confirmed.get(identity);
    const trial = this.trials.get(key);
    return trial?.identity === identity ? trial.index : undefined;
  }
  async confirm(key: string, verify: (file: string, identity: string) => Promise<void>) {
    const trial = this.trials.get(key);
    if (!trial || trial.confirmed) throw abortError();
    await verify(trial.file, trial.identity);
    if (this.trials.get(key) !== trial || trial.confirmed) throw abortError();
    trial.confirmed = true;
    this.remember(trial.identity, trial.index);
    return trial;
  }
  release(key: string) {
    this.jobs.get(key)?.abort();
    this.trials.delete(key);
  }
  releaseOwner(prefix: string) {
    for (const key of this.jobs.keys()) if (key.startsWith(prefix)) this.release(key);
    for (const key of this.trials.keys()) if (key.startsWith(prefix)) this.release(key);
  }
}
