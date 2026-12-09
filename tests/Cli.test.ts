import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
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
      expect(() => ConfigService.setupDataDirectory(host, directory)).toThrow('CLI');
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
      const independent = await ConfigService.openDesktopDirectory(secondHost, path.join(directory, 'independent'), false);
      await independent.close();
      await expect(acquireCliDirectory(alias)).rejects.toMatchObject({ code: 'DIRECTORY_BUSY' });
    } finally { await first.close(); }
    const second = await ConfigService.openDesktopDirectory(secondHost, alias, true);
    try { expect(second.config.getConfig().notifyOnExportComplete).toBe(false); }
    finally { await second.close(); }
  });
});
