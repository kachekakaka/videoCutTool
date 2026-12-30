import fs from 'fs';
import type { FileHandle } from 'fs/promises';
import { isMainThread } from 'node:worker_threads';
import { KeyframePoint } from '../../shared/types';
import { rational, subtractTime, timeMs } from '../../shared/mediaTime';
import { frameEpsilon } from '../../shared/frameConfirmation';
import { abortError, ProbedFile } from './MediaTools';
import { recoveryNal } from './H264RecoveryPoint';
import { precedingOffsets, type BytesPatch, type Mp4SeekOverlay } from './Mp4SeekRange';
export { previewExtraBytes, readMp4SeekRange, type Mp4SeekOverlay } from './Mp4SeekRange';

type Box = { type: string; data: Buffer };
function boxes(data: Buffer): Box[] {
  const result: Box[] = [];
  for (let at = 0; at < data.length;) {
    if (at + 8 > data.length) throw new Error('MP4 索引区块不完整');
    let size = data.readUInt32BE(at), head = 8;
    if (size === 1) { if (at + 16 > data.length) throw new Error('MP4 索引头不完整'); size = Number(data.readBigUInt64BE(at + 8)); head = 16; }
    if (!size) size = data.length - at;
    if (!Number.isSafeInteger(size) || size < head || at + size > data.length) throw new Error('MP4 索引区块长度错误');
    result.push({ type: data.toString('ascii', at + 4, at + 8), data: data.subarray(at + head, at + size) }); at += size;
  }
  return result;
}
const get = (list: Box[], type: string) => list.find(b => b.type === type)?.data;
function timeScale(box: Buffer | undefined, name: string) {
  if (!box || ![0, 1].includes(box[0])) throw new Error(`MP4 ${name} 缺失或版本无效`);
  const offset = box[0] === 1 ? 20 : 12;
  if (box.length < offset + 4) throw new Error(`MP4 ${name} 不完整`);
  const scale = box.readUInt32BE(offset);
  if (!scale) throw new Error(`MP4 ${name} 时间刻度无效`);
  return scale;
}
/** 读取非分片 MP4 的时间表，跳过 mdat；修复成品索引丢失时也无需重新解码整片。 */
export async function readMp4Keyframes(file: string, info: ProbedFile, signal?: AbortSignal): Promise<KeyframePoint[] | undefined> {
  const f = await fs.promises.open(file, 'r');
  try {
    const movie = await readMovie(f, signal);
    if (signal?.aborted) throw abortError();
    return movie && movieKeyframes(movie.data, info, undefined, { timeBase: info.timeBase, startPts: info.videoStartPts });
  } finally { await f.close(); }
}

async function readMovie(f: FileHandle, signal?: AbortSignal) {
    const size = (await f.stat()).size, h = Buffer.alloc(16);
    let movie: { data: Buffer; start: number } | undefined;
    let mdat: { start: number; length: number } | undefined, linear = true;
    await f.read(h, 0, 16, 0);
    if (!['ftyp', 'moov', 'free', 'wide', 'mdat'].includes(h.toString('ascii', 4, 8))) return;
    for (let at = 0; at < size;) {
      if (signal?.aborted) throw abortError();
      const count = (await f.read(h, 0, 16, at)).bytesRead; if (count < 8) throw new Error('MP4 文件不完整');
      let length = h.readUInt32BE(), head = 8;
      if (length === 1) { if (count < 16) throw new Error('MP4 文件头不完整'); length = Number(h.readBigUInt64BE(8)); head = 16; }
      if (!length) length = size - at;
      if (!Number.isSafeInteger(length) || length < head || at + length > size) throw new Error('MP4 区块长度错误');
      const type = h.toString('ascii', 4, 8); if (type === 'moof') return;
      if (!['ftyp', 'moov', 'free', 'wide', 'skip', 'mdat'].includes(type)) linear = false;
      if (type === 'mdat') {
        if (mdat || head !== 8) linear = false;
        mdat = { start: at, length };
      }
      if (type === 'moov') {
        if (movie || length > 64 * 1024 ** 2) return;
        const data = Buffer.alloc(length - head);
        if ((await f.read(data, 0, data.length, at + head)).bytesRead !== data.length) throw new Error('MP4 时间表读取不完整');
        movie = { data, start: at + head };
      }
      at += length;
    }
    return movie && { ...movie, mdat: linear ? mdat : undefined };
}

