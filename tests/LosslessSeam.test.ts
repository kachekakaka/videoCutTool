import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { CacheMaintenanceService } from '../src/main/services/CacheMaintenanceService';
import { MediaCuttingEngine } from '../src/main/services/MediaCuttingEngine';
import { fileIdentityAsync, resolveTool } from '../src/main/services/MediaTools';
import { RetentionDraft } from '../src/shared/RetentionDraft';
import { addTime, rational, secondsTime, subtractTime, timeMs } from '../src/shared/mediaTime';
import { caseDirectory } from './caseDirectory';

const ffmpeg = resolveTool('ffmpeg'), ffprobe = resolveTool('ffprobe');
const available = fs.existsSync(ffmpeg) && fs.existsSync(ffprobe);
const probe = (...args: string[]) => JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-of', 'json', ...args], { encoding: 'utf8', maxBuffer: 64 << 20 }));
const crcs = (file: string) => execFileSync(ffmpeg, ['-v', 'error', '-i', file, '-map', '0:v:0', '-f', 'framecrc', '-'], { encoding: 'utf8', maxBuffer: 64 << 20 })
  .split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => line.split(',').pop()!.trim());
const range = (start: number, endExclusive: number) => Array.from({ length: endExclusive - start }, (_, i) => start + i);

/** 读取 MP4 顶层 moov/mvhd 的电影时间刻度。 */
function readMvhdTimescale(file: string): number {
  const buf = fs.readFileSync(file);
  const findBox = (start: number, end: number, target: string): { body: number; end: number } | undefined => {
    for (let pos = start; pos + 8 <= end;) {
      let size = buf.readUInt32BE(pos), head = 8;
      if (size === 1) { size = Number(buf.readBigUInt64BE(pos + 8)); head = 16; }
      else if (size === 0) size = end - pos;
      if (buf.toString('ascii', pos + 4, pos + 8) === target) return { body: pos + head, end: pos + size };
      pos += size;
    }
    return undefined;
  };
  const moov = findBox(0, buf.length, 'moov')!;
  const mvhd = findBox(moov.body, moov.end, 'mvhd')!;
  return buf.readUInt32BE(mvhd.body + (buf[mvhd.body] === 1 ? 20 : 12));
}

/** 按原片实际关键帧包构建测试方案并经由 MediaCuttingEngine.executeRawPlan 执行无损导出。 */
async function runLosslessCase(
  prefix: string,
  ffmpegArgs: (source: string) => string[],
  buildDraft: (draft: RetentionDraft) => void,
) {
  const directory = await caseDirectory(path.resolve('../videoCutTool_tmp/20261218-拼接时间戳/unit'), prefix);
  const source = path.join(directory, 'source.mp4');
  execFileSync(ffmpeg, ['-v', 'error', ...ffmpegArgs(source)]);
  const meta = probe('-show_entries', 'format=start_time,duration:stream=codec_type,time_base', source);
  const video = meta.streams.find((stream: { codec_type: string }) => stream.codec_type === 'video');
  const origin = secondsTime(meta.format.start_time);
  const den = BigInt(String(video.time_base).split('/')[1]);
  const pkts = probe('-select_streams', 'v:0', '-show_packets', '-show_entries', 'packet=pts,flags', source).packets;
  const points = pkts.filter((p: { flags: string }) => p.flags.includes('K')).map((p: { pts: number }) => {
    const time = subtractTime(rational(BigInt(p.pts), den), origin);
    return { time, timeMs: timeMs(time) };
  });
  const draft = new RetentionDraft(source, Math.round(Number(meta.format.duration) * 1000));
  buildDraft(draft);
  const plan = draft.toPlan(points.map((point: { timeMs: number }) => point.timeMs), { outputPath: source, keyframePoints: points });
  const maintenance = new CacheMaintenanceService(path.join(directory, 'registry'));
  const engine = new MediaCuttingEngine(ffmpeg, undefined, undefined, maintenance);
  engine.updateTools(ffmpeg, ffprobe);
  try {
    const result = await engine.executeRawPlan({ plan, source: { identity: await fileIdentityAsync(source) }, compressionOnly: false });
    expect(result.success, result.error).toBe(true);
    const times = probe('-select_streams', 'v:0', '-show_frames', '-show_entries', 'frame=pts_time', result.outputPath!).frames
      .map((frame: { pts_time: string }) => Number(frame.pts_time));
    expect(times.filter((time: number, i: number) => i > 0 && time <= times[i - 1])).toEqual([]);
    const original = crcs(source);
    return { outputPath: result.outputPath!, indices: crcs(result.outputPath!).map(crc => original.indexOf(crc)) };
  } finally { await engine.shutdown(); await maintenance.close(); }
}

