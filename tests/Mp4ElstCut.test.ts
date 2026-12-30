import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { ConfigService } from '../src/main/services/ConfigService';
import { FRAME_INDEX_VERSION } from '../src/main/services/KeyframeProber';
import { clearProbeCache, fileIdentityAsync, probeFile, resolveTool } from '../src/main/services/MediaTools';
import { readMp4FrameTimes } from '../src/main/services/Mp4Index';
import { ProcessingRuntime } from '../src/main/services/ProcessingRuntime';
import { ProcessingTaskService } from '../src/main/services/ProcessingTaskService';
import { caseDirectory } from './caseDirectory';

const ffmpeg = resolveTool('ffmpeg'), ffprobe = resolveTool('ffprobe');
const available = fs.existsSync(ffmpeg) && fs.existsSync(ffprobe);
const probe = (...args: string[]) => JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-of', 'json', ...args], { encoding: 'utf8', maxBuffer: 64 << 20 }));
const frameCrcs = (file: string) => execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-map', '0:v:0', '-f', 'framecrc', '-'], { encoding: 'utf8', maxBuffer: 64 << 20 })
  .split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(',').pop()!.trim());

function createDelayedVideoMp4(output: string, options: { delaySeconds: string; rate?: number; gop?: number; timescale?: number } = { delaySeconds: '0.033' }) {
  const rate = options.rate ?? 30, gop = options.gop ?? 30;
  const timescaleArgs = options.timescale ? ['-video_track_timescale', String(options.timescale)] : [];
  // 音频从 0 开始，视频延迟 delaySeconds，FFmpeg 默认按 mvhd.timescale=1000 写出带空编辑段的 elst。
  execFileSync(ffmpeg, [
    '-v', 'error',
    '-itsoffset', options.delaySeconds,
    '-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=${rate}:duration=6`,
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-g', String(gop), '-bf', '3', '-x264-params', 'b-adapt=0:scenecut=0', '-threads', '1',
    '-fps_mode:v:0', 'passthrough',
    ...timescaleArgs,
    '-c:a', 'aac',
    '-shortest',
    output,
  ]);
}

/** 构造带片头裁剪 elst（media_time 跳过片头数帧）的合法 MP4，用于验证采样表与实际解码首帧不一致时的回退。 */
function shiftVideoElstMediaTime(file: string, mediaTimeDelta: number) {
  const buf = fs.readFileSync(file);
  const findBox = (start: number, end: number, target: string): { head: number; body: number; end: number } | undefined => {
    for (let pos = start; pos + 8 <= end;) {
      let size = buf.readUInt32BE(pos), head = 8;
      if (size === 1) { size = Number(buf.readBigUInt64BE(pos + 8)); head = 16; }
      else if (size === 0) size = end - pos;
      const type = buf.toString('ascii', pos + 4, pos + 8);
      if (type === target) return { head: pos, body: pos + head, end: pos + size };
      pos += size;
    }
    return undefined;
  };
  const moov = findBox(0, buf.length, 'moov')!;
  for (let pos = moov.body; pos + 8 <= moov.end;) {
    const size = buf.readUInt32BE(pos), type = buf.toString('ascii', pos + 4, pos + 8);
    if (type === 'trak') {
      const mdia = findBox(pos + 8, pos + size, 'mdia');
      const hdlr = mdia && findBox(mdia.body, mdia.end, 'hdlr');
      if (hdlr && buf.toString('ascii', hdlr.body + 8, hdlr.body + 12) === 'vide') {
        const edts = findBox(pos + 8, pos + size, 'edts')!;
        const elst = findBox(edts.body, edts.end, 'elst')!;
        const wide = buf[elst.body] === 1, count = buf.readUInt32BE(elst.body + 4), step = wide ? 20 : 12;
        const lastEntry = elst.body + 8 + (count - 1) * step;
        if (wide) buf.writeBigInt64BE(buf.readBigInt64BE(lastEntry + 8) + BigInt(mediaTimeDelta), lastEntry + 8);
        else buf.writeInt32BE(buf.readInt32BE(lastEntry + 4) + mediaTimeDelta, lastEntry + 4);
        fs.writeFileSync(file, buf);
        return;
      }
    }
    pos += size;
  }
  throw new Error('未找到视频轨 elst');
}