export type SeekMediaInfo = Pick<ProbedFile, 'streams' | 'durationMs' | 'origin'>;
function movieTiming(movie: Buffer, info: SeekMediaInfo, timeBase?: string, maxSamples = Infinity) {
    const top = boxes(movie), mvhd = get(top, 'mvhd'); if (!mvhd || get(top, 'mvex')) return;
    const movieScale = timeScale(mvhd, '影片时间头 (mvhd)');
    const tracks = top.filter(b => b.type === 'trak').map(b => boxes(b.data)).filter(t => { const media = get(t, 'mdia'); return media && get(boxes(media), 'hdlr')?.toString('ascii', 8, 12) === 'vide'; });
    if (tracks.length !== 1 || info.streams.filter(s => s.type === 'video').length !== 1) return;
    const track = tracks[0], media = boxes(get(track, 'mdia')!);
    const scale = timeScale(get(media, 'mdhd'), '轨道时间头 (mdhd)');
    if (timeBase !== undefined && timeBase !== `1/${scale}`) return;
    const minf = get(media, 'minf'); if (!minf) return;
    const table = get(boxes(minf), 'stbl'); if (!table) return;
    const samples = boxes(table), stts = get(samples, 'stts'), stsz = get(samples, 'stsz'), ctts = get(samples, 'ctts'), stss = get(samples, 'stss');
    if (!stts || !stsz) return;
    if (stsz.length < 12) throw new Error('MP4 样本大小表不完整');
    const count = stsz.readUInt32BE(8);
    if (!count) throw new Error('MP4 视频样本表没有样本');
    if (count > maxSamples) return;
    let offsetTicks = 0n;
    const edts = get(track, 'edts');
    if (edts) {
      const elst = get(boxes(edts), 'elst'); if (!elst || ![0, 1].includes(elst[0])) return;
      if (elst.length < 8) throw new Error('MP4 编辑时间表不完整');
      const wide = elst[0] === 1, count = elst.readUInt32BE(4), step = wide ? 20 : 12;
      if (elst.length !== 8 + count * step) throw new Error('MP4 编辑时间表不完整');
      let empty = 0n, mediaEdits = 0;
      for (let i = 0; i < count; i++) {
        const p = 8 + i * step, duration = wide ? elst.readBigUInt64BE(p) : BigInt(elst.readUInt32BE(p));
        const start = wide ? elst.readBigInt64BE(p + 8) : BigInt(elst.readInt32BE(p + 4));
        const rateAt = p + (wide ? 16 : 8); if (elst.readInt16BE(rateAt) !== 1 || elst.readInt16BE(rateAt + 2) !== 0) return;
        if (start === -1n && !mediaEdits) empty += duration;
        else {
          if (start < 0n || ++mediaEdits !== 1 || i !== count - 1) return;
          // 与 FFmpeg mov 解封装的 av_rescale 一致：将电影刻度下的空编辑段四舍五入量化为轨道整数刻度。
          const movieDen = BigInt(movieScale);
          const emptyTicks = (empty * BigInt(scale) + movieDen / 2n) / movieDen;
          offsetTicks = emptyTicks - start;
        }
      }
      if (count > 0 && !mediaEdits) return;
    }
    if (stss && (stss.length < 8 || stss.length !== 8 + stss.readUInt32BE(4) * 4)) throw new Error('MP4 关键帧样本表不完整');
    const keys = stss ? Array.from({ length: stss.readUInt32BE(4) }, (_, i) => stss.readUInt32BE(8 + i * 4)) : undefined;
    if (keys?.some((n, i) => n < 1 || n > count || (i && n <= keys[i - 1]))) throw new Error('MP4 关键帧样本编号无效');
    const runs = (b: Buffer, signed = false) => {
      if (b.length < 8) throw new Error('MP4 时间表不完整');
      const n = b.readUInt32BE(4);
      if (!n) throw new Error('MP4 时间表没有条目');
      if (b.length !== 8 + n * 8) throw new Error('MP4 时间表长度无效');
      const r = Array.from({ length: n }, (_, i) => ({ count: b.readUInt32BE(8 + i * 8), value: signed ? b.readInt32BE(12 + i * 8) : b.readUInt32BE(12 + i * 8) }));
      if (r.some(x => !x.count) || r.reduce((sum, x) => sum + x.count, 0) !== count) throw new Error('MP4 样本与时间表数量不符'); return r;
    };
    const decode = runs(stts), composition = ctts ? runs(ctts, ctts[0] === 1) : [{ count, value: 0 }];
    return { count, scale, offsetTicks, keys, decode, composition };
}

