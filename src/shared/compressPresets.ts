/**
 * 视频降码压缩预设标准定义与参数装配
 * 对齐 ja_workspace (compress_presets.cpp / ffmpeg_runner.cpp) 与 f2 (临时讨论-F2-TOOLS-01)
 */

import { CompressConfig, CompressPresetId, MediaStreamInfo } from './types';

export interface CompressPresetMetadata {
  id: Exclude<CompressPresetId, 'custom'>;
  title: string;
  summary: string;
  defaultCrf: number;
}

export const COMPRESS_PRESETS: Record<Exclude<CompressPresetId, 'custom'>, CompressPresetMetadata> = {
  high_quality: {
    id: 'high_quality',
    title: '高画质',
    summary: 'CPU H.264 CRF18 / NVIDIA H.265 CQ26',
    defaultCrf: 18,
  },
  balanced: {
    id: 'balanced',
    title: '均衡',
    summary: 'CPU H.264 CRF22 / NVIDIA H.265 CQ28，适合日常使用',
    defaultCrf: 22,
  },
  high_compression: {
    id: 'high_compression',
    title: '高压缩',
    summary: 'CPU H.265 CRF24 / NVIDIA H.265 CQ30，优先节省空间',
    defaultCrf: 24,
  },
  scale_1080p: {
    id: 'scale_1080p',
    title: '降至 1080p',
    summary: '按实际画面限高 1080，保持比例并保留原始音轨',
    defaultCrf: 18,
  },
};

export function selectCompressPreset(config: CompressConfig, preset: CompressPresetMetadata): CompressConfig {
  return {
    ...config,
    enabled: true,
    preset: preset.id,
    targetSizePercent: undefined,
    crf: preset.id === 'scale_1080p' ? preset.defaultCrf : undefined,
    maxHeight: preset.id === 'scale_1080p' ? 1080 : undefined,
  };
}

type Encoder = 'cpu' | 'nvenc' | 'qsv';

const nvencHevcQuality = { high_quality: 26, balanced: 28, high_compression: 30 } as const;

function isNvencHevcPreset(preset: CompressPresetId): preset is keyof typeof nvencHevcQuality {
  return preset === 'high_quality' || preset === 'balanced' || preset === 'high_compression';
}

export function compressVideoCodec(preset: CompressPresetId, encoder: Encoder) {
  return preset === 'high_compression' || (encoder === 'nvenc' && isNvencHevcPreset(preset)) ? 'hevc' : 'h264';
}

function compressQuality(config: CompressConfig, encoder: Encoder): number {
  if (encoder === 'nvenc' && isNvencHevcPreset(config.preset)) return nvencHevcQuality[config.preset];
  if (config.crf !== undefined && Number.isFinite(config.crf)) return config.crf;
  const preset = config.preset;
  if (encoder === 'cpu') return preset === 'custom' ? 22 : COMPRESS_PRESETS[preset].defaultCrf;
  if (preset === 'high_quality' || preset === 'scale_1080p') return encoder === 'nvenc' ? 19 : 18;
  if (preset === 'balanced') return encoder === 'nvenc' ? 23 : 22;
  return 26;
}

export function formatCompressQuality(config: CompressConfig, resolvedEncoder?: Encoder): string {
  if (config.targetSizePercent !== undefined) return `目标约为原片的 ${config.targetSizePercent}%`;
  const encoder = resolvedEncoder ?? (config.hardwareAcceleration === false ? 'cpu' : config.encoder);
  if (!encoder || encoder === 'auto') return config.crf === undefined ? '按编码器预设' : `画质值 ${config.crf}`;
  const label = { cpu: 'CRF', nvenc: 'CQ', qsv: '全局质量' }[encoder];
  return `${label} ${compressQuality(config, encoder)}`;
}

/**
 * 拼装 FFmpeg 降码参数
 * 铁律：音频统一强制采用 -c:a copy，绝不重新编码音频
 */
