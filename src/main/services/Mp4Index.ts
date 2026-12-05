import fs from 'fs';
import type { FileHandle } from 'fs/promises';
import { KeyframePoint } from '../../shared/types';
import { addTime, rational, subtractTime, timeMs } from '../../shared/mediaTime';
import { abortError, ProbedFile } from './MediaTools';
import { leadingRecoveryNal } from './H264RecoveryPoint';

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
    return movie && movieKeyframes(movie.data, info);
  } finally { await f.close(); }
}

async function readMovie(f: FileHandle, signal?: AbortSignal) {
    const size = (await f.stat()).size, h = Buffer.alloc(16);
    let movie: { data: Buffer; start: number } | undefined;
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
      if (type === 'moov') {
        if (movie || length > 64 * 1024 ** 2) return;
        const data = Buffer.alloc(length - head);
        if ((await f.read(data, 0, data.length, at + head)).bytesRead !== data.length) throw new Error('MP4 时间表读取不完整');
        movie = { data, start: at + head };
      }
      at += length;
    }
    return movie;
}

function movieKeyframes(movie: Buffer, info: ProbedFile, retained?: Set<number>) {
    const top = boxes(movie), mvhd = get(top, 'mvhd'); if (!mvhd || get(top, 'mvex')) return;
    const movieScale = timeScale(mvhd, '影片时间头 (mvhd)');
    const tracks = top.filter(b => b.type === 'trak').map(b => boxes(b.data)).filter(t => { const media = get(t, 'mdia'); return media && get(boxes(media), 'hdlr')?.toString('ascii', 8, 12) === 'vide'; });
    if (tracks.length !== 1 || info.streams.filter(s => s.type === 'video').length !== 1) return;
    const track = tracks[0], media = boxes(get(track, 'mdia')!);
    const scale = timeScale(get(media, 'mdhd'), '轨道时间头 (mdhd)');
    const minf = get(media, 'minf'); if (!minf) return;
    const table = get(boxes(minf), 'stbl'); if (!table) return;
    const samples = boxes(table), stts = get(samples, 'stts'), stsz = get(samples, 'stsz'), ctts = get(samples, 'ctts'), stss = get(samples, 'stss');
    if (!stts || !stsz) return;
    if (stsz.length < 12) throw new Error('MP4 样本大小表不完整');
    const count = stsz.readUInt32BE(8);
    if (!count) throw new Error('MP4 视频样本表没有样本');
    let offset = rational(0n, 1n);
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
        else { if (++mediaEdits !== 1 || i !== count - 1) return; offset = subtractTime(rational(empty, BigInt(movieScale)), rational(start, BigInt(scale))); }
      }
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
    let d = 0, c = 0, dl = decode[0].count, cl = composition[0].count, ticks = 0n, key = 0; const points: KeyframePoint[] = [];
    for (let i = 1; i <= count; i++) {
      if (!keys || keys[key] === i) {
        const time = subtractTime(addTime(rational(ticks + BigInt(composition[c].value), BigInt(scale)), offset), info.origin);
        const ms = timeMs(time); if (ms <= info.durationMs + 1000 && (!retained || retained.has(i))) points.push({ time, timeMs: ms }); key++;
      }
      ticks += BigInt(decode[d].value);
      if (--dl === 0 && d + 1 < decode.length) dl = decode[++d].count;
      if (--cl === 0 && c + 1 < composition.length) cl = composition[++c].count;
    }
    points.sort((a, b) => a.timeMs - b.timeMs);
    if (!points.length || points.some((p, i) => !Number.isFinite(p.timeMs) || (i > 0 && p.timeMs <= points[i - 1].timeMs))) throw new Error('MP4 关键帧时间表无效');
    return points;
}

type BytesPatch = { start: number; bytes: Buffer };
type LeadingChunk = { header: Buffer; sourceStart: number; sourceLength: number };
export type Mp4SeekOverlay = { patches: BytesPatch[]; leading?: LeadingChunk; anchors: number[] };

/** 虚拟文件末尾的 mdat 复用原片的第一个视频块，仅在第一帧前增加恢复标记。 */
export async function* readMp4SeekRange(file: string, index: Mp4SeekOverlay, size: number, start: number, end: number) {
  if (start < size) {
    let pos = start;
    for await (const data of fs.createReadStream(file, { start, end: Math.min(end, size - 1) })) {
      const chunk = data as Buffer;
      for (const patch of index.patches) {
        const first = Math.max(pos, patch.start), last = Math.min(pos + chunk.length, patch.start + patch.bytes.length);
        if (first < last) patch.bytes.copy(chunk, first - pos, first - patch.start, last - patch.start);
      }
      pos += chunk.length;
      yield chunk;
    }
  }
  if (!index.leading || end < size) return;
  const { header, sourceStart, sourceLength } = index.leading;
  const payload = size + header.length;
  if (start < payload) yield header.subarray(Math.max(0, start - size), Math.min(header.length, end - size + 1));
  if (end >= payload) yield* fs.createReadStream(file, {
    start: sourceStart + Math.max(0, start - payload),
    end: sourceStart + Math.min(sourceLength - 1, end - payload),
  });
}

/** 仅在实际跳错画面后检查 H.264 同步样本的 NAL 头，构造预览专用的范围映射。 */
export async function readMp4SeekOverlay(file: string, info: ProbedFile): Promise<Mp4SeekOverlay | undefined> {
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
    const header = Buffer.alloc(prefix + 1), retained = new Set<number>();
    const fileSize = (await f.stat()).size;
    const patches: BytesPatch[] = [];
    const absolute = (box: Buffer, at: number) => movie.start + box.byteOffset - movie.data.byteOffset + at;
    let leading: LeadingChunk | undefined;
    let recovery: Buffer | undefined;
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
          while (cursor + header.length <= pos + size) {
            if ((await f.read(header, 0, header.length, cursor)).bytesRead !== header.length) return;
            const length = header.readUIntBE(0, prefix);
            if (!length || cursor + prefix + length > pos + size) return;
            const type = header[prefix] & 31;
            if (type === 1 || type === 5) {
              if (type === 5) retained.add(sample);
              if (sample === 1 && type === 1 && !fixed && cursor === pos && length + prefix === size &&
                entries[0].type === 'avc1' && (wide || fileSize + 8 <= 0xffffffff)) {
                const first = Buffer.alloc(Math.min(length, 64));
                if ((await f.read(first, 0, first.length, pos + prefix)).bytesRead === first.length)
                  recovery = leadingRecoveryNal(avc, first, prefix);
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
    if (sample !== samples + 1 || sync !== syncCount || !retained.size || (!leading && retained.size === syncCount)) return;
    const points = movieKeyframes(movie.data, info, retained);
    if (!points?.length) return;
    // 只覆盖原 stss 的数量及有效条目。后面的保留空间不参与解码，箱体大小与所有媒体偏移不变。
    const bytes = Buffer.alloc(4 + retained.size * 4);
    bytes.writeUInt32BE(retained.size);
    let at = 4;
    for (const index of [...retained].sort((a, b) => a - b)) { bytes.writeUInt32BE(index, at); at += 4; }
    patches.push({ start: absolute(stss, 4), bytes });
    return { patches, leading, anchors: points.map(point => point.timeMs) };
  } finally { await f.close(); }
}
