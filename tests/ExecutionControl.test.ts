import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheMaintenanceService } from '../src/main/services/CacheMaintenanceService';
import { MediaCuttingEngine } from '../src/main/services/MediaCuttingEngine';
import { PlanManager } from '../src/main/services/PlanManager';
import { PlanRecordStore } from '../src/main/services/PlanRecordStore';
import { resolveOutputDirectory } from '../src/main/services/OutputPathResolver';
import { submitPlanBatches } from '../src/shared/planBatch';
import { RetentionDraft } from '../src/shared/RetentionDraft';
import * as mediaTools from '../src/main/services/MediaTools';
import type { KeyframeProber } from '../src/main/services/KeyframeProber';
import type { MediaMetadata, PlanRecord } from '../src/shared/types';
import { caseDirectory } from './caseDirectory';
import { ProcessingRuntime } from '../src/main/services/ProcessingRuntime';
import { ConfigService } from '../src/main/services/ConfigService';
import { BatchCompressionService } from '../src/main/services/BatchCompressionService';
import { FileAccessRegistry } from '../src/main/services/IpcSecurity';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function createFixture(autoRetry = false) {
  const base = path.resolve('../videoCutTool_tmp/execution-control-tests');
  const directory = await caseDirectory(base, 'case-');
  const slices = path.join(directory, 'cut/videoCutTool_tmp/slices');
  const registry = path.join(directory, 'registry');
  const plansDir = path.join(directory, 'plans');
  await fs.promises.mkdir(plansDir, { recursive: true });

  const maintenance = new CacheMaintenanceService(registry);
  // 此组调度测试替换执行器，由夹具显式准备其模拟任务根。
  await maintenance.registerRoot(path.join(slices, 'managed'));
  const engine = new MediaCuttingEngine(undefined, undefined, undefined, maintenance, autoRetry);

  const source = path.join(directory, 'source.mp4');
  await fs.promises.writeFile(source, '视频源测试内容');
  const identity = await mediaTools.fileIdentityAsync(source);

  const indexes = {
    ready: Promise.resolve(),
    find: vi.fn().mockResolvedValue(null),
    issues: [],
  };
  const prober = {
    store: indexes,
    input: async () => ({ url: source, close: async () => {} }),
    probe: async () => ({
      durationMs: 10000,
      keyframes: [0, 2000, 4000, 6000, 8000, 10000],
      sourceIdentity: identity,
      width: 640,
      height: 360,
      fps: 25,
      streams: [{ index: 0, type: 'video', codec: 'h264', attachedPicture: false, default: true }],
    }),
  } as unknown as KeyframeProber;

  const planManager = new PlanManager(directory, engine, prober);
  await planManager.ready;

  const makeRecord = (id: string, title: string): PlanRecord => {
    const draft = new RetentionDraft(source, 10000);
    draft.addCut(2000);
    draft.addCut(6000);
    return {
      ...draft.toRecord({ id, title, outputPath: path.join(directory, `${id}.mp4`) }),
      sourceIdentity: identity,
      status: 'ready',
    };
  };

  return {
    directory,
    slices,
    registry,
    plansDir,
    maintenance,
    engine,
    prober,
    planManager,
    source,
    identity,
    makeRecord,
    cleanup: async () => {
      await engine.shutdown();
      await maintenance.close();
    },
  };
}

/** 真实启动一个受控挂起任务，避免直接改写引擎私有字段来模拟繁忙状态。 */
async function startBlockingTask(
  ctx: Awaited<ReturnType<typeof createFixture>>,
  options: { id?: string; title?: string; onExecuted?: (title: string) => void } = {},
) {
  const id = options.id ?? 'busy-task';
  const title = options.title ?? '运行中占位任务';
  const started = deferred<void>();
  const release = deferred<void>();
  vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation(() => ({
    ffprobePath: 'ffprobe',
    executeSnapshot: async (data: any, signal?: AbortSignal) => {
      if (data.plan.title === title) {
        started.resolve();
        signal?.addEventListener('abort', () => release.resolve(), { once: true });
        await release.promise;
        return signal?.aborted
          ? { success: false, error: 'canceled' }
          : { success: true, outputPath: path.join(ctx.directory, `${id}.mp4`) };
      }
      options.onExecuted?.(data.plan.title);
      return { success: true, outputPath: path.join(ctx.directory, `${data.plan.title}.mp4`) };
    },
  }));
  await ctx.planManager.savePlan(ctx.makeRecord(id, title));
  await ctx.planManager.executePlan(id);
  await started.promise;
  expect(ctx.engine.getActivePlanId()).toBe(id);
  return { id, release: () => release.resolve() };
}

/** 模拟创建真实受管任务目录并挂起等待取消的执行器，避免各停止用例重复样板。 */
function mockAbortableTaskDir(
  ctx: Awaited<ReturnType<typeof createFixture>>,
  options: {
    withTempSlice?: boolean;
    abortDelayMs?: number;
    onAbortComplete?: () => void;
    blockTitle?: string;
    onExecuted?: (title: string) => void;
  } = {},
) {
  const taskDirCreated = deferred<string>();
  const runDeferred = deferred<void>();
  vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onCreated?: any) => ({
    ffprobePath: 'ffprobe',
    executeSnapshot: async (data: any, signal?: AbortSignal) => {
      options.onExecuted?.(data.plan.title);
      if (options.blockTitle && data.plan.title !== options.blockTitle) {
        return { success: true, outputPath: path.join(ctx.directory, `${data.plan.title}.mp4`) };
      }
      const taskDir = await ctx.maintenance.create(path.join(ctx.slices, 'managed'), 'task', '');
      if (options.withTempSlice) {
        const tempSlice = path.join(taskDir, 'slice_0.mp4');
        await ctx.maintenance.allowTaskFile(taskDir, tempSlice);
        await fs.promises.writeFile(tempSlice, '临时分片二进制数据');
      }
      onCreated?.(() => ctx.maintenance.finishTask(taskDir, true));
      taskDirCreated.resolve(taskDir);
      signal?.addEventListener('abort', async () => {
        if (options.abortDelayMs) await new Promise(r => setTimeout(r, options.abortDelayMs));
        options.onAbortComplete?.();
        runDeferred.resolve();
      }, { once: true });
      await runDeferred.promise;
      return { success: false, error: 'canceled' };
    },
  }));
  return { taskDirCreated: taskDirCreated.promise };
}

/** 启动可中断的任务 A 并将任务 B 排入队列，供清理失败后的调度回归用例复用。 */
async function startAbortableAWithQueuedB(
  ctx: Awaited<ReturnType<typeof createFixture>>,
  options: { pauseBeforeB?: boolean; withTempSlice?: boolean } = {},
) {
  const planA = ctx.makeRecord('plan-a-clean-fail', '任务 A');
  const planB = ctx.makeRecord('plan-b-queued', '任务 B');
  await ctx.planManager.savePlan(planA);
  await ctx.planManager.savePlan(planB);
  const executed: string[] = [];
  const { taskDirCreated } = mockAbortableTaskDir(ctx, {
    withTempSlice: options.withTempSlice,
    blockTitle: planA.title,
    onExecuted: title => executed.push(title),
  });
  await ctx.planManager.executePlan(planA.id);
  const taskDirA = await taskDirCreated;
  if (options.pauseBeforeB) await ctx.planManager.pauseQueue();
  await ctx.planManager.executePlan(planB.id);
  expect(ctx.engine.getActivePlanId()).toBe(planA.id);
  expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('queued');
  return { planA, planB, taskDirA, executed };
}

