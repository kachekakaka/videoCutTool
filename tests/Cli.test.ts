import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { parseArguments } from '../src/main/cli/arguments';
import { acquireCliDirectory } from '../src/main/cli/DataDirectory';
import { ConfigService } from '../src/main/services/ConfigService';
import { caseDirectory } from './caseDirectory';

const root = path.resolve('../videoCutTool_tmp/20261117-cli/unit');
const common = ['--input', path.join(root, '中文 空格 & [原片].mp4'), '--output', path.join(root, '成品.mp4'), '--data-dir', path.join(root, 'data')];
describe('CLI 参数和数据目录', () => {
  it('帮助和版本仅解析，不创建目录；中文和特殊字符保持原值', () => {
    expect(parseArguments(['--help'])).toEqual({ kind: 'help' });
    expect(parseArguments(['--version'])).toEqual({ kind: 'version' });
    expect(parseArguments(['compress', ...common])).toMatchObject({ kind: 'task', request: { inputPath: common[1], compress: { preset: 'balanced', encoder: 'auto' } } });
  });
  it.each([
    ['compress', ...common, '--unknown'], ['compress', ...common, '--input', common[1]],
    ['compress', ...common, '--encoder'], ['compress', ...common, '--crf', '24'],
    ['compress', ...common, '--preset', 'custom', '--crf', '52'], ['compress', ...common, '--preset', 'custom', '--max-height', '1'],
    ['compress', ...common, '--encoder', 'invalid'], ['cut', ...common],
    ['compress', ...common, '--target-percent', '0'], ['compress', ...common, '--target-percent', '101'],
    ['compress', ...common, '--preset', 'custom', '--crf', '28', '--target-percent', '60'],
    ['cut', ...common, '--range', '10:10'], ['cut', ...common, '--range', '-1:10'],
    ['cut', ...common, '--range', '0:10', '--range', '9:20'], ['cut', ...common, '--range', '0:1.5'],
    ['cut', ...common, '--range', '0:10', '--preset', 'balanced'], ['--help', ...common],
    ['compress', '--input', 'relative.mp4', ...common.slice(2)],
  ])('拒绝非法命令 %j', (...args) => { expect(() => parseArguments(args)).toThrow(); });
  it('允许 custom 和顺序相邻区间', () => {
    expect(parseArguments(['compress', ...common, '--preset', 'custom', '--crf', '24', '--max-height', '1080'])).toMatchObject({ request: { compress: { crf: 24, maxHeight: 1080 } } });
    expect(parseArguments(['cut', ...common, '--range', '0:10', '--range', '10:20'])).toMatchObject({ request: { ranges: [{ startMs: 0, endMs: 10 }, { startMs: 10, endMs: 20 }] } });
  });
  it('OS 锁拒绝并发和目录别名，释放后可重取；桌面/CLI 目录双向隔离', async () => {
    const base = await caseDirectory(root, 'lock-');
    const host = path.join(base, 'host'), directory = path.join(base, 'data'), alias = path.join(base, 'alias'), desktop = path.join(base, 'desktop');
    await Promise.all([host, directory, desktop].map(item => fs.promises.mkdir(item)));
    await fs.promises.symlink(directory, alias, 'junction');
    const first = await acquireCliDirectory(directory);
    try {
      await expect(acquireCliDirectory(alias)).rejects.toMatchObject({ code: 'DIRECTORY_BUSY' });
      expect(() => new ConfigService(directory)).toThrow('CLI');
      const cliConfig = new ConfigService(directory, undefined, 'cli').getConfig();
      expect(cliConfig.ffmpegPath).toBe(''); expect(cliConfig.ffprobePath).toBe('');
      expect(cliConfig.plansStoragePath).toBe(path.join(directory, 'plans'));
      expect(fs.existsSync(path.join(host, 'workspace.json'))).toBe(false);
    } finally { await first.close(); }
    const second = await acquireCliDirectory(alias); await second.close();
    new ConfigService(desktop);
    await expect(acquireCliDirectory(desktop)).rejects.toMatchObject({ code: 'DATA_DIRECTORY_INVALID' });
  });
  it('resolveDataDirectory 只认 workspace.json 为外部指针，同级 config.json 只作自包含目录', async () => {
    const dir = await caseDirectory(root, 'resolve-');
    const host = path.join(dir, 'host'), external = path.join(dir, 'external');
    await Promise.all([host, external].map(item => fs.promises.mkdir(item)));
    expect(ConfigService.resolveDataDirectory(host)).toEqual({ dataDir: null, isPointer: false });
    await fs.promises.writeFile(path.join(host, 'config.json'), JSON.stringify({ dataDirectory: external }));
    expect(ConfigService.resolveDataDirectory(host)).toEqual({ dataDir: host, isPointer: false });
    await fs.promises.writeFile(path.join(host, 'workspace.json'), JSON.stringify({ dataDirectory: external }));
    expect(ConfigService.resolveDataDirectory(host)).toEqual({ dataDir: external, isPointer: true });
    await fs.promises.rm(external, { recursive: true });
    expect(ConfigService.resolveDataDirectory(host)).toEqual({ dataDir: null, isPointer: true });
  });
  it.each(['{', 'null', '[]', '{"playbackVolume":"5"}', '{"autoConcatSingleFile":1}'])('损坏配置 %s 只在重新选择并确认后备份重建', async raw => {
    const host = await caseDirectory(root, 'recover-'), file = path.join(host, 'config.json');
    fs.writeFileSync(file, raw);
    const decision = vi.fn(async () => true);
    await expect(ConfigService.openDesktopDirectory(host, host, false, decision)).rejects.toThrow('已保留');
    expect(decision).not.toHaveBeenCalled();
    await expect(ConfigService.openDesktopDirectory(host, host, true, async () => false)).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
    const opened = await ConfigService.openDesktopDirectory(host, host, true, decision);
    try {
      expect(decision).toHaveBeenCalledTimes(1);
      const backup = fs.readdirSync(host).find(name => name.endsWith('.bak'))!;
      expect(fs.readFileSync(path.join(host, backup))).toEqual(Buffer.from(raw));
      expect(opened.config.getConfig()).toMatchObject({ dataDirectory: host, plansStoragePath: path.join(host, 'plans') });
    } finally { await opened.close(); }
  });
  it('备份文件已占用或确认期间配置发生变化时不覆盖，异常后可再次取锁', async () => {
    const host = await caseDirectory(root, 'changed-'), file = path.join(host, 'config.json');
    fs.writeFileSync(file, '损坏');
    await expect(ConfigService.openDesktopDirectory(host, host, true, async problem => {
      fs.writeFileSync(problem.backup, '已占用'); return true;
    })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(file, 'utf8')).toBe('损坏');
    await expect(ConfigService.openDesktopDirectory(host, host, true, async () => {
      fs.writeFileSync(file, '{"playbackVolume":17}'); return true;
    })).rejects.toThrow('文件已变化');
    const opened = await ConfigService.openDesktopDirectory(host, host, false);
    try { expect(opened.config.getConfig().playbackVolume).toBe(17); } finally { await opened.close(); }
  });
  it('按最终选择改绑或解绑，有效与损坏指针均留存原件，目录消失时不补建', async () => {
    const host = await caseDirectory(root, 'binding-'), pointer = path.join(host, 'workspace.json');
    const a = path.join(host, 'a'), b = path.join(host, 'b');
    fs.mkdirSync(a); fs.mkdirSync(b);
    fs.writeFileSync(path.join(a, 'config.json'), '损坏');
    fs.writeFileSync(pointer, JSON.stringify({ dataDirectory: a }));
    const original = fs.readFileSync(pointer);
    expect(ConfigService.resolveDataDirectory(host).dataDir).toBe(a);
    for (const chosen of [host, b, host]) {
      const opened = await ConfigService.openDesktopDirectory(host, chosen, true);
      await opened.close();
      expect(ConfigService.resolveDataDirectory(host).dataDir).toBe(chosen);
    }
    expect(fs.readdirSync(host).some(name => name.endsWith('.bak') && fs.readFileSync(path.join(host, name)).equals(original))).toBe(true);
    expect(fs.readFileSync(path.join(a, 'config.json'), 'utf8')).toBe('损坏');
    fs.writeFileSync(pointer, '{}');
    await (await ConfigService.openDesktopDirectory(host, host, true)).close();
    expect(fs.existsSync(pointer)).toBe(false);
    const missing = path.join(host, 'missing');
    await expect(ConfigService.openDesktopDirectory(host, missing, false)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.existsSync(missing)).toBe(false);
    await (await acquireCliDirectory(missing)).close();
  });
  it('工作区指针写入失败时提示未记住选择并保留旧值', async () => {
    const host = await caseDirectory(root, 'pointer-fail-'), data = path.join(host, 'data');
    fs.mkdirSync(data); fs.writeFileSync(path.join(host, 'workspace.json'), '{}');
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('写保护'); });
    try {
      const opened = await ConfigService.openDesktopDirectory(host, data, true);
      try {
        expect(opened.bindingError).toContain('未能记住');
        expect(fs.readFileSync(path.join(host, 'workspace.json'), 'utf8')).toBe('{}');
      } finally { await opened.close(); }
    } finally { rename.mockRestore(); }
  });
  it('不同桌面宿主共享数据目录锁，第二个宿主不会写入工作区指向', async () => {
    const directory = await caseDirectory(root, 'desktop-lock-');
    const firstHost = path.join(directory, 'first'), secondHost = path.join(directory, 'second');
    const data = path.join(directory, 'data'), alias = path.join(directory, 'alias');
    await Promise.all([firstHost, secondHost, data].map(item => fs.promises.mkdir(item)));
    await fs.promises.symlink(data, alias, 'junction');
    const first = await ConfigService.openDesktopDirectory(firstHost, data, true);
    try {
      first.config.saveConfig({ notifyOnExportComplete: false });
      await expect(ConfigService.openDesktopDirectory(secondHost, alias, true)).rejects.toMatchObject({ code: 'DIRECTORY_BUSY' });
      expect(fs.existsSync(path.join(secondHost, 'workspace.json'))).toBe(false);
      await fs.promises.mkdir(path.join(directory, 'independent'));
      const independent = await ConfigService.openDesktopDirectory(secondHost, path.join(directory, 'independent'), false);
      await independent.close();
      await expect(acquireCliDirectory(alias)).rejects.toMatchObject({ code: 'DIRECTORY_BUSY' });
    } finally { await first.close(); }
    const second = await ConfigService.openDesktopDirectory(secondHost, alias, true);
    try { expect(second.config.getConfig().notifyOnExportComplete).toBe(false); }
    finally { await second.close(); }
  });
});
