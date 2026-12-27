import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { fileIdentityAsync, ProbedFile } from './MediaTools';
import { CacheMaintenanceService, externalTemporaryDirectory } from './CacheMaintenanceService';

export interface MediaIndexRecord { version: 1; id: string; identity: string; source: string; kind: 'stream' | 'frames'; info: ProbedFile; usable: boolean; }
/** 完整索引是用户数据；记录发布是完成标志，目录可重建，没有淘汰或删除入口。 */
export class MediaIndexStore {
  readonly directory: string;
  private entries = new Map<string, MediaIndexRecord>();
  private ambiguous = new Set<string>();
  private failures = new Map<string, { identity?: string; message: string }>();
  private rechecks = new Map<string, Promise<void>>();
  private writes = new Map<string, Promise<MediaIndexRecord>>();
  private activeReads = new Map<string, Set<Promise<unknown>>>();
  readonly ready: Promise<void>;
  private diagnostics: string[] = [];
  get issues() { return [...this.diagnostics, ...Array.from(this.failures.values(), failure => failure.message)]; }
  onIssuesChanged?: () => void;
  constructor(dataDirectory: string, private readonly maintenance: CacheMaintenanceService) {
    this.directory = path.join(dataDirectory, 'media-index');
    this.ready = this.initialize().catch(error => {
      this.diagnostics.push(`索引目录无法读取，文件已保留，不自动重新扫描：${String(error)}`);
      throw error;
    });
  }
  private async initialize() {
    await fs.promises.mkdir(this.directory, { recursive: true });
    const names = (await fs.promises.readdir(this.directory)).filter(name => /^[a-f0-9-]{36}$/.test(name));
    await this.loadRecords(names, true);
  }
  private async loadRecords(names: string[], initial = false) {
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, names.length) }, async () => {
      while (cursor < names.length) {
        const id = names[cursor++];
        if (initial) { await this.loadRecord(id); continue; }
        if (!this.failures.has(id)) continue;
        const pending = this.rechecks.get(id);
        if (pending) { await pending; continue; }
        const previous = this.failures.get(id);
        const read = this.loadRecord(id).then(() => {
          if (this.failures.get(id)?.message !== previous?.message) this.onIssuesChanged?.();
        }).finally(() => this.rechecks.delete(id));
        this.rechecks.set(id, read);
        await read;
      }
    }));
  }
  private async loadRecord(id: string) {
    let identity: string | undefined;
    try {
      const r = JSON.parse(await fs.promises.readFile(path.join(this.directory, id, 'record.json'), 'utf8')) as MediaIndexRecord;
      if (r.version !== 1 || r.id !== id || typeof r.identity !== 'string' || !r.identity || typeof r.source !== 'string') throw new Error('索引记录无效');
      identity = r.identity;
      if (typeof r.usable !== 'boolean' || !['stream', 'frames'].includes(r.kind) || !Number.isFinite(r.info?.durationMs) || !(r.info.durationMs > 0) || !Array.isArray(r.info.streams) || !r.info.origin || !r.info.timeBase) throw new Error('索引摘要无效');
      await fs.promises.access(path.join(this.directory, id, 'data.json'));
      this.failures.delete(id);
      if (this.entries.has(identity) || this.ambiguous.has(identity)) {
        this.entries.delete(identity);
        this.ambiguous.add(identity);
        this.diagnostics.push(`${id} 存在重复源版本，已停止复用，文件保留`);
      } else this.entries.set(identity, r);
    } catch (error) {
      this.failures.set(id, { identity, message: `索引 ${id} 无法读取，文件已保留，不自动重新扫描：${String(error)}` });
    }
  }
  private lookup(identity: string) {
    if (this.ambiguous.has(identity)) throw new Error('同一素材存在多个完整索引，无法确认唯一结果；文件均已保留');
    const record = this.entries.get(identity);
    let uncertain = false;
    for (const failure of this.failures.values()) {
      if (failure.identity === identity) throw new Error(failure.message);
      if (!record && !failure.identity) uncertain = true;
    }
    return { record, uncertain };
  }
  private requireKnown(result: ReturnType<MediaIndexStore['lookup']>) {
    if (result.uncertain) throw new Error('存在无法确认归属的索引记录，文件已保留；不自动重新扫描，请先检查索引读取错误');
    return result.record;
  }
  async find(file: string, recheck = false) {
    return this.requireKnown(await this.resolve(file, recheck));
  }
  async resolve(file: string, recheck = false) {
    await this.ready;
    const identity = await fileIdentityAsync(file);
    if (recheck && this.failures.size && !this.ambiguous.has(identity)) {
      const missing = !this.entries.has(identity);
      const ids = Array.from(this.failures).filter(([, failure]) => failure.identity === identity || (missing && !failure.identity)).map(([id]) => id);
      if (ids.length) await this.loadRecords(ids);
    }
    const pending = this.writes.get(identity);
    if (pending) {
      await pending;
      if (await fileIdentityAsync(file) !== identity) throw new Error('等待索引期间素材发生变化，请重新打开');
    }
    return this.lookup(identity);
  }
  async read<T>(record: MediaIndexRecord, validate?: (value: T) => boolean): Promise<T> {
    while (this.writes.has(record.identity)) await this.writes.get(record.identity)!.catch(() => {});
    const pending = (async () => {
      try {
        const value = JSON.parse(await fs.promises.readFile(path.join(this.directory, record.id, 'data.json'), 'utf8')) as T;
        if (validate && !validate(value)) throw new Error('索引数据结构或源绑定无效');
        return value;
      }
      catch (error) {
        const message = `索引 ${record.id} 数据无法读取，文件已保留，不自动重新扫描：${String(error)}`;
        if (this.entries.get(record.identity) === record) this.entries.delete(record.identity);
        this.failures.set(record.id, { identity: record.identity, message });
        this.onIssuesChanged?.();
        throw new Error(message);
      }
    })();
    const readers = this.activeReads.get(record.identity) ?? new Set<Promise<unknown>>();
    this.activeReads.set(record.identity, readers);
    readers.add(pending);
    try { return await pending; }
    finally {
      readers.delete(pending);
      if (!readers.size) this.activeReads.delete(record.identity);
    }
  }
  async publish(file: string, identity: string, kind: MediaIndexRecord['kind'], info: ProbedFile, data: unknown, replace?: MediaIndexRecord): Promise<MediaIndexRecord> {
    await this.ready;
    if (await fileIdentityAsync(file) !== identity) throw new Error('原片变化，索引不能发布');
    const hit = this.requireKnown(this.lookup(identity));
    if (hit && hit !== replace) return hit;
    if (replace && (replace.identity !== identity || hit !== replace)) throw new Error('待升级的索引记录已变化，未覆盖原索引');
    const pending = this.writes.get(identity); if (pending) return pending;
    const task = (async () => {
      const record: MediaIndexRecord = { version: 1, id: replace ? replace.id : randomUUID(), identity, source: path.resolve(file), kind, info, usable: !(data as { discontinuity?: string }).discontinuity };
      const dataDirectory = await fs.promises.realpath(path.dirname(this.directory));
      const { dev, ino } = await fs.promises.stat(dataDirectory, { bigint: true });
      const indexVolume = (await fs.promises.stat(this.directory, { bigint: true })).dev;
      const external = externalTemporaryDirectory(dataDirectory);
      await fs.promises.mkdir(external, { recursive: true });
      const temporary = (await fs.promises.stat(external, { bigint: true })).dev === indexVolume
        ? await fs.promises.realpath(external)
        : path.join(await fs.promises.realpath(this.directory), 'videoCutTool_tmp');
      const staging = path.join(temporary, `data-${dev}-${ino}`);
      const maintenance = this.maintenance;
      const root = path.join(staging, 'index-staging', 'managed');
      const releaseRoot = await maintenance.acquireOutputRoot(root);
      let directory: string | undefined;
      let published = false;
      try {
        const taskDirectory = await maintenance.create(root, 'task', '');
        directory = taskDirectory;
        const write = async (name: string, value: unknown) => { const file = path.join(taskDirectory, name); await maintenance.allowTaskFile(taskDirectory, file); const h = await fs.promises.open(file, 'wx'); try { await h.writeFile(JSON.stringify(value)); await h.sync(); } finally { await h.close(); } };
        await write('data.json', data);
        if (await fileIdentityAsync(file) !== identity) throw new Error('原片变化，索引未发布');
        await write('record.json', record);
        const target = path.join(this.directory, record.id);
        if (replace) {
          // 等待在途读取结束后再原地替换；先更新 record.json 再更新 data.json，中断时旧版 data.json 仍可幂等重试。
          const readers = this.activeReads.get(identity);
          if (readers?.size) await Promise.allSettled([...readers]);
          await fs.promises.rename(path.join(taskDirectory, 'record.json'), path.join(target, 'record.json'));
          await fs.promises.rename(path.join(taskDirectory, 'data.json'), path.join(target, 'data.json'));
        } else {
          // 同盘目录重命名同时发布数据与完成记录；发布前的半成品留在登记任务目录。
          await fs.promises.rename(taskDirectory, target);
          published = true;
        }
        this.entries.set(identity, record);
        return record;
      } finally {
        try {
          if (directory) await maintenance.finishTask(directory, false, published)
            .catch(error => console.warn('索引暂存登记清理失败：', error));
        } finally {
          await releaseRoot();
        }
      }
    })().finally(() => this.writes.delete(identity));
    this.writes.set(identity, task); return task;
  }
}
