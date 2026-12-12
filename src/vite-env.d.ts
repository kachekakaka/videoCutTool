/// <reference types="vite/client" />

import { AppConfig, MediaMetadata, PlanRecord, CompressConfig, PreviewSample, PlanChange, PlanListResult, EngineState, ExecutionStatus, PreviewProgress, CompressionFile, CompressionSaveRequest, SelectedVideo, ExecutionCancelResult, ExecutionCancelAllResult } from './shared/types';

export interface ElectronAPI {
  getStartupState: () => Promise<import('./shared/types').StartupState>;
  onStartupChanged: (callback: (state: import('./shared/types').StartupState) => void) => () => void;
  answerRecovery: (id: string, choice: import('./shared/types').RecoveryChoice) => Promise<void>;
  getPathForFile: (file: File) => Promise<string>;
  // 配置
  getConfig: () => Promise<AppConfig>;
  saveConfig: (config: Partial<AppConfig>) => Promise<AppConfig>;
  onConfigChanged: (callback: (config: AppConfig) => void) => () => void;
  getConfigPath: () => Promise<string>;
  resolveOutputPath: (videoPath: string, outputCount?: number, planTitle?: string, compress?: CompressConfig, stripCover?: boolean, streams?: import('./shared/types').MediaStreamInfo[], precision?: import('./shared/types').ExportPrecision) => Promise<string>;

  // 媒体探测与对话框
  openVideoDialog: () => Promise<string | null>;
  openVideosDialog: () => Promise<SelectedVideo[]>;
  inspectCompressionFile: (file: string, id: string) => Promise<CompressionFile>;
  cancelCompressionInspection: (id: string) => Promise<void>;
  saveCompressionPlan: (request: CompressionSaveRequest) => Promise<PlanRecord>;
  selectDirectory: (defaultPath?: string) => Promise<string | null>;
  probeMedia: (filePath: string) => Promise<MediaMetadata>;
  probeBasic: (filePath: string, id: string) => Promise<MediaMetadata>;
  probeKeyframes: (filePath: string, id: string) => Promise<Pick<MediaMetadata, 'filePath' | 'sourceIdentity' | 'keyframes'>>;
  cancelKeyframes: (id: string) => Promise<void>;
  adjacentFrame: (file: string, time: number, direction: -1 | 1, id: string) => Promise<number>;
  frameBounds: (file: string, time: number, id: string) => Promise<import('./shared/frameConfirmation').FrameBounds>;
  prepareSeekIndex: (file: string, identity: string, id: string) => Promise<{ identity: string; anchors: number[] } | null>;
  confirmSeekIndex: (id: string) => Promise<void>;
  releaseSeek: (id: string) => Promise<void>;
  preparePlayback: (file: string, convert: boolean, id: string) => Promise<{ path?: string; needsConversion?: boolean; timeOffsetMs?: number }>;
  cancelPlayback: (id: string) => Promise<void>;
  releasePlayback: (id: string) => Promise<void>;
  openStream: (file: string, id: string) => Promise<import('./shared/streamPlayback').StreamPlaybackSnapshot | null>;
  openStreamPreparation: (file: string, id: string) => Promise<import('./shared/streamPlayback').StreamPreparationSnapshot | null>;
  streamPreparation: (id: string) => Promise<import('./shared/streamPlayback').StreamPreparationSnapshot>;
  streamStatus: (id: string) => Promise<import('./shared/streamPlayback').StreamPlaybackSnapshot>;
  streamProgress: (id: string) => Promise<import('./shared/streamPlayback').StreamPreparationStatus>;
  streamFrame: (id: string, time: number, direction: -1 | 0 | 1) => Promise<import('./shared/streamPlayback').StreamFrameTarget>;
  closeStream: (id: string) => Promise<void>;
  repairTimeline: (file: string, id: string) => Promise<import('./shared/timelineRepair').TimelineRepairResult>;
  cancelRepair: (id: string) => Promise<void>;
  confirmRepair: (id: string, approved: boolean) => Promise<void>;
  onRepairConfirmation: (callback: (confirmation: import('./shared/timelineRepair').TimelineRepairConfirmation) => void) => () => void;
  onRepairProgress: (callback: (progress: import('./shared/timelineRepair').TimelineRepairProgress) => void) => () => void;
  releaseCompressionPreview: (id: string) => Promise<void>;
  onPreviewProgress: (callback: (progress: PreviewProgress) => void) => () => void;

  // 降码与画质对比预览
  previewCompressionSamples: (
    videoPath: string,
    timestampsMs: number[],
    config: CompressConfig,
    requestId?: string
  ) => Promise<PreviewSample[]>;
  cancelCompressionPreview: (id: string) => Promise<void>;
  probeHardwareEncoder: (config?: CompressConfig) => Promise<'cpu' | 'nvenc' | 'qsv'>;

  // 剪辑执行与后台引擎
  submitDraft: (record: PlanRecord) => Promise<{ queued: boolean; active: boolean; contentRevision?: string }>;
  onPlanStatusChanged: (callback: (event: { planId: string; status: ExecutionStatus; outputPath?: string; error?: string; record?: PlanRecord }) => void) => () => void;
  onPlanCompleted: (callback: (event: { planId: string; status: 'completed'; outputPath?: string; record?: PlanRecord }) => void) => () => void;

  // 方案管理
  listPlans: () => Promise<PlanRecord[]>;
  loadPlan: (id: string) => Promise<PlanRecord>;
  sourceBinding: (id: string) => Promise<{ record: PlanRecord; identity: string; token?: string; fileInfo?: { size: number; modifiedAt: string } }>;
  confirmSource: (id: string, token: string) => Promise<PlanRecord>;
  getPlanDetails: () => Promise<PlanListResult>;
  refreshPlans: () => Promise<PlanListResult>;
  onPlanChanged: (callback: (change: PlanChange) => void) => () => void;
  getEngineState: () => Promise<EngineState>;
  onEngineStateChanged: (callback: (state: EngineState) => void) => () => void;
  retryPendingWrites: () => Promise<void>;
  savePlan: (record: PlanRecord) => Promise<PlanRecord>;
  deletePlan: (id: string) => Promise<boolean>;
  executePlan: (id: string) => Promise<{ success: boolean; message: string; queued?: boolean; active?: boolean }>;
  batchExecutePlans: () => Promise<{ total: number; queued: number; errors?: string[] }>;
  beginPlanBatch: () => Promise<number>;
  applyPlanBatch: (request: import('./shared/planBatch').PlanBatchRequest) => Promise<import('./shared/planBatch').PlanBatchResult>;
  showItemInFolder: (fullPath: string) => Promise<void>;

  // 任务执行控制与调度管理
  pauseExecutionQueue: () => Promise<void>;
  resumeExecutionQueue: () => Promise<void>;
  setPriorityExecutionPlan: (planId: string) => Promise<{ success: boolean; message?: string }>;
  cancelPlanExecution: (planId: string) => Promise<ExecutionCancelResult>;
  cancelAllPlanExecutions: () => Promise<ExecutionCancelAllResult>;
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI;
  }
}
