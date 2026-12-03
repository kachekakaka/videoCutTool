import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { CacheMaintenanceService } from '../src/main/services/CacheMaintenanceService';
import { MediaCuttingEngine } from '../src/main/services/MediaCuttingEngine';
import { resolveOutputDirectory } from '../src/main/services/OutputPathResolver';
import { RetentionDraft } from '../src/shared/RetentionDraft';
import * as mediaTools from '../src/main/services/MediaTools';
import type { KeyframeProber } from '../src/main/services/KeyframeProber';
import type { MediaMetadata, PlanRecord } from '../src/shared/types';
import { caseDirectory } from './caseDirectory';
import { PlanManager } from '../src/main/services/PlanManager';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function executionFixture() {
  const base = path.resolve('../videoCutTool_tmp/20261029-导出原片版本绑定/unit');
  const directory = await caseDirectory(base, 'execution-');
  const files = ['ffmpeg-old.exe', 'ffprobe-old.exe', 'ffmpeg-new.exe', 'ffprobe-new.exe', 'source.mp4'].map(name => path.join(directory, name));
  await Promise.all(files.map(file => fs.promises.writeFile(file, '仅用于工具路径与生命周期检查')));
  return { directory, files };
}

describe('导出快照的缓存归属', () => {
  it('同一引擎连续失败后仍复用可发现的登记根，关闭引擎不关闭外部维护服务', async () => {
    const base = path.resolve('../videoCutTool_tmp/precise-review-20261023/unit');
    const directory = await caseDirectory(base, 'case-');
    const registry = path.join(directory, 'registry'), root = path.join(resolveOutputDirectory(path.join(directory, 'source.mp4'), false), 'videoCutTool_tmp/slices/managed');
    const manager = new CacheMaintenanceService(registry);
    const engine = new MediaCuttingEngine(undefined, undefined, undefined, manager);
    const draft = new RetentionDraft(path.join(directory, 'source.mp4'), 1000);
    draft.setDecision('seg_0', 'discard');
    const plan = draft.toPlan([], { outputPath: directory });
    await fs.promises.writeFile(plan.sourcePath, '无保留片段的源文件');
    const data = { plan, source: { identity: await mediaTools.fileIdentityAsync(plan.sourcePath) }, compressionOnly: false };
    try {
      for (let i = 0; i < 3; i++) expect((await engine.executeRawPlan(data)).error).toBe('未选择任何保留片段');
      expect(fs.existsSync(path.join(root, 'managed'))).toBe(false);
      expect((await fs.promises.readdir(registry)).filter(name => name.endsWith('.json'))).toHaveLength(1);
      expect((await fs.promises.readdir(root)).filter(name => name.startsWith('asset_'))).toEqual([]);
      await engine.shutdown();
      const releaseRoot = await manager.acquireOutputRoot(root);
      const task = await manager.create(root, 'task', '');
      const partial = path.join(task, 'precise_0_0.nut');
      await manager.allowTaskFile(task, partial); await fs.promises.writeFile(partial, '未完成的媒体');
      manager.release(task);
      await releaseRoot();
      await manager.close();
      const recovered = new CacheMaintenanceService(registry);
      try { await recovered.discover(); await recovered.sweep(); expect(fs.existsSync(task)).toBe(false); expect(recovered.issues).toEqual([]); }
      finally { await recovered.close(); }
    } finally { await engine.shutdown(); await manager.close(); }
  });
  it('引擎自建的维护服务在关闭后释放所有权，可以在同进程重新打开', async () => {
    const base = path.resolve('../videoCutTool_tmp/precise-review-20261023/unit');
    const directory = await caseDirectory(base, 'owned-');
    const slices = path.join(resolveOutputDirectory(path.join(directory, 'source.mp4'), false), 'videoCutTool_tmp/slices');
    const draft = new RetentionDraft(path.join(directory, 'source.mp4'), 1000); draft.setDecision('seg_0', 'discard');
    const plan = draft.toPlan([], { outputPath: directory });
    await fs.promises.writeFile(plan.sourcePath, '无保留片段的源文件');
    const data = { plan, source: { identity: await mediaTools.fileIdentityAsync(plan.sourcePath) }, compressionOnly: false };
    for (let i = 0; i < 2; i++) {
      const cwd = vi.spyOn(process, 'cwd').mockReturnValue(path.join(directory, 'host'));
      const engine = new MediaCuttingEngine(undefined);
      cwd.mockRestore();
      try { expect((await engine.executeRawPlan(data)).success).toBe(false); }
      finally { await engine.shutdown(); }
      expect(fs.existsSync(path.join(slices, 'managed/.vct-owner.json'))).toBe(false);
    }
  });
});

