import path from 'path';
import fs from 'fs';
import { CacheMaintenanceService, externalTemporaryDirectory } from './CacheMaintenanceService';
import { PlanRecord, CutResult, MediaRetentionPlan, CompressConfig, ExecutionStatus, EngineState, PlanSegment, MediaStreamInfo, MediaTime, ExecutionProgress, OutputFilePlan, SpatialConfig, PersistedQueueState, ExecutionCancelResult, ExecutionCancelAllResult } from '../../shared/types';
import { ExecutionProgressTracker, ExecutionStep } from './ExecutionProgress';
import { RetentionDraft } from '../../shared/RetentionDraft';
import { formatTaskTimestamp } from '../../shared/timeUtils';
import { buildCompressArgs, buildScaleFilterArgs, compressVideoCodec } from '../../shared/compressPresets';
import { addTime, subtractTime, ceilMicroseconds, formatMicroseconds, millisecondsTime } from '../../shared/mediaTime';
import { KeyframeProber } from './KeyframeProber';
import { abortError, completeAudioLanguages, fileIdentityAsync, needsTimestampRepair, presentationStart, presentationStartTime, probeFile, ProbedFile, resolveTool, runMediaTool, targetVideoBitRate } from './MediaTools';
import { resolveFormats, resolveNormalizationExtension, retainedStreams } from './MediaFormatResolver';
import { resolveOutputBatch, resolveOutputDirectory } from './OutputPathResolver';
import { buildSpatialFiltergraph, hasSpatialEffects, spatialOutputSize, validateSpatial, Dimension } from '../../shared/spatialFiltergraph';
import { removeMp4Preroll } from './Mp4TimelineRepair';
import { exportPreciseFile, preciseAudioDefaults } from './PreciseExport';
import { createOutputWorkspace, type CloseWorkspace } from './OutputTaskWorkspace';
import { publishOutput, removePublished } from './OutputPublisher';

type Encoder = 'cpu' | 'nvenc' | 'qsv';
type CutPacket = { pts_time?: string; dts_time?: string; flags?: string; data_hash?: string };
const packetMicroseconds = (value?: string) => value && Number.isFinite(Number(value)) ? BigInt(Math.round(Number(value) * 1e6)) : undefined;
const nearWindow = (us: bigint) => `${formatMicroseconds(us > 1000000n ? us - 1000000n : 0n)}%${formatMicroseconds(us + 1000000n)}`;
const isMp4Container = (file: string) => ['.mp4', '.mov', '.m4v'].includes(path.extname(file).toLowerCase());
const mp4TimescaleArgs = (file: string) => isMp4Container(file) ? ['-movie_timescale', '720000'] : [];
type InputProvider = KeyframeProber['input'];
type PreparedSource = Readonly<{ identity: string; info: ProbedFile }>;
type PlanExecutionData = Readonly<{
  plan: MediaRetentionPlan;
  source: Readonly<{ identity: string; info?: ProbedFile }>;
  compressionOnly: boolean;
}>;
type Job = { record: PlanRecord; prober: KeyframeProber; prepared?: PreparedSource };
type ActiveRun = {
  id: symbol;
  job: Job;
  controller: AbortController;
  done: Promise<void>;
  closeWorkspace?: CloseWorkspace;
  final?: PlanRecord;
  cancellation?: Promise<ExecutionCancelResult>;
};
export type PlanStatusListener = (event: { planId: string; status: ExecutionStatus; outputPath?: string; error?: string; record?: PlanRecord }) => void;

export class PlanBusyError extends Error {}

export class MediaCuttingEngine {
  private ffmpegPath: string;
  private ffprobePath: string;
  private queue: Job[] = [];
  private accepted = new Map<string, Job>();
  private submitting = new Map<string, Promise<{ queued: boolean; active: boolean }>>();
  private editingQueue = false;
  private running = false;
  private active: ActiveRun | null = null;
  private savePlanFn?: (record: PlanRecord) => Promise<PlanRecord | void> | PlanRecord | void;
  private onStatusChange?: PlanStatusListener;
  private onStateChange?: (state: EngineState) => void;
  private storageError: string | null = null;
  private pendingFinal: PlanRecord | null = null;
  private readPlan?: (id: string) => PlanRecord | undefined;
  private readers = new Map<string, { listeners: Set<() => void>; record?: PlanRecord; cancelled?: boolean }>();
  setPlanReader(reader: (id: string) => PlanRecord | undefined) { this.readPlan = reader; }
  forgetExecution(id: string) { this.readers.delete(id); }
  subscribeExecution(id: string, listener: () => void) {
    const readers = this.readers.get(id) ?? { listeners: new Set<() => void>() };
    this.readers.set(id, readers);
    readers.listeners.add(listener);
    return () => {
      readers.listeners.delete(listener);
      if (this.readers.get(id) === readers && !readers.listeners.size) this.readers.delete(id);
    };
  }
  getExecutionSnapshot(id: string) {
    const pending = this.pendingFinal?.id === id ? this.pendingFinal : this.pendingCancelReady?.id === id ? this.pendingCancelReady : null;
    const readers = this.readers.get(id);
    const record = pending ?? this.accepted.get(id)?.record ?? readers?.record ?? this.readPlan?.(id);
    const deciding = this.getActivePlanId() === id ? this.active?.final : undefined;
    return structuredClone({
      record, pendingFinal: pending, storageError: this.storageError,
      completedPersisted: !pending && record?.status === 'completed', cancelled: readers?.cancelled === true,
      outputPaths: deciding?.outputPaths ?? record?.outputPaths ?? (record?.status === 'completed' && record.outputPath ? [record.outputPath] : []),
      progress: this.progress?.planId === id ? this.progress : null,
    });
  }
  /** CLI 存储故障只停止本轮工作，不清空待保存结果，也不自动重试。 */
  async stopAfterStorageFailure() { await this.shutdown(); }
  private retryTask: Promise<void> | null = null;
  private closing = false;
  private cachedEncoders = new Map<string, Encoder>();
  private encoderJobs = new Map<string, { promise: Promise<Encoder>; controller: AbortController; consumers: Set<symbol> }>();
  private drainPromise: Promise<void> = Promise.resolve();
  private progress: ExecutionProgress | null = null;
  private queuePaused = false;
  private priorityPlanId: string | null = null;
  private restoredPriorityHeld = false;
  private drainingBarrier: Promise<ExecutionCancelAllResult> | null = null;
  private queueEdits: Promise<unknown> = Promise.resolve();
  private pendingQueueState = false;
  private pendingQueueRollbacks = new Map<string, PlanRecord>();
  private pendingCancelReady: PlanRecord | null = null;
  private pendingCleanupFailed = new Map<string, PlanRecord>();
  private pendingWithdrawals = new Map<string, PlanRecord>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryAttempt = 0;
  private transientFailure = false;
  private readonly retryDelays = [1000, 3000, 10000];
  private saveQueueStateFn?: (state: PersistedQueueState) => Promise<void>;
  private inputProvider?: InputProvider;
  setInputProvider(provider: NonNullable<MediaCuttingEngine['inputProvider']>) { this.inputProvider = provider; }

