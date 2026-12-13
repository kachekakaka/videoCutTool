import { app, BrowserWindow, ipcMain, dialog, protocol, shell, Menu, nativeTheme, IpcMainInvokeEvent } from 'electron';
import path from 'path';
import fs from 'fs';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { randomUUID } from 'node:crypto';
import { ConfigService, DamagedConfig, RecoveryCanceled } from '../src/main/services/ConfigService';
import type { RecoveryChoice, StartupState } from '../src/shared/types';
import { KeyframeProber } from '../src/main/services/KeyframeProber';
import { MediaCuttingEngine } from '../src/main/services/MediaCuttingEngine';
import { PlanManager } from '../src/main/services/PlanManager';
import { batchLimit, planActions, type PlanBatchRequest } from '../src/shared/planBatch';
import { BatchCompressionService } from '../src/main/services/BatchCompressionService';
import { CompressionPreviewService } from '../src/main/services/CompressionPreviewService';
import { PlaybackPreviewService } from '../src/main/services/PlaybackPreviewService';
import { StreamPlaybackSessionService } from '../src/main/services/StreamPlaybackSessionService';
import { CacheMaintenanceService, externalTemporaryDirectory as getExternalTmpDir } from '../src/main/services/CacheMaintenanceService';
import { MediaLimiter, stopMediaProcesses, clearProbeCache, resolveTool, abortError, fileIdentityAsync, probeFile } from '../src/main/services/MediaTools';
import { previewExtraBytes, readMp4SeekRange, type Mp4SeekOverlay } from '../src/main/services/Mp4Index';
import { Mp4PreviewRequests } from '../src/main/services/Mp4PreviewRequests';
import { readSavedSeekIndex, writeSavedSeekIndex } from '../src/main/services/Mp4SeekCache';
import { buildSeekOverlay } from './screenMp4';
import { inspectRepairSource, repairToMp4 } from '../src/main/services/TimelineRepairService';
import { ProcessingRuntime } from '../src/main/services/ProcessingRuntime';
import { TimelineRepairProgress, TimelineRepairResult } from '../src/shared/timelineRepair';
import { FileAccessRegistry, localPath, requestId, textValue, validateCompress, validateConfigPatch, validateDesktopRecord as validateRecord } from '../src/main/services/IpcSecurity';
import { AppConfig, PlanRecord, CompressConfig, CompressionSaveRequest, SelectedVideo } from '../src/shared/types';

// 全局彻底移除应用菜单，防止 Windows 下用户按 Alt 键唤出原生菜单栏
Menu.setApplicationMenu(null);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 注册流媒体自定义协议特权
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
    },
  },
]);

// 避免 Windows 下 Electron 默认 GPUCache / ShaderDiskCache 目录被锁导致拒绝访问与控制台红字报警
app.commandLine.appendSwitch('disable-gpu-cache');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.commandLine.appendSwitch('disable-http-cache');
app.enableSandbox();

// 强制原生深色沉浸主题
nativeTheme.themeSource = 'dark';

// 探测基准物理宿主目录（若直接运行了 app/VideoCutTool.exe，自适应向上退回至便携根目录）
const rawHostDir = process.env.VCT_WORKSPACE_DIR || process.env.PORTABLE_EXECUTABLE_DIR || (app.isPackaged ? path.dirname(app.getPath('exe')) : process.cwd());
const hostDir = path.basename(rawHostDir).toLowerCase() === 'app' ? path.dirname(rawHostDir) : rawHostDir;

// 严格遵守绿色便携隔离规范：必须在 requestSingleInstanceLock 之前重定向 userData，彻底杜绝 APPDATA 污染与锁竞争
try {
  const { dev, ino } = fs.statSync(hostDir, { bigint: true });
  const externalUserData = path.resolve(getExternalTmpDir(hostDir), 'electron_userdata', `${dev}-${ino}`);
  if (!fs.existsSync(externalUserData)) {
    fs.mkdirSync(externalUserData, { recursive: true });
  }
  app.setPath('userData', externalUserData);
  app.setPath('sessionData', externalUserData);
} catch (e) {
  console.warn('重定向 userData 目录异常:', e);
}

// 单实例互斥锁：在设置好便携数据目录后激活
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

// 服务实例生命周期持有者
let configService: ConfigService;
let prober: KeyframeProber;
let cuttingEngine: MediaCuttingEngine;
let planManager: PlanManager;
let batchCompression: BatchCompressionService;
let previewService: CompressionPreviewService;
let playbackService: PlaybackPreviewService;
let streamPlayback: StreamPlaybackSessionService;
let maintenance: CacheMaintenanceService;
let runtime: ProcessingRuntime | undefined;
let releaseDataDirectory: (() => Promise<void>) | undefined;
let maintenanceStartup: Promise<void> | undefined;