/** 真实发布与保存故障夹具，供执行停止保护待保存结果用例复用。 */
async function createPublishFixture() {
  const base = path.resolve('../videoCutTool_tmp/execution-control-tests');
  const directory = await caseDirectory(base, 'publish-');
  const files = ['ffmpeg.exe', 'ffprobe.exe', 'source.mp4'].map(name => path.join(directory, name));
  await Promise.all(files.map(file => fs.promises.writeFile(file, '仅用于发布与停止保护检查')));
  const [ffmpeg, ffprobe, source] = files;
  const identity = await mediaTools.fileIdentityAsync(source);
  const info: mediaTools.ProbedFile = {
    durationMs: 1000, containerDurationMs: 1000, width: 640, height: 360, fps: 25,
    displayAspectRatio: 16 / 9, videoIndex: 0, videoStartMs: 0, timeBase: '1/1000',
    origin: { numerator: '0', denominator: '1' },
    streams: [{ index: 0, type: 'video', codec: 'h264', attachedPicture: false, default: true }],
  };
  const metadata: MediaMetadata = { ...info, filePath: source, fileName: path.basename(source), sourceIdentity: identity, keyframes: [0] };
  const prober = { probe: vi.fn(async () => metadata) } as unknown as KeyframeProber;
  const maintenance = new CacheMaintenanceService(path.join(directory, 'registry'));
  const saved: PlanRecord[] = [];
  const saver = vi.fn(async (record: PlanRecord) => { saved.push(structuredClone(record)); });
  const blocked = deferred<void>();
  const engine = new MediaCuttingEngine(ffmpeg, saver, undefined, maintenance);
  engine.updateTools(ffmpeg, ffprobe);
  engine.setStateListener(state => { if (state.storageError) blocked.resolve(); });
  engine.setInputProvider(async () => ({ url: source, close: vi.fn(async () => {}) }));
  const draft = new RetentionDraft(source, info.durationMs);
  draft.compress = { enabled: true, preset: 'balanced', encoder: 'cpu', hardwareAcceleration: false };
  const record: PlanRecord = { ...draft.toRecord({ id: 'cut', title: '裁剪' }), sourceIdentity: identity };
  vi.spyOn(mediaTools, 'probeFile').mockResolvedValue(info);
  vi.spyOn(mediaTools, 'needsTimestampRepair').mockResolvedValue(false);
  const run = vi.spyOn(mediaTools, 'runMediaTool').mockImplementation(async (_tool, args) => {
    if (args.includes('-show_packets')) return JSON.stringify({ packets: [{ pts_time: '0', dts_time: '0', flags: 'K', data_hash: 'CRC32:test' }] });
    const output = args.at(-1)!;
    await maintenance.allowTaskFile(path.dirname(output), output);
    await fs.promises.writeFile(output, '定向验证媒体产物');
    return '';
  });
  return {
    directory, source, identity, info, record, engine, maintenance, saved, prober, run, blocked,
    close: async () => { try { await engine.shutdown(); await maintenance.close(); } finally { vi.restoreAllMocks(); } },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('任务执行停止、队列暂停与手动优先调度 (ExecutionControl)', () => {
  it.each(['恢复队列', '单独启动'])('%s 保存挂起时 A 结束，B 等待保存成功且每次变更只写一次', async mode => {
    const ctx = await createFixture();
    const { engine, planManager: plans } = ctx;
    const final = deferred<void>(), finish = deferred<void>(), entered = deferred<void>(), release = deferred<void>();
    const executed = vi.fn();
    try {
      const busy = await startBlockingTask(ctx, { onExecuted: executed });
      const rename = vi.spyOn(fs.promises, 'rename');
      const count = () => rename.mock.calls.filter(([, target]) => path.basename(String(target)) === 'queue_state.json').length;
      const disk = async () => JSON.parse(await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8'));
      await plans.pauseQueue();
      expect(count()).toBe(1);
      await plans.savePlan(ctx.makeRecord('B', 'B'));
      await plans.executePlan('B');
      expect(count()).toBe(2);
      const original = await disk();
      const save = PlanRecordStore.prototype.save;
      vi.spyOn(PlanRecordStore.prototype, 'save').mockImplementation(async function (this: PlanRecordStore, record) {
        if (record.id === busy.id && record.status === 'completed') { final.resolve(); await finish.promise; }
        return save.call(this, record);
      });
      const probe = vi.spyOn(ctx.prober, 'probe');
      busy.release();
      await final.promise;
      const saver = vi.spyOn(plans, 'saveQueueState').mockImplementationOnce(async () => {
        entered.resolve(); await release.promise; throw new Error('拒绝本次调度变更');
      });
      const change = () => mode === '恢复队列' ? plans.resumeQueue() : plans.setPriorityPlan('B');
      const failed = change().catch(error => ({ success: false, message: String(error) }));
      await entered.promise;
      finish.resolve();
      await vi.waitFor(() => expect(engine.getActivePlanId()).toBeNull());
      expect(engine.getState()).toMatchObject({ queuedIds: ['B'], queuePaused: true, priorityPlanId: null });
      expect(probe).not.toHaveBeenCalled();
      release.resolve();
      expect(await failed).toMatchObject({ success: false, message: expect.stringContaining('拒绝本次调度变更') });
      expect(await disk()).toEqual(original);
      expect(saver).toHaveBeenCalledTimes(1);
      expect(executed).not.toHaveBeenCalled();
      await change();
      await vi.waitFor(() => expect(executed).toHaveBeenCalledTimes(1));
      expect(count()).toBe(4);
      expect(probe).toHaveBeenCalledTimes(1);
    } finally { finish.resolve(); release.resolve(); await ctx.cleanup(); }
  });

  it.each(['主记录', '恢复快照'])('%s 暂时不可读时保留原始错误和两份内容，恢复后只补存最终状态', async location => {
    const ctx = await createFixture();
    try {
      const store = new PlanRecordStore(ctx.plansDir);
      const record = ctx.makeRecord('busy', '文件占用');
      await store.save({ ...record, status: 'queued' });
      await store.save({ ...record, status: 'processing' });
      const files = [ctx.plansDir, store.recoveryDir].map(dir => path.join(dir, 'busy.json'));
      const contents = () => files.map(file => fs.readFileSync(file, 'utf8'));
      const original = contents();
      const target = files[location === '主记录' ? 0 : 1];
      const read = fs.promises.readFile;
      const occupied = Object.assign(new Error('占用'), { code: 'EBUSY', path: target });
      const spy = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (file, options) => {
        if (file === target) throw occupied;
        return read(file, options as any);
      });
      await expect(store.read(record.id)).rejects.toBe(occupied);
      await expect(store.save({ ...record, status: 'failed', error: '最终结果' })).rejects.toBe(occupied);
      await expect(store.delete(record.id)).rejects.toBe(occupied);
      expect(contents()).toEqual(original);
      spy.mockRestore();
      await store.save({ ...record, status: 'failed', error: '最终结果' });
      expect((await store.read(record.id)).record?.status).toBe('failed');
      await fs.promises.writeFile(files[0], '{');
      expect((await store.read(record.id)).record?.status).toBe('processing');
      await store.delete(record.id);
      await expect(store.save(record)).rejects.toThrow('已删除');
    } finally { await ctx.cleanup(); }
  });

  it.each(['临时占用', '持续占用', '磁盘已满', '手动提前补存'])('自动补存有上限且与手动操作共享写入（%s）', async mode => {
    const ctx = await createFixture(true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { engine } = ctx;
      const busy = Object.assign(new Error(mode), { code: mode === '磁盘已满' ? 'ENOSPC' : 'EAGAIN' });
      const save = vi.fn(async () => { if (mode === '持续占用') throw busy; });
      engine.setQueueStateSaver(save);
      engine.queueStateWriteFailed(busy);
      if (mode === '手动提前补存') {
        const retry = engine.retryPendingWrites();
        expect(engine.retryPendingWrites()).toBe(retry);
        await retry;
      } else {
        await vi.advanceTimersByTimeAsync(999);
        expect(save).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(save).toHaveBeenCalledTimes(mode === '磁盘已满' ? 0 : 1);
      }
      await vi.advanceTimersByTimeAsync(60000);
      const blocked = mode === '持续占用' || mode === '磁盘已满';
      expect(save).toHaveBeenCalledTimes(mode === '持续占用' ? 3 : mode === '磁盘已满' ? 0 : 1);
      expect(engine.getState().saveRetry).toBe(blocked ? 'manual' : undefined);
      expect(Boolean(engine.storageIssue)).toBe(blocked);
    } finally { vi.useRealTimers(); await ctx.cleanup(); }
  });

  it.each([false, true])('桌面补存 A 的原结果后按队列选择派发 B，重启不重跑 A（暂停=%s）', async paused => {
    const ctx = await createFixture(true);
    const { engine, planManager: plans } = ctx;
    const executed = vi.fn(), blocked = deferred<void>(), saved = deferred<void>();
    try {
      const a = await startBlockingTask(ctx, { onExecuted: executed });
      if (paused) await plans.pauseQueue();
      await plans.savePlan(ctx.makeRecord('B', 'B'));
      await plans.executePlan('B');
      const original = PlanRecordStore.prototype.save;
      const results: PlanRecord[] = [];
      const probe = vi.spyOn(ctx.prober, 'probe');
      const pathA = path.join(ctx.directory, a.id + '.mp4');
      await fs.promises.writeFile(pathA, '已发布的 A');
      vi.spyOn(PlanRecordStore.prototype, 'save').mockImplementation(async function (this: PlanRecordStore, record) {
        if (record.status === 'completed' && record.id === a.id) {
          results.push(record);
          if (results.length === 1) throw Object.assign(new Error('暂时占用'), { code: 'EBUSY' });
        }
        return original.call(this, record);
      });
      engine.setStateListener(state => {
        if (state.storageError) blocked.resolve();
        if (results.length === 2 && !state.activePlanId && !state.storageError && (paused || !state.queuedIds.length)) saved.resolve();
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      a.release(); await blocked.promise;
      expect(engine.getState().saveRetry).toBe('retrying');
      expect(executed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      await saved.promise;
      expect(results[1].completedAt).toBe(results[0].completedAt);
      expect(results[1].outputPaths).toEqual([pathA]);
      expect(probe).toHaveBeenCalledTimes(paused ? 0 : 1);
      expect(executed).toHaveBeenCalledTimes(paused ? 0 : 1);
      expect(engine.getState().queuedIds).toEqual(paused ? ['B'] : []);
      await engine.shutdown();
      const next = new MediaCuttingEngine(undefined, undefined, undefined, ctx.maintenance);
      try {
        const manager = new PlanManager(ctx.directory, next, ctx.prober);
        await manager.ready;
        next.startRestoredQueue();
        expect((await manager.getPlan(a.id))?.outputPaths).toEqual([pathA]);
        expect(next.getState().activePlanId).toBeNull();
      } finally { await next.shutdown(); }
    } finally { vi.useRealTimers(); await ctx.cleanup(); }
  });

  it.each(['本次恢复', '重启', '快照也不可写'])('全部停止时 B 撤回失败，旧补存不能启动 B（%s）', async mode => {
    const ctx = await createFixture(true);
    const { engine, planManager: plans } = ctx;
    const executed = vi.fn(), blocked = deferred<void>(), recovered = deferred<void>();
    try {
      const a = await startBlockingTask(ctx, { onExecuted: executed });
      await plans.savePlan(ctx.makeRecord('B', 'B'));
      await plans.executePlan('B');
      const original = PlanRecordStore.prototype.save;
      const busy = Object.assign(new Error('临时占用'), { code: 'EBUSY' });
      const resultPath = path.join(ctx.directory, a.id + '.mp4');
      await fs.promises.writeFile(resultPath, 'A 成品');
      let occupied = true;
      const order: string[] = [];
      vi.spyOn(PlanRecordStore.prototype, 'save').mockImplementation(async function (this: PlanRecordStore, record) {
        if (occupied && (record.status === 'completed' || record.id === 'B' && record.status === 'ready')) throw busy;
        order.push(record.id);
        return original.call(this, record);
      });
      engine.setStateListener(state => {
        if (state.pendingResultMessage) blocked.resolve();
        if (!occupied && !state.storageError && !state.queuedIds.length) recovered.resolve();
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      a.release(); await blocked.promise;
      if (mode === '快照也不可写') vi.spyOn(plans, 'saveQueueState').mockRejectedValueOnce(busy);
      const stopped = await plans.cancelAllPlans();
      expect(stopped.failedPlanIds).toContain('B');
      expect(engine.pendingWriteSummary()).toContain(resultPath);
      if (mode === '快照也不可写') {
        expect(engine.pendingWriteSummary()).toContain('重启');
        expect(stopped.message).toContain('重启');
      } else {
        const snapshot = JSON.parse(await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8'));
        expect(snapshot).toMatchObject({ queuePaused: true, queuedIds: ['B'], priorityPlanId: null });
      }
      if (mode === '重启') {
        await engine.shutdown();
        const next = new MediaCuttingEngine(undefined, undefined, undefined, ctx.maintenance);
        try {
          const manager = new PlanManager(ctx.directory, next, ctx.prober);
          await manager.ready; next.startRestoredQueue();
          expect(next.getState()).toMatchObject({ queuePaused: true, queuedIds: ['B'], activePlanId: null, priorityPlanId: null });
        } finally { await next.shutdown(); }
      } else {
        occupied = false;
        await vi.advanceTimersByTimeAsync(1000);
        await recovered.promise;
        expect(order).toEqual(['B', a.id]);
        expect((await plans.getPlan('B'))?.status).toBe('ready');
        expect((await plans.getPlan(a.id))?.outputPath).toBe(resultPath);
        expect(engine.getState()).toMatchObject({ queuePaused: false, queuedIds: [], storageError: null });
      }
      await vi.advanceTimersByTimeAsync(60000);
      expect(executed).not.toHaveBeenCalled();
      expect(fs.existsSync(resultPath)).toBe(true);
    } finally { vi.useRealTimers(); await ctx.cleanup(); }
  });

  describe('队列暂停、手动优先与移出回滚', () => {
    it('排队任务可直接移出队列并重置为 ready，更新 queue_state.json', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-a', '任务 A');
        const planB = ctx.makeRecord('plan-b', '任务 B');
        await ctx.planManager.savePlan(planA);
        await ctx.planManager.savePlan(planB);

        await ctx.planManager.pauseQueue();
        await ctx.planManager.executePlan(planA.id);
        await ctx.planManager.executePlan(planB.id);
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('queued');
        expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('queued');

        const result = await ctx.planManager.cancelPlan(planA.id);
        expect(result.success).toBe(true);
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('ready');

        const queueState = JSON.parse(await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8'));
        expect(queueState.queuedIds).toEqual([planB.id]);
      } finally {
        await ctx.cleanup();
      }
    });

    it('全局队列暂停与恢复：暂停时不派发新任务，恢复后顺序自动派发', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-1', '任务 1');
        const planB = ctx.makeRecord('plan-2', '任务 2');
        await ctx.planManager.savePlan(planA);
        await ctx.planManager.savePlan(planB);

        const plan1Done = deferred<void>();
        const plan2Started = deferred<void>();
        vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation(() => ({
          ffprobePath: 'ffprobe',
          executeSnapshot: async (data: any) => {
            if (data.plan.title === '任务 1') {
              await plan1Done.promise;
              return { success: true, outputPath: path.join(ctx.directory, 'out1.mp4') };
            }
            if (data.plan.title === '任务 2') {
              plan2Started.resolve();
              return { success: true, outputPath: path.join(ctx.directory, 'out2.mp4') };
            }
            return { success: true };
          },
        }));

        void ctx.planManager.executePlan(planA.id);
        await vi.waitFor(() => expect(ctx.engine.getActivePlanId()).toBe(planA.id));

        await ctx.planManager.pauseQueue();
        expect(ctx.engine.getState().queuePaused).toBe(true);

        await ctx.planManager.executePlan(planB.id);
        expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('queued');

        plan1Done.resolve();
        await vi.waitFor(() => expect(ctx.engine.getActivePlanId()).toBeNull());
        expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('queued');

        await ctx.planManager.resumeQueue();
        await plan2Started.promise;
        expect(ctx.engine.getActivePlanId()).toBe(planB.id);
      } finally {
        await ctx.cleanup();
      }
    });

    it('暂停期间手动优先执行（单独启动）：执行完成后依然保持暂停', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-p1', '普通排队 1');
        const planB = ctx.makeRecord('plan-p2', '普通排队 2');
        await ctx.planManager.savePlan(planA);
        await ctx.planManager.savePlan(planB);

        await ctx.planManager.pauseQueue();
        await ctx.planManager.executePlan(planA.id);
        await ctx.planManager.executePlan(planB.id);

        const planBStarted = deferred<void>();
        const planBDone = deferred<void>();
        vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation(() => ({
          ffprobePath: 'ffprobe',
          executeSnapshot: async (data: any) => {
            if (data.plan.title === '普通排队 2') {
              planBStarted.resolve();
              await planBDone.promise;
              return { success: true, outputPath: path.join(ctx.directory, 'out-p2.mp4') };
            }
            return { success: true };
          },
        }));

        const priorityResult = await ctx.planManager.setPriorityPlan(planB.id);
        expect(priorityResult.success).toBe(true);
        await planBStarted.promise;
        expect(ctx.engine.getActivePlanId()).toBe(planB.id);

        planBDone.resolve();
        await vi.waitFor(() => expect(ctx.engine.getActivePlanId()).toBeNull());
        expect(ctx.engine.getState().queuePaused).toBe(true);
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('queued');
      } finally {
        await ctx.cleanup();
      }
    });

    it('连续切换优先任务不破坏普通队列顺序，恢复后优先执行最后指定的非队首任务', async () => {
      const ctx = await createFixture();
      const executed: string[] = [];
      let busy: Awaited<ReturnType<typeof startBlockingTask>> | undefined;
      try {
        busy = await startBlockingTask(ctx, { onExecuted: title => executed.push(title) });
        await ctx.planManager.pauseQueue();

        const p1 = ctx.makeRecord('p-sw-1', '队列 1');
        const p2 = ctx.makeRecord('p-sw-2', '队列 2');
        const p3 = ctx.makeRecord('p-sw-3', '队列 3');
        for (const record of [p1, p2, p3]) {
          await ctx.planManager.savePlan(record);
          await ctx.planManager.executePlan(record.id);
        }
        expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);

        // 连续切换优先指针：p3 -> p2（非队首），原普通队列物理顺序不变
        await ctx.planManager.setPriorityPlan(p3.id);
        expect(ctx.engine.getPriorityPlanId()).toBe(p3.id);
        expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);

        await ctx.planManager.setPriorityPlan(p2.id);
        expect(ctx.engine.getPriorityPlanId()).toBe(p2.id);
        expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);

        // 恢复队列：p2 移至队首，其余保持 [p1, p3] 相对顺序，占位任务结束后按 [p2, p1, p3] 真实执行
        await ctx.planManager.resumeQueue();
        expect(ctx.engine.getState().queuedIds).toEqual([p2.id, p1.id, p3.id]);
        expect(ctx.engine.getPriorityPlanId()).toBeNull();

        busy.release();
        await vi.waitFor(() => expect(executed).toEqual(['队列 2', '队列 1', '队列 3']));
        await vi.waitFor(() => expect(ctx.engine.getActivePlanId()).toBeNull());
      } finally {
        busy?.release();
        await ctx.cleanup();
      }
    });

    it('取消排队中的优先任务：优先指针安全置空且队列保持暂停', async () => {
      const ctx = await createFixture();
      let busy: Awaited<ReturnType<typeof startBlockingTask>> | undefined;
      try {
        busy = await startBlockingTask(ctx);
        await ctx.planManager.pauseQueue();

        const p1 = ctx.makeRecord('p-pri', '优先任务');
        await ctx.planManager.savePlan(p1);
        await ctx.planManager.executePlan(p1.id);
        await ctx.planManager.setPriorityPlan(p1.id);
        expect(ctx.engine.getPriorityPlanId()).toBe(p1.id);

        const cancelResult = await ctx.planManager.cancelPlan(p1.id);
        expect(cancelResult.success).toBe(true);
        expect(ctx.engine.getPriorityPlanId()).toBeNull();
        expect(ctx.engine.getState().queuePaused).toBe(true);
        expect((await ctx.planManager.getPlan(p1.id))?.status).toBe('ready');
      } finally {
        busy?.release();
        await ctx.cleanup();
      }
    });

    it('调度快照写入失败时异常冒泡传递且内存状态回滚', async () => {
      const ctx = await createFixture();
      let busy: Awaited<ReturnType<typeof startBlockingTask>> | undefined;
      try {
        const p1 = ctx.makeRecord('plan-snap-fail', '快照写入测试任务');
        await ctx.planManager.savePlan(p1);

        // 1. pauseQueue 持久化失败向外抛错且回滚
        const snapSpy = vi.spyOn(ctx.planManager, 'saveQueueState').mockRejectedValue(new Error('磁盘只读，快照无法写入'));
        await expect(ctx.planManager.pauseQueue()).rejects.toThrow('磁盘只读，快照无法写入');
        expect(ctx.engine.getState().queuePaused).toBe(false);
        snapSpy.mockRestore();

        // 真实进入暂停并排入 p1（由占位任务防止立即派发）
        busy = await startBlockingTask(ctx);
        await ctx.planManager.pauseQueue();
        await ctx.planManager.executePlan(p1.id);

        vi.spyOn(ctx.planManager, 'saveQueueState').mockRejectedValue(new Error('磁盘只读，快照无法写入'));

        // 2. setPriorityPlan 持久化失败回滚
        const priorityResult = await ctx.planManager.setPriorityPlan(p1.id);
        expect(priorityResult.success).toBe(false);
        expect(priorityResult.message).toContain('调度状态持久化失败');
        expect(ctx.engine.getPriorityPlanId()).toBeNull();

        // 3. resumeQueue 持久化失败向外抛错且回滚
        await expect(ctx.planManager.resumeQueue()).rejects.toThrow('磁盘只读，快照无法写入');
        expect(ctx.engine.getState().queuePaused).toBe(true);
      } finally {
        busy?.release();
        await ctx.cleanup();
      }
    });

    it.each(['方案记录保存失败', '队列快照写入失败'] as const)('排队任务移出在%s时事务回滚，恢复原队列位置与优先项', async stage => {
      const ctx = await createFixture();
      let busy: Awaited<ReturnType<typeof startBlockingTask>> | undefined;
      try {
        busy = await startBlockingTask(ctx);
        await ctx.planManager.pauseQueue();

        const p1 = ctx.makeRecord('p-roll-1', '任务 1');
        const p2 = ctx.makeRecord('p-roll-2', '任务 2');
        const p3 = ctx.makeRecord('p-roll-3', '任务 3');
        for (const record of [p1, p2, p3]) {
          await ctx.planManager.savePlan(record);
          await ctx.planManager.executePlan(record.id);
        }
        await ctx.planManager.setPriorityPlan(p2.id);
        expect(ctx.engine.getPriorityPlanId()).toBe(p2.id);
        expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);

        if (stage === '方案记录保存失败') {
          const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
          vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (record: any) => {
            if (record.id === p2.id && record.status === 'ready') throw new Error('EIO 模拟持久化失败');
            return originalSave(record);
          });
        } else {
          vi.spyOn(ctx.planManager, 'saveQueueState').mockRejectedValue(new Error('EIO: 快照写入失败'));
        }

        const cancelRes = await ctx.planManager.cancelPlan(p2.id);
        expect(cancelRes.success).toBe(false);
        expect(cancelRes.message).toContain('移出队列失败');

        expect((await ctx.planManager.getPlan(p2.id))?.status).toBe('queued');
        expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);
        expect(ctx.engine.isAccepted(p2.id)).toBe(true);
        expect(ctx.engine.getPriorityPlanId()).toBe(p2.id);
      } finally {
        busy?.release();
        await ctx.cleanup();
      }
    });

    it('移出补偿和快照都补写成功后，重启仍恢复原顺序与优先项', async () => {
      const ctx = await createFixture();
      const { engine, planManager: plans } = ctx;
      const ids = ['first', 'target', 'last'];
      const expected = { queuePaused: true, queuedIds: ids, priorityPlanId: 'target' };
      const disk = async () => JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, 'target.json'), 'utf8'));
      let restarted: ProcessingRuntime | undefined;
      try {
        await plans.pauseQueue();
        for (const id of ids) {
          await plans.savePlan(ctx.makeRecord(id, id));
          expect((await plans.executePlan(id)).success).toBe(true);
        }
        engine.initQueueState(true, 'target', ids);
        await plans.saveQueueState(expected);
        const snapshot = vi.spyOn(plans, 'saveQueueState').mockRejectedValue(new Error('快照不可写'));
        const save = PlanRecordStore.prototype.save;
        const record = vi.spyOn(PlanRecordStore.prototype, 'save').mockImplementation(function (this: PlanRecordStore, value) {
          if (value.id === 'target' && value.status === 'queued') return Promise.reject(new Error('排队记录不可写'));
          return save.call(this, value);
        });
        expect(await engine.cancelQueuedPlan('target')).toMatchObject({ success: false, message: expect.stringContaining('移出队列失败') });
        expect(await disk()).toMatchObject({ status: 'ready' });
        await expect(engine.retryPendingWrites()).rejects.toThrow('排队记录不可写');
        expect(engine.getState()).toMatchObject({ ...expected, storageError: expect.any(String) });
        record.mockRestore();
        await expect(engine.retryPendingWrites()).rejects.toThrow('快照不可写');
        expect(engine.getState().storageError).toBeTruthy();
        snapshot.mockRestore();
        await engine.retryPendingWrites();
        expect(engine.getState().storageError).toBeFalsy();
        expect(await disk()).toMatchObject({ status: 'queued' });
        expect(JSON.parse(await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8'))).toMatchObject(expected);
        await ctx.cleanup();
        restarted = new ProcessingRuntime({ config: new ConfigService(ctx.directory), registryDirectory: ctx.registry, startupPolicy: 'restore' });
        await restarted.startRestoredQueue();
        expect(restarted.engine.getState()).toMatchObject(expected);
        expect((await restarted.plans.details()).issues).toEqual([]);
        expect((await restarted.engine.cancelQueuedPlan('target')).success).toBe(true);
        expect(await disk()).toMatchObject({ status: 'ready' });
      } finally {
        if (restarted) await restarted.close();
        else await ctx.cleanup();
      }
    });

    it.each(['重试期间移出', '全部停止后重试'] as const)('%s，较早的排队补写不能恢复已撤回的任务', async mode => {
      const ctx = await createFixture();
      const { engine, planManager: plans } = ctx;
      const entered = deferred<void>(), proceed = deferred<void>();
      try {
        await plans.pauseQueue();
        await plans.savePlan(ctx.makeRecord('target', '目标'));
        await plans.executePlan('target');
        await plans.finishWrites();
        const save = PlanRecordStore.prototype.save;
        const record = vi.spyOn(PlanRecordStore.prototype, 'save').mockImplementation(function (this: PlanRecordStore, value) {
          if (value.status === 'queued') return Promise.reject(new Error('排队记录不可写'));
          return save.call(this, value);
        });
        const snapshot = vi.spyOn(plans, 'saveQueueState').mockRejectedValue(new Error('快照不可写'));
        expect((await engine.cancelQueuedPlan('target')).success).toBe(false);
        snapshot.mockRestore();
        record.mockRestore();
        if (mode === '重试期间移出') {
          vi.spyOn(PlanRecordStore.prototype, 'save').mockImplementation(async function (this: PlanRecordStore, value) {
            if (value.status === 'queued') { entered.resolve(); await proceed.promise; }
            return save.call(this, value);
          });
          const retry = engine.retryPendingWrites();
          await entered.promise;
          const removal = engine.cancelQueuedPlan('target');
          proceed.resolve();
          await retry;
          expect((await removal).success).toBe(true);
        } else {
          expect((await engine.cancelAll()).dequeuedCount).toBe(1);
          await engine.retryPendingWrites();
        }
        await plans.finishWrites();
        expect(engine.getState().queuedIds).toEqual([]);
        expect(engine.getState().storageError).toBeFalsy();
        expect(JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, 'target.json'), 'utf8')).status).toBe('ready');
        expect(JSON.parse(await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8')).queuedIds).toEqual([]);
      } finally {
        proceed.resolve();
        await ctx.cleanup();
      }
    });

    it('queue_state.json 写入失败时提交任务，回滚为 ready 且不丢失任务', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-submit-fail', '快照写入失败任务');
        await ctx.planManager.savePlan(planA);
        await ctx.planManager.pauseQueue();
        vi.spyOn(ctx.planManager, 'saveQueueState').mockRejectedValue(new Error('EIO: queue_state.json 写入失败'));

        const res = await ctx.planManager.executePlan(planA.id);
        expect(res.success).toBe(false);
        expect(res.message).toContain('队列快照持久化未完成');
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('ready');
        expect(ctx.engine.getState().queuedIds).not.toContain(planA.id);
        expect(ctx.engine.isAccepted(planA.id)).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it('重新导出入队失败后保留原成品路径和完成时间', async () => {
      const ctx = await createFixture();
      try {
        const task = await startBlockingTask(ctx);
        task.release();
        await vi.waitFor(() => expect(ctx.engine.getActivePlanId()).toBeNull());
        const saved = (await ctx.planManager.getPlan(task.id))!;
        expect(saved.status).toBe('completed');
        vi.spyOn(ctx.planManager, 'saveQueueState').mockRejectedValueOnce(new Error('快照不能写入'));
        expect((await ctx.planManager.executePlan(task.id)).success).toBe(false);
        const actual = JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, task.id + '.json'), 'utf8'));
        expect(actual).toMatchObject({ status: 'completed', outputPaths: saved.outputPaths, completedAt: saved.completedAt });
        expect(ctx.engine.isAccepted(task.id)).toBe(false);
      } finally { await ctx.cleanup(); }
    });

    it('queue_state.json 写入失败且方案记录补偿再次失败，引擎进入存储保护且修复后可恢复', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-comp-fail', '补偿失败测试方案');
        await ctx.planManager.savePlan(planA);
        await ctx.planManager.pauseQueue();

        vi.spyOn(ctx.planManager, 'saveQueueState').mockRejectedValue(new Error('EIO: 磁盘故障快照写入失败'));
        let failReadySave = true;
        const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
        vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (rec: any) => {
          if (failReadySave && rec.id === planA.id && rec.status === 'ready') {
            throw new Error('EIO: 磁盘故障补偿写回 ready 失败');
          }
          return originalSave(rec);
        });

        const submitResult = await ctx.planManager.executePlan(planA.id);
        expect(submitResult.success).toBe(false);
        expect(submitResult.message).toContain('存储保护');
        expect(ctx.engine.getState().storageError).toContain('补偿回滚方案记录为 ready 失败');
        expect(ctx.engine.getActivePlanId()).toBeNull();

        const priRes = await ctx.planManager.setPriorityPlan(planA.id);
        expect(priRes.success).toBe(false);
        expect(priRes.message).toContain('方案保存尚未恢复');

        failReadySave = false;
        await ctx.engine.retryPendingWrites();
        expect(ctx.engine.getState().storageError).toBeNull();
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('ready');
      } finally {
        await ctx.cleanup();
      }
    });
  });

  describe('停止导出、全部停止与待保存结果保护', () => {
    it('正在处理任务中断停止，临时切片物理删除（核验 ENOENT）并恢复为 ready', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-active', '正在执行的任务');
        await ctx.planManager.savePlan(planA);

        const { taskDirCreated } = mockAbortableTaskDir(ctx, { withTempSlice: true });

        void ctx.planManager.executePlan(planA.id);
        const allocatedDir = await taskDirCreated;
        expect(fs.existsSync(allocatedDir)).toBe(true);
        expect(ctx.engine.getActivePlanId()).toBe(planA.id);

        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(cancelResult.success).toBe(true);
        await expect(fs.promises.stat(allocatedDir)).rejects.toMatchObject({ code: 'ENOENT' });
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('ready');
        expect(ctx.engine.getActivePlanId()).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });

    it('素材准备/探测阶段触发停止：等待探测退出，方案安全恢复为 ready', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-probe-stop', '探测阶段停止任务');
        await ctx.planManager.savePlan(planA);

        const probeStarted = deferred<void>();
        const probeAbortDeferred = deferred<void>();
        (ctx.prober as any).probe = vi.fn().mockImplementation(async (_source: string, signal?: AbortSignal) => {
          probeStarted.resolve();
          signal?.addEventListener('abort', () => probeAbortDeferred.resolve(), { once: true });
          await probeAbortDeferred.promise;
          throw new Error('操作已取消');
        });

        void ctx.planManager.executePlan(planA.id);
        await probeStarted.promise;
        expect(ctx.engine.getActivePlanId()).toBe(planA.id);

        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(cancelResult.success).toBe(true);
        expect(ctx.engine.getActivePlanId()).toBeNull();
        const record = JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, planA.id + '.json'), 'utf8'));
        expect(record?.status).toBe('ready');
        expect(record?.error).toBeUndefined();
      } finally {
        await ctx.cleanup();
      }
    });

    it.each([true, false])('能力检查硬链接创建后停止，收尾一次并报告真实残留（短时间解锁=%s）', async temporary => {
      const ctx = await createFixture();
      const linked = deferred<string>(), release = deferred<void>();
      const link = fs.promises.link, unlink = fs.promises.unlink;
      let occupied = true, deletes = 0;
      const finish = vi.spyOn(ctx.maintenance, 'finishTask');
      vi.spyOn(fs.promises, 'link').mockImplementation(async (source, target) => {
        await link(source, target);
        if (path.basename(String(target)) === 'probe-link.bin') {
          linked.resolve(path.dirname(String(target)));
          await release.promise;
        }
      });
      vi.spyOn(fs.promises, 'unlink').mockImplementation(async file => {
        if (path.basename(String(file)).startsWith('probe')) {
          deletes++;
          if (occupied) {
            if (temporary) occupied = false;
            throw Object.assign(new Error('检查文件被占用'), { code: 'EBUSY' });
          }
        }
        await unlink(file);
      });
      try {
        const record = ctx.makeRecord('creating', '创建工作空间');
        await ctx.planManager.savePlan(record);
        await ctx.planManager.executePlan(record.id);
        const directory = await linked.promise;
        const cancel = ctx.planManager.cancelPlan(record.id);
        release.resolve();
        const result = await cancel;
        expect(result.success).toBe(temporary);
        expect(finish).toHaveBeenCalledTimes(1);
        expect((await ctx.planManager.getPlan(record.id))?.status).toBe(temporary ? 'ready' : 'failed');
        expect(deletes).toBe(temporary ? 3 : 4);
        if (!temporary) {
          expect(await fs.promises.readdir(directory)).toEqual(['probe-link.bin', 'probe.bin']);
          expect(result.message).toContain('重新导出');
          const root = path.dirname(directory);
          expect((await fs.promises.readdir(root)).some(name => name.startsWith('.vct-entry-'))).toBe(true);
          occupied = false;
          vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
          await ctx.maintenance.sweep();
        }
        await expect(fs.promises.lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally { release.resolve(); await ctx.cleanup(); }
    });

    it('取得导出根期间停止，不得继续创建任务目录', async () => {
      const ctx = await createFixture();
      const acquireHold = deferred<void>();
      try {
        const planA = ctx.makeRecord('plan-acquire-root-stop', '导出根准备阶段停止任务');
        await ctx.planManager.savePlan(planA);

        const entered = deferred<void>();
        const acquire = ctx.maintenance.acquireOutputRoot.bind(ctx.maintenance);
        vi.spyOn(ctx.maintenance, 'acquireOutputRoot').mockImplementation(async directory => {
          const release = await acquire(directory);
          entered.resolve();
          await acquireHold.promise;
          return release;
        });

        const createSpy = vi.spyOn(ctx.maintenance, 'create');
        void ctx.planManager.executePlan(planA.id);
        await entered.promise;
        expect(ctx.engine.getActivePlanId()).toBe(planA.id);

        const cancelPromise = ctx.planManager.cancelPlan(planA.id);
        acquireHold.resolve();

        expect((await cancelPromise).success).toBe(true);
        expect(createSpy).not.toHaveBeenCalled();
        expect(ctx.engine.getActivePlanId()).toBeNull();
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('ready');
      } finally {
        acquireHold.resolve();
        await ctx.cleanup();
      }
    });

    it('active 已赋值但生命周期 Promise 尚未创建时触发停止，验证竞态已消除', async () => {
      const ctx = await createFixture();
      const persistProcessingContinue = deferred<void>();
      try {
        const planA = ctx.makeRecord('plan-race-active', '竞态生命周期任务');
        await ctx.planManager.savePlan(planA);

        const persistProcessingStarted = deferred<void>();
        const originalPersist = (ctx.engine as any).persist.bind(ctx.engine);
        vi.spyOn(ctx.engine as any, 'persist').mockImplementation(async (record: any) => {
          if (record.id === planA.id && record.status === 'processing') {
            persistProcessingStarted.resolve();
            await persistProcessingContinue.promise;
          }
          return originalPersist(record);
        });

        void ctx.planManager.executePlan(planA.id);
        await persistProcessingStarted.promise;
        expect(ctx.engine.getActivePlanId()).toBe(planA.id);
        expect(ctx.engine.getCurrentRunId()).not.toBeNull();

        const cancelPromise = ctx.planManager.cancelPlan(planA.id);
        persistProcessingContinue.resolve();

        expect((await cancelPromise).success).toBe(true);
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('ready');
        expect(ctx.engine.getActivePlanId()).toBeNull();
      } finally {
        persistProcessingContinue.resolve();
        await ctx.cleanup();
      }
    });

    it('FFmpeg 尚未退出时禁止提前清理：严格等待执行链落地后才清理', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-wait-exit', '延迟退出任务');
        await ctx.planManager.savePlan(planA);

        let processExited = false;
        let sweepCalledBeforeExit = false;
        const { taskDirCreated } = mockAbortableTaskDir(ctx, { abortDelayMs: 60, onAbortComplete: () => { processExited = true; } });

        const originalSweep = ctx.maintenance.finishTask.bind(ctx.maintenance);
        vi.spyOn(ctx.maintenance, 'finishTask').mockImplementation(async (dir: string) => {
          if (!processExited) sweepCalledBeforeExit = true;
          return originalSweep(dir);
        });

        void ctx.planManager.executePlan(planA.id);
        await taskDirCreated;

        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(cancelResult.success).toBe(true);
        expect(sweepCalledBeforeExit).toBe(false);
        expect(processExited).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });

    it('临时资产物理清理失败时不得报告停止成功，记录 failed 并保留资产登记与诊断', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-clean-fail', '清理失败任务');
        await ctx.planManager.savePlan(planA);

        const { taskDirCreated } = mockAbortableTaskDir(ctx);
        vi.spyOn(ctx.maintenance, 'finishTask').mockResolvedValue(false);

        void ctx.planManager.executePlan(planA.id);
        await taskDirCreated;

        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(cancelResult.success).toBe(false);
        expect(cancelResult.message).toContain('临时文件清理未完成');

        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('failed');
        expect(record?.error).toContain('临时文件清理未完成');
        expect(ctx.engine.getActivePlanId()).toBeNull();
        expect(ctx.engine.getCurrentRunId()).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });

    it('停止 A 且清理失败但失败状态保存成功后，自动派发且仅执行一次排队中的 B，A 不重跑', async () => {
      const ctx = await createFixture();
      try {
        const { planA, planB, taskDirA, executed } = await startAbortableAWithQueuedB(ctx, { withTempSlice: true });
        // 写入未登记文件，触发真实物理清理失败并保留资产登记与诊断，不拦截后续任务的清理。
        await fs.promises.writeFile(path.join(taskDirA, 'unregistered.tmp'), '模拟无法清理的残留文件');

        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(cancelResult).toMatchObject({
          success: false,
          message: expect.stringContaining('临时文件清理未完成'),
        });

        await vi.waitFor(async () => expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('completed'));
        await vi.waitFor(() => expect(ctx.engine.getActivePlanId()).toBeNull());

        const recordA = await ctx.planManager.getPlan(planA.id);
        expect(recordA?.status).toBe('failed');
        expect(recordA?.error).toContain('临时文件清理未完成');
        expect(executed).toEqual([planA.title, planB.title]);
        expect(ctx.engine.getState().queuedIds).toEqual([]);
        await expect(fs.promises.stat(taskDirA)).resolves.toBeTruthy();
        const managedFiles = await fs.promises.readdir(path.dirname(taskDirA));
        expect(managedFiles.some(name => /^\.vct-entry-.*\.json$/.test(name))).toBe(true);
        expect(ctx.maintenance.issues.some(issue => issue.path === taskDirA)).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });

    it('队列已暂停时停止 A 且清理失败，不自动派发排队中的 B', async () => {
      const ctx = await createFixture();
      try {
        const { planA, planB, taskDirA, executed } = await startAbortableAWithQueuedB(ctx, { pauseBeforeB: true });
        vi.spyOn(ctx.maintenance, 'finishTask').mockImplementation(async dir => dir !== taskDirA);

        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(cancelResult).toMatchObject({
          success: false,
          message: expect.stringContaining('临时文件清理未完成'),
        });
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('failed');
        expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('queued');
        expect(ctx.engine.getState()).toMatchObject({ queuePaused: true, queuedIds: [planB.id], activePlanId: null });
        expect(executed).toEqual([planA.title]);
      } finally {
        await ctx.cleanup();
      }
    });

    it('全部停止时 A 清理失败记录 failed，排队中的 B 退回 ready 且不误派发', async () => {
      const ctx = await createFixture();
      try {
        const { planA, planB, taskDirA, executed } = await startAbortableAWithQueuedB(ctx);
        vi.spyOn(ctx.maintenance, 'finishTask').mockImplementation(async dir => dir !== taskDirA);

        const cancelAllResult = await ctx.planManager.cancelAllPlans();
        expect(cancelAllResult).toMatchObject({
          success: false,
          activeCancelled: false,
          dequeuedCount: 1,
          failedPlanIds: [planA.id],
        });
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('failed');
        expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('ready');
        expect(ctx.engine.getState()).toMatchObject({ queuedIds: [], activePlanId: null });
        expect(executed).toEqual([planA.title]);
      } finally {
        await ctx.cleanup();
      }
    });

    it('仍有其他使用者持有任务目录时不得物理清理或报告成功', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-release-fail', '释放失败任务');
        await ctx.planManager.savePlan(planA);

        const { taskDirCreated } = mockAbortableTaskDir(ctx);


        void ctx.planManager.executePlan(planA.id);
        const taskDir = await taskDirCreated;
        const release = await ctx.maintenance.pin(taskDir);
        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(fs.existsSync(taskDir)).toBe(true);
        release();
        expect(cancelResult.success).toBe(false);
        expect(cancelResult.message).toContain('临时文件清理未完成');
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('failed');
        expect(record?.error).toContain('临时文件清理未完成');
        expect(ctx.engine.getActivePlanId()).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });

    it('临时目录清理成功但 ready 写入失败，释放活动上下文、进入存储保护且支持重试恢复', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-ready-fail', 'ready写入失败任务');
        await ctx.planManager.savePlan(planA);

        const { taskDirCreated } = mockAbortableTaskDir(ctx);

        let failReadySave = true;
        const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
        vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (rec: any) => {
          if (failReadySave && rec.id === planA.id && rec.status === 'ready') {
            throw new Error('EIO: 磁盘损坏无法保存 ready');
          }
          return originalSave(rec);
        });

        void ctx.planManager.executePlan(planA.id);
        const taskDir = await taskDirCreated;
        expect(ctx.engine.getActivePlanId()).toBe(planA.id);

        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(cancelResult.success).toBe(false);
        expect(cancelResult.message).toContain('方案状态保存为 ready 失败');
        await expect(fs.promises.stat(taskDir)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(ctx.engine.getActivePlanId()).toBeNull();
        expect(ctx.engine.getCurrentRunId()).toBeNull();
        expect(ctx.engine.getState().storageError).not.toBeNull();
        expect((await ctx.planManager.getPlan(planA.id))?.status).not.toBe('failed');

        failReadySave = false;
        await ctx.engine.retryPendingWrites();
        expect(ctx.engine.getState().storageError).toBeNull();
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('ready');
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(['运行中', '已暂停'] as const)('临时目录清理失败且 failed 持久化失败时阻塞 B，重试保存成功后按队列状态（%s）派发且不重跑 A', async mode => {
      const ctx = await createFixture();
      try {
        const { planA, planB, executed } = await startAbortableAWithQueuedB(ctx, { pauseBeforeB: mode === '已暂停' });
        vi.spyOn(ctx.maintenance, 'finishTask').mockResolvedValue(false);

        let failFailedSave = true;
        const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
        vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (rec: any) => {
          if (failFailedSave && rec.id === planA.id && rec.status === 'failed') {
            throw new Error('EIO: 磁盘写入失败，无法保存 failed 记录');
          }
          return originalSave(rec);
        });

        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(cancelResult.success).toBe(false);
        expect(cancelResult.message).toContain('临时资产目录物理清理失败且方案状态保存失败');
        expect(ctx.engine.getState().storageError).toContain('临时资产目录物理清理失败且方案状态保存失败');
        expect(ctx.engine.getActivePlanId()).toBeNull();
        expect(ctx.engine.getCurrentRunId()).toBeNull();
        expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('queued');
        expect(executed).toEqual([planA.title]);

        failFailedSave = false;
        await ctx.engine.retryPendingWrites();
        expect(ctx.engine.getState().storageError).toBeNull();
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('failed');
        expect(record?.error).toContain('临时文件清理未完成。点击“重试剪辑”会重新导出');
        if (mode === '运行中') {
          await vi.waitFor(async () => expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('completed'));
          await vi.waitFor(() => expect(ctx.engine.getActivePlanId()).toBeNull());
          expect(executed).toEqual([planA.title, planB.title]);
          expect(ctx.engine.getState().queuedIds).toEqual([]);
        } else {
          expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('queued');
          expect(executed).toEqual([planA.title]);
          expect(ctx.engine.getState()).toMatchObject({ queuePaused: true, queuedIds: [planB.id], activePlanId: null });
        }
      } finally {
        await ctx.cleanup();
      }
    });

    it('停止旧任务后立即重新执行同一方案，验证旧回调不影响新任务', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-re-run', '重复执行任务');
        await ctx.planManager.savePlan(planA);

        let runCount = 0;
        const firstRunStarted = deferred<void>();
        const firstRunFinish = deferred<void>();
        const secondRunFinish = deferred<void>();
        vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation(() => ({
          ffprobePath: 'ffprobe',
          executeSnapshot: async () => {
            runCount++;
            if (runCount === 1) {
              firstRunStarted.resolve();
              await firstRunFinish.promise;
              return { success: false, error: 'canceled' };
            }
            secondRunFinish.resolve();
            return { success: true, outputPath: path.join(ctx.directory, 'plan-re-run.mp4') };
          },
        }));

        void ctx.planManager.executePlan(planA.id);
        await firstRunStarted.promise;

        const cancelPromise = ctx.planManager.cancelPlan(planA.id);
        firstRunFinish.resolve();
        expect((await cancelPromise).success).toBe(true);
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('ready');

        void ctx.planManager.executePlan(planA.id);
        await secondRunFinish.promise;
        await vi.waitFor(async () => expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('completed'));
        expect(runCount).toBe(2);
      } finally {
        await ctx.cleanup();
      }
    });

    it('全局全部停止排它屏障：中止活动任务，清空排队与优先，更新快照', async () => {
      const ctx = await createFixture();
      try {
        const pActive = ctx.makeRecord('p-active', '运行中任务');
        const pQueued = ctx.makeRecord('p-queued', '排队中任务');
        await ctx.planManager.savePlan(pActive);
        await ctx.planManager.savePlan(pQueued);

        const { taskDirCreated } = mockAbortableTaskDir(ctx);

        void ctx.planManager.executePlan(pActive.id);
        await taskDirCreated;
        await ctx.planManager.executePlan(pQueued.id);
        expect((await ctx.planManager.getPlan(pQueued.id))?.status).toBe('queued');

        const cancelAllResult = await ctx.planManager.cancelAllPlans();
        expect(cancelAllResult).toMatchObject({ success: true, activeCancelled: true, dequeuedCount: 1 });
        expect(ctx.engine.getActivePlanId()).toBeNull();
        expect(ctx.engine.getState().queuedIds).toEqual([]);
        expect(ctx.engine.getPriorityPlanId()).toBeNull();
        expect((await ctx.planManager.getPlan(pActive.id))?.status).toBe('ready');
        expect((await ctx.planManager.getPlan(pQueued.id))?.status).toBe('ready');

        const queueState = JSON.parse(await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8'));
        expect(queueState).toMatchObject({ queuedIds: [], priorityPlanId: null });
      } finally {
        await ctx.cleanup();
      }
    });

    it('全部停止屏障期间拒绝新任务提交与优先设置', async () => {
      const ctx = await createFixture();
      try {
        const p1 = ctx.makeRecord('p-barrier-1', '长任务');
        const p2 = ctx.makeRecord('p-barrier-2', '试图在停止期间提交的任务');
        await ctx.planManager.savePlan(p1);
        await ctx.planManager.savePlan(p2);

        const { taskDirCreated } = mockAbortableTaskDir(ctx, { abortDelayMs: 60 });

        void ctx.planManager.executePlan(p1.id);
        await taskDirCreated;

        const cancelPromise = ctx.planManager.cancelAllPlans();
        const submitResult = await ctx.planManager.executePlan(p2.id);
        expect(submitResult.success).toBe(false);
        expect(submitResult.message).toContain('当前正在执行全部停止，未接受新任务');

        const priorityResult = await ctx.planManager.setPriorityPlan(p2.id);
        expect(priorityResult.success).toBe(false);
        expect(priorityResult.message).toContain('当前正在执行全部停止');

        await cancelPromise;
      } finally {
        await ctx.cleanup();
      }
    });

    it('全部停止等待已进入引擎提交链的方案落盘并移出队列', async () => {
      const ctx = await createFixture();
      const record = ctx.makeRecord('entered-engine', '已交给引擎');
      const entered = deferred<void>(), release = deferred<void>();
      const save = (ctx.planManager as any).persist.bind(ctx.planManager);
      const probe = vi.spyOn(ctx.prober, 'probe');
      try {
        await ctx.planManager.savePlan(record);
        ctx.engine.setPlanSaver(async value => {
          if (value.id === record.id && value.status === 'queued') {
            entered.resolve();
            await release.promise;
          }
          return save(value);
        });
        const submitting = ctx.planManager.executePlan(record.id);
        await entered.promise;
        const stop = ctx.planManager.cancelAllPlans();
        release.resolve();
        expect(await submitting).toMatchObject({ success: true });
        expect(await stop).toMatchObject({ success: true, activeCancelled: false, dequeuedCount: 1 });
        expect(probe).not.toHaveBeenCalled();
        const saved = JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, record.id + '.json'), 'utf8'));
        expect(saved.status).toBe('ready');
      } finally {
        release.resolve();
        await ctx.cleanup();
      }
    });

    it.each(['resume', 'priority'] as const)('出队快照落盘前全部停止（%s）', async mode => {
      const ctx = await createFixture();
      const entered = deferred<void>(), release = deferred<void>();
      const probe = vi.spyOn(ctx.prober, 'probe').mockRejectedValue(new Error('此时不应探测素材'));
      const record = ctx.makeRecord('leaving-queue', '刚出队');
      try {
        await ctx.planManager.savePlan(record);
        await ctx.planManager.pauseQueue();
        await ctx.planManager.executePlan(record.id);
        let intercepted = false;
        ctx.engine.setQueueStateSaver(async state => {
          if (!intercepted && state.queuedIds.length === 0) {
            intercepted = true;
            entered.resolve();
            await release.promise;
          }
          await ctx.planManager.saveQueueState(state);
        });
        const dispatch = mode === 'resume' ? ctx.planManager.resumeQueue() : ctx.planManager.setPriorityPlan(record.id);
        await entered.promise;
        expect(probe).not.toHaveBeenCalled();
        const first = ctx.planManager.cancelAllPlans(), second = ctx.planManager.cancelAllPlans();
        const awaitingStop = Symbol();
        const beforeRelease = await Promise.race([first, new Promise(resolve => setTimeout(() => resolve(awaitingStop), 100))]);
        release.resolve();
        await dispatch;
        const result = await first;
        expect(beforeRelease).toBe(awaitingStop);
        expect(await second).toEqual(result);
        expect(result).toMatchObject({ success: true, activeCancelled: true, dequeuedCount: 0 });
        expect(probe).not.toHaveBeenCalled();
        expect(JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, record.id + '.json'), 'utf8')).status).toBe('ready');
        expect(ctx.engine.getState()).toMatchObject({ activePlanId: null, queuedIds: [], priorityPlanId: null });
        expect(JSON.parse(await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8'))).toMatchObject({
          queuedIds: [], queuePaused: mode === 'priority', priorityPlanId: null,
        });
      } finally {
        release.resolve();
        await ctx.cleanup();
      }
    });

    it('全部停止时某个排队任务持久化失败：返回部分成功结果且不丢弃失败任务', async () => {
      const ctx = await createFixture();
      try {
        const p1 = ctx.makeRecord('plan-s1', '排队任务 1');
        const p2 = ctx.makeRecord('plan-s2', '排队任务 2');
        const p3 = ctx.makeRecord('plan-s3', '排队任务 3');
        await ctx.planManager.pauseQueue();
        for (const record of [p1, p2, p3]) {
          await ctx.planManager.savePlan(record);
          await ctx.planManager.executePlan(record.id);
        }

        const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
        vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (record: any) => {
          if (record.id === p2.id && record.status === 'ready') throw new Error('EIO: 磁盘写入失败');
          return originalSave(record);
        });

        const result = await ctx.planManager.cancelAllPlans();
        expect(result.success).toBe(false);
        expect(result.dequeuedCount).toBe(2);
        expect(result.failedPlanIds).toContain(p2.id);
        expect(ctx.engine.getState().queuedIds).toContain(p2.id);
        expect(ctx.engine.isAccepted(p2.id)).toBe(true);
        expect((await ctx.planManager.getPlan(p1.id))?.status).toBe('ready');
        expect((await ctx.planManager.getPlan(p3.id))?.status).toBe('ready');
      } finally {
        await ctx.cleanup();
      }
    });

    it('全部停止时快照写入失败：返回部分失败并在重试后恢复快照', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-all-p1', '任务 1');
        const planB = ctx.makeRecord('plan-all-p2', '任务 2');
        await ctx.planManager.savePlan(planA);
        await ctx.planManager.savePlan(planB);
        await ctx.planManager.pauseQueue();
        await ctx.planManager.executePlan(planA.id);
        await ctx.planManager.executePlan(planB.id);

        const queueFile = path.join(ctx.directory, 'queue_state.json');
        const readState = async () => JSON.parse(await fs.promises.readFile(queueFile, 'utf8'));
        expect(await readState()).toMatchObject({ queuePaused: true, queuedIds: [planA.id, planB.id] });
        const probe = vi.spyOn(ctx.prober, 'probe');
        let diskFailed = true;
        const originalSaveState = ctx.planManager.saveQueueState.bind(ctx.planManager);
        vi.spyOn(ctx.planManager, 'saveQueueState').mockImplementation(async (state: any) => {
          if (diskFailed && state.queuedIds.length === 0) throw new Error('EIO: 磁盘故障导致快照写入失败');
          return originalSaveState(state);
        });

        const result = await ctx.planManager.cancelAllPlans();
        expect(result.success).toBe(false);
        expect(result.failedPlanIds).toContain('queue_state');
        expect(result.errors?.some(e => e.includes('快照写入失败'))).toBe(true);
        expect(ctx.engine.getState().storageError).toContain('快照写入失败');
        for (const id of [planA.id, planB.id]) {
          expect(JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, id + '.json'), 'utf8')).status).toBe('ready');
        }
        expect(await readState()).toMatchObject({ queuedIds: [planA.id, planB.id] });
        await expect(ctx.engine.retryPendingWrites()).rejects.toThrow('EIO');
        expect(ctx.engine.getState().storageError).toBeTruthy();

        diskFailed = false;
        await ctx.engine.retryPendingWrites();
        expect(await readState()).toMatchObject({ queuedIds: [], priorityPlanId: null, queuePaused: true });
        expect(ctx.engine.getState().storageError).toBeNull();
        expect(probe).not.toHaveBeenCalled();
      } finally {
        await ctx.cleanup();
      }
    });

    it.each([
      ['completed', 'single', false], ['completed', 'all', false],
      ['failed', 'single', false], ['failed', 'all', false], ['failed', 'all', true],
    ] as const)('保存 %s 时收到 %s 停止，保护已发布成品（保存故障=%s）', async (status, stop, saveFault) => {
      const f = await createPublishFixture();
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
      } finally {
        release.resolve();
        await f.close();
        await plans.finishWrites();
      }
    });

    it.each([true, false])('全部停止等正在进行的重试结束后报告导出结果（重试成功=%s）', async retrySucceeds => {
      const f = await createPublishFixture();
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
      } finally {
        releaseRetry.resolve();
        await f.close();
        await plans.finishWrites();
      }
    });

    it('真实队列在发布后取消仍保存完整产物路径，重复清理已删除任务目录成功', async () => {
      const f = await createPublishFixture(), entered = deferred<void>();
      let cancellation: ReturnType<MediaCuttingEngine['cancelActivePlan']> | undefined;
      const link = fs.promises.link.bind(fs.promises);
      vi.spyOn(fs.promises, 'link').mockImplementation(async (source, target) => {
        await link(source, target);
        if (!String(target).includes('probe-link')) {
          cancellation = f.engine.cancelActivePlan(f.record.id);
          entered.resolve();
        }
      });
      try {
        await f.engine.submitPlan(f.record, f.prober);
        await entered.promise;
        expect((await cancellation!).success).toBe(true);
        const saved = f.saved.at(-1)!;
        expect(saved.status).toBe('ready');
        expect(saved.outputPaths).toHaveLength(1);
        expect(fs.existsSync(saved.outputPaths![0])).toBe(true);
      } finally {
        await f.close();
      }
    });
  });

  describe('应用重启与队列快照一致性恢复', () => {
    it('应用重启与持久化恢复：原 queued 保持 queued，原 processing 恢复为 failed，暂停与优先准确还原', async () => {
      const ctx = await createFixture();
      try {
        const pQueued = ctx.makeRecord('p-q', '排队任务');
        const pProc = ctx.makeRecord('p-proc', '崩溃前处理中的任务');
        await ctx.planManager.savePlan(pQueued);
        await ctx.planManager.savePlan(pProc);

        await fs.promises.writeFile(path.join(ctx.plansDir, `${pQueued.id}.json`), JSON.stringify({ ...pQueued, status: 'queued' }));
        await fs.promises.writeFile(path.join(ctx.plansDir, `${pProc.id}.json`), JSON.stringify({ ...pProc, status: 'processing' }));
        await fs.promises.writeFile(
          path.join(ctx.directory, 'queue_state.json'),
          JSON.stringify({ version: 1, queuePaused: true, queuedIds: [pQueued.id], priorityPlanId: pQueued.id }),
        );

        const restartedEngine = new MediaCuttingEngine(undefined, undefined, undefined, ctx.maintenance);
        const restartedManager = new PlanManager(ctx.directory, restartedEngine, ctx.prober);
        await restartedManager.ready;

        expect((await restartedManager.getPlan(pQueued.id))?.status).toBe('queued');
        expect((await restartedManager.getPlan(pProc.id))?.status).toBe('failed');
        expect(restartedEngine.getState()).toMatchObject({ queuePaused: true, priorityPlanId: pQueued.id, queuedIds: [pQueued.id] });

        const next = ctx.makeRecord('new-after-restart', '重启后提交');
        await restartedManager.savePlan(next);
        expect(await restartedManager.executePlan(next.id)).toMatchObject({ success: true, queued: true });
        expect(restartedEngine.getActivePlanId()).toBeNull();
        expect(restartedEngine.getPriorityPlanId()).toBe(pQueued.id);

        await restartedEngine.shutdown();
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(['一致', '磁盘多出方案', '快照多出方案', '快照缺失', '快照损坏', '写入暂停快照失败'] as const)('桌面重启后核对方案与快照（%s）', async kind => {
      const ctx = await createFixture();
      const a = ctx.makeRecord('restart-a', 'A');
      const b = ctx.makeRecord('restart-b', 'B');
      const save = (record: PlanRecord, status: PlanRecord['status']) =>
        fs.promises.writeFile(path.join(ctx.plansDir, record.id + '.json'), JSON.stringify({ ...record, status }));
      const file = path.join(ctx.directory, 'queue_state.json');
      const readState = async () => JSON.parse(await fs.promises.readFile(file, 'utf8'));
      const output = path.join(ctx.directory, 'output.mp4');
      const runs = vi.fn(async () => ({ success: true, outputPath: output, outputPaths: [output] }));
      const runtimes: ProcessingRuntime[] = [];
      const createRuntime = () => {
        const runtime = new ProcessingRuntime({ config: new ConfigService(ctx.directory), registryDirectory: ctx.registry, startupPolicy: 'restore' });
        runtimes.push(runtime);
        vi.spyOn(runtime.indexes.prober, 'probe').mockImplementation(ctx.prober.probe.bind(ctx.prober));
        vi.spyOn(runtime.engine as any, 'executionSnapshot').mockReturnValue({ executeSnapshot: runs });
        return runtime;
      };
      try {
        await save(a, kind === '一致' ? 'queued' : 'ready');
        await save(b, kind === '快照多出方案' ? 'ready' : 'queued');
        if (kind === '快照缺失') {
          await fs.promises.unlink(file).catch(() => {});
        } else if (kind === '快照损坏') {
          await fs.promises.writeFile(file, '{ corrupted json content ... !@#$');
        } else {
          const queuedIds = kind === '一致' ? [b.id, a.id] : kind === '快照多出方案' ? [b.id] : [];
          await fs.promises.writeFile(file, JSON.stringify({ version: 1, queuePaused: false, priorityPlanId: null, queuedIds }));
        }
        const first = createRuntime();
        const sequence: string[] = [];
        first.engine.setStatusListener(event => { if (event.status === 'processing') sequence.push(event.planId); });
        const saver = first.plans.saveQueueState.bind(first.plans);
        const spy = vi.spyOn(first.plans, 'saveQueueState');
        if (kind === '写入暂停快照失败') spy.mockRejectedValue(new Error('快照写入失败'));
        await first.startRestoredQueue();
        await first.startRestoredQueue();
        if (kind === '一致') {
          await vi.waitFor(() => expect(first.engine.getActivePlanId()).toBeNull());
          expect(sequence).toEqual([b.id, a.id]);
          expect(runs).toHaveBeenCalledTimes(2);
        } else {
          const expectedIds = kind === '快照多出方案' ? [] : [b.id];
          expect(runs).not.toHaveBeenCalled();
          expect(first.engine.getState()).toMatchObject({ queuePaused: true, queuedIds: expectedIds, priorityPlanId: null });
          expect((await first.plans.details()).issues.join('')).toContain('已暂停队列');
          if (kind === '写入暂停快照失败') {
            expect(first.engine.getState().storageError).toContain('快照写入失败');
            spy.mockImplementation(saver);
            await first.engine.retryPendingWrites();
            expect(first.engine.getState().storageError).toBeNull();
          }
          expect(await readState()).toMatchObject({ queuePaused: true, queuedIds: expectedIds, priorityPlanId: null });
          await first.close();
          const restarted = createRuntime();
          await restarted.startRestoredQueue();
          expect(restarted.engine.isQueuePaused()).toBe(true);
          expect(runs).not.toHaveBeenCalled();
          if (expectedIds.length) {
            expect((await restarted.plans.getPlan(b.id))?.status).toBe('queued');
            await restarted.plans.resumeQueue();
            await vi.waitFor(() => expect(runs).toHaveBeenCalledTimes(1));
            await vi.waitFor(() => expect(restarted.engine.getActivePlanId()).toBeNull());
          } else {
            expect((await restarted.plans.getPlan(b.id))?.status).toBe('ready');
          }
        }
      } finally {
        await Promise.all(runtimes.map(runtime => runtime.close()));
        await ctx.cleanup();
      }
    });
  });

  describe('批量控制、并发提交与素材修改防覆盖', () => {
    it.each(['单项', '批量'] as const)('%s提交检查素材时保存新设置，旧请求不能覆盖编辑', async mode => {
      const ctx = await createFixture();
      const { planManager: plans, source } = ctx;
      const entered = deferred<void>(), proceed = deferred<void>();
      try {
        const files = new FileAccessRegistry();
        const editor = new BatchCompressionService(new ConfigService(ctx.directory), plans, files);
        await files.authorize(source);
        await plans.pauseQueue();
        const request = { id: 'edited', sourcePath: source, title: '原方案', compress: { enabled: true, preset: 'balanced' as const }, stripOriginalCover: true };
        const old = await editor.save(request);
        await editor.save({ ...request, id: 'next', title: '后续方案' });
        const access = fs.promises.access.bind(fs.promises);
        vi.spyOn(fs.promises, 'access').mockImplementation(async (file, flag) => {
          if (file === old.sourcePath) { entered.resolve(); await proceed.promise; }
          return access(file, flag);
        });
        const submitting = mode === '单项' ? plans.executePlan(old.id)
          : plans.applyBatch({ ids: [old.id, 'next'], filter: 'ready', generation: plans.beginBatch(), action: 'execute' });
        await entered.promise;
        const edited = await editor.save({ ...request, title: '新方案', expectedUpdatedAt: old.updatedAt, compress: { enabled: true, preset: 'high_quality' } });
        proceed.resolve();
        const result = await submitting;
        if ('items' in result) expect(result.items).toEqual([
          { id: old.id, outcome: 'skipped', reason: expect.stringContaining('方案已更新') }, { id: 'next', outcome: 'success' },
        ]);
        else expect(result).toMatchObject({ success: false, message: expect.stringContaining('方案已更新') });
        const queue = mode === '单项' ? [] : ['next'];
        expect(ctx.engine.getState().queuedIds).toEqual(queue);
        const disk = () => fs.promises.readFile(path.join(ctx.plansDir, old.id + '.json'), 'utf8').then(JSON.parse);
        expect(await disk()).toMatchObject({ title: '新方案', status: 'ready', compress: edited.compress });
        expect((await plans.executePlan(old.id)).success).toBe(true);
        expect(ctx.engine.getState().queuedIds).toEqual([...queue, old.id]);
        await expect(editor.save({ ...request, expectedUpdatedAt: (await plans.getPlan(old.id))!.updatedAt })).rejects.toThrow(/排队/);
        expect(await disk()).toMatchObject({ title: '新方案', status: 'queued', compress: edited.compress });
      } finally {
        proceed.resolve();
        await ctx.cleanup();
      }
    });

    it('压缩设置相同时，刷新磁盘记录与再次保存都允许原请求继续入队', async () => {
      const ctx = await createFixture();
      const { planManager: plans, source } = ctx;
      const entered = deferred<void>(), proceed = deferred<void>();
      try {
        const files = new FileAccessRegistry();
        const editor = new BatchCompressionService(new ConfigService(ctx.directory), plans, files);
        await files.authorize(source);
        await plans.pauseQueue();
        const request = {
          id: 'same', sourcePath: source, title: '相同设置', stripOriginalCover: true,
          compress: { enabled: true, preset: 'balanced' as const, crf: undefined },
        };
        const saved = await editor.save(request);
        const access = fs.promises.access.bind(fs.promises);
        vi.spyOn(fs.promises, 'access').mockImplementation(async (file, flag) => {
          if (file === source) { entered.resolve(); await proceed.promise; }
          return access(file, flag);
        });
        const submitting = plans.executePlan(saved.id);
        await entered.promise;
        await plans.refreshPlans();
        await editor.save({ ...request, expectedUpdatedAt: saved.updatedAt, compress: { preset: 'balanced', enabled: true } });
        proceed.resolve();
        expect(await submitting).toMatchObject({ success: true, queued: true });
        expect(ctx.engine.getState().queuedIds).toEqual([saved.id]);
      } finally {
        proceed.resolve();
        await ctx.cleanup();
      }
    });

    it('派发中的一项继续运行，其余四项撤回；删除复核筛选并保留媒体文件', async () => {
      const ctx = await createFixture();
      const entered = deferred<void>(), finish = deferred<void>();
      const ids = ['pick-a', 'pick-b', 'pick-c', 'pick-d', 'pick-e'];
      vi.spyOn(ctx.prober, 'probe').mockImplementation(async () => {
        entered.resolve(); await finish.promise; throw new Error('结束模拟处理');
      });
      try {
        await ctx.planManager.pauseQueue();
        for (const id of ids) {
          await ctx.planManager.savePlan(ctx.makeRecord(id, id));
          await ctx.planManager.executePlan(id);
        }
        await ctx.planManager.resumeQueue();
        await entered.promise;
        const req = { ids, filter: 'all', generation: 0 } as const;
        const withdrawn = await ctx.planManager.applyBatch({ ...req, action: 'dequeue' });
        expect(withdrawn.items.map(item => item.outcome)).toEqual(['skipped', 'success', 'success', 'success', 'success']);
        expect(ctx.engine.getActivePlanId()).toBe(ids[0]);
        const stale = await ctx.planManager.applyBatch({ ...req, filter: 'queued', action: 'delete' });
        expect(stale.items.every(item => item.outcome === 'skipped')).toBe(true);
        const output = path.join(ctx.directory, 'pick-b.mp4');
        await fs.promises.writeFile(output, '已有成片');
        const deleted = await ctx.planManager.applyBatch({ ...req, action: 'delete' });
        expect(deleted.items.map(item => item.outcome)).toEqual(['skipped', 'success', 'success', 'success', 'success']);
        expect((await ctx.planManager.listPlans()).map(p => p.id)).toEqual([ids[0]]);
        expect(await fs.promises.readFile(output, 'utf8')).toBe('已有成片');
        expect(await fs.promises.readFile(ctx.source, 'utf8')).toBe('视频源测试内容');
      } finally {
        finish.resolve();
        await ctx.cleanup();
      }
    });

    it.each([false, true])('删除记录失败恢复队列顺序和优先项，恢复写盘失败=%s', async failRestore => {
      const ctx = await createFixture();
      const ids = ['queue-a', 'queue-b', 'queue-c'];
      try {
        await ctx.planManager.pauseQueue();
        for (const id of ids) {
          await ctx.planManager.savePlan(ctx.makeRecord(id, id));
          await ctx.planManager.executePlan(id);
        }
        ctx.engine.initQueueState(true, ids[1], ids);
        const remove = vi.spyOn(PlanRecordStore.prototype, 'delete').mockRejectedValue(new Error('记录写盘失败'));
        ctx.engine.setQueueStateSaver(async state => {
          if (failRestore && state.priorityPlanId === ids[1]) throw new Error('恢复写盘失败');
          await ctx.planManager.saveQueueState(state);
        });
        const results = await ctx.planManager.applyBatch({ ids: failRestore ? ids.slice(1) : [ids[1]], filter: 'queued', action: 'delete', generation: 0 });
        expect(results.items[0]).toMatchObject({ outcome: 'failed', reason: expect.stringContaining('记录写盘失败') });
        expect(remove).toHaveBeenCalledTimes(1);
        expect(ctx.engine.getState()).toMatchObject({ queuedIds: ids, priorityPlanId: ids[1], activePlanId: null });
        if (failRestore) {
          expect(results.items[1].outcome).toBe('skipped');
          expect(ctx.engine.storageIssue).toContain('恢复写盘失败');
          await expect(ctx.engine.resumeQueue()).rejects.toThrow();
          ctx.engine.setQueueStateSaver(state => ctx.planManager.saveQueueState(state));
          await ctx.engine.retryPendingWrites();
        }
        expect(JSON.parse(await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8'))).toMatchObject({ queuedIds: ids, priorityPlanId: ids[1] });
      } finally {
        await ctx.cleanup();
      }
    });

    it.each([true, false])('跨请求提交 10001 个 ID，批间停止=%s', async stop => {
      const ctx = await createFixture();
      try {
        const ids = Array.from({ length: 10001 }, (_, n) => 'record-' + n);
        const last = ctx.makeRecord(ids[10000], '最后一条');
        await ctx.planManager.savePlan(last);
        await ctx.planManager.pauseQueue();
        const sizes: number[] = [];
        const items = await submitPlanBatches({ ids, generation: ctx.planManager.beginBatch(), filter: 'all', action: 'execute' }, async request => {
          sizes.push(request.ids.length);
          const result = await ctx.planManager.applyBatch(request);
          if (stop && sizes.length === 1) await ctx.planManager.cancelAllPlans();
          return result;
        });
        expect(sizes).toEqual([10000, 1]);
        expect(items.map(item => item.id)).toEqual(ids);
        expect(items[10000].outcome).toBe(stop ? 'skipped' : 'success');
        if (stop) {
          expect(ctx.engine.getState().queuedIds).toEqual([]);
          expect((await ctx.planManager.applyBatch({ ids: [last.id], filter: 'all', action: 'execute', generation: ctx.planManager.beginBatch() })).items[0].outcome).toBe('success');
        }
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(['selected', 'all'] as const)('全部停止后旧批次不能提交仍在检查的方案（%s）', async mode => {
      const ctx = await createFixture();
      const started = deferred<void>(), checking = deferred<void>(), release = deferred<void>();
      const a = ctx.makeRecord('batch-a', '已执行');
      const sourceB = path.join(ctx.directory, 'other.mp4');
      await fs.promises.writeFile(sourceB, '第二份素材');
      const b = { ...ctx.makeRecord('batch-b', '仍在检查'), sourcePath: sourceB, sourceIdentity: await mediaTools.fileIdentityAsync(sourceB) };
      const readAccess = fs.promises.access.bind(fs.promises);
      vi.spyOn(fs.promises, 'access').mockImplementation(async (file, flags) => {
        if (file === sourceB) { checking.resolve(); await release.promise; }
        await readAccess(file, flags);
      });
      const probe = vi.spyOn(ctx.prober, 'probe').mockImplementation(async (file, signal) => {
        if (file === a.sourcePath) {
          started.resolve();
          if (!signal?.aborted) await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
          throw new Error('已停止');
        }
        throw new Error('验证重新提交');
      });
      try {
        await ctx.planManager.savePlan(b);
        await new Promise(resolve => setTimeout(resolve, 5));
        await ctx.planManager.savePlan(a);
        const batch = mode === 'selected'
          ? ctx.planManager.applyBatch({ action: 'execute', ids: [a.id, b.id], filter: 'all', generation: ctx.planManager.beginBatch() })
          : ctx.planManager.batchExecute();
        await Promise.all([started.promise, checking.promise]);
        expect(await ctx.planManager.cancelAllPlans()).toMatchObject({ success: true, activeCancelled: true });
        release.resolve();
        expect(await batch).toMatchObject(mode === 'selected'
          ? { items: [{ id: a.id, outcome: 'success' }, { id: b.id, outcome: 'skipped', reason: expect.stringContaining('停止') }] }
          : { total: 2, queued: 1, errors: [expect.stringContaining('停止')] });
        expect(JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, b.id + '.json'), 'utf8')).status).toBe('ready');
        expect(probe.mock.calls.map(([file]) => file)).toEqual([a.sourcePath]);
        expect(ctx.engine.getState().queuedIds).toEqual([]);
        expect(await ctx.planManager.executePlan(b.id)).toMatchObject({ success: true });
        await vi.waitFor(() => expect(probe.mock.calls.map(([file]) => file)).toEqual([a.sourcePath, b.sourcePath]));
      } finally {
        release.resolve();
        await ctx.cleanup();
      }
    });
  });
});
