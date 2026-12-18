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
});