let mainWindow: BrowserWindow | null = null;
let startupState: StartupState = { status: 'starting' };
let answerRecovery: ((choice: RecoveryChoice) => void) | undefined;
function setStartupState(state: StartupState) {
  startupState = state;
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() && !mainWindow.webContents.isCrashed()) {
    mainWindow.webContents.send('startup:changed', state);
  }
}
const files = new FileAccessRegistry();
const scanRequests = new Map<string, { controller: AbortController; promise: Promise<unknown> }>();
const repairRequests = new Map<string, { owner: number; controller: AbortController; promise: Promise<TimelineRepairResult> }>();
const repairConfirmations = new Map<string, (approved: boolean) => void>();
const canceledRequests = new Set<string>();
function markCanceled(key: string) { canceledRequests.add(key); if (canceledRequests.size > 256) canceledRequests.delete(canceledRequests.values().next().value!); }
function checkCanceled(key: string) { if (canceledRequests.delete(key)) throw new Error('操作已取消'); }
let configChanges: Promise<unknown> = Promise.resolve();
const ipcActive = new Map<string, number>();
const ipcWrites = new Set<Promise<unknown>>();
const windowPages = new WeakMap<IpcMainInvokeEvent['sender'], { generation: number; acceptingPreviews: boolean }>();
function isTrustedPage(value: string) {
  if (!value) return false;
  const url = new URL(value);
  return process.env.VITE_DEV_SERVER_URL
    ? url.origin === new URL(process.env.VITE_DEV_SERVER_URL).origin
    : url.protocol === 'file:' && path.resolve(fileURLToPath(url)) === path.resolve(__dirname, '../dist/index.html');
}
interface PreviewContext {
  key(id: string): string;
  isCurrent(): boolean;
  check(): void;
}
function previewContext(event: IpcMainInvokeEvent, generation: number): PreviewContext {
  const prefix = `${event.sender.id}:${generation}:`;
  const isCurrent = () => {
    const page = windowPages.get(event.sender);
    if (quitting || !page?.acceptingPreviews || page.generation !== generation || event.sender.isDestroyed() || event.sender.isCrashed()) return false;
    const frame = event.senderFrame;
    return Boolean(frame && !frame.isDestroyed() && frame === event.sender.mainFrame);
  };
  return { key: id => `${prefix}${id}`, isCurrent, check: () => { if (!isCurrent()) throw abortError(); } };
}
function handle(channel: string, work: (event: IpcMainInvokeEvent, ...args: any[]) => any, preview?: 'start' | 'control') {
  ipcMain.handle(channel, async (event, ...args) => {
    const frame = event.senderFrame;
    if (!mainWindow || event.sender !== mainWindow.webContents || frame !== event.sender.mainFrame) throw new Error('拒绝非可信窗口请求');
    if (!isTrustedPage(frame.url) || quitting) throw new Error('请求来源无效或应用正在关闭');
    if (startupState.status !== 'ready' && !channel.startsWith('startup:')) throw new Error('工作目录尚未就绪');
    const count = ipcActive.get(channel) ?? 0;
    if (count >= 32 || args.length > (channel === 'config:resolveOutputPath' ? 7 : 6)) throw new Error('请求过于频繁，请稍后重试');
    ipcActive.set(channel, count + 1);
    const generation = windowPages.get(event.sender)?.generation ?? 0;
    const page = preview ? previewContext(event, generation) : undefined;
    const task = (async () => {
      page?.check();
      if (preview !== 'control' && /^(media:|compress:|engine:submitDraft)/.test(channel)) await configChanges;
      if (quitting) throw abortError();
      page?.check();
      if (['media:openStream', 'media:openStreamPreparation', 'media:repairTimeline'].includes(channel) && generation !== (windowPages.get(event.sender)?.generation ?? 0)) throw new Error('播放窗口已失效');
      return page ? work(event, page, ...args) : work(event, ...args);
    })();
    if (/^(plan:|engine:|config:save$|compress:savePlan$|media:(probeBasic|prepareSeekIndex|confirmSeekIndex|frameBounds|adjacentFrame)$)/.test(channel)) ipcWrites.add(task);
    try { return await task; }
    finally {
      ipcWrites.delete(task);
      ipcActive.set(channel, Math.max(0, (ipcActive.get(channel) ?? 1) - 1));
    }
  });
}
function handlePreview(channel: string, work: (event: IpcMainInvokeEvent, page: PreviewContext, ...args: any[]) => any, control = false) {
  handle(channel, work, control ? 'control' : 'start');
}
function rememberPlanOutputs(records: PlanRecord[]) { for (const record of records) { maintenance?.protect(record.sourcePath, ...(record.outputPaths ?? []), ...(record.outputPath ? [record.outputPath] : [])); if (record.outputPath) files.allowReveal(record.outputPath); record.outputPaths?.forEach(file => files.allowReveal(file)); } }

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    backgroundColor: '#0c0e14',
    show: true, // 核心修复：直接展示窗口，彻底避免 ready-to-show 漏发导致窗口在后台隐形常驻
    center: true,
    autoHideMenuBar: true,
    title: 'VideoCutTool - 无损视频裁剪工具',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#090b10', // 顶栏深色基调，完美浑然一体
      symbolColor: '#94a3b8', // 控制按钮图标颜色
      height: 38,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  // 彻底禁用窗口原生菜单栏，彻底杜绝按 Alt 键浮现菜单
  mainWindow.setMenu(null);
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  mainWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
    const dev = process.env.VITE_DEV_SERVER_URL ? new URL(process.env.VITE_DEV_SERVER_URL).origin : '';
    const connect = dev ? `${dev} ${dev.replace(/^http/, 'ws')}` : '';
    callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [`default-src 'self'; script-src 'self' ${dev ? "'unsafe-inline' " + dev : ''}; style-src 'self' 'unsafe-inline'; img-src 'self' media: data:; media-src 'self' media: blob:; connect-src 'self' media: ${connect}; object-src 'none'; frame-src 'none'; base-uri 'none'`] } });
  });

  // 首帧渲染就绪后瞬间光滑呈现，彻底消除白屏与黑框闪烁
  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // 兜底防御：防止特定显卡或高负载环境下 ready-to-show 漏发导致窗口未显现
  setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }, 600);

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error('[Window Error] 页面加载失败:', errorCode, errorDescription);
  });
  const owner = mainWindow.webContents.id;
  const contents = mainWindow.webContents;
  const page = { generation: 0, acceptingPreviews: false };
  windowPages.set(contents, page);
  const releaseWindowCaches = () => {
    const ownerPrefix = `${owner}:${page.generation}:`;
    previewRequests.releaseOwner(ownerPrefix);
    page.acceptingPreviews = false;
    page.generation++;
    void previewService?.releaseOwner(ownerPrefix); void playbackService?.releaseOwner(ownerPrefix); streamPlayback?.closeOwner(owner);
    for (const request of repairRequests.values()) if (request.owner === owner) request.controller.abort();
  };
  const acceptPreviews = () => {
    if (quitting || contents.isDestroyed() || contents.isCrashed()) return;
    const frame = contents.mainFrame;
    page.acceptingPreviews = !frame.isDestroyed() && isTrustedPage(frame.url);
  };
  contents.on('render-process-gone', releaseWindowCaches);
  contents.on('render-process-gone', () => { if (!quitting && startupState.status !== 'ready') app.quit(); });
  contents.on('destroyed', releaseWindowCaches);
  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => { if (isMainFrame && !isInPlace) releaseWindowCaches(); });
  contents.on('did-navigate', acceptPreviews);
  // 被阻止或取消的导航没有提交事件；仅在加载停止后恢复仍可用的主文档。
  contents.on('did-stop-loading', () => { if (!contents.isDestroyed() && !contents.isLoadingMainFrame()) acceptPreviews(); });

  mainWindow.on('closed', () => {
    mainWindow = null;
    answerRecovery?.('exit');
    files.clear();
    scanRequests.forEach(request => request.controller.abort());
    compressionChecks.forEach(controller => controller.abort());
  });
  mainWindow.on('close', event => {
    if (!quitting && !confirmExit()) event.preventDefault();
  });

  // 页面生命周期监听先就位，再开始首次导航。
  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }
}

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.png': return 'image/png';
    case '.jpg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    case '.mp4': return 'video/mp4';
    case '.mkv': return 'video/x-matroska';
    case '.mov': return 'video/quicktime';
    case '.webm': return 'video/webm';
    case '.avi': return 'video/x-msvideo';
    case '.ts': return 'video/mp2t';
    case '.flv': return 'video/x-flv';
    default: return 'application/octet-stream';
  }
}

