import { useRef, useEffect, useLayoutEffect, useState, forwardRef, useImperativeHandle } from 'react';
import { useStreamPlayback } from '../media/useStreamPlayback';
import { DEFAULT_APP_CONFIG, type MediaMetadata } from '../../shared/types';

export interface VideoPlayerRef {
  scrubTo: (timeMs: number) => void;
  seekTo: (timeMs: number) => void; play: () => void; pause: () => void; togglePlay: () => void;
  stepFrame: (deltaFrames: number) => void; stepSeconds: (seconds: number) => void;
  getCurrentTimeMs: () => number; getIsPlaying: () => boolean; isNavigating: () => boolean;
}
interface VideoPlayerProps {
  savedSeekIndex?: MediaMetadata['previewSeekIndex'];
  onStreamOpenSettled?: () => void;
  playbackRate?: number;
  volume?: number;
  muted?: boolean;
  timeOriginMs?: number;
  videoPath: string; durationMs: number; fps?: number; isActive?: boolean; shortcutsEnabled?: boolean;
  videoWidth?: number; videoHeight?: number; displayAspectRatio?: number; children?: React.ReactNode;
  onTimeUpdate: (timeMs: number) => void; onPlayStateChange?: (playing: boolean) => void; onInsertCut?: () => void;
  aspectRatioMode?: 'auto' | '16:9' | '1:1'; auditionRange?: { startMs: number; endMs: number } | null; onAuditionEnd?: () => void;
}
export { formatTimecode, parseTimecodeToMs } from '../../shared/timeUtils';

