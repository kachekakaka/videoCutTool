import path from 'path';
import { CacheMaintenanceService } from './CacheMaintenanceService';
import { KeyframePoint, MediaMetadata, MediaTime } from '../../shared/types';
import type { StreamContainer } from '../../shared/streamPlayback';
import { ceilMicroseconds, compareTime, formatMicroseconds, frameTime, millisecondsTime, rational, timeMs } from '../../shared/mediaTime';
import { abortError, consumeJob, fileIdentity, fileIdentityAsync, MediaLimiter, probeFile, ProbedFile, resolveTool, runMediaTool, SharedJob } from './MediaTools';
import { MediaIndexRecord, MediaIndexStore } from './MediaIndexStore';
import { StreamPlaybackIndexService } from './StreamPlaybackIndexService';
import { openIndexedFlv } from './IndexedFlvInput';
import { readMp4FrameTimes, readMp4Keyframes } from './Mp4Index';
import { frameEpsilon, frameIndexAt, frameMatches, type FrameBounds } from '../../shared/frameConfirmation';

interface FrameWindow { points: Float64Array; center?: number; videoStart: number; reachesEnd: boolean }

export const FRAME_INDEX_VERSION = 6;
interface FrameIndex { version: typeof FRAME_INDEX_VERSION; identity: string; points: KeyframePoint[] }
interface FrameIndexJob extends SharedJob<FrameIndex> { info: ProbedFile }
export class KeyframeProber {
  private ffprobePath: string;
  private pending = new Map<string, FrameIndexJob>();
  private limiter = new MediaLimiter(() => 1);
  private frameWindows = new Map<string, FrameWindow>();
  private closing = false;
  constructor(readonly store: MediaIndexStore, readonly streamIndexes: StreamPlaybackIndexService, private readonly maintenance: CacheMaintenanceService, preferredPath?: string) {
    this.ffprobePath = resolveTool('ffprobe', preferredPath);
  }
  updateTool(preferredPath?: string) { this.ffprobePath = resolveTool('ffprobe', preferredPath); this.frameWindows.clear(); }
  async shutdown() { this.closing = true; this.frameWindows.clear(); await Promise.all([...this.pending.values()].map(job => { job.controller.abort(); return job.promise.catch(() => {}); })); }
  private async readSavedIndex(saved?: MediaIndexRecord): Promise<{ index: FrameIndex | null; stale?: MediaIndexRecord }> {
    if (saved?.kind !== 'frames') return { index: null };
    const loaded = await this.store!.read<{ version: number; identity: string; points: KeyframePoint[] }>(saved, index => {
      if (!saved.usable || (index.version !== 5 && index.version !== FRAME_INDEX_VERSION) || typeof index.identity !== 'string' || !index.identity.endsWith(`:${saved.identity}`) || !Array.isArray(index.points) || !index.points.length) throw new Error('关键帧索引记录无效');
      if (index.points.some((point, i) => !Number.isFinite(point.timeMs) || !Number.isFinite(timeMs(point.time)) || BigInt(point.time.denominator) <= 0n || Math.abs(timeMs(point.time) - point.timeMs) > .000001 || point.timeMs > saved.info.durationMs + 1000 || (i > 0 && compareTime(index.points[i - 1].time, point.time) >= 0))) throw new Error('关键帧索引时间无效');
      return true;
    });
    // version 5 为 MP4 elst 轨道刻度量化修复前的合法旧版索引，触发安全重建而非按文件损坏阻塞。
    return loaded.version === FRAME_INDEX_VERSION ? { index: loaded as FrameIndex } : { index: null, stale: saved };
  }
  private async scan(file: string, info: ProbedFile, tool: string, signal: AbortSignal): Promise<{ points: KeyframePoint[]; missing: boolean }> {
    let tail = '', missing = false;
    const frames: Array<Record<string, string>> = [];
    const line = (text: string) => {
      if (!/(?:^|\|)key_frame=1(?:\||$)/.test(text)) return;
      const frame = Object.fromEntries([...text.matchAll(/(?:^|\|)(pts|best_effort_timestamp)=(-?\d+)/g)].map(match => [match[1], match[2]]));
      if (!frame.pts || !frame.best_effort_timestamp) missing = true;
      frames.push(frame);
      if (frames.length > 500000) throw new Error('关键帧数量超过安全上限，请使用较短素材');
    };
    await runMediaTool(tool, ['-v', 'error', '-select_streams', String(info.videoIndex), '-skip_frame', 'nokey', '-show_frames', '-show_entries', 'frame=key_frame,best_effort_timestamp,pts', '-of', 'compact=p=0', file], {
      signal, captureOutput: false, onOutput: chunk => {
        const lines = (tail + chunk).split(/\r?\n/); tail = lines.pop() || '';
        if (tail.length > 16384) throw new Error('媒体扫描输出格式异常');
        lines.forEach(line);
      },
    });
    if (tail) line(tail);
    return { points: this.parseFrames(frames, info), missing };
  }
  private async getIndex(file: string, info: ProbedFile, tool: string, signal?: AbortSignal): Promise<FrameIndex> {
    if (this.closing || signal?.aborted) throw abortError();
    const sourceIdentity = await fileIdentityAsync(file), identity = `${tool}:${sourceIdentity}`;
    const cached = await this.readSavedIndex((await this.store.resolve(file)).record);
    if (this.closing || signal?.aborted) throw abortError();
    if (cached.index) return cached.index;
    let job = this.pending.get(identity);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const created: FrameIndexJob = { info, controller, consumers: new Set(), promise: Promise.resolve(null as any) };
      created.promise = this.limiter.run(async () => {
        if (this.closing) throw abortError();
        const { record, uncertain } = await this.store.resolve(file);
        const published = await this.readSavedIndex(record); if (published.index) return published.index;
        const effectiveInfo = published.stale && info.videoStartPts === undefined ? await probeFile(file, tool, controller.signal, 'refresh') : info;
        const table = await readMp4Keyframes(file, effectiveInfo, controller.signal);
        if (!table && uncertain) throw new Error('索引归属尚未确认，采样表不足以确定关键帧，未重新扫描原片。请检查索引后重试');
        const result = table ? { points: table, missing: false } : await this.scan(file, effectiveInfo, tool, controller.signal);
        if (result.missing) throw new Error('关键帧时间戳不完整，不能可靠建立索引；未再次扫描原片');
        if (!result.points.length) throw new Error('没有取得有效关键帧时间戳，请检查素材或媒体工具后重试');
        if (await fileIdentityAsync(file) !== sourceIdentity) throw new Error('扫描期间源视频发生变化，请重新载入');
        const index: FrameIndex = { version: FRAME_INDEX_VERSION, identity, points: result.points };
        if (controller.signal.aborted || this.closing) throw abortError();
        if (!uncertain) await this.store.publish(file, sourceIdentity, 'frames', effectiveInfo, index, published.stale);
        return index;
      }, controller.signal).finally(() => { if (this.pending.get(identity) === created) this.pending.delete(identity); });
      job = created; this.pending.set(identity, job);
    }
    return consumeJob(job, signal);
  }
  private parseFrames(frames: any[], info: ProbedFile): KeyframePoint[] {
    const unique = new Map<string, KeyframePoint>();
    for (const frame of frames || []) {
      const ticks = frame.best_effort_timestamp ?? frame.pts;
      if (typeof ticks === 'number' && !Number.isSafeInteger(ticks)) throw new Error('素材时间戳超出无损整数范围，无法精确寻址');
      if (ticks === undefined || !/^-?\d+$/.test(String(ticks))) continue;
      const time = frameTime(ticks, info.timeBase, info.origin), ms = timeMs(time);
      if (!Number.isFinite(ms) || ms > info.durationMs + 1000) continue;
      unique.set(`${time.numerator}/${time.denominator}`, { time, timeMs: ms });
    }
    return [...unique.values()].sort((a, b) => compareTime(a.time, b.time));
  }
  async probeBasic(file: string, signal?: AbortSignal): Promise<MediaMetadata> {
    this.maintenance.protect(file);
    if (this.closing) throw abortError();
    const identity = await fileIdentityAsync(file), tool = this.ffprobePath, info = await probeFile(file, tool, signal, 'open');
    const { index } = await this.readSavedIndex((await this.store.resolve(file)).record);
    if (this.closing || signal?.aborted) throw abortError();
    if (await fileIdentityAsync(file) !== identity) throw new Error('读取期间素材已变化，请重新打开');
    return this.toMetadata(file, info, index?.points);
  }
  async probeKeyframes(file: string, signal?: AbortSignal): Promise<number[]> {
    return (await this.probe(file, signal, false)).keyframes;
  }
  async probe(file: string, signal?: AbortSignal, recheck = true): Promise<MediaMetadata> {
    this.maintenance.protect(file);
    if (this.closing || signal?.aborted) throw abortError();
    const identity = await fileIdentityAsync(file);
    const streamed = await this.streamIndexes?.complete(file, signal);
    if (streamed) { if (streamed.discontinuity) throw new Error(streamed.discontinuity); return this.streamIndexes!.metadataFor(file, streamed); }
    const tool = this.ffprobePath, info = await probeFile(file, tool, signal, recheck ? 'open' : 'reuse');
    if (await fileIdentityAsync(file) !== identity) throw new Error('读取期间素材已变化，请重新打开');
    const index = await this.getIndex(file, info, tool, signal);
    if (await fileIdentityAsync(file) !== identity) throw new Error('读取期间素材已变化，请重新打开');
    return this.toMetadata(file, info, index.points);
  }
  async input(file: string, signal?: AbortSignal): Promise<{ url: string; close: () => Promise<void>; streamContainer?: StreamContainer }> {
    const container = await this.streamIndexes?.identify(file);
    if (container !== 'flv') return { url: file, close: async () => {}, streamContainer: container ?? undefined };
    const data = await this.streamIndexes!.complete(file, signal);
    if (!data || data.discontinuity || data.keys.some(k => k.dtsMs === undefined)) throw new Error('素材没有可用的 FLV 导出索引');
    const input = await openIndexedFlv(file, data.keys.map(k => ({ position: k.position, dtsMs: k.dtsMs! })), data.durationMs + data.originUs / 1000, signal);
    return { ...input, streamContainer: container };
  }
  private toMetadata(file: string, info: ProbedFile, points?: KeyframePoint[]): MediaMetadata {
    return { sourceIdentity: fileIdentity(file), filePath: file, fileName: path.basename(file), durationMs: info.durationMs, width: info.width, height: info.height, displayAspectRatio: info.displayAspectRatio, fps: info.fps, keyframes: points?.map(point => Math.max(0, point.timeMs)) || [0], keyframePoints: points, timeOrigin: info.origin, streams: info.streams };
  }
  async adjacentFrame(file: string, currentMs: number, direction: number, signal?: AbortSignal): Promise<number> {
    if (![-1, 1].includes(direction)) throw new Error('逐帧参数无效');
    const { points } = await this.frameWindow(file, currentMs, signal);
    const index = frameIndexAt(points, currentMs);
    if (direction > 0) return points[index + 1] ?? currentMs;
    if (index <= 0) return points[0];
    return currentMs - points[index] <= frameEpsilon ? points[index - 1] : points[index];
  }
  async frameBounds(file: string, target: number, signal?: AbortSignal): Promise<FrameBounds> {
    // 以请求时间找帧，跳过头时仍能找到本应展示的那一帧。
    const { points, videoStart, reachesEnd } = await this.frameWindow(file, target, signal);
    const index = Math.max(0, frameIndexAt(points, target));
    const bounds = {
      start: points[index], next: points[index + 1],
      first: index === 0 && Math.abs(videoStart - points[0]) < frameEpsilon,
      last: index === points.length - 1 && reachesEnd,
    };
    if (!frameMatches(target, bounds.start, undefined, bounds)) throw new Error('无法确认展示帧区间，请重新定位');
    return bounds;
  }
  private async frameWindow(file: string, currentMs: number, signal?: AbortSignal): Promise<FrameWindow> {
    this.maintenance.protect(file);
    if (this.closing || signal?.aborted) throw abortError();
    if (!Number.isFinite(currentMs) || currentMs < 0) throw new Error('逐帧参数无效');
    const tool = this.ffprobePath, identity = `${tool}:${await fileIdentityAsync(file)}`;
    const cached = this.frameWindows.get(identity);
    if (cached && (cached.center === undefined || Math.abs(cached.center - currentMs) < 1800 &&
        currentMs > cached.points[0] + frameEpsilon && currentMs < cached.points[cached.points.length - 1] - frameEpsilon)) return cached;
    // 快进不必等后台关键帧索引写盘。该任务与这里已核对过同一工具、同一原片版本。
    const info = this.pending.get(identity)?.info ?? await probeFile(file, tool, signal);
    // 与局部帧共用原有的三个缓存位置。已走局部读取的同一版本不再反复尝试采样表。
    const times = !cached && /\.mp4$/i.test(file) ? await readMp4FrameTimes(file, info, signal) : undefined;
    const result = times ? { points: times, videoStart: info.videoStartMs, reachesEnd: true }
      : await this.readLocalFrames(file, currentMs, info, tool, signal);
    if (this.closing || signal?.aborted || identity !== `${tool}:${await fileIdentityAsync(file)}`) throw abortError();
    this.frameWindows.set(identity, result);
    if (this.frameWindows.size > 3) this.frameWindows.delete(this.frameWindows.keys().next().value!);
    return result;
  }
  private async readLocalFrames(file: string, currentMs: number, info: ProbedFile, tool: string, signal?: AbortSignal): Promise<FrameWindow> {
    const relative = millisecondsTime(Math.max(0, currentMs - 2000));
    const absolute: MediaTime = rational(BigInt(relative.numerator) * BigInt(info.origin.denominator) + BigInt(info.origin.numerator) * BigInt(relative.denominator), BigInt(relative.denominator) * BigInt(info.origin.denominator));
    const end = millisecondsTime(Math.min(info.durationMs + 1000, currentMs + 3000));
    const absoluteEnd = rational(BigInt(end.numerator) * BigInt(info.origin.denominator) + BigInt(info.origin.numerator) * BigInt(end.denominator), BigInt(end.denominator) * BigInt(info.origin.denominator));
    const reachesEnd = currentMs + 3000 >= info.durationMs;
    const interval = `${formatMicroseconds(ceilMicroseconds(absolute))}%${reachesEnd ? '' : formatMicroseconds(ceilMicroseconds(absoluteEnd))}`;
    const output = await runMediaTool(tool, ['-v', 'error', '-select_streams', String(info.videoIndex), '-read_intervals', interval, '-show_frames', '-show_entries', 'frame=best_effort_timestamp,pts', '-of', 'json', file], { signal, timeoutMs: 30000 });
    const points = Float64Array.from(this.parseFrames(JSON.parse(output).frames, info), point => Math.max(0, point.timeMs));
    if (!points.length) throw new Error('未能读取当前位置附近的展示帧');
    return { center: currentMs, points, videoStart: info.videoStartMs, reachesEnd };
  }
}