type MovieTiming = NonNullable<ReturnType<typeof movieTiming>>;
function visitSamples({ count, offsetTicks, decode, composition }: MovieTiming, visit: (sample: number, pts: bigint) => void) {
    let d = 0, c = 0, dl = decode[0].count, cl = composition[0].count, ticks = 0n;
    let minPts: bigint | undefined;
    for (let i = 1; i <= count; i++) {
      const pts = ticks + BigInt(composition[c].value) + offsetTicks;
      if (minPts === undefined || pts < minPts) minPts = pts;
      visit(i, pts);
      ticks += BigInt(decode[d].value);
      if (--dl === 0 && d + 1 < decode.length) dl = decode[++d].count;
      if (--cl === 0 && c + 1 < composition.length) cl = composition[++c].count;
    }
    return minPts;
}

function movieKeyframes(movie: Buffer, info: SeekMediaInfo, retained?: Set<number>, verify?: { timeBase: string; startPts?: number }) {
    const timing = movieTiming(movie, info, verify?.timeBase);
    if (!timing) return;
    const { keys, scale } = timing;
    const points: KeyframePoint[] = [];
    let key = 0;
    const minPts = visitSamples(timing, (i, pts) => {
      if (keys && keys[key] !== i) return;
      key++;
      if (retained && !retained.has(i)) return;
      const time = subtractTime(rational(pts, BigInt(scale)), info.origin);
      const ms = timeMs(time);
      if (ms <= info.durationMs + 1000) points.push({ time, timeMs: ms });
    });
    // 核对采样表推算的首帧刻度与 FFprobe 实际首帧刻度；若不一致（如复杂编辑表裁剪片头），回退扫描以避免写入错误索引。
    if (verify?.startPts !== undefined && minPts !== BigInt(verify.startPts)) return;
    points.sort((a, b) => a.timeMs - b.timeMs);
    if (!points.length || points.some((p, i) => !Number.isFinite(p.timeMs) || (i > 0 && p.timeMs <= points[i - 1].timeMs))) throw new Error('MP4 关键帧时间表无效');
    return points;
}

