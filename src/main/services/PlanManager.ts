import fs from 'fs';
import path from 'path';
import { CompressConfig, PlanRecord, PlanChange, PlanListResult, PersistedQueueState, ExecutionCancelResult, ExecutionCancelAllResult } from '../../shared/types';
import { MediaCuttingEngine, PlanBusyError } from './MediaCuttingEngine';
import { canApply, type PlanBatchRequest, type PlanBatchResult, type PlanFilter } from '../../shared/planBatch';
import { KeyframeProber } from './KeyframeProber';
import { PlanRecordStore } from './PlanRecordStore';
import { plansDirectoryFor } from './ConfigService';
import { randomUUID } from 'crypto';
import { fileIdentityAsync } from './MediaTools';

const stoppingMessage = '当前正在执行全部停止，未接受新任务';
const obsoleteSubmission = '本批剩余提交已停止';

function sameCompressionConfig(left?: CompressConfig, right?: CompressConfig): boolean {
  if (!left || !right) return left === right;
  // 保存到 JSON 后，未指定的可选参数会省略。刷新前后应按参数值比较。
  const keys = Object.keys({ ...left, ...right }) as (keyof CompressConfig)[];
  return keys.every(key => left[key] === right[key]);
}

export class PlanManager {
  private store: PlanRecordStore;
  private queueStateFile: string;
  private records = new Map<string, PlanRecord>();
  private issues: string[] = [];
  private deleting = new Set<string>();
  private operations: Promise<unknown> = Promise.resolve();
  private submissionGeneration = 0;
  private stopping?: Promise<ExecutionCancelAllResult>;
  private initialized = false;
  private listener?: (change: PlanChange) => void;
  private confirmations = new Map<string, { id: string; record: string; identity: string }>();
  readonly ready: Promise<void>;
  constructor(dataDirectory: string, private engine: MediaCuttingEngine, private prober: KeyframeProber, private startupPolicy: 'restore' | 'new-only' = 'restore') {
    const resolved = path.resolve(dataDirectory);
    this.store = new PlanRecordStore(plansDirectoryFor(resolved));
    this.queueStateFile = path.join(resolved, 'queue_state.json');
    this.ready = this.store.initialize().then(() => this.scan(true)).then(() => { this.initialized = true; });
    const indexes = prober.store;
    if (indexes) {
      const notifyIssues = () => { if (indexes.issues.length) this.listener?.({ issuesToAdd: [...indexes.issues] }); };
      // 初始化诊断单独补送，不让方案加载和保存等待索引目录。
      void indexes.ready.then(notifyIssues, notifyIssues);
    }
    this.engine.setPlanSaver?.(record => this.persist(record));
    this.engine.setPlanReader?.(id => this.records.get(id));
    this.engine.setQueueStateSaver?.(state => this.saveQueueState(state));
    this.engine.setQueueStateListener?.(state => {
      void this.saveQueueState(state).catch(err => console.warn('后台快照保存失败：', err));
    });
  }
  setChangeListener(listener: (change: PlanChange) => void) { this.listener = listener; }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.operations.then(operation); this.operations = task.catch(() => {}); return task;
  }
  private async readQueueState(): Promise<{ state: PersistedQueueState; degraded: boolean }> {
    try {
      const content = await fs.promises.readFile(this.queueStateFile, 'utf8');
      try {
        const parsed = JSON.parse(content);
        if (parsed.version === 1 && typeof parsed.queuePaused === 'boolean'
          && Array.isArray(parsed.queuedIds) && parsed.queuedIds.every((id: unknown) => typeof id === 'string')
          && (parsed.priorityPlanId === null || typeof parsed.priorityPlanId === 'string')) {
          return {
            state: {
              version: 1,
              queuePaused: parsed.queuePaused,
              queuedIds: parsed.queuedIds,
              priorityPlanId: parsed.priorityPlanId,
            },
            degraded: false,
          };
        }
        return { state: { version: 1, queuePaused: true, queuedIds: [], priorityPlanId: null }, degraded: true };
      } catch {
        return { state: { version: 1, queuePaused: true, queuedIds: [], priorityPlanId: null }, degraded: true };
      }
    } catch (err: any) {
      if (err.code === 'ENOENT') {
        return { state: { version: 1, queuePaused: false, queuedIds: [], priorityPlanId: null }, degraded: true };
      }
      return { state: { version: 1, queuePaused: true, queuedIds: [], priorityPlanId: null }, degraded: true };
    }
  }
  async saveQueueState(state: { queuePaused: boolean; priorityPlanId: string | null; queuedIds: string[] }): Promise<void> {
    return this.serial(async () => {
      const data: PersistedQueueState = {
        version: 1,
        queuePaused: state.queuePaused,
        queuedIds: state.queuedIds,
        priorityPlanId: state.priorityPlanId,
      };
      const tmpFile = `${this.queueStateFile}.${randomUUID()}.tmp`;
      try {
        await fs.promises.writeFile(tmpFile, JSON.stringify(data, null, 2), 'utf8');
        await fs.promises.rename(tmpFile, this.queueStateFile);
      } finally {
        await fs.promises.unlink(tmpFile).catch(() => {});
      }
    });
  }
  private async scan(startup = false) {
    const files = (await fs.promises.readdir(this.store.plansDir)).filter(file => file.endsWith('.json'));
    const next = new Map<string, PlanRecord>(), issues: string[] = this.store.initializationIssue ? [this.store.initializationIssue] : [];
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(8, files.length) }, async () => {
      while (cursor < files.length) {
        const id = files[cursor++].slice(0, -5);
        try {
          const result = await this.store.read(id);
          if (result.issue) issues.push(result.issue);
          let record = result.record;
          if (record && startup && record.status === 'processing') {
            const recovered = { ...record, status: 'failed' as const, error: '上次执行中断，可重试', updatedAt: new Date().toISOString() };
            try { record = await this.store.save(recovered); } catch (error) { issues.push(`${id} 中断状态保存失败：${String(error)}`); }
          } else if (record && !startup && !this.engine.isAccepted(id) && ['queued', 'processing'].includes(record.status)) {
            const recovered = { ...record, status: 'failed' as const, error: '上次执行中断，可重试', updatedAt: new Date().toISOString() };
            try { record = await this.store.save(recovered); } catch (error) { issues.push(`${id} 中断状态保存失败：${String(error)}`); }
          }
          if (record) next.set(id, record);
        } catch (error) { issues.push(`${id} 读取失败：${String(error)}`); }
      }
    }));
    this.records = next; this.issues = issues;

    if (startup && this.startupPolicy === 'new-only') {
      this.engine.initQueueState?.(false, null, []);
    } else if (startup) {
      const { state, degraded } = await this.readQueueState();
      const queued = new Map([...next.entries()].filter(([, record]) => record.status === 'queued'));
      const snapshotIds = new Set(state.queuedIds);
      const mismatch = degraded ? queued.size > 0 || state.queuePaused
        : snapshotIds.size !== state.queuedIds.length || snapshotIds.size !== queued.size
          || state.queuedIds.some(id => !queued.has(id)) || (state.priorityPlanId !== null && !snapshotIds.has(state.priorityPlanId));
      const orderedIds = mismatch
        ? [...[...snapshotIds].filter(id => queued.has(id)), ...[...queued.keys()].filter(id => !snapshotIds.has(id))]
        : state.queuedIds;
      for (const id of orderedIds) {
        this.engine.loadQueuedPlan(queued.get(id)!, this.prober);
      }
      this.engine.initQueueState(mismatch || state.queuePaused, mismatch ? null : state.priorityPlanId, orderedIds);
      if (mismatch) {
        issues.push('队列快照与方案记录不一致，已暂停队列，请检查后手动恢复');
        await this.saveQueueState({ queuePaused: true, priorityPlanId: null, queuedIds: orderedIds })
          .catch(error => this.engine.queueStateWriteFailed(error));
      }
    }
  }
  async listPlans(): Promise<PlanRecord[]> { await this.ready; return structuredClone([...this.records.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))); }
  async finishWrites() { await this.ready.catch(() => {}); await this.operations; }
  async refreshPlans(): Promise<PlanListResult> { await this.ready; await this.serial(async () => { await this.store.initialize(); await this.scan(); }); return this.details(); }
  async details(): Promise<PlanListResult> { return { records: await this.listPlans(), issues: [...this.issues, ...(this.prober.store?.issues || [])] }; }
  async getPlan(id: string) { await this.ready; return structuredClone(this.records.get(id) || null); }
  private async persist(record: PlanRecord) {
    await this.ready;
    return this.serial(async () => {
      if (this.deleting.has(record.id)) throw new Error('方案正在删除');
      const saved = await this.store.save({ ...record, updatedAt: new Date().toISOString() });
      this.records.set(saved.id, saved); this.listener?.({ record: structuredClone(saved) }); return saved;
    });
  }
  async sourceBinding(id: string) {
    const record = await this.getPlan(id); if (!record) throw new Error('方案不存在');
    const identity = await fileIdentityAsync(record.sourcePath);
    if (record.sourceIdentity && record.sourceIdentity !== identity) throw new Error('素材已变化，不能将旧方案切点应用到新视频；原方案与索引已保留');
    if (record.sourceIdentity) return { record, identity };
    const stat = await fs.promises.stat(record.sourcePath);
    if (await fileIdentityAsync(record.sourcePath) !== identity) throw new Error('读取期间素材变化，请重新打开');
    const token = randomUUID(); if (this.confirmations.size >= 32) this.confirmations.delete(this.confirmations.keys().next().value!);
    this.confirmations.set(token, { id, record: JSON.stringify(record), identity });
    return { record, identity, token, fileInfo: { size: stat.size, modifiedAt: stat.mtime.toISOString() } };
  }
  async confirmSource(id: string, token: string) {
    await this.ready;
    return this.serial(async () => {
      const request = this.confirmations.get(token); this.confirmations.delete(token);
      const record = this.records.get(id);
      if (!request || request.id !== id || !record || this.deleting.has(id) || this.engine.isAccepted(id) || request.record !== JSON.stringify(record)) throw new Error('方案已变化，请重新打开后确认');
      if (await fileIdentityAsync(record.sourcePath) !== request.identity) throw new Error('确认期间素材已变化，未绑定');
      const saved = await this.store.save({ ...record, sourceIdentity: request.identity, contentRevision: randomUUID() });
      this.records.set(id, saved); this.listener?.({ record: structuredClone(saved) }); return saved;
    });
  }
  async savePlan(record: PlanRecord) {
    await this.ready;
    return this.serial(async () => {
      if (this.engine.isAccepted(record.id) || this.deleting.has(record.id)) throw new Error('方案正在排队或处理中，请完成后保存，或另存为新方案');
      if (this.prober.store && !record.compressionOnly) {
        const previous = this.records.get(record.id), identity = await fileIdentityAsync(record.sourcePath);
        if (previous && (!previous.sourceIdentity || previous.sourceIdentity !== identity)) throw new Error('素材对应关系待确认或已变化，请回载方案检查；原方案保留');
        if (!record.sourceIdentity || record.sourceIdentity !== identity) throw new Error('编辑期间素材已变化，请重新打开');
        if (previous && previous.contentRevision !== record.contentRevision) throw new Error('方案已被修改，请重新回载后保存');
        record = { ...record, contentRevision: randomUUID() };
      }
      const saved = await this.store.save({ ...record, status: 'ready', updatedAt: new Date().toISOString() });
      this.records.set(saved.id, saved); this.listener?.({ record: structuredClone(saved) }); return saved;
    });
  }
  async deletePlan(id: string, filter: PlanFilter = 'all') {
    await this.ready;
    return this.engine.deleteWithQueue(id, async () => {
      this.deleting.add(id);
      try {
        return await this.serial(async () => {
          const current = this.records.get(id);
          if (!current) return false;
          if ((filter !== 'all' && filter !== current.status) || current.status === 'processing') {
            throw new PlanBusyError('记录状态已变化');
          }
          const deleted = await this.store.delete(id);
          this.records.delete(id);
          this.engine.forgetExecution(id);
          this.listener?.({ deletedId: id });
          return deleted;
        });
      } finally { this.deleting.delete(id); }
    });
  }
  private checkSubmission(generation: number) {
    if (generation !== this.submissionGeneration) throw new Error(obsoleteSubmission);
    if (this.stopping) throw new Error(stoppingMessage);
  }
  async submitDraft(record: PlanRecord, saveContent = true, generation = this.submissionGeneration, expected?: PlanRecord['status']) {
    this.checkSubmission(generation);
    await this.ready;
    if (this.deleting.has(record.id)) throw new Error('方案正在删除');
    this.store.validate(record);
    if (this.prober.store && !record.compressionOnly) {
      if (!record.sourceIdentity) throw new Error('素材对应关系待确认，请回载方案确认后执行');
      if (record.sourceIdentity !== await fileIdentityAsync(record.sourcePath)) throw new Error('素材已变化，旧切点未执行');
      this.checkSubmission(generation);
      if (saveContent) record = await this.savePlan(record);
    }
    await fs.promises.access(record.sourcePath);
    const accepted = await this.serial(async () => {
      const current = this.records.get(record.id);
      if (!saveContent && !current) throw new PlanBusyError('方案已删除');
      if (expected && (current?.status !== expected || this.engine.isAccepted(record.id))) {
        throw new PlanBusyError('方案状态已变化');
      }
      if (this.deleting.has(record.id)) throw new Error('方案正在删除');
      if (this.prober.store && !record.compressionOnly) {
        if (!current || current.contentRevision !== record.contentRevision || current.sourceIdentity !== record.sourceIdentity) throw new Error('方案已变化，未执行旧内容，请重新回载');
      }
      if (record.compressionOnly && current) {
        if (!current.compressionOnly || current.title !== record.title || current.sourcePath !== record.sourcePath
          || current.outputDirectory !== record.outputDirectory || current.requestedOutputPath !== record.requestedOutputPath
          || (current.stripOriginalCover !== false) !== (record.stripOriginalCover !== false) || !sameCompressionConfig(current.compress, record.compress)) {
          throw new PlanBusyError('方案已更新，请重新执行');
        }
        record = current;
      }
      // 在串行边界内同步占用执行状态，持久化在退出该边界后完成。
      this.checkSubmission(generation);
      return { pending: this.engine.submitPlan(record, this.prober) };
    });
    return { ...await accepted.pending, contentRevision: record.contentRevision };
  }
  async executePlan(id: string, generation = this.submissionGeneration) {
    try {
      this.checkSubmission(generation);
      const record = await this.getPlan(id);
      if (!record) return { success: false, message: '方案文件不存在' };
      const result = await this.submitDraft(record, false, generation);
      return { success: true, message: result.queued ? '已加入后台排队队列' : '已启动后台剪辑', ...result };
    }
    catch (error) { return { success: false, message: String(error) }; }
  }
  async batchExecute() {
    const generation = this.submissionGeneration;
    if (this.stopping) return { total: 0, queued: 0, errors: [stoppingMessage] };
    const plans = (await this.listPlans()).filter(record => record.status === 'ready');
    return this.executeBatch(plans.map(plan => plan.id), generation);
  }
  beginBatch() {
    this.checkSubmission(this.submissionGeneration);
    return this.submissionGeneration;
  }
  async applyBatch({ action, filter, ids, generation }: PlanBatchRequest): Promise<PlanBatchResult> {
    await this.ready;
    const result: PlanBatchResult = { items: [] };
    const submits = action === 'execute' || action === 'retry';
    for (const id of new Set(ids)) {
      if (submits && (generation !== this.submissionGeneration || this.stopping)) result.stopReason = obsoleteSubmission;
      if (action === 'delete' && this.engine.storageIssue) result.stopReason = '存储异常，剩余删除已停止';
      const record = this.records.get(id);
      if (result.stopReason || !record || (filter !== 'all' && filter !== record.status) || !canApply(action, record.status)) {
        result.items.push({ id, outcome: 'skipped', reason: result.stopReason || '方案已删除或状态已变化' });
        continue;
      }
      try {
        if (action === 'delete') {
          if (!await this.deletePlan(id, filter)) throw new PlanBusyError('方案已删除');
        } else if (action === 'dequeue') {
          const removed = await this.engine.cancelQueuedPlan(id);
          if (!removed.success) {
            result.items.push({ id, outcome: removed.outcome === 'skipped' ? 'skipped' : 'failed', reason: removed.message });
            continue;
          }
        } else {
          await this.submitDraft(record, false, generation, record.status);
        }
        result.items.push({ id, outcome: 'success' });
      } catch (error) {
        const stopped = submits && generation !== this.submissionGeneration;
        result.items.push({ id, outcome: stopped || error instanceof PlanBusyError ? 'skipped' : 'failed', reason: stopped ? obsoleteSubmission : String(error) });
        if (action === 'delete' && this.engine.storageIssue) result.stopReason = '存储异常，剩余删除已停止';
      }
    }
    return result;
  }
  private async executeBatch(ids: string[], generation: number) {
    if (this.stopping && generation === this.submissionGeneration) return { total: ids.length, queued: 0, errors: [stoppingMessage] };
    let queued = 0; const errors: string[] = [];
    for (const id of ids) {
      if (generation !== this.submissionGeneration) { errors.push(obsoleteSubmission); break; }
      const record = await this.getPlan(id);
      if (generation !== this.submissionGeneration) { errors.push(obsoleteSubmission); break; }
      if (!record || !['ready', 'failed'].includes(record.status)) { errors.push(`${record?.title || id}：当前不可提交`); continue; }
      const result = await this.executePlan(id, generation);
      if (result.success) queued++;
      else if (generation !== this.submissionGeneration) { errors.push(obsoleteSubmission); break; }
      else errors.push(`${record.title}：${result.message}`);
    }
    return { total: ids.length, queued, errors };
  }
  async pauseQueue(): Promise<void> {
    await this.ready;
    await this.engine.pauseQueue();
  }
  async resumeQueue(): Promise<void> {
    await this.ready;
    await this.engine.resumeQueue();
  }
  async setPriorityPlan(planId: string): Promise<{ success: boolean; message?: string }> {
    await this.ready;
    return this.engine.setPriorityPlan(planId);
  }
  async cancelPlan(id: string): Promise<ExecutionCancelResult> {
    if (!this.initialized) await this.ready;
    if (this.engine.getActivePlanId() === id || this.engine.hasPendingFinal(id)) {
      return this.engine.cancelActivePlan(id);
    }
    const res = await this.engine.cancelQueuedPlan(id);
    if (!res.success && this.engine.getActivePlanId() === id) {
      return this.engine.cancelActivePlan(id);
    }
    return res;
  }
  cancelAllPlans(): Promise<ExecutionCancelAllResult> {
    if (this.stopping) return this.stopping;
    this.submissionGeneration++;
    let complete!: (result: Promise<ExecutionCancelAllResult>) => void;
    const stopping = new Promise<ExecutionCancelAllResult>(resolve => { complete = resolve; })
      .finally(() => { this.stopping = undefined; });
    this.stopping = stopping;
    complete(this.initialized ? this.engine.cancelAll() : this.ready.then(() => this.engine.cancelAll()));
    return stopping;
  }
}