// 注册 IPC 通信
handle('config:get', async () => configService.getConfig());
handle('config:save', async (_event, patch: Partial<AppConfig>) => {
  validateConfigPatch(patch);
  const task = configChanges.then(async () => {
    const previous = configService.getConfig();
    const next = { ...previous, ...patch };
    const changed = previous.ffmpegPath !== next.ffmpegPath || previous.ffprobePath !== next.ffprobePath;
    if (changed) {
      for (const executable of [patch.ffmpegPath, patch.ffprobePath]) if (executable && !(await fs.promises.stat(executable)).isFile()) throw new Error('媒体工具路径不是文件');
      const answer = await dialog.showMessageBox(mainWindow!, { type: 'warning', title: '更换媒体处理工具', message: '应用将运行以下程序，请仅使用您信任的媒体工具。', detail: `FFmpeg：${next.ffmpegPath || '随包工具'}\nFFprobe：${next.ffprobePath || '随包工具'}`, buttons: ['取消', '使用这些工具'], defaultId: 0, cancelId: 0 });
      if (answer.response !== 1) throw new Error('已取消更换媒体工具');
    }
    const config = configService.saveConfig(patch);
    if (changed) {
      await Promise.all([previewService.shutdown(), playbackService.shutdown()]);
      clearProbeCache(); prober.updateTool(config.ffprobePath);
      cuttingEngine.updateTools(config.ffmpegPath, config.ffprobePath);
      previewService.updateTools(config.ffmpegPath, config.ffprobePath);
      playbackService.updateTools(config.ffmpegPath, config.ffprobePath);
      streamPlayback.indexes.updateTool(config.ffprobePath);
    }
    mainWindow?.webContents.send('config:changed', config); return config;
  });
  configChanges = task.catch(() => {}); return task;
});
handle('config:getPath', async () => configService.getConfigPath());
handle('config:resolveOutputPath', async (_event, videoPath: string, outputCount = 1, planTitle?: string, compress?: CompressConfig, stripCover?: boolean, streams: import('../src/shared/types').MediaStreamInfo[] = [], precision?: import('../src/shared/types').ExportPrecision) => {
  await files.check(videoPath); validateCompress(compress); if (planTitle) textValue(planTitle, '方案标题', 256);
  if (stripCover !== undefined && typeof stripCover !== 'boolean') throw new Error('输出选项无效');
  if (!Array.isArray(streams) || streams.length > 256 || streams.some(stream => !stream || typeof stream.type !== 'string' || typeof stream.codec !== 'string' || stream.type.length > 40 || stream.codec.length > 80 || typeof stream.attachedPicture !== 'boolean')) throw new Error('媒体流摘要无效');
  if (precision !== undefined && !['keyframe', 'frame'].includes(precision)) throw new Error('导出精度无效');
  const output = await configService.resolveSafeOutputPath(videoPath, outputCount, planTitle, compress, stripCover, streams, precision); files.allowReveal(output); return output;
});

handle('media:registerDroppedFile', async (_event, file: string) => files.authorize(file));
handle('media:probe', async (_event, filePath: string) => prober.probe(await files.check(filePath)));
const previewRequests = new Mp4PreviewRequests();
function withPreviewRequest<T>(page: PreviewContext, input: string, id: string,
  run: (file: string, signal: AbortSignal, key: string) => Promise<T>) {
  requestId(id);
  const key = page.key(id);
  checkCanceled(`preview:${key}`);
  return previewRequests.run(key, async signal => {
    const file = await files.check(input);
    page.check();
    if (signal.aborted) throw abortError();
    return run(file, signal, key);
  });
}
function releaseRequest(page: PreviewContext, id: string) {
  requestId(id);
  const key = page.key(id);
  markCanceled(`preview:${key}`);
  previewRequests.release(key);
}
handlePreview('media:probeBasic', (_event, page, input: string, id: string) =>
  withPreviewRequest(page, input, id, async (file, signal) => {
    const metadata = await prober.probeBasic(file, signal);
    const identity = metadata.sourceIdentity;
    if (!identity || !/\.mp4$/i.test(file)) return metadata;
    const index = previewRequests.read(identity) ?? await readPreviewIndex(file, identity);
    if (signal.aborted) throw abortError();
    if (await fileIdentityAsync(file) !== identity) throw new Error('素材已变化，请重新打开');
    if (index) previewRequests.remember(identity, index);
    if (index) metadata.previewSeekIndex = { identity, anchors: index.anchors };
    return metadata;
  }));