// 三份预览时间数组合计至多 12 MiB，超出单份预算的素材沿用局部探测。
const maxPreviewSamples = 4 * 1024 * 1024 / Float64Array.BYTES_PER_ELEMENT;
/** 仅在预览需要核对帧时读取 moov，跳过视频内容。 */
export async function readMp4FrameTimes(file: string, info: ProbedFile, signal?: AbortSignal): Promise<Float64Array | undefined> {
  if (info.videoStartPts === undefined) return;
  const f = await fs.promises.open(file, 'r');
  try {
    const movie = await readMovie(f, signal);
    if (signal?.aborted) throw abortError();
    const timing = movie && movieTiming(movie.data, info, info.timeBase, maxPreviewSamples);
    if (!timing) return;
    const times = new Float64Array(timing.count), originMs = timeMs(info.origin);
    const first = visitSamples(timing, (i, pts) => { times[i - 1] = Number(pts) / timing.scale * 1000 - originMs; });
    // 编辑列表裁掉片头或样本时间不可信时，不能直接用表中时间确认切点。
    if (first !== BigInt(info.videoStartPts)) return;
    times.sort();
    if (times[0] < -frameEpsilon || times[times.length - 1] > info.durationMs + 1) return;
    for (let i = 1; i < times.length; i++) if (times[i] <= times[i - 1]) return;
    times[0] = Math.max(0, times[0]);
    return times;
  } catch (error) {
    // 采样表结构异常时仍可局部解码核对。取消和真实文件读取错误交还调用方。
    if (signal?.aborted || (error as NodeJS.ErrnoException).code) throw error;
    return undefined;
  } finally { await f.close(); }
}

type Movie = NonNullable<Awaited<ReturnType<typeof readMovie>>>;
type Candidate = { sample: number; pos: number; size: number };

/** 只调整普通单 mdat 内本地音视频轨的块偏移；媒体仍按原顺序顺读。 */
function insertRecoveryPoints(movie: Movie, sizes: Buffer, candidates: Candidate[], prefix: Buffer) {
  const mdat = movie.mdat;
  if (!mdat || !candidates.length) return;
  const offsets = candidates.map(c => c.pos).sort((a, b) => a - b);
  if (offsets.some((pos, i) => i > 0 && pos === offsets[i - 1]) ||
      candidates.some(c => c.pos < mdat.start + 8 || c.pos + c.size > mdat.start + mdat.length || c.size + prefix.length > 0xffffffff)) return;
  const expanded = mdat.length + offsets.length * prefix.length;
  if (expanded > 0xffffffff) return;
  const absolute = (b: Buffer) => movie.start + b.byteOffset - movie.data.byteOffset;
  const length = Buffer.alloc(4); length.writeUInt32BE(expanded);
  const patches: BytesPatch[] = [{ start: mdat.start, bytes: length }];
  let budget = sizes.length;
  const top = boxes(movie.data);
  if (get(top, 'meta')) return;
  for (const track of top.filter(b => b.type === 'trak')) {
    const mdia = get(boxes(track.data), 'mdia');
    if (!mdia) return;
    const media = boxes(mdia), minf = get(media, 'minf');
    if (!minf || !['vide','soun'].includes(get(media, 'hdlr')?.toString('ascii', 8, 12) ?? '')) return;
    const mediaInfo = boxes(minf), stbl = get(mediaInfo, 'stbl'), dinf = get(mediaInfo, 'dinf');
    const dref = dinf && get(boxes(dinf), 'dref');
    if (!stbl || !dref || dref.length < 8 || dref.readUInt32BE(4) !== 1) return;
    const refs = boxes(dref.subarray(8));
    if (refs.length !== 1 || refs[0].type !== 'url ' || refs[0].data.length !== 4 || refs[0].data.readUInt32BE() !== 1) return;
    const table = boxes(stbl);
    if (get(table, 'saio') || get(table, 'saiz')) return;
    const locations = table.filter(b => b.type === 'stco' || b.type === 'co64');
    if (locations.length !== 1) return;
    const { data, type } = locations[0], width = type === 'co64' ? 8 : 4;
    budget += data.length;
    if (budget > 16 * 1024 ** 2 || data.length < 8 || data.length !== 8 + width * data.readUInt32BE(4)) return;
    const updated = Buffer.from(data.subarray(8));
    for (let i = 0; i < updated.length; i += width) {
      const old = width === 8 ? Number(updated.readBigUInt64BE(i)) : updated.readUInt32BE(i);
      if (old < mdat.start + 8 || old >= mdat.start + mdat.length) return;
      const next = old + precedingOffsets(offsets, old) * prefix.length;
      if (!Number.isSafeInteger(next) || (width === 4 && next > 0xffffffff)) return;
      if (width === 8) updated.writeBigUInt64BE(BigInt(next), i); else updated.writeUInt32BE(next, i);
    }
    if (updated.length) patches.push({ start: absolute(data) + 8, bytes: updated });
  }
  const updatedSizes = Buffer.from(sizes.subarray(12));
  for (const c of candidates) updatedSizes.writeUInt32BE(c.size + prefix.length, (c.sample - 1) * 4);
  patches.push({ start: absolute(sizes) + 12, bytes: updatedSizes });
  return { insertions: { offsets, prefix }, patches };
}

