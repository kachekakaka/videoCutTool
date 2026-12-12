import React, { useState, useEffect } from 'react';
import { Sidebar, TabId } from './renderer/components/Sidebar';
import { Header } from './renderer/components/Header';
import { CutterPage, CutterLoadRequest } from './renderer/components/CutterPage';
import { PlansPage } from './renderer/components/PlansPage';
import { SettingsPage } from './renderer/components/SettingsPage';
import { BatchCompressionPage } from './renderer/components/BatchCompressionPage';
import { PlanRecord, RecoveryChoice, StartupState } from './shared/types';
import { AlertCircle, CheckCircle2, FolderOpen, Info, X } from 'lucide-react';
import { AppDataProvider, useAppData } from './renderer/AppDataContext';

type GlobalToast = { id: number; type: 'error' | 'success' | 'info'; message: string; outputPath?: string };
const toastStyles = {
  error: 'border-rose-500/40 text-rose-200',
  success: 'border-emerald-500/40 text-emerald-200',
  info: 'border-sky-500/40 text-sky-200',
};

const AppContent: React.FC = () => {
  const { plans, config } = useAppData();
  const [activeTab, setActiveTab] = useState<TabId>('cutter');
  const [currentVideoPath, setCurrentVideoPath] = useState<string | null>(null);
  const [workbenchMode, setWorkbenchMode] = useState<'temporal' | 'spatial'>('temporal');
  const [hasSpatialActive, setHasSpatialActive] = useState(false);
  const [compressionEdit, setCompressionEdit] = useState<{ record: PlanRecord; generation: number } | null>(null);
  const [cutterLoadRequest, setCutterLoadRequest] = useState<CutterLoadRequest | null>(null);
  const selectionIntent = React.useRef(0);
  const [toasts, setToasts] = useState<GlobalToast[]>([]);
  const toastId = React.useRef(0);
  const notify = React.useCallback((type: GlobalToast['type'], message: string, outputPath?: string) => {
    const toast = { id: ++toastId.current, type, message, outputPath };
    setToasts(previous => [toast, ...previous]);
  }, []);

  useEffect(() => {
    if (config.notifyOnExportComplete === false) return;
    return window.electronAPI?.onPlanCompleted?.(({ record, outputPath }) => {
      if (record?.skipReason) notify('info', record.skipReason);
      else if (outputPath) notify('success', `导出完成：${outputPath.split(/[\\/]/).pop()}`, outputPath);
      else notify('info', '任务已结束，没有可定位的产物。');
    });
  }, [config.notifyOnExportComplete, notify]);

  const requestVideo = (filePath: string) => {
    setCutterLoadRequest({ generation: ++selectionIntent.current, selection: { kind: 'file', path: filePath } });
    setActiveTab('cutter');
  };

  const globalFileInputRef = React.useRef<HTMLInputElement | null>(null);

  // 选择本地视频
  const handleOpenVideo = async () => {
    if (window.electronAPI) {
      try {
        const filePath = await window.electronAPI.openVideoDialog();
        if (filePath) {
          requestVideo(filePath);
        }
        return;
      } catch (err) {
        console.warn('原生对话框打开失败，回退至标准文件选择器', err);
      }
    }
    // 兜底：触发全局文件选择器
    globalFileInputRef.current?.click();
  };

  const handleGlobalFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      try {
        const fullPath = await window.electronAPI?.getPathForFile(file);
        if (fullPath) requestVideo(fullPath);
      else notify('error', '无法获取视频的完整路径，请使用桌面应用打开视频');
    } catch (error) { notify('error', String(error)); }
    }
    e.target.value = '';
  };

  // 从方案列表回载方案到工作台
  const handleLoadPlanIntoCutter = async (plan: PlanRecord) => {
    const generation = ++selectionIntent.current;
    try {
      const saved = await window.electronAPI?.loadPlan(plan.id);
      if (generation !== selectionIntent.current) return;
      if (!saved) { notify('error', '载入方案失败，未找到该方案。'); return; }
      if (saved.compressionOnly) {
        setCompressionEdit(previous => ({ record: saved, generation: (previous?.generation || 0) + 1 }));
        setActiveTab('compression'); return;
      }
      setCutterLoadRequest({ generation, selection: { kind: 'plan', record: saved } });
      setActiveTab('cutter');
    } catch (error) {
      if (generation === selectionIntent.current) notify('error', `载入方案失败：${String(error)}`);
    }
  };

  // 打开当前视频对应的输出目录
  const handleOpenOutputFolder = async () => {
    if (!window.electronAPI || !currentVideoPath) return;
    try {
      const outPath = await window.electronAPI.resolveOutputPath(currentVideoPath);
      window.electronAPI.showItemInFolder(outPath);
    } catch {
      window.electronAPI.showItemInFolder(currentVideoPath);
    }
  };

  const getTabTitle = () => {
    switch (activeTab) {
      case 'cutter':
        return '视频裁剪工作台';
      case 'plans':
        return '方案管理中心';
      case 'compression':
        return '批量压缩';
      case 'settings':
        return '系统偏好与配置';
      default:
        return 'VideoCutTool';
    }
  };

  const currentVideoName = currentVideoPath
    ? currentVideoPath.split(/[\\/]/).pop()
    : undefined;

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#0c0e14] relative">
      <input
        type="file"
        ref={globalFileInputRef}
        onChange={handleGlobalFileInputChange}
        accept="video/mp4,video/mkv,video/mov,video/avi,video/flv,video/ts,video/webm,video/*"
        className="hidden"
      />

      {/* Motrix 经典 68px 侧边栏 */}
      <Sidebar
        activeTab={activeTab}
        onTabChange={(tab) => {
          setActiveTab(tab);
        }}
        plansCount={plans.length}
      />

      {/* 主界面视窗 */}
      <div className="flex-1 flex flex-col h-full overflow-hidden">
        {/* 1360px 统一中轴顶栏 */}
        <Header
          activeTabTitle={getTabTitle()}
          onOpenVideo={activeTab === 'compression' ? undefined : handleOpenVideo}
          onOpenOutputFolder={activeTab === 'cutter' && currentVideoPath ? handleOpenOutputFolder : undefined}
          currentVideoName={activeTab === 'cutter' ? currentVideoName : undefined}
          workbenchMode={activeTab === 'cutter' && currentVideoPath ? workbenchMode : undefined}
          onWorkbenchModeChange={setWorkbenchMode}
          hasSpatialActive={hasSpatialActive}
          onNavigatePlans={() => setActiveTab('plans')}
        />

        <main className="flex-1 overflow-hidden relative flex flex-col">
          {/* 工作台组件保持常驻，切换 Tab 时使用 hidden，保障切点草稿与视频播放进度不丢失 */}
          <div className={activeTab === 'cutter' ? 'flex flex-1 flex-col h-full overflow-hidden min-h-0' : 'hidden'}>
            <CutterPage
              isActive={activeTab === 'cutter'}
              onOpenVideo={handleOpenVideo}
              loadRequest={cutterLoadRequest}
              onRequestVideo={requestVideo}
              onVideoLoaded={setCurrentVideoPath}
              workbenchMode={workbenchMode}
              onWorkbenchModeChange={setWorkbenchMode}
              onSpatialActiveChange={setHasSpatialActive}
            />
          </div>

          <div className={activeTab === 'compression' ? 'flex flex-1 flex-col h-full overflow-hidden min-h-0' : 'hidden'}>
            <BatchCompressionPage editRequest={compressionEdit} onPlans={() => setActiveTab('plans')} />
          </div>

          <div className={activeTab === 'plans' ? 'flex flex-1 flex-col h-full overflow-hidden min-h-0' : 'hidden'}>
            <PlansPage
              isActive={activeTab === 'plans'}
              onLoadPlanIntoCutter={handleLoadPlanIntoCutter}
            />
          </div>

          <div className={activeTab === 'settings' ? 'flex flex-1 flex-col h-full overflow-hidden min-h-0' : 'hidden'}>
            <SettingsPage />
          </div>
        </main>
      </div>

      {toasts.length > 0 && (
        <section aria-label="全局通知" className="absolute top-16 right-6 z-50 max-w-[420px] max-h-[42vh] overflow-y-auto space-y-2">
          {toasts.map(({ id, type, message, outputPath }) => {
            const Icon = type === 'error' ? AlertCircle : type === 'success' ? CheckCircle2 : Info;
            return (
              <div key={id} role={type === 'error' ? 'alert' : 'status'}
                className={`flex items-center gap-2.5 rounded-xl border p-3 bg-[#161b22]/95 text-xs backdrop-blur-md ${toastStyles[type]}`}>
                <Icon size={16} className="shrink-0" />
                <span className="flex-1 min-w-0 break-words whitespace-pre-wrap leading-relaxed">{message}</span>
                {outputPath && (
                  <button onClick={() => window.electronAPI?.showItemInFolder(outputPath)} title={outputPath}
                    className="shrink-0 px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1 text-[11px]">
                    <FolderOpen size={14} />定位产物
                  </button>
                )}
                <button aria-label="关闭通知" onClick={() => setToasts(previous => previous.filter(item => item.id !== id))}
                  className="shrink-0 p-1 rounded text-zinc-400 hover:text-white hover:bg-white/10">
                  <X size={14} />
                </button>
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
};

export const App: React.FC = () => {
  const [state, setState] = useState<StartupState>({ status: window.electronAPI ? 'starting' : 'ready' });
  const [error, setError] = useState('');
  useEffect(() => {
    const api = window.electronAPI;
    if (!api) return;
    let active = true, changed = false;
    const unsubscribe = api.onStartupChanged(value => { changed = true; setError(''); setState(value); });
    void api.getStartupState().then(value => { if (active && !changed) setState(value); })
      .catch(reason => { if (active && !changed) setError(String(reason)); });
    return () => { active = false; unsubscribe(); };
  }, []);
  if (state.status === 'ready') return <AppDataProvider><AppContent /></AppDataProvider>;
  const answer = (choice: RecoveryChoice) => {
    if (state.status === 'recovery') void window.electronAPI!.answerRecovery(state.id, choice)
      .catch(reason => setError(String(reason)));
  };
  return <main className="min-h-screen grid place-items-center bg-[#0c0e14] text-slate-200 p-12">
    {state.status === 'recovery' ? <section role="alertdialog" aria-labelledby="recovery-title"
      className="w-full max-w-xl rounded-2xl border border-white/10 bg-[#161b25] p-7 shadow-xl space-y-5 text-sm">
      <h1 id="recovery-title" className="text-xl font-semibold text-white">所选目录中的配置无法读取</h1>
      <p className="leading-6">换目录会保留原文件。选择重建后，程序会先备份并核对原文件，再恢复默认的工具路径、裁剪和播放设置。已有方案、队列和媒体索引会保留。</p>
      <dl className="rounded-lg bg-black/25 p-4 space-y-2 break-all">
        <dt className="text-slate-400">原配置</dt><dd>{state.file}</dd>
        <dt className="text-slate-400">重建前备份到</dt><dd>{state.backup}</dd>
      </dl>
      <p className="text-amber-200">备份失败或原文件有变化时会停止重建。</p>
      {error && <p role="alert">{error}</p>}
      <div className="flex gap-3 items-center">
        <button className="px-3 py-2 mr-auto text-slate-300 hover:text-white" onClick={() => answer('exit')}>退出</button>
        <button className="px-4 py-2 rounded-lg border border-white/20 hover:bg-white/10" onClick={() => answer('rebuild')}>备份后重建配置</button>
        <button autoFocus className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white" onClick={() => answer('change')}>换目录</button>
      </div>
    </section> : <p>{error || '正在打开工作目录…'}</p>}
  </main>;
};
export default App;