  private maintenance: CacheMaintenanceService;
  private ownsMaintenance: boolean;
  constructor(preferredPath?: string, saver?: (record: PlanRecord) => any, listener?: PlanStatusListener, maintenance?: CacheMaintenanceService, private readonly autoRetry = false) {
    this.ffmpegPath = resolveTool('ffmpeg', preferredPath);
    this.ffprobePath = resolveTool('ffprobe', preferredPath ? path.join(path.dirname(preferredPath), 'ffprobe.exe') : undefined);
    const base = process.cwd();
    this.ownsMaintenance = !maintenance;
    this.maintenance = maintenance ?? new CacheMaintenanceService(path.join(externalTemporaryDirectory(base), '.cache-maintenance'));
    this.savePlanFn = saver; this.onStatusChange = listener;
  }
  updateTools(ffmpeg?: string, ffprobe?: string) { this.ffmpegPath = resolveTool('ffmpeg', ffmpeg); this.ffprobePath = resolveTool('ffprobe', ffprobe); this.cachedEncoders.clear(); }
  setStatusListener(listener: PlanStatusListener) { this.onStatusChange = listener; }
  setStateListener(listener: (state: EngineState) => void) { this.onStateChange = listener; }
  setPlanSaver(saver: (record: PlanRecord) => Promise<PlanRecord | void> | PlanRecord | void) { this.savePlanFn = saver; }
  getActivePlanId() { return this.active?.job.record.id || null; }
  getQueueLength() { return this.queue.length; }
  isAccepted(id: string) {
    return this.getActivePlanId() === id || this.accepted.has(id) || this.submitting.has(id)
      || this.pendingCancelReady?.id === id || this.pendingQueueRollbacks.has(id) || this.pendingCleanupFailed.has(id);
  }
  getState(): EngineState {
    return {
      activePlanId: this.getActivePlanId(),
      queuedIds: this.queue.map(job => job.record.id),
      queuePaused: this.queuePaused,
      priorityPlanId: this.priorityPlanId,
      storageError: this.storageError && this.pendingQueueState && this.pendingWithdrawals.size
        ? `${this.storageError}。停止决定尚未保存，重启可能执行原队列。` : this.storageError,
      saveRetry: this.storageError ? (this.retryTimer || this.retryTask ? 'retrying' : 'manual') : undefined,
      pendingResultMessage: this.pendingFinal ? this.protectedResult(this.pendingFinal, true).message : undefined,
      progress: this.progress ? { ...this.progress } : null,
    };
  }
  setQueueStateSaver(saver: (state: PersistedQueueState) => Promise<void>) {
    this.saveQueueStateFn = saver;
  }
  private async persistQueueState(paused = this.queuePaused, priority = this.priorityPlanId, queue = this.queue) {
    await this.saveQueueStateFn?.({
      version: 1,
      queuePaused: paused || this.pendingWithdrawals.size > 0,
      queuedIds: queue.map(job => job.record.id),
      priorityPlanId: this.pendingWithdrawals.size ? null : priority,
    });
  }
  initQueueState(paused: boolean, priorityId: string | null, orderedQueuedIds?: string[]) {
    this.queuePaused = paused;
    this.priorityPlanId = priorityId;
    this.restoredPriorityHeld = paused && priorityId !== null;
    if (orderedQueuedIds?.length) {
      const orderMap = new Map(orderedQueuedIds.map((id, index) => [id, index]));
      this.queue.sort((a, b) => {
        const orderA = orderMap.get(a.record.id) ?? 999999;
        const orderB = orderMap.get(b.record.id) ?? 999999;
        return orderA - orderB;
      });
    }
    this.stateChanged();
  }
  private editQueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queueEdits.then(async () => {
      this.editingQueue = true;
      try { return await operation(); }
      finally {
        this.editingQueue = false;
        this.startDrain();
      }
    });
    this.queueEdits = result.catch(() => {});
    return result;
  }
  pauseQueue() { return this.setPaused(true); }
  resumeQueue() { return this.setPaused(false); }
  private setPaused(paused: boolean) {
    return this.editQueue(async () => {
      if (this.drainingBarrier) throw new Error('当前正在执行全部停止');
      if (this.storageError) throw new Error('方案保存尚未恢复，请在方案中心重试保存后再操作');
      if (this.queuePaused === paused) return;
      const priority = paused ? null : this.priorityPlanId;
      const index = priority ? this.queue.findIndex(job => job.record.id === priority) : -1;
      const queue = index > 0 ? this.queue.slice() : this.queue;
      if (index > 0) queue.unshift(...queue.splice(index, 1));
      // 调度决定落盘后才对当前执行循环和界面生效。
      await this.persistQueueState(paused, null, queue);
      this.queuePaused = paused;
      this.priorityPlanId = null;
      this.restoredPriorityHeld = false;
      if (index > 0) {
        const current = this.queue.indexOf(queue[0]);
        if (current > 0) this.queue.unshift(...this.queue.splice(current, 1));
      }
      this.stateChanged();
    });
  }
  isQueuePaused(): boolean { return this.queuePaused; }
  setPriorityPlan(planId: string): Promise<{ success: boolean; message?: string }> {
    return this.editQueue(() => this.prioritize(planId));
  }
  private async prioritize(planId: string): Promise<{ success: boolean; message?: string }> {
    if (this.storageError) {
      return { success: false, message: '方案保存尚未恢复，请在方案中心重试保存后再操作' };
    }
    if (this.drainingBarrier) {
      return { success: false, message: '当前正在执行全部停止，未接受优先任务设置' };
    }
    if (!this.queuePaused) {
      return { success: false, message: '队列未暂停，不可指定手动优先任务' };
    }
    const exists = this.queue.some(j => j.record.id === planId);
    if (!exists) return { success: false, message: '该方案未在排队列表中' };
    if (this.priorityPlanId !== planId) {
      try { await this.persistQueueState(true, planId); }
      catch (error) {
        return { success: false, message: `调度状态持久化失败: ${error instanceof Error ? error.message : String(error)}` };
      }
      this.priorityPlanId = planId;
    }
    this.restoredPriorityHeld = false;
    this.stateChanged();
    return { success: true };
  }
  getPriorityPlanId(): string | null { return this.priorityPlanId; }
  startRestoredQueue() {
    if (!this.queuePaused && this.queue.length) this.startDrain();
  }
  getCurrentRunId(): symbol | null { return this.active?.id ?? null; }
  private clearProgress() { this.progress = null; }
  private stateChanged() {
    this.onStateChange?.(this.getState());
    for (const { listeners } of this.readers.values()) for (const listener of listeners) listener();
  }
  private async persist(record: PlanRecord) { await this.savePlanFn?.(record); }
  private notify(record: PlanRecord, cancelled = false) {
    const readers = this.readers.get(record.id);
    if (readers) {
      readers.record = record;
      readers.cancelled = cancelled;
    }
    this.onStatusChange?.({ planId: record.id, status: record.status, record: structuredClone(record), outputPath: record.outputPath || undefined, error: record.error });
    for (const listener of readers?.listeners ?? []) listener();
  }
  submitPlan(record: PlanRecord, prober: KeyframeProber): Promise<{ queued: boolean; active: boolean }> {
    if (this.drainingBarrier) return Promise.reject(new Error('当前正在执行全部停止，未接受新任务'));
    const pending = this.submitting.get(record.id); if (pending) return pending;
    if (this.accepted.has(record.id)) return Promise.resolve({ queued: this.getActivePlanId() !== record.id, active: this.getActivePlanId() === record.id });
    const task = this.editQueue(async () => {
      if (this.closing) throw new Error('应用正在退出，未接受新任务');
      if (this.storageError) throw new Error('方案保存尚未恢复，请在方案中心重试保存后再提交');
      const snapshot = structuredClone(record); snapshot.status = 'queued'; delete snapshot.error;
      delete snapshot.outputPaths;
      delete snapshot.resolvedEncoder;
      delete snapshot.skipReason;
      snapshot.completedAt = null;
      snapshot.outputPath = snapshot.compressionOnly ? null : '';
      if (snapshot.compressionOnly) {
        snapshot.totalDurationMs = null; snapshot.keptDurationMs = null;
      }
      await this.persist(snapshot);
      const job: Job = { record: snapshot, prober };
      this.accepted.set(record.id, job); this.queue.push(job); this.notify(snapshot); this.stateChanged();
      try {
        await this.persistQueueState();
      } catch (queueErr) {
        this.queue = this.queue.filter(j => j.record.id !== record.id);
        this.accepted.delete(record.id);
        // 重新导出或重试入队失败时，也要保留上次成品路径、完成时间或失败原因。
        const rolledBack = structuredClone(record);
        try {
          await this.persist(rolledBack);
          this.notify(rolledBack);
        } catch (compensateErr) {
          const diag = `任务提交快照持久化失败 (${queueErr instanceof Error ? queueErr.message : String(queueErr)})，且补偿回滚方案记录为 ${rolledBack.status} 失败 (${compensateErr instanceof Error ? compensateErr.message : String(compensateErr)})`;
          this.pendingQueueRollbacks.set(record.id, rolledBack);
          this.blockStorage(compensateErr, diag);
          throw new Error(`任务提交失败且方案补偿未完成，引擎已进入存储保护：${diag}`);
        }
        this.stateChanged();
        throw new Error(`任务提交失败，队列快照持久化未完成：${queueErr instanceof Error ? queueErr.message : String(queueErr)}`);
      }
    }).then(() => ({ queued: this.getActivePlanId() !== record.id, active: this.getActivePlanId() === record.id }));
    this.submitting.set(record.id, task);
    void task.finally(() => this.submitting.delete(record.id)).catch(() => {});
    return task;
  }
  loadQueuedPlan(record: PlanRecord, prober: KeyframeProber) {
    if (this.accepted.has(record.id)) return;
    const job = { record, prober };
    this.accepted.set(record.id, job);
    this.queue.push(job);
    this.notify(record);
  }
  get storageIssue() { return this.storageError; }

  /** 队列编辑串行，记录落盘前保留恢复所需的顺序与优先项。 */
  deleteWithQueue(id: string, removeRecord: () => Promise<boolean>): Promise<boolean> {
    return this.editQueue(() => this.deleteQueuedRecord(id, removeRecord));
  }
  private async deleteQueuedRecord(id: string, removeRecord: () => Promise<boolean>) {
    if (this.drainingBarrier || this.getActivePlanId() === id || this.hasPendingFinal(id) || this.pendingCancelReady?.id === id
      || this.pendingQueueRollbacks.has(id) || this.pendingCleanupFailed.has(id) || this.submitting.has(id)) {
      throw new PlanBusyError('方案正在处理或保存，完成后可删除');
    }
    const index = this.queue.findIndex(job => job.record.id === id);
    if (this.storageError) throw new Error(this.storageError);
    if (index < 0) return removeRecord();
    const [job] = this.queue.splice(index, 1);
    const prevPriority = this.priorityPlanId;
    if (this.priorityPlanId === id) this.priorityPlanId = null;
    this.stateChanged();
    let removedFromSnapshot = false;
    try {
      await this.persistQueueState();
      removedFromSnapshot = true;
      const removed = await removeRecord();
      this.accepted.delete(id);
      return removed;
    } catch (err) {
      this.queue.splice(index, 0, job);
      this.accepted.set(id, job);
      this.priorityPlanId = prevPriority;
      this.stateChanged();
      if (!removedFromSnapshot) throw err;
      try { await this.persistQueueState(); }
      catch (restoreError) {
        const message = `删除失败：${String(err)}。恢复队列快照失败：${String(restoreError)}`;
        this.queueStateWriteFailed(restoreError, message);
        throw new Error(message);
      }
      throw err;
    }
  }
  async cancelQueuedPlan(id: string): Promise<ExecutionCancelResult> {
    return this.editQueue(() => this.removeAndReset(id));
  }
  private async removeAndReset(id: string): Promise<ExecutionCancelResult> {
    if (this.drainingBarrier) return { success: false, outcome: 'skipped', message: '当前正在执行全部停止' };
    if (this.getActivePlanId() === id) return { success: false, outcome: 'skipped', message: '方案正在处理中，请使用停止导出' };
    const index = this.queue.findIndex(job => job.record.id === id);
    if (index < 0) return { success: false, outcome: 'skipped', message: '方案未在排队列表中' };
    const pending = this.pendingWithdrawals.get(id);
    if (pending) {
      try {
        await this.withdrawStopped(pending);
        await this.persistQueueState();
        this.pendingQueueState = false;
        this.clearStorageIfSaved();
        this.stateChanged();
        return { success: true, outcome: 'cancelled' };
      } catch (error) {
        this.blockStorage(error);
        return { success: false, message: this.storageError! };
      }
    }
    const [job] = this.queue.splice(index, 1);
    const prevPriority = this.priorityPlanId;
    if (this.priorityPlanId === id) this.priorityPlanId = null;

    const originalRecord = structuredClone(job.record);
    const readyRecord: PlanRecord = { ...job.record, status: 'ready', error: undefined };
    let planPersisted = false;

    try {
      await this.persist(readyRecord);
      planPersisted = true;
      await this.persistQueueState();
    } catch (err: any) {
      this.queue.splice(index, 0, job);
      this.priorityPlanId = prevPriority;
      if (planPersisted) {
        try {
          await this.persist(originalRecord);
        } catch (compensateErr) {
          this.pendingQueueRollbacks.set(id, originalRecord);
          this.pendingQueueState = true;
          this.blockStorage(compensateErr);
        }
      }
      this.stateChanged();
      return {
        success: false,
        message: `移出队列失败，调度状态持久化未完成已恢复队列：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    this.pendingQueueRollbacks.delete(id);
    this.accepted.delete(id);
    this.notify(readyRecord, true);
    this.stateChanged();
    return { success: true, outcome: 'cancelled' };
  }
  cancelActivePlan(id: string): Promise<ExecutionCancelResult> {
    const run = this.active;
    if (run?.job.record.id !== id) {
      const pending = this.pendingFinal;
      return Promise.resolve(pending?.id === id
        ? this.protectedResult(pending, true)
        : { success: false, message: '方案当前未在执行' });
    }
    if (!run.cancellation) {
      run.cancellation = this.finishCancellation(run);
      if (!run.final) run.controller.abort();
    }
    return run.cancellation;
  }
  hasPendingFinal(id: string) { return this.pendingFinal?.id === id; }

  private protectedResult(record: PlanRecord, pending: boolean): ExecutionCancelResult {
    const outputPaths = record.outputPaths ?? (record.outputPath ? [record.outputPath] : []);
    const result = record.status === 'completed' ? record.skipReason || '方案已完成' : `导出失败：${record.error || '任务执行失败'}`;
    const extraPaths = outputPaths.filter(file => !result.includes(file));
    const files = extraPaths.length ? `，已保留成品：${extraPaths.join('、')}` : '';
    return {
      success: !pending && record.status === 'completed',
      outcome: pending ? 'pending-final' : record.status === 'completed' ? 'completed' : 'failed',
      error: record.status === 'failed' ? record.error : undefined,
      message: `${result}${files}${pending ? '。结果已保留，请重试保存' : ''}`,
      outputPaths,
    };
  }

  private clearRun(run: ActiveRun) {
    if (this.active !== run) return;
    this.active = null;
    this.clearProgress();
  }

  private async finishCancellation(run: ActiveRun): Promise<ExecutionCancelResult> {
    await run.done;
    if (run.final) return this.protectedResult(run.final, this.pendingFinal === run.final);
    const { job, closeWorkspace } = run;
    const id = job.record.id;
    let cleanupSuccess = true;
    if (closeWorkspace) {
      try { cleanupSuccess = await closeWorkspace(); }
      catch (error) {
        cleanupSuccess = false;
        console.warn('临时资产目录清理失败：', error);
      }
    }

    const message = '导出已停止，临时文件清理未完成。' + (job.record.requestedOutputPath ? '' : '点击“重试剪辑”会重新导出。');
    const record: PlanRecord = cleanupSuccess
      ? { ...job.record, status: 'ready', error: undefined }
      : { ...job.record, status: 'failed', error: message };
    try {
      await this.persist(record);
      this.accepted.delete(id);
      this.notify(record, cleanupSuccess);
    } catch (error) {
      this.accepted.delete(id);
      if (cleanupSuccess) this.pendingCancelReady = record;
      else this.pendingCleanupFailed.set(id, record);
      const reason = cleanupSuccess ? '已停止，但方案状态保存为 ready 失败' : '临时资产目录物理清理失败且方案状态保存失败';
      this.blockStorage(error, `方案 ${id} ${reason}：${String(error)}`);
      return { success: false, message: `${reason}，请重试保存` };
    } finally {
      this.clearRun(run);
      this.stateChanged();
      this.startDrain();
    }

    if (!cleanupSuccess) return { success: false, message };
    const outputPaths = record.outputPaths ?? [];
    return {
      success: true,
      outcome: 'cancelled',
      outputPaths,
      message: outputPaths.length ? `任务已停止，已保留完整成品：${outputPaths.join('、')}` : undefined,
    };
  }

  cancelAll(): Promise<ExecutionCancelAllResult> {
    if (this.drainingBarrier) return this.drainingBarrier;
    const activeId = this.getActivePlanId();
    this.clearRetryTimer();
    const queueEdits = this.queueEdits;
    const existingRetry = this.retryTask;
    const finalBeforeRetry = this.pendingFinal;
    const stopping = Promise.resolve().then(async () => {
      await queueEdits;
      await existingRetry?.catch(() => {});
      return this.finishCancelAll(activeId, cancellation, finalBeforeRetry);
    }).finally(() => {
      this.drainingBarrier = null;
      this.scheduleRetry();
      this.stateChanged();
    });
    this.drainingBarrier = stopping;
    const cancellation = activeId ? this.cancelActivePlan(activeId) : undefined;
    return stopping;
  }

  private async finishCancelAll(activeId: string | null, cancellation: Promise<ExecutionCancelResult> | undefined, finalBeforeRetry: PlanRecord | null): Promise<ExecutionCancelAllResult> {
    const active = await cancellation;
    const pendingFinal = this.pendingFinal;
    const final = pendingFinal ?? finalBeforeRetry;
    let activeCancelled = false;
    const pendingFinalPreserved = pendingFinal !== null;
    let dequeuedCount = 0;
    const failedPlanIds: string[] = [];
    const errors: string[] = [];
    const messages: string[] = [];
    const exportFailures: NonNullable<ExecutionCancelAllResult['exportFailures']> = [];
    if (final && final.id !== activeId) {
      const result = this.protectedResult(final, final === pendingFinal);
      messages.push(result.message!);
      if (result.error) exportFailures.push({ planId: final.id, error: result.error, outputPaths: result.outputPaths ?? [] });
    }
    if (activeId && active) {
      const result = active.outcome === 'pending-final' && final?.id === activeId
        ? this.protectedResult(final, final === pendingFinal)
        : active;
      activeCancelled = result.outcome === 'cancelled';
      if (result.error) {
        exportFailures.push({ planId: activeId, error: result.error, outputPaths: result.outputPaths ?? [] });
      }
      if (result.outcome) {
        if (result.message) messages.push(result.message);
      } else if (!result.success) {
        failedPlanIds.push(activeId);
        if (result.message) errors.push(`${activeId}: ${result.message}`);
      }
    }

    const queuedJobs = this.queue;
    this.queue = [];
    this.priorityPlanId = null;
    this.restoredPriorityHeld = false;
    for (const job of queuedJobs) {
      const readyRecord: PlanRecord = { ...job.record, status: 'ready', error: undefined };
      this.pendingQueueRollbacks.delete(job.record.id);
      try {
        await this.persist(readyRecord);
        this.pendingWithdrawals.delete(job.record.id);
        this.accepted.delete(job.record.id);
        this.notify(readyRecord, true);
        dequeuedCount++;
      } catch (error) {
        this.queue.push(job);
        this.pendingWithdrawals.set(job.record.id, readyRecord);
        this.blockStorage(error, `《${job.record.title}》尚未撤回：${String(error)}`);
        failedPlanIds.push(job.record.id);
        errors.push(`${job.record.title || job.record.id}: ${String(error)}`);
      }
    }

    try {
      await this.persistQueueState();
      this.pendingQueueState = false;
      this.clearStorageIfSaved();
    } catch (error) {
      failedPlanIds.push('queue_state');
      const message = `队列快照写入失败：${String(error)}`;
      errors.push(`${message}。停止决定未完整保存，重启可能执行原队列`);
      this.queueStateWriteFailed(error, message);
    }

    this.stateChanged();
    const success = failedPlanIds.length === 0;
    if (!success) messages.push(`全部停止未完全成功：${errors.join('；')}`);
    if (messages.length) messages.push(`本次停止 ${Number(activeCancelled) + dequeuedCount} 项`);
    return {
      success,
      activeCancelled,
      pendingFinalPreserved,
      dequeuedCount,
      message: messages.length ? messages.join('。') : undefined,
      failedPlanIds: failedPlanIds.length ? failedPlanIds : undefined,
      errors: errors.length ? errors : undefined,
      exportFailures: exportFailures.length ? exportFailures : undefined,
    };
  }
  private startDrain() {
    if (this.running || this.storageError || this.closing || this.drainingBarrier || this.active) return;
    if (this.nextDispatchIndex() < 0) return;
    this.running = true;
    this.drainPromise = this.drain().finally(() => {
      this.running = false;
      this.stateChanged();
      this.startDrain();
    });
  }
  private clearRetryTimer() {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
  private async withdrawStopped(record: PlanRecord) {
    await this.persist(record);
    this.pendingWithdrawals.delete(record.id);
    this.queue = this.queue.filter(job => job.record.id !== record.id);
    this.accepted.delete(record.id);
    this.pendingQueueState = true;
    this.notify(record, true);
  }
  private hasPendingWrites() {
    return Boolean(this.pendingFinal || this.pendingCancelReady || this.pendingCleanupFailed.size
      || this.pendingQueueRollbacks.size || this.pendingWithdrawals.size || this.pendingQueueState);
  }
  private scheduleRetry() {
    if (!this.autoRetry || this.closing || this.retryTimer || this.retryTask || this.drainingBarrier
        || !this.transientFailure || !this.hasPendingWrites() || this.retryAttempt >= this.retryDelays.length) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.retryAttempt++;
      void this.retryPendingWrites().catch(() => { /* 失败原因和下一次尝试由补存入口统一处理。 */ });
    }, this.retryDelays[this.retryAttempt]);
  }
  private clearStorageIfSaved() {
    if (this.hasPendingWrites()) return;
    this.clearRetryTimer();
    this.retryAttempt = 0;
    this.transientFailure = false;
    this.storageError = null;
  }
  private blockStorage(error: unknown, detail = error instanceof Error ? error.message : String(error)) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const temporary = code === 'EBUSY' || code === 'EAGAIN';
    if (!this.storageError || this.retryTask || !temporary) this.transientFailure = temporary;
    if (!this.transientFailure) this.clearRetryTimer();
    this.storageError = `方案持久化失败：${detail}`;
    this.scheduleRetry();
    this.stateChanged();
  }
  queueStateWriteFailed(error: unknown, detail?: string) {
    this.pendingQueueState = true;
    this.blockStorage(error, detail);
  }
  pendingWriteSummary() {
    if (!this.hasPendingWrites()) return '';
    const records = [this.pendingFinal, this.pendingCancelReady, ...this.pendingCleanupFailed.values(),
      ...this.pendingQueueRollbacks.values(), ...this.pendingWithdrawals.values()];
    const lines = records.flatMap(record => record
      ? [`《${record.title}》${this.pendingWithdrawals.has(record.id) ? '尚未撤回' : '状态尚未保存'}`, ...(record.outputPaths ?? [])] : []);
    if (this.pendingQueueState) lines.push('队列更改尚未保存，重启可能执行原队列。');
    return [...lines, '退出会丢失尚未保存的更改，已发布的文件会保留。'].join('\n');
  }
  private nextDispatchIndex() {
    if (this.editingQueue || this.pendingWithdrawals.size) return -1;
    if (this.queuePaused && this.restoredPriorityHeld) return -1;
    const index = this.queuePaused ? this.queue.findIndex(job => job.record.id === this.priorityPlanId) : 0;
    const job = this.queue[index];
    return job ? index : -1;
  }

  private async drain(): Promise<void> {
    while (!this.closing && !this.storageError && !this.drainingBarrier && !this.active) {
      const priority = this.priorityPlanId;
      const index = this.nextDispatchIndex();
      if (index < 0) break;
      const [job] = this.queue.splice(index, 1);
      if (job.record.id === priority) this.priorityPlanId = null;
      let finish!: () => void;
      const run: ActiveRun = {
        id: Symbol(),
        job,
        controller: new AbortController(),
        done: new Promise<void>(resolve => { finish = resolve; }),
      };
      this.active = run;
      const signal = run.controller.signal;
      const interrupted = () => this.active !== run || signal.aborted;
      const restore = (error: unknown) => {
        this.queue.splice(index, 0, job);
        if (priority === job.record.id && !this.priorityPlanId) this.priorityPlanId = priority;
        this.queueStateWriteFailed(error);
      };

      try {
        this.stateChanged();
        try {
          await this.persistQueueState();
          if (interrupted()) return;
          const processing = { ...job.record, status: 'processing' as const };
          await this.persist(processing);
          if (interrupted()) return;
          job.record = processing;
        } catch (error) {
          if (!interrupted()) restore(error);
          return;
        }

        const processing = job.record;
        this.notify(processing);
        const tracker = new ExecutionProgressTracker(processing.id, value => {
          if (this.active === run) {
            this.progress = value;
            this.stateChanged();
          }
        });
        let final: PlanRecord;
        try {
          if (interrupted()) return;
          if (!processing.compressionOnly && !processing.sourceIdentity) throw new Error('素材对应关系待确认，请回载方案确认后执行');
          if (processing.sourceIdentity && processing.sourceIdentity !== await fileIdentityAsync(processing.sourcePath)) throw new Error('排队期间素材已变化，原方案切点未执行');
          if (interrupted()) return;
          const execution = this.executionSnapshot(tracker, close => { run.closeWorkspace = close; });
          let plan: MediaRetentionPlan;
          let source: PlanExecutionData['source'];
          if (processing.compressionOnly) {
            const identity = await fileIdentityAsync(processing.sourcePath);
            if (interrupted()) return;
            const prepared = { identity, info: job.prepared?.identity === identity ? job.prepared.info : await probeFile(processing.sourcePath, execution.ffprobePath, signal, 'open') };
            if (await fileIdentityAsync(processing.sourcePath) !== identity) throw new Error('检查期间素材发生变化，请重试');
            if (interrupted()) return;
            processing.totalDurationMs = prepared.info.durationMs; processing.keptDurationMs = prepared.info.durationMs;
            job.prepared = prepared; source = prepared;
            try { await this.persist(processing); }
            catch (error) {
              if (!interrupted()) restore(error);
              return;
            }
            if (interrupted()) return;
            this.notify(processing);
            plan = { version: '1.0', title: processing.title, sourcePath: processing.sourcePath,
              outputPath: '', durationMs: prepared.info.durationMs, totalKeptDurationMs: prepared.info.durationMs,
              stripOriginalCover: processing.stripOriginalCover !== false,
              compress: processing.compress, outputs: [{ segmentIds: [], planSegments: [], spatialSegments: [] }], blockers: [] };
          } else {
            // 指定完整输出路径的命令行剪切已在提交前复查过异常索引。
            const meta = await job.prober.probe(processing.sourcePath, signal, !processing.requestedOutputPath);
            if (interrupted()) return;
            if (meta.sourceIdentity !== processing.sourceIdentity) throw new Error('读取期间素材已变化，原方案切点未执行');
            source = { identity: processing.sourceIdentity! };
            const draft = RetentionDraft.fromRecord(processing, meta.durationMs);
            plan = draft.toPlan(meta.keyframes, { outputPath: processing.outputPath || processing.sourcePath, stripOriginalCover: processing.stripOriginalCover !== false, title: processing.title, keyframePoints: meta.keyframePoints });
          }
          if (interrupted()) return;
          plan.requestedOutputPath = processing.requestedOutputPath;
          const result = await execution.executeSnapshot({ plan, source, compressionOnly: processing.compressionOnly === true }, signal);
          const outputPaths = result.outputPaths ?? (result.success && result.outputPath ? [result.outputPath] : []);
          const outputPath = outputPaths[0] ?? (processing.compressionOnly ? null : '');
          final = result.success
            ? { ...processing, status: 'completed', outputPath, outputPaths, skipReason: result.skipReason, resolvedEncoder: result.resolvedEncoder, completedAt: new Date().toISOString(), error: undefined }
            : { ...processing, status: 'failed', outputPath, outputPaths, resolvedEncoder: undefined, completedAt: null, error: result.error || '剪辑失败' };
        } catch (error) {
          const failed = { status: 'failed' as const, outputPaths: [], completedAt: null, resolvedEncoder: undefined, error: error instanceof Error ? error.message : String(error) };
          final = processing.compressionOnly ? { ...processing, ...failed, outputPath: null } : { ...processing, ...failed, outputPath: '' };
        }

        if (interrupted()) {
          if (final.outputPaths?.length) job.record = { ...job.record, outputPath: final.outputPaths[0], outputPaths: final.outputPaths };
          return;
        }

        run.final = final;
        if (final.status === 'completed') tracker.saving(); else tracker.failed();
        try {
          await this.persist(final);
          this.accepted.delete(final.id);
          this.notify(final);
        } catch (error) {
          this.pendingFinal = final;
          this.blockStorage(error);
        }
      } finally {
        if (!run.cancellation || run.final) this.clearRun(run);
        finish();
        this.stateChanged();
      }
    }
  }
  retryPendingWrites(): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (this.drainingBarrier) return this.drainingBarrier.then(() => this.retryPendingWrites());
    if (this.retryTask) return this.retryTask;
    this.clearRetryTimer();
    this.retryTask = this.editQueue(async () => {
      // 全部停止留下的撤回决定优先于旧排队记录，失败时继续保留暂停快照。
      try {
        for (const record of this.pendingWithdrawals.values()) await this.withdrawStopped(record);
      } finally {
        if (this.pendingQueueState && this.pendingWithdrawals.size) {
          await this.persistQueueState();
          this.pendingQueueState = false;
        }
      }
      const pending = this.pendingFinal;
      const pendingCancel = this.pendingCancelReady;
      if (pending) {
        await this.persist(pending);
        if (this.pendingFinal === pending) {
          this.accepted.delete(pending.id);
          this.notify(pending);
          this.pendingFinal = null;
          this.clearProgress();
        }
      }
      if (pendingCancel) {
        await this.persist(pendingCancel);
        if (this.pendingCancelReady === pendingCancel) {
          this.notify(pendingCancel, true);
          this.pendingCancelReady = null;
        }
      }
      for (const rec of this.pendingQueueRollbacks.values()) {
        await this.persist(rec);
        this.pendingQueueRollbacks.delete(rec.id);
        this.notify(rec);
      }
      for (const rec of this.pendingCleanupFailed.values()) {
        await this.persist(rec);
        this.pendingCleanupFailed.delete(rec.id);
        this.notify(rec);
      }
      if (this.pendingQueueState) {
        await this.persistQueueState();
        this.pendingQueueState = false;
      }
      this.clearStorageIfSaved();
    }).catch(error => {
      this.blockStorage(error);
      throw error;
    }).finally(() => {
      this.retryTask = null;
      this.scheduleRetry();
      this.stateChanged();
    });
    this.stateChanged();
    return this.retryTask;
  }
  beginShutdown() {
    this.closing = true;
    this.clearRetryTimer();
  }
  async shutdown() {
    this.beginShutdown();
    if (!this.active?.final) this.active?.controller.abort();
    const probes = [...this.encoderJobs.values()].map(job => { job.controller.abort(); return job.promise.catch(() => {}); });
    await this.queueEdits; await this.drainPromise; await this.active?.cancellation; await this.drainingBarrier; await this.retryTask?.catch(() => {}); await Promise.all(probes);
    if (this.ownsMaintenance) await this.maintenance.close();
  }

  async probeEncoderSupport(config: CompressConfig = { enabled: true, preset: 'balanced' }, signal?: AbortSignal): Promise<Encoder> {
    return this.probeEncoderSupportFor(this.ffmpegPath, config, signal);
  }
  private async probeEncoderSupportFor(ffmpegPath: string, config: CompressConfig, signal?: AbortSignal): Promise<Encoder> {
    if (signal?.aborted) throw abortError();
    if (config.hardwareAcceleration === false || config.encoder === 'cpu') return 'cpu';
    const requested = config.encoder || 'auto';
    const key = `${ffmpegPath}:${compressVideoCodec(config.preset, 'nvenc')}:${compressVideoCodec(config.preset, 'qsv')}:${requested}`;
    const existing = this.cachedEncoders.get(key); if (existing) return existing;
    let job = this.encoderJobs.get(key);
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController(), executable = ffmpegPath;
      const promise = (async (): Promise<Encoder> => {
      const choices: Encoder[] = requested === 'auto' ? ['nvenc', 'qsv'] : [requested as Encoder];
      for (const encoder of choices) {
        const target = compressVideoCodec(config.preset, encoder);
        try {
          await runMediaTool(executable, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x144:r=25:d=0.12', '-c:v', `${target}_${encoder}`, '-f', 'null', '-'], { timeoutMs: 12000, signal: controller.signal });
          return encoder;
        } catch { if (controller.signal.aborted) throw abortError(); if (requested !== 'auto') throw new Error(`指定的 ${encoder.toUpperCase()} ${target.toUpperCase()} 编码器不可用，请选择自动或 CPU`); }
      }
      return 'cpu';
      })().then(encoder => { if (!controller.signal.aborted) this.cachedEncoders.set(key, encoder); return encoder; }).finally(() => { if (this.encoderJobs.get(key)?.controller === controller) this.encoderJobs.delete(key); });
      job = { promise, controller, consumers: new Set() }; this.encoderJobs.set(key, job);
    }
    const currentJob = job, consumer = Symbol(); currentJob.consumers.add(consumer);
    return new Promise<Encoder>((resolve, reject) => {
      const cleanup = () => { currentJob.consumers.delete(consumer); signal?.removeEventListener('abort', cancel); };
      const cancel = () => {
        currentJob.consumers.delete(consumer);
        if (!currentJob.consumers.size) currentJob.controller.abort();
        else { cleanup(); reject(abortError()); }
      };
      signal?.addEventListener('abort', cancel, { once: true });
      currentJob.promise.then(encoder => { cleanup(); if (signal?.aborted) reject(abortError()); else resolve(encoder); }, error => { cleanup(); reject(error); });
    });
  }
  private executionSnapshot(tracker?: ExecutionProgressTracker, onCreated?: (close: CloseWorkspace) => void): PlanExecution {
    const ffmpegPath = this.ffmpegPath;
    return new PlanExecution(ffmpegPath, this.ffprobePath, this.maintenance,
      (config, signal) => this.probeEncoderSupportFor(ffmpegPath, config, signal), this.inputProvider, tracker, onCreated);
  }
  executeRawPlan(data: PlanExecutionData, signal?: AbortSignal): Promise<CutResult> { return this.executionSnapshot().executeSnapshot(data, signal); }
  async compressFile(input: string, output: string, config: CompressConfig, encoder: Encoder = 'cpu', signal?: AbortSignal, spatialFilterArgs?: string[], progressKey?: string, cpuRetry = false, stripCover = false, prepared?: ProbedFile): Promise<void> {
    const execution = this.executionSnapshot();
    const info = prepared ?? await probeFile(input, execution.ffprobePath, signal, 'open');
    return execution.compressFile(input, output, config, encoder, signal, { spatialFilterArgs, progressKey, cpuRetry, stripCover, prepared: info });
  }
  resolveSafeSingleOutputPath(candidate: string, source: string, title?: string) { return resolveOutputBatch({ directory: path.dirname(candidate), source, extension: path.extname(candidate) || path.extname(source), title })[0]; }
  resolveSafeSegmentPaths(directory: string, _base: string, extension: string, count: number, source: string, title?: string) { return resolveOutputBatch({ directory, source, extension, count, title, segmented: true }); }
}

/** 单次导出固定配置并借用共享资源，队列与共享服务的关闭责任仍归原引擎。 */
class PlanExecution {
  private targetRate?: number;
  constructor(
    private readonly ffmpegPath: string,
    readonly ffprobePath: string,
    private readonly maintenance: CacheMaintenanceService,
    private readonly probeEncoderSupport: (config: CompressConfig, signal?: AbortSignal) => Promise<Encoder>,
    private readonly inputProvider?: InputProvider,
    private readonly tracker?: ExecutionProgressTracker,
    private readonly onCreated?: (close: CloseWorkspace) => void,
  ) {}
  private async runStep(key: string | undefined, args: string[], durationMs: number, signal?: AbortSignal, cpuRetry = false) {
    if (!this.tracker || !key) { await runMediaTool(this.ffmpegPath, args, { signal }); return; }
    const onOutput = this.tracker.start(key, durationMs, cpuRetry);
    // 这些输出均以零为时间原点：普通命令由 FFmpeg 重置输入起点，整理命令显式 start_at_zero。
    await runMediaTool(this.ffmpegPath, ['-progress', 'pipe:1', '-nostats', ...args], { signal, captureOutput: false, onOutput });
    this.tracker.complete(key);
  }
  async compressFile(input: string, output: string, config: CompressConfig, encoder: Encoder, signal: AbortSignal | undefined, options: {
    spatialFilterArgs?: string[]; progressKey?: string; cpuRetry?: boolean; stripCover?: boolean; prepared?: ProbedFile; preserveFrameTimes?: boolean;
  }): Promise<void> {
    const { spatialFilterArgs, progressKey, cpuRetry, stripCover = false, prepared, preserveFrameTimes } = options;
    const info = prepared || await probeFile(input, this.ffprobePath, signal, 'output');
    const targetRate = config.targetSizePercent === undefined ? undefined
      : this.targetRate ?? await targetVideoBitRate(input, info, config.targetSizePercent, this.ffprobePath, signal);
    await this.runStep(progressKey, buildCompressArgs(input, output, config, encoder, { streams: retainedStreams(info.streams, stripCover), stripCover: false, spatialFilterArgs, targetVideoBitRate: targetRate, preserveFrameTimes }), info.durationMs, signal, cpuRetry);
  }
  private async cutPackets(file: string, stream: string, interval: string, signal?: AbortSignal): Promise<CutPacket[]> {
    const json = await runMediaTool(this.ffprobePath, ['-v', 'error', '-select_streams', stream, '-read_intervals', interval, '-show_packets', '-show_data_hash', 'crc32', '-show_entries', 'packet=pts_time,dts_time,flags,data_hash', '-of', 'json', file], { signal, timeoutMs: 30000 });
    return JSON.parse(json).packets || [];
  }
  private async cut(source: string, segment: PlanSegment, output: string, streams: MediaStreamInfo[], signal?: AbortSignal, offset = millisecondsTime(0), progressKey?: string, prepared?: ProbedFile) {
    let startUs = ceilMicroseconds(addTime(segment.seekTime || millisecondsTime(segment.safeRange.startMs), offset));
    if (startUs < 0n) startUs = 0n;
    const endUs = ceilMicroseconds(addTime(millisecondsTime(segment.safeRange.endMs), offset));
    if (endUs <= startUs) throw new Error('保留区间没有有效时长');
    const info = prepared || await probeFile(source, this.ffprobePath, signal);
    const originUs = ceilMicroseconds(info.origin);
    // 音频可能比首幅视频更早；保留片头时以首幅视频核验关键帧，不能把公共零点当作视频包。
    const targetUs = originUs + (startUs === 0n && !segment.seekTime ? ceilMicroseconds(millisecondsTime(info.videoStartMs)) : startUs);
    const endTargetUs = originUs + endUs;
    // 只在执行裁剪时读取起点和终点附近的包；用关键帧 DTS 定位，避免 B 帧导致退到前一个 GOP。
    const packets = await this.cutPackets(source, String(info.videoIndex), `${nearWindow(targetUs)},${nearWindow(endTargetUs)}`, signal);
    const key = packets.find(p => p.flags?.includes('K') && Math.abs(Number(p.pts_time) * 1e6 - Number(targetUs)) <= 2);
    if (!key?.data_hash) throw new Error('未找到方案指定的关键帧，已停止导出，请重新分析素材');
    let inputSeek: string[] = [], outputSeek: string[] = [], durationUs = endUs, decodeUs: bigint | undefined;
    if (Number.isFinite(Number(key.dts_time))) {
      decodeUs = BigInt(Math.round(Number(key.dts_time) * 1e6));
      if (decodeUs > originUs) inputSeek = ['-seek2any', '1', '-seek_timestamp', '1', '-ss', formatMicroseconds(decodeUs)];
      outputSeek = ['-ss', formatMicroseconds(decodeUs)];
      durationUs = endUs + originUs - decodeUs;
    } else {
      // 有 B 帧的 MKV 可能省略首包 DTS。只有实际文件首包就是目标时才能顺序复制。
      const [head] = await this.cutPackets(source, String(info.videoIndex), '%+#1', signal);
      if (!head?.flags?.includes('K') || head.pts_time !== key.pts_time || head.data_hash !== key.data_hash) {
        throw new Error('目标关键帧缺少解码时间，无法可靠定位，已停止导出');
      }
      inputSeek = ['-start_at_zero'];
    }
    // 复制按解码顺序截断，会带出结束点之后、解码较早的画面，拼接后出现时间回退或闪现已删除内容。
    // 只丢弃最后一个结束点前画面之后的尾包；排在它前面的越界画面可能被保留画面参考，不能删除。
    // 输出端 -ss 配合 -copyts 时，滤镜看到的时间为原片时间减去关键帧 DTS；缺少 DTS 的顺序复制保持原行为。
    let tail: { keep: CutPacket; verifyFromUs: bigint; trimArgs: string[] } | undefined;
    const videoOutput = streams.findIndex(stream => stream.index === info.videoIndex);
    if (decodeUs !== undefined && videoOutput >= 0) {
      const findTailBoundary = (list: CutPacket[]) => {
        let last = -1;
        list.forEach((packet, index) => { const pts = packetMicroseconds(packet.pts_time); if (pts !== undefined && pts < endTargetUs) last = index; });
        const keep = last >= 0 ? list[last] : undefined, next = last >= 0 ? list[last + 1] : undefined;
        const keepDtsUs = keep ? packetMicroseconds(keep.dts_time) : undefined;
        return {
          keep, next,
          keepPtsUs: keep ? packetMicroseconds(keep.pts_time) : undefined,
          keepDtsUs,
          hasValidKeep: Boolean(keep && keepDtsUs !== undefined && keepDtsUs >= decodeUs),
          cutoffUs: next ? packetMicroseconds(next.dts_time) : undefined,
        };
      };
      let found = findTailBoundary(packets);
      const mediaEndUs = originUs + ceilMicroseconds(millisecondsTime(info.durationMs));
      // 稀疏帧或长 B 帧跨度下，默认 ±1s 终点窗可能漏掉末包或首个越界包，仅此时按需扩窗重试，常规视频零额外开销。
      const crossedWindowGap = found.keepPtsUs !== undefined && endTargetUs - found.keepPtsUs > 1000000n && endTargetUs - targetUs > 2000000n;
      const missingBoundary = !found.hasValidKeep || crossedWindowGap || (!found.next && endTargetUs + 1000000n < mediaEndUs);
      if (missingBoundary && (endTargetUs < mediaEndUs || Boolean(found.next))) {
        const minFromUs = decodeUs > 0n ? decodeUs : 0n;
        for (let radiusUs = 8000000n; ; radiusUs *= 4n) {
          const fromUs = endTargetUs > radiusUs && endTargetUs - radiusUs > minFromUs ? endTargetUs - radiusUs : minFromUs;
          const toUs = endTargetUs + radiusUs;
          found = findTailBoundary(await this.cutPackets(source, String(info.videoIndex), `${formatMicroseconds(fromUs)}%${formatMicroseconds(toUs)}`, signal));
          if (found.hasValidKeep && (found.next || toUs >= mediaEndUs)) break;
          if (fromUs <= minFromUs && toUs >= mediaEndUs) break;
        }
      }
      if (found.keep && found.cutoffUs !== undefined && found.cutoffUs > decodeUs) {
        // 下刀点取“最后一个保留包 DTS”与“首个丢弃包 DTS”的中点；用差值减半避免负数 BigInt 向零截断越过 cutoffUs。
        const boundaryUs = found.hasValidKeep && found.cutoffUs > found.keepDtsUs!
          ? found.keepDtsUs! + (found.cutoffUs - found.keepDtsUs!) / 2n
          : found.cutoffUs - 1n;
        const keepRelDtsUs = found.keepDtsUs !== undefined && found.keepDtsUs > decodeUs ? found.keepDtsUs - decodeUs : 0n;
        tail = {
          keep: found.keep,
          verifyFromUs: keepRelDtsUs > 1000000n ? keepRelDtsUs - 1000000n : 0n,
          trimArgs: [`-bsf:${videoOutput}`, `noise=drop='gte(dts*tb,${formatMicroseconds(boundaryUs - decodeUs)}5)'`],
        };
      }
    }
    await this.runStep(progressKey, ['-n', '-copyts', ...inputSeek, '-i', source, ...outputSeek, '-t', formatMicroseconds(durationUs), '-c', 'copy', ...(tail?.trimArgs ?? []), '-avoid_negative_ts', 'make_zero', ...mp4TimescaleArgs(output), ...streams.flatMap(stream => ['-map', `0:${stream.index}`]), ...this.audioDispositions(streams), output], Number(durationUs) / 1000, signal);
    // 给第二区间显式闭合绝对时间戳上界，规避 FFprobe 6.0 省略上界（`%+#1,start%`）偶发跳过第二区间的缺陷，也不受大 GOP 回退 seek 截断影响。
    const written = await this.cutPackets(output, 'V:0', tail ? `%+#1,${formatMicroseconds(tail.verifyFromUs)}%${formatMicroseconds(durationUs + 60000000n)}` : '%+#1', signal);
    const first = written[0];
    if (!first?.flags?.includes('K') || first.data_hash !== key.data_hash) throw new Error('导出首帧与方案关键帧不符，已停止发布输出');
    if (tail) {
      // 复制不改变相对时间：成品最后一个包应正是结束点前最后解码的画面。
      const last = written[written.length - 1], expected = packetMicroseconds(tail.keep.pts_time)! - packetMicroseconds(key.pts_time)!;
      const actual = (packetMicroseconds(last?.pts_time) ?? -1n) - (packetMicroseconds(first.pts_time) ?? 0n);
      if (last?.data_hash !== tail.keep.data_hash || actual - expected > 2n || expected - actual > 2n) throw new Error('导出分段末尾与方案结束点不符，已停止发布输出');
    }
  }
  private async concat(files: string[], output: string, directory: string, signal?: AbortSignal, progressKey?: string) {
    const list = path.join(directory, 'concat.txt');
    await this.maintenance.allowTaskFile(directory, list);
    await fs.promises.writeFile(list, files.map(file => `file '${file.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
    const info = await probeFile(files[0], this.ffprobePath, signal, 'output');
    let durationMs = info.containerDurationMs;
    // 分段数可能很多，逐个读取元数据，避免进度统计同时启动大量 FFprobe。
    for (const file of files.slice(1)) durationMs += (await probeFile(file, this.ffprobePath, signal, 'output')).containerDurationMs;
    await this.runStep(progressKey, ['-n', '-f', 'concat', '-safe', '0', '-i', list, '-map', '0', '-c', 'copy', ...mp4TimescaleArgs(output), ...this.audioDispositions(info.streams), output], durationMs, signal);
  }
  private audioDispositions(streams: MediaStreamInfo[]) { return streams.filter(stream => stream.type === 'audio').flatMap((stream, index) => [`-disposition:a:${index}`, stream.default ? 'default' : '0']); }
  private async verify(file: string, expected: MediaStreamInfo[], signal?: AbortSignal, precise = false) {
    const info = await probeFile(file, this.ffprobePath, signal, 'output');
    const original = precise ? preciseAudioDefaults(expected) : expected.filter(stream => stream.type === 'audio'), actual = info.streams.filter(stream => stream.type === 'audio');
    if (original.length !== actual.length || original.some((stream, index) => (precise ? actual[index].codec !== 'aac' : stream.codec !== actual[index].codec) || (stream.language && stream.language !== actual[index].language) || (precise && stream.default !== actual[index].default))) throw new Error('导出音轨数量、编码、语言或默认轨与预期不一致，产物未发布');
    if (expected.filter(stream => stream.type === 'video' && !stream.attachedPicture).length !== info.streams.filter(stream => stream.type === 'video' && !stream.attachedPicture).length) throw new Error('导出视频流数量不一致，产物未发布');
  }
  /** 一份安全覆盖只编码一次；视频在解码后按逻辑边界分窗，音轨不跟随窗口重复。 */
  private async spatialPiece(input: string, output: string, pieces: string[], unions: PlanSegment[], plan: OutputFilePlan, size: Dimension, target: Dimension | undefined, config: CompressConfig, encoder: Encoder, signal?: AbortSignal, progressKey?: string, cpuRetry = false) {
    const info = await probeFile(input, this.ffprobePath, signal, 'output');
    const startMs = await presentationStart(input, info, this.ffprobePath, signal);
    const segments = plan.spatialSegments;
    const logical: Array<{ startMs: number; spatialConfig: SpatialConfig | undefined }> = [];
    let elapsedMs = 0, firstStartMs = 0;
    // concat demuxer 以各文件的容器时长推进时间轴。采用中间素材实测值，不能用请求切片时长替代。
    for (let p = 0; p < pieces.length; p++) {
      const pieceInfo = await probeFile(pieces[p], this.ffprobePath, signal, 'output');
      const pieceStartMs = await presentationStart(pieces[p], pieceInfo, this.ffprobePath, signal);
      if (p === 0) firstStartMs = pieceStartMs;
      const union = unions[p];
      const windows = segments.filter(segment => segment.userRange.startMs < union.userRange.endMs && segment.userRange.endMs > union.userRange.startMs);
      if (!windows.length) throw new Error('画面配置窗口与安全区间不一致');
      windows.forEach((segment, i) => logical.push({
        startMs: elapsedMs + pieceStartMs - firstStartMs + startMs + (i ? windows[i - 1].userRange.endMs - union.safeRange.startMs : 0),
        spatialConfig: segment.spatialConfig,
      }));
      elapsedMs += pieceInfo.containerDurationMs;
    }
    const parts: string[] = [];
    const sampleAspect = info.displayAspectRatio / (info.width / info.height);
    const configurations: Array<SpatialConfig | undefined> = [], keys: string[] = [];
    const indices = logical.map(window => {
      const key = JSON.stringify(window.spatialConfig ?? null);
      let index = keys.indexOf(key);
      if (index < 0) { index = keys.length; keys.push(key); configurations.push(window.spatialConfig); }
      return index;
    });
    if (configurations.length > 1) {
      const commands = logical.flatMap((window, i) => i > 0 && indices[i] !== indices[i - 1] ? [`${(window.startMs / 1000).toFixed(6)} spatial map ${indices[i]}`] : []);
      parts.push(`[0:${info.videoIndex}]sendcmd=c='${commands.join(';')}',split=${configurations.length}${configurations.map((_, i) => `[win${i}]`).join('')}`);
    }
    for (let i = 0; i < configurations.length; i++) {
      const filters = buildSpatialFiltergraph(size, configurations[i], target, `w${i}_`)[1];
      parts.push(`${configurations.length > 1 ? `[win${i}]` : `[0:${info.videoIndex}]`}${filters ? filters + ',' : ''}setsar=${sampleAspect.toFixed(9)}[done${i}]`);
    }
    // 各路保持相同时间轴，按边界切换画面；避免 trim + interleave 为等待后段缓存整段解码帧。
    const concat = configurations.length > 1 ? `${configurations.map((_, i) => `[done${i}]`).join('')}streamselect@spatial=inputs=${configurations.length}:map=0` : '[done0]null';
    const scale = buildScaleFilterArgs(config)[1];
    parts.push(`${concat}${scale ? ',' + scale : ''}[spatialVideo]`);
    await this.runStep(progressKey, buildCompressArgs(input, output, config, encoder, { streams: info.streams, stripCover: false, targetVideoBitRate: this.targetRate, videoFilterGraph: { graph: parts.join(';'), streamIndex: info.videoIndex, output: 'spatialVideo', timeBase: info.timeBase } }), info.durationMs, signal, cpuRetry);
  }
  async executeSnapshot(data: PlanExecutionData, signal?: AbortSignal): Promise<CutResult> {
    const { plan, source: boundSource, compressionOnly } = data;
    this.maintenance.protect(plan.sourcePath);
    if (signal?.aborted) throw new Error('操作已取消');
    const destination = plan.requestedOutputPath ? path.dirname(plan.requestedOutputPath) : resolveOutputDirectory(plan.sourcePath, compressionOnly);
    const workspace = await createOutputWorkspace(destination, this.maintenance, signal, this.onCreated);
    const { directory } = workspace;
    return this.maintenance.task(directory, async () => {
    let indexedInput: Awaited<ReturnType<InputProvider>> | undefined;
    const publishedPaths: string[] = [];
    try {
      if (!plan.outputs.length || (!compressionOnly && plan.outputs.some(output => !output.planSegments.length))) throw new Error('未选择任何保留片段');
      if (signal?.aborted) throw abortError();
      if (await fileIdentityAsync(plan.sourcePath) !== boundSource.identity) throw new Error('导出开始前原片发生变化，未发布结果');
      const info = boundSource.info || await probeFile(plan.sourcePath, this.ffprobePath, signal);
      if (!compressionOnly) indexedInput = await this.inputProvider?.(plan.sourcePath, signal);
      const precise = plan.exportPrecision === 'frame';
      let streams = retainedStreams(info.streams, plan.stripOriginalCover !== false);
      if (precise && indexedInput?.streamContainer && streams.some(stream => stream.type === 'audio' && !stream.language)) {
        streams = await completeAudioLanguages(plan.sourcePath, streams, this.ffprobePath, signal);
      }
      if (precise && (compressionOnly || plan.compress?.enabled)) throw new Error('精确导出不能同时使用智能降码或整片压缩');
      const sourceDim = { width: info.width, height: info.height };
      const configs = plan.outputs.flatMap(output => output.spatialSegments.map(segment => segment.spatialConfig));
      configs.forEach(config => validateSpatial(config, sourceDim));
      const hasSpatial = configs.some(config => hasSpatialEffects(config, sourceDim));
      const needCompress = !precise && (Boolean(plan.compress?.enabled) || hasSpatial);
      const effectiveCompressConfig: CompressConfig = (plan.compress && plan.compress.enabled)
        ? plan.compress
        : { enabled: true, preset: 'balanced' };
      if (needCompress && effectiveCompressConfig.targetSizePercent !== undefined) {
        this.targetRate = await targetVideoBitRate(plan.sourcePath, info, effectiveCompressConfig.targetSizePercent, this.ffprobePath, signal);
      }
      let encoder: Encoder | undefined = precise ? 'cpu' : needCompress ? await this.probeEncoderSupport(effectiveCompressConfig, signal) : undefined;
      const formats = precise ? { intermediateExtension: '.nut', outputExtension: '.mp4' } : resolveFormats(plan.sourcePath, info.streams, needCompress ? effectiveCompressConfig : undefined, plan.stripOriginalCover !== false, encoder);
      if (plan.requestedOutputPath && (plan.outputs.length !== 1 || path.extname(plan.requestedOutputPath).toLowerCase() !== formats.outputExtension)) throw new Error('指定输出路径与输出容器不兼容');
      const encode = async (output: string, work: (selected: Encoder, retry: boolean) => Promise<void>) => {
        try { await work(encoder!, false); }
        catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          const initializationFailed = /InitializeEncoder failed|minimum supported|No capable devices|Error initializing.*encoder/i.test(detail);
          if (signal?.aborted || encoder === 'cpu' || !initializationFailed) throw error;
          if (effectiveCompressConfig.encoder && effectiveCompressConfig.encoder !== 'auto') throw new Error(`指定硬件编码器不支持当前画幅或参数，请选择自动或 CPU。${detail}`);
          // 只删除本次任务临时目录中的失败产物，再由 CPU 完整重试。
          await fs.promises.unlink(output).catch(failure => { if (failure.code !== 'ENOENT') throw failure; });
          encoder = 'cpu'; await work(encoder, true);
        }
      };
      let source = indexedInput?.url || plan.sourcePath, sourceStreams = streams, seekOffset: MediaTime = millisecondsTime(0), sourceInfo = info;
      const repairTimestamps = !compressionOnly && !precise && await needsTimestampRepair(source, info, this.ffprobePath, signal);
      const durations = plan.outputs.map(output => compressionOnly ? [info.durationMs] : output.planSegments.map(segment => segment.safeRange.endMs - Number(ceilMicroseconds(segment.seekTime || millisecondsTime(segment.safeRange.startMs))) / 1000));
      const outputCount = plan.outputs.length;
      const steps: ExecutionStep[] = [];
      if (repairTimestamps) steps.push({ key: 'normalize', stage: 'normalizing', durationMs: info.durationMs });
      durations.forEach((members, i) => {
        if (precise) {
          plan.outputs[i].spatialSegments.forEach((segment, j) => steps.push({ key: `exact:${i}:${j}`, stage: 'encoding', durationMs: segment.userRange.endMs - segment.userRange.startMs, current: i + 1, total: outputCount }));
          steps.push({ key: `exact-final:${i}`, stage: 'merging', durationMs: members.reduce((a, b) => a + b, 0), current: i + 1, total: outputCount });
          return;
        }
        if (!compressionOnly) members.forEach((durationMs, j) => steps.push({ key: `cut:${i}:${j}`, stage: 'cutting', durationMs, current: i + 1, total: outputCount }));
        const durationMs = members.reduce((sum, duration) => sum + duration, 0);
        if (members.length > 1) steps.push({ key: `merge:${i}`, stage: 'merging', durationMs, current: i + 1, total: outputCount });
        if (needCompress) steps.push({ key: `encode:${i}`, stage: 'encoding', durationMs, current: i + 1, total: outputCount });
      });
      this.tracker?.configure(steps, outputCount);
      // 缺失包 PTS 的 AVI 等素材，直接跳转可能选到前一个 GOP。先无损整理时间戳与索引。
      if (repairTimestamps) {
        const normalized = path.join(directory, `normalized${resolveNormalizationExtension(streams)}`);
        await this.runStep('normalize', ['-n', '-fflags', '+genpts', '-copyts', '-start_at_zero', '-i', source, ...streams.flatMap(stream => ['-map', `0:${stream.index}`]), '-c', 'copy', ...this.audioDispositions(streams), normalized], info.durationMs, signal);
        const normalizedInfo = await probeFile(normalized, this.ffprobePath, signal, 'output');
        seekOffset = subtractTime(await presentationStartTime(normalized, normalizedInfo, this.ffprobePath, signal), await presentationStartTime(source, info, this.ffprobePath, signal));
        source = normalized; sourceStreams = normalizedInfo.streams; sourceInfo = normalizedInfo;
      }

      const finalFiles: string[] = [];
      for (let i = 0; i < plan.outputs.length; i++) {
        const filePlan = plan.outputs[i];
        if (precise) {
          const output = await exportPreciseFile({ plan: { ...plan, sourcePath: source }, filePlan, fileIndex: i, info, streams, directory, ffprobe: this.ffprobePath, signal,
            run: (key, args, duration, abort) => this.runStep(key, args, duration, abort), allowFile: file => this.maintenance.allowTaskFile(directory, file) });
          this.tracker?.stage('verifying', i + 1, outputCount);
          await this.verify(output, streams, signal, true);
          finalFiles.push(output); this.tracker?.finishOperation(`verify:${i}`);
          continue;
        }
        const pieces: string[] = compressionOnly ? [source] : [];
        for (let j = 0; j < filePlan.planSegments.length; j++) {
          const piece = path.join(directory, `segment_${i}_${j}${formats.intermediateExtension}`);
          await this.cut(source, filePlan.planSegments[j], piece, sourceStreams, signal, seekOffset, `cut:${i}:${j}`, sourceInfo);
          pieces.push(piece);
        }
        let input = pieces[0];
        if (pieces.length > 1) {
          input = path.join(directory, `merged_${i}${formats.intermediateExtension}`);
          await this.concat(pieces, input, directory, signal, `merge:${i}`);
        }
        let output = input;
        const fileHasSpatial = filePlan.spatialSegments.some(segment => hasSpatialEffects(segment.spatialConfig, sourceDim));
        if (fileHasSpatial) {
          const target = spatialOutputSize(sourceDim, filePlan.spatialSegments[0]?.spatialConfig);
          output = path.join(directory, `spatial_${i}${formats.outputExtension}`);
          await encode(output, (selected, retry) => this.spatialPiece(input, output, pieces, filePlan.planSegments, filePlan, sourceDim, target, effectiveCompressConfig, selected, signal, `encode:${i}`, retry));
        } else if (needCompress) {
          output = path.join(directory, `encoded_${i}${formats.outputExtension}`);
          await encode(output, (selected, retry) => this.compressFile(input, output, effectiveCompressConfig, selected, signal, {
            progressKey: `encode:${i}`, cpuRetry: retry, stripCover: compressionOnly && plan.stripOriginalCover,
            prepared: compressionOnly ? sourceInfo : undefined, preserveFrameTimes: compressionOnly,
          }));
        }
        // 完成拼接后才统一移动展示起点；修改中间片会使跨段解码时间重叠。
        if (!needCompress && isMp4Container(output)) {
          const packet = JSON.parse(await runMediaTool(this.ffprobePath, ['-v', 'error', '-select_streams', 'V:0', '-read_intervals', '%+#1', '-show_packets', '-show_entries', 'packet=pts_time', '-of', 'json', output], { signal, timeoutMs: 30000 })).packets?.[0];
          if (!Number.isFinite(Number(packet?.pts_time))) throw new Error('无法校准导出展示起点');
          const file = await fs.promises.open(output, 'r+');
          try { await removeMp4Preroll(file, BigInt(Math.round(Number(packet.pts_time) * 1e6))); } finally { await file.close(); }
        }
        this.tracker?.stage('verifying', i + 1, outputCount);
        await this.verify(output, streams, signal); finalFiles.push(output);
        this.tracker?.finishOperation(`verify:${i}`);
      }
      await fs.promises.mkdir(destination, { recursive: true });
      if (await fileIdentityAsync(plan.sourcePath) !== boundSource.identity) throw new Error('导出期间原片发生变化，未发布结果');
      if (compressionOnly) {
        const sourceBytes = (await fs.promises.stat(plan.sourcePath)).size;
        const outputBytes = (await fs.promises.stat(finalFiles[0])).size;
        if (signal?.aborted) throw abortError();
        if (outputBytes >= sourceBytes) {
          const difference = outputBytes === sourceBytes ? '与原片一样大' : `比原片大 ${(100 * (outputBytes / sourceBytes - 1)).toFixed(2)}%`;
          const skipReason = `已跳过：压缩后${difference}（${outputBytes.toLocaleString()} 字节，原片 ${sourceBytes.toLocaleString()} 字节），已保留原片。`;
          return { success: true, skipReason, outputPath: '', outputPaths: [], resolvedEncoder: encoder };
        }
      }
      const timestamp = formatTaskTimestamp();
      for (let attempt = 0; attempt < 10; attempt++) {
        if (signal?.aborted) throw new Error('操作已取消');
        const targets = plan.requestedOutputPath ? [plan.requestedOutputPath] : resolveOutputBatch({ directory: destination, source: plan.sourcePath, title: plan.title, extension: formats.outputExtension, count: finalFiles.length, segmented: finalFiles.length > 1, timestamp });
        const published: Array<{ file: string; identity: fs.Stats }> = [];
        try {
          for (let i = 0; i < targets.length; i++) {
            this.tracker?.stage('publishing', i + 1, targets.length);
            published.push({ file: targets[i], identity: await publishOutput(finalFiles[i], targets[i], signal) });
            publishedPaths.push(targets[i]);
            this.tracker?.finishOperation(`publish:${i}`);
          }
          return { success: true, outputPath: targets[0], outputPaths: targets, resolvedEncoder: encoder };
        } catch (error: any) {
          if (error.code !== 'EEXIST' || plan.requestedOutputPath) return { success: false, outputPath: published[0]?.file || '', outputPaths: published.map(entry => entry.file), error: `${error.code === 'EEXIST' ? 'OUTPUT_EXISTS: 目标文件已存在；' : ''}${error.message || error}${published.length ? `；已保留 ${published.length} 个完整分段：${published.map(entry => entry.file).join('、')}` : ''}` };
          for (let i = 0; i < published.length; i++) {
            try { await removePublished(published[i].file, published[i].identity); }
            catch (cleanupError) {
              const retained = published.slice(i).map(entry => entry.file);
              publishedPaths.splice(0, i);
              return { success: false, outputPath: retained[0], outputPaths: retained, error: `同名重试前撤销产物失败，已保留完整成品：${retained.join('、')}；${String(cleanupError)}` };
            }
          }
          publishedPaths.length = 0;
        }
      }
      throw new Error('输出目录持续出现同名文件，未覆盖已有文件，请重试');
    } catch (error) { return { success: false, outputPath: publishedPaths[0] || '', outputPaths: publishedPaths, error: error instanceof Error ? error.message : String(error) }; }
    finally {
      const cleanupErrors: string[] = [];
      await indexedInput?.close().catch(error => { cleanupErrors.push(String(error)); console.warn('索引输入关闭失败：', error); });
      try {
        if (!await workspace.close()) cleanupErrors.push('临时文件清理未完成');
      } catch (error) { cleanupErrors.push(String(error)); console.warn('本次导出缓存收尾失败，成品保留：', error); }
      if (plan.requestedOutputPath && cleanupErrors.length) return { success: false, outputPath: publishedPaths[0] || '', outputPaths: publishedPaths, error: `CLEANUP_FAILED: ${cleanupErrors.join('；')}` };
    }
    });
  }
}