describe('单次导出的工具快照与共享探测', () => {
  it('中途更新配置后，本次探测与媒体处理仍使用旧工具，后续探测使用新工具', async () => {
    const { files: [oldFfmpeg, oldFfprobe, nextFfmpeg, nextFfprobe, source] } = await executionFixture();
    const engine = new MediaCuttingEngine(oldFfmpeg);
    engine.updateTools(oldFfmpeg, oldFfprobe);
    const entered = deferred<void>(), resume = deferred<void>(), close = vi.fn(async () => {});
    engine.setInputProvider(async () => { entered.resolve(); await resume.promise; return { url: source, close }; });
    const info: mediaTools.ProbedFile = { durationMs: 1000, containerDurationMs: 1000, width: 640, height: 360, fps: 25, displayAspectRatio: 16 / 9, videoIndex: 0, videoStartMs: 0, timeBase: '1/1000', origin: { numerator: '0', denominator: '1' }, streams: [{ index: 0, type: 'video', codec: 'h264', attachedPicture: false, default: true }] };
    const probe = vi.spyOn(mediaTools, 'probeFile').mockResolvedValue(info);
    vi.spyOn(mediaTools, 'needsTimestampRepair').mockResolvedValue(false);
    const run = vi.spyOn(mediaTools, 'runMediaTool').mockImplementation(async (_tool, args) => {
      if (args.includes('lavfi')) return '';
      if (args.includes('-show_packets')) return JSON.stringify({ packets: [{ pts_time: '0', dts_time: '0', flags: 'K', data_hash: 'CRC32:test' }] });
      throw new Error('定向检查在媒体处理入口停止');
    });
    try {
      const draft = new RetentionDraft(source, 1000); draft.compress = { enabled: true, preset: 'balanced' };
      const pending = engine.executeRawPlan({ plan: draft.toPlan([0], { outputPath: source }), source: { identity: await mediaTools.fileIdentityAsync(source) }, compressionOnly: false });
      await entered.promise;
      engine.updateTools(nextFfmpeg, nextFfprobe); resume.resolve();
      expect((await pending).error).toBe('定向检查在媒体处理入口停止');
      expect(probe).toHaveBeenCalledWith(source, oldFfprobe, undefined);
      expect(run.mock.calls.map(call => call[0])).toEqual([oldFfmpeg, oldFfprobe, oldFfmpeg]);
      expect(close).toHaveBeenCalledTimes(1);
      expect(await engine.probeEncoderSupport()).toBe('nvenc');
      expect(run.mock.calls.at(-1)![0]).toBe(nextFfmpeg);
      expect(await engine.probeEncoderSupport()).toBe('nvenc');
      expect(run).toHaveBeenCalledTimes(4);
    } finally { resume.resolve(); await engine.shutdown(); vi.restoreAllMocks(); }
  });

  it('同键消费者共享一次探测，取消其中一个不影响另一个及后续缓存命中', async () => {
    const { files: [ffmpeg] } = await executionFixture();
    const engine = new MediaCuttingEngine(ffmpeg);
    const complete = deferred<string>(), canceled = new AbortController();
    const run = vi.spyOn(mediaTools, 'runMediaTool').mockImplementation(() => complete.promise);
    try {
      const first = engine.probeEncoderSupport(undefined, canceled.signal);
      const second = engine.probeEncoderSupport();
      const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' });
      canceled.abort(); await rejected;
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0][2]?.signal?.aborted).toBe(false);
      complete.resolve('');
      expect(await second).toBe('nvenc');
      expect(await engine.probeEncoderSupport()).toBe('nvenc');
      expect(run).toHaveBeenCalledTimes(1);
    } finally { complete.resolve(''); await engine.shutdown(); vi.restoreAllMocks(); }
  });
});

