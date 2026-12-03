import React, { useState, useEffect } from 'react';
import { Sidebar, TabId } from './renderer/components/Sidebar';
import { Header } from './renderer/components/Header';
import { CutterPage, CutterLoadRequest } from './renderer/components/CutterPage';
import { PlansPage } from './renderer/components/PlansPage';
import { SettingsPage } from './renderer/components/SettingsPage';
import { BatchCompressionPage } from './renderer/components/BatchCompressionPage';
import { PlanRecord } from './shared/types';
import { CheckCircle2, FolderOpen, X } from 'lucide-react';
import { AppDataProvider, useAppData } from './renderer/AppDataContext';

const AppContent: React.FC = () => {
  const { plans, config } = useAppData();
  const [activeTab, setActiveTab] = useState<TabId>('cutter');
  const [currentVideoPath, setCurrentVideoPath] = useState<string | null>(null);
  const [workbenchMode, setWorkbenchMode] = useState<'temporal' | 'spatial'>('temporal');
  const [hasSpatialActive, setHasSpatialActive] = useState(false);
  const [compressionEdit, setCompressionEdit] = useState<{ record: PlanRecord; generation: number } | null>(null);
  const [cutterLoadRequest, setCutterLoadRequest] = useState<CutterLoadRequest | null>(null);
  const selectionIntent = React.useRef(0);
  const [globalToast, setGlobalToast] = useState<{ message: string; outputPath?: string } | null>(null);

  useEffect(() => {
    if (!window.electronAPI) return;
    const cleanupCompleted = window.electronAPI.onPlanCompleted?.((event) => {
        if (config.notifyOnExportComplete !== false) {
          const fileName = event.outputPath ? event.outputPath.split(/[\\/]/).pop() : '剪辑产物';
          setGlobalToast({
            message: event.record?.skipReason ?? `导出完成：${fileName}`,
            outputPath: event.outputPath,
          });
        }
    });

    return () => {
      if (cleanupCompleted) cleanupCompleted();
    };
  }, [config.notifyOnExportComplete]);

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
        else setGlobalToast({ message: '无法获取视频的完整路径，请使用桌面应用打开视频' });
      } catch (error) { setGlobalToast({ message: String(error) }); }
    }
    e.target.value = '';
  };

  // 从方案列表回载方案到工作台
  const handleLoadPlanIntoCutter = async (plan: PlanRecord) => {
    const generation = ++selectionIntent.current;
    try {
      const saved = await window.electronAPI?.loadPlan(plan.id);
      if (generation !== selectionIntent.current || !saved) return;
      if (saved.compressionOnly) {
        setCompressionEdit(previous => ({ record: saved, generation: (previous?.generation || 0) + 1 }));
        setActiveTab('compression'); return;
      }
      setCutterLoadRequest({ generation, selection: { kind: 'plan', record: saved } });
      setActiveTab('cutter');
    } catch (error) {
      if (generation === selectionIntent.current) setGlobalToast({ message: `载入方案失败：${String(error)}` });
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

      {/* 全局后台导出完成浮动卡片 (可一键定位产物) */}
      {globalToast && (
        <div className="absolute top-16 right-8 z-50 max-w-[420px] p-3.5 rounded-2xl bg-[#161b22]/95 border border-emerald-500/40 text-xs shadow-2xl backdrop-blur-md flex items-center justify-between gap-3 animate-in fade-in slide-in-from-top-3">
          <div className="flex items-center gap-2.5 min-w-0 text-emerald-200">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="truncate font-medium">{globalToast.message}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {globalToast.outputPath && (
              <button
                onClick={() => {
                  window.electronAPI?.showItemInFolder(globalToast.outputPath!);
                }}
                className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold flex items-center gap-1.5 transition-all active:scale-95 text-[11px]"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                <span>定位产物</span>
              </button>
            )}
            <button
              onClick={() => setGlobalToast(null)}
              className="text-zinc-400 hover:text-white text-xs px-1 hover:bg-white/10 rounded transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export const App: React.FC = () => <AppDataProvider><AppContent /></AppDataProvider>;
export default App;
