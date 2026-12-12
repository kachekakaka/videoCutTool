import React, { useRef, useEffect, useState, useCallback } from 'react';
import { Segment } from '../../shared/types';
import { formatTimecode, parseTimecodeToMs } from './VideoPlayer';
import { TimelineThumbnailPreview } from './TimelineThumbnailPreview';
import {
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Play,
  Pause,
  StepBack,
  StepForward,
  Rewind,
  FastForward,
  Scissors,
  Minus,
  Plus,
  Trash2,
  Maximize2,
  Minimize2,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';

interface CutDragState {
  isDragging: boolean;
  cutIndex: number;
  originalTimeMs: number;
  currentTimeMs: number;
  isSnapped: boolean;
  isHitBarrier: boolean;
  anchorX: number;
}

interface CutPopoverState {
  visible: boolean;
  cutIndex: number;
  cutMs: number;
  anchorX: number;
  inputValue: string;
  errorMsg?: string;
}

export interface TimelineRef {
  closeCutPopover: () => boolean;
}

interface TimelineProps {
  durationMs: number;
  currentTimeMs: number;
  keyframes: number[];
  cuts: number[];
  segments: Segment[];
  videoPath?: string;
  timeOriginMs?: number;
  isPlaying?: boolean;
  expanded: boolean;
  onToggleExpanded?: () => void;
  onSeek: (timeMs: number) => void;
  onScrub: (timeMs: number) => void;
  onDeleteCut?: (cutMs: number) => void;
  onMoveCut?: (cutIndex: number, newTimeMs: number) => boolean;
  onTogglePlay?: () => void;
  onStepFrame?: (deltaFrames: number) => void;
  onStepSeconds?: (seconds: number) => void;
  onInsertCut?: () => void;
  onDoubleClickBlank?: (timeMs: number) => void;
  shortcutsEnabled?: boolean;
  isActive?: boolean;
  playbackEnabled?: boolean;
  playbackRate?: number;
  onPlaybackRateChange?: (rate: number) => void;
  volume?: number;
  muted?: boolean;
  onVolumeChange?: (volume: number) => void;
  onVolumeCommit?: () => void;
  onToggleMute?: () => void;
}

export const Timeline = React.forwardRef<TimelineRef, TimelineProps>(({
  durationMs,
  currentTimeMs,
  keyframes,
  cuts,
  segments,
  videoPath,
  timeOriginMs = 0,
  isPlaying = false,
  expanded,
  onToggleExpanded,
  onSeek,
  onScrub,
  onDeleteCut,
  onMoveCut,
  onTogglePlay,
  onStepFrame,
  onStepSeconds,
  onInsertCut,
  onDoubleClickBlank,
  shortcutsEnabled = true,
  isActive = true,
  playbackEnabled = true,
  playbackRate = 1,
  onPlaybackRateChange,
  volume = 5,
  muted = true,
  onVolumeChange,
  onVolumeCommit,
  onToggleMute,
}, ref) => {
  const timelineRootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const backgroundRef = useRef<HTMLCanvasElement | null>(null);
  const paintedBackground = useRef<(() => void) | null>(null);
  const trackWrapperRef = useRef<HTMLDivElement | null>(null);
  const popoverInputRef = useRef<HTMLInputElement | null>(null);

  const isDraggingRef = useRef(false);
  const scrubTarget = useRef(0);
  const isPanningRef = useRef(false);
  const panStartXRef = useRef(0);
  const panStartViewMsRef = useRef(0);

  // 长按与拖拽状态追踪
  const longPressTimerRef = useRef<NodeJS.Timeout | null>(null);
  const dragStartRef = useRef<{ startX: number; startY: number; timeMs: number; cutIndex: number } | null>(null);
  const lastCutClickRef = useRef<{ cutIndex: number; time: number } | null>(null);
  const blankDownRef = useRef<{ x: number; y: number; timeMs: number } | null>(null);
  const lastBlankClickRef = useRef<{ x: number; y: number; time: number; timeMs: number } | null>(null);

  const [zoom, setZoom] = useState(1); // 1x ~ 8x 缩放倍数
  const [viewStartMs, setViewStartMs] = useState(0); // 视窗起始时间 (ms)
  const [selectedCutMs, setSelectedCutMs] = useState<number | null>(null);
  const [hoveredCut, setHoveredCut] = useState<number | null>(null);
  const [trackWidth, setTrackWidth] = useState(800);

  // 切点长按拖拽状态
  const [cutDragState, setCutDragState] = useState<CutDragState>({
    isDragging: false,
    cutIndex: -1,
    originalTimeMs: 0,
    currentTimeMs: 0,
    isSnapped: false,
    isHitBarrier: false,
    anchorX: 0,
  });
  const cutDragStateRef = useRef(cutDragState);
  cutDragStateRef.current = cutDragState;

  // 切点就地时间码编辑气泡状态
  const [popoverState, setPopoverState] = useState<CutPopoverState>({
    visible: false,
    cutIndex: -1,
    cutMs: 0,
    anchorX: 0,
    inputValue: '',
  });

  // 当 popover 开启时自动聚焦输入框并全选内容
  useEffect(() => {
    if (popoverState.visible && popoverInputRef.current) {
      popoverInputRef.current.focus();
      popoverInputRef.current.select();
    }
  }, [popoverState.visible]);

  // 计算当前可视时间窗口 (严格封顶于视频末尾，彻底消除后半截不可达缺陷)
  const visibleDurationMs = Math.max(1000, durationMs / zoom);
  const maxViewStartMs = Math.max(0, durationMs - visibleDurationMs);
  const clampedViewStartMs = Math.max(0, Math.min(maxViewStartMs, viewStartMs));
  const viewEndMs = Math.min(durationMs, clampedViewStartMs + visibleDurationMs);

  // 缩放调节（以当前指针或当前视窗中心为锚点平滑展开）
  const handleZoom = (delta: number) => {
    setZoom((prev) => {
      const next = Math.max(1, Math.min(8, Number((prev + delta).toFixed(1))));
      if (next === 1) {
        setViewStartMs(0);
      } else {
        const nextVisible = durationMs / next;
        // 优先以当前播放指针为锚点进行缩放，确保焦点不迷失
        const anchor =
          currentTimeMs >= clampedViewStartMs && currentTimeMs <= viewEndMs
            ? currentTimeMs
            : clampedViewStartMs + visibleDurationMs / 2;
        const nextMaxStart = Math.max(0, durationMs - nextVisible);
        const nextStart = Math.max(0, Math.min(nextMaxStart, anchor - nextVisible / 2));
        setViewStartMs(nextStart);
      }
      return next;
    });
  };

  const resetZoom = () => {
    setZoom(1);
    setViewStartMs(0);
  };

  // 工作台按层处理 Esc，避免同一次按键又关闭大图。
  React.useImperativeHandle(ref, () => ({
    closeCutPopover() {
      if (!popoverState.visible) return false;
      setPopoverState(previous => ({ ...previous, visible: false }));
      return true;
    },
  }), [popoverState.visible]);

  useEffect(() => { setHoveredCut(null); }, [cuts, clampedViewStartMs, visibleDurationMs, trackWidth, isActive, expanded]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!shortcutsEnabled || e.defaultPrevented) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedCutMs !== null && onDeleteCut) {
        const target = e.target as HTMLElement;
        if (popoverState.visible || !timelineRootRef.current?.contains(target) ||
          target.closest('input, textarea, select, [contenteditable="true"]')) return;
        e.preventDefault();
        onDeleteCut(selectedCutMs);
        setSelectedCutMs(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedCutMs, onDeleteCut, popoverState.visible, shortcutsEnabled]);

  // 绘制时间轴
  const drawBackground = useCallback(() => {
    const canvas = backgroundRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    const dpr = window.devicePixelRatio || 1;

    ctx.clearRect(0, 0, width, height);
    if (durationMs <= 0) return;

    const logicalWidth = width / dpr;
    const logicalHeight = height / dpr;

    ctx.save();
    ctx.scale(dpr, dpr);

    // 1. 绘制刻度背景
    ctx.fillStyle = '#0f131a';
    ctx.fillRect(0, 0, logicalWidth, logicalHeight);

    // 2. 绘制时间刻度线 (顶部 14px)
    ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
    ctx.fillRect(0, 0, logicalWidth, 14);

    // 动态步长计算
    const desired = visibleDurationMs / Math.max(1, logicalWidth / 90);
    const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, desired)));
    const stepMs = [1, 2, 5, 10].find(value => value * magnitude >= desired)! * magnitude;

    const firstTickMs = Math.floor(clampedViewStartMs / stepMs) * stepMs;
    ctx.font = '9px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let t = firstTickMs; t <= viewEndMs; t += stepMs) {
      if (t < clampedViewStartMs) continue;
      const x = ((t - clampedViewStartMs) / visibleDurationMs) * logicalWidth;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 8);
      ctx.lineTo(x, 14);
      ctx.stroke();

      ctx.fillStyle = 'rgba(255, 255, 255, 0.6)';
      ctx.fillText(formatTimecode(t, false), x, 5);
    }

    // 3. 分段填满刻度下方的轨道，底部留出关键帧标记空间。
    const trackY = 16;
    const trackHeight = Math.max(1, logicalHeight - trackY - 8);

    for (const seg of segments) {
      if (seg.endMs < clampedViewStartMs || seg.startMs > viewEndMs) continue;

      const clampedStart = Math.max(clampedViewStartMs, seg.startMs);
      const clampedEnd = Math.min(viewEndMs, seg.endMs);
      const x1 = ((clampedStart - clampedViewStartMs) / visibleDurationMs) * logicalWidth;
      const x2 = ((clampedEnd - clampedViewStartMs) / visibleDurationMs) * logicalWidth;
      const segWidth = Math.max(2, x2 - x1);

      if (seg.decision === 'keep') {
        // 保留段：翠绿柔和磨砂底色
        ctx.fillStyle = 'rgba(35, 134, 54, 0.45)';
        ctx.strokeStyle = '#2ea043';
        ctx.lineWidth = 1.5;
        ctx.fillRect(x1, trackY, segWidth, trackHeight);
        ctx.strokeRect(x1, trackY, segWidth, trackHeight);
      } else {
        // 丢弃段：深灰暗红底色 + 色盲辅助 45度斑马斜纹
        ctx.fillStyle = 'rgba(218, 54, 51, 0.2)';
        ctx.strokeStyle = 'rgba(218, 54, 51, 0.6)';
        ctx.lineWidth = 1.5;
        ctx.fillRect(x1, trackY, segWidth, trackHeight);
        ctx.strokeRect(x1, trackY, segWidth, trackHeight);

        // 绘制无障碍斑马线 (Hatching lines for Colorblind)
        ctx.save();
        ctx.beginPath();
        ctx.rect(x1, trackY, segWidth, trackHeight);
        ctx.clip();
        ctx.strokeStyle = 'rgba(248, 81, 73, 0.25)';
        ctx.lineWidth = 1.5;
        for (let lx = x1 - trackHeight; lx < x1 + segWidth; lx += 8) {
          ctx.beginPath();
          ctx.moveTo(lx, trackY + trackHeight);
          ctx.lineTo(lx + trackHeight, trackY);
          ctx.stroke();
        }
        ctx.restore();
      }

      // 序号标识
      if (segWidth > 24) {
        ctx.fillStyle = seg.decision === 'keep' ? '#3fb950' : '#f85149';
        ctx.font = 'bold 9px monospace';
        ctx.fillText(`#${seg.index}`, x1 + segWidth / 2, trackY + trackHeight / 2);
      }
    }

    // 4. 绘制关键帧位置微标 (青色微圆点，位于轨道底部)
    ctx.fillStyle = '#38bdf8';
    let low = 0, high = keyframes.length;
    while (low < high) { const middle = (low + high) >>> 1; if (keyframes[middle] < clampedViewStartMs) low = middle + 1; else high = middle; }
    let lastPixel = -10;
    for (let i = low; i < keyframes.length && keyframes[i] <= viewEndMs; i++) {
      const kf = keyframes[i];
      if (kf >= clampedViewStartMs && kf <= viewEndMs) {
        const kx = ((kf - clampedViewStartMs) / visibleDurationMs) * logicalWidth;
        if (kx - lastPixel < 2) continue;
        lastPixel = kx;
        ctx.beginPath();
        ctx.arc(kx, logicalHeight - 3, 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 5. 绘制切点竖线旗标
    for (let i = 0; i < cuts.length; i++) {
      const rawCutMs = cuts[i];
      const isThisDragging = cutDragState.isDragging && cutDragState.cutIndex === i;
      const cutMs = isThisDragging ? cutDragState.currentTimeMs : rawCutMs;

      if (cutMs >= clampedViewStartMs && cutMs <= viewEndMs) {
        const cx = ((cutMs - clampedViewStartMs) / visibleDurationMs) * logicalWidth;
        const isSelected = selectedCutMs === rawCutMs || isThisDragging;

        if (isThisDragging) {
          // 长按拖拽激活状态：Scale 1.25 + 亮蓝外发光脉冲
          ctx.save();
          ctx.shadowColor = '#38bdf8';
          ctx.shadowBlur = 10;
          ctx.strokeStyle = '#38bdf8';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.moveTo(cx, 0);
          ctx.lineTo(cx, logicalHeight);
          ctx.stroke();

          // 顶部放大菱形
          ctx.fillStyle = '#38bdf8';
          ctx.beginPath();
          ctx.moveTo(cx, 0);
          ctx.lineTo(cx - 5.5, 7.5);
          ctx.lineTo(cx + 5.5, 7.5);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        } else {
          ctx.strokeStyle = isSelected ? '#38bdf8' : '#f59e0b';
          ctx.lineWidth = isSelected ? 2.5 : 1.5;
          ctx.beginPath();
          ctx.moveTo(cx, 0);
          ctx.lineTo(cx, logicalHeight);
          ctx.stroke();

          // 顶部微型菱形
          ctx.fillStyle = isSelected ? '#38bdf8' : '#f59e0b';
          ctx.beginPath();
          ctx.moveTo(cx, 0);
          ctx.lineTo(cx - (isSelected ? 4 : 2.5), isSelected ? 6 : 4);
          ctx.lineTo(cx + (isSelected ? 4 : 2.5), isSelected ? 6 : 4);
          ctx.closePath();
          ctx.fill();
        }
      }
    }

    ctx.restore();
  }, [durationMs, keyframes, cuts, segments, clampedViewStartMs, viewEndMs, visibleDurationMs, selectedCutMs, cutDragState]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!isActive || !canvas) return;
    const rect = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    if (!rect.width || !rect.height) return;
    const width = Math.round(rect.width * dpr), height = Math.round(rect.height * dpr);
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; setTrackWidth(rect.width); paintedBackground.current = null; }
    const background = backgroundRef.current ||= document.createElement('canvas');
    if (background.width !== width || background.height !== height) { background.width = width; background.height = height; paintedBackground.current = null; }
    if (paintedBackground.current !== drawBackground) { drawBackground(); paintedBackground.current = drawBackground; }
    const ctx = canvas.getContext('2d'); if (!ctx) return;
    ctx.clearRect(0, 0, width, height); ctx.drawImage(background, 0, 0);
    const logicalWidth = width / dpr, logicalHeight = height / dpr;
    ctx.save(); ctx.scale(dpr, dpr);
    // 游标更新复用静态背景，不重画全部刻度和分段。
    if (currentTimeMs >= clampedViewStartMs && currentTimeMs <= viewEndMs) {
      const playheadX = ((currentTimeMs - clampedViewStartMs) / visibleDurationMs) * logicalWidth;
      ctx.shadowColor = '#58a6ff';
      ctx.shadowBlur = 5;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;

      ctx.beginPath();
      ctx.moveTo(playheadX, 0);
      ctx.lineTo(playheadX, logicalHeight);
      ctx.stroke();

      // 游标顶部倒三角指针
      ctx.fillStyle = '#58a6ff';
      ctx.beginPath();
      ctx.moveTo(playheadX - 5, 0);
      ctx.lineTo(playheadX + 5, 0);
      ctx.lineTo(playheadX, 7);
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();
  }, [isActive, drawBackground, currentTimeMs, clampedViewStartMs, viewEndMs, visibleDurationMs]);
  const drawRef = useRef(draw); drawRef.current = draw;
  const animationRef = useRef<number | null>(null);
  const scheduleDraw = useCallback(() => {
    if (animationRef.current !== null) return;
    animationRef.current = requestAnimationFrame(() => { animationRef.current = null; drawRef.current(); });
  }, []);

  // 自适应 Canvas 大小
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    scheduleDraw();
    const observer = new ResizeObserver(scheduleDraw);
    observer.observe(canvas);

    return () => { observer.disconnect(); if (animationRef.current !== null) cancelAnimationFrame(animationRef.current); animationRef.current = null; };
  }, [scheduleDraw]);

  useEffect(() => {
    scheduleDraw();
  }, [draw, scheduleDraw]);
  useEffect(() => {
    if (!isActive) { if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current); isDraggingRef.current = false; isPanningRef.current = false; setCutDragState(previous => ({ ...previous, isDragging: false })); setPopoverState(previous => ({ ...previous, visible: false })); }
  }, [isActive]);

  const getTimeFromMouseEvent = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || durationMs <= 0) return 0;
    const rect = canvas.getBoundingClientRect();
    const offsetX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const ratio = offsetX / rect.width;
    return Math.round(clampedViewStartMs + ratio * visibleDurationMs);
  };

  const hitCut = (x: number, width: number) =>
    cuts.findIndex(ms => Math.abs((ms - clampedViewStartMs) / visibleDurationMs * width - x) <= 8);

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    setHoveredCut(null);
    e.currentTarget.focus({ preventScroll: true });
    // 中键或右键：进入视窗平移模式
    if (e.button === 1 || e.button === 2) {
      e.preventDefault();
      isPanningRef.current = true;
      panStartXRef.current = e.clientX;
      panStartViewMsRef.current = clampedViewStartMs;
      return;
    }

    if (e.button !== 0) return; // 左键才触发

    const canvas = canvasRef.current;
    if (!canvas || durationMs <= 0) return;

    const rect = canvas.getBoundingClientRect();
    const clickX = e.clientX - rect.left;

    const hitCutIdx = hitCut(clickX, rect.width);

    if (hitCutIdx !== -1) {
      // 记录起始点
      dragStartRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        timeMs: cuts[hitCutIdx],
        cutIndex: hitCutIdx,
      };

      // 启动 300ms 长按检测定时器
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = setTimeout(() => {
        const initialAnchorX = ((cuts[hitCutIdx] - clampedViewStartMs) / visibleDurationMs) * rect.width;
        setCutDragState({
          isDragging: true,
          cutIndex: hitCutIdx,
          originalTimeMs: cuts[hitCutIdx],
          currentTimeMs: cuts[hitCutIdx],
          isSnapped: false,
          isHitBarrier: false,
          anchorX: initialAnchorX,
        });
        longPressTimerRef.current = null;
      }, 300);

      return;
    }

    // 点击未命中切点：关闭可能打开的输入气泡，走常规 Seek
    setPopoverState((p) => (p.visible ? { ...p, visible: false } : p));
    setSelectedCutMs(null);
    const targetMs = getTimeFromMouseEvent(e);
    isDraggingRef.current = true;
    blankDownRef.current = { x: e.clientX, y: e.clientY, timeMs: targetMs };
    scrubTarget.current = targetMs;
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!e.buttons && !popoverState.visible && !isPanningRef.current && !isDraggingRef.current && !cutDragStateRef.current.isDragging) {
      const rect = e.currentTarget.getBoundingClientRect();
      setHoveredCut(cuts[hitCut(e.clientX - rect.left, rect.width)] ?? null);
    }
    // 1. 中键平移视窗
    if (isPanningRef.current && canvasRef.current) {
      const rect = canvasRef.current.getBoundingClientRect();
      const deltaPx = e.clientX - panStartXRef.current;
      const deltaMs = (deltaPx / rect.width) * visibleDurationMs;
      const nextStart = Math.max(0, Math.min(maxViewStartMs, panStartViewMsRef.current - deltaMs));
      setViewStartMs(nextStart);
      return;
    }

    // 2. 长按判定中检查位移：若 300ms 内位移超过 5px，判定为普通滑动，取消长按切点
    if (longPressTimerRef.current && dragStartRef.current) {
      const dist = Math.hypot(e.clientX - dragStartRef.current.startX, e.clientY - dragStartRef.current.startY);
      if (dist > 5) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
        dragStartRef.current = null; // 及时重置，避免 mouseup 误判为短按切点
        // 转为常规时间轴游标 Seek
        isDraggingRef.current = true;
        const targetMs = getTimeFromMouseEvent(e);
        scrubTarget.current = targetMs;
        onScrub(targetMs);
        return;
      }
    }

    // 3. 正在长按拖拽切点
    if (cutDragStateRef.current.isDragging && canvasRef.current) {
      const rect = canvasRef.current.getBoundingClientRect();
      const rawMs = getTimeFromMouseEvent(e);
      const cutIdx = cutDragStateRef.current.cutIndex;

      // 碰撞防护屏障：前后边界至少保持 200ms
      const prevBound = cutIdx === 0 ? 0 : cuts[cutIdx - 1];
      const nextBound = cutIdx === cuts.length - 1 ? durationMs : cuts[cutIdx + 1];
      const minAllowed = prevBound + 200;
      const maxAllowed = nextBound - 200;

      let clampedMs = Math.max(minAllowed, Math.min(maxAllowed, rawMs));
      let snapped = false;
      let hitBarrier = rawMs <= minAllowed || rawMs >= maxAllowed;

      // 向近关键帧磁吸：在屏幕空间 ±8px 范围内吸附
      const currentPx = ((clampedMs - clampedViewStartMs) / visibleDurationMs) * rect.width;
      let closestKf: number | null = null;
      let minDiffPx = 9;

      for (const kf of keyframes) {
        if (kf >= minAllowed && kf <= maxAllowed) {
          const kfPx = ((kf - clampedViewStartMs) / visibleDurationMs) * rect.width;
          const diff = Math.abs(kfPx - currentPx);
          if (diff <= 8 && diff < minDiffPx) {
            minDiffPx = diff;
            closestKf = kf;
          }
        }
      }

      if (closestKf !== null) {
        clampedMs = closestKf;
        snapped = true;
        hitBarrier = false;
      }

      const anchorX = ((clampedMs - clampedViewStartMs) / visibleDurationMs) * rect.width;

      setCutDragState((prev) => ({
        ...prev,
        currentTimeMs: clampedMs,
        isSnapped: snapped,
        isHitBarrier: hitBarrier,
        anchorX,
      }));
      return;
    }

    // 4. 普通时间轴拖拽游标 Seek
    if (isDraggingRef.current) {
      if (blankDownRef.current) {
        const dist = Math.hypot(e.clientX - blankDownRef.current.x, e.clientY - blankDownRef.current.y);
        if (dist > 5) {
          blankDownRef.current = null;
        }
      }
      const targetMs = getTimeFromMouseEvent(e);
      scrubTarget.current = targetMs;
      onScrub(targetMs);
    }
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (isDraggingRef.current) onSeek(e.type === 'mouseup' ? getTimeFromMouseEvent(e) : scrubTarget.current);
    // 1. 清除长按计时器
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }

    // 2. 如果正处于切点拖拽状态，提交移动
    if (cutDragStateRef.current.isDragging) {
      const { cutIndex, currentTimeMs, originalTimeMs } = cutDragStateRef.current;
      if (currentTimeMs !== originalTimeMs && onMoveCut) {
        onMoveCut(cutIndex, currentTimeMs);
        setSelectedCutMs(currentTimeMs);
      }
      setCutDragState({
        isDragging: false,
        cutIndex: -1,
        originalTimeMs: 0,
        currentTimeMs: 0,
        isSnapped: false,
        isHitBarrier: false,
        anchorX: 0,
      });
      dragStartRef.current = null;
      return;
    }

    // 3. 如果在切点上短按松开（< 300ms 且无位移）
    if (dragStartRef.current && canvasRef.current) {
      const { cutIndex, timeMs } = dragStartRef.current;
      const now = Date.now();
      const last = lastCutClickRef.current;
      const rect = canvasRef.current.getBoundingClientRect();

      if (last && last.cutIndex === cutIndex && now - last.time < 300) {
        // 快速双击：弹出就地时间码编辑输入气泡
        const anchorX = ((timeMs - clampedViewStartMs) / visibleDurationMs) * rect.width;
        setPopoverState({
          visible: true,
          cutIndex,
          cutMs: timeMs,
          anchorX,
          inputValue: formatTimecode(timeMs, true),
          errorMsg: undefined,
        });
        lastCutClickRef.current = null;
      } else {
        // 普通单击：选中切点并寻址
        setSelectedCutMs(timeMs);
        onSeek(timeMs);
        lastCutClickRef.current = { cutIndex, time: now };
      }
      dragStartRef.current = null;
      blankDownRef.current = null;
    } else if (blankDownRef.current && onDoubleClickBlank) {
      // 4. 空白区域短按松开（双击检测）
      const now = Date.now();
      const last = lastBlankClickRef.current;
      if (
        last &&
        now - last.time < 300 &&
        Math.hypot(blankDownRef.current.x - last.x, blankDownRef.current.y - last.y) <= 8
      ) {
        onDoubleClickBlank(blankDownRef.current.timeMs);
        lastBlankClickRef.current = null;
      } else {
        lastBlankClickRef.current = {
          time: now,
          x: blankDownRef.current.x,
          y: blankDownRef.current.y,
          timeMs: blankDownRef.current.timeMs,
        };
      }
      blankDownRef.current = null;
    }

    isDraggingRef.current = false;
    isPanningRef.current = false;
  };

  // 就地时间码输入气泡提交
  const handlePopoverSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!popoverState.visible || popoverState.cutIndex < 0) return;

    const parsed = parseTimecodeToMs(popoverState.inputValue);
    if (parsed === null) {
      setPopoverState((p) => ({ ...p, errorMsg: '时间格式无效，请输入 HH:MM:SS.mmm 或纯秒数' }));
      return;
    }

    const cutIdx = popoverState.cutIndex;
    const prevBound = cutIdx === 0 ? 0 : cuts[cutIdx - 1];
    const nextBound = cutIdx === cuts.length - 1 ? durationMs : cuts[cutIdx + 1];

    if (parsed < prevBound + 200 || parsed > nextBound - 200) {
      setPopoverState((p) => ({
        ...p,
        errorMsg: `时间必须在 ${formatTimecode(prevBound + 200)} 与 ${formatTimecode(nextBound - 200)} 之间 (至少 200ms 安全间距)`,
      }));
      return;
    }

    if (onMoveCut) {
      const success = onMoveCut(cutIdx, parsed);
      if (success) {
        setSelectedCutMs(parsed);
        onSeek(parsed);
        setPopoverState((p) => ({ ...p, visible: false }));
      } else {
        setPopoverState((p) => ({ ...p, errorMsg: '移动切点失败，请检查边界限制' }));
      }
    } else {
      setPopoverState((p) => ({ ...p, visible: false }));
    }
  };

  // 底部蓝线微型滚动条拖拽与点击跳转逻辑
  const scrollbarTrackRef = useRef<HTMLDivElement | null>(null);
  const isThumbDraggingRef = useRef(false);
  const thumbDragStartXRef = useRef(0);
  const thumbDragStartViewMsRef = useRef(0);

  const handleThumbMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    isThumbDraggingRef.current = true;
    thumbDragStartXRef.current = e.clientX;
    thumbDragStartViewMsRef.current = clampedViewStartMs;

    const onMouseMove = (moveEvent: MouseEvent) => {
      if (!isThumbDraggingRef.current || !scrollbarTrackRef.current) return;
      const trackRect = scrollbarTrackRef.current.getBoundingClientRect();
      const deltaPx = moveEvent.clientX - thumbDragStartXRef.current;
      const deltaMs = (deltaPx / trackRect.width) * durationMs;
      const nextStart = Math.max(0, Math.min(maxViewStartMs, thumbDragStartViewMsRef.current + deltaMs));
      setViewStartMs(nextStart);
    };

    const onMouseUp = () => {
      isThumbDraggingRef.current = false;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const handleTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (isThumbDraggingRef.current || !scrollbarTrackRef.current) return;
    const trackRect = scrollbarTrackRef.current.getBoundingClientRect();
    const clickX = e.clientX - trackRect.left;
    const clickRatio = Math.max(0, Math.min(1, clickX / trackRect.width));
    const targetCenterMs = clickRatio * durationMs;
    const nextStart = Math.max(0, Math.min(maxViewStartMs, targetCenterMs - visibleDurationMs / 2));
    setViewStartMs(nextStart);
  };

  // 鼠标滚轮缩放与水平平移
  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (e.ctrlKey) {
      // Ctrl + 滚轮：缩放
      if (e.deltaY < 0) {
        handleZoom(0.5);
      } else {
        handleZoom(-0.5);
      }
    } else {
      // 普通滚轮或触控板：水平平移时间轴视野
      if (zoom <= 1) return;
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      // 每次滚动平移可视窗口宽度的 7%
      const panStepMs = visibleDurationMs * 0.07 * (delta > 0 ? 1 : -1);
      setViewStartMs((prev) => Math.max(0, Math.min(maxViewStartMs, prev + panStepMs)));
    }
  };

  return (
    <div ref={timelineRootRef} className="timeline-shell w-full flex flex-col gap-1 px-3 py-1.5 rounded-xl bg-[#161b22]/90 border border-white/10 shadow-xl backdrop-blur-md">
      {/* 始终保持一行；宽时播放按钮居中，窄时按两侧实际内容让出空间。 */}
      <div className="timeline-toolbar relative grid items-center gap-2 px-1 min-h-[28px]" aria-label="时间轴控制区">
        {/* 时间码、大图切换与图例 */}
        <div className="col-start-1 row-start-1 justify-self-start flex items-center gap-2 shrink-0 z-0">
          <div className="flex items-center gap-1.5 font-mono text-xs text-zinc-300">
            <span className="text-white font-bold text-xs bg-black/50 px-1.5 py-0.5 rounded border border-white/10 shadow-inner">
              {formatTimecode(currentTimeMs)}
            </span>
            <span className="text-zinc-500">/</span>
            <span className="text-zinc-400 text-xs">{formatTimecode(durationMs)}</span>

            <button
              type="button" onClick={onToggleExpanded} disabled={!onToggleExpanded}
              aria-label={expanded ? '退出大图' : '大图模式'} aria-pressed={expanded}
              title={`${expanded ? '退出大图' : '大图模式'} (F)`}
              className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[11px] font-sans whitespace-nowrap text-zinc-300 hover:text-white bg-white/5 hover:bg-white/10 aria-pressed:bg-blue-500/20 aria-pressed:text-blue-300 disabled:opacity-40"
            >
              {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              <span className="timeline-control-label">{expanded ? '退出大图' : '大图模式'}</span>
            </button>
          </div>

          {/* 紧凑内联图例 (大屏完整展开，小屏微型色标自适应，彻底杜绝重叠) */}
          <div className="timeline-legend-full flex items-center gap-1.5 text-[10px] text-zinc-400 bg-black/40 border border-white/10 rounded-md px-1.5 py-0.5">
            <span className="flex items-center gap-0.5" title="I 帧关键帧 (安全吸附切点)">
              <span className="w-1.5 h-1.5 rounded-full bg-sky-400" />
              <span>关键帧</span>
            </span>
            <span className="flex items-center gap-0.5" title="导出保留正片">
              <span className="w-1.5 h-1.5 rounded-sm bg-emerald-500" />
              <span>保留</span>
            </span>
            <span className="flex items-center gap-0.5" title="导出丢弃切片">
              <span className="w-1.5 h-1.5 rounded-sm bg-rose-500" />
              <span>丢弃</span>
            </span>
            <span className="flex items-center gap-0.5" title="时间切点 (点选可按 Del 删除)">
              <span className="w-1.5 h-1.5 rounded-sm bg-amber-400" />
              <span>切点</span>
            </span>
          </div>

          <div
            className="timeline-legend-compact items-center gap-1 text-[10px] text-zinc-400 bg-black/40 border border-white/10 rounded-md px-1.5 py-0.5 cursor-help"
            title="图例说明: 蓝点=关键帧, 绿块=保留正片, 红块=丢弃切片, 黄块=时间切点"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-sky-400" />
            <span className="w-1.5 h-1.5 rounded-sm bg-emerald-500" />
            <span className="w-1.5 h-1.5 rounded-sm bg-rose-500" />
            <span className="w-1.5 h-1.5 rounded-sm bg-amber-400" />
            <span className="text-[9px] text-zinc-500 font-sans ml-0.5">图例</span>
          </div>
        </div>

        {/* 播放按钮独立成组，倍速和音量紧随其右侧。 */}
        <div className="timeline-playback relative justify-self-center flex items-center justify-center gap-1.5 shrink-0 z-10 pointer-events-auto">
          {playbackEnabled && onStepSeconds && (
            <button
              onClick={() => onStepSeconds(-1)}
              className="p-1 rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 transition-all active:scale-95"
              title="快退 1 秒 (Shift+左方向键)"
            >
              <Rewind className="w-3.5 h-3.5" />
            </button>
          )}

          {playbackEnabled && onStepFrame && (
            <button
              onClick={() => onStepFrame(-1)}
              className="p-1 rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 transition-all active:scale-95"
              title="上一帧 (左方向键)"
            >
              <StepBack className="w-3.5 h-3.5" />
            </button>
          )}

          {playbackEnabled && onTogglePlay && (
            <button
              onClick={onTogglePlay}
              className="w-7 h-7 rounded-lg bg-blue-600 hover:bg-blue-500 text-white flex items-center justify-center transition-all shadow-md shadow-blue-500/30 active:scale-95 mx-0.5"
              title={isPlaying ? '暂停 (空格)' : '播放 (空格)'}
            >
              {isPlaying ? <Pause className="w-3.5 h-3.5 fill-current" /> : <Play className="w-3.5 h-3.5 fill-current ml-0.5" />}
            </button>
          )}

          {playbackEnabled && onStepFrame && (
            <button
              onClick={() => onStepFrame(1)}
              className="p-1 rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 transition-all active:scale-95"
              title="下一帧 (右方向键)"
            >
              <StepForward className="w-3.5 h-3.5" />
            </button>
          )}

          {playbackEnabled && onStepSeconds && (
            <button
              onClick={() => onStepSeconds(1)}
              className="p-1 rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 transition-all active:scale-95"
              title="快进 1 秒 (Shift+右键)"
            >
              <FastForward className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="timeline-right flex items-center justify-between gap-2">
          <div className="timeline-playback-settings flex items-center gap-2 shrink-0">
          {playbackEnabled && onPlaybackRateChange && (
            <div role="group" aria-label="播放速度" title="播放倍速：仅改变播放速度" className="flex shrink-0 items-center bg-black/50 border border-white/10 rounded-lg p-0.5 text-[10px]">
              <span className="timeline-control-label px-1 text-zinc-400 whitespace-nowrap">倍速</span>
              <button
                onClick={() => onPlaybackRateChange(Math.max(0.5, playbackRate - 0.25))}
                disabled={playbackRate <= 0.5}
                className="p-1 rounded text-zinc-300 hover:bg-white/10 hover:text-white transition-all active:scale-95 disabled:opacity-20 disabled:cursor-not-allowed"
                aria-label="降低播放速度" title="降低播放速度（每次 0.25×，最低 0.5×）"
              >
                <Minus className="w-3 h-3" />
              </button>
              <span aria-label="当前播放倍速" className="w-8 text-center font-mono text-white font-bold select-none">{playbackRate}×</span>
              <button
                onClick={() => onPlaybackRateChange(Math.min(6, playbackRate + 0.25))}
                disabled={playbackRate >= 6}
                className="p-1 rounded text-zinc-300 hover:bg-white/10 hover:text-white transition-all active:scale-95 disabled:opacity-20 disabled:cursor-not-allowed"
                aria-label="提高播放速度" title="提高播放速度（每次 0.25×，最高 6×）"
              >
                <Plus className="w-3 h-3" />
              </button>
              <button
                onClick={() => onPlaybackRateChange(1)} disabled={playbackRate === 1}
                className="p-1 rounded transition-all ml-0.5 border-l border-white/10 text-zinc-300 hover:bg-white/10 hover:text-white active:scale-95 disabled:opacity-20 disabled:cursor-not-allowed"
                aria-label="重置播放速度" title="重置播放速度为 1×"
              >
                <RotateCcw className="w-3 h-3" />
              </button>
            </div>
          )}
          {playbackEnabled && onVolumeChange && onToggleMute && (
            <div role="group" aria-label="播放音量" onKeyDown={event => {
              if (event.key === ' ' || event.key === 'Enter' || (event.target instanceof HTMLInputElement && event.key.startsWith('Arrow'))) {
                event.stopPropagation();
              }
            }} className="timeline-volume flex shrink-0 items-center gap-1 bg-black/50 border border-white/10 rounded-lg p-0.5 text-[10px]">
              <button
                type="button"
                onClick={onToggleMute}
                aria-label={muted || volume === 0 ? '恢复声音' : '静音'}
                aria-pressed={muted || volume === 0}
                title={muted || volume === 0 ? '恢复声音' : '静音（保留音量数值）'}
                className={`p-1 rounded hover:bg-white/10 transition-colors ${muted || volume === 0 ? 'text-zinc-500' : 'text-zinc-300 hover:text-white'}`}
              >
                {muted || volume === 0 ? <VolumeX className="w-3.5 h-3.5" /> : volume < 50 ? <Volume1 className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
              </button>
              <input
                type="range" min="0" max="100" step="1" value={volume}
                aria-label="播放音量" aria-valuetext={`${volume}%${muted ? '（已静音）' : ''}`}
                title="播放音量：调到正数时恢复声音"
                onChange={event => onVolumeChange(Number(event.target.value))}
                onPointerUp={onVolumeCommit} onKeyUp={onVolumeCommit} onBlur={onVolumeCommit}
                className="timeline-volume-slider"
                style={{ '--volume-percent': `${volume}%`, '--volume-color': muted ? '#71717a' : '#60a5fa' } as React.CSSProperties}
              />
              <output aria-label="当前播放音量" className={`w-8 text-center font-mono tabular-nums select-none ${muted ? 'text-zinc-500' : 'text-white'}`}>{volume}%</output>
            </div>
          )}
          </div>

        {/* 右侧：缩放控制器与插入切点 */}
        <div className="timeline-actions justify-self-end flex items-center gap-2 shrink-0 z-0">
          {selectedCutMs !== null && onDeleteCut && (
            <button
              onClick={() => {
                onDeleteCut(selectedCutMs);
                setSelectedCutMs(null);
              }}
              className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 text-[10px] font-bold hover:bg-amber-500/30 transition-all flex items-center gap-1 active:scale-95"
              aria-label="删除选中切点"
              title={`删除选中切点 (${formatTimecode(selectedCutMs, false)})`}
            >
              <Trash2 className="w-3 h-3" />
              <span className="timeline-control-label whitespace-nowrap">删除切点</span>
            </button>
          )}

          {/* 恒定等宽缩放胶囊，重置按钮常驻防位移错位 */}
          <div role="group" aria-label="时间轴缩放" title="时间轴缩放：仅改变时间轴显示范围" className="flex items-center bg-black/50 border border-white/10 rounded-lg p-0.5 text-[10px]">
            <span className="timeline-control-label px-1 text-zinc-400 whitespace-nowrap">缩放</span>
            <button
              onClick={() => handleZoom(-0.5)}
              className="p-1 rounded hover:bg-white/10 text-zinc-300 hover:text-white transition-all active:scale-95"
              title="缩小时间轴 (Ctrl + 滚轮向下)"
            >
              <ZoomOut className="w-3 h-3" />
            </button>
            <span className="w-8 text-center font-mono text-white font-bold select-none">{zoom.toFixed(1)}x</span>
            <button
              onClick={() => handleZoom(0.5)}
              className="p-1 rounded hover:bg-white/10 text-zinc-300 hover:text-white transition-all active:scale-95"
              title="放大时间轴 (Ctrl + 滚轮向上)"
            >
              <ZoomIn className="w-3 h-3" />
            </button>
            <button
              onClick={resetZoom}
              disabled={zoom === 1}
              className={`p-1 rounded transition-all ml-0.5 border-l border-white/10 ${
                zoom === 1
                  ? 'opacity-20 text-zinc-600 cursor-not-allowed pointer-events-none'
                  : 'hover:bg-white/10 text-zinc-300 hover:text-white cursor-pointer active:scale-95'
              }`}
              title={zoom === 1 ? '已处于 1:1 全片视窗' : '还原 1:1 全片视窗'}
            >
              <RotateCcw className="w-3 h-3" />
            </button>
          </div>

          {onInsertCut && (
            <button
              onClick={onInsertCut}
              className="px-3 py-1 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white text-xs font-bold flex items-center gap-1.5 shadow-md shadow-blue-500/25 transition-all active:scale-95 border border-blue-400/30"
              title="在当前游标处插入切点 (快捷键 C)"
            >
              <Scissors className="w-3 h-3" />
              <span>插入切点</span>
              <kbd className="bg-black/30 border border-white/20 px-1 py-0.2 rounded text-[10px] text-blue-200">C</kbd>
            </button>
          )}
        </div>
        </div>
      </div>

      {/* ── Canvas 时间轴主轨道与悬浮小窗外层包装 ── */}
      <div ref={trackWrapperRef} className="relative w-full">
        <div
          className={`relative w-full h-[64px] rounded-xl overflow-hidden border border-white/10 select-none transition-colors ${
            cutDragState.isDragging ? 'cursor-grabbing' : hoveredCut !== null ? 'cursor-grab' : 'cursor-crosshair'
          }`}
        >
          <canvas
            ref={canvasRef}
            tabIndex={0}
            aria-label="剪辑时间轴，选中切点后可按 Delete 删除"
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={event => { setHoveredCut(null); handleMouseUp(event); }}
            onWheel={handleWheel}
            onContextMenu={(e) => e.preventDefault()}
            className="w-full h-full block"
          />

          {/* 缩放状态下底部微型视窗位置可拖拽滚动条 */}
          {zoom > 1 && (
            <div
              ref={scrollbarTrackRef}
              onClick={handleTrackClick}
              className="absolute bottom-0 left-0 right-0 h-2 bg-black/60 hover:bg-black/80 transition-colors z-20 cursor-pointer select-none"
              title="点击或拖拽平移视窗"
            >
              <div
                onMouseDown={handleThumbMouseDown}
                className="h-full bg-blue-500 hover:bg-blue-400 active:bg-blue-300 rounded-full cursor-grab active:cursor-grabbing shadow-sm transition-[background-color]"
                style={{
                  marginLeft: `${Math.min(99, Math.max(0, (clampedViewStartMs / durationMs) * 100))}%`,
                  width: `${Math.min(100, Math.max(1, (visibleDurationMs / durationMs) * 100))}%`,
                }}
              />
            </div>
          )}
        </div>

        {hoveredCut !== null && !popoverState.visible && !cutDragState.isDragging && (
          <div role="tooltip" className="pointer-events-none absolute bottom-full mb-1 z-30 flex items-center gap-2 -translate-x-1/2 whitespace-nowrap rounded-lg border border-amber-300/30 bg-zinc-950 px-3 py-1.5 shadow-lg text-xs text-zinc-100"
            style={{ left: Math.max(138, Math.min(trackWidth - 138, (hoveredCut - clampedViewStartMs) / visibleDurationMs * trackWidth)) }}>
            <span className="font-mono text-amber-300">{formatTimecode(hoveredCut, true)}</span>
            长按拖动 · 双击改时间
          </div>
        )}
        {/* 悬浮微型画格小窗预览 (Scrub Thumbnail Preview) */}
        <TimelineThumbnailPreview
          videoPath={videoPath}
          timeOriginMs={timeOriginMs}
          targetMs={cutDragState.currentTimeMs}
          anchorX={cutDragState.anchorX}
          containerWidth={trackWidth}
          visible={cutDragState.isDragging}
          isSnapped={cutDragState.isSnapped}
          isHitBarrier={cutDragState.isHitBarrier}
        />

        {/* 双击切点弹出的就地时间码编辑气泡 (In-place Popover) */}
        {popoverState.visible && (
          <div
            className="absolute bottom-full mb-3 z-50 bg-[#0c0e14]/95 border border-blue-500/50 rounded-xl p-2.5 shadow-2xl backdrop-blur-md flex flex-col gap-2 min-w-[220px] animate-in fade-in zoom-in-95"
            style={{
              left: `${Math.max(8, Math.min(trackWidth - 230, popoverState.anchorX - 110))}px`,
            }}
          >
            <div className="flex items-center justify-between text-xs text-zinc-300 font-medium">
              <span className="flex items-center gap-1">
                <Scissors className="w-3 h-3 text-blue-400" />
                <span>切点 #{popoverState.cutIndex + 1} 时间</span>
              </span>
              <button
                type="button"
                onClick={() => setPopoverState((p) => ({ ...p, visible: false }))}
                className="text-zinc-500 hover:text-white text-xs px-1"
                title="关闭 (Esc)"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handlePopoverSubmit} className="flex flex-col gap-1.5">
              <input
                ref={popoverInputRef}
                type="text"
                value={popoverState.inputValue}
                onChange={(e) =>
                  setPopoverState((p) => ({ ...p, inputValue: e.target.value, errorMsg: undefined }))
                }
                placeholder="00:00:00.000 或秒数"
                className="w-full bg-black/70 border border-white/20 rounded-lg px-2.5 py-1 font-mono text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-blue-400 focus:ring-1 focus:ring-blue-400"
              />
              {popoverState.errorMsg && (
                <div className="text-[10px] text-rose-400 leading-tight">
                  {popoverState.errorMsg}
                </div>
              )}
              <div className="flex items-center justify-end gap-1.5 text-[11px] mt-0.5">
                <button
                  type="button"
                  onClick={() => setPopoverState((p) => ({ ...p, visible: false }))}
                  className="px-2 py-0.5 rounded text-zinc-400 hover:text-white transition-colors"
                >
                  取消 (Esc)
                </button>
                <button
                  type="submit"
                  className="px-2.5 py-0.5 rounded bg-blue-600 hover:bg-blue-500 text-white font-medium shadow-sm transition-colors active:scale-95"
                >
                  确定 (Enter)
                </button>
              </div>
            </form>

            {/* 指向切点的小三角箭头 */}
            <div
              className="w-0 h-0 border-x-4 border-x-transparent border-t-4 border-t-[#0c0e14] absolute top-full"
              style={{
                left: `${Math.max(12, Math.min(208, popoverState.anchorX - Math.max(8, Math.min(trackWidth - 230, popoverState.anchorX - 110))))}px`,
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
});
