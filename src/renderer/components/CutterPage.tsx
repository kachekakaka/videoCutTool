import React, { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from 'react';
import { MediaMetadata, RetentionDecision, PlanRecord, CompressConfig, SpatialCropBox, SpatialMaskItem, OutputMode } from '../../shared/types';
import { COMPRESS_PRESETS, formatCompressQuality } from '../../shared/compressPresets';
import { CompressionSettings } from './CompressionSettings';
import { VideoCompareView, PreviewSample } from './VideoCompareView';
import { VideoPlayer, VideoPlayerRef, formatTimecode } from './VideoPlayer';
import { Timeline, TimelineRef } from './Timeline';
import { SegmentCardsGrid } from './SegmentCardsGrid';
import { WorkbenchModeBar, WorkbenchMode, SpatialSubMode, CropRatioType, MaskType, SpatialScope } from './WorkbenchModeBar';
import { SpatialOverlay } from './SpatialOverlay';
import { RetentionDraft, DraftSnapshot } from '../../shared/RetentionDraft';
import { makeEven, hasSpatialEffects } from '../../shared/spatialFiltergraph';
import { useAppData } from '../AppDataContext';
import { TimelineRepairConfirmation, TimelineRepairProgress } from '../../shared/timelineRepair';
import { TimelineRepairDialog } from './TimelineRepairDialog';
import { usePlaybackVolume } from '../media/usePlaybackVolume';
import {
  Film,
  Scissors,
  Save,
  Rocket,
  CheckCircle2,
  AlertCircle,
  Loader2,
  Undo2,
  Redo2,
  FolderOpen,
  UploadCloud,
  Zap,
  Settings,
  Sparkles,
  Eye,
  Keyboard,
  Info,
  SlidersHorizontal,
  X,
} from 'lucide-react';

export type CutterLoadRequest = Readonly<{
  generation: number;
  selection: Readonly<{ kind: 'file'; path: string }> | Readonly<{ kind: 'plan'; record: PlanRecord }>;
}>;

interface CutterPageProps {
  onOpenVideo: () => void;
  loadRequest: CutterLoadRequest | null;
  onPlanSaved?: () => void;
  isActive?: boolean;
  onRequestVideo: (path: string) => void;
  onVideoLoaded: (path: string) => void;
  workbenchMode: WorkbenchMode;
  onWorkbenchModeChange: (mode: WorkbenchMode) => void;
  onSpatialActiveChange: (active: boolean) => void;
}

type PreparedStream = { release: () => void };

interface WorkbenchNotice {
  type: 'success' | 'error' | 'warning' | 'info';
  message: string;
  persistent?: boolean;
  undo?: { draft: RetentionDraft; version: number };
}

const noticeStyles = {
  success: 'bg-[#12261e] border-emerald-500/40 text-emerald-200',
  warning: 'bg-[#291f0c] border-amber-500/40 text-amber-200',
  error: 'bg-[#281316] border-rose-500/40 text-rose-200',
  info: 'bg-[#152235] border-sky-500/40 text-sky-200',
};

function NoticeBar({ notice, dismiss, undo }: {
  notice: WorkbenchNotice;
  dismiss: (notice: WorkbenchNotice) => void;
  undo?: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const paused = hovered && (notice.type === 'success' || notice.type === 'info');
  useEffect(() => {
    if (notice.persistent || notice.type === 'error' || paused) return;
    const timer = setTimeout(() => dismiss(notice), notice.type === 'warning' ? 4000 : 3500);
    return () => clearTimeout(timer);
  }, [notice, paused, dismiss]);
  const Icon = notice.type === 'info' ? Info : notice.type === 'success' ? CheckCircle2 : AlertCircle;
  return (
    <div role={notice.type === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
      className={`flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-xs shadow-xl ${noticeStyles[notice.type]}`}>
      <Icon className="shrink-0" size={16} />
      <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">{notice.message}</span>
      {undo && <button onClick={undo} className="flex shrink-0 items-center gap-1 rounded bg-white/10 px-2 py-1 hover:bg-white/20"><Undo2 size={13} />撤销</button>}
      {!notice.persistent && <button onClick={() => dismiss(notice)} aria-label="关闭提示" className="p-1 rounded hover:bg-white/10"><X size={14} /></button>}
    </div>
  );
}

const getCompareCacheKey = (videoPath: string, config: CompressConfig, timestamps: number[]) =>
  JSON.stringify([videoPath, config, timestamps]);

export const CutterPage: React.FC<CutterPageProps> = ({
  onOpenVideo,
  loadRequest,
  onPlanSaved,
  isActive = true,
  onRequestVideo,
  onVideoLoaded,
  workbenchMode,
  onWorkbenchModeChange: setWorkbenchMode,
  onSpatialActiveChange,
}) => {
  const { config: appConfig, plans } = useAppData();
  const loadEpoch = useRef(0);
  const scanId = useRef<string | null>(null);
  const streamPreparation = useRef<PreparedStream | null>(null);
  const acceptedGeneration = useRef<number | null>(null);
  const pendingSelection = useRef<CutterLoadRequest | null>(null);
  const requestRef = useRef(loadRequest); requestRef.current = loadRequest;
  const activeRef = useRef(isActive); activeRef.current = isActive;
  const repairRequest = useRef<string | null>(null);
  const repairCanceled = useRef(false);
  const repairConfirmationAnswered = useRef(false);
  const [repairConfirmation, setRepairConfirmation] = useState<TimelineRepairConfirmation | null>(null);
  const [repairSource, setRepairSource] = useState<string | null>(null);
  const [sourceConfirmation, setSourceConfirmation] = useState<{ record: PlanRecord; token: string; fileInfo?: { size: number; modifiedAt: string } } | null>(null);
  const loadedRevision = useRef<string | undefined>(undefined);
  const [repairProgress, setRepairProgress] = useState<TimelineRepairProgress | null>(null);
  const [repairMessage, setRepairMessage] = useState('');
  const [repairedOutput, setRepairedOutput] = useState<string | null>(null);
  const [cancelingRepair, setCancelingRepair] = useState(false);
  const cancelRepair = () => { repairConfirmationAnswered.current = true; setRepairConfirmation(null); if (repairRequest.current) { repairCanceled.current = true; setCancelingRepair(true); void window.electronAPI?.cancelRepair(repairRequest.current).catch(() => {}); } };
  useEffect(() => window.electronAPI?.onRepairProgress(progress => { if (repairRequest.current === progress.requestId) setRepairProgress(progress); }), []);
  useEffect(() => window.electronAPI?.onRepairConfirmation(confirmation => {
    if (repairRequest.current !== confirmation.requestId) return;
    if (repairCanceled.current || !activeRef.current) { void window.electronAPI?.cancelRepair(confirmation.requestId).catch(() => {}); return; }
    repairConfirmationAnswered.current = false; setRepairConfirmation(confirmation);
  }), []);
  useEffect(() => { if (!isActive && repairConfirmation) cancelRepair(); }, [isActive, repairConfirmation]);
  const confirmRepair = () => {
    if (!repairConfirmation || repairCanceled.current || repairConfirmationAnswered.current) return;
    repairConfirmationAnswered.current = true;
    const id = repairConfirmation.requestId;
    setRepairConfirmation(null);
    void window.electronAPI?.confirmRepair(id, true).catch(error => {
      if (repairRequest.current !== id) return;
      cancelRepair(); setRepairMessage(`修复确认未完成：${String(error)}`);
    });
  };
  const startRepair = async () => {
    const api = window.electronAPI;
    if (!api || !repairSource || repairRequest.current) return;
    const id = crypto.randomUUID(), epoch = loadEpoch.current;
    repairRequest.current = id; repairCanceled.current = false; setRepairConfirmation(null); setRepairMessage(''); setRepairedOutput(null); setCancelingRepair(false); setRepairProgress({ requestId: id, stage: 'checking' });
    try {
      const result = await api.repairTimeline(repairSource, id);
      if (result.output) {
        const currentSource = loadEpoch.current === epoch;
        setRepairedOutput(result.output);
        // 发布完成与取消/切换素材可能交错；保留成品，但旧结果不能清掉新素材入口或强制打开。
        if (currentSource && !repairCanceled.current) setRepairSource(null);
        setRepairMessage(currentSource && repairCanceled.current
          ? '取消时修复文件已保存，已保留成品，可手动打开。原片和已保存方案不变，不迁移切点。'
          : '已无损保存修复后的 MP4。原片和已保存方案保留；新草稿不继承原方案切点。');
        if (currentSource && !repairCanceled.current && activeRef.current) onRequestVideo(result.output);
      } else setRepairMessage('已取消修复，原片和已保存方案保持不变。');
    } catch (error) { setRepairMessage(`修复未完成：${String(error)}`); }
    finally { if (repairRequest.current === id) { repairRequest.current = null; setRepairConfirmation(null); setRepairProgress(null); setCancelingRepair(false); } }
  };
  const cancelStreamPreparation = () => { streamPreparation.current?.release(); };
  const cancelScan = () => { if (scanId.current) void window.electronAPI?.cancelKeyframes(scanId.current).catch(() => {}); scanId.current = null; };
  const submitLock = useRef(false);
  const [metadata, setMetadata] = useState<MediaMetadata | null>(null);
  const [readySelectionId, setReadySelectionId] = useState<number | null>(null);
  const selectionReady = loadRequest !== null && readySelectionId === loadRequest.generation;
  const [isLoading, setIsLoading] = useState(false);
  const [streamPreparationProgress, setStreamPreparationProgress] = useState<number | null>(null);
  const [preparedStream, setPreparedStream] = useState<PreparedStream | null>(null);
  const cancelVideoPreparation = () => {
    loadEpoch.current++; pendingSelection.current = null;
    cancelScan(); cancelStreamPreparation();
    setSourceConfirmation(null); setIsLoading(false); setStreamPreparationProgress(null); setMetadata(null); setRepairSource(null); setNotice(null);
  };
  const [isKeyframeScanning, setIsKeyframeScanning] = useState(false);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  // 跨 Tab 重新切回工作台时，微延时触发 resize 事件，确保时间轴 Canvas 自适应重新测算并重绘
  useEffect(() => {
    if (isActive) {
      const timer = setTimeout(() => {
        window.dispatchEvent(new Event('resize'));
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [isActive]);

  // 核心领域深模块草稿
  const [draft, setDraft] = useState<RetentionDraft | null>(null);
  const [draftVersion, setDraftVersion] = useState(0);
  const versionRef = useRef(0);
  const [selectingOutputs, setSelectingOutputs] = useState(false);
  const [selectedOutputSegments, setSelectedOutputSegments] = useState<string[]>([]);

  // 历史快照栈支持撤销/重做 (Undo / Redo)
  const [history, setHistory] = useState<DraftSnapshot[]>([]);
  const [future, setFuture] = useState<DraftSnapshot[]>([]);

  // 试听区间
  const [auditionRange, setAuditionRange] = useState<{ startMs: number; endMs: number } | null>(null);

  // 微调步长选择 (ms，默认为 100ms 即 0.1s)
  const [nudgeStepMs, setNudgeStepMs] = useState(100);

  // 仅改变布局，不切换播放会话。
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [isExpandedView, setExpandedView] = useState(false);
  const timelineRef = useRef<TimelineRef>(null);

  // 安全产物预定路径 (防重名递增预显)
  const [safeOutputPath, setSafeOutputPath] = useState<string>('');

  // 执行与提示状态
  const [executing, setExecuting] = useState(false);
  const [notice, setNotice] = useState<WorkbenchNotice | null>(null);
  const dismissNotice = useCallback((item: WorkbenchNotice) => {
    setNotice(current => current === item ? null : current);
  }, []);
  const [saveError, setSaveError] = useState('');
  const playbackAudio = usePlaybackVolume(message => setNotice({ type: 'error', message }));

  // 当前绑定方案状态与保存模态框
  const [currentPlanId, setCurrentPlanId] = useState<string | null>(null);
  const [currentPlanTitle, setCurrentPlanTitle] = useState<string>('');
  const [showSaveModal, setShowSaveModal] = useState(false);
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [planTitleInput, setPlanTitleInput] = useState('');
  const [saveMode, setSaveMode] = useState<'update' | 'new'>('update');
  const [showNoCutWarningModal, setShowNoCutWarningModal] = useState(false);
  const [confirmOutputModeSwitch, setConfirmOutputModeSwitch] = useState<'separate' | 'single' | null>(null);
  const outputModeDialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelOutputModeRef = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (!confirmOutputModeSwitch) return;
    const dialog = outputModeDialogRef.current;
    if (!dialog) return;
    const trigger = document.activeElement as HTMLElement | null;
    // 原生模态层阻止背景接收焦点和点击，关闭时回到触发按钮。
    dialog.showModal();
    cancelOutputModeRef.current?.focus();
    return () => { dialog.close(); if (trigger?.isConnected) trigger.focus(); };
  }, [confirmOutputModeSwitch]);
  const boundPlanBusy = plans.some(plan => plan.id === currentPlanId && (plan.status === 'queued' || plan.status === 'processing'));

  // 降码设置面板与就地画质对比视窗状态
  const [panel, setPanel] = useState<'compress' | 'export' | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const exportButtonRef = useRef<HTMLButtonElement>(null);
  const compressButtonRef = useRef<HTMLButtonElement>(null);
  const [mainViewportMode, setMainViewportMode] = useState<'player' | 'compare'>('player');

  // 工作台模式由 App 统一管理，顶栏和工具栏共用同一状态。
  const [spatialSubMode, setSpatialSubMode] = useState<SpatialSubMode>('crop');
  const [cropRatio, setCropRatio] = useState<CropRatioType>('free');
  const [isCropLocked, setIsCropLocked] = useState(false);
  const [activeMaskType, setActiveMaskType] = useState<MaskType>('delogo');
  const [spatialScope, setSpatialScope] = useState<SpatialScope>('global');
  const [selectedMaskId, setSelectedMaskId] = useState<string | null>(null);

  useEffect(() => {
    if (workbenchMode === 'spatial') {
      playerRef.current?.pause();
      setIsPlaying(false);
    }
  }, [workbenchMode]);

  // 画质对比抽样画格、选中的场景页码及视图模式常驻工作台（跨 Tab / 跨视窗绝不丢失）
  const [compareCache, setCompareCache] = useState<{ key: string; samples: PreviewSample[] }>({ key: '', samples: [] });
  const [compareError, setCompareError] = useState<string | null>(null);
  const [currentCompareSampleIndex, setCurrentCompareSampleIndex] = useState<number>(0);
  const [compareViewMode, setCompareViewMode] = useState<'split' | 'side-by-side'>('split');
  const [customSampleTimestampsMs, setCustomSampleTimestampsMs] = useState<number[] | null>(null);
  const [isAddingCompareSample, setIsAddingCompareSample] = useState(false);
  const compareEpochRef = useRef(0);
  const pendingCompareAdditionRef = useRef<{ id: string } | null>(null);
  const compareLeasesRef = useRef(new Set<string>());
  const releaseCompareLease = (id: string) => { compareLeasesRef.current.delete(id); void window.electronAPI?.releaseCompressionPreview(id).catch(() => {}); };
  const cancelCompareAddition = useCallback(() => {
    if (pendingCompareAdditionRef.current) void window.electronAPI?.cancelCompressionPreview(pendingCompareAdditionRef.current.id).catch(() => {});
    pendingCompareAdditionRef.current = null;
    setIsAddingCompareSample(false);
  }, []);
  const invalidateComparePreview = useCallback(() => {
    compareEpochRef.current += 1;
    cancelCompareAddition();
    setCompareCache({ key: '', samples: [] });
    setCompareError(null);
  }, [cancelCompareAddition]);
  useEffect(() => { invalidateComparePreview(); }, [appConfig.ffmpegPath, appConfig.ffprobePath]);

  // 从领域模型派生数据（受 draftVersion 驱动响应式刷新）
  const cuts = useMemo(() => (draft ? draft.getCuts() : []), [draft, draftVersion]);
  const segments = useMemo(() => (draft ? draft.getSegments() : []), [draft, draftVersion]);
  const keptDurationMs = useMemo(() => (draft ? draft.getKeptDurationMs() : 0), [draft, draftVersion]);
  const discardedDurationMs = useMemo(() => (draft ? draft.getDiscardedDurationMs() : 0), [draft, draftVersion]);
  const outputMode = draft?.outputMode ?? 'single';
  const outputs = useMemo(() => draft?.getOutputs() ?? [], [draft, draftVersion]);
  const outputNumbers = useMemo(() => Object.fromEntries(outputs.flatMap((output, index) => output.segmentIds.map(id => [id, index + 1]))), [outputs]);
  const stripOriginalCover = draft ? draft.stripOriginalCover : true;

  // 降码模式状态与当前配置派生
  const isCompressMode = Boolean(draft?.compress?.enabled);
  const isPreciseMode = draft?.exportPrecision === 'frame';
  useLayoutEffect(() => {
    if (!selectionReady || workbenchMode !== 'temporal' || mainViewportMode !== 'player') setExpandedView(false);
  }, [selectionReady, workbenchMode, mainViewportMode]);

  useLayoutEffect(() => {
    if (!panel) return;
    if (!isActive || !selectionReady || isExpandedView || (panel === 'compress' && !isCompressMode)) {
      setPanel(null);
      return;
    }
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || exportButtonRef.current?.contains(target) || compressButtonRef.current?.contains(target)) return;
      setPanel(null);
    };
    document.addEventListener('pointerdown', closeOutside, true);
    return () => document.removeEventListener('pointerdown', closeOutside, true);
  }, [panel, isActive, isExpandedView, selectionReady, isCompressMode]);
  const boundaryLeadMs = useMemo(() => {
    if (!draft || !metadata || isPreciseMode) return 0;
    return draft.getSegments().filter(segment => segment.decision === 'keep').reduce((max, segment) => {
      let low = 0, high = metadata.keyframes.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (metadata.keyframes[middle] <= segment.startMs) low = middle + 1;
        else high = middle;
      }
      const key = metadata.keyframes[low - 1] ?? 0;
      return Math.max(max, segment.startMs - key);
    }, 0);
  }, [draft, draftVersion, metadata, isPreciseMode]);
  const currentCompressConfig = useMemo<CompressConfig>(() => {
    return draft?.compress ? { ...draft.compress } : {
      enabled: false,
      preset: 'balanced',
      hardwareAcceleration: true,
    };
  }, [draft, draftVersion]);

  // 当前播放头所在分段（用于分段级空间修饰局部覆盖）
  const currentSegment = useMemo(() => {
    if (segments.length === 0) return null;
    const found = segments.find((s) => currentTimeMs >= s.startMs && currentTimeMs < s.endMs);
    return found || segments[segments.length - 1];
  }, [segments, currentTimeMs]);

  const targetSegmentId = spatialScope === 'segment' ? currentSegment?.id : undefined;

  // 派生当前生效的空间配置
  const effectiveSpatial = useMemo(() => {
    return draft?.getEffectiveSpatialConfig(targetSegmentId);
  }, [draft, draftVersion, targetSegmentId]);

  const currentCropBox = effectiveSpatial?.crop;
  const currentMasks = effectiveSpatial?.masks || [];
  const hasSpatialActive = Boolean(draft?.hasSpatialConfig(metadata ? { width: metadata.width, height: metadata.height } : undefined));
  useEffect(() => { onSpatialActiveChange(hasSpatialActive); }, [hasSpatialActive, onSpatialActiveChange]);
  const exportCompressConfig: CompressConfig = hasSpatialActive && !isCompressMode ? { enabled: true, preset: 'balanced' } : currentCompressConfig;
  const outputPolicyKey = JSON.stringify([exportCompressConfig.enabled, exportCompressConfig.preset, isPreciseMode, appConfig.ffprobePath]);
  useEffect(() => { setCropRatio(currentCropBox?.ratio ?? 'free'); setIsCropLocked(currentCropBox?.locked ?? false); }, [draft, draftVersion, targetSegmentId]);

  const segmentSpatialMap = useMemo(() => {
    if (!draft) return undefined;
    const map: Record<string, boolean> = {};
    for (const [segId, cfg] of Object.entries(draft.segmentSpatialOverrides)) {
      map[segId] = hasSpatialEffects(cfg, metadata ? { width: metadata.width, height: metadata.height } : undefined);
    }
    return map;
  }, [draft, draftVersion]);

  // 计算用于画质对比抽样的代表性时间戳 (系统自动推荐保证至少 3 个场景)
  const sampleTimestamps = useMemo(() => {
    const keptSegs = segments.filter((s) => s.decision === 'keep');
    if (keptSegs.length === 0) {
      const dur = metadata?.durationMs || 10000;
      return [Math.round(dur * 0.2), Math.round(dur * 0.5), Math.round(dur * 0.8)];
    }
    // 只有 1 个保留分段时（比如未打切点全片保留，或单段较长）：在段内均匀抽取 20%、50%、80% 处的 3 帧
    if (keptSegs.length === 1) {
      const seg = keptSegs[0];
      const span = seg.endMs - seg.startMs;
      return [
        Math.round(seg.startMs + span * 0.2),
        Math.round(seg.startMs + span * 0.5),
        Math.round(seg.startMs + span * 0.8),
      ];
    }
    // 有 2 个保留分段时：段 1 抽 1 帧 (50%)，段 2 抽 2 帧 (35%, 70%)，凑足 3 帧
    if (keptSegs.length === 2) {
      const s1 = keptSegs[0];
      const s2 = keptSegs[1];
      const span1 = s1.endMs - s1.startMs;
      const span2 = s2.endMs - s2.startMs;
      return [
        Math.round(s1.startMs + span1 * 0.5),
        Math.round(s2.startMs + span2 * 0.35),
        Math.round(s2.startMs + span2 * 0.7),
      ];
    }
    // 3 个或以上保留段时：每个段落取中央中点，最多取 5 帧
    return keptSegs.map((s) => Math.round((s.startMs + s.endMs) / 2)).slice(0, 5);
  }, [segments, metadata?.durationMs]);

  // 派生实际生效的对比抽样时间戳（用户自定义 vs 系统自动推荐）
  const isCustomizedSamples = customSampleTimestampsMs !== null;
  const effectiveSampleTimestamps = useMemo(() => {
    return customSampleTimestampsMs !== null ? customSampleTimestampsMs : sampleTimestamps;
  }, [customSampleTimestampsMs, sampleTimestamps]);

  // 缓存必须同时匹配视频、参数与场景列表，避免旧图片短暂出现在新上下文中。
  const compareRequestKey = getCompareCacheKey(metadata?.filePath || '', currentCompressConfig, effectiveSampleTimestamps);
  const currentCompareKeyRef = useRef(compareRequestKey);
  currentCompareKeyRef.current = compareRequestKey;
  const cachedCompareSamples = compareCache.key === compareRequestKey ? compareCache.samples : [];
  useEffect(() => {
    const used = new Set(cachedCompareSamples.map(sample => sample.cacheLeaseId).filter((id): id is string => Boolean(id)));
    for (const id of compareLeasesRef.current) if (!used.has(id)) releaseCompareLease(id);
  }, [compareCache, compareRequestKey]);
  const isLoadingCompareSamples = compareCache.key !== compareRequestKey;

  useEffect(() => {
    cancelCompareAddition();
  }, [compareRequestKey, mainViewportMode, isActive, cancelCompareAddition]);

  useEffect(() => () => {
    compareEpochRef.current += 1;
    cancelCompareAddition();
    loadEpoch.current++;
    cancelScan();
    cancelStreamPreparation();
    if (repairRequest.current) void window.electronAPI?.cancelRepair(repairRequest.current).catch(() => {});
    for (const id of compareLeasesRef.current) releaseCompareLease(id);
  }, []);

  // 首批加载也由工作台持有；视图只呈现结果，不再与新增请求各自维护一套缓存。
  useEffect(() => {
    if (!isActive || !selectionReady || mainViewportMode !== 'compare' || isLoading || !metadata?.filePath || compareCache.key === compareRequestKey) return;
    let active = true;
    const requestId = crypto.randomUUID();
    const epoch = compareEpochRef.current;
    setCompareError(null);
    const isCurrent = () => active && epoch === compareEpochRef.current && currentCompareKeyRef.current === compareRequestKey;
    const fetchSamples = async () => {
      try {
        if (!window.electronAPI?.previewCompressionSamples) throw new Error('未检测到预览采样服务通道');
        const result = await window.electronAPI.previewCompressionSamples(metadata.filePath, effectiveSampleTimestamps, currentCompressConfig, requestId);
        if (!isCurrent()) { releaseCompareLease(requestId); return; }
        compareLeasesRef.current.add(requestId);
        const samples = effectiveSampleTimestamps.flatMap((timestampMs) => {
          const sample = result.find((item) => item.timestampMs === timestampMs);
          return sample ? [sample] : [];
        }).map((sample, index) => ({ ...sample, index }));
        setCompareCache({ key: compareRequestKey, samples });
        setCurrentCompareSampleIndex((index) => Math.min(index, Math.max(0, samples.length - 1)));
        if (samples.length === 0) setCompareError('未能抽取到有效测试画格，请调整参数或点击重新加载');
      } catch (err) {
        if (!isCurrent()) return;
        setCompareCache({ key: compareRequestKey, samples: [] });
        setCompareError(err instanceof Error ? err.message : '加载预览抽样失败');
      }
    };
    const timer = setTimeout(() => void fetchSamples(), 300);
    return () => { active = false; clearTimeout(timer); void window.electronAPI?.cancelCompressionPreview(requestId).catch(() => {}); };
  }, [compareRequestKey, compareCache, mainViewportMode, isLoading, isActive, selectionReady]);

  // 实时推导预定安全产物路径
  useEffect(() => {
    if (!metadata?.filePath || !outputs.length) {
      setSafeOutputPath('');
      return;
    }
    let isCancelled = false;
    if (window.electronAPI?.resolveOutputPath) {
      window.electronAPI
        .resolveOutputPath(metadata.filePath, outputs.length, currentPlanTitle, exportCompressConfig, stripOriginalCover, metadata.streams, draft?.exportPrecision)
        .then((resolved) => {
          if (!isCancelled) {
            setSafeOutputPath(resolved);
          }
        })
        .catch((err) => {
          if (!isCancelled) { setSafeOutputPath(''); setNotice({ type: 'error', message: `输出格式或路径不可用：${String(err)}` }); }
        });
    }
    return () => {
      isCancelled = true;
    };
  }, [metadata, outputs.length, currentPlanTitle, outputPolicyKey, stripOriginalCover]);



  const playerRef = useRef<VideoPlayerRef | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mainPlayerActive = isActive && selectionReady && !isLoading && mainViewportMode === 'player';
  useEffect(() => {
    // 只释放已完成的准备；播放器尚未启用时，正在分析的会话仍由加载流程持有。
    if (!mainPlayerActive) preparedStream?.release();
  }, [mainPlayerActive, preparedStream]);
  const shortcutsEnabled = isActive && selectionReady && !repairConfirmation && !isLoading && !showSaveModal && !showNoCutWarningModal && !confirmOutputModeSwitch && !panel && workbenchMode === 'temporal';
  const canExpand = shortcutsEnabled && mainViewportMode === 'player';
  useEffect(() => { if (!isActive || mainViewportMode !== 'player') { playerRef.current?.pause(); setAuditionRange(null); } }, [isActive, mainViewportMode]);

  // 同一轮 React 更新中也要能识别已经失效的撤销入口。
  const advanceDraft = useCallback(() => {
    const version = ++versionRef.current;
    setDraftVersion(version);
    setSelectingOutputs(false);
    setSelectedOutputSegments([]);
    setNotice(previous => previous?.undo ? null : previous);
    return version;
  }, []);

  const commitDraftChange = useCallback(
    (mutator: (d: RetentionDraft) => boolean | void) => {
      if (!draft) return null;
      const snap = draft.snapshot();
      const res = mutator(draft);
      if (res === false || JSON.stringify(snap) === JSON.stringify(draft.snapshot())) return null;
      setHistory((prev) => [...prev, snap].slice(-100));
      setFuture([]);
      return { draft, version: advanceDraft() };
    },
    [draft, advanceDraft]
  );

  const editWithNotice = (mutate: (d: RetentionDraft) => boolean | void, message: string, type: 'success' | 'info' = 'success') => {
    const undo = commitDraftChange(mutate);
    if (undo) setNotice({ type, message, undo });
  };

  // 撤销操作 (Undo, Ctrl+Z)
  const handleUndo = useCallback(() => {
    if (!draft || history.length === 0) return;
    const previous = history[history.length - 1];
    const currentSnap = draft.snapshot();
    setHistory((prev) => prev.slice(0, prev.length - 1));
    setFuture((prev) => [currentSnap, ...prev].slice(0, 100));
    draft.restore(previous);
    advanceDraft();
  }, [draft, history, advanceDraft]);

  // 重做操作 (Redo, Ctrl+Y / Ctrl+Shift+Z)
  const handleRedo = useCallback(() => {
    if (!draft || future.length === 0) return;
    const next = future[0];
    const currentSnap = draft.snapshot();
    setFuture((prev) => prev.slice(1));
    setHistory((prev) => [...prev, currentSnap].slice(-100));
    draft.restore(next);
    advanceDraft();
  }, [draft, future, advanceDraft]);

  // 弹窗、浮层、时间气泡和大图一次只关闭一层。原生模态框保留自己的取消流程。
  useEffect(() => {
    const closeTopLayer = (event: KeyboardEvent) => {
      if (!isActive || event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (event.repeat) { event.preventDefault(); event.stopPropagation(); return; }
      if (repairConfirmation || confirmOutputModeSwitch) return;
      if (showSaveModal) setShowSaveModal(false);
      else if (showNoCutWarningModal) setShowNoCutWarningModal(false);
      else if (panel) {
        setPanel(null);
        (panel === 'export' ? exportButtonRef : compressButtonRef).current?.focus();
      } else if (!timelineRef.current?.closeCutPopover()) {
        if (!isExpandedView) return;
        setExpandedView(false);
      }
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('keydown', closeTopLayer, true);
    return () => window.removeEventListener('keydown', closeTopLayer, true);
  }, [isActive, repairConfirmation, confirmOutputModeSwitch, showSaveModal, showNoCutWarningModal, panel, isExpandedView]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!shortcutsEnabled || e.defaultPrevented || e.isComposing || (e.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return;
      if (canExpand && e.code === 'KeyF' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        setExpandedView(value => !value);
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleUndo, handleRedo, shortcutsEnabled, canExpand]);

  // 双保险文件选择唤起逻辑 (Electron 原生对话框 + HTML5 文件选择器兜底)
  const handleChooseFile = async (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();

    onOpenVideo();
  };

  const getFilePathFromFile = async (file: File): Promise<string> => {
    if (window.electronAPI?.getPathForFile) {
      try {
        const p = await window.electronAPI.getPathForFile(file);
        if (p) return p;
      } catch (err) {
        console.warn('getPathForFile 解析失败:', err);
      }
    }
    return '';
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      const fullPath = await getFilePathFromFile(file);
      if (fullPath) {
        onRequestVideo(fullPath);
      } else {
        setNotice({ type: 'error', message: '无法获取视频文件的物理绝对路径，请拖拽载入或使用原生选择框' });
      }
    }
    e.target.value = '';
  };

  // 先取得完整索引，再建立草稿和播放器；首次加载与索引复用走同一初始化路径。
  const loadAndProbeVideo = async (request: CutterLoadRequest) => {
    const filePath = request.selection.kind === 'file' ? request.selection.path : request.selection.record.sourcePath;
    let recordToLoad = request.selection.kind === 'plan' ? request.selection.record : undefined;
    const began = performance.now();
    setSourceConfirmation(null);
    cancelScan();
    cancelStreamPreparation();
    cancelRepair(); setRepairSource(null);
    const epoch = ++loadEpoch.current;
    const isCurrent = () => loadEpoch.current === epoch && requestRef.current?.generation === request.generation;
    playerRef.current?.pause();
    invalidateComparePreview();
    setIsLoading(true);
    setStreamPreparationProgress(null);
    setPreparedStream(null);
    setDraft(null);
    setMetadata(null);
    setIsKeyframeScanning(false);
    setNotice(null);
    try {
      if (window.electronAPI) {
        if (recordToLoad) {
          const binding = await window.electronAPI.sourceBinding(recordToLoad.id);
          if (!isCurrent()) return;
          if (binding.token) { setSourceConfirmation({ record: binding.record, token: binding.token, fileInfo: binding.fileInfo }); setIsLoading(false); return; }
          recordToLoad = binding.record;
          if (recordToLoad.sourcePath !== filePath) throw new Error('方案素材路径已变化，请重新回载');
        }
        loadedRevision.current = recordToLoad?.contentRevision;
        const id = crypto.randomUUID(), api = window.electronAPI;
        let released = false;
        const preparation: PreparedStream = { release: () => {
          if (released) return;
          released = true;
          if (streamPreparation.current === preparation) streamPreparation.current = null;
          void api.closeStream(id).catch(() => {});
        } };
        streamPreparation.current = preparation;
        let snapshot = await api.openStreamPreparation(filePath, id);
        if (!isCurrent()) { preparation.release(); return; }
        const streaming = Boolean(snapshot);
        if (snapshot && !snapshot.complete) {
          // 不挂载播放器，避免在时长未知时创建 MSE；准备引用继续持有同一次分析。
          setCurrentTimeMs(0); setMainViewportMode('player');
          let progress = await window.electronAPI.streamProgress(id);
          if (!isCurrent()) return;
          while (!progress.complete) {
            setStreamPreparationProgress(Math.max(0, Math.min(99, Math.floor(progress.progress))));
            if (progress.error) {
              if (progress.errorCode !== 'TIMELINE_DISCONTINUITY') throw new Error(progress.error);
              setRepairSource(filePath); setMetadata(null); setIsLoading(false);
              setNotice({ type: 'warning', persistent: true, message: `已发现时间轴异常，正在完成本次只读分析 ${Math.floor(progress.progress)}%，修复将复用结果。` });
            }
            await new Promise(resolve => setTimeout(resolve, 300));
            if (!isCurrent()) return;
            progress = await window.electronAPI.streamProgress(id);
            if (!isCurrent()) return;
          }
          snapshot = await api.streamPreparation(id);
          if (!isCurrent()) return;
        }
        if (snapshot?.error) { if (snapshot.errorCode === 'TIMELINE_DISCONTINUITY') setRepairSource(filePath); throw new Error(snapshot.error); }
        const basicMeta = snapshot?.metadata ?? await api.probeBasic(filePath, id);

        if (!isCurrent()) return;
        const source = basicMeta.filePath, identity = basicMeta.sourceIdentity;
        if (!identity || (recordToLoad && (recordToLoad.sourcePath !== source || recordToLoad.sourceIdentity !== identity))) {
          throw new Error('素材路径或版本已变化，原方案已保留，请重新打开');
        }
        setMetadata(basicMeta);
        if (!streaming) playerRef.current?.seekTo(0);
        onVideoLoaded(source);
        if (!streaming) setCurrentTimeMs(0);
        setHistory([]);
        setFuture([]);
        setCurrentCompareSampleIndex(0);
        setCustomSampleTimestampsMs(null);
        setMainViewportMode('player');
        setWorkbenchMode('temporal');
        setSpatialSubMode('crop');
        setCropRatio('free');
        setIsCropLocked(false);
        setSelectedMaskId(null);
        setSpatialScope('global');

        let newDraft: RetentionDraft;
        if (recordToLoad) {
          newDraft = RetentionDraft.fromRecord(recordToLoad, basicMeta.durationMs);
          setCurrentPlanId(recordToLoad.id);
          setCurrentPlanTitle(recordToLoad.title);
        } else {
          newDraft = new RetentionDraft(source, basicMeta.durationMs);
          newDraft.setOutputMode(appConfig.autoConcatSingleFile ? 'single' : 'separate');
          newDraft.stripOriginalCover = appConfig.stripOriginalCover;
          setCurrentPlanId(null);
          setCurrentPlanTitle('');
        }
        setDraft(newDraft);
        setReadySelectionId(request.generation);
        advanceDraft();
        setNotice(previous => previous?.persistent ? null : previous);

        // 播放器取得同一在内存中的索引后才释放准备引用，避免交接期间回读磁盘。
        setIsLoading(false);
        setStreamPreparationProgress(null);
        if (streaming) {
          setPreparedStream(preparation);
          console.info('[流式准备耗时]', { totalMs: performance.now() - began, ...snapshot?.timings });
        } else cancelStreamPreparation();
        pendingSelection.current = null;

        // 第二阶段：若未命中本地关键帧缓存，后台异步静默提取物理关键帧
        if (!streaming && basicMeta.keyframes.length <= 1 && window.electronAPI.probeKeyframes) {
          setIsKeyframeScanning(true);
          const id = crypto.randomUUID(); scanId.current = id;
          window.electronAPI
            .probeKeyframes(source, id)
            .then((result) => {
              if (!isCurrent()) return;
              if (result.filePath !== source || result.sourceIdentity !== identity) throw new Error('扫描期间素材已变化，请重新打开');
              setMetadata(prev => prev?.sourceIdentity === identity && prev.filePath === source ? { ...prev, keyframes: result.keyframes } : prev);
              setIsKeyframeScanning(false);
              if (scanId.current === id) scanId.current = null;
            })
            .catch((scanErr) => {
              if (!isCurrent()) return;
              setNotice({ type: 'error', message: `关键帧扫描失败，执行时将重新探测：${String(scanErr)}` });
              setIsKeyframeScanning(false);
            });
        }
      }
    } catch (err: any) {
      if (!isCurrent()) return;
      console.error('探测视频失败:', err);
      const message = err?.message || '探测视频元数据失败';
      const missingMoov = /\.mp4$/i.test(filePath) && /\bmoov atom not found[ \t]*\r?$/im.test(message);
      setNotice({ type: 'error', message: missingMoov
        ? '无法打开这个 MP4。文件缺少播放所需的信息，可能是录制未正常结束。如果文件还在录制或复制，请等完成后再打开。'
        : message });
      setIsLoading(false);
      setStreamPreparationProgress(null);
      cancelStreamPreparation();
      pendingSelection.current = null;
      setMetadata(null);
    }
  };

  const startPending = () => {
    if (activeRef.current && pendingSelection.current) void loadAndProbeVideo(pendingSelection.current);
  };

  // 新选择与切页恢复共用一个入口；清理尝试不消费选择，StrictMode 重放时仍可继续。
  useEffect(() => {
    const changed = acceptedGeneration.current !== (loadRequest?.generation ?? null);
    if (changed) {
      setExpandedView(false);
      setPanel(null);
      setShowSaveModal(false);
      setShowNoCutWarningModal(false);
      setConfirmOutputModeSwitch(null);
      setSaveError('');
      acceptedGeneration.current = loadRequest?.generation ?? null;
      pendingSelection.current = loadRequest;
    }
    if (!isActive) {
      if (changed) { cancelScan(); cancelRepair(); setSourceConfirmation(null); }
      if (changed || pendingSelection.current) { loadEpoch.current++; cancelStreamPreparation(); }
      return;
    }
    startPending();
  }, [loadRequest, isActive]);

  const confirmSource = () => {
    const confirmation = sourceConfirmation, request = pendingSelection.current, epoch = loadEpoch.current;
    if (!confirmation || !request) return;
    const isCurrent = () => activeRef.current && loadEpoch.current === epoch
      && pendingSelection.current === request && requestRef.current?.generation === request.generation;
    void window.electronAPI!.confirmSource(confirmation.record.id, confirmation.token).then(record => {
      if (!isCurrent()) return;
      pendingSelection.current = { generation: request.generation, selection: { kind: 'plan', record } };
      startPending();
    }).catch(error => {
      if (isCurrent()) setNotice({ type: 'error', message: String(error) });
    });
  };

  // 插入切点
  const handleInsertCut = () => {
    if (!draft || !metadata) return;
    if (playerRef.current?.isNavigating()) {
      setNotice({ type: 'warning', message: '这次未插入切点。请等定位完成、画面就绪后再按 C。' });
      return;
    }
    const timeMs = playerRef.current ? playerRef.current.getCurrentTimeMs() : currentTimeMs;
    let success = false;
    commitDraftChange((d) => {
      success = d.addCut(timeMs);
      return success;
    });

    if (!success) {
      setNotice({ type: 'warning', message: '切点距离视频首尾或已有标记过近 (需间隔 200ms 以上)' });
    } else {
      setNotice(null);
    }
  };

  // 删除特定切点
  const handleDeleteCut = (cutTimeMs: number) => {
    editWithNotice(d => d.removeCut(cutTimeMs), `已移除 ${formatTimecode(cutTimeMs, false)} 的切点`, 'info');
  };

  // 移动切点至新时间戳（长按拖拽 / 就地时间码输入）
  const handleMoveCut = useCallback(
    (cutIndex: number, newTimeMs: number): boolean => {
      if (!draft) return false;
      let ok = false;
      commitDraftChange((d) => {
        ok = d.moveCut(cutIndex, newTimeMs);
        return ok;
      });
      return ok;
    },
    [draft, commitDraftChange]
  );

  // 合并某分段至上一段（直接调用 RetentionDraft 领域方法，零字符串推导）
  const handleMergeSegment = (segmentId: string) => {
    editWithNotice(d => d.mergeSegmentWithPrevious(segmentId), '已移除切点并合并相邻片段，优先保留内容', 'info');
  };

  // 切换分段决策
  const handleToggleDecision = (segmentId: string, decision: RetentionDecision) => {
    commitDraftChange((d) => {
      d.setDecision(segmentId, decision);
    });
  };

  // 试听
  const handleAudition = (startMs: number, endMs: number) => {
    setAuditionRange({ startMs, endMs });
  };

  // 微调起点（领域方法）
  const handleNudgeStart = (segmentId: string, deltaMs: number) => {
    if (!draft) return;
    commitDraftChange((d) => {
      return d.nudgeSegmentStart(segmentId, deltaMs);
    });
  };

  // 微调终点（领域方法）
  const handleNudgeEnd = (segmentId: string, deltaMs: number) => {
    if (!draft) return;
    commitDraftChange((d) => {
      return d.nudgeSegmentEnd(segmentId, deltaMs);
    });
  };

  const handleOutputMode = (mode: OutputMode) => {
    if (!draft || mode === outputMode) return;
    if (mode !== 'custom' && outputMode === 'custom' && outputs.some(output => output.segmentIds.length > 1)) {
      setConfirmOutputModeSwitch(mode);
      return;
    }
    const change = commitDraftChange(d => d.setOutputMode(mode));
    if (change && mode === 'custom' && draft.getSegments().filter(s => s.decision === 'keep').length >= 2
      && !draft.getOutputs().some(output => output.segmentIds.length > 1)) {
      setSelectingOutputs(true);
    }
  };

  const handleCombineOutputs = () => {
    const selected = new Set(selectedOutputSegments);
    if (outputs.some(group => group.segmentIds.length === selected.size && group.segmentIds.every(id => selected.has(id)))) {
      setNotice({ type: 'info', message: '所选片段已在同一个文件中，无需重复合成' });
      return;
    }
    editWithNotice(d => d.combineSegments(selectedOutputSegments), '已合成一个输出文件，将按原视频顺序拼接');
  };

  // 切换导出模式 (无损秒切 vs 智能降码)
  const handleToggleExportMode = (mode: 'lossless' | 'compress' | 'precise') => {
    invalidateComparePreview();
    commitDraftChange((d) => {
      d.exportPrecision = mode === 'precise' ? 'frame' : 'keyframe';
      if (mode !== 'compress') {
        d.compress = undefined;
        setPanel(null);
        setMainViewportMode('player');
      } else {
        d.compress = d.compress || {
          enabled: true,
          preset: 'balanced',
          hardwareAcceleration: true,
        };
        d.compress.enabled = true;
      }
    });
  };

  // 更新降码配置项
  const handleUpdateCompressConfig = (updater: (cfg: CompressConfig) => void) => {
    invalidateComparePreview();
    commitDraftChange((d) => {
      if (!d.compress) {
        d.compress = {
          enabled: true,
          preset: 'balanced',
          hardwareAcceleration: true,
        };
      }
      updater(d.compress);
    });
  };

  const handleToggleCover = (val: boolean) => {
    commitDraftChange((d) => {
      d.stripOriginalCover = val;
    });
  };

  // 调整裁切框
  const handleCropChange = (newCrop: SpatialCropBox) => {
    commitDraftChange((d) => {
      d.setCrop(newCrop, targetSegmentId);
    });
  };

  // 切换裁切比例
  const handleCropRatioChange = (ratio: CropRatioType) => {
    setCropRatio(ratio);
    if (!metadata) return;
    commitDraftChange((d) => {
      const current = d.getEffectiveSpatialConfig(targetSegmentId)?.crop;
      let w = current?.width || metadata.width;
      let h = current?.height || metadata.height;
      let x = current?.x || 0;
      let y = current?.y || 0;

      if (ratio === 'source') {
        w = makeEven(metadata.width); h = makeEven(metadata.height); x = 0; y = 0;
      } else if (ratio !== 'free') {
        const pixelAspect = (metadata.displayAspectRatio || metadata.width / metadata.height) / (metadata.width / metadata.height);
        const displayRatio = ratio === '16:9' ? 16 / 9 : ratio === '9:16' ? 9 / 16 : 1;
        const pixelRatio = displayRatio / pixelAspect;
        w = makeEven(Math.min(metadata.width, metadata.height * pixelRatio));
        h = makeEven(Math.min(metadata.height, w / pixelRatio));
        x = makeEven(Math.max(0, (metadata.width - w) / 2));
        y = makeEven(Math.max(0, (metadata.height - h) / 2));
      }
      d.setCrop(
        {
          x,
          y,
          width: w,
          height: h,
          ratio,
          locked: isCropLocked,
        },
        targetSegmentId
      );
    });
  };

  // 还原全画幅
  const handleResetCropToFull = () => {
    if (!metadata) return;
    setCropRatio('free');
    commitDraftChange((d) => {
      d.setCrop(
        {
          x: 0,
          y: 0,
          width: makeEven(metadata.width),
          height: makeEven(metadata.height),
          ratio: 'free',
          locked: false,
        },
        targetSegmentId
      );
    });
  };

  // 添加遮罩选区
  const handleAddMask = () => {
    if (!metadata) return;
    const existingCount = currentMasks.length;
    const newId = `mask_${Date.now()}`;
    const typeNames: Record<MaskType, string> = {
      delogo: '去台标水印',
      black: '纯黑遮罩',
      mosaic: '马赛克模糊',
    };
    const defaultW = makeEven(Math.round(metadata.width * 0.22));
    const defaultH = makeEven(Math.round(metadata.height * 0.12));
    const offsetX = makeEven((existingCount * 28) % Math.round(metadata.width * 0.3));
    const offsetY = makeEven((existingCount * 28) % Math.round(metadata.height * 0.3));
    const defaultX = makeEven(Math.min(metadata.width - defaultW, Math.round(metadata.width * 0.2) + offsetX));
    const defaultY = makeEven(Math.min(metadata.height - defaultH, Math.round(metadata.height * 0.15) + offsetY));

    const newMask: SpatialMaskItem = {
      id: newId,
      name: `${typeNames[activeMaskType]} #${existingCount + 1}`,
      x: defaultX,
      y: defaultY,
      width: defaultW,
      height: defaultH,
      type: activeMaskType,
    };

    commitDraftChange((d) => {
      d.addMask(newMask, targetSegmentId);
    });
    setSelectedMaskId(newId);
  };

  // 删除遮罩选区
  const handleDeleteMask = (id: string) => {
    commitDraftChange((d) => {
      d.removeMask(id, targetSegmentId);
    });
    if (selectedMaskId === id) {
      setSelectedMaskId(null);
    }
  };

  // 更新遮罩选区
  const handleMaskChange = (updatedMask: SpatialMaskItem) => {
    commitDraftChange((d) => {
      d.updateMask(updatedMask, targetSegmentId);
    });
  };

  // 增量添加单个画质对比场景点
  const handleAddCompareSample = useCallback(
    async (targetMs: number) => {
      if (!isActive || !metadata?.filePath || isLoading || isLoadingCompareSamples || pendingCompareAdditionRef.current || mainViewportMode !== 'compare') return false;
      const baseList = cachedCompareSamples.map((sample) => sample.timestampMs);
      if (baseList.length === 0 || baseList.length >= 5) return false;
      const timestampMs = Math.round(targetMs);
      if (!Number.isFinite(timestampMs) || timestampMs < 0 || timestampMs >= metadata.durationMs) {
        setNotice({ type: 'warning', message: '对比点必须位于视频时长以内，视频结束位置没有可抽取的画面' });
        return false;
      }
      if (baseList.some((ts) => Math.abs(ts - timestampMs) < 500)) {
        setNotice({ type: 'warning', message: '该时间点附近已有对比场景，请至少间隔 500 毫秒' });
        return false;
      }

      const request = { id: crypto.randomUUID() };
      const epoch = compareEpochRef.current;
      pendingCompareAdditionRef.current = request;
      setIsAddingCompareSample(true);
      const isCurrent = () => pendingCompareAdditionRef.current === request &&
        epoch === compareEpochRef.current && currentCompareKeyRef.current === compareRequestKey;
      try {
        if (!window.electronAPI?.previewCompressionSamples) throw new Error('未检测到预览采样服务通道');
        const result = await window.electronAPI.previewCompressionSamples(metadata.filePath, [timestampMs], currentCompressConfig, request.id);
        if (!isCurrent()) { releaseCompareLease(request.id); return false; }
        const sample = result.find((item) => item.timestampMs === timestampMs);
        if (!sample) throw new Error('该位置未能抽取到有效画面，请换一个时间点重试');
        compareLeasesRef.current.add(request.id);

        // 成功后一起提交时间点、图片与焦点；失败和过期请求不会占用名额。
        const nextTimestamps = [...baseList, timestampMs];
        setCustomSampleTimestampsMs(nextTimestamps);
        setCompareCache({
          key: getCompareCacheKey(metadata.filePath, currentCompressConfig, nextTimestamps),
          samples: [...cachedCompareSamples, { ...sample, index: baseList.length }],
        });
        setCurrentCompareSampleIndex(baseList.length);
        setNotice(null);
        return true;
      } catch (err) {
        releaseCompareLease(request.id);
        if (isCurrent()) setNotice({ type: 'error', message: err instanceof Error ? err.message : '新增对比场景失败，请重试' });
        return false;
      } finally {
        if (pendingCompareAdditionRef.current === request) cancelCompareAddition();
      }
    },
    [metadata, isLoading, isLoadingCompareSamples, mainViewportMode, cachedCompareSamples, currentCompressConfig, compareRequestKey, cancelCompareAddition, isActive]
  );

  // 删除特定画质对比场景点
  const handleDeleteCompareSample = useCallback(
    (sampleIndex: number) => {
      if (!metadata || pendingCompareAdditionRef.current || cachedCompareSamples.length <= 1 || !cachedCompareSamples[sampleIndex]) return;
      const selectedTimestamp = cachedCompareSamples[currentCompareSampleIndex]?.timestampMs;
      const samples = cachedCompareSamples.filter((_, index) => index !== sampleIndex)
        .map((sample, index) => ({ ...sample, index }));
      const nextTimestamps = samples.map((sample) => sample.timestampMs);
      setCustomSampleTimestampsMs(nextTimestamps);
      setCompareCache({
        key: getCompareCacheKey(metadata.filePath, currentCompressConfig, nextTimestamps), samples,
      });
      const selectedIndex = samples.findIndex((sample) => sample.timestampMs === selectedTimestamp);
      setCurrentCompareSampleIndex(selectedIndex >= 0 ? selectedIndex : Math.min(sampleIndex, samples.length - 1));
    },
    [metadata, cachedCompareSamples, currentCompareSampleIndex, currentCompressConfig]
  );

  // 恢复系统默认推荐抽样场景点
  const handleResetDefaultCompareSamples = useCallback(() => {
    invalidateComparePreview();
    setCustomSampleTimestampsMs(null);
    setCurrentCompareSampleIndex(0);
  }, [invalidateComparePreview]);

  // 统一构建持久化方案记录
  const buildCurrentRecord = async (): Promise<PlanRecord | null> => {
    if (!draft || !metadata || !window.electronAPI) return null;
    const title = currentPlanTitle || metadata.fileName.replace(/\.[^/.]+$/, '');
    if (!draft.getOutputs().length) throw new Error('请至少保留一个片段');
    const outPath = await window.electronAPI.resolveOutputPath(metadata.filePath, draft.getOutputs().length, title, exportCompressConfig, draft.stripOriginalCover, metadata.streams, draft?.exportPrecision);
    const planId = currentPlanId || `plan_${crypto.randomUUID()}`;
    return { ...draft.toRecord({
      id: planId,
      title: title,
      outputPath: outPath,
    }), sourceIdentity: metadata.sourceIdentity, contentRevision: loadedRevision.current };
  };

  // 打开存为方案输入弹窗
  const handleOpenSaveModal = () => {
    if (!metadata || !draft) return;
    const defaultTitle = currentPlanTitle || metadata.fileName.replace(/\.[^/.]+$/, '');
    setPlanTitleInput(defaultTitle);
    setSaveMode(currentPlanId && !boundPlanBusy ? 'update' : 'new');
    setSaveError('');
    setShowSaveModal(true);
  };

  // 确认保存方案（支持用户自定义方案名，支持更新原方案与另存为新方案）
  const handleConfirmSavePlan = async () => {
    const trimmedTitle = planTitleInput.trim();
    if (!trimmedTitle || !draft || !metadata || !window.electronAPI || savingRef.current || (saveMode === 'update' && boundPlanBusy)) return;
    savingRef.current = true; setSaving(true); setSaveError('');
    const epoch = loadEpoch.current;
    try {
      if (!draft.getOutputs().length) throw new Error('请至少保留一个片段');
      const outPath = await window.electronAPI.resolveOutputPath(metadata.filePath, draft.getOutputs().length, trimmedTitle, exportCompressConfig, draft.stripOriginalCover, metadata.streams, draft?.exportPrecision);
      const isUpdating = saveMode === 'update' && Boolean(currentPlanId);
      const targetId = isUpdating && currentPlanId ? currentPlanId : `plan_${crypto.randomUUID()}`;

      const record = { ...draft.toRecord({
        id: targetId,
        title: trimmedTitle,
        outputPath: outPath,
      }), sourceIdentity: metadata.sourceIdentity, contentRevision: isUpdating ? loadedRevision.current : undefined };

      const saved = await window.electronAPI.savePlan(record);
      if (epoch !== loadEpoch.current) return;
      setCurrentPlanId(targetId);
      loadedRevision.current = saved.contentRevision;
      setCurrentPlanTitle(trimmedTitle);
      setShowSaveModal(false);

      setNotice({
        type: 'success',
        message: isUpdating
          ? `方案「${trimmedTitle}」已成功更新保存！`
          : `已成功另存为新方案「${trimmedTitle}」！`,
      });
      if (onPlanSaved) onPlanSaved();
    } catch (err: any) {
      if (epoch === loadEpoch.current) setSaveError(err.message || '保存方案失败');
    } finally { savingRef.current = false; setSaving(false); }
  };

  // 立即执行剪辑（秒级移交后台异步引擎，不阻塞工作台）
  const handleExecuteCut = async (forceBypassNoCutCheck = false) => {
    if (submitLock.current || isLoading || boundPlanBusy) return;
    // 无损秒切防呆拦截：若未开启降码、未设置画面空间滤镜、且未设切点（只有 1 个保留分段），不处理并弹窗提醒
    if (!forceBypassNoCutCheck && !isPreciseMode && !isCompressMode && !hasSpatialActive && cuts.length === 0 && segments.length === 1 && segments[0].decision === 'keep') {
      setShowNoCutWarningModal(true);
      return;
    }

    submitLock.current = true;
    const epoch = loadEpoch.current;
    setExecuting(true);
    setNotice(null);

    try {
      const record = await buildCurrentRecord();
      if (!record || !window.electronAPI) return;
      const res = await window.electronAPI.submitDraft(record);
      if (epoch !== loadEpoch.current) return;
      loadedRevision.current = res.contentRevision;
      setCurrentPlanId(record.id); setCurrentPlanTitle(record.title);
      if (onPlanSaved) onPlanSaved();

      setNotice({
        type: 'success',
        message: res.queued
          ? '方案已排入后台剪辑队列等待执行（可在方案中心查看实时进度）'
          : '方案已移交后台异步引擎正在处理，导出完成将自动弹出通知（可在方案中心查看）',
      });
    } catch (err: any) {
      setNotice({ type: 'error', message: err.message || '提交剪辑任务失败' });
    } finally {
      submitLock.current = false; setExecuting(false);
    }
  };

  // 打开输出目录
  const handleOpenOutputFolder = async () => {
    if (!window.electronAPI) return;
    if (safeOutputPath) {
      window.electronAPI.showItemInFolder(safeOutputPath);
      return;
    }
    if (metadata?.filePath) {
      try {
        const outPath = await window.electronAPI.resolveOutputPath(metadata.filePath, outputs.length, currentPlanTitle, exportCompressConfig, stripOriginalCover, metadata.streams, draft?.exportPrecision);
        window.electronAPI.showItemInFolder(outPath);
      } catch {
        window.electronAPI.showItemInFolder(metadata.filePath);
      }
    }
  };

  // 拖拽事件处理
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingOver(false);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      const file = e.dataTransfer.files[0];
      const fullPath = await getFilePathFromFile(file);
      if (fullPath) {
        onRequestVideo(fullPath);
      } else {
        setNotice({ type: 'error', message: '未能解析拖拽文件的完整本地路径' });
      }
    }
  };

  const repairStages: Record<TimelineRepairProgress['stage'], string> = { checking: '检查修复条件', choosing: '选择新文件', confirming: '等待确认修复', scanning: '分析时间轴断点', remuxing: '无损封装 MP4', validating: '检查修复结果', publishing: '保存完整 MP4' };
  const repairPanel = (repairSource || repairProgress || repairMessage) && (
    <div role="status" className="p-4 rounded-xl border border-amber-500/30 bg-amber-500/10 text-sm text-amber-100 space-y-2 shrink-0">
      {isActive && repairConfirmation && <TimelineRepairDialog confirmation={repairConfirmation} onCancel={cancelRepair} onConfirm={confirmRepair} />}
      {repairSource && <><p className="font-semibold">素材时间轴异常，可尝试修复后继续编辑</p><p className="text-xs break-all">原片：{repairSource}</p><p className="text-xs leading-relaxed">修复会读取整段录像，无损保存为新的 MP4，需要额外磁盘空间。原片和已保存方案都保留，不自动迁移切点。无法可靠修复的素材会停止处理。</p></>}
      {repairProgress && <p>{cancelingRepair ? '正在取消并回收临时文件…' : repairStages[repairProgress.stage]}{!cancelingRepair && repairProgress.percent !== undefined ? ` ${Math.floor(repairProgress.percent)}%` : ''}</p>}
      {repairMessage && <p className="text-xs whitespace-pre-wrap break-words">{repairMessage}</p>}
      {repairedOutput && <p className="text-xs break-all">修复后的文件：{repairedOutput}</p>}
      <div className="flex flex-wrap gap-3">
        {repairProgress ? <button disabled={cancelingRepair} onClick={cancelRepair} className="px-3 py-1.5 rounded bg-white/10 disabled:opacity-50">取消修复</button> : repairSource && <><button onClick={() => void startRepair()} className="px-3 py-1.5 rounded bg-blue-600 text-white">修复并继续编辑</button><button onClick={cancelVideoPreparation} className="px-3 py-1.5 rounded bg-white/10">停止分析／暂不处理</button></>}
        {repairedOutput && <><button onClick={() => onRequestVideo(repairedOutput)} className="px-3 py-1.5 rounded bg-white/10">打开修复后的 MP4</button><button onClick={() => void window.electronAPI?.showItemInFolder(repairedOutput)} className="px-3 py-1.5 rounded bg-white/10">打开文件位置</button></>}
        {!repairProgress && repairMessage && <button onClick={() => { setRepairMessage(''); setRepairedOutput(null); }} className="px-3 py-1.5 rounded bg-white/10">关闭提示</button>}
      </div>
    </div>
  );

  const noticeBar = notice && (
    <NoticeBar notice={notice} dismiss={dismissNotice} undo={notice.undo ? () => {
      if (notice.undo?.draft !== draft || notice.undo.version !== versionRef.current || !history.length) return;
      dismissNotice(notice);
      handleUndo();
    } : undefined} />
  );
  const canCombine = segments.filter(segment => segment.decision === 'keep').length >= 2;
  const hasGroups = outputs.some(output => output.segmentIds.length > 1);

  // 空状态视图
  if (!metadata || !selectionReady) {
    if (sourceConfirmation) return (
      <div className="m-6 rounded-xl border border-amber-500/40 bg-amber-950/20 p-5 space-y-3 text-slate-200">
        <h3 className="font-semibold">确认方案对应的素材</h3>
        <p>方案：{sourceConfirmation.record.title}</p>
        <p className="break-all">{sourceConfirmation.record.sourcePath}</p>
        <p>记录时长：{sourceConfirmation.record.totalDurationMs === null ? '待确认' : `${(sourceConfirmation.record.totalDurationMs / 1000).toFixed(3)} 秒`}</p>
        {sourceConfirmation.fileInfo && <p>当前文件：{(sourceConfirmation.fileInfo.size / 1024 ** 3).toFixed(3)} GiB；修改时间：{new Date(sourceConfirmation.fileInfo.modifiedAt).toLocaleString()}</p>}
        <p>这个方案没有记录创建时的文件身份，软件无法确认当前文件是否被替换。同名、同时长也不能证明是原片。请确认当前素材与方案对应，确认后才使用原切点。</p>
        <button className="rounded bg-blue-600 px-4 py-2 mr-3" onClick={confirmSource}>确认对应并打开</button>
        <button className="rounded bg-white/10 px-4 py-2" onClick={cancelVideoPreparation}>取消</button>
        {noticeBar}
      </div>
    );
    return (
      <div className="flex-1 h-full overflow-y-auto px-8 py-6">
        <div className="max-w-[1360px] mx-auto space-y-6">
          {repairPanel}
          {isLoading && (
            <div role="status" className="rounded-xl border border-blue-500/30 bg-blue-500/10 p-4 text-sm text-zinc-200 space-y-3">
              <p className="font-medium">{streamPreparationProgress === null ? '正在准备视频信息' : `正在建立定位索引 ${streamPreparationProgress}%`}</p>
              <p className="text-xs text-zinc-400">完成后即可播放、拖动定位和逐帧编辑。索引会保存，之后打开同一视频可直接复用。</p>
              {streamPreparationProgress !== null && <div role="progressbar" aria-label="建立定位索引" aria-valuemin={0} aria-valuemax={100} aria-valuenow={streamPreparationProgress} className="h-1.5 rounded-full bg-black/30 overflow-hidden">
                <div className="h-full bg-blue-500 transition-[width]" style={{ width: `${streamPreparationProgress}%` }} />
              </div>}
              <button onClick={cancelVideoPreparation} className="rounded-lg border border-white/15 px-3 py-1.5 hover:bg-white/10">取消准备</button>
            </div>
          )}
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileInputChange}
            accept="video/mp4,video/mkv,video/mov,video/avi,video/flv,video/ts,video/webm,video/*"
            className="hidden"
          />

          {noticeBar}

          <div
            onClick={handleChooseFile}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`border-2 border-dashed rounded-3xl p-16 flex flex-col items-center justify-center cursor-pointer transition-all ${
              isDraggingOver
                ? 'border-blue-500 bg-blue-500/10 scale-[1.01] shadow-2xl shadow-blue-500/20'
                : 'border-white/15 hover:border-blue-500/50 bg-white/[0.01] hover:bg-blue-500/[0.02]'
            }`}
          >
            <div className="w-16 h-16 rounded-2xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-400 group-hover:scale-110 group-hover:bg-blue-500/20 transition-all mb-4 shadow-lg shadow-blue-500/10">
              {isLoading ? (
                <Loader2 className="w-8 h-8 animate-spin" />
              ) : isDraggingOver ? (
                <UploadCloud className="w-8 h-8 scale-110 transition-transform text-blue-400" />
              ) : (
                <Film className="w-8 h-8" />
              )}
            </div>
            <h3 className="text-base font-bold text-white mb-1.5">
              {isLoading
                ? streamPreparationProgress !== null ? '正在准备视频，请等待索引完成' : '正在读取视频信息...'
                : isDraggingOver
                ? '松开鼠标即可立即载入视频！'
                : '点击或直接拖入待裁剪视频'}
            </h3>
            <p className="text-xs text-zinc-400 max-w-[420px] text-center leading-relaxed">
              支持 MP4、MKV、MOV、FLV、TS 等格式。打开视频后，在时间轴上添加切点，再选择要保留的片段。
            </p>
            <button
              onClick={(e) => {
                e.stopPropagation();
                handleChooseFile();
              }}
              className="mt-5 px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold flex items-center gap-2 transition-all shadow-md shadow-blue-500/20 active:scale-95 focus-visible:ring-2 focus-visible:ring-blue-400"
            >
              <Film className="w-4 h-4" /> 选择本地视频文件
            </button>
          </div>

          <div className="p-4 rounded-xl bg-white/[0.02] border border-white/5 flex items-center justify-between text-xs text-zinc-400">
            <span className="flex items-center gap-2">
              <Scissors className="w-4 h-4 text-blue-400" />
              <span>
                快捷键支持：<b>空格键</b> 播放/暂停，<b>C 键</b> 插入切点，<b>左右方向键</b> 逐帧微调，<b>Ctrl+Z</b> 撤销切点
              </span>
            </span>
            <span>快速无损保留原画质，精确导出按帧裁剪</span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 h-full overflow-hidden px-4 sm:px-6 xl:px-8 py-3 flex flex-col relative min-h-0">
      <div className="w-full max-w-[1360px] mx-auto space-y-2 flex-1 flex flex-col min-h-0">
        {repairPanel}
        {/* 画面空间修饰二级控制工具栏：仅在空间模式下按需展开，时间剪辑时 100% 隐藏释放垂直高度 */}
        {workbenchMode === 'spatial' && (
          <WorkbenchModeBar
            mode={workbenchMode}
            onModeChange={setWorkbenchMode}
            subMode={spatialSubMode}
            onSubModeChange={setSpatialSubMode}
            cropRatio={cropRatio}
            onCropRatioChange={handleCropRatioChange}
            isCropLocked={isCropLocked}
            onToggleCropLock={() => commitDraftChange(d => d.setCrop({ ...(currentCropBox ?? { x: 0, y: 0, width: makeEven(metadata.width), height: makeEven(metadata.height), ratio: 'free' }), locked: !isCropLocked }, targetSegmentId))}
            onResetCropToFull={handleResetCropToFull}
            activeMaskType={activeMaskType}
            onActiveMaskTypeChange={setActiveMaskType}
            onAddMask={handleAddMask}
            scope={spatialScope}
            onToggleScope={() => setSpatialScope(spatialScope === 'global' ? 'segment' : 'global')}
            currentSegmentIndex={currentSegment ? currentSegment.index : 1}
          />
        )}

        {/* 1. 纯净视频画面视窗 / 降码画质 A/B 对比就地视窗 */}
          <div className={mainViewportMode === 'player' ? 'relative flex-1 min-h-0 flex flex-col' : 'hidden'}>
            <VideoPlayer
              key={metadata.sourceIdentity ?? metadata.filePath}
              savedSeekIndex={metadata.previewSeekIndex}
              sourceIdentity={metadata.sourceIdentity}
              ref={playerRef}
              playbackRate={playbackRate}
              volume={playbackAudio.volume}
              muted={playbackAudio.muted}
              videoPath={metadata.filePath}
              timeOriginMs={metadata.timeOrigin ? Number(metadata.timeOrigin.numerator) / Number(metadata.timeOrigin.denominator) * 1000 : 0}
              durationMs={metadata.durationMs}
              fps={metadata.fps}
              videoWidth={metadata.width}
              videoHeight={metadata.height}
              displayAspectRatio={metadata.displayAspectRatio}
              isActive={mainPlayerActive}
              onStreamOpenSettled={preparedStream?.release}
              shortcutsEnabled={shortcutsEnabled && mainViewportMode === 'player'}
              onTimeUpdate={(ms) => setCurrentTimeMs(ms)}
              onPlayStateChange={(playing) => setIsPlaying(playing)}
              onInsertCut={handleInsertCut}
              auditionRange={auditionRange}
              onAuditionEnd={() => setAuditionRange(null)}
            >
              {workbenchMode === 'spatial' && isActive && !isLoading && mainViewportMode === 'player' && metadata && (
                <SpatialOverlay
                  key={`${metadata.filePath}:${loadRequest?.generation}:${targetSegmentId ?? 'global'}:${spatialSubMode}`}
                  videoWidth={metadata.width || 1920}
                  videoHeight={metadata.height || 1080}
                  displayAspectRatio={metadata.displayAspectRatio}
                  subMode={spatialSubMode}
                  cropBox={currentCropBox}
                  isCropLocked={isCropLocked}
                  onCropChange={handleCropChange}
                  masks={currentMasks}
                  selectedMaskId={selectedMaskId}
                  onSelectMask={setSelectedMaskId}
                  onMaskChange={handleMaskChange}
                  onDeleteMask={handleDeleteMask}
                  onAddMask={handleAddMask}
                />
              )}
            </VideoPlayer>
            {/* 降码模式下右上角提供就地画质对比切换药丸 */}
            {isCompressMode && (
              <div className="absolute top-3 right-3 z-20 flex items-center">
                <button
                  onClick={() => setMainViewportMode('compare')}
                  className="px-3 py-1.5 rounded-xl bg-black/75 hover:bg-black/90 text-purple-300 hover:text-white border border-purple-500/40 text-xs font-semibold flex items-center gap-1.5 backdrop-blur-md shadow-xl transition-all hover:scale-105 active:scale-95"
                  title="就地进入降码画质 A/B 对比视窗（支持卷帘与并排放大检视）"
                >
                  <Sparkles className="w-3.5 h-3.5 text-purple-400" />
                  <span>画质对比 (A/B)</span>
                </button>
              </div>
            )}
          </div>
        {mainViewportMode === 'compare' && (
          <div className="relative flex-1 min-h-0 bg-black rounded-2xl overflow-hidden border border-white/10 shadow-2xl flex flex-col">
            {hasSpatialActive && <p className="px-4 py-2 text-xs text-amber-200 bg-amber-500/10">此处仅比较压缩质量，不含裁剪与遮罩；最终导出会应用画面配置。</p>}
            <VideoCompareView
              config={currentCompressConfig}
              cachedSamples={cachedCompareSamples}
              loading={isLoadingCompareSamples}
              error={compareError}
              onRetry={invalidateComparePreview}
              currentSampleIndex={currentCompareSampleIndex}
              onSampleIndexChange={setCurrentCompareSampleIndex}
              onSwitchToPlayer={() => {
                cancelCompareAddition();
                setMainViewportMode('player');
              }}
              shortcutsEnabled={shortcutsEnabled}
              viewMode={compareViewMode}
              onViewModeChange={setCompareViewMode}
              onAddSample={handleAddCompareSample}
              onDeleteSample={handleDeleteCompareSample}
              onResetDefaultSamples={handleResetDefaultCompareSamples}
              isCustomized={isCustomizedSamples}
              currentTimeMs={currentTimeMs}
              durationMs={metadata.durationMs}
              isAddingSample={isAddingCompareSample}
            />
          </div>
        )}

        {/* 2. 主时间轴控制台 */}
        <div className="shrink-0">
          <Timeline
            ref={timelineRef}
            expanded={isExpandedView}
            onToggleExpanded={canExpand ? () => setExpandedView(value => !value) : undefined}
            durationMs={metadata.durationMs}
            currentTimeMs={currentTimeMs}
            keyframes={metadata.keyframes}
            cuts={cuts as number[]}
            segments={segments}
            videoPath={metadata.filePath}
            timeOriginMs={metadata.timeOrigin ? Number(metadata.timeOrigin.numerator) / Number(metadata.timeOrigin.denominator) * 1000 : 0}
            isPlaying={isPlaying}
            playbackRate={playbackRate}
            onPlaybackRateChange={setPlaybackRate}
            volume={playbackAudio.volume}
            muted={playbackAudio.muted}
            onVolumeChange={playbackAudio.change}
            onVolumeCommit={playbackAudio.commit}
            onToggleMute={playbackAudio.toggleMuted}
            isActive={isActive}
            playbackEnabled={mainViewportMode === 'player' && !isLoading}
            onSeek={(ms) => {
              setAuditionRange(null);
              playerRef.current?.seekTo(ms);
            }}
            onScrub={(ms) => {
              setAuditionRange(null);
              playerRef.current?.scrubTo(ms);
            }}
            shortcutsEnabled={shortcutsEnabled}
            onDeleteCut={handleDeleteCut}
            onMoveCut={handleMoveCut}
            onTogglePlay={() => {
              setAuditionRange(null);
              playerRef.current?.togglePlay();
            }}
            onStepFrame={(delta) => {
              setAuditionRange(null);
              playerRef.current?.stepFrame(delta);
            }}
            onStepSeconds={(sec) => {
              setAuditionRange(null);
              playerRef.current?.stepSeconds(sec);
            }}
            onInsertCut={handleInsertCut}
            onDoubleClickBlank={(ms) => {
              if (mainViewportMode === 'compare') {
                handleAddCompareSample(ms);
              }
            }}
          />
        </div>

        {/* 大图只收起时间轴之后的区域，播放器和时间轴始终挂载。 */}
        <div hidden={isExpandedView} className={isExpandedView ? 'hidden' : 'flex flex-col gap-2 shrink-0 min-w-0'}>
        <div className="flex items-center justify-between gap-3 h-8 shrink-0 min-w-0 select-none">
          {/* 左侧核心操作区：恒定单行防折行 */}
          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0 whitespace-nowrap">
            <div className="flex items-center gap-1.5 text-xs font-bold text-white whitespace-nowrap shrink-0">
              <Scissors className="w-3.5 h-3.5 text-blue-400 shrink-0" />
              <span>分段列表 ({segments.length})</span>
            </div>

            {/* 预定输出文件数胶囊徽章（鼠标悬浮提示拼接映射） */}
            <span
              className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-purple-500/15 border border-purple-500/30 text-purple-300 text-[10.5px] font-medium whitespace-nowrap shrink-0 cursor-help"
              title={
                outputs.map((out, index) => {
                  const segNums = out.segmentIds.map(id => `第 ${segments.find(s => s.id === id)?.index} 段`).join(' → ');
                  return `文件 ${index + 1}：${segNums}`;
                }).join('\n') + '\n(按原视频顺序拼接)'
              }
            >
              <span>📦</span>
              <span>预定输出 {outputs.length} 个文件</span>
            </span>

            {/* 关键帧后台扫描与索引状态指示 */}
            {isKeyframeScanning ? (
              <span className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/20 text-amber-300 text-[10px] font-normal animate-pulse whitespace-nowrap shrink-0">
                <Loader2 className="w-2.5 h-2.5 animate-spin text-amber-400 shrink-0" />
                <span>扫描关键帧...</span>
              </span>
            ) : metadata && metadata.keyframes && metadata.keyframes.length > 1 ? (
              <span
                className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-500/10 border border-blue-500/20 text-blue-300 text-[10px] font-mono font-normal whitespace-nowrap shrink-0"
                title={`共探测到 ${metadata.keyframes.length} 个物理关键帧`}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-blue-400 shrink-0" />
                <span>{metadata.keyframes.length} 关键帧</span>
              </span>
            ) : null}

            {/* 撤销 / 重做按钮组 */}
            <div className="flex items-center bg-black/40 border border-white/10 rounded-lg p-0.5 text-xs font-normal whitespace-nowrap shrink-0">
              <button
                disabled={history.length === 0}
                onClick={handleUndo}
                className="px-2 py-0.5 rounded text-zinc-300 hover:text-white disabled:opacity-30 disabled:cursor-not-allowed flex items-center gap-1 hover:bg-white/10 transition-all active:scale-95 whitespace-nowrap"
                title="撤销上一步操作 (Ctrl+Z)"
              >
                <Undo2 className="w-3.5 h-3.5 shrink-0" />
                <span className="whitespace-nowrap">撤销</span>
              </button>
              <button
                disabled={future.length === 0}
                onClick={handleRedo}
                className="px-2 py-0.5 rounded text-zinc-300 hover:text-white disabled:opacity-30 disabled:cursor-not-allowed flex items-center gap-1 hover:bg-white/10 transition-all active:scale-95 border-l border-white/10 whitespace-nowrap"
                title="重做下一步操作 (Ctrl+Y)"
              >
                <Redo2 className="w-3.5 h-3.5 shrink-0" />
                <span className="whitespace-nowrap">重做</span>
              </button>
            </div>

            {/* 微调步长多档选择器 */}
            <div className="flex items-center bg-black/40 border border-white/10 rounded-lg p-0.5 text-xs font-normal whitespace-nowrap shrink-0">
              <span className="text-[10px] text-zinc-400 px-1.5 select-none whitespace-nowrap">步长:</span>
              {[100, 1000, 5000, 10000].map((step) => {
                const label = step < 1000 ? `${step / 1000}s` : `${step / 1000}s`;
                const isSelected = nudgeStepMs === step;
                return (
                  <button
                    key={step}
                    onClick={() => setNudgeStepMs(step)}
                    className={`px-1.5 py-0.5 rounded text-[10px] font-mono whitespace-nowrap transition-all active:scale-95 ${
                      isSelected
                        ? 'bg-blue-600 text-white font-bold shadow-sm'
                        : 'text-zinc-400 hover:text-white hover:bg-white/5'
                    }`}
                    title={`微调步长设置为 ${label}`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 右侧：统计指标与快捷键悬停帮助 */}
          <div className="flex items-center gap-2 sm:gap-3 min-w-0 justify-end overflow-visible whitespace-nowrap text-xs font-mono shrink">
            <div className="whitespace-nowrap hidden xl:block">
              <span className="text-zinc-400">原片:</span>{' '}
              <span className="text-white font-bold">{formatTimecode(metadata.durationMs, false)}</span>
            </div>
            <div className="whitespace-nowrap">
              <span className="text-zinc-400">保留:</span>{' '}
              <span className="text-emerald-400 font-bold">{formatTimecode(keptDurationMs, false)}</span>
            </div>
            <div className="whitespace-nowrap">
              <span className="text-zinc-400">丢弃:</span>{' '}
              <span className="text-rose-400 font-bold">{formatTimecode(discardedDurationMs, false)}</span>
            </div>
            <div className="whitespace-nowrap">
              <span className="text-zinc-400">切点:</span>{' '}
              <span className="text-amber-400 font-bold">{cuts.length}</span>
              <span className="hidden sm:inline text-amber-400"> 个</span>
            </div>

            {/* 快捷键悬停提示图标与浮层 */}
            <div className="relative group shrink-0">
              <button
                type="button"
                className="flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-white/5 hover:bg-white/10 text-zinc-400 hover:text-zinc-200 text-[11px] font-sans transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-blue-400"
                title="查看常用快捷键"
              >
                <Keyboard className="w-3.5 h-3.5" />
                <span className="hidden md:inline">快捷键</span>
              </button>
              <div className="absolute right-0 bottom-full mb-1.5 hidden group-hover:block group-focus-within:block z-50 w-72 p-3 rounded-xl bg-[#161a24]/95 border border-white/15 shadow-2xl backdrop-blur-md text-[11px] text-zinc-300 pointer-events-none">
                <div className="font-semibold text-white mb-2 pb-1.5 border-b border-white/10 flex items-center justify-between font-sans">
                  <span>常用快捷键</span>
                  <span className="text-[10px] text-zinc-400 font-normal">悬停速查</span>
                </div>
                <div className="space-y-1.5 font-mono">
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-400 font-sans">播放 / 暂停</span>
                    <kbd className="bg-white/10 text-zinc-200 px-1 py-0.5 rounded text-[10px]">空格</kbd>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-400 font-sans">插入切点</span>
                    <kbd className="bg-white/10 text-zinc-200 px-1 py-0.5 rounded text-[10px]">C</kbd>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-400 font-sans">逐帧微调</span>
                    <div className="flex gap-1">
                      <kbd className="bg-white/10 text-zinc-200 px-1 py-0.5 rounded text-[10px]">←</kbd>
                      <kbd className="bg-white/10 text-zinc-200 px-1 py-0.5 rounded text-[10px]">→</kbd>
                    </div>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-400 font-sans">删除当前切点</span>
                    <kbd className="bg-white/10 text-zinc-200 px-1 py-0.5 rounded text-[10px]">Del</kbd>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-400 font-sans">撤销</span>
                    <kbd className="bg-white/10 text-zinc-200 px-1 py-0.5 rounded text-[10px]">Ctrl+Z</kbd>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-400 font-sans">重做</span>
                    <kbd className="bg-white/10 text-zinc-200 px-1 py-0.5 rounded text-[10px]">Ctrl+Y</kbd>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-400 font-sans">切换大图模式</span><kbd>F</kbd>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-zinc-400 font-sans">先关弹窗、浮层或时间气泡，再退出大图</span><kbd>Esc</kbd>
                  </div>
                  <div className="text-[11px] text-zinc-400 pt-1.5 border-t border-white/5 font-sans leading-relaxed">
                    长按切点可拖动 · 双击就地改时间<br />点卡片内开关切换保留/丢弃
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {outputMode === 'custom' && <div className="flex flex-wrap items-center gap-2 text-xs shrink-0 min-h-[28px]" aria-label="合并片段工具栏">
          {!canCombine && <span className="text-zinc-400">至少需要 2 个保留片段才可合并</span>}
          {!selectingOutputs ? (
            <button
              disabled={!canCombine}
              onClick={() => setSelectingOutputs(true)}
              className="px-2.5 py-1 rounded-lg border border-white/20 text-zinc-200 hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              title={
                !canCombine
                  ? '至少需要 2 个保留片段才可合并'
                  : '任意选择保留片段，合成一个输出文件'
              }
            >
              {hasGroups ? '继续合并片段' : '选择合并片段'}
            </button>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-violet-200">已选 {selectedOutputSegments.length} 段</span>
              <button
                disabled={selectedOutputSegments.length < 2}
                title={selectedOutputSegments.length < 2 ? '至少选择两个保留片段' : '仅将选中片段合成一个文件'}
                onClick={handleCombineOutputs}
                className="px-2.5 py-1 rounded-lg bg-violet-600 text-white hover:bg-violet-500 disabled:opacity-40 transition-colors"
              >
                合成一个文件
              </button>
              <button
                onClick={() => { setSelectingOutputs(false); setSelectedOutputSegments([]); }}
                className="px-2.5 py-1 rounded-lg text-zinc-300 hover:bg-white/10 transition-colors"
              >
                取消选择
              </button>
              <span className="text-zinc-400 hidden sm:inline">
                按原视频顺序拼接，丢弃片段不参与
              </span>
            </div>
          )}

          {/* 自定义合并时的片段拆解管理清单（直接平铺展示在工具栏后方，彻底消除原卡片下方独立面板） */}
          {hasGroups && (
            <div className="flex-1 basis-[320px] min-w-0 max-h-[76px] overflow-y-auto space-y-1.5" aria-label="已合并文件清单">
              {outputs.map((output, index) => output.segmentIds.length > 1 ? (
                <div key={output.segmentIds.join(',')} className="flex w-full min-w-0 items-center gap-1 px-2 py-0.5 rounded-lg bg-purple-950/40 border border-purple-500/30 text-xs text-zinc-300">
                  <span className="text-violet-300 font-medium shrink-0 whitespace-nowrap">文件 {index + 1}:</span>
                  <div className="flex flex-1 min-w-0 items-center gap-1 overflow-x-auto py-0.5" tabIndex={0} aria-label={`文件 ${index + 1} 的合并片段`}>
                  {output.segmentIds.map((id, memberIndex) => (
                    <React.Fragment key={id}>
                      {memberIndex > 0 && <span aria-hidden="true" className="text-zinc-500 text-[10px]">→</span>}
                      <span className="inline-flex shrink-0 whitespace-nowrap items-center gap-0.5 bg-white/10 px-1 py-0.5 rounded text-[11px]">
                        第 {segments.find(segment => segment.id === id)?.index} 段
                        <button
                          aria-label={`从文件 ${index + 1} 移出第 ${segments.find(segment => segment.id === id)?.index} 段`}
                          title="移出此段，单独输出"
                          onClick={() => editWithNotice(d => d.separateSegments([id]), '已移出该片段，将单独输出')}
                          className="px-0.5 rounded hover:bg-white/20 text-zinc-400 hover:text-white"
                        >
                          ×
                        </button>
                      </span>
                    </React.Fragment>
                  ))}
                  </div>
                  <button
                    onClick={() => editWithNotice(d => d.separateSegments(output.segmentIds), '已拆开本组片段，将分别输出')}
                    className="shrink-0 whitespace-nowrap ml-1 px-1.5 py-0.5 rounded bg-purple-500/20 hover:bg-purple-500/30 text-violet-300 text-[10px] border border-purple-500/30 transition-colors"
                    aria-label={`将文件 ${index + 1} 拆开输出`}
                    title="将本组所有片段拆开，分别输出"
                  >
                    全部拆开
                  </button>
                </div>
              ) : null)}
            </div>
          )}
        </div>}

        {/* 4. 精炼双行分段卡片流 */}
        <div className="shrink-0 min-h-0">
          <SegmentCardsGrid
            segments={segments}
            selectingOutputs={selectingOutputs}
            selectedOutputSegments={selectedOutputSegments}
            onSelectOutputSegment={id => setSelectedOutputSegments(previous => previous.includes(id) ? previous.filter(item => item !== id) : [...previous, id])}
            outputNumbers={outputMode === 'custom' ? outputNumbers : undefined}
            currentTimeMs={currentTimeMs}
            auditionRange={auditionRange}
            stepMs={nudgeStepMs}
            onStepMsChange={setNudgeStepMs}
            onToggleDecision={handleToggleDecision}
            onAudition={mainViewportMode === 'player' && !isLoading ? handleAudition : undefined}
            onNudgeStart={handleNudgeStart}
            onNudgeEnd={handleNudgeEnd}
            onMergeWithPrevious={handleMergeSegment}
            onSeek={(ms) => {
              setAuditionRange(null);
              playerRef.current?.seekTo(ms);
            }}
            segmentSpatialMap={segmentSpatialMap}
            hasGlobalSpatial={Boolean(draft?.spatialConfig && draft.hasSpatialConfig(metadata ? { width: metadata.width, height: metadata.height } : undefined))}
          />
        </div>

        {/* 输出方式与导出操作始终同一行 */}
        <div className="shrink-0 py-0.5 relative z-40" role="group" aria-label="导出工具栏">
          <div className="px-2 xl:px-3 py-1 rounded-xl bg-[#161b22]/95 border border-white/10 shadow-xl backdrop-blur-md flex items-center justify-between gap-1 min-w-0 whitespace-nowrap">
            <div className="flex items-center bg-black/40 border border-white/10 p-0.5 rounded-lg text-xs font-medium select-none shrink-0 mx-0.5 max-xl:[&>button]:px-1.5" role="group" aria-label="输出方式">
              <button
                type="button"
                onClick={() => handleOutputMode('separate')}
                aria-pressed={outputMode === 'separate'}
                className={`px-2 py-0.5 sm:px-2.5 sm:py-1 rounded-md text-xs transition-all whitespace-nowrap ${
                  outputMode === 'separate'
                    ? 'bg-blue-600/30 text-blue-300 font-bold border border-blue-500/40 shadow-sm'
                    : 'text-zinc-400 hover:text-white hover:bg-white/5'
                }`}
                title="每个保留片段分别输出为独立的视频文件"
              >
                分别输出
              </button>
              <button
                type="button"
                onClick={() => handleOutputMode('single')}
                aria-pressed={outputMode === 'single'}
                className={`px-2 py-0.5 sm:px-2.5 sm:py-1 rounded-md text-xs transition-all whitespace-nowrap ${
                  outputMode === 'single'
                    ? 'bg-blue-600/30 text-blue-300 font-bold border border-blue-500/40 shadow-sm'
                    : 'text-zinc-400 hover:text-white hover:bg-white/5'
                }`}
                title="所有保留片段自动按原视频顺序拼接为一个视频文件"
              >
                全部合成
              </button>
              <button
                type="button"
                onClick={() => handleOutputMode('custom')}
                aria-pressed={outputMode === 'custom'}
                className={`px-2 py-0.5 sm:px-2.5 sm:py-1 rounded-md text-xs transition-all whitespace-nowrap ${
                  outputMode === 'custom'
                    ? 'bg-blue-600/30 text-blue-300 font-bold border border-blue-500/40 shadow-sm'
                    : 'text-zinc-400 hover:text-white hover:bg-white/5'
                }`}
                title="自定义任意片段的分组与合并拼接方式"
              >
                自定义合并
              </button>
            </div>

            {/* 右侧动作按钮组 */}
            <div className="flex items-center gap-1 xl:gap-2 shrink-0 relative">
              {/* 空间编辑转码升轨状态指示 */}
              {hasSpatialActive && !isPreciseMode && (
                <div
                  className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-purple-500/15 border border-purple-500/30 text-purple-300 text-xs font-mono font-medium"
                  title="检测到已配置画面空间修饰（裁切/遮罩），系统已自动升轨为智能转码，确保滤镜生效，同时保持无损原声音频"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-purple-400 animate-pulse" />
                  <span className="hidden xl:inline">智能转码升轨</span>
                  <span className="xl:hidden">转码</span>
                </div>
              )}

              {/* 模式选择胶囊：快速无损 vs 精确导出 vs 智能降码 */}
              <div className="flex items-center bg-black/40 border border-white/10 p-0.5 rounded-lg text-xs font-medium max-xl:[&>button]:px-1.5" role="group" aria-label="导出模式">
                <button
                  onClick={() => handleToggleExportMode('lossless')}
                  className={`px-2 py-0.5 sm:px-2.5 sm:py-1 rounded-md flex items-center gap-1 transition-all ${
                    !isCompressMode && !isPreciseMode
                      ? 'bg-cyan-500/20 text-cyan-300 font-bold border border-cyan-500/30 shadow-sm'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                  title="保持原始画质与原声；起点向前取关键帧，片尾可能扩出，非逐帧截断"
                >
                  <Zap className="w-3.5 h-3.5 text-cyan-400" />
                  <span>快速无损</span>
                </button>
                <button
                  onClick={() => handleToggleExportMode('precise')}
                  aria-pressed={isPreciseMode}
                  className={`px-2 py-0.5 sm:px-2.5 sm:py-1 rounded-md transition-all ${
                    isPreciseMode ? 'bg-blue-500/20 text-blue-200 border border-blue-500/30 font-bold' : 'text-zinc-400 hover:text-white'
                  }`}
                  title="按所选画面区间导出 MP4，视频和音频重新编码；更慢，非严格无损"
                >
                  精确导出
                </button>
                <button
                  onClick={() => handleToggleExportMode('compress')}
                  className={`px-2 py-0.5 sm:px-2.5 sm:py-1 rounded-md flex items-center gap-1 transition-all ${
                    isCompressMode
                      ? 'bg-purple-500/20 text-purple-300 font-bold border border-purple-500/30 shadow-sm'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                  title="智能降码压制，大幅缩减文件体积并强制保留无损音频"
                >
                  <span>📦</span>
                  <span>智能降码</span>
                </button>
              </div>

              {/* 边界提示微型气泡胶囊（快速无损/智能降码模式下展示关键帧提前量，悬停或键盘聚焦弹出完整说明） */}
              {!isPreciseMode ? (
                <div className="relative group shrink-0">
                  <div
                    tabIndex={0}
                    className="flex items-center gap-1 px-1.5 py-1 rounded-lg bg-zinc-800/80 hover:bg-zinc-700/80 border border-white/10 text-xs text-zinc-300 cursor-help transition-colors select-none focus:outline-none focus-visible:ring-1 focus-visible:ring-cyan-400"
                    role="note"
                    data-testid="export-boundary-note"
                    title="悬停或键盘聚焦查看关键帧边界详情"
                  >
                    <Info className="w-3 h-3 text-cyan-400 shrink-0" />
                    <span className="font-mono text-cyan-300 text-[11px] whitespace-nowrap">
                      {metadata.keyframes.length ? `最多提前 ~${(boundaryLeadMs / 1000).toFixed(2)}s` : '边界估算中'}
                    </span>
                  </div>
                  {/* 悬停/聚焦浮层卡片 */}
                  <div className="absolute right-0 bottom-full mb-2 hidden group-hover:block group-focus-within:block z-50 w-72 p-2.5 rounded-xl bg-[#161a24]/95 border border-white/15 shadow-2xl backdrop-blur-md text-[11px] text-zinc-300 leading-relaxed pointer-events-none">
                    <div className="font-semibold text-white mb-1 flex items-center gap-1 text-cyan-300">
                      <Info className="w-3.5 h-3.5" />
                      <span>{isCompressMode ? '智能降码边界提示' : '快速无损边界提示'}</span>
                    </div>
                    <div>
                      {metadata.keyframes.length
                        ? `按当前关键帧估算，各保留段起点最多提前 ${(boundaryLeadMs / 1000).toFixed(3)} 秒（覆盖所有保留段的最大值）；片尾可能扩出，具体余量以产物为准，不保证固定上限。`
                        : '关键帧索引就绪后显示各保留段最大起点提前量；片尾可能扩出，具体余量以产物为准。'}
                      {isCompressMode || hasSpatialActive ? ' 转码仍沿用此范围。' : ''}
                      <span className="text-amber-300 block mt-1">需准确帧边界请点击切换“精确导出”。</span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="relative group shrink-0">
                  <div
                    tabIndex={0}
                    className="flex items-center gap-1 px-1.5 py-1 rounded-lg bg-blue-500/10 hover:bg-blue-500/20 border border-blue-500/20 text-xs text-blue-300 cursor-help transition-colors select-none shrink-0 focus:outline-none focus-visible:ring-1 focus-visible:ring-blue-400"
                    role="note"
                    data-testid="export-boundary-note"
                    title="悬停或键盘聚焦查看精确导出说明"
                  >
                    <Info className="w-3 h-3 text-blue-400 shrink-0" />
                    <span className="text-[11px] whitespace-nowrap">逐帧精确重编</span>
                  </div>
                  {/* 悬停/聚焦浮层卡片 */}
                  <div className="absolute right-0 bottom-full mb-2 hidden group-hover:block group-focus-within:block z-50 w-72 p-2.5 rounded-xl bg-[#161a24]/95 border border-white/15 shadow-2xl backdrop-blur-md text-[11px] text-zinc-300 leading-relaxed pointer-events-none">
                    <div className="font-semibold text-white mb-1 flex items-center gap-1 text-blue-300">
                      <Info className="w-3.5 h-3.5" />
                      <span>精确导出说明</span>
                    </div>
                    <div>
                      精确导出采用逐帧重新编码，保留起点画面，不包含终点画面；手输时间落在帧间时对齐下一帧。
                      <span className="text-blue-300 block mt-1">视频与音频重新编码为 MP4，耗时较无损秒切长，请耐心等待。</span>
                    </div>
                  </div>
                </div>
              )}

              {/* 若开启了智能降码，显示设置按钮 */}
              {isCompressMode && (
                <button
                  ref={compressButtonRef} aria-label="智能降码参数" aria-expanded={panel === 'compress'}
                  onClick={() => setPanel(panel === 'compress' ? null : 'compress')}
                  className={`p-1 rounded-lg border text-xs flex items-center gap-1 transition-all active:scale-95 ${
                    panel === 'compress'
                      ? 'bg-purple-600 text-white border-purple-400 shadow-md shadow-purple-600/30'
                      : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white border-white/10'
                  }`}
                  title="点击展开智能降码参数微调与画质对比预览"
                >
                  <Settings className="w-3.5 h-3.5" />
                </button>
              )}

              {/* 智能降码渐进式参数面板 Popover */}
              {isCompressMode && panel === 'compress' && (
                <div ref={panelRef} role="region" aria-label="智能降码参数"
                  className="absolute bottom-11 right-0 z-50 w-[380px] max-h-[calc(100vh-140px)] overflow-y-auto bg-[#161a24] border border-white/15 rounded-2xl shadow-2xl p-4 flex flex-col gap-3.5 backdrop-blur-xl animate-in fade-in zoom-in-95 select-none"
                  onClick={(e) => e.stopPropagation()}
                >
                  <div className="flex items-center justify-between pb-2 border-b border-white/10">
                    <div className="flex items-center gap-2">
                      <Sparkles className="w-4 h-4 text-purple-400" />
                      <span className="text-xs font-bold text-white">智能降码预设与画质微调</span>
                    </div>
                    <button
                      onClick={() => setPanel(null)}
                      className="text-zinc-400 hover:text-white text-xs px-1 hover:bg-white/10 rounded transition-colors"
                    >
                      ✕
                    </button>
                  </div>

                  <CompressionSettings value={currentCompressConfig} onChange={value => handleUpdateCompressConfig(cfg => Object.assign(cfg, value))} />

                  {/* 【🔍 预览画质与细节对比】核心入口 */}
                  <button
                    onClick={() => {
                      setPanel(null);
                      setMainViewportMode('compare');
                    }}
                    className="w-full py-2 rounded-xl bg-purple-600/30 hover:bg-purple-600/50 text-purple-200 hover:text-white border border-purple-500/40 text-xs font-semibold flex items-center justify-center gap-2 transition-all shadow-md active:scale-98"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>{mainViewportMode === 'compare' ? '当前正处于对比视窗' : '就地画质对比 (抽样 3~5 帧)'}</span>
                  </button>
                </div>
              )}

              <button ref={exportButtonRef} type="button" aria-expanded={panel === 'export'}
                title={stripOriginalCover ? '查看预定文件名与轨道选项' : '已选择保留全部轨道'}
                onClick={() => setPanel(panel === 'export' ? null : 'export')}
                className="relative flex items-center gap-1.5 rounded-lg border border-white/10 px-2 py-1 bg-zinc-800 text-xs text-zinc-200 hover:bg-zinc-700 aria-expanded:border-blue-400/70 aria-expanded:text-blue-200">
                <SlidersHorizontal size={14} />导出选项
                {!stripOriginalCover && <span aria-label="保留全部轨道" role="img" className="absolute -right-1 -top-1 rounded-full bg-amber-400 ring-2 ring-zinc-900 w-2 h-2" />}
              </button>
              {panel === 'export' && (
                <div ref={panelRef} role="region" aria-label="导出选项"
                  className="absolute bottom-11 right-28 z-50 w-[340px] rounded-2xl border border-white/15 bg-[#161a24] p-4 shadow-2xl text-xs whitespace-normal">
                  <div className="mb-3 flex items-center justify-between">
                    <strong className="text-white">导出选项</strong>
                    <button aria-label="关闭导出选项" onClick={() => setPanel(null)} className="p-1 text-zinc-400 hover:text-white"><X size={14} /></button>
                  </div>
                  <p className="mb-1.5 text-zinc-400">预定输出文件名</p>
                  <button onClick={handleOpenOutputFolder} disabled={!safeOutputPath} title={safeOutputPath} aria-label="打开目标输出目录"
                    className="flex w-full items-center gap-2 rounded-lg border border-white/10 bg-black/30 p-2 text-left text-sky-300 hover:border-sky-400/50 disabled:opacity-50">
                    <FolderOpen className="shrink-0 text-amber-400" size={16} />
                    <span className="max-h-24 overflow-auto break-all">{safeOutputPath ? safeOutputPath.split(/[\\/]/).pop() : '暂无可用路径'}</span>
                  </button>
                  <label className="mt-4 flex items-center gap-2 text-zinc-100 cursor-pointer">
                    <input type="checkbox" checked={stripOriginalCover} onChange={e => handleToggleCover(e.target.checked)}
                      className="w-3.5 h-3.5 accent-blue-500 cursor-pointer" />
                    仅留音视频
                  </label>
                  <p className="mt-1.5 pl-5 text-zinc-400 leading-relaxed">勾选后只保留动态视频和全部音轨，移除固定封面、字幕和附件。取消勾选会请求保留全部轨道。</p>
                </div>
              )}

              {/* 存为方案按钮 */}
              <button
                onClick={handleOpenSaveModal}
                className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-white text-xs font-semibold flex items-center gap-1.5 transition-all border border-white/10 active:scale-95 shadow-md focus-visible:ring-2 focus-visible:ring-blue-500"
                title={currentPlanId ? `保存或另存当前方案 (当前: ${currentPlanTitle})` : '将当前切点与决策保存为待批处理方案'}
              >
                <Save className="w-3.5 h-3.5 text-zinc-300" />
                <span>{currentPlanId ? '保存方案' : '存为方案'}</span>
              </button>

              {/* 主执行按钮：根据模式联动文案与渐变色 */}
              <button
                disabled={executing || boundPlanBusy || isLoading || keptDurationMs === 0}
                onClick={() => handleExecuteCut()}
                className={`px-3 py-1 rounded-lg text-white text-xs font-bold flex items-center gap-1.5 transition-all shadow-lg active:scale-95 shrink-0 whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
                  isPreciseMode
                    ? 'bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 shadow-blue-500/20 border border-blue-400/30 focus-visible:ring-blue-400'
                    : isCompressMode
                    ? 'bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 shadow-purple-500/20 border border-purple-400/30 focus-visible:ring-purple-400'
                    : 'bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 shadow-emerald-500/20 border border-emerald-400/30 focus-visible:ring-emerald-400'
                }`}
                title={isPreciseMode ? '按所选画面范围重新编码视频与音频' : isCompressMode ? '按关键帧扩展范围裁剪后压缩，非逐帧截断' : '快速无损导出，边界可能扩出'}
              >
                {executing ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>提交中...</span>
                  </>
                ) : isCompressMode ? (
                  <>
                    <Rocket className="w-3.5 h-3.5" />
                    <span>降码导出</span>
                  </>
                ) : (
                  <>
                    <Rocket className="w-3.5 h-3.5" />
                    <span>{isPreciseMode ? '开始精确导出' : '立即剪辑'}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
        </div>
      </div>

      {noticeBar && <div className={`absolute ${workbenchMode === 'spatial' ? 'top-20' : 'top-5'} left-1/2 -translate-x-1/2 z-30 max-w-[60%] max-h-[30%] overflow-y-auto`}>{noticeBar}</div>}

      {/* 7. 保存方案弹窗 (暗黑质感模态框) */}
      {showSaveModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in"
          onClick={() => setShowSaveModal(false)}
        >
          <div
            className="w-full max-w-md bg-[#161b22] border border-white/10 rounded-2xl p-6 shadow-2xl animate-in zoom-in-95 select-none"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-4">
              <div className="w-10 h-10 rounded-xl bg-blue-500/15 border border-blue-500/30 flex items-center justify-center text-blue-400 shrink-0">
                <Save className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="text-base font-bold text-white mb-1">
                  {currentPlanId ? '保存或另存方案' : '存为剪辑方案'}
                </h3>
                <p className="text-xs text-zinc-400 leading-relaxed mb-4">
                  请输入方案名称，保存后可在方案管理中心调取查看、修改或批量执行剪辑。
                </p>

                {/* 若当前已有正在编辑的方案，提供更新与另存选择 */}
                {currentPlanId && (
                  <div className="mb-4 p-2.5 rounded-xl bg-black/40 border border-white/10 flex flex-col gap-2">
                    <label className="flex items-center gap-2 cursor-pointer text-xs text-zinc-200">
                      <input
                        type="radio"
                        name="saveMode"
                        checked={saveMode === 'update'}
                        disabled={boundPlanBusy}
                        onChange={() => setSaveMode('update')}
                        className="w-3.5 h-3.5 accent-blue-500 cursor-pointer"
                      />
                      <span className="font-medium">{boundPlanBusy ? '排队或处理中，请另存为新方案' : '覆盖更新当前方案'}</span>
                    </label>
                    <label className="flex items-center gap-2 cursor-pointer text-xs text-zinc-200">
                      <input
                        type="radio"
                        name="saveMode"
                        checked={saveMode === 'new'}
                        onChange={() => setSaveMode('new')}
                        className="w-3.5 h-3.5 accent-blue-500 cursor-pointer"
                      />
                      <span className="font-medium">另存为新方案（保留原方案）</span>
                    </label>
                  </div>
                )}

                {/* 方案名称输入框 */}
                {saveError && <p role="alert" className="text-xs text-rose-300 break-words">{saveError}</p>}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-medium text-zinc-400 block">
                    方案名称
                  </label>
                  <input
                    type="text"
                    autoFocus
                    value={planTitleInput}
                    onChange={(e) => setPlanTitleInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleConfirmSavePlan();
                      }
                    }}
                    placeholder="输入方案名称..."
                    className="w-full bg-[#0d1117] border border-white/15 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-zinc-500 outline-none transition-all font-sans"
                  />
                </div>

                {/* 方案内容摘要 */}
                <div className="mt-3 text-[11px] text-zinc-400 bg-white/5 px-3 py-2 rounded-xl flex items-center justify-between font-mono">
                  <span>保留分段: {segments.filter((s) => s.decision === 'keep').length} / {segments.length} 段</span>
                  <span>保留时长: {formatTimecode(keptDurationMs, false)}</span>
                </div>
                <div className="mt-1.5 text-[11px] text-zinc-400 bg-white/5 px-3 py-1.5 rounded-xl flex items-center justify-between font-mono">
                  <span>导出模式:</span>
                  <span className={isCompressMode ? 'text-purple-300 font-bold' : 'text-cyan-300 font-bold'}>
                    {isPreciseMode ? '精确导出（视频与音频重新编码）' : isCompressMode
                      ? `📦 智能降码 (${currentCompressConfig.preset === 'custom' ? '自定义' : COMPRESS_PRESETS[currentCompressConfig.preset]?.title || '降码'} · ${formatCompressQuality(currentCompressConfig)})`
                      : '⚡ 快速无损（边界可能扩出）'}
                  </span>
                </div>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setShowSaveModal(false)}
                className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-300 hover:text-white text-xs font-semibold transition-all active:scale-95"
              >
                取消 (Esc)
              </button>
              <button
                type="button"
                disabled={saving || !planTitleInput.trim() || (saveMode === 'update' && boundPlanBusy)}
                onClick={handleConfirmSavePlan}
                className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold transition-all shadow-lg shadow-blue-600/30 active:scale-95 flex items-center gap-1.5"
              >
                <Save className="w-3.5 h-3.5" />
                <span>{saveMode === 'update' && currentPlanId ? '确认更新' : '确认保存'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 8. 无损单段防呆拦截弹窗 */}
      {showNoCutWarningModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in"
          onClick={() => setShowNoCutWarningModal(false)}
        >
          <div
            className="w-full max-w-md bg-[#161b22] border border-amber-500/30 rounded-2xl p-6 shadow-2xl animate-in zoom-in-95 select-none"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-4">
              <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
                <AlertCircle className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <h3 className="text-base font-bold text-white mb-1.5">
                  未检测到任何裁剪点
                </h3>
                <p className="text-xs text-zinc-300 leading-relaxed mb-3">
                  当前视频处于<b>全片保留</b>状态，且未开启降码压缩，直接导出仅相当于原样复制一次文件，没有实际内容被裁剪。
                </p>

                <div className="bg-black/40 border border-white/10 rounded-xl p-3 text-xs space-y-2 text-zinc-400">
                  <div className="flex items-start gap-2 text-zinc-300">
                    <span className="text-blue-400 font-bold">•</span>
                    <span><b>若要裁剪废片</b>：请在播放器或时间轴上按 <kbd className="bg-white/10 text-white px-1 py-0.5 rounded font-mono text-[10px]">C</kbd> 键插入切点，并点击不需要的段落将其标记为丢弃。</span>
                  </div>
                  <div className="flex items-start gap-2 text-zinc-300">
                    <span className="text-purple-400 font-bold">•</span>
                    <span><b>若要压缩全片</b>：可一键切换为「智能降码」模式，将整部视频直接压制瘦身。</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setShowNoCutWarningModal(false)}
                className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-300 hover:text-white text-xs font-semibold transition-all active:scale-95"
              >
                我知道了 (Esc)
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowNoCutWarningModal(false);
                  handleToggleExportMode('compress');
                }}
                className="px-3.5 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold transition-all shadow-lg shadow-purple-600/30 active:scale-95 flex items-center gap-1.5"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>切换至智能降码</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowNoCutWarningModal(false);
                  handleExecuteCut(true);
                }}
                className="px-3 py-2 rounded-xl bg-transparent hover:bg-white/5 text-zinc-400 hover:text-zinc-200 text-[11px] font-medium transition-all"
                title="执意将未裁剪的原片直接复制导出到输出目录"
              >
                依然全片导出
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 9. 切换输出方式清空自定义分组确认弹窗 */}
      {confirmOutputModeSwitch && (
        <dialog
          ref={outputModeDialogRef}
          aria-modal="true"
          aria-labelledby="output-mode-dialog-title"
          aria-describedby="output-mode-dialog-description"
          className="m-auto w-full max-w-lg border-0 bg-transparent p-4 overflow-visible backdrop:bg-black/75 backdrop:backdrop-blur-sm"
          onCancel={event => { event.preventDefault(); setConfirmOutputModeSwitch(null); }}
          onKeyDown={event => {
            event.stopPropagation();
            if (event.key !== 'Tab') return;
            const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])');
            const first = buttons[0], last = buttons[buttons.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
          }}
          onClick={event => { if (event.target === event.currentTarget) setConfirmOutputModeSwitch(null); }}
        >
          <div
            className="w-full max-w-md bg-[#161b22] border border-amber-500/30 rounded-2xl p-6 shadow-2xl animate-in zoom-in-95 select-none"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-4">
              <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400 shrink-0">
                <AlertCircle className="w-5 h-5" />
              </div>
              <div className="flex-1 min-w-0">
                <h3 id="output-mode-dialog-title" className="text-base font-bold text-white mb-1.5">
                  切换输出方式将清空自定义分组
                </h3>
                <p id="output-mode-dialog-description" className="text-xs text-zinc-300 leading-relaxed">
                  当前存在 {outputs.filter(output => output.segmentIds.length > 1).length} 组自定义合并分组。切换为「
                  <span className="text-white font-semibold">
                    {confirmOutputModeSwitch === 'single' ? '全部合成' : '分别输出'}
                  </span>
                  」后，这些分组会被重置（切换后仍可通过撤销恢复）。
                </p>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                ref={cancelOutputModeRef}
                onClick={() => setConfirmOutputModeSwitch(null)}
                className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-300 hover:text-white text-xs font-semibold transition-all active:scale-95"
              >
                取消 (Esc)
              </button>
              <button
                type="button"
                onClick={() => {
                  const targetMode = confirmOutputModeSwitch;
                  setConfirmOutputModeSwitch(null);
                  commitDraftChange(d => d.setOutputMode(targetMode));
                }}
                className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-bold transition-all shadow-lg shadow-amber-600/25 active:scale-95"
              >
                确认切换
              </button>
            </div>
          </div>
        </dialog>
      )}


    </div>
  );
};