async function queuedFixture(compressionOnly = false) {
  const { directory, files: [ffmpeg, ffprobe, , , source] } = await executionFixture();
  const identity = await mediaTools.fileIdentityAsync(source);
  const info: mediaTools.ProbedFile = { durationMs: 1000, containerDurationMs: 1000, width: 640, height: 360, fps: 25, displayAspectRatio: 16 / 9, videoIndex: 0, videoStartMs: 0, timeBase: '1/1000', origin: { numerator: '0', denominator: '1' }, streams: [{ index: 0, type: 'video', codec: 'h264', attachedPicture: false, default: true }] };
  const metadata: MediaMetadata = { ...info, filePath: source, fileName: path.basename(source), sourceIdentity: identity, keyframes: [0] };
  const probeMetadata = vi.fn(async () => metadata);
  const prober = { probe: probeMetadata } as unknown as KeyframeProber;
  const maintenance = new CacheMaintenanceService(path.join(directory, 'registry'));
  const saved: PlanRecord[] = [];
  const saver = vi.fn(async (record: PlanRecord) => { saved.push(structuredClone(record)); });
  const finished = deferred<PlanRecord>(), blocked = deferred<void>();
  const engine = new MediaCuttingEngine(ffmpeg, saver, event => {
    if (event.status === 'completed' || event.status === 'failed') finished.resolve(event.record!);
  }, maintenance);
  engine.updateTools(ffmpeg, ffprobe);
  engine.setStateListener(state => { if (state.storageError) blocked.resolve(); });
  const closeInput = vi.fn(async () => {});
  engine.setInputProvider(async () => ({ url: source, close: closeInput }));
  const draft = new RetentionDraft(source, info.durationMs);
  draft.compress = { enabled: true, preset: 'balanced', encoder: 'cpu', hardwareAcceleration: false };
  const record: PlanRecord = compressionOnly
    ? { id: 'compression', title: '整片压缩', compressionOnly: true, sourcePath: source, outputDirectory: path.join(directory, '压缩'), outputPath: null,
      totalDurationMs: null, keptDurationMs: null, cutsCount: 0, cuts: [], decisions: { seg_0: 'keep' }, compress: draft.compress,
      status: 'ready', updatedAt: new Date().toISOString(), completedAt: null }
    : { ...draft.toRecord({ id: 'cut', title: '裁剪' }), sourceIdentity: identity };
  const identityReads = vi.spyOn(mediaTools, 'fileIdentityAsync');
  const probe = vi.spyOn(mediaTools, 'probeFile').mockResolvedValue(info);
  vi.spyOn(mediaTools, 'needsTimestampRepair').mockResolvedValue(false);
  const run = vi.spyOn(mediaTools, 'runMediaTool').mockImplementation(async (_tool, args) => {
    if (args.includes('-show_packets')) return JSON.stringify({ packets: [{ pts_time: '0', dts_time: '0', flags: 'K', data_hash: 'CRC32:test' }] });
    const output = args.at(-1)!;
    await maintenance.allowTaskFile(path.dirname(output), output);
    await fs.promises.writeFile(output, '定向验证媒体产物');
    return '';
  });
  return { directory, source, identity, info, metadata, record, engine, maintenance, saved, saver, prober, probeMetadata, probe, run, identityReads, closeInput, finished, blocked,
    replace: () => fs.promises.appendFile(source, '模拟同路径的新原片版本'),
    submit: async () => { await engine.submitPlan(record, prober); return finished.promise; },
    close: async () => { try { await engine.shutdown(); await maintenance.close(); } finally { vi.restoreAllMocks(); } },
  };
}