export const VideoPlayer = forwardRef<VideoPlayerRef, VideoPlayerProps>(({
  videoPath, savedSeekIndex, durationMs, fps = 30, timeOriginMs = 0, playbackRate = 1, volume = DEFAULT_APP_CONFIG.playbackVolume, muted = true, isActive = true, shortcutsEnabled = true, videoWidth, videoHeight, displayAspectRatio, children, onTimeUpdate, onPlayStateChange, onInsertCut, aspectRatioMode = 'auto', auditionRange, onAuditionEnd, onStreamOpenSettled,
}, ref) => {
  const videoRef = useRef<HTMLVideoElement | null>(null), position = useRef(0), navigationEpoch = useRef(0), navigation = useRef(Promise.resolve());
  const presented = useRef<{ ms: number; at: number } | null>(null), navigating = useRef(false), wantsPlayback = useRef(false), callbacks = useRef({ onTimeUpdate, auditionRange, onAuditionEnd });
  type SeekIndex = NonNullable<Awaited<ReturnType<NonNullable<Window['electronAPI']>['prepareSeekIndex']>>>;
  const indexJob = useRef<Promise<SeekIndex | null> | null>(null);
  const activeIndex = useRef<SeekIndex | null>(null);
  const scrub = useRef<{ target: number; last: number; running: boolean } | null>(null);
  // 点击位置和刚显示的帧是两件事。暂停连按步进时持续从最后一次意图累加。
  const requestedMs = useRef<number | null>(null);
  type SeekRequest = { target: number; finish: (ok: boolean) => void };
  const clickQueue = useRef<{ latest: SeekRequest } | null>(null);
  const discardClicks = () => {
    clickQueue.current?.latest.finish(false);
    if (clickQueue.current) navigationEpoch.current++;
    clickQueue.current = null;
    requestedMs.current = null;
  };
  const unconfirmed = useRef(false);
  callbacks.current = { onTimeUpdate, auditionRange, onAuditionEnd };
  const viewport = useRef<HTMLDivElement | null>(null);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = viewport.current; if (!element) return;
    const observer = new ResizeObserver(() => setBounds({ width: element.clientWidth, height: element.clientHeight }));
    observer.observe(element); return () => observer.disconnect();
  }, []);
  const ratio = displayAspectRatio || (videoWidth && videoHeight ? videoWidth / videoHeight : 16 / 9);
  const canvasRatio = aspectRatioMode === '16:9' ? 16 / 9 : aspectRatioMode === '1:1' ? 1 : bounds.width / Math.max(1, bounds.height) || ratio;
  const canvasWidth = Math.min(bounds.width, bounds.height * canvasRatio);
  const contentWidth = Math.min(canvasWidth, canvasWidth / canvasRatio * ratio);
  const [preview, setPreview] = useState<{ source: string; path: string; offset: number } | null>(null);
  const [error, setError] = useState(''), [progress, setProgress] = useState<number | null>(null);
  const [navigationError, setNavigationError] = useState('');
  const request = useRef<string | null>(null), sourceEpoch = useRef(0);
  const currentPreview = preview?.source === videoPath ? preview : null;
  const streamAnnouncedAt = useRef(0);
  const finishedAudition = useRef<typeof auditionRange>(null);
  const playbackPath = currentPreview?.path || videoPath, offset = currentPreview?.offset ?? timeOriginMs;
  const initialIndex = currentPreview ? undefined : savedSeekIndex;
  useLayoutEffect(() => {
    discardClicks();
    indexJob.current = null; activeIndex.current = initialIndex ?? null;
    scrub.current = null; presented.current = null; unconfirmed.current = false;
  }, [playbackPath, initialIndex]);
  const stream = useStreamPlayback(videoRef, videoPath, isActive, {
    openSettled: onStreamOpenSettled,
    current: () => position.current,
    busy: value => { navigating.current = value; },
    error: message => { wantsPlayback.current = false; setError(message); },
    time: ms => {
      position.current = ms;
      if (!videoRef.current?.paused && !navigating.current) requestedMs.current = null;
      const now = performance.now();
      if (videoRef.current?.paused || now - streamAnnouncedAt.current >= 100) { callbacks.current.onTimeUpdate(ms); streamAnnouncedAt.current = now; }
      const audition = callbacks.current.auditionRange;
      if (audition && audition !== finishedAudition.current && ms >= audition.endMs) {
        finishedAudition.current = audition;
        wantsPlayback.current = false; stream.controller.current?.pause(); callbacks.current.onAuditionEnd?.();
        // 主线程繁忙时画面回调可能跳帧；试听停下后仍要回到准确终点。
        if (ms > audition.endMs + 0.5) void seek(audition.endMs);
      }
    },
  });
  const applyPlaybackRate = () => {
    const video = videoRef.current;
    if (video) { video.defaultPlaybackRate = playbackRate; video.playbackRate = playbackRate; video.preservesPitch = true; }
  };
  useEffect(applyPlaybackRate, [playbackRate, playbackPath]);
  const applyAudio = () => {
    const video = videoRef.current;
    if (video) { video.volume = volume / 100; video.muted = muted; }
  };
  useLayoutEffect(applyAudio, [volume, muted, playbackPath]);
  useEffect(() => {
    const video = videoRef.current; if (!video || stream.route !== 'native') return;
    let id = 0, stopped = false, announcedAt = 0;
    const frame = (at: number, data: VideoFrameCallbackMetadata) => {
      if (stopped) return;
      presented.current = { ms: data.mediaTime * 1000, at };
      if (!navigating.current && !unconfirmed.current && !clickQueue.current) {
        position.current = Math.max(0, data.mediaTime * 1000 - offset);
        if (!video.paused) requestedMs.current = null;
        if (video.paused || at - announcedAt >= 100) { callbacks.current.onTimeUpdate(position.current); announcedAt = at; }
        const audition = callbacks.current.auditionRange;
        if (audition && position.current >= audition.endMs) { wantsPlayback.current = false; video.pause(); callbacks.current.onAuditionEnd?.(); }
      }
      id = video.requestVideoFrameCallback(frame);
    };
    id = video.requestVideoFrameCallback(frame);
    return () => { stopped = true; video.cancelVideoFrameCallback(id); };
  }, [playbackPath, offset, stream.route]);
  const current = () => position.current;
  const seekConfirmed = async (ms: number, epoch: number, expected?: number): Promise<boolean> => {
    const video = videoRef.current; if (!video) return false;
    const target = Math.max(0, Math.min(durationMs, ms));
    const valid = () => epoch === navigationEpoch.current && video === videoRef.current;
    navigating.current = true;
    unconfirmed.current = true;
    try {
      while (valid()) {
        const start = performance.now();
        if (video.readyState < 1) {
          while (valid() && video.readyState < 1) {
            if (video.error || performance.now() - start > 5000) throw new Error('无法读取定位所需的视频信息');
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          if (!valid()) return false;
        }
        const previous = presented.current;
        const sameFrame = previous && !video.seeking && (Math.abs(previous.ms - offset - (expected ?? target)) < 0.01 ||
          Math.abs(video.currentTime * 1000 - offset - target) < 0.01);
        if (!sameFrame) video.currentTime = Math.max(0, (target + offset + 0.001) / 1000);
        while (valid()) {
          const shown = presented.current;
          if (!video.seeking && shown && (sameFrame || shown !== previous)) {
            const time = Math.max(0, shown.ms - offset);
            const difference = target - time;
            let matches = expected !== undefined ? Math.abs(time - expected) < 0.01 : difference >= -0.01;
            // 音轨先起播时，片头可能还没有视频帧，允许此处显示真正的首帧。
            if (!matches && expected === undefined && target === 0 && window.electronAPI) {
              matches = Math.abs(await window.electronAPI.adjacentFrame(videoPath, time, -1) - time) < 0.01;
              if (!valid()) return false;
            }
            // 长展示帧和片尾可能离目标较远，按下一帧的真实时间确认，不用平均帧率猜帧号。
            if (matches && window.electronAPI && expected === undefined && difference > Math.max(60, 1500 / fps)) {
              const next = await window.electronAPI.adjacentFrame(videoPath, time, 1);
              if (!valid()) return false;
              matches = next === time || next > target;
            }
            if (matches) {
              position.current = time; unconfirmed.current = false;
              callbacks.current.onTimeUpdate(time); return true;
            }
            // seeked 可能先于新画面抵达。给对应的画面回调一个机会，避免把前一次点击的画面报错。
            if (performance.now() - start < 100) { await new Promise(resolve => setTimeout(resolve, 10)); continue; }
            if (activeIndex.current || !window.electronAPI || !/\.mp4$/i.test(playbackPath)) throw new Error('显示画面与定位不符，请重新定位');
            indexJob.current ??= window.electronAPI.prepareSeekIndex(playbackPath).catch(reason => {
              if (valid()) indexJob.current = null;
              throw reason;
            });
            const index = await indexJob.current;
            if (!valid()) return false;
            if (!index) throw new Error('当前画面无法确认，请重新定位');
            activeIndex.current = index;
            presented.current = null;
            video.src = 'media://video?path=' + encodeURIComponent(playbackPath) + '&seekIndex=' + encodeURIComponent(index.identity);
            break;
          }
          if (performance.now() - start > 5000) throw new Error('定位超时，尚未确认目标画面，请重试');
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      return false;
    } finally { if (valid()) navigating.current = false; }
  };
  const seek = (ms: number) => {
    scrub.current = null;
    const target = Math.max(0, Math.min(durationMs, ms));
    requestedMs.current = target;
    if (stream.route !== 'native') {
      const epoch = ++navigationEpoch.current;
      setNavigationError('');
      return stream.controller.current?.seek(target).catch(error => { if (navigationEpoch.current === epoch) { wantsPlayback.current = false; setNavigationError(String(error)); } return false; }) ?? Promise.resolve(false);
    }
    setNavigationError(''); videoRef.current?.pause();
    return new Promise<boolean>(finish => {
      const request = { target, finish };
      if (clickQueue.current) {
        clickQueue.current.latest.finish(false);
        clickQueue.current.latest = request;
        return;
      }
      const queue = clickQueue.current = { latest: request };
      const epoch = ++navigationEpoch.current;
      void (async () => {
        while (clickQueue.current === queue) {
          const next = queue.latest;
          let ok = false;
          try { ok = await seekConfirmed(next.target, epoch); }
          catch (error) {
            if (epoch === navigationEpoch.current && queue.latest === next) setNavigationError(String(error));
          }
          if (clickQueue.current !== queue) return;
          if (queue.latest !== next) continue;
          clickQueue.current = null;
          if (ok && wantsPlayback.current) void videoRef.current?.play().catch(error => setError(String(error)));
          next.finish(ok);
        }
      })();
    });
  };
  const scrubTo = (ms: number) => {
    if (stream.route !== 'native') { void seek(ms); return; }
    discardClicks();
    videoRef.current?.pause();
    const drag = scrub.current ??= { target: ms, last: position.current, running: false };
    drag.target = ms;
    if (drag.running) return;
    drag.running = true;
    const epoch = ++navigationEpoch.current;
    setNavigationError('');
    void (async () => {
      do {
        const requested = drag.target, distance = Math.abs(requested - drag.last);
        drag.last = requested;
        let target = requested;
        const anchors = activeIndex.current?.anchors;
        if (anchors && distance > 1500) {
          let low = 0, high = anchors.length - 1;
          while (low < high) { const mid = (low + high) >>> 1; if (anchors[mid] < requested) low = mid + 1; else high = mid; }
          const right = anchors[low], left = anchors[Math.max(0, low - 1)];
          const nearest = Math.abs(requested - left) < Math.abs(requested - right) ? left : right;
          if (Math.abs(nearest - requested) < distance) target = nearest;
        }
        await seekConfirmed(target, epoch);
        if (requested === drag.target) break;
      } while (scrub.current === drag && epoch === navigationEpoch.current);
    })().catch(reason => { if (epoch === navigationEpoch.current) setNavigationError(String(reason)); })
      .finally(() => { drag.running = false; });
  };
  const play = () => { if (isActive && !error) { wantsPlayback.current = true; if (stream.route !== 'native') { stream.controller.current?.play(); return; } if (navigating.current || unconfirmed.current) return; navigationEpoch.current++; void videoRef.current?.play().catch(error => setError(`播放失败：${error.message}`)); } };
  const pause = () => { wantsPlayback.current = false; stream.controller.current?.pause(); videoRef.current?.pause(); };
  const togglePlay = () => { if (wantsPlayback.current) pause(); else play(); };
  const stepSeconds = (seconds: number) => { if (isActive) void seek((requestedMs.current ?? current()) + seconds * 1000); };
  const stepFrame = (delta: number) => {
    if (!isActive) return;
    discardClicks(); scrub.current = null;
    pause(); setNavigationError(''); navigating.current = true;
    const epoch = navigationEpoch.current;
    navigation.current = navigation.current.then(async () => {
      for (let i = 0; i < Math.min(60, Math.abs(delta)); i++) {
        if (navigationEpoch.current !== epoch) return;
        navigating.current = true;
        const time = current();
        if (stream.route !== 'native') {
          if (!await stream.controller.current?.seek(time, delta < 0 ? -1 : 1)) return;
          continue;
        }
        const next = window.electronAPI?.adjacentFrame ? await window.electronAPI.adjacentFrame(videoPath, time, delta < 0 ? -1 : 1) : time + Math.sign(delta) * 1000 / fps;
        if (navigationEpoch.current !== epoch) return;
        const following = window.electronAPI?.adjacentFrame ? await window.electronAPI.adjacentFrame(videoPath, next, 1) : next + 1000 / fps;
        if (navigationEpoch.current !== epoch) return;
        // 定位到展示区间内部，避开浏览器在 VFR/B 帧边界的舍入；确认后仍保存原始帧时间。
        if (!await seekConfirmed(next + Math.max(0, following - next) / 2, epoch, next)) return;
      }
    }).catch(error => { if (navigationEpoch.current === epoch) setNavigationError(`逐帧定位失败：${String(error)}`); }).finally(() => { if (navigationEpoch.current === epoch) { navigating.current = false; if (wantsPlayback.current) play(); } });
  };
  const cancelPreview = () => {
    if (request.current) void window.electronAPI?.cancelPlayback(request.current).catch(() => {});
    request.current = null; setProgress(null);
  };
  const previewLease = useRef<string | null>(null);
  const releasePreview = () => {
    if (previewLease.current) void window.electronAPI?.releasePlayback(previewLease.current).catch(() => {});
    previewLease.current = null;
  };
  const preparePreview = async () => {
    if (!window.electronAPI || request.current || !isActive || stream.route !== 'native') return;
    const epoch = sourceEpoch.current, id = crypto.randomUUID();
    request.current = id; setProgress(0); pause();
    try {
      const result = await window.electronAPI.preparePlayback(videoPath, true, id);
      if (sourceEpoch.current !== epoch || request.current !== id) { void window.electronAPI.releasePlayback(id); return; }
      if (result.path) { releasePreview(); previewLease.current = id; position.current = current(); setPreview({ source: videoPath, path: result.path, offset: result.timeOffsetMs || 0 }); setError(''); }
      else setError('此素材需要生成兼容预览后播放，处理时间取决于视频长度。剪辑仍使用原片。');
    } catch (error) { if (sourceEpoch.current === epoch && request.current === id) setError(`生成兼容预览失败：${String(error)}`); }
    finally { if (request.current === id) { request.current = null; setProgress(null); } }
  };
  useEffect(() => {
    sourceEpoch.current++; navigationEpoch.current++; position.current = 0; presented.current = null; navigating.current = true;
    wantsPlayback.current = false; setNavigationError(''); setPreview(null); setError(''); onPlayStateChange?.(false); cancelPreview();
    return () => { discardClicks(); sourceEpoch.current++; navigationEpoch.current++; navigating.current = false; cancelPreview(); releasePreview(); };
  }, [videoPath]);
  useEffect(() => { if (!isActive) { pause(); discardClicks(); scrub.current = null; navigationEpoch.current++; navigating.current = false; cancelPreview(); } }, [isActive]);
  useEffect(() => window.electronAPI?.onPreviewProgress(event => { if (request.current === event.requestId) setProgress(event.percent); }), []);
  useImperativeHandle(ref, () => ({ seekTo: seek, scrubTo, play, pause, togglePlay, stepFrame, stepSeconds, getCurrentTimeMs: current, getIsPlaying: () => Boolean(videoRef.current && !videoRef.current.paused), isNavigating: () => navigating.current || !!clickQueue.current || !!scrub.current || unconfirmed.current }));
  useEffect(() => { if (auditionRange && isActive) { void seek(auditionRange.startMs).then(ok => { if (ok) play(); }); } }, [auditionRange, isActive]);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (!isActive || !shortcutsEnabled || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return;
      if (event.code === 'Space') { event.preventDefault(); togglePlay(); }
      else if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') { event.preventDefault(); const direction = event.code === 'ArrowLeft' ? -1 : 1; if (event.shiftKey) stepSeconds(direction); else stepFrame(direction); }
      else if (event.code === 'KeyC') { event.preventDefault(); onInsertCut?.(); }
    };
    window.addEventListener('keydown', handle); return () => window.removeEventListener('keydown', handle);
  });
  const source = stream.route === 'native' ? (/^(https?:|media:)/.test(playbackPath) ? playbackPath : `media://video?path=${encodeURIComponent(playbackPath)}` + (initialIndex ? '&seekIndex=' + encodeURIComponent(initialIndex.identity) : '')) : undefined;
  return <div className="w-full flex-1 min-h-0 flex flex-col rounded-2xl overflow-hidden bg-[#161b22]/90 border border-white/10 shadow-2xl">
    <div ref={viewport} className="relative flex-1 min-h-0 w-full bg-black/95 flex items-center justify-center overflow-hidden select-none">
      <div
        style={{ width: contentWidth, height: contentWidth / ratio }}
        className="relative flex-none flex items-center justify-center max-h-full max-w-full"
      >
        <video ref={videoRef} src={source} muted={muted} onLoadedMetadata={() => { applyPlaybackRate(); applyAudio(); if (stream.route === 'native' && (!activeIndex.current || activeIndex.current === initialIndex) && !clickQueue.current) void seek(position.current); }} onPlay={() => onPlayStateChange?.(true)} onPause={() => onPlayStateChange?.(false)} onEnded={() => { wantsPlayback.current = false; stream.controller.current?.pause(); }} onClick={togglePlay} onError={() => {
          if (stream.route !== 'native') return;
          discardClicks(); navigationEpoch.current++; pause(); navigating.current = false; presented.current = null;
          setNavigationError(''); setError('当前素材播放失败，请重试播放或手动生成兼容预览。');
          onPlayStateChange?.(false);
        }} className="w-full h-full object-contain cursor-pointer" />
        {children}
      </div>
      {(error || progress !== null) && <div className="absolute inset-0 flex items-center justify-center bg-black/85 p-6"><div className="max-w-lg text-center text-sm text-zinc-200 space-y-3">
        <p className="break-words">{progress !== null ? `正在生成播放预览 ${Math.round(progress)}%` : error}</p>
        {progress === null && stream.route === 'native' && <p className="text-zinc-400">兼容预览会重新编码整部视频，耗时取决于视频长度；导出仍使用原片。</p>}
        {progress !== null ? <button onClick={cancelPreview} className="px-3 py-2 rounded-lg bg-white/10">取消生成</button> : <div className="flex justify-center gap-3"><button onClick={() => { setError(''); if (stream.route === 'native') videoRef.current?.load(); else stream.retry(); }} className="px-3 py-2 rounded-lg bg-white/10">重试播放</button>{stream.route === 'native' && <button onClick={() => void preparePreview()} className="px-3 py-2 rounded-lg bg-blue-600">生成兼容预览</button>}</div>}
      </div></div>}
      {currentPreview && !error && progress === null && <span className="absolute bottom-2 left-3 text-[10px] text-zinc-400 bg-black/60 px-2 py-1 rounded">兼容预览 · 导出使用原片</span>}
      {navigationError && <span role="status" className="absolute bottom-2 left-3 text-xs text-amber-200 bg-black/80 px-2 py-1 rounded">{navigationError}</span>}
      {stream.status && !error && !navigationError && <span role="status" className="absolute bottom-2 left-3 text-xs text-zinc-200 bg-black/80 px-2 py-1 rounded">{stream.status}</span>}
    </div>
  </div>;
});