/** 仅在定位已确认跳错后，由预览工作线程完整检查同步样本。 */
export async function readMp4SeekOverlay(file: string, info: SeekMediaInfo): Promise<Mp4SeekOverlay | undefined> {
  const f = await fs.promises.open(file, 'r');
  try {
    const movie = await readMovie(f);
    if (!movie) return;
    const top = boxes(movie.data);
    if (get(top, 'mvex')) return;
    const videoTracks = top.filter(box => box.type === 'trak').flatMap(track => {
      const media = get(boxes(track.data), 'mdia');
      if (!media) return [];
      const children = boxes(media);
      const minf = get(children, 'minf');
      if (!minf || get(children, 'hdlr')?.toString('ascii', 8, 12) !== 'vide') return [];
      const table = get(boxes(minf), 'stbl');
      return table ? [boxes(table)] : [];
    });
    if (videoTracks.length !== 1) return;
    const table = videoTracks[0];
    const stsd = get(table, 'stsd'), stss = get(table, 'stss'), sizes = get(table, 'stsz');
    const runs = get(table, 'stsc'), wide = get(table, 'co64'), chunks = wide ?? get(table, 'stco');
    if (!stsd || !stss || !sizes || !runs || !chunks || stsd.readUInt32BE(4) !== 1) return;
    const entries = boxes(stsd.subarray(8));
    if (entries.length !== 1 || !['avc1', 'avc3'].includes(entries[0].type)) return;
    const avc = get(boxes(entries[0].data.subarray(78)), 'avcC');
    if (!avc || avc.length < 5) return;
    const prefix = (avc[4] & 3) + 1;
    const syncCount = stss.readUInt32BE(4), runCount = runs.readUInt32BE(4), chunkCount = chunks.readUInt32BE(4);
    const fixed = sizes.readUInt32BE(4), samples = sizes.readUInt32BE(8);
    if (!syncCount || syncCount > 500000 || !runCount || !samples || samples > 16000000 ||
      stss.length !== 8 + syncCount * 4 || sizes.length !== 12 + (fixed ? 0 : samples * 4) ||
      runs.length !== 8 + runCount * 12 || chunks.length !== 8 + chunkCount * (wide ? 8 : 4) || runs.readUInt32BE(8) !== 1) return;
    const header = Buffer.alloc(prefix + 64), retained = new Set<number>();
    const fileSize = (await f.stat()).size;
    let patches: BytesPatch[] = [];
    const absolute = (box: Buffer, at: number) => movie.start + box.byteOffset - movie.data.byteOffset + at;
    let leading: Mp4SeekOverlay['leading'];
    let insertions: Mp4SeekOverlay['insertions'];
    let recovery: Buffer | undefined;
    const candidates: Candidate[] = [];
    let marker: Buffer | undefined;
    const allowInterior = movie.mdat && !get(table, 'ctts') && !get(table, 'sbgp') && !get(table, 'sgpd');
    let sample = 1, run = 0, sync = 0;
    for (let chunk = 1; chunk <= chunkCount; chunk++) {
      if (run + 1 < runCount && runs.readUInt32BE(8 + (run + 1) * 12) === chunk) run++;
      const count = runs.readUInt32BE(12 + run * 12);
      if (!count || sample + count - 1 > samples || runs.readUInt32BE(16 + run * 12) !== 1) return;
      let pos = wide ? Number(chunks.readBigUInt64BE(8 + (chunk - 1) * 8)) : chunks.readUInt32BE(8 + (chunk - 1) * 4);
      const chunkStart = pos;
      for (let j = 0; j < count; j++, sample++) {
        const size = fixed || sizes.readUInt32BE(12 + (sample - 1) * 4);
        if (!Number.isSafeInteger(pos + size) || pos + size > fileSize) return;
        if (sync < syncCount && sample === stss.readUInt32BE(8 + sync * 4)) {
          let cursor = pos, foundSlice = false;
          while (cursor + prefix < pos + size) {
            const count = Math.min(header.length, pos + size - cursor);
            const read = isMainThread ? (await f.read(header, 0, count, cursor)).bytesRead : fs.readSync(f.fd, header, 0, count, cursor);
            if (read !== count) return;
            const length = header.readUIntBE(0, prefix);
            if (!length || cursor + prefix + length > pos + size) return;
            const type = header[prefix] & 31;
            if (type === 1 || type === 5) {
              if (type === 5) retained.add(sample);
              if ((sample === 1 || allowInterior) && type === 1 && !fixed && cursor === pos && length + prefix === size &&
                entries[0].type === 'avc1') {
                const nal = recoveryNal(avc, header.subarray(prefix, count), prefix, sample === 1);
                if (nal) {
                  marker = nal;
                  candidates.push({ sample, pos, size });
                  if (sample === 1 && (wide || fileSize + 8 <= 0xffffffff)) recovery = nal;
                }
              }
              foundSlice = true; break;
            }
            cursor += prefix + length;
          }
          if (!foundSlice) return;
          sync++;
        }
        pos += size;
      }
      if (chunk === 1 && recovery) {
        const sourceLength = pos - chunkStart, mdatSize = 8 + recovery.length + sourceLength;
        if (mdatSize <= 0xffffffff) {
          const mdat = Buffer.alloc(8);
          mdat.writeUInt32BE(mdatSize); mdat.write('mdat', 4);
          leading = { header: Buffer.concat([mdat, recovery]), sourceStart: chunkStart, sourceLength };
          const offset = Buffer.alloc(wide ? 8 : 4), length = Buffer.alloc(4);
          if (wide) offset.writeBigUInt64BE(BigInt(fileSize + 8)); else offset.writeUInt32BE(fileSize + 8);
          length.writeUInt32BE(sizes.readUInt32BE(12) + recovery.length);
          patches.push({ start: absolute(chunks, 8), bytes: offset }, { start: absolute(sizes, 12), bytes: length });
          retained.add(1);
        }
      }
    }
    if (sample !== samples + 1 || sync !== syncCount) return;
    const layout = marker && insertRecoveryPoints(movie, sizes, candidates, marker);
    if (layout) {
      patches = layout.patches;
      insertions = layout.insertions;
      leading = undefined;
      for (const c of candidates) retained.add(c.sample);
    }
    if (!retained.size || (!insertions && !leading && retained.size === syncCount)) return;
    const points = movieKeyframes(movie.data, info, retained);
    if (!points?.length) return;
    // 只覆盖原 stss 的数量及有效条目。后面的保留空间不参与解码，箱体大小与所有媒体偏移不变。
    const bytes = Buffer.alloc(4 + retained.size * 4);
    bytes.writeUInt32BE(retained.size);
    let at = 4;
    for (const index of [...retained].sort((a, b) => a - b)) { bytes.writeUInt32BE(index, at); at += 4; }
    patches.push({ start: absolute(stss, 4), bytes });
    patches.sort((a, b) => a.start - b.start);
    return { patches, leading, insertions, anchors: points.map(point => point.timeMs) };
  } finally { await f.close(); }
}