describe('导出原片版本贯穿准备与发布', () => {
  it.each([0, 16])('整片成品增加 %s 字节时保留原片，保存跳过原因', async extra => {
    const f = await queuedFixture(true);
    const source = await fs.promises.readFile(f.source);
    f.run.mockImplementation(async (_tool, args) => {
      const output = args.at(-1)!;
      await f.maintenance.allowTaskFile(path.dirname(output), output);
      await fs.promises.writeFile(output, Buffer.alloc(source.length + extra));
      return '';
    });
    try {
      const record = await f.submit();
      expect(record).toMatchObject({ status: 'completed', outputPath: null, outputPaths: [] });
      expect(record.skipReason).toContain(extra ? '比原片大' : '与原片一样大');
      expect(await fs.promises.readFile(f.source)).toEqual(source);
      expect(await fs.promises.readdir(resolveOutputDirectory(f.source, true))).toEqual(['videoCutTool_tmp']);
    } finally { await f.close(); }
  });

  it.each([
    ['completed', 'single', false], ['completed', 'all', false],
    ['failed', 'single', false], ['failed', 'all', false], ['failed', 'all', true],
  ] as const)('保存 %s 时收到 %s 停止，保护已发布成品（保存故障=%s）', async (status, stop, saveFault) => {
    const f = await queuedFixture();
    const plans = new PlanManager(f.directory, f.engine, f.prober);
    const storeSave = (plans as any).persist.bind(plans);
    const entered = deferred<PlanRecord>(), release = deferred<void>();
    const outputDirectory = resolveOutputDirectory(f.source, false);
    const published: string[] = [];
    const link = fs.promises.link.bind(fs.promises);
    vi.spyOn(fs.promises, 'link').mockImplementation(async (source, target) => {
      if (path.dirname(String(target)) === outputDirectory) {
        if (status === 'failed' && published.length) throw Object.assign(new Error('磁盘空间不足'), { code: 'ENOSPC' });
        published.push(String(target));
      }
      await link(source, target);
    });
    let failOnce = saveFault;
    const save = vi.fn(async (record: PlanRecord) => {
      if (record.id === f.record.id && record.status === status) {
        entered.resolve(structuredClone(record));
        await release.promise;
        if (failOnce) { failOnce = false; throw new Error('最终记录保存失败'); }
      }
      return storeSave(record);
    });
    f.engine.setPlanSaver(save);
    const draft = RetentionDraft.fromRecord(f.record, f.info.durationMs);
    if (status === 'failed') {
      draft.addCut(500);
      draft.outputMode = 'separate';
    }
    const record = { ...draft.toRecord({ id: f.record.id, title: f.record.title }), sourceIdentity: f.identity };
    const waiting = { ...record, id: 'waiting', title: '等待执行' };
    const readDisk = async (id: string) => JSON.parse(await fs.promises.readFile(path.join(f.directory, 'plans', id + '.json'), 'utf8'));
    try {
      await plans.savePlan(record);
      await plans.savePlan(waiting);
      await plans.pauseQueue();
      await plans.executePlan(record.id);
      if (stop === 'all') await plans.executePlan(waiting.id);
      await plans.setPriorityPlan(record.id);
      const final = await entered.promise;
      const toolCalls = f.run.mock.calls.length;
      const stopped = stop === 'all' ? plans.cancelAllPlans() : plans.cancelPlan(record.id);
      release.resolve();
      const result = await stopped;
      expect(result.message).toContain(status === 'completed' ? '已完成' : '磁盘空间不足');
      expect(result.message).toContain(published[0]);
      expect(result.message?.indexOf(published[0])).toBe(result.message?.lastIndexOf(published[0]));
      if (stop === 'all') {
        expect(result).toMatchObject({ success: true, activeCancelled: false, dequeuedCount: 1 });
        expect((await readDisk(waiting.id)).status).toBe('ready');
      }
      if (saveFault) {
        expect(result).toMatchObject({ pendingFinalPreserved: true });
        expect(f.engine.getExecutionSnapshot(record.id).pendingFinal).toEqual(final);
        expect(await plans.cancelPlan(record.id)).toMatchObject({ outcome: 'pending-final', outputPaths: published });
        await f.engine.retryPendingWrites();
      }
      const saved = await readDisk(record.id);
      expect(saved).toMatchObject({ status, outputPath: published[0], outputPaths: published, completedAt: final.completedAt });
      if (status === 'failed') expect(saved.error).toContain('磁盘空间不足');
      else expect(saved.completedAt).toBeTruthy();
      expect(published).toHaveLength(1);
      expect(await fs.promises.readFile(published[0], 'utf8')).toBe('定向验证媒体产物');
      expect((await fs.promises.readdir(outputDirectory)).filter(file => file.endsWith('.mp4'))).toEqual([path.basename(published[0])]);
      expect(f.run).toHaveBeenCalledTimes(toolCalls);
      expect(save.mock.calls.some(([entry]) => entry.status === 'ready' && entry.id === record.id)).toBe(false);
    } finally { release.resolve(); await f.close(); await plans.finishWrites(); }
  });

  it.each([true, false])('全部停止等正在进行的重试结束后报告导出结果（重试成功=%s）', async retrySucceeds => {
    const f = await queuedFixture();
    const plans = new PlanManager(f.directory, f.engine, f.prober);
    const persist = (plans as any).persist.bind(plans);
    const retryEntered = deferred<void>(), releaseRetry = deferred<void>();
    const outputPath = path.join(f.directory, '第一段.mp4');
    const error = '第二段发布失败：目标磁盘空间不足';
    const execute = vi.fn(async () => {
      await fs.promises.writeFile(outputPath, '已经发布的第一段');
      return { success: false, error, outputPath, outputPaths: [outputPath] };
    });
    vi.spyOn(f.engine as any, 'executionSnapshot').mockReturnValue({ executeSnapshot: execute });
    let finalWrites = 0;
    const waiting = { ...f.record, id: 'waiting-on-retry' };
    const readDisk = async (id: string) => JSON.parse(await fs.promises.readFile(path.join(f.directory, 'plans', id + '.json'), 'utf8'));
    f.engine.setPlanSaver(async record => {
      if (record.id === f.record.id && record.status === 'failed') {
        finalWrites++;
        if (finalWrites === 1) throw new Error('首次保存失败');
        retryEntered.resolve();
        await releaseRetry.promise;
        if (!retrySucceeds) throw new Error('重试仍然失败');
      }
      return persist(record);
    });
    try {
      await plans.savePlan(f.record);
      await plans.savePlan(waiting);
      await plans.pauseQueue();
      await plans.executePlan(f.record.id);
      await plans.executePlan(waiting.id);
      await plans.setPriorityPlan(f.record.id);
      await f.blocked.promise;
      const final = f.engine.getExecutionSnapshot(f.record.id).pendingFinal;
      expect(final).toMatchObject({ status: 'failed', error, outputPath, outputPaths: [outputPath] });

      const retry = f.engine.retryPendingWrites().then(() => true, () => false);
      await retryEntered.promise;
      let stopReturned = false;
      const stop = plans.cancelAllPlans().then(result => { stopReturned = true; return result; });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(stopReturned).toBe(false);
      expect((await readDisk(waiting.id)).status).toBe('queued');
      releaseRetry.resolve();
      expect(await retry).toBe(retrySucceeds);

      const result = await stop;
      expect(result).toMatchObject({
        success: true, activeCancelled: false, dequeuedCount: 1, pendingFinalPreserved: !retrySucceeds,
        exportFailures: [{ planId: f.record.id, error, outputPaths: [outputPath] }],
      });
      expect(result.message).toContain(error);
      expect(result.message).toContain(outputPath);
      if (retrySucceeds) {
        expect(result.message).not.toContain('请重试保存');
        expect(await readDisk(f.record.id)).toMatchObject({ status: 'failed', error, outputPath, outputPaths: [outputPath] });
        expect(f.engine.getState().storageError).toBeNull();
      } else {
        expect(result.message).toContain('请重试保存');
        expect(f.engine.getExecutionSnapshot(f.record.id).pendingFinal).toEqual(final);
        expect(f.engine.getState().storageError).toBeTruthy();
      }
      expect((await readDisk(waiting.id)).status).toBe('ready');
      const queue = JSON.parse(await fs.promises.readFile(path.join(f.directory, 'queue_state.json'), 'utf8'));
      expect(queue).toMatchObject({ queuedIds: [], priorityPlanId: null, queuePaused: true });
      expect(await fs.promises.readFile(outputPath, 'utf8')).toBe('已经发布的第一段');
      expect(execute).toHaveBeenCalledTimes(1);
    } finally { releaseRetry.resolve(); await f.close(); await plans.finishWrites(); }
  });

  it('真实队列在发布后取消仍保存完整产物路径，重复清理已删除任务目录成功', async () => {
    const f = await queuedFixture(), entered = deferred<void>();
    let cancellation: ReturnType<MediaCuttingEngine['cancelActivePlan']> | undefined;
    const link = fs.promises.link.bind(fs.promises);
    vi.spyOn(fs.promises, 'link').mockImplementation(async (source,target) => {
      await link(source,target);
      if (!String(target).includes('probe-link')) { cancellation = f.engine.cancelActivePlan(f.record.id); entered.resolve(); }
    });
    try {
      await f.engine.submitPlan(f.record,f.prober); await entered.promise;
      expect((await cancellation!).success).toBe(true);
      const saved = f.saved.at(-1)!;
      expect(saved.status).toBe('ready'); expect(saved.outputPaths).toHaveLength(1);
      expect(fs.existsSync(saved.outputPaths![0])).toBe(true);
    } finally { await f.close(); }
  });
  it.each(['EXDEV', 'cancel'])('多文件发布中途失败保留并返回已完成文件（%s）', async failure => {
    const f = await queuedFixture(), controller = new AbortController();
    const draft = new RetentionDraft(f.source, 1000); draft.addCut(500); draft.outputMode = 'separate';
    draft.compress = { enabled: true, preset: 'balanced', encoder: 'cpu' };
    const plan = draft.toPlan([0], { outputPath:f.directory });
    const link = fs.promises.link.bind(fs.promises); let count = 0;
    vi.spyOn(fs.promises, 'link').mockImplementation(async (source, target) => {
      if (!String(target).includes('probe-link')) {
        count++;
        if (count === 2 && failure === 'EXDEV') throw Object.assign(new Error('跨卷'), { code:'EXDEV' });
      }
      await link(source,target);
      if (count === 1 && failure === 'cancel') controller.abort();
    });
    try {
      const result = await f.engine.executeRawPlan({ plan, source:{ identity:f.identity, info:f.info }, compressionOnly:false }, controller.signal);
      expect(result.success).toBe(false); expect(result.outputPaths, result.error).toHaveLength(1);
      expect(await fs.promises.readFile(result.outputPaths![0], 'utf8')).toBe('定向验证媒体产物');
      expect((await fs.promises.readdir(path.join(resolveOutputDirectory(f.source,false),'videoCutTool_tmp/slices/managed'))).filter(name => name.startsWith('asset_'))).toEqual([]);
    } finally { await f.close(); }
  });
  it('未确认来源时不启动媒体准备', async () => {
    const f = await queuedFixture(); delete f.record.sourceIdentity;
    try {
      expect((await f.submit()).error).toContain('素材对应关系待确认');
      expect(f.probeMetadata).not.toHaveBeenCalled(); expect(f.probe).not.toHaveBeenCalled();
      expect(f.identityReads).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it.each(['缺失', '变化'])('探测返回的来源版本%s时拒绝生成计划', async kind => {
    const f = await queuedFixture();
    const plan = vi.spyOn(RetentionDraft.prototype, 'toPlan');
    f.probeMetadata.mockImplementationOnce(async () => {
      if (kind === '变化') await f.replace();
      return { ...f.metadata, sourceIdentity: kind === '缺失' ? undefined : mediaTools.fileIdentity(f.source) };
    });
    try {
      expect((await f.submit()).error).toContain('读取期间素材已变化');
      expect(plan).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
      expect(f.identityReads).toHaveBeenCalledTimes(1);
    } finally { await f.close(); }
  });

  it.each([false, true])('临时目录等待时换片，执行入口拒绝建立新基准（整片压缩=%s）', async compressionOnly => {
    const f = await queuedFixture(compressionOnly), entered = deferred<void>(), resume = deferred<void>();
    const create = f.maintenance.create.bind(f.maintenance);
    vi.spyOn(f.maintenance, 'create').mockImplementation(async (...args) => { entered.resolve(); await resume.promise; return create(...args); });
    try {
      const pending = f.submit(); await entered.promise;
      await f.replace(); resume.resolve();
      expect((await pending).error).toContain('导出开始前原片发生变化');
      expect(f.run).not.toHaveBeenCalled();
      expect(f.probe).toHaveBeenCalledTimes(compressionOnly ? 1 : 0);
      expect(await fs.promises.readdir(path.join(resolveOutputDirectory(f.source, compressionOnly), 'videoCutTool_tmp/slices/managed'))).not.toEqual(expect.arrayContaining([expect.stringMatching(/^asset_/)]));
    } finally { resume.resolve(); await f.close(); }
  });

  it('整片压缩准备信息保存期间换片，不使用旧摘要处理新原片', async () => {
    const f = await queuedFixture(true), entered = deferred<void>(), resume = deferred<void>();
    f.saver.mockImplementation(async record => {
      if (record.status === 'processing' && record.totalDurationMs !== null) { entered.resolve(); await resume.promise; }
    });
    try {
      const pending = f.submit(); await entered.promise;
      await f.replace(); resume.resolve();
      expect((await pending).error).toContain('导出开始前原片发生变化');
      expect(f.probe).toHaveBeenCalledTimes(1); expect(f.run).not.toHaveBeenCalled();
    } finally { resume.resolve(); await f.close(); }
  });

  it('处理期间换片，发布前拒绝产物并关闭输入和临时目录', async () => {
    const f = await queuedFixture();
    f.probe.mockImplementation(async file => {
      if (path.basename(file).startsWith('encoded_')) await f.replace();
      return f.info;
    });
    try {
      const final = await f.submit();
      expect(final.status).toBe('failed'); expect(final.error).toContain('导出期间原片发生变化');
      expect(await fs.promises.readdir(path.join(f.directory, 'cut'))).toEqual(['videoCutTool_tmp']);
      expect(f.closeInput).toHaveBeenCalledTimes(1);
      expect((await fs.promises.readdir(path.join(resolveOutputDirectory(f.source, false), 'videoCutTool_tmp/slices/managed'))).filter(name => name.startsWith('asset_'))).toEqual([]);
    } finally { await f.close(); }
  });

  it.each([false, true])('压缩准备保存失败后仍按当前版本复用或重新探测（换片=%s）', async changed => {
    const f = await queuedFixture(true); let rejected = false;
    f.saver.mockImplementation(async record => {
      if (!rejected && record.status === 'processing' && record.totalDurationMs !== null) { rejected = true; throw new Error('模拟准备状态保存失败'); }
    });
    try {
      await f.engine.submitPlan(f.record, f.prober); await f.blocked.promise;
      expect(f.engine.getQueueLength()).toBe(1); expect(f.run).not.toHaveBeenCalled();
      if (changed) await f.replace();
      await f.engine.retryPendingWrites();
      expect((await f.finished.promise).status).toBe('completed');
      expect(f.probe.mock.calls.filter(([file]) => file === f.source)).toHaveLength(changed ? 2 : 1);
      expect(f.run).toHaveBeenCalledTimes(1); expect(f.probeMetadata).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it.each([false, true])('正常导出保存可读成品并释放输入引用（整片压缩=%s）', async compressionOnly => {
    const f = await queuedFixture(compressionOnly);
    try {
      const final = await f.submit();
      expect(final.status).toBe('completed');
      expect(await fs.promises.readFile(final.outputPath!, 'utf8')).toBe('定向验证媒体产物');
      expect(f.probe.mock.calls.filter(([file]) => file === f.source)).toHaveLength(1);
      expect(f.closeInput).toHaveBeenCalledTimes(compressionOnly ? 0 : 1);
    } finally { await f.close(); }
  });

  it('完成结果保存失败后只重试保存，原片移除也不重新导出', async () => {
    const f = await queuedFixture(true); let rejected = false;
    f.saver.mockImplementation(async record => {
      f.saved.push(structuredClone(record));
      if (!rejected && record.status === 'completed') { rejected = true; throw new Error('模拟完成状态保存失败'); }
    });
    try {
      await f.engine.submitPlan(f.record, f.prober); await f.blocked.promise;
      expect(f.engine.isAccepted(f.record.id)).toBe(true);
      const output = f.saved.at(-1)!.outputPath;
      await f.engine.submitPlan(f.record, f.prober);
      await fs.promises.unlink(f.source);
      f.identityReads.mockClear(); f.probe.mockClear(); f.run.mockClear();
      await f.engine.retryPendingWrites();
      const final = await f.finished.promise;
      expect(final.status).toBe('completed'); expect(final.outputPath).toBe(output); expect(fs.existsSync(output!)).toBe(true);
      expect(f.engine.isAccepted(f.record.id)).toBe(false);
      expect(f.identityReads).not.toHaveBeenCalled(); expect(f.probe).not.toHaveBeenCalled(); expect(f.run).not.toHaveBeenCalled();
      expect(f.saved.at(-1)).toEqual(f.saved.at(-2));
    } finally { await f.close(); }
  });
});
