import fs from 'fs/promises';
import { existsSync } from 'fs';
import { execFileSync } from 'child_process';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { CacheMaintenanceService } from '../src/main/services/CacheMaintenanceService';
import { MediaIndexService } from '../src/main/services/MediaIndexService';
import { clearProbeCache, resolveTool, setMediaIndexLookup } from '../src/main/services/MediaTools';
import { recoveryNal } from '../src/main/services/H264RecoveryPoint';
import { Mp4PreviewRequests } from '../src/main/services/Mp4PreviewRequests';
import { readSavedSeekIndex, writeSavedSeekIndex } from '../src/main/services/Mp4SeekCache';
import { frameIndexAt, frameMatches, seekInsideFrame } from '../src/shared/frameConfirmation';
import { caseDirectory } from './caseDirectory';
import { previewExtraBytes, readMp4SeekRange, type Mp4SeekOverlay } from '../src/main/services/Mp4SeekRange';

const ffmpeg = resolveTool('ffmpeg'), ffprobe = resolveTool('ffprobe');

describe('MP4 预览恢复点', () => {
  it('下一帧起点归下一帧，支持长展示帧和已证实的片头片尾', () => {
    const span = { start: 958.333, first: false, last: false, next: 1000 };
    expect(frameMatches(1000, 958.333, undefined, span)).toBe(false);
    expect(frameMatches(999, 958.333, undefined, span)).toBe(true);
    expect(frameMatches(1000, 1000.001)).toBe(true);
    expect(frameMatches(1000, 1016.667)).toBe(false);
    expect(frameMatches(1000, 0, undefined, { ...span, start: 0, next: 1200 })).toBe(true);
    expect(frameMatches(0, 42, undefined, { ...span, start: 42, first: true })).toBe(true);
    expect(frameMatches(0, 42, undefined, { ...span, start: 42 })).toBe(false);
    expect(frameMatches(1234, 1200, undefined, { start: 1200, first: false, last: true })).toBe(true);
    expect(frameMatches(1234, 1200, undefined, { start: 1200, first: false, last: false })).toBeUndefined();
    expect(frameMatches(1234, 1200, 1210)).toBe(false);
  });
  it('连续快进按目标时间查帧，旧画面、提前出现的下一帧和片尾前一帧都不能确认', () => {
    const points = Float64Array.of(80, 2966.667, 3000, 7933.333, 7966.667);
    expect(frameIndexAt(points, 0)).toBe(-1);
    expect(frameIndexAt(points, 3000)).toBe(2);
    expect(frameIndexAt(points, 5000)).toBe(2);
    expect(frameIndexAt(points, 7933.332)).toBe(3);
    expect(frameIndexAt(points, 8000)).toBe(4);
    const bounds = { start: 3000, next: 7933.333, first: false, last: false };
    expect(frameMatches(5000, 2966.667, undefined, bounds)).toBe(false);
    expect(frameMatches(5000, 7933.333, undefined, bounds)).toBe(false);
    expect(frameMatches(5000, 3000, undefined, bounds)).toBe(true);
    expect(frameMatches(8000, 7933.333, undefined, { start: 7966.667, first: false, last: true })).toBe(false);
    expect(seekInsideFrame(3000, 7933.333)).toBe(3001);
    expect(seekInsideFrame(3000, 3000.5)).toBe(3000.25);
    expect(seekInsideFrame(7966.667, 7966.667)).toBe(7966.667);
  });
  it.skipIf(!existsSync(ffmpeg) || !existsSync(ffprobe))('长展示帧跨越局部读取范围，快进和逐帧按同一份原片时间表定位', async () => {
    const dir = await caseDirectory(path.resolve('../videoCutTool_tmp/mp4-preview/unit'), 'frame-times-');
    const file = path.join(dir, '变帧率.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=12',
      '-vf', "select='not(between(t,3.01,7.9))'", '-fps_mode', 'vfr', '-c:v', 'libx264', '-g', '40', '-bf', '3',
      '-threads', '1', file], { windowsHide: true });
    const maintenance = new CacheMaintenanceService(path.join(dir, 'registry'));
    const { prober, streams } = new MediaIndexService(path.join(dir, 'data'), maintenance, ffprobe);
    const open = vi.spyOn(fs, 'open');
    try {
      const frame = await prober.frameBounds(file, 4000);
      expect(frame.start).toBe(3000);
      expect(frame.next).toBeCloseTo(7933.333333, 5);
      expect(await prober.frameBounds(file, 7000)).toEqual(frame);
      expect(await prober.adjacentFrame(file, frame.next!, -1)).toBe(3000);
      expect(await prober.adjacentFrame(file, 3000, 1)).toBe(frame.next);
      const last = await prober.frameBounds(file, 12000);
      expect(last.last).toBe(true);
      expect(last.start).toBeCloseTo(11966.666667, 5);
      expect(open.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
      // 替换同路径素材后不能继续用旧时间表。
      await fs.rename(file, path.join(dir, '原片.mp4'));
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=25:duration=5',
        '-c:v', 'libx264', '-threads', '1', file], { windowsHide: true });
      expect(await prober.frameBounds(file, 4001)).toMatchObject({ start: 4000, next: 4040 });
    } finally {
      open.mockRestore();
      await Promise.all([prober.shutdown(), streams.shutdown()]);
      await maintenance.close();
      setMediaIndexLookup(undefined);
      clearProbeCache();
    }
  }, 30000);
  const overlay: Mp4SeekOverlay = { anchors: [0], patches: [{ start: 1, bytes: Buffer.from('a') }] };
  it('试用地址只对对应请求生效，确认后分段可读，释放后可按版本重开', async () => {
    const pool = new Mp4PreviewRequests();
    await pool.run('1:2:a', async () => pool.stage('1:2:a', 'a.mp4', 'source', overlay));
    expect(pool.read('source')).toBeUndefined();
    expect(pool.read('source', '1:1:a')).toBeUndefined();
    expect(pool.read('other', '1:2:a')).toBeUndefined();
    expect(pool.read('source', '1:2:a')).toBe(overlay);
    await pool.confirm('1:2:a', async (file, identity) => {
      expect([file, identity]).toEqual(['a.mp4', 'source']);
    });
    expect(pool.read('source', '1:2:a')).toBe(overlay);
    await expect(pool.confirm('1:2:a', async () => {})).rejects.toThrow();
    pool.releaseOwner('1:2:');
    expect(pool.read('source', '1:2:a')).toBeUndefined();
    expect(pool.read('source')).toBe(overlay);
  });
  it('确认期间取消、原片变化、过期回执均不能进入共享索引', async () => {
    const pool = new Mp4PreviewRequests();
    for (const id of ['a', 'b']) await pool.run(id, async () => pool.stage(id, id, id, overlay));
    await expect(pool.confirm('a', async () => pool.release('a'))).rejects.toThrow();
    await expect(pool.confirm('b', async () => { throw new Error('原片变化'); })).rejects.toThrow('原片变化');
    pool.release('b');
    await expect(pool.confirm('b', async () => {})).rejects.toThrow();
    expect(pool.read('a')).toBeUndefined();
    expect(pool.read('b')).toBeUndefined();
  });
  it('窗口失效只取消归属它的任务，迟到的生成结果不能用于试播', async () => {
    const pool = new Mp4PreviewRequests();
    const old = pool.run('1:2:a', async signal => {
      await Promise.resolve();
      expect(signal.aborted).toBe(true);
      pool.stage('1:2:a', 'a.mp4', 'a', overlay);
    });
    const live = pool.run('1:3:b', async signal => { await Promise.resolve(); return signal.aborted; });
    pool.releaseOwner('1:2:');
    await expect(old).rejects.toThrow();
    expect(await live).toBe(false);
    expect(pool.read('a', '1:2:a')).toBeUndefined();
  });
  it('重启只接受已确认的新记录，旧文件不读取、不删除，版本和范围仍须匹配', async () => {
    const dir = await caseDirectory(path.resolve('../videoCutTool_tmp/20261212-素材路径与预览修复'), 'cache-');
    await writeSavedSeekIndex(dir, 'clip', overlay);
    const v3 = path.join(dir, 'preview-seek-v3.bin'), v2 = path.join(dir, 'preview-seek-v2.bin');
    expect(await readSavedSeekIndex(dir, 'clip', 2)).toEqual(overlay);
    expect(await readSavedSeekIndex(dir, 'changed', 2)).toBeUndefined();
    expect(await readSavedSeekIndex(dir, 'clip', 1)).toBeUndefined();
    await fs.rename(v3, v2);
    expect(await readSavedSeekIndex(dir, 'clip', 2)).toBeUndefined();
    expect((await fs.stat(v2)).size).toBeGreaterThan(0);
  });
  it('按任意字节范围读取虚拟标记及其前后的原片数据', async () => {
    const parent = path.resolve('../videoCutTool_tmp');
    await fs.mkdir(parent, { recursive: true });
    const directory = await fs.mkdtemp(path.join(parent, 'seek-range-'));
    const file = path.join(directory, 'sample.bin');
    try {
      await fs.writeFile(file, 'abcdef');
      const index: Mp4SeekOverlay = {
        anchors: [0], patches: [{ start: 2, bytes: Buffer.from('CD') }],
        insertions: { offsets: [0, 2, 5], prefix: Buffer.from('!+') },
      };
      const expected = '!+ab!+CDe!+f';
      expect(6 + previewExtraBytes(index)).toBe(expected.length);
      for (let start = 0; start < expected.length; start++) {
        for (let end = start; end < expected.length; end++) {
          const chunks: Buffer[] = [];
          for await (const chunk of readMp4SeekRange(file, index, 6, start, end)) chunks.push(chunk);
          expect(Buffer.concat(chunks).toString()).toBe(expected.slice(start, end + 1));
        }
      }
    } finally {
      await fs.rm(file, { force: true });
      await fs.rmdir(directory);
    }
  });

  it('片中只接受单参考、逐行、滑动窗口的完整参考 I 切片头', () => {
    // 构造最小的 SPS/PPS 与切片头，帧号四位，POC 类型 2。
    const bits = (header: number, fields: string) => {
      const data = (fields + '1').padEnd(Math.ceil((fields.length + 1) / 8) * 8, '0');
      return Buffer.from([header, ...data.match(/.{8}/g)!.map(byte => parseInt(byte, 2))]);
    };
    const sps = bits(0x67, '01000010' + '0000000000011110' + '11' + '011' + '010' + '0' + '111');
    const pps = bits(0x68, '11' + '00' + '111' + '000' + '111' + '000');
    const avc = Buffer.concat([Buffer.from([1, 66, 0, 30, 255, 225, 0, sps.length]), sps, Buffer.from([1, 0, pps.length]), pps]);
    const slice = (ref: number, type: string, adaptive: string) => bits(ref, '1' + type + '1' + '0001' + adaptive);
    expect(recoveryNal(avc, slice(0x61, '011', '0'), 4, false)).toBeDefined();
    expect(recoveryNal(avc, slice(0x61, '1', '0'), 4, false)).toBeUndefined();
    expect(recoveryNal(avc, slice(0x01, '011', '0'), 4, false)).toBeUndefined();
    expect(recoveryNal(avc, slice(0x61, '011', '1'), 4, false)).toBeUndefined();
    expect(recoveryNal(avc, Buffer.from([0x61]), 4, false)).toBeUndefined();
  });
});
