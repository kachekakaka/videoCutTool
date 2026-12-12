import fs from 'fs';
import path from 'path';
import { AppConfig, DEFAULT_APP_CONFIG } from '../../shared/types';
import { CompressConfig } from '../../shared/types';
import { resolveOutputBatch, resolveOutputDirectory } from './OutputPathResolver';
import { resolveFormats } from './MediaFormatResolver';
import { randomUUID } from 'node:crypto';
import { acquireDataDirectory, directoryIdentity } from './DataDirectoryLock';

function readOptional(file: string) {
  try { return fs.readFileSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function replaceJson(file: string, value: unknown, check?: () => void) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { flag: 'wx' });
    check?.();
    fs.renameSync(tmp, file);
  } finally { try { fs.unlinkSync(tmp); } catch {} }
}

function checkOriginal(file: string, bytes: Buffer) {
  if (!fs.readFileSync(file).equals(bytes)) throw new Error(`文件已变化，已停止覆盖：${file}`);
}

function backupOriginal(file: string, bytes: Buffer, backup: string) {
  fs.writeFileSync(backup, bytes, { flag: 'wx' });
  if (!fs.readFileSync(backup).equals(bytes)) throw new Error(`备份校验失败：${backup}`);
  checkOriginal(file, bytes);
}

export class DamagedConfig extends Error {
  readonly backup: string;
  constructor(readonly file: string, readonly bytes: Buffer) {
    super(`无法识别配置，已保留原文件：${file}`);
    this.backup = `${file}.${randomUUID()}.bak`;
  }
}

export class RecoveryCanceled extends Error {}

function desktopDefaults(directory: string): AppConfig {
  return { ...DEFAULT_APP_CONFIG, dataDirectory: directory, plansStoragePath: plansDirectoryFor(directory) };
}

function parseConfig(file: string, raw: Buffer, defaults: AppConfig) {
  let parsed;
  try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { throw new DamagedConfig(file, raw); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      Object.entries(defaults).some(([key, value]) => key in parsed && typeof parsed[key] !== typeof value) ||
      ('playbackVolume' in parsed && (!Number.isInteger(parsed.playbackVolume) || parsed.playbackVolume < 0 || parsed.playbackVolume > 100))) {
    throw new DamagedConfig(file, raw);
  }
  return { ...defaults, ...parsed, dataDirectory: defaults.dataDirectory, plansStoragePath: defaults.plansStoragePath };
}

function saveBinding(host: string, directory: string) {
  const file = path.join(host, 'workspace.json'), bytes = readOptional(file);
  const local = directoryIdentity(host) === directoryIdentity(directory);
  if (!bytes && local) return;
  if (bytes) {
    if (!local) {
      try { if (JSON.parse(bytes.toString()).dataDirectory === directory) return; } catch { /* 失效的指针也要备份。 */ }
    }
    backupOriginal(file, bytes, `${file}.${randomUUID()}.bak`);
  }
  if (local) fs.unlinkSync(file);
  else replaceJson(file, { dataDirectory: directory }, () => {
    if (bytes) checkOriginal(file, bytes);
    else if (readOptional(file)) throw new Error('绑定已变化，请重新选择');
  });
}

export function plansDirectoryFor(dataDirectory: string): string {
  return path.join(dataDirectory, 'plans');
}

export class ConfigService {
  private configPath: string;
  private currentConfig: AppConfig;
  private dataDir: string;

  constructor(dataDir: string = process.cwd(), configPath?: string, private mode: 'desktop' | 'cli' = 'desktop') {
    this.dataDir = path.resolve(dataDir);
    if (mode === 'desktop') ConfigService.assertDesktopDirectory(this.dataDir);
    else fs.mkdirSync(this.dataDir, { recursive: true });
    this.configPath = configPath || path.join(this.dataDir, 'config.json');
    this.currentConfig = this.loadOrCreateConfig();
  }
  private static assertDesktopDirectory(directory: string) {
    if (fs.statSync(path.join(directory, '.videocuttool-cli.json'), { throwIfNoEntry: false })) throw new Error('CLI 专用数据目录不能绑定到桌面，请选择独立目录');
  }

  static async openDesktopDirectory(exeDir: string, dataDir: string, selected: boolean,
    recover?: (problem: DamagedConfig) => Promise<boolean>, checkActive = () => {}) {
    const expected = directoryIdentity(dataDir);
    const lock = await acquireDataDirectory(dataDir);
    const check = () => {
      checkActive();
      if (lock.identity !== expected || directoryIdentity(dataDir) !== expected || directoryIdentity(lock.directory) !== expected) {
        throw new Error(`数据目录已变化，请重新选择：${dataDir}`);
      }
      ConfigService.assertDesktopDirectory(lock.directory);
    };
    try {
      check();
      let config: ConfigService;
      try { config = new ConfigService(lock.directory); }
      catch (error) {
        if (!selected || !recover || !(error instanceof DamagedConfig)) throw error;
        if (!await recover(error)) throw new RecoveryCanceled();
        check();
        backupOriginal(error.file, error.bytes, error.backup);
        try {
          replaceJson(error.file, desktopDefaults(lock.directory), () => { check(); checkOriginal(error.file, error.bytes); });
          config = new ConfigService(lock.directory);
        } catch (reason) { throw new Error(`重建失败，备份保留在 ${error.backup}。${String(reason)}`); }
      }
      check();
      let bindingError: string | undefined;
      if (selected) {
        try { saveBinding(exeDir, lock.directory); }
        catch (error) { bindingError = `未能记住本次选择，下次启动请检查数据目录。${String(error)}`; }
      }
      return { config, close: lock.close, bindingError };
    } catch (error) {
      await lock.close();
      throw error;
    }
  }

