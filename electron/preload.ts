import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { AppConfig, CompressConfig, MediaMetadata, PlanRecord, PreviewSample, ExecutionStatus } from '../src/shared/types';
import type { ElectronAPI } from '../src/vite-env';

const subscribe = <T>(channel: string, callback: (value: T) => void) => {
  const handler = (_event: unknown, value: T) => callback(value);
  ipcRenderer.on(channel, handler); return () => { ipcRenderer.removeListener(channel, handler); };
};

contextBridge.exposeInMainWorld('electronAPI', {
  getStartupState: () => ipcRenderer.invoke('startup:state'),
  onStartupChanged: callback => subscribe('startup:changed', callback),
  answerRecovery: (id, choice) => ipcRenderer.invoke('startup:answer', id, choice),
  getPathForFile: async (file: File): Promise<string> => {
    const physical = webUtils.getPathForFile(file);
    if (!physical) throw new Error('无法获取拖入文件的物理路径');
    return ipcRenderer.invoke('media:registerDroppedFile', physical);
  },
  // 配置相关
  getConfig: (): Promise<AppConfig> => ipcRenderer.invoke('config:get'),
  saveConfig: (config: Partial<AppConfig>): Promise<AppConfig> => ipcRenderer.invoke('config:save', config),
  onConfigChanged: callback => subscribe('config:changed', callback),
  getConfigPath: (): Promise<string> => ipcRenderer.invoke('config:getPath'),
  resolveOutputPath: (videoPath, outputCount, planTitle, compress, stripCover, streams, precision) => ipcRenderer.invoke('config:resolveOutputPath', videoPath, outputCount, planTitle, compress, stripCover, streams, precision),

  // 媒体探测与对话框
  openVideoDialog: (): Promise<string | null> => ipcRenderer.invoke('dialog:openVideo'),
  openVideosDialog: () => ipcRenderer.invoke('dialog:openVideos'),
  inspectCompressionFile: (file, id) => ipcRenderer.invoke('compress:inspectFile', file, id),
  cancelCompressionInspection: id => ipcRenderer.invoke('compress:cancelInspection', id),
  saveCompressionPlan: request => ipcRenderer.invoke('compress:savePlan', request),
  selectDirectory: (defaultPath?: string): Promise<string | null> => ipcRenderer.invoke('dialog:selectDirectory', defaultPath),
  probeMedia: (filePath: string): Promise<MediaMetadata> => ipcRenderer.invoke('media:probe', filePath),
  probeBasic: (filePath, id) => ipcRenderer.invoke('media:probeBasic', filePath, id),
  probeKeyframes: (filePath, id) => ipcRenderer.invoke('media:probeKeyframes', filePath, id),
  cancelKeyframes: id => ipcRenderer.invoke('media:cancelKeyframes', id),
  adjacentFrame: (file, time, direction, id) => ipcRenderer.invoke('media:adjacentFrame', file, time, direction, id),
  frameBounds: (file, time, id) => ipcRenderer.invoke('media:frameBounds', file, time, id),
  prepareSeekIndex: (file, identity, id) => ipcRenderer.invoke('media:prepareSeekIndex', file, identity, id),
  confirmSeekIndex: id => ipcRenderer.invoke('media:confirmSeekIndex', id),
  releaseSeek: id => ipcRenderer.invoke('media:releaseSeek', id),
  preparePlayback: (file, convert, id) => ipcRenderer.invoke('media:preparePlayback', file, convert, id),
  cancelPlayback: id => ipcRenderer.invoke('media:cancelPlayback', id),
  releasePlayback: id => ipcRenderer.invoke('media:releasePlayback', id),
  openStream: (file, id) => ipcRenderer.invoke('media:openStream', file, id),
  openStreamPreparation: (file, id) => ipcRenderer.invoke('media:openStreamPreparation', file, id),
  streamPreparation: id => ipcRenderer.invoke('media:streamPreparation', id),
  streamStatus: id => ipcRenderer.invoke('media:streamStatus', id),
  streamProgress: id => ipcRenderer.invoke('media:streamProgress', id),
  streamFrame: (id, time, direction) => ipcRenderer.invoke('media:streamFrame', id, time, direction),
  closeStream: id => ipcRenderer.invoke('media:closeStream', id),
  repairTimeline: (file, id) => ipcRenderer.invoke('media:repairTimeline', file, id),
  cancelRepair: id => ipcRenderer.invoke('media:cancelRepair', id),
  confirmRepair: (id, approved) => ipcRenderer.invoke('media:confirmRepair', id, approved),
  onRepairConfirmation: callback => subscribe('media:repairConfirmation', callback),
  onRepairProgress: callback => subscribe('media:repairProgress', callback),
  onPreviewProgress: callback => subscribe('media:previewProgress', callback),

  // 降码与画质对比预览
  previewCompressionSamples: (videoPath: string, timestampsMs: number[], config: CompressConfig, id?: string): Promise<PreviewSample[]> =>
    ipcRenderer.invoke('compress:previewSamples', videoPath, timestampsMs, config, id ?? crypto.randomUUID()),
  cancelCompressionPreview: id => ipcRenderer.invoke('compress:cancelPreview', id),
  releaseCompressionPreview: id => ipcRenderer.invoke('compress:releasePreview', id),
  probeHardwareEncoder: config => ipcRenderer.invoke('compress:probeEncoder', config),

  // 执行裁剪与后台引擎
  submitDraft: (record: PlanRecord): Promise<{ queued: boolean; active: boolean }> => ipcRenderer.invoke('engine:submitDraft', record),
  onPlanStatusChanged: (callback: (event: { planId: string; status: ExecutionStatus; outputPath?: string; error?: string; record?: PlanRecord }) => void) => {
    const handler = (_event: any, data: any) => callback(data);
    ipcRenderer.on('plan:statusChanged', handler);
    return () => {
      ipcRenderer.removeListener('plan:statusChanged', handler);
    };
  },
  onPlanCompleted: (callback: (event: { planId: string; status: 'completed'; outputPath?: string; record?: PlanRecord }) => void) => {
    const handler = (_event: any, data: any) => callback(data);
    ipcRenderer.on('plan:completed', handler);
    return () => {
      ipcRenderer.removeListener('plan:completed', handler);
    };
  },

  // 方案管理
  listPlans: (): Promise<PlanRecord[]> => ipcRenderer.invoke('plan:list'),
  loadPlan: id => ipcRenderer.invoke('plan:load', id),
  sourceBinding: id => ipcRenderer.invoke('plan:sourceBinding', id),
  confirmSource: (id, token) => ipcRenderer.invoke('plan:confirmSource', id, token),
  getPlanDetails: () => ipcRenderer.invoke('plan:details'),
  refreshPlans: () => ipcRenderer.invoke('plan:refresh'),
  onPlanChanged: callback => subscribe('plan:changed', callback),
  getEngineState: () => ipcRenderer.invoke('engine:state'),
  onEngineStateChanged: callback => subscribe('engine:stateChanged', callback),
  retryPendingWrites: () => ipcRenderer.invoke('engine:retryPendingWrites'),
  savePlan: (record: PlanRecord): Promise<PlanRecord> => ipcRenderer.invoke('plan:save', record),
  deletePlan: (id: string): Promise<boolean> => ipcRenderer.invoke('plan:delete', id),
  executePlan: (id: string): Promise<{ success: boolean; message: string; queued?: boolean; active?: boolean }> => ipcRenderer.invoke('plan:execute', id),
  batchExecutePlans: (): Promise<{ total: number; queued: number }> => ipcRenderer.invoke('plan:batchExecute'),
  beginPlanBatch: () => ipcRenderer.invoke('plan:beginBatch'),
  applyPlanBatch: request => ipcRenderer.invoke('plan:applyBatch', request),
  showItemInFolder: (fullPath: string): Promise<void> => ipcRenderer.invoke('shell:showItemInFolder', fullPath),

  // 任务执行控制与调度管理
  pauseExecutionQueue: (): Promise<void> => ipcRenderer.invoke('engine:pauseQueue'),
  resumeExecutionQueue: (): Promise<void> => ipcRenderer.invoke('engine:resumeQueue'),
  setPriorityExecutionPlan: (planId: string) => ipcRenderer.invoke('engine:setPriorityPlan', planId),
  cancelPlanExecution: (planId: string) => ipcRenderer.invoke('plan:cancelExecution', planId),
  cancelAllPlanExecutions: () => ipcRenderer.invoke('plan:cancelAllExecutions'),
} satisfies ElectronAPI);