handle('media:probeKeyframes', async (event, filePath: string, id: string) => {
  requestId(id); const key = `${event.sender.id}:${id}`;
  if (scanRequests.has(key)) return scanRequests.get(key)!.promise;
  const controller = new AbortController();
  const promise = (async () => {
    const file = await files.check(filePath);
    checkCanceled(`scan:${key}`);
    const metadata = await prober.probe(file, controller.signal, false);
    return { filePath: metadata.filePath, sourceIdentity: metadata.sourceIdentity, keyframes: metadata.keyframes };
  })().finally(() => scanRequests.delete(key));
  scanRequests.set(key, { controller, promise }); return promise;
});
handle('media:cancelKeyframes', async (event, id: string) => { requestId(id); const key = `${event.sender.id}:${id}`; markCanceled(`scan:${key}`); scanRequests.get(key)?.controller.abort(); });
handlePreview('media:adjacentFrame', (_event, page, input: string, time: number, direction: -1 | 1, id: string) =>
  withPreviewRequest(page, input, id, (file, signal) => prober.adjacentFrame(file, time, direction, signal)));
handlePreview('media:frameBounds', (_event, page, input: string, time: number, id: string) =>
  withPreviewRequest(page, input, id, (file, signal) => prober.frameBounds(file, time, signal)));
const previewIndexWrites = new Map<string, Promise<void>>();
async function indexDirectory(file: string, identity: string) {
  const { record, uncertain } = await prober.store.resolve(file);
  if (uncertain) return null;
  return record?.identity === identity && record.kind === 'frames' && record.usable
    ? path.join(prober.store.directory, record.id) : undefined;
}
async function readPreviewIndex(file: string, identity: string) {
  const directory = await indexDirectory(file, identity);
  if (directory) return readSavedSeekIndex(directory, identity, (await fs.promises.stat(file)).size);
}
function savePreviewIndexInBackground(file: string, identity: string, index: Mp4SeekOverlay) {
  if (quitting || previewIndexWrites.has(identity)) return;
  // 播放器直接用已校正的内存索引；保存独立于本次选片，切换视频时也能完成。
  const write = (async () => {
    if (await fileIdentityAsync(file) !== identity) return;
    let directory = await indexDirectory(file, identity);
    if (directory === undefined) {
      await prober.probeKeyframes(file);
      directory = await indexDirectory(file, identity);
    }
    if (directory && await fileIdentityAsync(file) === identity) await writeSavedSeekIndex(directory, identity, index);
  })().catch(error => console.warn('预览校正索引未能保存，本次仍可使用', error))
    .finally(() => previewIndexWrites.delete(identity));
  previewIndexWrites.set(identity, write);
}
handlePreview('media:prepareSeekIndex', (_event, page, input: string, identity: string, id: string) =>
  withPreviewRequest(page, input, id, async (file, signal, key) => {
    if (!/\.mp4$/i.test(file) || await fileIdentityAsync(file) !== identity) throw new Error('素材已变化，请重新打开');
    const info = await probeFile(file, resolveTool('ffprobe', configService.getConfig().ffprobePath), signal);
    const worker = path.join(app.isPackaged ? app.getAppPath() + '.unpacked' : app.getAppPath(), 'dist-electron', 'mp4-seek-worker.cjs');
    const index = await buildSeekOverlay(worker, file, info, signal);
    if (!index) return null;
    if (await fileIdentityAsync(file) !== identity) throw new Error('素材已变化，请重新打开');
    page.check();
    previewRequests.stage(key, file, identity, index);
    return { identity, anchors: index.anchors };
  }));
handlePreview('media:confirmSeekIndex', async (_event, page, id: string) => {
  requestId(id);
  const trial = await previewRequests.confirm(page.key(id), async (file, identity) => {
    if (await fileIdentityAsync(await files.check(file)) !== identity) throw new Error('素材已变化，请重新打开');
    page.check();
  });
  savePreviewIndexInBackground(trial.file, trial.identity, trial.index);
});
handlePreview('media:releaseSeek', (_event, page, id: string) => releaseRequest(page, id), true);
handlePreview('media:preparePlayback', async (event, page, file: string, convert: boolean, id: string) => {
  requestId(id); if (typeof convert !== 'boolean') throw new Error('播放选项无效'); await files.check(file);
  page.check();
  const key = page.key(id);
  checkCanceled(`play:${key}`);
  maintenance.protect(file);
  try {
    const result = await playbackService.prepare(file, convert, key, progress => { if (page.isCurrent()) event.senderFrame?.send('media:previewProgress', { ...progress, requestId: id }); });
    page.check();
    if (result.path) await files.authorize(result.path, page.check);
    page.check(); return result;
  } catch (error) { playbackService.release(key); throw error; }
});
handlePreview('media:cancelPlayback', async (_event, page, id: string) => { requestId(id); const key = page.key(id); markCanceled(`play:${key}`); return playbackService.cancel(key); }, true);
handlePreview('media:releasePlayback', async (_event, page, id: string) => { requestId(id); playbackService.release(page.key(id)); }, true);
async function openStreamSession(event: IpcMainInvokeEvent, file: string, id: string, preparation: boolean) {
  requestId(id);
  const frame = event.senderFrame;
  const generation = windowPages.get(event.sender)?.generation ?? 0;
  file = await files.check(file);
  // 文件检查期间窗口可能已经崩溃或换页；此时 closeOwner 尚无会话可释放。
  // 必须在取得索引引用前拒绝迟到请求，不能在退出事件之后重新创建会话。
  if (generation !== (windowPages.get(event.sender)?.generation ?? 0) || !frame || frame.isDestroyed() || event.sender.isDestroyed() || event.sender.isCrashed() || event.sender.mainFrame !== frame) throw new Error('播放窗口已失效');
  checkCanceled(`stream:${event.sender.id}:${id}`);
  return preparation ? streamPlayback.openPreparation(event.sender.id, file, id) : streamPlayback.open(event.sender.id, file, id);
}
handle('media:openStream', (event, file: string, id: string) => openStreamSession(event, file, id, false));
handle('media:openStreamPreparation', (event, file: string, id: string) => {
  return openStreamSession(event, file, id, true);
});
handle('media:streamPreparation', async (event, id: string) => { requestId(id); return streamPlayback.preparation(event.sender.id, id); });
handle('media:streamStatus', async (event, id: string) => { requestId(id); return streamPlayback.status(event.sender.id, id); });
handle('media:streamProgress', async (event, id: string) => { requestId(id); return streamPlayback.progress(event.sender.id, id); });
handle('media:streamFrame', async (event, id: string, time: number, direction: -1 | 0 | 1) => { requestId(id); return streamPlayback.frame(event.sender.id, id, time, direction); });
handlePreview('media:closeStream', (event, page, id: string) => {
  releaseRequest(page, id);
  markCanceled(`stream:${event.sender.id}:${id}`);
  streamPlayback.close(event.sender.id, id);
}, true);