  /**
   * 探测指定基准目录（通常为可执行文件同级目录）是否已绑定有效数据目录
   */
  public static resolveDataDirectory(baseDir: string): { dataDir: string | null; isPointer: boolean } {
    const resolvedBase = path.resolve(baseDir);
    const workspaceConfig = path.join(resolvedBase, 'workspace.json');
    const raw = readOptional(workspaceConfig);
    if (raw) {
      let target: unknown;
      try {
        target = JSON.parse(raw.toString('utf-8'))?.dataDirectory;
      } catch { /* 无效绑定须由用户重新选择。 */ }
      if (typeof target === 'string' && path.isAbsolute(target) && !target.includes('\0')) {
        const targetDir = path.resolve(target);
        if (fs.statSync(targetDir, { throwIfNoEntry: false })?.isDirectory()) return { dataDir: targetDir, isPointer: resolvedBase !== targetDir };
      }
      return { dataDir: null, isPointer: true };
    }
    if (fs.statSync(path.join(resolvedBase, 'config.json'), { throwIfNoEntry: false })) {
      return { dataDir: resolvedBase, isPointer: false };
    }
    return { dataDir: null, isPointer: false };
  }

  public getDataDirectory(): string {
    return this.dataDir;
  }

  public getPlansDirectory(): string {
    return plansDirectoryFor(this.dataDir);
  }

  /** 只有确认文件不存在时才允许初始化。 */
  public loadOrCreateConfig(): AppConfig {
    const defaults = desktopDefaults(this.dataDir);
    if (this.mode === 'cli') Object.assign(defaults, { ffmpegPath: '', ffprobePath: '', notifyOnExportComplete: false });
    const raw = readOptional(this.configPath);
    if (raw) return parseConfig(this.configPath, raw, defaults);
    fs.writeFileSync(this.configPath, JSON.stringify(defaults, null, 2), { flag: 'wx' });
    return defaults;
  }

  /**
   * 获取当前有效配置
   */
  public getConfig(): AppConfig {
    return { ...this.currentConfig };
  }

  /**
   * 保存并更新配置
   */
  public saveConfig(newConfig: Partial<AppConfig>): AppConfig {
    const nextConfig = {
      ...this.currentConfig,
      ...newConfig,
    };
    replaceJson(this.configPath, nextConfig);
    this.currentConfig = nextConfig;
    return { ...this.currentConfig };
  }

  /**
   * 根据当前输出目录策略推导视频切片的输出路径
   */
  public resolveOutputPath(videoSourcePath: string, outputCount = 1, planTitle?: string): Promise<string> {
    return this.resolveSafeOutputPath(videoSourcePath, outputCount, planTitle);
  }

  /**
   * 安全解析输出路径（方案名在前、处理日期在后，自动避让同名文件与源文件物理冲突）
   * 格式规范：
   * - 有方案名：[方案名]原文件名_YYYYMMDD_HHmm.mp4 (合并) / [方案名]原文件名_seg01_YYYYMMDD_HHmm.mp4 (分段)
   * - 无方案名：原文件名_cut_YYYYMMDD_HHmm.mp4 (合并) / 原文件名_seg01_YYYYMMDD_HHmm.mp4 (分段)
   * @param videoSourcePath 源视频路径
   * @param outputCount 实际输出份数，整组避让后返回第一份的预定路径
   * @param planTitle 可选方案名称
   */
  public async resolveSafeOutputPath(
    videoSourcePath: string,
    outputCount = 1,
    planTitle?: string,
    compress?: CompressConfig,
    stripCover = true,
    streams: import('../../shared/types').MediaStreamInfo[] = [],
    precision?: import('../../shared/types').ExportPrecision
  ): Promise<string> {
    // 与方案最多 10000 个切点形成的输出份数上限一致。
    if (!Number.isSafeInteger(outputCount) || outputCount < 1 || outputCount > 10001) throw new Error('输出份数无效');
    // 路径仅为预定摘要；复用已载入的流信息，准确媒体检查留在实际执行。
    const extension = precision === 'frame' ? '.mp4' : resolveFormats(videoSourcePath, streams, compress, stripCover).outputExtension;
    return resolveOutputBatch({ directory: resolveOutputDirectory(videoSourcePath), source: videoSourcePath, extension, title: planTitle, count: outputCount, segmented: outputCount > 1 })[0];
  }

  public getConfigPath(): string {
    return this.configPath;
  }
}