async function createCutHarness(prefix: string) {
  clearProbeCache();
  const directory = await caseDirectory(path.resolve('../videoCutTool_tmp/mp4-elst-cut/unit'), prefix);
  const dataDirectory = path.join(directory, 'data');
  const registryDirectory = path.join(directory, 'registry');
  const source = path.join(directory, 'source.mp4');
  const openRuntime = () => new ProcessingRuntime({
    config: new ConfigService(dataDirectory, undefined, 'cli'),
    registryDirectory,
    startupPolicy: 'new-only',
  });
  const cut = async (outputName: string, ranges: Array<{ startMs: number; endMs: number }>, check?: (runtime: ProcessingRuntime) => Promise<void> | void) => {
    clearProbeCache();
    const outputPath = path.join(directory, outputName);
    const runtime = openRuntime();
    try {
      const result = await new ProcessingTaskService(runtime).submit({
        operation: 'cut', inputPath: source, outputPath, stripCover: true, ranges,
      });
      await check?.(runtime);
      return { result, outputPath };
    } finally {
      await runtime.close();
    }
  };
  return { directory, dataDirectory, source, cut };
}

describe.skipIf(!available)('MP4 编辑列表非整除偏移的无损裁剪', () => {
  it('带非整除 elst 空编辑段的 MP4 可完成无损裁剪并在重启后复用索引', async () => {
    const h = await createCutHarness('elst-');
    createDelayedVideoMp4(h.source, { delaySeconds: '0.033', rate: 30, gop: 30 });
    const meta = probe('-show_entries', 'stream=codec_type,start_pts,time_base', h.source);
    const video = meta.streams.find((stream: { codec_type: string }) => stream.codec_type === 'video');
    // 确认测试样本真实复现 33ms 延迟在 1/15360 轨道刻度下的非整除舍入（33*15360/1000 = 506.88 -> 507）。
    expect(video).toMatchObject({ time_base: '1/15360', start_pts: 507 });
    const times = await readMp4FrameTimes(h.source, await probeFile(h.source, ffprobe));
    expect(times?.[0]).toBeCloseTo(507 / 15360 * 1000, 6);

    const originalCrcs = frameCrcs(h.source);
    const first = await h.cut('cut_1.mp4', [{ startMs: 2500, endMs: 4500 }]);
    expect(first.result.ok, first.result.error?.message).toBe(true);
    expect(frameCrcs(first.outputPath)[0]).toBe(originalCrcs[60]);

    // 确认首次导出已持久化当前版本 Media Index。
    const indexRoot = path.join(h.dataDirectory, 'media-index');
    const [indexId] = await fs.promises.readdir(indexRoot);
    const dataFile = path.join(indexRoot, indexId, 'data.json');
    expect(JSON.parse(await fs.promises.readFile(dataFile, 'utf8')).version).toBe(FRAME_INDEX_VERSION);
    const persistedMtimeMs = (await fs.promises.stat(dataFile)).mtimeMs;

    // 重启运行时并清空短期探测缓存，验证复用已有持久索引（不重建、不改写磁盘文件）且再次裁剪正确。
    const second = await h.cut('cut_2.mp4', [{ startMs: 3500, endMs: 5500 }]);
    expect(second.result.ok, second.result.error?.message).toBe(true);
    expect(frameCrcs(second.outputPath)[0]).toBe(originalCrcs[90]);
    expect(await fs.promises.readdir(indexRoot)).toEqual([indexId]);
    expect((await fs.promises.stat(dataFile)).mtimeMs).toBe(persistedMtimeMs);
  }, 60000);

  it('采样表推算的首帧与实际解码首帧不一致时，安全回退扫描并成功导出', async () => {
    const h = await createCutHarness('elst-fallback-');
    createDelayedVideoMp4(h.source, { delaySeconds: '0.000', rate: 25, gop: 25 });
    // 将视频轨 elst 的 media_time 后移 1 秒（12800 刻度），模拟片头被编辑表裁掉首个 GOP 的 MP4。
    shiftVideoElstMediaTime(h.source, 12800);

    const { result } = await h.cut('cut.mp4', [{ startMs: 1500, endMs: 3500 }], async runtime => {
      // 索引中不应保留采样表误算出的负时间关键帧（-1s）。
      const meta = await runtime.indexes.prober.probe(h.source);
      expect(meta.keyframePoints?.every(point => point.timeMs >= -1)).toBe(true);
      // 预览也必须放弃被裁掉的片头，改用局部解码确认目标帧。
      expect(await readMp4FrameTimes(h.source, await probeFile(h.source, ffprobe))).toBeUndefined();
      expect(await runtime.indexes.prober.frameBounds(h.source, 1501)).toMatchObject({ start: 1480, next: 1520 });
    });
    expect(result.ok, result.error?.message).toBe(true);
  }, 60000);

  it('已落盘的旧版错误索引可原地重建并恢复导出，真正损坏的索引仍保留原文件并报错', async () => {
    const h = await createCutHarness('elst-stale-');
    createDelayedVideoMp4(h.source, { delaySeconds: '0.033', rate: 30, gop: 30 });
    const originalCrcs = frameCrcs(h.source);
    const identity = await fileIdentityAsync(h.source);
    const { videoStartPts: _omit, ...legacyInfo } = await probeFile(h.source, ffprobe, undefined, 'output');

    // 预置一份旧版（version: 5）算错 7.8us 偏移的合法 Media Index，复现升级前已落盘的现场。
    const staleId = randomUUID();
    const staleDir = path.join(h.dataDirectory, 'media-index', staleId);
    await fs.promises.mkdir(staleDir, { recursive: true });
    await fs.promises.writeFile(path.join(staleDir, 'record.json'), JSON.stringify({
      version: 1, id: staleId, identity, source: h.source, kind: 'frames', info: legacyInfo, usable: true,
    }));
    await fs.promises.writeFile(path.join(staleDir, 'data.json'), JSON.stringify({
      version: 5,
      identity: `${ffprobe}:${identity}`,
      points: Array.from({ length: 6 }, (_, i) => ({
        time: { numerator: String(i * 1000 + 33), denominator: '1000' },
        timeMs: i * 1000 + 33,
      })),
    }));

    // 1. 面对旧版错误索引，自动原地重建并成功导出，不留下重复目录。
    const first = await h.cut('cut_1.mp4', [{ startMs: 2500, endMs: 4500 }], async runtime => {
      expect(runtime.indexes.store.issues).toEqual([]);
    });
    expect(first.result.ok, first.result.error?.message).toBe(true);
    expect(frameCrcs(first.outputPath)[0]).toBe(originalCrcs[60]);
    expect(await fs.promises.readdir(path.join(h.dataDirectory, 'media-index'))).toEqual([staleId]);

    // 重启后可继续正常复用已升级的索引。
    const second = await h.cut('cut_2.mp4', [{ startMs: 3500, endMs: 5500 }], async runtime => {
      expect(runtime.indexes.store.issues).toEqual([]);
    });
    expect(second.result.ok, second.result.error?.message).toBe(true);
    expect(frameCrcs(second.outputPath)[0]).toBe(originalCrcs[90]);

    // 2. 面对真正损坏的索引数据，仍保留原文件并拒绝导出，不静默覆盖。
    const brokenContent = '{损坏的索引数据';
    await fs.promises.writeFile(path.join(staleDir, 'data.json'), brokenContent, 'utf8');
    const broken = await h.cut('cut_broken.mp4', [{ startMs: 2500, endMs: 4500 }]);
    expect(broken.result.ok).toBe(false);
    expect(broken.result.error?.message).toMatch(/索引.*保留/);
    expect(await fs.promises.readFile(path.join(staleDir, 'data.json'), 'utf8')).toBe(brokenContent);
  }, 60000);
});