handle('media:repairTimeline', (event, file: string, id: string) => {
  requestId(id);
  const key = `${event.sender.id}:${id}`;
  if (repairRequests.has(key)) return repairRequests.get(key)!.promise;
  if (repairRequests.size) throw new Error('已有时间轴修复任务，请等待完成或先取消');
  const controller = new AbortController(), generation = windowPages.get(event.sender)?.generation ?? 0;
  const check = () => {
    if (controller.signal.aborted || quitting || event.sender.isDestroyed() || event.sender.isCrashed() || generation !== (windowPages.get(event.sender)?.generation ?? 0)) throw abortError();
  };
  const progress = (value: Omit<TimelineRepairProgress, 'requestId'>) => { if (!event.sender.isDestroyed()) event.sender.send('media:repairProgress', { ...value, requestId: id }); };
  const promise = (async (): Promise<TimelineRepairResult> => {
    checkCanceled(`repair:${key}`); check();
    const source = await files.check(file); check();
    const config = configService.getConfig(), ffprobe = resolveTool('ffprobe', config.ffprobePath), ffmpeg = resolveTool('ffmpeg', config.ffmpegPath);
    progress({ stage: 'checking' });
    await inspectRepairSource(source, ffprobe, controller.signal); check();
    progress({ stage: 'choosing' });
    const selected = await dialog.showSaveDialog(mainWindow!, { title: '修复时间轴并另存为 MP4（不覆盖原片）', defaultPath: path.join(path.dirname(source), `${path.parse(source).name}_时间轴修复.mp4`), filters: [{ name: 'MP4 视频', extensions: ['mp4'] }] });
    check(); if (selected.canceled || !selected.filePath) return { canceled: true };
    const output = selected.filePath;
    if (path.extname(output).toLowerCase() !== '.mp4') throw new Error('请选择新的 MP4 文件名');
    try { await fs.promises.lstat(output); throw new Error('目标文件已经存在，请另选文件名；不会覆盖原片或其他文件'); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
    check();
    // 路径留在主进程；界面只回答当前请求，确认后接续同一次修复，取消或窗口失效均解除等待。
    const approved = await new Promise<boolean>((resolve, reject) => {
      const clear = () => {
        repairConfirmations.delete(key);
        controller.signal.removeEventListener('abort', cancel);
      };
      const finish = (value: boolean) => { clear(); resolve(value); };
      const cancel = () => finish(false);
      repairConfirmations.set(key, finish);
      controller.signal.addEventListener('abort', cancel, { once: true });
      try {
        progress({ stage: 'confirming' });
        event.sender.send('media:repairConfirmation', { requestId: id, source, output });
      } catch (error) { clear(); reject(error); }
    });
    check(); if (!approved) return { canceled: true };
    const result = await repairToMp4({ source, output, ffmpeg, ffprobe, signal: controller.signal, maintenance, indexes: streamPlayback.indexes, progress });
    await files.authorize(result.output);
    return { output: result.output };
  })().catch(error => { if (controller.signal.aborted || error.name === 'AbortError') return { canceled: true }; throw error; }).finally(() => { repairConfirmations.delete(key); repairRequests.delete(key); });
  repairRequests.set(key, { owner: event.sender.id, controller, promise }); return promise;
});
handle('media:cancelRepair', (event, id: string) => { requestId(id); const key = `${event.sender.id}:${id}`; markCanceled(`repair:${key}`); repairRequests.get(key)?.controller.abort(); });
handle('media:confirmRepair', (event, id: string, approved: boolean) => {
  requestId(id);
  if (typeof approved !== 'boolean') throw new Error('修复确认选项无效');
  const confirm = repairConfirmations.get(`${event.sender.id}:${id}`);
  if (!confirm) throw new Error('修复确认已失效，请重新开始');
  confirm(approved);
});

// 降码画质抽样对比与硬件探测
handlePreview('compress:previewSamples', async (_event, page, videoPath: string, timestampsMs: number[], config: CompressConfig, id: string) => {
  requestId(id); validateCompress(config); await files.check(videoPath);
  page.check();
  const key = page.key(id);
  checkCanceled(`compare:${key}`);
  if (!Array.isArray(timestampsMs) || timestampsMs.length > 5 || !timestampsMs.length || timestampsMs.some(time => !Number.isFinite(time) || time < 0)) throw new Error('抽样时间点无效');
  maintenance.protect(videoPath);
  try {
    const result = await previewService.generatePreviewSamples(videoPath, timestampsMs, config, key);
    page.check();
    await Promise.all(result.flatMap(sample => [sample.originalUrl!, sample.compressedUrl!]).map(url => files.authorize(new URL(url).searchParams.get('path')!, page.check)));
    page.check(); return result.map(sample => ({ ...sample, cacheLeaseId: id }));
  } catch (error) { previewService.release(key); throw error; }
});
handlePreview('compress:cancelPreview', async (_event, page, id: string) => { requestId(id); const key = page.key(id); markCanceled(`compare:${key}`); return previewService.cancel(key); }, true);
handlePreview('compress:releasePreview', async (_event, page, id: string) => { requestId(id); previewService.release(page.key(id)); }, true);
handle('compress:probeEncoder', async (_event, config?: CompressConfig) => { validateCompress(config); return cuttingEngine.probeEncoderSupport(config); });

// 剪辑引擎与后台任务
handle('engine:submitDraft', async (_event, record: PlanRecord) => { validateRecord(record); await files.check(record.sourcePath); return planManager.submitDraft(record); });

handle('plan:list', async () => { const records = await planManager.listPlans(); rememberPlanOutputs(records); return records; });
handle('plan:details', async () => { const result = await planManager.details(); rememberPlanOutputs(result.records); return result; });
handle('plan:refresh', async () => { const result = await planManager.refreshPlans(); rememberPlanOutputs(result.records); return result; });
handle('plan:load', async (_event, id: string) => { requestId(id); const record = await planManager.getPlan(id); if (!record) throw new Error('方案不存在'); await files.authorize(record.sourcePath); return record; });
handle('plan:sourceBinding', async (_event, id: string) => { requestId(id); const result = await planManager.sourceBinding(id); await files.authorize(result.record.sourcePath); return result; });
handle('plan:confirmSource', async (_event, id: string, token: string) => { requestId(id); requestId(token); return planManager.confirmSource(id, token); });
handle('engine:state', async () => cuttingEngine.getState());
handle('engine:retryPendingWrites', async () => cuttingEngine.retryPendingWrites());
handle('engine:pauseQueue', async () => planManager.pauseQueue());
handle('engine:resumeQueue', async () => planManager.resumeQueue());
handle('engine:setPriorityPlan', async (_event, id: string) => { requestId(id); return planManager.setPriorityPlan(id); });
handle('plan:cancelExecution', async (_event, id: string) => { requestId(id); return planManager.cancelPlan(id); });
handle('plan:cancelAllExecutions', async () => planManager.cancelAllPlans());
handle('plan:save', async (_event, record: PlanRecord) => { validateRecord(record); await files.check(record.sourcePath); return planManager.savePlan(record); });
handle('plan:delete', async (_event, id: string) => { requestId(id); return planManager.deletePlan(id); });
handle('plan:execute', async (_event, id: string) => { requestId(id); return planManager.executePlan(id); });
handle('plan:beginBatch', () => planManager.beginBatch());
handle('plan:applyBatch', async (_event, request: PlanBatchRequest) => {
  if (!request || !planActions.includes(request.action) || !['all', 'ready', 'queued', 'processing', 'completed', 'failed'].includes(request.filter)
    || !Number.isSafeInteger(request.generation) || !Array.isArray(request.ids) || request.ids.length > batchLimit) throw new Error('批量操作参数无效');
  for (const id of request.ids) requestId(id);
  return planManager.applyBatch(request);
});
const compressionChecks = new Map<string, AbortController>();
handle('compress:inspectFile', async (event, file: string, id: string) => {
  requestId(id); const key = `${event.sender.id}:${id}`;
  checkCanceled(`compression:${key}`);
  if (compressionChecks.has(key)) throw new Error('检查请求已存在');
  const controller = new AbortController(); compressionChecks.set(key, controller);
  try { return await batchCompression.inspect(file, controller.signal); }
  finally { compressionChecks.delete(key); }
});
handle('compress:cancelInspection', async (event, id: string) => {
  requestId(id); const key = `${event.sender.id}:${id}`;
  markCanceled(`compression:${key}`); compressionChecks.get(key)?.abort();
});
handle('compress:savePlan', async (_event, request: CompressionSaveRequest) => batchCompression.save(request));
handle('plan:batchExecute', async () => planManager.batchExecute());
handle('shell:showItemInFolder', async (_event, fullPath: string) => {
  if (!fullPath) return;
  files.checkReveal(fullPath);
  try {
    if (fs.existsSync(fullPath)) {
      shell.showItemInFolder(fullPath);
    } else {
      const dir = path.extname(fullPath) ? path.dirname(fullPath) : fullPath;
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) await shell.openPath(dir);
    }
  } catch (err) {
    console.error('打开目录失败:', err);
  }
});

