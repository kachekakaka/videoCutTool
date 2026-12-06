import fs from 'fs';

export type BytesPatch = { start: number; bytes: Buffer };
export type RecoveryInsertions = { offsets: number[]; prefix: Buffer };
type LeadingChunk = { header: Buffer; sourceStart: number; sourceLength: number };
export type Mp4SeekOverlay = { patches: BytesPatch[]; leading?: LeadingChunk; insertions?: RecoveryInsertions; anchors: number[] };

export function previewExtraBytes(index: Mp4SeekOverlay) {
  if (index.insertions) return index.insertions.offsets.length * index.insertions.prefix.length;
  return index.leading ? index.leading.header.length + index.leading.sourceLength : 0;
}

// 按原片坐标二分；指定步长后，比较的是各个标记在虚拟文件中的起始位置。
export function precedingOffsets(offsets: number[], position: number, stride = 0) {
  let lo = 0, hi = offsets.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsets[mid] + mid * stride < position) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export async function* readMp4SeekRange(file: string, index: Mp4SeekOverlay, size: number, start: number, end: number) {
  const offsets = index.insertions?.offsets ?? [], prefix = index.insertions?.prefix;
  const stride = prefix?.length ?? 0;
  const physical = (v: number) => {
    const n = precedingOffsets(offsets, v + 1, stride);
    return n ? Math.max(offsets[n - 1], v - n * stride) : v;
  };
  const first = physical(start), last = Math.min(size - 1, physical(end));
  if (first <= last) {
    let pos = first, insert = precedingOffsets(offsets, first), patch = 0;
    let virtual = first + insert * stride;
    const clip = (bytes: Buffer) => {
      const begin = virtual;
      virtual += bytes.length;
      return bytes.subarray(Math.max(0, start - begin), Math.max(0, Math.min(bytes.length, end + 1 - begin)));
    };
    for await (const data of fs.createReadStream(file, { start: first, end: last })) {
      const chunk = data as Buffer, next = pos + chunk.length;
      while (patch < index.patches.length && index.patches[patch].start < next) {
        const p = index.patches[patch], from = Math.max(pos, p.start), to = Math.min(next, p.start + p.bytes.length);
        if (from < to) p.bytes.copy(chunk, from - pos, from - p.start, to - p.start);
        if (p.start + p.bytes.length > next) break;
        patch++;
      }
      let from = 0;
      while (prefix && insert < offsets.length && offsets[insert] < next) {
        const at = offsets[insert++] - pos;
        const before = clip(chunk.subarray(from, at));
        if (before.length) yield before;
        const marker = clip(prefix);
        if (marker.length) yield marker;
        from = at;
      }
      const rest = clip(chunk.subarray(from));
      if (rest.length) yield rest;
      pos = next;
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
