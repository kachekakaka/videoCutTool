import { describe, it, expect } from 'vitest';
import { buildCompressArgs, COMPRESS_PRESETS, formatCompressQuality, selectCompressPreset } from '../src/shared/compressPresets';

describe('buildCompressArgs', () => {
  it('整片压缩只对动态视频按输出序号保留帧时间', () => {
    const streams = [
      { index: 0, type: 'audio', codec: 'aac', attachedPicture: false, default: true },
      { index: 1, type: 'video', codec: 'mjpeg', attachedPicture: true, default: false },
      { index: 3, type: 'video', codec: 'h264', attachedPicture: false, default: true },
      { index: 4, type: 'video', codec: 'h264', attachedPicture: false, default: false },
    ];
    const args = buildCompressArgs('in.avi', 'out.mp4', { enabled: true, preset: 'balanced' }, 'cpu',
      { streams, stripCover: false, preserveFrameTimes: true });
    expect(args.filter(arg => arg.startsWith('-fps_mode'))).toEqual(['-fps_mode:v:1', '-fps_mode:v:2']);
    expect(args[args.indexOf('-fps_mode:v:1') + 1]).toBe('passthrough');
    expect(args[args.indexOf('-c:v:0') + 1]).toBe('copy');
    expect(args[args.indexOf('-c:a') + 1]).toBe('copy');
  });

  it('应当为高画质预设生成 libx264 CRF18 与音频流复制参数', () => {
    const args = buildCompressArgs('input.mp4', 'output.mp4', {
      enabled: true,
      preset: 'high_quality',
    });

    expect(args).toContain('-c:v');
    expect(args).toContain('libx264');
    expect(args).toContain('-crf');
    expect(args).toContain('18');
    expect(args).toContain('-c:a');
    expect(args).toContain('copy');
  });

  it('应当为高压缩预设生成 libx265 CRF24 参数', () => {
    const args = buildCompressArgs('input.mp4', 'output.mp4', {
      enabled: true,
      preset: 'high_compression',
    });

    expect(args).toContain('libx265');
    expect(args).toContain('24');
    expect(args).toContain('-c:a');
    expect(args).toContain('copy');
  });

  it('从自定义切到高压缩后，应当按实际编码器选择画质', () => {
    const config = selectCompressPreset({ enabled: true, preset: 'custom', crf: 24 }, COMPRESS_PRESETS.high_compression);
    expect(config.crf).toBeUndefined();
    for (const [encoder, option, quality, label] of [
      ['nvenc', '-cq', '30', 'CQ 30'],
      ['cpu', '-crf', '24', 'CRF 24'],
      ['qsv', '-global_quality', '26', '全局质量 26'],
    ] as const) {
      const args = buildCompressArgs('in.mp4', 'out.mp4', config, encoder);
      expect(args).toContain(option);
      expect(args[args.indexOf(option) + 1]).toBe(quality);
      expect(formatCompressQuality(config, encoder)).toBe(label);
    }
  });

  it('应当为降至1080p预设生成正确的分辨率缩放滤镜', () => {
    const args = buildCompressArgs('input.mp4', 'output.mp4', {
      enabled: true,
      preset: 'scale_1080p',
    });

    expect(args).toContain('-vf');
    expect(args).toContain("scale='max(2,trunc(iw*min(1,1080/ih)/2)*2)':'max(2,trunc(ih*min(1,1080/ih)/2)*2)'");
    expect(args).toContain('-c:a');
    expect(args).toContain('copy');
  });

  it.each([['high_quality', '26'], ['balanced', '28'], ['high_compression', '30']] as const)('NVIDIA %s 使用 H.265、P5 和对应 CQ', (preset, cq) => {
    const args = buildCompressArgs('in.mp4', 'out.mp4', { enabled: true, preset, crf: 22 }, 'nvenc');
    expect(args.join(' ')).toContain(`-c:v hevc_nvenc -cq ${cq} -preset p5`);
  });

  it.each(['cpu', 'qsv', 'nvenc'] as const)('目标体积模式用平均码率覆盖 %s 的画质参数', encoder => {
    const args = buildCompressArgs('in.mp4', 'out.mp4', { enabled: true, preset: 'balanced', targetSizePercent: 60 }, encoder, { targetVideoBitRate: 2500000 });
    expect(args.join(' ')).toContain('-b:v 2500000');
    expect(args).not.toContain('-cq');
    expect(args).not.toContain('-crf');
    expect(args).not.toContain('-global_quality');
  });

  it('铁律校验：所有预设必须强制包含 -c:a copy', () => {
    const presets = Object.keys(COMPRESS_PRESETS) as Array<keyof typeof COMPRESS_PRESETS>;
    for (const preset of presets) {
      const args = buildCompressArgs('in.mp4', 'out.mp4', { enabled: true, preset });
      const aIdx = args.indexOf('-c:a');
      expect(aIdx).toBeGreaterThan(-1);
      expect(args[aIdx + 1]).toBe('copy');
    }
  });
});