handle('dialog:openVideos', async () => {
  const options: Electron.OpenDialogOptions = { title: '选择待压缩视频', properties: ['openFile', 'multiSelections', 'dontAddToRecent'], filters: [{ name: '视频文件', extensions: ['mp4', 'mkv', 'mov', 'avi', 'flv', 'ts', 'webm'] }, { name: '所有文件', extensions: ['*'] }] };
  const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
  const selected: SelectedVideo[] = [];
  for (const file of result.canceled ? [] : result.filePaths) {
    try { selected.push({ path: await files.authorize(file) }); }
    catch (error) { selected.push({ path: file, error: String(error) }); }
  }
  return selected;
});

handle('dialog:openVideo', async () => {
  try {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const dialogOptions = {
      title: '选择待裁剪视频',
      properties: ['openFile', 'dontAddToRecent'] as ('openFile' | 'dontAddToRecent')[],
      filters: [
        { name: '视频文件', extensions: ['mp4', 'mkv', 'mov', 'avi', 'flv', 'ts', 'webm'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    };
    const result = win ? await dialog.showOpenDialog(win, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return await files.authorize(result.filePaths[0]);
  } catch (err) {
    console.error('打开文件对话框失败:', err);
    throw err;
  }
});

handle('dialog:selectDirectory', async (_event, defaultPath?: string) => {
  if (defaultPath) localPath(defaultPath);
  try {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const dialogOptions = {
      title: '选择输出目录',
      defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
      properties: ['openDirectory', 'createDirectory'] as ('openDirectory' | 'createDirectory')[],
    };
    const result = win ? await dialog.showOpenDialog(win, dialogOptions) : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0];
  } catch (err) {
    console.error('打开目录选择对话框失败:', err);
    return null;
  }
});

handle('startup:state', () => startupState);
handle('startup:answer', (_event, id: string, choice: RecoveryChoice) => {
  if (startupState.status !== 'recovery' || id !== startupState.id || !answerRecovery ||
      !['change', 'rebuild', 'exit'].includes(choice)) throw new Error('本次选择已结束');
  answerRecovery(choice);
});

async function confirmRecovery(problem: DamagedConfig) {
  if (quitting) return false;
  if (!mainWindow) createWindow();
  const choice = await new Promise<RecoveryChoice>(resolve => {
    answerRecovery = value => {
      answerRecovery = undefined;
      resolve(value);
      if (value !== 'exit') setStartupState({ status: 'starting' });
    };
    setStartupState({ status: 'recovery', id: randomUUID(), file: problem.file, backup: problem.backup });
  });
  if (choice === 'exit' && !quitting) app.quit();
  return choice === 'rebuild' && !quitting;
}

async function openWorkspace(exeDir: string) {
  let directory: string | null = null;
  try { directory = ConfigService.resolveDataDirectory(exeDir).dataDir; }
  catch (error) { dialog.showErrorBox('无法读取工作目录绑定，请重新选择', String(error)); }
  let selected = false;
  while (!quitting) {
    if (!directory) {
      const result = await dialog.showOpenDialog({
        title: '请选择 VideoCutTool 工作数据存储目录（存放配置与剪辑方案）',
        buttonLabel: '选择此目录',
        properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
      });
      if (quitting || result.canceled || !result.filePaths.length) return;
      directory = result.filePaths[0];
      selected = true;
    }
    try {
      return await ConfigService.openDesktopDirectory(exeDir, directory, selected, confirmRecovery, () => {
        if (quitting) throw new RecoveryCanceled();
      });
    } catch (error) {
      if (!quitting && !(error instanceof RecoveryCanceled)) {
        dialog.showErrorBox('无法打开工作目录', `${error instanceof Error ? error.message : String(error)}\n请选择其他目录，或重新选择该目录检查配置。`);
      }
      directory = null;
    }
  }
}

const startup = app.whenReady().then(async () => {
  const exeDir = hostDir;
  const opened = await openWorkspace(exeDir);
  if (!opened) { if (!quitting) app.quit(); return; }
  releaseDataDirectory = opened.close;
  if (quitting) return;
  if (opened.bindingError) dialog.showErrorBox('工作目录绑定失败', opened.bindingError);
  configService = opened.config;

  const currentConfig = configService.getConfig();
  const tempPreviewDir = path.resolve(getExternalTmpDir(exeDir), 'preview_cache');
  runtime = new ProcessingRuntime({ config: configService, registryDirectory: path.join(getExternalTmpDir(exeDir), '.cache-maintenance'), startupPolicy: 'restore' });
  maintenance = runtime.maintenance;
  maintenance.protect(configService.getConfigPath(), path.join(configService.getDataDirectory(), 'plans'), path.join(exeDir, 'workspace.json'));
  const mediaIndexes = runtime.indexes;
  prober = mediaIndexes.prober;
  cuttingEngine = runtime.engine;
  planManager = runtime.plans;
  batchCompression = new BatchCompressionService(configService, planManager, files);
  const previewLimiter = new MediaLimiter(() => cuttingEngine.getActivePlanId() ? 1 : 2);
  previewService = new CompressionPreviewService(currentConfig.ffmpegPath, tempPreviewDir, (config, signal) => cuttingEngine.probeEncoderSupport(config, signal), previewLimiter, maintenance);
  previewService.updateTools(currentConfig.ffmpegPath, currentConfig.ffprobePath);
  playbackService = new PlaybackPreviewService(path.resolve(getExternalTmpDir(exeDir), 'playback_cache'), currentConfig.ffmpegPath, currentConfig.ffprobePath, previewLimiter, maintenance);
  streamPlayback = new StreamPlaybackSessionService(mediaIndexes.streams);
  planManager.setChangeListener(change => { if (change.record) rememberPlanOutputs([change.record]); mainWindow?.webContents.send('plan:changed', change); });
  cuttingEngine.setStateListener(state => mainWindow?.webContents.send('engine:stateChanged', state));
  await planManager.ready;
  if (quitting) return;

  // 绑定引擎状态变动至渲染层窗口广播
  cuttingEngine.setStatusListener((event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('plan:statusChanged', event);
      if (event.status === 'completed') {
        mainWindow.webContents.send('plan:completed', event);
      }
    }
  });

  // 注册本地流媒体协议: media://video?path=...
  protocol.handle('media', async (request) => {
    try {
      const parsed = new URL(request.url);
      if (parsed.hostname === 'stream') {
        // 媒体协议没有 senderFrame，绑定当前可信窗口及其随机会话；子框架已由 CSP 禁止。
        if (!mainWindow || mainWindow.webContents.isDestroyed()) return new Response(null, { status: 403 });
        return streamPlayback.respond(mainWindow.webContents.id, request);
      }
      let filePath = parsed.searchParams.get('path');

      if (!filePath) {
        const raw = decodeURIComponent(parsed.pathname || request.url.replace(/^media:\/\//, ''));
        filePath = raw.replace(/^\/([a-zA-Z]:)/, '$1').replace(/^([a-zA-Z])\//, '$1:/');
      }

      if (!filePath) {
        console.error('未找到流媒体物理文件:', filePath);
        return new Response('File Not Found', { status: 404 });
      }

      filePath = await files.check(filePath);
      const stat = await fs.promises.stat(filePath);
      const identity = parsed.searchParams.get('seekIndex');
      if (identity && identity !== await fileIdentityAsync(filePath)) return new Response('素材已变化', { status: 409 });
      const trial = parsed.searchParams.get('trial');
      const contents = mainWindow?.webContents;
      const page = contents && windowPages.get(contents);
      if (trial && (!identity || !contents || !page?.acceptingPreviews)) return new Response(null, { status: 403 });
      const key = trial ? `${contents!.id}:${page!.generation}:${trial}` : undefined;
      const overlay = identity ? previewRequests.read(identity, key) : undefined;
      if (identity && !overlay) return new Response('预览索引不可用', { status: 409 });
      const totalSize = stat.size + (overlay ? previewExtraBytes(overlay) : 0);
      const readRange = async (start: number, end: number) => {
        const release = await maintenance.pin(filePath);
        const stream = overlay
          ? Readable.from(readMp4SeekRange(filePath, overlay, stat.size, start, end), { objectMode: false })
          : fs.createReadStream(filePath, { start, end });
        stream.once('close', release); stream.once('error', release);
        return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
      };
      const mimeType = getMimeType(filePath);
      const rangeHeader = request.headers.get('range');

      if (rangeHeader) {
        const match = /bytes=(\d+)-(\d+)?/.exec(rangeHeader);
        if (match) {
          const start = parseInt(match[1], 10);
          const end = match[2] ? parseInt(match[2], 10) : totalSize - 1;

          if (start >= totalSize || start > end) {
            return new Response('Requested Range Not Satisfiable', {
              status: 416,
              headers: {
                'Content-Range': `bytes */${totalSize}`,
              },
            });
          }

          const validEnd = Math.min(end, totalSize - 1);
          const chunkSize = validEnd - start + 1;
          const webStream = await readRange(start, validEnd);

          return new Response(webStream, {
            status: 206,
            statusText: 'Partial Content',
            headers: {
              'Content-Range': `bytes ${start}-${validEnd}/${totalSize}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': chunkSize.toString(),
              'Content-Type': mimeType,
            },
          });
        }
      }

      const webStream = totalSize ? await readRange(0, totalSize - 1) : null;

      return new Response(webStream, {
        status: 200,
        headers: {
          'Accept-Ranges': 'bytes',
          'Content-Length': totalSize.toString(),
          'Content-Type': mimeType,
        },
      });
    } catch (err) {
      console.error('加载本地流媒体异常:', err, request.url);
      return new Response('Error', { status: 500 });
    }
  });

  setStartupState({ status: 'ready' });
  if (!mainWindow) createWindow();
  maintenanceStartup = maintenance.discover().then(async () => {
    rememberPlanOutputs(await planManager.listPlans());
    if (!quitting) maintenance.start();
  }).catch(error => console.warn('缓存维护启动失败：', error));
  await runtime.startRestoredQueue();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch(error => {
  dialog.showErrorBox('启动失败', `无法初始化应用或工作数据目录：${error instanceof Error ? error.message : String(error)}`);
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

let quitting = false;
let exitConfirmed = false;
function confirmExit() {
  if (exitConfirmed) return true;
  const warnings: string[] = [];
  if (repairRequests.size) warnings.push('正在修复视频，退出会中断修复。原片和已保存方案保持不变。');
  if (cuttingEngine?.getActivePlanId()) warnings.push('正在导出视频，退出会中断当前任务。下次启动可在方案中心重试。');
  const pending = cuttingEngine?.pendingWriteSummary();
  if (pending) warnings.push(pending);
  if (warnings.length) {
    const options: Electron.MessageBoxSyncOptions = {
      type: 'warning', title: '退出应用', message: pending ? '仍有未保存的方案或队列更改' : '任务尚未结束',
      detail: warnings.join('\n'), buttons: ['留在应用', '仍然退出'], defaultId: 0, cancelId: 0,
    };
    const answer = mainWindow && !mainWindow.isDestroyed()
      ? dialog.showMessageBoxSync(mainWindow, options) : dialog.showMessageBoxSync(options);
    if (answer !== 1) return false;
  }
  exitConfirmed = true;
  cuttingEngine?.beginShutdown();
  return true;
}
app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  if (!confirmExit()) return;
  quitting = true;
  answerRecovery?.('exit');
  previewRequests.releaseOwner('');
  void (async () => {
    await startup;
    scanRequests.forEach(request => request.controller.abort());
    compressionChecks.forEach(controller => controller.abort());
    repairRequests.forEach(request => request.controller.abort());
    await Promise.allSettled([...repairRequests.values()].map(request => request.promise));
    await Promise.allSettled(previewIndexWrites.values());
    await Promise.allSettled([previewService?.shutdown(), playbackService?.shutdown(), streamPlayback?.shutdown(), cuttingEngine?.shutdown(), stopMediaProcesses(), maintenanceStartup, ...ipcWrites]);
    try {
      await stopMediaProcesses();
      await runtime?.close();
    } finally {
      await releaseDataDirectory?.();
    }
  })().catch(error => console.error('应用退出收尾失败：', error)).finally(() => app.quit());
});
