import React, { useState, useEffect } from 'react';
import { PlanRecord, EXECUTION_STAGE_LABELS } from '../../shared/types';
import { COMPRESS_PRESETS, formatCompressQuality } from '../../shared/compressPresets';
import { canApply, planActions, submitPlanBatches, type PlanAction, type PlanFilter } from '../../shared/planBatch';
import {
  FolderKanban,
  CheckCircle2,
  Clock,
  Rocket,
  Edit3,
  Trash2,
  Copy,
  RefreshCw,
  FileVideo,
  FolderOpen,
  Loader2,
  Check,
  AlertCircle,
  Zap,
  Pause,
  Play,
  Square,
  Star,
} from 'lucide-react';
import { formatTimecode } from './VideoPlayer';
import { useAppData } from '../AppDataContext';

interface PlansPageProps {
  onLoadPlanIntoCutter: (plan: PlanRecord) => void;
  isActive?: boolean;
}

const actionLabels = { execute: '执行', retry: '重试', dequeue: '移出队列', delete: '删除方案记录' };

export const PlansPage: React.FC<PlansPageProps> = ({ onLoadPlanIntoCutter }) => {
  const { plans, issues, engine, loading, error, refresh: fetchPlans } = useAppData();
  const [notice, setNotice] = useState('');
  const [page, setPage] = useState(1);
  const [filter, changeFilter] = useState<PlanFilter>('all');
  const [executingId, setExecutingId] = useState<string | null>(null);
  const [batchAction, setBatchAction] = useState<PlanAction | 'all' | null>(null);
  const batchRunning = batchAction !== null;
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const anchor = React.useRef<string | null>(null);
  const [resultDetails, setResultDetails] = useState<string[]>([]);
  const batchLock = React.useRef(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [deleteIds, setDeleteIds] = useState<string[] | null>(null);
  const [planToStop, setPlanToStop] = useState<PlanRecord | null>(null);
  const [confirmCancelAll, setConfirmCancelAll] = useState(false);
  const [actionLoading, setActionLoading] = useState(false);
  const [retryingSave, setRetryingSave] = useState(false);
  const previousFailure = React.useRef(engine.storageError);
  useEffect(() => {
    if (previousFailure.current && !engine.storageError) {
      setNotice('保存已恢复，队列按原设置继续。');
    }
    previousFailure.current = engine.storageError;
  }, [engine.storageError]);

  function clearSelection() { setSelectedIds([]); anchor.current = null; }
  function setFilter(next: PlanFilter) {
    if (filter === next) return;
    clearSelection();
    setDeleteIds(null);
    changeFilter(next);
    setPage(1);
  }

  // Esc 键关闭所有模态框
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDeleteIds(null);
        if (planToStop) setPlanToStop(null);
        if (confirmCancelAll) setConfirmCancelAll(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [planToStop, confirmCancelAll]);

  const handleExecuteSingle = async (planId: string) => {
    setExecutingId(planId);
    try {
      if (window.electronAPI) {
        const result = await window.electronAPI.executePlan(planId);
        setNotice(result.message);
      }
    } catch (err) {
      setNotice(`执行方案失败：${String(err)}`);
    } finally {
      setExecutingId(null);
    }
  };

  const handleBatchExecute = async () => {
    if (batchLock.current) return;
    batchLock.current = true;
    setBatchAction('all');
    try {
      if (window.electronAPI) {
        const result = await window.electronAPI.batchExecutePlans();
        setNotice(`已接受 ${result.queued} / ${result.total} 个方案${result.errors?.length ? '；' + result.errors.join('；') : ''}`);
      }
    } catch (err) {
      setNotice(`批量执行失败：${String(err)}`);
    } finally {
      batchLock.current = false;
      setBatchAction(null);
    }
  };

  const applySelection = async (action: PlanAction, targets: PlanRecord[]) => {
    const api = window.electronAPI;
    if (!api || batchLock.current || !targets.length) return;
    batchLock.current = true; setBatchAction(action);
    setResultDetails([]);
    try {
      const titles = new Map(targets.map(plan => [plan.id, plan.title]));
      const generation = action === 'execute' || action === 'retry' ? await api.beginPlanBatch() : 0;
      const items = await submitPlanBatches({ action, filter, ids: [...titles.keys()], generation }, api.applyPlanBatch);
      const done = new Set(items.filter(item => item.outcome === 'success').map(item => item.id));
      const skipped = items.filter(item => item.outcome === 'skipped').length;
      setSelectedIds(ids => ids.filter(id => !done.has(id)));
      setNotice(`${actionLabels[action]}：成功 ${done.size} 项，跳过 ${skipped} 项，失败 ${items.length - done.size - skipped} 项`);
      setResultDetails(items.filter(item => item.outcome !== 'success').map(item => `${titles.get(item.id)}：${item.reason}`));
    } catch (error) { setNotice(`${actionLabels[action]}失败：${String(error)}`); }
    finally { batchLock.current = false; setBatchAction(null); }
  };

  const handleTogglePause = async () => {
    if (actionLoading || !window.electronAPI) return;
    setActionLoading(true);
    try {
      if (engine.queuePaused) {
        await window.electronAPI.resumeExecutionQueue();
        setNotice('已恢复队列调度派发');
      } else {
        await window.electronAPI.pauseExecutionQueue();
        setNotice('已暂停队列自动派发（当前任务完成后停下）');
      }
    } catch (err) {
      setNotice(`操作失败：${String(err)}`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleSetPriority = async (planId: string) => {
    if (!window.electronAPI) return;
    try {
      const result = await window.electronAPI.setPriorityExecutionPlan(planId);
      if (result.success) {
        setNotice(result.message || '已指定该方案为下一优先执行任务');
      } else {
        setNotice(`指定优先失败：${result.message || ''}`);
      }
    } catch (err) {
      setNotice(`指定优先失败：${String(err)}`);
    }
  };

  const handleConfirmStop = async () => {
    if (!planToStop || !window.electronAPI) return;
    const target = planToStop;
    setPlanToStop(null);
    setActionLoading(true);
    try {
      const result = await window.electronAPI.cancelPlanExecution(target.id);
      if (result.message) {
        setNotice(result.message);
      } else if (result.success) {
        setNotice(`已停止方案《${target.title}》并清理临时资产`);
      } else {
        setNotice('停止未完成');
      }
    } catch (err) {
      setNotice(`停止执行异常：${String(err)}`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleConfirmCancelAll = async () => {
    setConfirmCancelAll(false);
    if (!window.electronAPI) return;
    setActionLoading(true);
    try {
      const result = await window.electronAPI.cancelAllPlanExecutions();
      setNotice(result.message || `已停止 ${Number(result.activeCancelled) + result.dequeuedCount} 项`);
    } catch (err) {
      setNotice(`全部停止异常：${String(err)}`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleRetrySave = async () => {
    const api = window.electronAPI;
    if (!api || retryingSave) return;
    setRetryingSave(true);
    try {
      await api.retryPendingWrites();
    } catch (error) {
      setNotice(String(error));
    } finally {
      setRetryingSave(false);
    }
  };

  const handleDeleteClick = (plan: PlanRecord) => setDeleteIds([plan.id]);

  const handleConfirmDelete = async () => {
    setDeleteIds(null);
    await applySelection('delete', deleteTargets);
  };

  const handleCopyJson = (plan: PlanRecord) => {
    navigator.clipboard.writeText(JSON.stringify(plan, null, 2));
    setCopiedId(plan.id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const handleRevealInExplorer = (outputPath: string) => {
    if (outputPath && window.electronAPI) {
      window.electronAPI.showItemInFolder(outputPath);
    }
  };

  // 过滤方案
  const filteredPlans = React.useMemo(() => plans.filter(p => filter === 'all' || p.status === filter), [plans, filter]);

  const readyCount = plans.filter((p) => p.status === 'ready').length;
  const processingCount = plans.filter((p) => p.status === 'processing').length;
  const completedCount = plans.filter((p) => p.status === 'completed').length;
  const failedCount = plans.filter((p) => p.status === 'failed').length;
  const queuedCount = plans.filter(p => p.status === 'queued').length;
  const submitting = batchAction === 'all' || batchAction === 'execute' || batchAction === 'retry';
  const canCancelAll = submitting || Boolean(engine.activePlanId || engine.queuedIds.length || engine.priorityPlanId);
  const pendingResult = engine.pendingResultMessage;
  const pages = Math.max(1, Math.ceil(filteredPlans.length / 50)), visiblePage = Math.min(page, pages);
  const visiblePlans = filteredPlans.slice((visiblePage - 1) * 50, visiblePage * 50);
  useEffect(() => {
    const eligible = new Set(filteredPlans.map(plan => plan.id));
    if (anchor.current && !eligible.has(anchor.current)) anchor.current = null;
    setSelectedIds(ids => ids.every(id => eligible.has(id)) ? ids : ids.filter(id => eligible.has(id)));
    const removable = new Set(filteredPlans.filter(plan => canApply('delete', plan.status)).map(plan => plan.id));
    setDeleteIds(ids => ids && !ids.every(id => removable.has(id)) ? ids.filter(id => removable.has(id)) : ids);
  }, [filteredPlans]);
  const selected = new Set(selectedIds);
  const picked = filteredPlans.filter(plan => selected.has(plan.id));
  const onPage = visiblePlans.filter(plan => selected.has(plan.id)).length;
  const fullPage = visiblePlans.length > 0 && onPage === visiblePlans.length;
  const pendingDelete = new Set(deleteIds);
  const deleteTargets = filteredPlans.filter(plan => pendingDelete.has(plan.id) && canApply('delete', plan.status));
  function selectCard(id: string, range: boolean) {
    if (batchRunning) return;
    const start = filteredPlans.findIndex(plan => plan.id === anchor.current);
    if (range && start >= 0) {
      const end = filteredPlans.findIndex(plan => plan.id === id);
      for (const plan of filteredPlans.slice(Math.min(start, end), Math.max(start, end) + 1)) selected.add(plan.id);
    } else if (range || !selected.has(id)) selected.add(id);
    else selected.delete(id);
    anchor.current = id;
    setSelectedIds([...selected]);
  }

  return (
    <div className="flex-1 h-full overflow-y-auto px-8 py-6">
      <div className="max-w-[1360px] mx-auto space-y-6">
        {(notice || error || engine.storageError || pendingResult || retryingSave) && (
          <div role="status" className="space-y-1.5 p-3 rounded-xl bg-amber-500/10 text-amber-200 text-xs break-words">
            {engine.storageError && <p>{engine.storageError}</p>}
            {engine.saveRetry === 'retrying' && <p>{retryingSave ? '正在保存' : '正在自动补存'}，保存成功后会按原设置继续。已生成的成品不会重新导出。</p>}
            {engine.saveRetry === 'manual' && <p>请检查文件占用、可用空间或写入权限，然后重试保存。</p>}
            {pendingResult && !notice.includes(pendingResult) && <p>{engine.saveRetry === 'retrying'
              ? pendingResult.replace('请重试保存', '正在补存') : pendingResult}</p>}
            {notice && <p>{engine.saveRetry === 'retrying' ? notice.replace('请重试保存', '正在补存') : notice}</p>}
            {!!resultDetails.length && <details><summary>查看跳过和失败原因（{resultDetails.length}）</summary><p className="max-h-48 overflow-auto whitespace-pre-line">{resultDetails.join('\n')}</p></details>}
            {error && <p>{error}</p>}
            {(engine.storageError || retryingSave) && (
              <button type="button" className="underline disabled:opacity-60" disabled={retryingSave} onClick={handleRetrySave}>
                重试保存并继续队列
              </button>
            )}
          </div>
        )}
        {issues.length > 0 && <details className="p-3 text-amber-200 bg-amber-500/10 rounded-xl text-xs"><summary>方案恢复与读取提示（{issues.length}）</summary>{issues.map((issue, index) => <p className="mt-2 break-all" key={index}>{issue}</p>)}</details>}
        {/* 顶部标题与控制栏 */}
        <div className="flex flex-col gap-4 pb-6 border-b border-white/10">
          <div>
            <h1 className="text-xl font-bold text-white flex items-center gap-2.5">
              <FolderKanban className="w-5 h-5 text-blue-400" />
              <span>方案管理中心</span>
              <span className="text-xs bg-white/10 text-zinc-300 px-2 py-0.5 rounded-full font-mono">
                共 {plans.length} 个方案
              </span>
            </h1>
            <p className="text-xs text-zinc-400 mt-1">
              执行队列 · {engine.storageError ? '等待保存' : engine.queuePaused ? '已暂停派发' : '自动执行中'}　{plans.find(p => p.id === engine.activePlanId)?.title}
              {engine.progress?.percent != null && engine.activePlanId === engine.progress.planId && ` · ${engine.progress.percent}%`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* 标签筛选器 */}
            <div className="flex flex-wrap items-center bg-black/40 border border-white/10 p-1 rounded-xl gap-1">
              <button
                onClick={() => setFilter('all')}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-all focus-visible:ring-2 focus-visible:ring-blue-500 ${
                  filter === 'all'
                    ? 'bg-blue-600 text-white shadow-sm font-bold'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                全部 ({plans.length})
              </button>
              <button
                onClick={() => setFilter('ready')}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all focus-visible:ring-2 focus-visible:ring-amber-500 ${
                  filter === 'ready'
                    ? 'bg-blue-600 text-white shadow-sm font-bold'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                <Clock className="w-3.5 h-3.5 text-amber-400" />
                <span>待执行 ({readyCount})</span>
              </button>
              {(queuedCount > 0 || filter === 'queued') && <button onClick={() => setFilter('queued')} className={`px-3 py-1.5 rounded-lg text-xs ${filter === 'queued' ? 'bg-blue-600 text-white' : 'text-blue-300'}`}>排队中 ({queuedCount})</button>}
              {(processingCount > 0 || filter === 'processing') && (
                <button
                  onClick={() => setFilter('processing')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all focus-visible:ring-2 focus-visible:ring-blue-500 ${
                    filter === 'processing'
                      ? 'bg-blue-600 text-white shadow-sm font-bold animate-pulse'
                      : 'text-blue-400 hover:text-white'
                  }`}
                >
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-400" />
                  <span>剪辑中 ({processingCount})</span>
                </button>
              )}
              <button
                onClick={() => setFilter('completed')}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all focus-visible:ring-2 focus-visible:ring-emerald-500 ${
                  filter === 'completed'
                    ? 'bg-emerald-600 text-white shadow-sm font-bold'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>已完成 ({completedCount})</span>
              </button>
              {(failedCount > 0 || filter === 'failed') && (
                <button
                  onClick={() => setFilter('failed')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all focus-visible:ring-2 focus-visible:ring-rose-500 ${
                    filter === 'failed'
                      ? 'bg-rose-600 text-white shadow-sm font-bold'
                      : 'text-rose-400 hover:text-white'
                  }`}
                >
                  <AlertCircle className="w-3.5 h-3.5 text-rose-400" />
                  <span>失败 ({failedCount})</span>
                </button>
              )}
            </div>

            {/* 批量执行按钮 */}
            {readyCount > 0 && (
              <button
                disabled={batchRunning}
                onClick={handleBatchExecute}
                className="px-4 py-2 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold flex items-center gap-2 transition-all shadow-lg shadow-blue-500/25 active:scale-95 focus-visible:ring-2 focus-visible:ring-blue-400"
              >
                {batchAction === 'all' ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>批量排队中...</span>
                  </>
                ) : (
                  <>
                    <Rocket className="w-4 h-4" />
                    <span>批量执行待办 ({readyCount})</span>
                  </>
                )}
              </button>
            )}

            {/* 调度暂停与恢复控制按钮 */}
            <button
              disabled={actionLoading}
              onClick={handleTogglePause}
              className={`px-3 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95 border ${
                engine.queuePaused
                  ? 'bg-amber-600 hover:bg-amber-500 text-white border-amber-500/50 shadow-md shadow-amber-600/20'
                  : 'bg-white/5 hover:bg-white/10 text-zinc-300 hover:text-white border-white/10'
              }`}
              title={engine.queuePaused ? '恢复自动派发排队方案' : '暂停后续任务自动派发，当前任务完成后停下'}
            >
              {engine.queuePaused ? (
                <>
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>恢复队列</span>
                </>
              ) : (
                <>
                  <Pause className="w-3.5 h-3.5 text-amber-400" />
                  <span>当前任务完成后暂停</span>
                </>
              )}
            </button>

            {/* 全局全部停止按钮 */}
            <button
              disabled={actionLoading || !canCancelAll}
              onClick={() => setConfirmCancelAll(true)}
              className="px-3 py-2 rounded-xl bg-rose-600/20 hover:bg-rose-600 disabled:opacity-30 disabled:cursor-not-allowed text-rose-300 hover:text-white border border-rose-500/30 text-xs font-bold flex items-center gap-1.5 transition-all active:scale-95"
              title="停止当前批量提交与运行中的任务，并移出所有排队任务"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              <span>全部停止</span>
            </button>

            <button
              onClick={fetchPlans}
              className="p-2 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-300 hover:text-white border border-white/10 transition-all focus-visible:ring-2 focus-visible:ring-blue-500 active:scale-95"
              title="刷新列表"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* 调度暂停常驻提示横幅 */}
        {engine.queuePaused && (
          <div className="p-3.5 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-200 text-xs flex items-center justify-between gap-3 shadow-lg">
            <div className="flex items-center gap-2.5">
              <Pause className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                <strong>调度队列已暂停</strong>：当前任务完成后不会自动开始下一个任务；您可以对排队中的方案点击【⭐ 单独启动】进行手动优先调度。
              </span>
            </div>
            <button
              onClick={handleTogglePause}
              disabled={actionLoading}
              className="px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold shrink-0 transition-all active:scale-95 shadow"
            >
              恢复自动派发
            </button>
          </div>
        )}

        <div className="sticky top-0 z-10 flex flex-wrap gap-3 items-center rounded-xl bg-[#212433] border border-white/10 p-3 text-xs text-zinc-200">
          <label className="flex items-center gap-2"><input type="checkbox" disabled={batchRunning || !visiblePlans.length} checked={fullPage}
            ref={el => { if (el) el.indeterminate = onPage > 0 && !fullPage; }}
            onChange={e => { for (const plan of visiblePlans) { if (e.target.checked) selected.add(plan.id); else selected.delete(plan.id); } setSelectedIds([...selected]); }} />选择本页 {visiblePlans.length} 项</label>
          {fullPage && picked.length < filteredPlans.length && <button disabled={batchRunning} className="text-blue-300" onClick={() => setSelectedIds(filteredPlans.map(p => p.id))}>选择全部 {filteredPlans.length} 个筛选结果</button>}
          {picked.length > 0 ? <>
            <span>已选 {picked.length} 项（本页 {onPage} 项，其他页 {picked.length - onPage} 项）</span>
            {planActions.map(action => {
              const targets = picked.filter(plan => canApply(action, plan.status));
              return targets.length > 0 && <button key={action} disabled={batchRunning}
                className={`px-3 py-2 rounded-lg disabled:opacity-50 ${action === 'delete' ? 'text-rose-300 border border-rose-400/40' : 'bg-indigo-600 text-white'}`}
                onClick={() => action === 'delete' ? setDeleteIds(targets.map(plan => plan.id)) : void applySelection(action, targets)}>{actionLabels[action]}（{targets.length}）</button>;
            })}
            <button disabled={batchRunning} onClick={clearSelection}>清除选择</button>
          </> : <span className="text-zinc-400">Ctrl 加选或取消 · Shift 连续选择</span>}
        </div>
        {/* 方案卡片列表 */}
        {filteredPlans.length === 0 ? (
          <div className="border border-white/10 rounded-3xl p-16 flex flex-col items-center justify-center bg-[#161b22]/40 backdrop-blur-md">
            <FolderKanban className="w-12 h-12 text-zinc-600 mb-3" />
            <h3 className="text-sm font-semibold text-zinc-300">当前分类暂无方案记录</h3>
            <p className="text-xs text-zinc-400 mt-1 max-w-[360px] text-center">
              在裁剪工作台保存剪辑方案，或在批量压缩页选择视频并保存。随后可在这里勾选执行。
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {visiblePlans.map((plan) => {
              const isCompleted = plan.status === 'completed';
              const isProcessing = plan.status === 'processing';
              const isQueued = plan.status === 'queued';
              const isFailed = plan.status === 'failed';
              const isRunning = executingId === plan.id;
              const progress = !isCompleted && engine.progress?.planId === plan.id ? engine.progress : null;
              const progressText = progress
                ? `${EXECUTION_STAGE_LABELS[progress.stage]}${progress.cpuRetry ? '（CPU 重试）' : ''}${progress.total && progress.total > 1 ? `（${progress.current}/${progress.total}）` : ''}`
                : '准备中';

              return (
                <div
                  key={plan.id}
                  onClick={e => { if ((e.ctrlKey || e.shiftKey) && !(e.target as Element).closest('button,input,a,label')) selectCard(plan.id, e.shiftKey); }}
                  className={`p-5 rounded-2xl border transition-all shadow-xl flex flex-col justify-between ${selected.has(plan.id) ? 'ring-2 ring-indigo-400' : ''} ${
                    isCompleted
                      ? 'bg-[#161b22]/90 border-emerald-500/30'
                      : isProcessing
                      ? 'bg-[#161b22]/90 border-blue-500/40 shadow-blue-500/10'
                      : isFailed
                      ? 'bg-[#161b22]/90 border-rose-500/30'
                      : 'bg-[#161b22]/80 border-white/10 hover:border-blue-500/30'
                  }`}
                >
                  {/* 头部标题与状态徽章 */}
                  <div>
                    <div className="flex flex-wrap items-start justify-between gap-3 mb-2">
                      <div className="flex items-center gap-2 flex-1 min-w-0">
                        <input type="checkbox" aria-label={`选择方案 ${plan.title}`} disabled={batchRunning} checked={selected.has(plan.id)}
                          onChange={e => selectCard(plan.id, Boolean((e.nativeEvent as MouseEvent).shiftKey))} />
                        <FileVideo className="w-4 h-4 text-blue-400 shrink-0" />
                        <h3 className="text-sm font-bold text-white truncate" title={plan.title}>
                          {plan.title}
                        </h3>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {plan.compressionOnly && <span className="text-[10px] text-purple-300">整片压缩</span>}
                        {/* 导出模式属性徽章 */}
                        {plan.exportPrecision === 'frame' ? <span className="text-[11px] text-blue-200 px-2 py-0.5 rounded-full bg-blue-500/15" title="按画面范围导出；视频与音频重新编码">精确导出</span> : plan.compress?.enabled ? (
                          <span className="text-[11px] bg-purple-500/15 text-purple-300 border border-purple-500/30 px-2 py-0.5 rounded-full flex items-center gap-1 font-mono font-medium" title={plan.compress.preset === 'custom' ? '自定义 CRF 压缩' : COMPRESS_PRESETS[plan.compress.preset]?.summary}>
                            <span>📦</span>
                            <span>
                              {plan.compress.preset === 'custom' ? '自定义' : COMPRESS_PRESETS[plan.compress.preset].title} ({formatCompressQuality(plan.compress, plan.resolvedEncoder)})
                            </span>
                          </span>
                        ) : (
                          <span className="text-[11px] bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 px-2 py-0.5 rounded-full flex items-center gap-1 font-mono font-medium" title="起点向前取关键帧，片尾可能扩出；配置画面处理时会转码，仍沿用扩展范围">
                            <Zap className="w-3 h-3 text-cyan-400" />
                            <span>快速无损</span>
                          </span>
                        )}

                        {/* 画面空间修饰属性徽章 */}
                        {plan.spatialConfig && ((plan.spatialConfig.crop && plan.spatialConfig.crop.width > 0) || (plan.spatialConfig.masks && plan.spatialConfig.masks.length > 0)) && (
                          <span
                            className="text-[11px] bg-indigo-500/15 text-indigo-300 border border-indigo-500/30 px-2 py-0.5 rounded-full flex items-center gap-1 font-mono font-medium"
                            title="包含画面空间修饰（画幅裁切或去水印遮罩），导出时自动升轨为智能转码"
                          >
                            <span>📐</span>
                            <span>
                              {plan.spatialConfig.crop && plan.spatialConfig.crop.width > 0
                                ? `${plan.spatialConfig.crop.width}×${plan.spatialConfig.crop.height}`
                                : '空间修饰'}
                              {plan.spatialConfig.masks && plan.spatialConfig.masks.length > 0
                                ? ` · 💧${plan.spatialConfig.masks.length}`
                                : ''}
                            </span>
                          </span>
                        )}

                        {/* 状态徽章 */}
                        {isCompleted ? (
                          <span className="text-xs bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 px-2.5 py-0.5 rounded-full flex items-center gap-1 font-bold">
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                            <span>{plan.skipReason ? '已跳过' : '已完成 · 100%'}</span>
                          </span>
                        ) : isProcessing ? (
                          <span className="text-xs bg-blue-500/20 text-blue-300 border border-blue-500/30 px-2.5 py-0.5 rounded-full flex items-center gap-1 font-bold animate-pulse">
                            <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-400" />
                            <span>{progress?.stage === 'saving' ? '等待保存' : progress?.stage === 'failed' ? '处理失败' : '处理中'}</span>
                          </span>
                        ) : isQueued ? (
                          plan.id === engine.priorityPlanId ? (
                            <span className="text-xs bg-amber-500/20 text-amber-300 border border-amber-500/40 px-2.5 py-0.5 rounded-full flex items-center gap-1 font-bold">
                              <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
                              <span>优先排队</span>
                            </span>
                          ) : (
                            <span className="text-xs text-blue-300">等待处理</span>
                          )
                        ) : isFailed ? (
                          <span className="text-xs bg-rose-500/20 text-rose-300 border border-rose-500/30 px-2.5 py-0.5 rounded-full flex items-center gap-1 font-medium">
                            <AlertCircle className="w-3.5 h-3.5 text-rose-400" />
                            <span>失败</span>
                          </span>
                        ) : (
                          <span className="text-xs bg-amber-500/20 text-amber-300 border border-amber-500/30 px-2.5 py-0.5 rounded-full flex items-center gap-1 font-medium">
                            <Clock className="w-3.5 h-3.5 text-amber-400" />
                            <span>待执行</span>
                          </span>
                        )}
                      </div>
                    </div>

                    {(isProcessing || progress) && (
                      <div className="my-3 space-y-1.5" data-execution-progress={plan.id}>
                        <div className="flex justify-between gap-2 text-xs text-blue-200">
                          <span>{progressText}</span>
                          {progress?.percent != null && <span className="font-mono tabular-nums">{progress.percent}%</span>}
                        </div>
                        <div role="progressbar" aria-label={`${plan.title}导出进度`} aria-valuemin={0} aria-valuemax={100}
                          aria-valuenow={progress?.percent ?? undefined} aria-valuetext={progressText}
                          className="h-1.5 overflow-hidden rounded-full bg-white/10">
                          <div className={`h-full rounded-full ${progress?.stage === 'failed' ? 'bg-rose-400' : 'bg-blue-400'} ${progress?.percent == null ? 'w-full animate-pulse opacity-30' : 'transition-[width] duration-150'}`}
                            style={progress?.percent != null ? { width: `${progress.percent}%` } : undefined} />
                        </div>
                      </div>
                    )}
                    {/* 失败原因提示 */}
                    {isCompleted && plan.skipReason && <p className="mb-3 text-xs text-amber-200">{plan.skipReason}</p>}
                    {isFailed && plan.error && (
                      <div className="mb-3 p-2 rounded-xl bg-rose-950/30 border border-rose-500/20 text-[11px] font-sans text-rose-300 flex items-center gap-1.5">
                        <AlertCircle className="w-3.5 h-3.5 shrink-0 text-rose-400" />
                        <span className="truncate" title={plan.error}>失败原因: {plan.error}</span>
                      </div>
                    )}

                    {/* 已发布的成品可直接定位，包括停止或失败时保留的文件。 */}
                    {(isCompleted || Boolean(plan.outputPaths?.length)) && plan.outputPath && (
                      <div className="mb-3 p-2 rounded-xl bg-emerald-950/30 border border-emerald-500/20 text-[11px] font-mono text-emerald-300 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 truncate">
                          <FolderOpen className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
                          <span className="truncate" title={plan.outputPath}>
                            产物: {plan.outputPath}
                          </span>
                        </div>
                        <button
                          onClick={() => plan.outputPath && handleRevealInExplorer(plan.outputPath)}
                          className="shrink-0 px-2 py-0.5 rounded bg-emerald-600/30 hover:bg-emerald-600 text-emerald-200 hover:text-white font-sans text-[10px] transition-all"
                        >
                          打开目录
                        </button>
                      </div>
                    )}

                    {plan.resolvedEncoder && <p className="text-xs text-zinc-400 mb-2">实际编码器：{plan.resolvedEncoder.toUpperCase()}</p>}
                    {/* 统计指标行 */}
                    <div className="grid grid-cols-3 gap-2 py-2 px-3 rounded-xl bg-black/40 border border-white/5 text-xs font-mono mb-3">
                      <div>
                        <span className="text-zinc-400 text-[10px] block">切点数</span>
                        <span className="text-white font-bold">{plan.cutsCount} 个</span>
                      </div>
                      <div>
                        <span className="text-zinc-400 text-[10px] block">保留时长</span>
                        <span className="text-emerald-400 font-bold">
                          {plan.keptDurationMs === null ? '时长待确认' : formatTimecode(plan.keptDurationMs, false)}
                        </span>
                      </div>
                      <div>
                        <span className="text-zinc-400 text-[10px] block">原片总长</span>
                        <span className="text-zinc-300">
                          {plan.totalDurationMs === null ? '时长待确认' : formatTimecode(plan.totalDurationMs, false)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* 底部操作区 */}
                  <div className="pt-3 border-t border-white/5 flex items-center justify-between text-xs">
                    <span className="text-[11px] text-zinc-400 font-mono">
                      更新: {new Date(plan.updatedAt).toLocaleTimeString()}
                    </span>

                    <div className="flex items-center gap-2">
                      {/* 复制 JSON */}
                      <button
                        onClick={() => handleCopyJson(plan)}
                        className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-zinc-400 hover:text-white transition-all focus-visible:ring-2 focus-visible:ring-blue-500"
                        title="复制方案 JSON"
                      >
                        {copiedId === plan.id ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      </button>

                      {/* 编辑回载 */}
                      <button
                        onClick={() => onLoadPlanIntoCutter(plan)}
                        className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-zinc-300 hover:text-white flex items-center gap-1 transition-all border border-white/10 focus-visible:ring-2 focus-visible:ring-blue-500 active:scale-95"
                        title={plan.compressionOnly ? '编辑整片压缩参数' : '将方案回载至工作台进行二次编辑'}
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span>编辑</span>
                      </button>

                      {/* 停止导出 / 移出队列 / 单独启动 / 立即执行 / 重新导出 / 重试 */}
                      {isProcessing ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setPlanToStop(plan)}
                            disabled={actionLoading}
                            className="px-2.5 py-1.5 rounded-lg bg-rose-600/90 hover:bg-rose-500 text-white font-bold flex items-center gap-1 transition-all shadow-md active:scale-95 text-xs focus-visible:ring-2 focus-visible:ring-rose-400"
                            title="中断导出并安全清理临时切片"
                          >
                            <Square className="w-3.5 h-3.5 fill-current" />
                            <span>停止导出</span>
                          </button>
                        </div>
                      ) : isQueued ? (
                        <div className="flex items-center gap-1.5">
                          {engine.queuePaused && (
                            plan.id === engine.priorityPlanId ? (
                              <span className="px-2.5 py-1.5 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-300 font-bold flex items-center gap-1 text-xs">
                                <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" />
                                <span>优先任务</span>
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => handleSetPriority(plan.id)}
                                disabled={actionLoading}
                                className="px-2.5 py-1.5 rounded-lg bg-amber-600/90 hover:bg-amber-500 text-white font-bold flex items-center gap-1 transition-all shadow-md active:scale-95 text-xs focus-visible:ring-2 focus-visible:ring-amber-400"
                                title="队列暂停时，指定该任务为下一优先执行任务"
                              >
                                <Star className="w-3.5 h-3.5" />
                                <span>单独启动</span>
                              </button>
                            )
                          )}
                          <button
                            type="button"
                            onClick={() => void applySelection('dequeue', [plan])}
                            disabled={actionLoading}
                            className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-zinc-300 hover:text-white font-medium flex items-center gap-1 transition-all text-xs"
                            title="移出调度队列，恢复为待执行状态"
                          >
                            <span>移出队列</span>
                          </button>
                        </div>
                      ) : isFailed ? (
                        <button
                          disabled={isRunning}
                          onClick={() => handleExecuteSingle(plan.id)}
                          className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold flex items-center gap-1.5 transition-all shadow-md active:scale-95 text-xs focus-visible:ring-2 focus-visible:ring-rose-400"
                        >
                          {isRunning ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>排队中...</span>
                            </>
                          ) : (
                            <>
                              <RefreshCw className="w-3.5 h-3.5" />
                              <span>↻ 重试剪辑</span>
                            </>
                          )}
                        </button>
                      ) : isCompleted ? (
                        <button
                          disabled={isRunning}
                          onClick={() => handleExecuteSingle(plan.id)}
                          className="px-3 py-1.5 rounded-lg bg-zinc-700 hover:bg-zinc-600 text-white font-semibold flex items-center gap-1.5 transition-all shadow-md active:scale-95 text-xs focus-visible:ring-2 focus-visible:ring-blue-500"
                        >
                          {isRunning ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>排队中...</span>
                            </>
                          ) : (
                            <>
                              <RefreshCw className="w-3.5 h-3.5" />
                              <span>↻ 重新导出</span>
                            </>
                          )}
                        </button>
                      ) : (
                        <button
                          disabled={isRunning}
                          onClick={() => handleExecuteSingle(plan.id)}
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 shadow-emerald-500/20 text-white font-semibold flex items-center gap-1.5 transition-all shadow-md active:scale-95 text-xs focus-visible:ring-2 focus-visible:ring-emerald-400"
                        >
                          {isRunning ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>提交中...</span>
                            </>
                          ) : (
                            <>
                              <Rocket className="w-3.5 h-3.5" />
                              <span>🚀 立即执行</span>
                            </>
                          )}
                        </button>
                      )}

                      {/* 删除按钮 */}
                      <button
                        onClick={() => handleDeleteClick(plan)}
                        disabled={isProcessing || batchRunning}
                        className="p-1.5 rounded-lg bg-white/5 hover:bg-rose-500/15 text-rose-400/80 hover:text-rose-300 transition-colors focus-visible:ring-2 focus-visible:ring-rose-500/40"
                        title={isProcessing ? '处理中，完成后可删除' : isQueued ? '移出队列并删除方案' : '删除方案'}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {pages > 1 && <div className="flex justify-center gap-4 text-xs text-zinc-300"><button disabled={visiblePage === 1} onClick={() => setPage(visiblePage - 1)}>上一页</button><span>第 {visiblePage} / {pages} 页，每页 50 项</span><button disabled={visiblePage === pages} onClick={() => setPage(visiblePage + 1)}>下一页</button></div>}
      </div>

      {/* 应用内置暗黑确认删除模态框（彻底消除白底系统弹窗） */}
      {deleteIds && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in select-none"
          onClick={() => setDeleteIds(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl bg-[#161b22] border border-rose-500/30 p-6 shadow-2xl text-left relative animate-in zoom-in-95"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-4">
              <div className="w-10 h-10 rounded-xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-center shrink-0">
                <AlertCircle className="w-5 h-5 text-rose-400" />
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="text-base font-bold text-white mb-1.5">
                  确认删除方案记录？
                </h3>
                <p className="text-xs text-zinc-300 mb-2 leading-relaxed">
                  即将永久删除方案记录：
                  <span className="text-rose-300 font-mono font-semibold block mt-1 truncate">
                    {deleteTargets.length} 项 {deleteTargets.length === 1 && `· ${deleteTargets[0].title}`}
                  </span>
                </p>
                <p className="text-[11px] text-zinc-400 leading-normal">
                  原视频和已导出的文件都会保留。排队中的方案会同时移出队列。
                </p>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setDeleteIds(null)}
                className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-zinc-300 hover:text-white text-xs font-semibold transition-all focus-visible:ring-2 focus-visible:ring-blue-500 active:scale-95"
              >
                取消 (Esc)
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={batchRunning || !deleteTargets.length}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold transition-all shadow-lg shadow-rose-600/30 active:scale-95 focus-visible:ring-2 focus-visible:ring-rose-400 flex items-center gap-1.5"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>确认永久删除</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 单任务中断停止确认模态框 */}
      {planToStop && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in select-none"
          onClick={() => setPlanToStop(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl bg-[#161b22] border border-rose-500/40 p-6 shadow-2xl text-left relative animate-in zoom-in-95"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-4">
              <div className="w-10 h-10 rounded-xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-center shrink-0">
                <Square className="w-5 h-5 text-rose-400 fill-current" />
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="text-base font-bold text-white mb-1.5">
                  确认停止导出此任务？
                </h3>
                <p className="text-xs text-zinc-300 mb-2 leading-relaxed">
                  即将停止方案导出：
                  <span className="text-rose-300 font-mono font-semibold block mt-1 truncate" title={planToStop.title}>
                    「{planToStop.title}」
                  </span>
                </p>
                <p className="text-[11px] text-zinc-400 leading-normal">
                  停止后会清理本次的临时文件。清理完成后方案回到待执行，未清完会标为失败。已生成的完整成品会保留。
                </p>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setPlanToStop(null)}
                className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-zinc-300 hover:text-white text-xs font-semibold transition-all focus-visible:ring-2 focus-visible:ring-blue-500 active:scale-95"
              >
                继续导出 (Esc)
              </button>
              <button
                type="button"
                disabled={actionLoading}
                onClick={handleConfirmStop}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold transition-all shadow-lg shadow-rose-600/30 active:scale-95 focus-visible:ring-2 focus-visible:ring-rose-400 flex items-center gap-1.5"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                <span>确认停止</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 全局全部停止确认模态框 */}
      {confirmCancelAll && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in select-none"
          onClick={() => setConfirmCancelAll(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl bg-[#161b22] border border-rose-500/40 p-6 shadow-2xl text-left relative animate-in zoom-in-95"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-4">
              <div className="w-10 h-10 rounded-xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-center shrink-0">
                <Square className="w-5 h-5 text-rose-400 fill-current" />
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="text-base font-bold text-white mb-1.5">
                  确认全部停止？
                </h3>
                <p className="text-xs text-zinc-300 mb-2 leading-relaxed">
                  正在提交的批次将停止接收剩余方案，运行中的导出会停止，排队与优先任务将移出队列。
                </p>
                <p className="text-[11px] text-zinc-400 leading-normal">
                  排队方案会退回待执行。当前导出停止后，临时文件未清完会标为失败。已生成的完整成品和已有结果会保留。
                </p>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setConfirmCancelAll(false)}
                className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-zinc-300 hover:text-white text-xs font-semibold transition-all focus-visible:ring-2 focus-visible:ring-blue-500 active:scale-95"
              >
                取消 (Esc)
              </button>
              <button
                type="button"
                disabled={actionLoading}
                onClick={handleConfirmCancelAll}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold transition-all shadow-lg shadow-rose-600/30 active:scale-95 focus-visible:ring-2 focus-visible:ring-rose-400 flex items-center gap-1.5"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                <span>确认全部停止</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