// 真实媒体回归：无损复制按解码顺序截断时，结束点之后的画面曾混入成品，拼接处显示时间倒退。
describe.skipIf(!available)('快速无损拼接的分段结束边界', () => {
  it.each([
    { name: '结束点正好是关键帧', endMs: 3000, offset: 0, extra: [] as number[] },
    { name: '结束点在 GOP 中间，只保留被参考的越界画面', endMs: 2900, offset: 0, extra: [74] },
    { name: '原片时间起点非零', endMs: 3000, offset: 10, extra: [] as number[] },
  ])('$name', async ({ endMs, offset, extra }) => {
    const directory = await caseDirectory(path.resolve('../videoCutTool_tmp/20261218-拼接时间戳/unit'), 'seam-');
    const source = path.join(directory, 'source.mp4');
    // 固定 GOP 与 B 帧结构：每秒一个关键帧，三个 B 帧，结束点附近的解码顺序与显示顺序不同。
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=12', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12',
      '-c:v', 'libx264', '-g', '25', '-bf', '3', '-x264-params', 'b-adapt=0:scenecut=0', '-threads', '1', '-c:a', 'aac', '-shortest',
      ...(offset ? ['-output_ts_offset', String(offset)] : []), source]);
    const draft = new RetentionDraft(source, 12000);
    // 音频可能早于首帧视频，方案时间以公共起点为零；关键帧和切点按视频相对公共起点的偏移换算。
    const meta = probe('-show_entries', 'format=start_time:stream=codec_type,start_time', source);
    const videoStart = secondsTime(meta.streams.find((stream: { codec_type: string }) => stream.codec_type === 'video').start_time), origin = secondsTime(meta.format.start_time);
    const points = Array.from({ length: 12 }, (_, i) => { const time = subtractTime(addTime(videoStart, rational(BigInt(i), 1n)), origin); return { time, timeMs: timeMs(time) }; });
    const shift = points[0].timeMs;
    draft.addCut(endMs + Math.floor(shift)); draft.addCut(8000 + Math.ceil(shift)); draft.setDecision('seg_1', 'discard');
    const plan = draft.toPlan(points.map(point => point.timeMs), { outputPath: source, keyframePoints: points });
    const maintenance = new CacheMaintenanceService(path.join(directory, 'registry'));
    const engine = new MediaCuttingEngine(ffmpeg, undefined, undefined, maintenance);
    engine.updateTools(ffmpeg, ffprobe);
    try {
      const result = await engine.executeRawPlan({ plan, source: { identity: await fileIdentityAsync(source) }, compressionOnly: false });
      expect(result.success, result.error).toBe(true);
      const times = probe('-select_streams', 'v:0', '-show_frames', '-show_entries', 'frame=pts_time', result.outputPath).frames.map((frame: { pts_time: string }) => Number(frame.pts_time));
      expect(times.filter((time: number, i: number) => i > 0 && time <= times[i - 1])).toEqual([]);
      // 成品每一帧都应与原片某帧逐像素一致：多出的只能是被参考的那一帧，不能缺帧或出现解码损坏的画面。
      const original = crcs(source), indices = crcs(result.outputPath).map(crc => original.indexOf(crc));
      const wanted = [...Array.from({ length: Math.ceil(endMs / 40) }, (_, i) => i), ...Array.from({ length: 100 }, (_, i) => 200 + i)];
      expect(indices).toEqual([...wanted.slice(0, Math.ceil(endMs / 40)), ...extra, ...wanted.slice(Math.ceil(endMs / 40))].sort((a, b) => a - b));
    } finally { await engine.shutdown(); await maintenance.close(); }
  }, 60000);

  it.each([
    {
      name: '30fps 常规零偏移（.333333/.666667 舍入组合）',
      delay: '', startMs: 1500, endMs: 3500,
      // 保留区起始关键帧为 1s（index 30），结束点 3.5s 前为 30..104；106 为 103/104 参考 P 帧，105 起全部截断。
      expected: [...range(30, 105), 106],
    },
    {
      name: '30fps 带 33ms 偏移（.999674/.933008 舍入组合）',
      delay: '0.033', startMs: 1500, endMs: 3966,
      // 视频偏移 507/15360s：1s 关键帧为 index 30，3.966s 前为 30..117；118 为 117 参考 P 帧，119 起全部截断。
      expected: range(30, 119),
    },
  ])('$name 无损裁剪准确截断段尾', async ({ delay, startMs, endMs, expected }) => {
    const { indices } = await runLosslessCase(
      'seam30-',
      source => [
        ...(delay ? ['-itsoffset', delay] : []),
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=6',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'libx264', '-g', '30', '-bf', '3', '-x264-params', 'b-adapt=0:scenecut=0', '-threads', '1',
        ...(delay ? ['-fps_mode:v:0', 'passthrough'] : []),
        '-c:a', 'aac', '-shortest', source,
      ],
      draft => {
        draft.addCut(startMs); draft.addCut(endMs);
        draft.setDecision('seg_0', 'discard'); draft.setDecision('seg_2', 'discard');
      },
    );
    expect(indices).toEqual(expected);
  }, 60000);

  it('多段 30fps MP4 无损拼接保持高精度电影刻度且片头零偏移', async () => {
    const { outputPath, indices } = await runLosslessCase(
      'seam-concat-',
      source => [
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=6',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
        '-c:v', 'libx264', '-g', '30', '-bf', '3', '-x264-params', 'b-adapt=0:scenecut=0', '-threads', '1',
        '-c:a', 'aac', '-shortest', source,
      ],
      // 保留两段非相邻区间并合并为单个输出文件，触发 concat 与 removeMp4Preroll。
      draft => {
        draft.addCut(1500); draft.addCut(3500); draft.addCut(5000);
        draft.setDecision('seg_1', 'discard'); draft.setDecision('seg_3', 'discard');
      },
    );
    expect(readMvhdTimescale(outputPath)).toBe(720000);
    const outVideo = probe('-show_entries', 'stream=codec_type,start_pts,start_time', outputPath).streams
      .find((stream: { codec_type: string }) => stream.codec_type === 'video');
    expect(outVideo.start_pts).toBe(0);
    // 第 1 段 [0, 1.5s) 为 0..44 及参考 P 帧 46（45 被截断）；第 2 段 [3s, 5s) 精确落在关键帧边界 90..149。
    expect(indices).toEqual([...range(0, 45), 46, ...range(90, 150)]);
  }, 60000);

  it('稀疏帧带 B 帧素材在结束点附近越界帧 PTS 超出 ±1s 窗口时，仍能准确截断段尾', async () => {
    // 1fps 带 3 B 帧：保留 [0, 13500] 时，第 13s 解码的越界 P 帧展示时间在 18s（超出 endTargetUs + 1s），
    // 默认 ±1s 尾包扫描窗口（12.5s~14.5s）读不到该越界包；必须扩窗截断，避免第 18 帧泄漏进成品。
    const { indices } = await runLosslessCase(
      'seam-sparse-',
      source => [
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=1:duration=20',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
        '-c:v', 'libx264', '-g', '10', '-bf', '3', '-x264-params', 'b-adapt=0:scenecut=0', '-threads', '1',
        '-c:a', 'aac', '-shortest', source,
      ],
      draft => { draft.addCut(13500); draft.setDecision('seg_1', 'discard'); },
    );
    // 13.5s 之前为索引 0..13；索引 14（dts=9, pts=14）被 11/12/13 参考而保留，索引 18（dts=13, pts=18）不得泄漏。
    expect(indices).toEqual(range(0, 15));
  }, 60000);

  it('稀疏帧素材在结束点前最后保留帧早于 endTargetUs - 1s 时，跨窗扩窗与段尾核验均准确通过', async () => {
    // 0.5fps（每 2s 一帧，帧在 0,2,4,6,8,10,12...）：保留 [0, 11500] 时，
    // 默认 ±1s 窗口（10.5s~12.5s）漏掉最后保留帧（10s），且旧段尾校验起点（10.5s）也在该帧之后。
    const { indices } = await runLosslessCase(
      'seam-sparse-gap-',
      source => [
        '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=1/2:duration=20',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
        '-c:v', 'libx264', '-g', '5', '-bf', '0', '-x264-params', 'scenecut=0', '-threads', '1',
        '-c:a', 'aac', '-shortest', source,
      ],
      draft => { draft.addCut(11500); draft.setDecision('seg_1', 'discard'); },
    );
    // 11.5s 之前共有 6 帧（pts = 0, 2, 4, 6, 8, 10s，索引 0..5）。
    expect(indices).toEqual(range(0, 6));
  }, 60000);
});
