import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CacheMaintenanceService } from '../src/main/services/CacheMaintenanceService';
import { MediaCuttingEngine } from '../src/main/services/MediaCuttingEngine';
import { PlanManager } from '../src/main/services/PlanManager';
import { PlanRecordStore } from '../src/main/services/PlanRecordStore';
import { submitPlanBatches } from '../src/shared/planBatch';
import { RetentionDraft } from '../src/shared/RetentionDraft';
import { fileIdentityAsync } from '../src/main/services/MediaTools';
import type { KeyframeProber } from '../src/main/services/KeyframeProber';
import type { PlanRecord } from '../src/shared/types';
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

async function createFixture() {
  const base = path.resolve('../videoCutTool_tmp/execution-control-tests');
  const directory = await caseDirectory(base, 'case-');
  const slices = path.join(directory, 'cut/videoCutTool_tmp/slices');
  const registry = path.join(directory, 'registry');
  const plansDir = path.join(directory, 'plans');
  await fs.promises.mkdir(plansDir, { recursive: true });

  const maintenance = new CacheMaintenanceService(registry);
  // 此组调度测试替换执行器，由夹具显式准备其模拟任务根。
  await maintenance.registerRoot(path.join(slices, 'managed'));
  const engine = new MediaCuttingEngine(undefined, undefined, undefined, maintenance);

  const source = path.join(directory, 'source.mp4');
  await fs.promises.writeFile(source, '视频源测试内容');
  const identity = await fileIdentityAsync(source);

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

afterEach(() => {
  vi.restoreAllMocks();
});

describe('任务执行停止、队列暂停与手动优先调度 (ExecutionControl)', () => {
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
    } finally { if (restarted) await restarted.close(); else await ctx.cleanup(); }
  });
  it.each(['单项', '批量'])('%s提交检查素材时保存新设置，旧请求不能覆盖编辑', async mode => {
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
    } finally { proceed.resolve(); await ctx.cleanup(); }
  });

  it.each(['重试期间移出', '全部停止后重试'])('%s，较早的排队补写不能恢复已撤回的任务', async mode => {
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
    } finally { proceed.resolve(); await ctx.cleanup(); }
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
      const request = { id: 'same', sourcePath: source, title: '相同设置', stripOriginalCover: true,
        compress: { enabled: true, preset: 'balanced' as const, crf: undefined } };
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
    } finally { proceed.resolve(); await ctx.cleanup(); }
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
    } finally { finish.resolve(); await ctx.cleanup(); }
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
    } finally { await ctx.cleanup(); }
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
    } finally { await ctx.cleanup(); }
  });
  it.each(['resume', 'priority'])('出队快照落盘前全部停止（%s）', async mode => {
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
      const saved = JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, record.id + '.json'), 'utf8'));
      expect(saved.status).toBe('ready');
      expect(ctx.engine.getState()).toMatchObject({ activePlanId: null, queuedIds: [], priorityPlanId: null });
      const snapshot = JSON.parse(await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8'));
      expect(snapshot).toMatchObject({ queuedIds: [], queuePaused: mode === 'priority', priorityPlanId: null });
    } finally { release.resolve(); await ctx.cleanup(); }
  });

  it.each(['selected', 'all'])('全部停止后旧批次不能提交仍在检查的方案（%s）', async mode => {
    const ctx = await createFixture();
    const started = deferred<void>(), checking = deferred<void>(), release = deferred<void>();
    const a = ctx.makeRecord('batch-a', '已执行');
    const sourceB = path.join(ctx.directory, 'other.mp4');
    await fs.promises.writeFile(sourceB, '第二份素材');
    const b = { ...ctx.makeRecord('batch-b', '仍在检查'), sourcePath: sourceB, sourceIdentity: await fileIdentityAsync(sourceB) };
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
      const batch = mode === 'selected' ? ctx.planManager.applyBatch({ action: 'execute', ids: [a.id, b.id], filter: 'all', generation: ctx.planManager.beginBatch() }) : ctx.planManager.batchExecute();
      await Promise.all([started.promise, checking.promise]);
      expect(await ctx.planManager.cancelAllPlans()).toMatchObject({ success: true, activeCancelled: true });
      release.resolve();
      expect(await batch).toMatchObject(mode === 'selected'
        ? { items: [{ id: a.id, outcome: 'success' }, { id: b.id, outcome: 'skipped', reason: expect.stringContaining('停止') }] }
        : { total: 2, queued: 1, errors: [expect.stringContaining('停止')] });
      const saved = JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, b.id + '.json'), 'utf8'));
      expect(saved.status).toBe('ready');
      expect(probe.mock.calls.map(([file]) => file)).toEqual([a.sourcePath]);
      expect(ctx.engine.getState().queuedIds).toEqual([]);
      expect(await ctx.planManager.executePlan(b.id)).toMatchObject({ success: true });
      await vi.waitFor(() => expect(probe.mock.calls.map(([file]) => file)).toEqual([a.sourcePath, b.sourcePath]));
    } finally { release.resolve(); await ctx.cleanup(); }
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
    } finally { release.resolve(); await ctx.cleanup(); }
  });
  it('1. 排队任务可直接移出队列并重置为 ready，更新 queue_state.json', async () => {
    const ctx = await createFixture();
    try {
      const planA = ctx.makeRecord('plan-a', '任务 A');
      const planB = ctx.makeRecord('plan-b', '任务 B');
      await ctx.planManager.savePlan(planA);
      await ctx.planManager.savePlan(planB);

      // 暂停队列以确保提交后任务处于排队状态 (queued)
      await ctx.planManager.pauseQueue();
      await ctx.planManager.executePlan(planA.id);
      await ctx.planManager.executePlan(planB.id);

      expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('queued');
      expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('queued');

      // 将 planA 移出队列
      const result = await ctx.planManager.cancelPlan(planA.id);
      expect(result.success).toBe(true);

      const updatedA = await ctx.planManager.getPlan(planA.id);
      expect(updatedA?.status).toBe('ready');

      // 检查持久化状态中 planA 已被移除，仅剩 planB
      const queueStateRaw = await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8');
      const queueState = JSON.parse(queueStateRaw);
      expect(queueState.queuedIds).toEqual([planB.id]);
    } finally {
      await ctx.cleanup();
    }
  });

  it('2. 正在处理任务中断停止，临时切片物理删除（核验 ENOENT）并恢复为 ready', async () => {
    const ctx = await createFixture();
    try {
      const planA = ctx.makeRecord('plan-active', '正在执行的任务');
      await ctx.planManager.savePlan(planA);

      const taskDirCreated = deferred<string>();
      const runDeferred = deferred<void>();

      // 拦截 executionSnapshot 模拟底层执行挂起并创建临时目录
      vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
        return {
          ffprobePath: 'ffprobe',
          executeSnapshot: async (_data: any, signal?: AbortSignal) => {
            const managedRoot = path.join(ctx.slices, 'managed');
            const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
            const tempSlice = path.join(taskDir, 'slice_0.mp4');
            await ctx.maintenance.allowTaskFile(taskDir, tempSlice);
            await fs.promises.writeFile(tempSlice, '临时分片二进制数据');
            onTaskDir?.(taskDir);
            taskDirCreated.resolve(taskDir);

            if (signal) {
              signal.addEventListener('abort', () => runDeferred.resolve());
            }
            await runDeferred.promise;
            return { success: false, error: 'canceled' };
          },
        };
      });

      // 提交并启动执行
      void ctx.planManager.executePlan(planA.id);
      const allocatedDir = await taskDirCreated.promise;
      expect(fs.existsSync(allocatedDir)).toBe(true);
      expect(ctx.engine.getActivePlanId()).toBe(planA.id);

      // 执行主动中断停止
      const cancelResult = await ctx.planManager.cancelPlan(planA.id);
      expect(cancelResult.success).toBe(true);

      // 验证临时目录确实返回 ENOENT（已物理删除）
      let exists = true;
      try {
        await fs.promises.stat(allocatedDir);
      } catch (err: any) {
        if (err.code === 'ENOENT') exists = false;
      }
      expect(exists).toBe(false);

      // 验证方案状态重置为 ready，而不是 failed 或 cancelled
      const record = await ctx.planManager.getPlan(planA.id);
      expect(record?.status).toBe('ready');
      expect(ctx.engine.getActivePlanId()).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('3. 全局队列暂停与恢复：暂停时不派发新任务，恢复后顺序自动派发', async () => {
    const ctx = await createFixture();
    try {
      const planA = ctx.makeRecord('plan-1', '任务 1');
      const planB = ctx.makeRecord('plan-2', '任务 2');
      await ctx.planManager.savePlan(planA);
      await ctx.planManager.savePlan(planB);

      const plan1Done = deferred<void>();
      const plan2Started = deferred<void>();

      vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation(() => {
        return {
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
        };
      });

      // 1. 先提交 planA 开始执行
      void ctx.planManager.executePlan(planA.id);
      for (let i = 0; i < 50; i++) {
        if (ctx.engine.getActivePlanId() === planA.id) break;
        await new Promise(r => setTimeout(r, 20));
      }
      expect(ctx.engine.getActivePlanId()).toBe(planA.id);

      // 2. 暂停队列
      await ctx.planManager.pauseQueue();
      expect(ctx.engine.getState().queuePaused).toBe(true);

      // 3. 提交 planB 进入排队
      await ctx.planManager.executePlan(planB.id);
      expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('queued');

      // 4. 让 planA 完成
      plan1Done.resolve();
      await new Promise(r => setTimeout(r, 100));

      // 5. 验证处于暂停状态，planB 绝不会自动启动
      expect(ctx.engine.getActivePlanId()).toBeNull();
      expect((await ctx.planManager.getPlan(planB.id))?.status).toBe('queued');

      // 6. 恢复队列
      await ctx.planManager.resumeQueue();
      // 等待 planB 被自动派发
      await plan2Started.promise;
      expect(ctx.engine.getActivePlanId()).toBe(planB.id);
    } finally {
      await ctx.cleanup();
    }
  });

  it('4. 暂停期间手动优先执行（单独启动）：执行完成后依然保持暂停', async () => {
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

      vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation(() => {
        return {
          ffprobePath: 'ffprobe',
          executeSnapshot: async (data: any) => {
            if (data.plan.title === '普通排队 2') {
              planBStarted.resolve();
              await planBDone.promise;
              return { success: true, outputPath: path.join(ctx.directory, 'out-p2.mp4') };
            }
            return { success: true };
          },
        };
      });

      // 在暂停状态下单独启动 planB（设置优先）
      const priorityResult = await ctx.planManager.setPriorityPlan(planB.id);
      expect(priorityResult.success).toBe(true);

      // planB 应该立即被派发执行（即便当前处于暂停）
      await planBStarted.promise;
      expect(ctx.engine.getActivePlanId()).toBe(planB.id);

      // planB 执行完成
      planBDone.resolve();
      await new Promise(r => setTimeout(r, 100));

      // 验证：planB 完成后，队列依然保持暂停，planA 依然留在队列中未被派发
      expect(ctx.engine.getState().queuePaused).toBe(true);
      expect(ctx.engine.getActivePlanId()).toBeNull();
      expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('queued');
    } finally {
      await ctx.cleanup();
    }
  });

  it('5. 多次指定不同优先任务：指针标记法不破坏原普通队列物理顺序', async () => {
    const ctx = await createFixture();
    try {
      const p1 = ctx.makeRecord('p1', '任务 1');
      const p2 = ctx.makeRecord('p2', '任务 2');
      const p3 = ctx.makeRecord('p3', '任务 3');
      await ctx.planManager.savePlan(p1);
      await ctx.planManager.savePlan(p2);
      await ctx.planManager.savePlan(p3);

      await ctx.planManager.pauseQueue();
      // 设置 busy 状态模拟当前有任务在执行中
      (ctx.engine as any).active = { job: { record: { id: 'busy-task' } }, controller: new AbortController() };

      await ctx.planManager.executePlan(p1.id);
      await ctx.planManager.executePlan(p2.id);
      await ctx.planManager.executePlan(p3.id);

      // 原普通队列顺序为 [p1, p2, p3]
      expect(ctx.engine.getState().queuedIds).toEqual(['p1', 'p2', 'p3']);

      // 第一次指定优先：p2
      await ctx.planManager.setPriorityPlan(p2.id);
      expect(ctx.engine.getPriorityPlanId()).toBe(p2.id);
      expect(ctx.engine.getState().queuedIds).toEqual(['p1', 'p2', 'p3']);

      // 第二次指定优先：p3
      await ctx.planManager.setPriorityPlan(p3.id);
      expect(ctx.engine.getPriorityPlanId()).toBe(p3.id);
      // p1, p2, p3 的相对物理顺序完全未变，未发生位移或重复
      expect(ctx.engine.getState().queuedIds).toEqual(['p1', 'p2', 'p3']);
    } finally {
      (ctx.engine as any).active = null;
      await ctx.cleanup();
    }
  });

  it('6. 取消排队中的优先任务：优先指针安全置空且队列保持暂停', async () => {
    const ctx = await createFixture();
    try {
      const p1 = ctx.makeRecord('p-pri', '优先任务');
      await ctx.planManager.savePlan(p1);

      await ctx.planManager.pauseQueue();
      // 模拟繁忙执行中
      (ctx.engine as any).active = { job: { record: { id: 'busy-task' } }, controller: new AbortController() };
      await ctx.planManager.executePlan(p1.id);
      await ctx.planManager.setPriorityPlan(p1.id);

      expect(ctx.engine.getPriorityPlanId()).toBe(p1.id);

      // 取消该优先任务
      const cancelResult = await ctx.planManager.cancelPlan(p1.id);
      expect(cancelResult.success).toBe(true);

      // 验证优先指针已清空，且队列依然保持暂停
      expect(ctx.engine.getPriorityPlanId()).toBeNull();
      expect(ctx.engine.getState().queuePaused).toBe(true);
      expect((await ctx.planManager.getPlan(p1.id))?.status).toBe('ready');
    } finally {
      (ctx.engine as any).active = null;
      await ctx.cleanup();
    }
  });

  it('7. 全局全部停止排它屏障：真实 cancelAll 测试，中止活动任务，清空排队与优先，更新快照', async () => {
    const ctx = await createFixture();
    try {
      const pActive = ctx.makeRecord('p-active', '运行中任务');
      const pQueued = ctx.makeRecord('p-queued', '排队中任务');
      await ctx.planManager.savePlan(pActive);
      await ctx.planManager.savePlan(pQueued);

      const runDeferred = deferred<void>();
      const taskDirCreated = deferred<string>();

      vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
        return {
          ffprobePath: 'ffprobe',
          executeSnapshot: async (_data: any, signal?: AbortSignal) => {
            const managedRoot = path.join(ctx.slices, 'managed');
            const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
            onTaskDir?.(taskDir);
            taskDirCreated.resolve(taskDir);
            if (signal) {
              signal.addEventListener('abort', () => runDeferred.resolve());
            }
            await runDeferred.promise;
            return { success: false, error: 'canceled' };
          },
        };
      });

      // 启动 pActive 执行
      void ctx.planManager.executePlan(pActive.id);
      await taskDirCreated.promise;
      expect(ctx.engine.getActivePlanId()).toBe(pActive.id);

      // 提交 pQueued 进入排队
      await ctx.planManager.executePlan(pQueued.id);
      expect((await ctx.planManager.getPlan(pQueued.id))?.status).toBe('queued');

      // 调用真实的 cancelAllPlans()（严格不 Mock）
      const cancelAllResult = await ctx.planManager.cancelAllPlans();
      expect(cancelAllResult.success).toBe(true);
      expect(cancelAllResult.activeCancelled).toBe(true);
      expect(cancelAllResult.dequeuedCount).toBe(1);

      // 验证内存状态清空
      expect(ctx.engine.getActivePlanId()).toBeNull();
      expect(ctx.engine.getState().queuedIds).toEqual([]);
      expect(ctx.engine.getPriorityPlanId()).toBeNull();

      // 验证持久化状态全部恢复为 ready
      expect((await ctx.planManager.getPlan(pActive.id))?.status).toBe('ready');
      expect((await ctx.planManager.getPlan(pQueued.id))?.status).toBe('ready');

      // 验证快照文件清空
      const queueStateRaw = await fs.promises.readFile(path.join(ctx.directory, 'queue_state.json'), 'utf8');
      const queueState = JSON.parse(queueStateRaw);
      expect(queueState.queuedIds).toEqual([]);
      expect(queueState.priorityPlanId).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('8. 应用重启与持久化恢复：原 queued 保持 queued，原 processing 恢复为 failed，暂停与优先准确还原', async () => {
    const ctx = await createFixture();
    try {
      const pQueued = ctx.makeRecord('p-q', '排队任务');
      const pProc = ctx.makeRecord('p-proc', '崩溃前处理中的任务');
      await ctx.planManager.savePlan(pQueued);
      await ctx.planManager.savePlan(pProc);

      // 人工构造崩溃前的磁盘数据：p-q 为 queued，p-proc 为 processing
      await fs.promises.writeFile(
        path.join(ctx.plansDir, `${pQueued.id}.json`),
        JSON.stringify({ ...pQueued, status: 'queued' })
      );
      await fs.promises.writeFile(
        path.join(ctx.plansDir, `${pProc.id}.json`),
        JSON.stringify({ ...pProc, status: 'processing' })
      );

      // 人工构造 queue_state.json
      const persistedState = {
        version: 1,
        queuePaused: true,
        queuedIds: [pQueued.id],
        priorityPlanId: pQueued.id,
      };
      await fs.promises.writeFile(
        path.join(ctx.directory, 'queue_state.json'),
        JSON.stringify(persistedState)
      );

      // 模拟应用重启：创建新的 PlanManager 实例
      const restartedEngine = new MediaCuttingEngine(undefined, undefined, undefined, ctx.maintenance);
      const restartedManager = new PlanManager(ctx.directory, restartedEngine, ctx.prober);
      await restartedManager.ready;

      // 验证：原 queued 保持 queued；原 processing 改为 failed
      expect((await restartedManager.getPlan(pQueued.id))?.status).toBe('queued');
      expect((await restartedManager.getPlan(pProc.id))?.status).toBe('failed');

      // 验证：恢复暂停标志与优先任务
      const engineState = restartedEngine.getState();
      expect(engineState.queuePaused).toBe(true);
      expect(engineState.priorityPlanId).toBe(pQueued.id);
      expect(engineState.queuedIds).toEqual([pQueued.id]);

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

  it('9. 素材准备/探测阶段触发停止：等待探测退出，方案安全恢复为 ready', async () => {
    const ctx = await createFixture();
    try {
      const planA = ctx.makeRecord('plan-probe-stop', '探测阶段停止任务');
      await ctx.planManager.savePlan(planA);

      const probeStarted = deferred<void>();
      const probeAbortDeferred = deferred<void>();

      // 拦截 prober.probe 模拟耗时探测并在 abort 时退出
      (ctx.prober as any).probe = vi.fn().mockImplementation(async (_source: string, signal?: AbortSignal) => {
        probeStarted.resolve();
        if (signal) {
          signal.addEventListener('abort', () => probeAbortDeferred.resolve());
        }
        await probeAbortDeferred.promise;
        throw new Error('操作已取消');
      });

      void ctx.planManager.executePlan(planA.id);
      await probeStarted.promise;

      // 验证当前任务已处于 active
      expect(ctx.engine.getActivePlanId()).toBe(planA.id);

      // 触发取消
      const cancelResult = await ctx.planManager.cancelPlan(planA.id);
      expect(cancelResult.success).toBe(true);

      // 验证方案状态恢复为 ready，且未被写成 failed
      expect(ctx.engine.getActivePlanId()).toBeNull();
      const record = JSON.parse(await fs.promises.readFile(path.join(ctx.plansDir, planA.id + '.json'), 'utf8'));
      expect(record?.status).toBe('ready');
      expect(record?.error).toBeUndefined();
    } finally {
      await ctx.cleanup();
    }
  });

  it.each(['一致', '磁盘多出方案', '快照多出方案', '写入暂停快照失败'])('桌面重启后核对方案与快照（%s）', async kind => {
    const ctx = await createFixture();
    const a = ctx.makeRecord('restart-a', 'A');
    const b = ctx.makeRecord('restart-b', 'B');
    const save = (record: PlanRecord, status: PlanRecord['status']) => fs.promises.writeFile(path.join(ctx.plansDir, record.id + '.json'), JSON.stringify({ ...record, status }));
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
      const queuedIds = kind === '一致' ? [b.id, a.id] : kind === '快照多出方案' ? [b.id] : [];
      await fs.promises.writeFile(file, JSON.stringify({ version: 1, queuePaused: false, priorityPlanId: null, queuedIds }));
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
          await restarted.plans.resumeQueue();
          await vi.waitFor(() => expect(runs).toHaveBeenCalledTimes(1));
          await vi.waitFor(() => expect(restarted.engine.getActivePlanId()).toBeNull());
        } else {
          expect((await restarted.plans.getPlan(b.id))?.status).toBe('ready');
        }
      }
    } finally { await Promise.all(runtimes.map(runtime => runtime.close())); await ctx.cleanup(); }
  });

  it('10. 执行器启动期间收到取消并清理已登记的任务目录', async () => {
    const ctx = await createFixture();
    try {
      const planA = ctx.makeRecord('plan-race', '启动竞态任务');
      await ctx.planManager.savePlan(planA);

      let abortSignaled = false;
      const snapshotStarted = deferred<void>();
      vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
        return {
          ffprobePath: 'ffprobe',
          executeSnapshot: async (_data: any, signal?: AbortSignal) => {
            snapshotStarted.resolve();
            const managedRoot = path.join(ctx.slices, 'managed');
            const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
            onTaskDir?.(taskDir);
            if (signal?.aborted) {
              abortSignaled = true;
              throw new Error('操作已取消');
            }
            signal?.addEventListener('abort', () => {
              abortSignaled = true;
            });
            await new Promise(r => setTimeout(r, 50));
            throw new Error('操作已取消');
          },
        };
      });

      const execPromise = ctx.planManager.executePlan(planA.id);
      await snapshotStarted.promise;
      const cancelResult = await ctx.planManager.cancelPlan(planA.id);
      await execPromise.catch(() => {});

      expect(abortSignaled).toBe(true);
      expect(cancelResult.success).toBe(true);
      expect(ctx.engine.getActivePlanId()).toBeNull();
      expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('ready');
    } finally {
      await ctx.cleanup();
    }
  });

  it('11. FFmpeg 尚未退出时禁止提前清理：严格等待执行链落地后才清理', async () => {
    const ctx = await createFixture();
    try {
      const planA = ctx.makeRecord('plan-wait-exit', '延迟退出任务');
      await ctx.planManager.savePlan(planA);

      let processExited = false;
      let sweepCalledBeforeExit = false;

      const taskDirCreated = deferred<string>();
      const runDeferred = deferred<void>();

      vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
        return {
          ffprobePath: 'ffprobe',
          executeSnapshot: async (_data: any, signal?: AbortSignal) => {
            const managedRoot = path.join(ctx.slices, 'managed');
            const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
            onTaskDir?.(taskDir);
            taskDirCreated.resolve(taskDir);

            if (signal) {
              signal.addEventListener('abort', async () => {
                // 模拟子进程退出耗时 60ms
                await new Promise(r => setTimeout(r, 60));
                processExited = true;
                runDeferred.resolve();
              });
            }
            await runDeferred.promise;
            return { success: false, error: 'canceled' };
          },
        };
      });

      // 监听 maintenance.abandonAndSweep 调用时子进程是否已退出
      const originalSweep = ctx.maintenance.abandonAndSweep.bind(ctx.maintenance);
      vi.spyOn(ctx.maintenance, 'abandonAndSweep').mockImplementation(async (dir: string) => {
        if (!processExited) {
          sweepCalledBeforeExit = true;
        }
        return originalSweep(dir);
      });

      void ctx.planManager.executePlan(planA.id);
      await taskDirCreated.promise;

      const cancelResult = await ctx.planManager.cancelPlan(planA.id);
      expect(cancelResult.success).toBe(true);
      expect(sweepCalledBeforeExit).toBe(false);
      expect(processExited).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it('12. 临时资产物理清理失败时不得报告停止成功，保留资产登记与错误状态', async () => {
    const ctx = await createFixture();
    try {
      const planA = ctx.makeRecord('plan-clean-fail', '清理失败任务');
      await ctx.planManager.savePlan(planA);

      const taskDirCreated = deferred<string>();
      const runDeferred = deferred<void>();

      vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
        return {
          ffprobePath: 'ffprobe',
          executeSnapshot: async (_data: any, signal?: AbortSignal) => {
            const managedRoot = path.join(ctx.slices, 'managed');
            const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
            onTaskDir?.(taskDir);
            taskDirCreated.resolve(taskDir);

            if (signal) {
              signal.addEventListener('abort', () => runDeferred.resolve());
            }
            await runDeferred.promise;
            return { success: false, error: 'canceled' };
          },
        };
      });

      // 模拟物理清理失败（例如 Windows 文件占用导致无法删除）
      vi.spyOn(ctx.maintenance, 'abandonAndSweep').mockResolvedValue(false);

      void ctx.planManager.executePlan(planA.id);
      await taskDirCreated.promise;

      const cancelResult = await ctx.planManager.cancelPlan(planA.id);
      // 必须报告失败！
      expect(cancelResult.success).toBe(false);
      expect(cancelResult.message).toContain('临时资产目录物理清理失败');

      // 验证方案状态没有被错误恢复为 ready，而是记录为 failed 并附带清理失败错误
      const record = await ctx.planManager.getPlan(planA.id);
      expect(record?.status).toBe('failed');
      expect(record?.error).toContain('临时文件清理未完成');

      expect(ctx.engine.getActivePlanId()).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('13. 全部停止时某个排队任务持久化失败：返回部分成功结果且不丢弃失败任务', async () => {
    const ctx = await createFixture();
    try {
      const p1 = ctx.makeRecord('plan-s1', '排队任务 1');
      const p2 = ctx.makeRecord('plan-s2', '排队任务 2');
      const p3 = ctx.makeRecord('plan-s3', '排队任务 3');
      await ctx.planManager.savePlan(p1);
      await ctx.planManager.savePlan(p2);
      await ctx.planManager.savePlan(p3);

      await ctx.planManager.pauseQueue();
      await ctx.planManager.executePlan(p1.id);
      await ctx.planManager.executePlan(p2.id);
      await ctx.planManager.executePlan(p3.id);

      // 模拟 p2 持久化为 ready 时磁盘报错
      const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
      vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (record: any) => {
        if (record.id === p2.id && record.status === 'ready') {
          throw new Error('EIO: 磁盘写入失败');
        }
        return originalSave(record);
      });

      // 调用真实的 cancelAllPlans()
      const result = await ctx.planManager.cancelAllPlans();
      // 返回部分成功语义
      expect(result.success).toBe(false);
      expect(result.dequeuedCount).toBe(2); // p1 和 p3 成功移出
      expect(result.failedPlanIds).toContain(p2.id);

      // 验证 p2 依然保留在引擎队列与 accepted 中，没有丢弃
      expect(ctx.engine.getState().queuedIds).toContain(p2.id);
      expect(ctx.engine.isAccepted(p2.id)).toBe(true);

      // p1 和 p3 成功恢复为 ready
      expect((await ctx.planManager.getPlan(p1.id))?.status).toBe('ready');
      expect((await ctx.planManager.getPlan(p3.id))?.status).toBe('ready');
    } finally {
      await ctx.cleanup();
    }
  });

  it('14. 调度快照写入失败时异常冒泡传递且内存状态回滚', async () => {
    const ctx = await createFixture();
    try {
      const p1 = ctx.makeRecord('plan-snap-fail', '快照写入测试任务');
      await ctx.planManager.savePlan(p1);

      // 模拟 saveQueueState 写入失败
      vi.spyOn(ctx.planManager, 'saveQueueState').mockRejectedValue(new Error('磁盘只读，快照无法写入'));

      // 1. 测试 pauseQueue 持久化失败向外抛错且回滚
      await expect(ctx.planManager.pauseQueue()).rejects.toThrow('磁盘只读，快照无法写入');
      expect(ctx.engine.getState().queuePaused).toBe(false);

      // 手动置为 pause 测试 setPriorityPlan 失败
      (ctx.engine as any).queuePaused = true;
      (ctx.engine as any).queue = [{ record: p1, prober: ctx.prober }];

      // 2. 测试 setPriorityPlan 持久化失败
      const priorityResult = await ctx.planManager.setPriorityPlan(p1.id);
      expect(priorityResult.success).toBe(false);
      expect(priorityResult.message).toContain('调度状态持久化失败');
      expect(ctx.engine.getPriorityPlanId()).toBeNull();

      // 3. 测试 resumeQueue 持久化失败向外抛错且回滚
      await expect(ctx.planManager.resumeQueue()).rejects.toThrow('磁盘只读，快照无法写入');
      expect(ctx.engine.getState().queuePaused).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it('15. 排队任务移出失败后事务回滚：恢复原队列位置、accepted 记录和 priorityPlanId', async () => {
    const ctx = await createFixture();
    try {
      const p1 = ctx.makeRecord('p-roll-1', '任务 1');
      const p2 = ctx.makeRecord('p-roll-2', '任务 2');
      const p3 = ctx.makeRecord('p-roll-3', '任务 3');
      await ctx.planManager.savePlan(p1);
      await ctx.planManager.savePlan(p2);
      await ctx.planManager.savePlan(p3);

      await ctx.planManager.pauseQueue();
      // 模拟繁忙防止立即派发优先任务，使 p2 稳定停留在排队队列中作为优先任务
      (ctx.engine as any).active = { job: { record: { id: 'busy-task' } }, controller: new AbortController() };
      await ctx.planManager.executePlan(p1.id);
      await ctx.planManager.executePlan(p2.id);
      await ctx.planManager.executePlan(p3.id);

      // 将 p2 设为优先任务
      await ctx.planManager.setPriorityPlan(p2.id);
      expect(ctx.engine.getPriorityPlanId()).toBe(p2.id);
      expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);

      // 拦截 store.save 模拟 p2 移出持久化失败
      const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
      vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (record: any) => {
        if (record.id === p2.id && record.status === 'ready') {
          throw new Error('EIO 模拟持久化失败');
        }
        return originalSave(record);
      });

      const cancelRes = await ctx.planManager.cancelPlan(p2.id);
      expect(cancelRes.success).toBe(false);
      expect(cancelRes.message).toContain('移出队列失败');

      // 验证事务回滚：p2 回到原索引 1，队列顺序保持 [p1, p2, p3]
      expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);
      // 验证 accepted 恢复
      expect(ctx.engine.isAccepted(p2.id)).toBe(true);
      // 验证 priorityPlanId 恢复
      expect(ctx.engine.getPriorityPlanId()).toBe(p2.id);
    } finally {
      (ctx.engine as any).active = null;
      await ctx.cleanup();
    }
  });

  it('16. pendingFinal 脱离 active 后触发全部停止：保护成片与待保存结果，保留 retryPendingWrites', async () => {
    const ctx = await createFixture();
    try {
      const p1 = ctx.makeRecord('p-final', '成片已生成的任务');
      const p2 = ctx.makeRecord('p-wait', '等待中的排队任务');
      await ctx.planManager.savePlan(p1);
      await ctx.planManager.savePlan(p2);

      await ctx.planManager.pauseQueue();
      await ctx.planManager.executePlan(p1.id);
      await ctx.planManager.executePlan(p2.id);

      // 构造 pendingFinal 脱离 active 的状态（active 为 null，但 pendingFinal 存活）
      const completedRecord: PlanRecord = {
        ...p1,
        status: 'completed',
        outputPath: path.join(ctx.directory, 'final.mp4'),
        completedAt: new Date().toISOString(),
      };
      (ctx.engine as any).active = null;
      (ctx.engine as any).pendingFinal = completedRecord;
      (ctx.engine as any).storageError = '模拟磁盘临时保存阻塞';

      // 此时触发真实 cancelAllPlans
      const cancelAllResult = await ctx.planManager.cancelAllPlans();
      expect(cancelAllResult.pendingFinalPreserved).toBe(true);
      expect(cancelAllResult.message).toContain('结果已保留，请重试保存');

      // 验证成片和 pendingFinal 记录未被破坏或重置为 ready
      expect((ctx.engine as any).pendingFinal).toBe(completedRecord);

      // 验证排队任务 p2 被成功清空重置为 ready
      expect((await ctx.planManager.getPlan(p2.id))?.status).toBe('ready');

      // 验证 retryPendingWrites() 机制完好，重试后正常完成落盘
      await ctx.engine.retryPendingWrites();
      expect((ctx.engine as any).pendingFinal).toBeNull();
      expect((await ctx.planManager.getPlan(p1.id))?.status).toBe('completed');
    } finally {
      await ctx.cleanup();
    }
  });

  it('17. 全部停止屏障期间拒绝新任务提交', async () => {
    const ctx = await createFixture();
    try {
      const p1 = ctx.makeRecord('p-barrier-1', '长任务');
      const p2 = ctx.makeRecord('p-barrier-2', '试图在停止期间提交的任务');
      await ctx.planManager.savePlan(p1);
      await ctx.planManager.savePlan(p2);

      const barrierActive = deferred<void>();
      const runDeferred = deferred<void>();

      vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
        return {
          ffprobePath: 'ffprobe',
          executeSnapshot: async (_data: any, signal?: AbortSignal) => {
            const managedRoot = path.join(ctx.slices, 'managed');
            const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
            onTaskDir?.(taskDir);
            barrierActive.resolve();
            if (signal) {
              signal.addEventListener('abort', async () => {
                // 延迟完成以保持 barrier 处于激活状态
                await new Promise(r => setTimeout(r, 60));
                runDeferred.resolve();
              });
            }
            await runDeferred.promise;
            return { success: false, error: 'canceled' };
          },
        };
      });

      void ctx.planManager.executePlan(p1.id);
      await barrierActive.promise;

      // 启动 cancelAllPlans（异步进行中，drainingBarrier 生效）
      const cancelPromise = ctx.planManager.cancelAllPlans();

      // 在 barrier 生效期间提交新任务
      const submitResult = await ctx.planManager.executePlan(p2.id);
      expect(submitResult.success).toBe(false);
      expect(submitResult.message).toContain('当前正在执行全部停止，未接受新任务');

      // 验证优先设置也被拒绝
      const priorityResult = await ctx.planManager.setPriorityPlan(p2.id);
      expect(priorityResult.success).toBe(false);
      expect(priorityResult.message).toContain('当前正在执行全部停止');

      await cancelPromise;
    } finally {
      await ctx.cleanup();
    }
  });

  it('18. 快照缺失但存在 queued 记录时安全降级为暂停，不意外自动派发', async () => {
    const ctx = await createFixture();
    try {
      const p1 = ctx.makeRecord('p-orphan-1', '遗留排队任务');
      await ctx.planManager.savePlan(p1);

      // 人工写入 queued 状态的方案文件
      await fs.promises.writeFile(
        path.join(ctx.plansDir, `${p1.id}.json`),
        JSON.stringify({ ...p1, status: 'queued' })
      );

      // 确保 queue_state.json 不存在
      const stateFile = path.join(ctx.directory, 'queue_state.json');
      await fs.promises.unlink(stateFile).catch(() => {});

      // 模拟启动重启
      const newEngine = new MediaCuttingEngine(undefined, undefined, undefined, ctx.maintenance);
      const newManager = new PlanManager(ctx.directory, newEngine, ctx.prober);
      await newManager.ready;

      // 验证：存在排队任务但快照缺失时，安全降级为暂停！
      expect(newEngine.getState().queuePaused).toBe(true);
      expect(newEngine.getActivePlanId()).toBeNull(); // 绝不自动开跑抢占 CPU
      expect(newEngine.getState().queuedIds).toEqual([p1.id]);

      // 验证降级状态已安全落盘
      const savedState = JSON.parse(await fs.promises.readFile(stateFile, 'utf8'));
      expect(savedState.queuePaused).toBe(true);

      await newEngine.shutdown();
    } finally {
      await ctx.cleanup();
    }
  });

  it('19. 快照损坏后安全降级为暂停且不自动派发', async () => {
    const ctx = await createFixture();
    try {
      const p1 = ctx.makeRecord('p-corrupt-1', '排队任务');
      await ctx.planManager.savePlan(p1);

      await fs.promises.writeFile(
        path.join(ctx.plansDir, `${p1.id}.json`),
        JSON.stringify({ ...p1, status: 'queued' })
      );

      // 写入损坏的非法 JSON 到 queue_state.json
      const stateFile = path.join(ctx.directory, 'queue_state.json');
      await fs.promises.writeFile(stateFile, '{ corrupted json content ... !@#$');

      const newEngine = new MediaCuttingEngine(undefined, undefined, undefined, ctx.maintenance);
      const newManager = new PlanManager(ctx.directory, newEngine, ctx.prober);
      await newManager.ready;

      // 验证：安全降级为暂停，不自动派发
      expect(newEngine.getState().queuePaused).toBe(true);
      expect(newEngine.getActivePlanId()).toBeNull();
      expect((await newManager.getPlan(p1.id))?.status).toBe('queued'); // 方案未被误修改

      await newEngine.shutdown();
    } finally {
      await ctx.cleanup();
    }
  });

  it('20. 连续切换优先任务后普通队列顺序严格保持不变，恢复后优先执行最后指定任务', async () => {
    const ctx = await createFixture();
    try {
      const p1 = ctx.makeRecord('p-sw-1', '队列 1');
      const p2 = ctx.makeRecord('p-sw-2', '队列 2');
      const p3 = ctx.makeRecord('p-sw-3', '队列 3');
      await ctx.planManager.savePlan(p1);
      await ctx.planManager.savePlan(p2);
      await ctx.planManager.savePlan(p3);

      await ctx.planManager.pauseQueue();
      // 模拟繁忙防止立即消费
      (ctx.engine as any).active = { job: { record: { id: 'busy' } }, controller: new AbortController() };

      await ctx.planManager.executePlan(p1.id);
      await ctx.planManager.executePlan(p2.id);
      await ctx.planManager.executePlan(p3.id);

      expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);

      // 连续切换：先 p2，后 p3，最后 p1
      await ctx.planManager.setPriorityPlan(p2.id);
      expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);

      await ctx.planManager.setPriorityPlan(p3.id);
      expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);

      await ctx.planManager.setPriorityPlan(p1.id);
      expect(ctx.engine.getPriorityPlanId()).toBe(p1.id);
      expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);

      // 恢复队列：p1 作为优先任务移到最前，其余保持相对顺序
      await ctx.planManager.resumeQueue();
      expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);
    } finally {
      (ctx.engine as any).active = null;
      await ctx.cleanup();
    }
  });

  describe('最后一轮并发与持久化缺陷定向专项测试 (Required P0 Tests)', () => {
    it('专项 1: active 已赋值但生命周期 Promise 尚未创建时触发停止，验证竞态已消除', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-race-active', '竞态生命周期任务');
        await ctx.planManager.savePlan(planA);

        const persistProcessingStarted = deferred<void>();
        const persistProcessingContinue = deferred<void>();

        const originalPersist = (ctx.engine as any).persist.bind(ctx.engine);
        vi.spyOn(ctx.engine as any, 'persist').mockImplementation(async (record: any) => {
          if (record.id === planA.id && record.status === 'processing') {
            persistProcessingStarted.resolve();
            await persistProcessingContinue.promise;
          }
          return originalPersist(record);
        });

        // 触发执行
        void ctx.planManager.executePlan(planA.id);
        await persistProcessingStarted.promise;

        // 此时 active 已经同步赋值，且 activeRunPromise 已经同步创建
        expect(ctx.engine.getActivePlanId()).toBe(planA.id);
        expect(ctx.engine.getCurrentRunId()).not.toBeNull();

        // 触发停止
        const cancelPromise = ctx.planManager.cancelPlan(planA.id);

        // 放行 persist(processing)
        persistProcessingContinue.resolve();

        const cancelResult = await cancelPromise;
        expect(cancelResult.success).toBe(true);

        // 验证方案状态恢复为 ready，没有被旧执行流写回 failed
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('ready');
        expect(ctx.engine.getActivePlanId()).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });


    it('专项 3: queue_state.json 写入失败时提交任务，验证不丢失任务', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-submit-fail', '快照写入失败任务');
        await ctx.planManager.savePlan(planA);

        // 暂停队列，使得提交任务会留在排队中并触发快照持久化
        await ctx.planManager.pauseQueue();

        // 模拟 saveQueueState 写入失败
        vi.spyOn(ctx.planManager, 'saveQueueState').mockRejectedValue(new Error('EIO: queue_state.json 写入失败'));

        const res = await ctx.planManager.executePlan(planA.id);
        expect(res.success).toBe(false);
        expect(res.message).toContain('队列快照持久化未完成');

        // 验证方案状态回滚为 ready
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('ready');

        // 验证引擎内存队列中没有残留
        expect(ctx.engine.getState().queuedIds).not.toContain(planA.id);
        expect(ctx.engine.isAccepted(planA.id)).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it('专项 4: 全部停止时快照写入失败，验证返回部分失败', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-all-p1', '任务 1');
        const planB = ctx.makeRecord('plan-all-p2', '任务 2');
        await ctx.planManager.savePlan(planA);
        await ctx.planManager.savePlan(planB);

        await ctx.planManager.pauseQueue();
        await ctx.planManager.executePlan(planA.id);
        await ctx.planManager.executePlan(planB.id);

        // 模拟排队方案恢复 ready 成功，但在 cancelAll 最后的 saveQueueState 失败
        const queueFile = path.join(ctx.directory, 'queue_state.json');
        const readState = async () => JSON.parse(await fs.promises.readFile(queueFile, 'utf8'));
        expect(await readState()).toMatchObject({ queuePaused: true, queuedIds: [planA.id, planB.id] });
        const probe = vi.spyOn(ctx.prober, 'probe');
        let diskFailed = true;
        const originalSaveState = ctx.planManager.saveQueueState.bind(ctx.planManager);
        vi.spyOn(ctx.planManager, 'saveQueueState').mockImplementation(async (state: any) => {
          if (diskFailed && state.queuedIds.length === 0) {
            throw new Error('EIO: 磁盘故障导致快照写入失败');
          }
          return originalSaveState(state);
        });

        const result = await ctx.planManager.cancelAllPlans();
        // 必须返回部分失败 (success: false)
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

    it('专项 5: 排队任务方案记录保存成功但快照写入失败，验证跨文件恢复一致性', async () => {
      const ctx = await createFixture();
      try {
        const p1 = ctx.makeRecord('p-cross-1', '任务 1');
        const p2 = ctx.makeRecord('p-cross-2', '任务 2');
        const p3 = ctx.makeRecord('p-cross-3', '任务 3');
        await ctx.planManager.savePlan(p1);
        await ctx.planManager.savePlan(p2);
        await ctx.planManager.savePlan(p3);

        await ctx.planManager.pauseQueue();
        (ctx.engine as any).active = { job: { record: { id: 'busy' } }, controller: new AbortController() };
        await ctx.planManager.executePlan(p1.id);
        await ctx.planManager.executePlan(p2.id);
        await ctx.planManager.executePlan(p3.id);

        await ctx.planManager.setPriorityPlan(p2.id);
        expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);
        expect(ctx.engine.getPriorityPlanId()).toBe(p2.id);

        // 模拟方案记录保存成功（store.save正常），但在 persistQueueState 阶段失败
        vi.spyOn(ctx.planManager, 'saveQueueState').mockRejectedValue(new Error('EIO: 快照写入失败'));

        const cancelRes = await ctx.planManager.cancelPlan(p2.id);
        expect(cancelRes.success).toBe(false);
        expect(cancelRes.message).toContain('移出队列失败');

        // 验证跨文件一致性恢复：
        // 1. 磁盘上 p2 的方案记录必须被补偿恢复为 queued！
        const p2Record = await ctx.planManager.getPlan(p2.id);
        expect(p2Record?.status).toBe('queued');

        // 2. 内存队列中 p2 恢复回原位置（索引 1）
        expect(ctx.engine.getState().queuedIds).toEqual([p1.id, p2.id, p3.id]);

        // 3. accepted 和 priorityPlanId 恢复
        expect(ctx.engine.isAccepted(p2.id)).toBe(true);
        expect(ctx.engine.getPriorityPlanId()).toBe(p2.id);
      } finally {
        (ctx.engine as any).active = null;
        await ctx.cleanup();
      }
    });

    it('专项 6: CacheMaintenanceService.release() 内部持久化失败，验证错误能够向上抛出', async () => {
      const ctx = await createFixture();
      try {
        const managedRoot = path.join(ctx.slices, 'managed');
        const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');

        // 模拟 save 失败
        vi.spyOn(ctx.maintenance as any, 'save').mockRejectedValue(new Error('EIO: 注册表写入失败'));

        // 验证 releaseAsync 向上抛出错误，严禁吞噬
        await expect(ctx.maintenance.releaseAsync(taskDir)).rejects.toThrow('注册表写入失败');
      } finally {
        await ctx.cleanup();
      }
    });

    it('专项 7: 资源释放失败时禁止继续物理清理并报告成功', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-release-fail', '释放失败任务');
        await ctx.planManager.savePlan(planA);

        const taskDirCreated = deferred<string>();
        const runDeferred = deferred<void>();

        vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
          return {
            ffprobePath: 'ffprobe',
            executeSnapshot: async (_data: any, signal?: AbortSignal) => {
              const managedRoot = path.join(ctx.slices, 'managed');
              const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
              onTaskDir?.(taskDir);
              taskDirCreated.resolve(taskDir);
              if (signal) {
                signal.addEventListener('abort', () => runDeferred.resolve());
              }
              await runDeferred.promise;
              return { success: false, error: 'canceled' };
            },
          };
        });

        // 拦截 releaseAsync 让其抛错
        vi.spyOn(ctx.maintenance, 'releaseAsync').mockRejectedValue(new Error('EBUSY: 资源句柄占用无法释放'));

        void ctx.planManager.executePlan(planA.id);
        await taskDirCreated.promise;

        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        // 严禁报告成功！
        expect(cancelResult.success).toBe(false);
        expect(cancelResult.message).toContain('临时资产目录物理清理失败');

        // 方案记录为 failed，保留错误信息
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('failed');
        expect(record?.error).toContain('临时文件清理未完成');
        expect(ctx.engine.getActivePlanId()).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });

    it('专项 8: 停止旧任务后立即重新执行同一方案，验证旧回调不影响新任务', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-re-run', '重复执行任务');
        await ctx.planManager.savePlan(planA);

        let runCount = 0;
        const firstRunStarted = deferred<void>();
        const firstRunFinish = deferred<void>();
        const secondRunFinish = deferred<void>();

        vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation(() => {
          return {
            ffprobePath: 'ffprobe',
            executeSnapshot: async (_data: any, signal?: AbortSignal) => {
              runCount++;
              if (runCount === 1) {
                firstRunStarted.resolve();
                if (signal) {
                  signal.addEventListener('abort', () => {});
                }
                await firstRunFinish.promise;
                return { success: false, error: 'canceled' };
              } else {
                secondRunFinish.resolve();
                return { success: true, outputPath: path.join(ctx.directory, 'plan-re-run.mp4') };
              }
            },
          };
        });

        // 第一次执行
        void ctx.planManager.executePlan(planA.id);
        await firstRunStarted.promise;

        // 停止第一次执行
        const cancelPromise = ctx.planManager.cancelPlan(planA.id);
        // 延迟放行第一次执行的收尾
        firstRunFinish.resolve();
        const cancelResult = await cancelPromise;
        expect(cancelResult.success).toBe(true);
        expect((await ctx.planManager.getPlan(planA.id))?.status).toBe('ready');

        // 立即重新执行同一方案
        void ctx.planManager.executePlan(planA.id);
        await secondRunFinish.promise;

        // 轮询等待第二次执行持久化完成
        for (let i = 0; i < 50; i++) {
          const rec = await ctx.planManager.getPlan(planA.id);
          if (rec?.status === 'completed') break;
          await new Promise(r => setTimeout(r, 20));
        }

        // 验证第二次执行成功完成为 completed，旧回调完全不影响新任务
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('completed');
        expect(runCount).toBe(2);
      } finally {
        await ctx.cleanup();
      }
    });
  });

  describe('任务执行控制最终缺陷定向修复专项测试 (Final P0 Tests)', () => {
    it('最终专项 1: 取得导出根期间停止，不得继续创建任务目录', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-tempready-stop', 'tempReady未完成停止任务');
        await ctx.planManager.savePlan(planA);

        const tempReadyDeferred = deferred<void>();
        const entered = deferred<void>();
        const acquire = ctx.maintenance.acquireOutputRoot.bind(ctx.maintenance);
        vi.spyOn(ctx.maintenance, 'acquireOutputRoot').mockImplementation(async directory => {
          const release = await acquire(directory); entered.resolve();
          await tempReadyDeferred.promise; return release;
        });

        let createCalled = false;
        const originalCreate = ctx.maintenance.create.bind(ctx.maintenance);
        vi.spyOn(ctx.maintenance, 'create').mockImplementation(async (dir, kind, label) => {
          createCalled = true;
          return originalCreate(dir, kind, label);
        });

        // 启动任务执行
        void ctx.planManager.executePlan(planA.id);

        // 轮询等待任务被置为 active（正在等待 tempReady）
        for (let i = 0; i < 50; i++) {
          if (ctx.engine.getActivePlanId() === planA.id) break;
          await new Promise(r => setTimeout(r, 10));
        }
        expect(ctx.engine.getActivePlanId()).toBe(planA.id);

        // 在 tempReady 尚未 resolve 前触发停止
        await entered.promise;
        const cancelPromise = ctx.planManager.cancelPlan(planA.id);

        // 停止触发后（controller.signal 已 aborted），再 resolve tempReady
        tempReadyDeferred.resolve();

        const cancelResult = await cancelPromise;
        expect(cancelResult.success).toBe(true);

        // 验证：由于在 tempReady 结束后检查了 signal.aborted，maintenance.create 绝未被调用！
        expect(createCalled).toBe(false);

        // 方案安全重置为 ready
        expect(ctx.engine.getActivePlanId()).toBeNull();
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('ready');
      } finally {
        await ctx.cleanup();
      }
    });

    it('最终专项 2: 临时目录创建与停止操作同时发生时，不得留下目录或资产登记', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-dir-race', '目录创建并发停止任务');
        await ctx.planManager.savePlan(planA);

        const dirCreated = deferred<string>();

        // 监听 maintenance.create，记录临时目录
        const originalCreate = ctx.maintenance.create.bind(ctx.maintenance);
        vi.spyOn(ctx.maintenance, 'create').mockImplementation(async (dir, kind, label) => {
          const result = await originalCreate(dir, kind, label);
          dirCreated.resolve(result);
          return result;
        });

        // 模拟执行，挂起等待取消
        const runDeferred = deferred<void>();
        vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
          return {
            ffprobePath: 'ffprobe',
            executeSnapshot: async (_data: any, signal?: AbortSignal) => {
              const managedRoot = path.join(ctx.slices, 'managed');
              const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
              onTaskDir?.(taskDir);
              if (signal?.aborted) {
                throw new Error('操作已取消');
              }
              if (signal) {
                signal.addEventListener('abort', () => runDeferred.resolve());
              }
              await runDeferred.promise;
              return { success: false, error: 'canceled' };
            },
          };
        });

        // 触发执行
        void ctx.planManager.executePlan(planA.id);
        const taskDir = await dirCreated.promise;
        expect(fs.existsSync(taskDir)).toBe(true);

        // 此时临时目录刚刚创建，同时触发取消
        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(cancelResult.success).toBe(true);

        // 验证：停止收尾准确捕获了最终登记的任务目录并完成物理删除（核验 ENOENT）
        let exists = true;
        try {
          await fs.promises.stat(taskDir);
        } catch (err: any) {
          if (err.code === 'ENOENT') exists = false;
        }
        expect(exists).toBe(false);

        // 验证方案状态重置为 ready
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('ready');
        expect(ctx.engine.getActivePlanId()).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });

    it('最终专项 3: queue_state.json 写入失败且方案记录补偿再次失败，引擎进入存储保护且修复后可恢复', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-comp-fail', '补偿失败测试方案');
        await ctx.planManager.savePlan(planA);

        // 暂停队列以确保提交需要持久化快照
        await ctx.planManager.pauseQueue();

        // 1. 模拟 queue_state.json 写入失败
        vi.spyOn(ctx.planManager, 'saveQueueState').mockRejectedValue(new Error('EIO: 磁盘故障快照写入失败'));

        // 2. 模拟方案补偿写回 ready 时再次失败
        let failReadySave = true;
        const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
        vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (rec: any) => {
          if (failReadySave && rec.id === planA.id && rec.status === 'ready') {
            throw new Error('EIO: 磁盘故障补偿写回 ready 失败');
          }
          return originalSave(rec);
        });

        // 提交方案执行，断言抛错
        const submitResult = await ctx.planManager.executePlan(planA.id);
        expect(submitResult.success).toBe(false);
        expect(submitResult.message).toContain('存储保护');

        // 验证引擎进入存储保护状态
        const state = ctx.engine.getState();
        expect(state.storageError).not.toBeNull();
        expect(state.storageError).toContain('补偿回滚方案记录为 ready 失败');

        // 验证任务不会意外派发
        expect(ctx.engine.getActivePlanId()).toBeNull();

        // 验证在存储保护恢复前，新增调度操作被拒绝
        const priRes = await ctx.planManager.setPriorityPlan(planA.id);
        expect(priRes.success).toBe(false);
        expect(priRes.message).toContain('方案保存尚未恢复');

        // 3. 恢复存储环境并重试
        failReadySave = false;
        await ctx.engine.retryPendingWrites();

        // 验证存储保护已解除
        expect(ctx.engine.getState().storageError).toBeNull();

        // 验证方案状态最终成功恢复为 ready
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('ready');
      } finally {
        await ctx.cleanup();
      }
    });

    it('最终专项 4: 临时目录清理成功但 ready 写入失败，释放活动上下文、进入存储保护且支持重试恢复', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-ready-fail', 'ready写入失败任务');
        await ctx.planManager.savePlan(planA);

        const taskDirCreated = deferred<string>();
        const runDeferred = deferred<void>();

        vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
          return {
            ffprobePath: 'ffprobe',
            executeSnapshot: async (_data: any, signal?: AbortSignal) => {
              const managedRoot = path.join(ctx.slices, 'managed');
              const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
              onTaskDir?.(taskDir);
              taskDirCreated.resolve(taskDir);
              if (signal) {
                signal.addEventListener('abort', () => runDeferred.resolve());
              }
              await runDeferred.promise;
              return { success: false, error: 'canceled' };
            },
          };
        });

        // 模拟方案状态持久化为 ready 时抛错
        let failReadySave = true;
        const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
        vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (rec: any) => {
          if (failReadySave && rec.id === planA.id && rec.status === 'ready') {
            throw new Error('EIO: 磁盘损坏无法保存 ready');
          }
          return originalSave(rec);
        });

        // 启动执行
        void ctx.planManager.executePlan(planA.id);
        const taskDir = await taskDirCreated.promise;
        expect(ctx.engine.getActivePlanId()).toBe(planA.id);

        // 触发取消
        const cancelResult = await ctx.planManager.cancelPlan(planA.id);

        // 1. 验证停止结果返回失败（不能假报成功）
        expect(cancelResult.success).toBe(false);
        expect(cancelResult.message).toContain('方案状态保存为 ready 失败');

        // 2. 验证临时目录已被物理删除
        let exists = true;
        try {
          await fs.promises.stat(taskDir);
        } catch (e: any) {
          if (e.code === 'ENOENT') exists = false;
        }
        expect(exists).toBe(false);

        // 3. 验证执行上下文已被干净释放（没有遗留 active，没有残留 runId）
        expect(ctx.engine.getActivePlanId()).toBeNull();
        expect(ctx.engine.getCurrentRunId()).toBeNull();

        // 4. 验证引擎进入存储保护状态且不自动派发
        expect(ctx.engine.getState().storageError).not.toBeNull();

        // 5. 验证方案记录未被错误篡改为 failed，保留 ready 语义
        expect((await ctx.planManager.getPlan(planA.id))?.status).not.toBe('failed');

        // 6. 恢复存储后调用 retryPendingWrites
        failReadySave = false;
        await ctx.engine.retryPendingWrites();

        // 7. 验证存储保护清空，方案最终正确恢复为 ready
        expect(ctx.engine.getState().storageError).toBeNull();
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('ready');
      } finally {
        await ctx.cleanup();
      }
    });
  });

  describe('任务停止清理失败后的状态恢复补强测试 (Cleanup Failure Recovery Tests)', () => {
    it('补强 1: 临时目录清理失败，failed 状态成功保存，任务保持可诊断状态', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-clean-diag', '清理失败诊断任务');
        await ctx.planManager.savePlan(planA);

        const taskDirCreated = deferred<string>();
        const runDeferred = deferred<void>();

        vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
          return {
            ffprobePath: 'ffprobe',
            executeSnapshot: async (_data: any, signal?: AbortSignal) => {
              const managedRoot = path.join(ctx.slices, 'managed');
              const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
              onTaskDir?.(taskDir);
              taskDirCreated.resolve(taskDir);
              if (signal) {
                signal.addEventListener('abort', () => runDeferred.resolve());
              }
              await runDeferred.promise;
              return { success: false, error: 'canceled' };
            },
          };
        });

        // 模拟物理清理失败
        vi.spyOn(ctx.maintenance, 'abandonAndSweep').mockResolvedValue(false);

        // 启动执行
        void ctx.planManager.executePlan(planA.id);
        await taskDirCreated.promise;
        expect(ctx.engine.getActivePlanId()).toBe(planA.id);

        // 触发停止
        const cancelResult = await ctx.planManager.cancelPlan(planA.id);

        // 1. 验证严禁返回停止成功
        expect(cancelResult.success).toBe(false);
        expect(cancelResult.message).toContain('临时资产目录物理清理失败');

        // 2. 验证方案状态被持久化为 failed，保留真实错误诊断
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('failed');
        expect(record?.error).toContain('临时文件清理未完成，请重试');

        // 3. 验证未被错误重置为 ready
        expect(record?.status).not.toBe('ready');

        // 4. 验证执行上下文被干净释放
        expect(ctx.engine.getActivePlanId()).toBeNull();
        expect(ctx.engine.getCurrentRunId()).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });

    it('补强 2: 临时目录清理失败且 failed 状态持久化失败，验证进入存储保护且保留恢复记录', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-clean-persist-fail', '清理且落盘双失败任务');
        await ctx.planManager.savePlan(planA);

        const taskDirCreated = deferred<string>();
        const runDeferred = deferred<void>();

        vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
          return {
            ffprobePath: 'ffprobe',
            executeSnapshot: async (_data: any, signal?: AbortSignal) => {
              const managedRoot = path.join(ctx.slices, 'managed');
              const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
              onTaskDir?.(taskDir);
              taskDirCreated.resolve(taskDir);
              if (signal) {
                signal.addEventListener('abort', () => runDeferred.resolve());
              }
              await runDeferred.promise;
              return { success: false, error: 'canceled' };
            },
          };
        });

        // 1. 模拟物理清理失败
        vi.spyOn(ctx.maintenance, 'abandonAndSweep').mockResolvedValue(false);

        // 2. 模拟持久化 failRecord 失败
        const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
        vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (rec: any) => {
          if (rec.id === planA.id && rec.status === 'failed') {
            throw new Error('EIO: 磁盘写入失败，无法保存 failed 记录');
          }
          return originalSave(rec);
        });

        // 启动执行
        void ctx.planManager.executePlan(planA.id);
        await taskDirCreated.promise;
        expect(ctx.engine.getActivePlanId()).toBe(planA.id);

        // 触发停止
        const cancelResult = await ctx.planManager.cancelPlan(planA.id);

        // 验证停止失败并包含完整诊断
        expect(cancelResult.success).toBe(false);
        expect(cancelResult.message).toContain('临时资产目录物理清理失败且方案状态保存失败');

        // 验证引擎进入存储保护状态
        const state = ctx.engine.getState();
        expect(state.storageError).not.toBeNull();
        expect(state.storageError).toContain('临时资产目录物理清理失败且方案状态保存失败');

        // 验证活动执行上下文已被安全释放
        expect(ctx.engine.getActivePlanId()).toBeNull();
        expect(ctx.engine.getCurrentRunId()).toBeNull();

        // 验证自动派发被禁止
        expect(ctx.engine.getState().activePlanId).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });

    it('补强 3: 恢复磁盘写入后调用 retryPendingWrites()，验证状态正确恢复且不自动重复执行未清理任务', async () => {
      const ctx = await createFixture();
      try {
        const planA = ctx.makeRecord('plan-clean-retry-rec', '清理重试恢复任务');
        await ctx.planManager.savePlan(planA);

        const taskDirCreated = deferred<string>();
        const runDeferred = deferred<void>();

        vi.spyOn(ctx.engine as any, 'executionSnapshot').mockImplementation((_tracker: any, onTaskDir?: any) => {
          return {
            ffprobePath: 'ffprobe',
            executeSnapshot: async (_data: any, signal?: AbortSignal) => {
              const managedRoot = path.join(ctx.slices, 'managed');
              const taskDir = await ctx.maintenance.create(managedRoot, 'task', '');
              onTaskDir?.(taskDir);
              taskDirCreated.resolve(taskDir);
              if (signal) {
                signal.addEventListener('abort', () => runDeferred.resolve());
              }
              await runDeferred.promise;
              return { success: false, error: 'canceled' };
            },
          };
        });

        // 1. 模拟物理清理失败
        vi.spyOn(ctx.maintenance, 'abandonAndSweep').mockResolvedValue(false);

        // 2. 模拟初次持久化 failed 失败
        let failFailedSave = true;
        const originalSave = (ctx.planManager as any).store.save.bind((ctx.planManager as any).store);
        vi.spyOn((ctx.planManager as any).store, 'save').mockImplementation(async (rec: any) => {
          if (failFailedSave && rec.id === planA.id && rec.status === 'failed') {
            throw new Error('EIO: 磁盘损坏无法保存 failed');
          }
          return originalSave(rec);
        });

        // 启动执行并停止
        void ctx.planManager.executePlan(planA.id);
        await taskDirCreated.promise;
        const cancelResult = await ctx.planManager.cancelPlan(planA.id);
        expect(cancelResult.success).toBe(false);
        expect(ctx.engine.getState().storageError).not.toBeNull();

        // 3. 恢复磁盘写入环境
        failFailedSave = false;
        await ctx.engine.retryPendingWrites();

        // 4. 验证存储保护清空
        expect(ctx.engine.getState().storageError).toBeNull();

        // 5. 验证方案状态最终成功落盘为 failed（包含诊断错误），绝不被误置为 ready
        const record = await ctx.planManager.getPlan(planA.id);
        expect(record?.status).toBe('failed');
        expect(record?.error).toContain('临时文件清理未完成，请重试');

        // 6. 验证没有自动重复执行未清理任务（active 为 null，任务保持 failed，没有变成 completed）
        expect(ctx.engine.getActivePlanId()).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });
  });
});