export function buildCompressArgs(
  inputPath: string,
  outputPath: string,
  config: CompressConfig,
  resolvedEncoder: 'cpu' | 'nvenc' | 'qsv' = 'cpu',
  options: {
    streams?: MediaStreamInfo[];
    targetVideoBitRate?: number;
    stripCover?: boolean;
    preserveFrameTimes?: boolean;
    videoOnly?: boolean;
    startSeconds?: string;
    durationSeconds?: string;
    spatialFilterArgs?: string[];
    videoFilterGraph?: { graph: string; streamIndex: number; output: string; timeBase: string };
  } = {}
): string[] {
  const args: string[] = ['-n'];
  if (options.startSeconds !== undefined) args.push('-ss', options.startSeconds);
  args.push('-i', inputPath);
  if (options.durationSeconds !== undefined) args.push('-t', options.durationSeconds);
  const selected = options.streams?.filter(stream => options.videoOnly ? stream.type === 'video' && !stream.attachedPicture : options.stripCover !== false ? (stream.type === 'video' && !stream.attachedPicture) || stream.type === 'audio' : true);
  const complex = options.videoFilterGraph;
  if (complex) args.push('-filter_complex', complex.graph);
  if (selected) selected.forEach(stream => args.push('-map', complex?.streamIndex === stream.index ? `[${complex.output}]` : `0:${stream.index}`));
  else args.push('-map', '0:V', ...(options.videoOnly ? [] : ['-map', '0:a?']));
  args.push('-c', 'copy');

  const preset = config.preset;
  const isHevc = compressVideoCodec(preset, resolvedEncoder) === 'hevc';

  let rateArgs: string[];
  if (config.targetSizePercent !== undefined) {
    if (!options.targetVideoBitRate || options.targetVideoBitRate < 1) throw new Error('目标体积缺少有效的视频码率');
    rateArgs = ['-b:v', String(options.targetVideoBitRate)];
    if (resolvedEncoder === 'nvenc') {
      rateArgs.push('-rc', 'vbr', '-maxrate:v', String(options.targetVideoBitRate), '-bufsize:v', String(options.targetVideoBitRate * 2));
    }
  } else {
    const option = { cpu: '-crf', nvenc: '-cq', qsv: '-global_quality' }[resolvedEncoder];
    rateArgs = [option, String(compressQuality(config, resolvedEncoder))];
  }

  // 2. 视频编码器与画质参数
  if (resolvedEncoder === 'nvenc') {
    const encoder = isHevc ? 'hevc_nvenc' : 'h264_nvenc';
    args.push('-c:v', encoder, ...rateArgs, '-preset', 'p5');
  } else if (resolvedEncoder === 'qsv') {
    const encoder = isHevc ? 'hevc_qsv' : 'h264_qsv';
    args.push('-c:v', encoder, ...rateArgs);
  } else {
    // 默认 CPU 软解软编
    const encoder = isHevc ? 'libx265' : 'libx264';
    const presetSpeed = preset === 'balanced' ? 'medium' : 'slow';
    args.push('-c:v', encoder, ...rateArgs, '-preset', presetSpeed);
  }

  // 3. 分辨率限高/缩放与空间滤镜串联
  const scaleArgs = complex ? [] : buildScaleFilterArgs(config);
  const filterParts: string[] = [];
  if (options.spatialFilterArgs && options.spatialFilterArgs.length === 2 && options.spatialFilterArgs[0] === '-vf') {
    filterParts.push(options.spatialFilterArgs[1]);
  }
  if (scaleArgs.length === 2 && scaleArgs[0] === '-vf') {
    filterParts.push(scaleArgs[1]);
  }
  const mergedVf = filterParts.join(',');

  if (mergedVf) {
    if (selected?.some(stream => stream.attachedPicture)) {
      selected.filter(stream => stream.type === 'video').forEach((stream, index) => {
        if (!stream.attachedPicture) args.push(`-filter:v:${index}`, mergedVf);
      });
    } else {
      args.push('-vf', mergedVf);
    }
  }
  args.push('-pix_fmt', 'yuv420p');
  // 保留空间处理输入的 VFR 时间戳，不补出重复帧。
  if (complex && selected) {
    const videoIndex = selected.filter(stream => stream.type === 'video').findIndex(stream => stream.index === complex.streamIndex);
    if (videoIndex >= 0) args.push(`-fps_mode:v:${videoIndex}`, 'passthrough', `-enc_time_base:v:${videoIndex}`, complex.timeBase);
    // 保留 VFR 的原始 PTS 时，NVENC 的 B 帧重排可能产生非单调 DTS；关闭该路重排。
    if (videoIndex >= 0 && resolvedEncoder === 'nvenc') args.push(`-bf:v:${videoIndex}`, '0');
  }
  selected?.filter(stream => stream.type === 'video').forEach((stream, index) => {
    if (stream.attachedPicture) args.push(`-c:v:${index}`, 'copy', `-disposition:v:${index}`, 'attached_pic');
    else if (options.preserveFrameTimes) args.push(`-fps_mode:v:${index}`, 'passthrough');
  });

  // 4. 音频铁律：无损流复制
  args.push('-c:a', 'copy');
  selected?.filter(stream => stream.type === 'audio').forEach((stream, index) => args.push(`-disposition:a:${index}`, stream.default ? 'default' : '0'));

  // 5. 输出产物路径
  args.push(outputPath);

  return args;
}

/**
 * 构建统一的分辨率限高与等比缩放滤镜参数
 */
export function buildScaleFilterArgs(config: CompressConfig): string[] {
  let effectiveMaxHeight = config.maxHeight;
  if (config.preset === 'scale_1080p' && (!effectiveMaxHeight || effectiveMaxHeight <= 0)) {
    effectiveMaxHeight = 1080;
  }
  if (effectiveMaxHeight && effectiveMaxHeight > 0) {
    const height = Math.max(2, Math.floor(effectiveMaxHeight / 2) * 2);
    return ['-vf', `scale='max(2,trunc(iw*min(1,${height}/ih)/2)*2)':'max(2,trunc(ih*min(1,${height}/ih)/2)*2)'`];
  }
  return [];
}
