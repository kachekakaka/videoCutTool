import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { serialize, deserialize } from 'v8';
import { gzip, gunzip } from 'zlib';
import { promisify } from 'util';
import type { Mp4SeekOverlay } from './Mp4Index';

const compress = promisify(gzip), decompress = promisify(gunzip);
const filename = 'preview-seek-v3.bin';
const limit = 32 * 1024 * 1024;

// 只接受构建器能生成的字节范围。预览补丁始终绑定同一份原片，损坏时走原有的画面确认流程。
function valid(index: Mp4SeekOverlay, size: number) {
  if (!Array.isArray(index?.anchors) || !index.anchors.length || index.anchors.length > 500000 ||
      index.anchors.some((t, i) => !Number.isFinite(t) || (i > 0 && t <= index.anchors[i - 1]))) return false;
  const leading = index.leading;
  if (leading && (!Buffer.isBuffer(leading.header) || leading.header.length < 9 || leading.header.length > 32 ||
      !Number.isSafeInteger(leading.sourceStart) || leading.sourceStart < 0 || !Number.isSafeInteger(leading.sourceLength) ||
      leading.sourceLength < 1 || leading.sourceStart + leading.sourceLength > size ||
      leading.header.toString('ascii', 4, 8) !== 'mdat' ||
      leading.header.readUInt32BE() !== leading.header.length + leading.sourceLength)) return false;
  const inserted = index.insertions;
  if (inserted && (leading || !Buffer.isBuffer(inserted.prefix) ||
      inserted.prefix.length < 6 || inserted.prefix.length > 9 ||
      !Array.isArray(inserted.offsets) || !inserted.offsets.length || inserted.offsets.length > 500000 ||
      inserted.offsets.some((pos, i) => !Number.isSafeInteger(pos) || pos < 0 || pos >= size ||
        (i > 0 && pos <= inserted.offsets[i - 1])))) return false;
  return Array.isArray(index.patches) && (inserted ? index.patches.length >= 4 : index.patches.length === (leading ? 3 : 1)) &&
    index.patches.every((p, i, all) => Number.isSafeInteger(p.start) && p.start >= 0 && Buffer.isBuffer(p.bytes) &&
      p.bytes.length > 0 && p.start + p.bytes.length <= size &&
      (i === 0 || p.start >= all[i - 1].start + all[i - 1].bytes.length));
}

export async function readSavedSeekIndex(directory: string, identity: string, size: number): Promise<Mp4SeekOverlay | undefined> {
  try {
    const file = await fs.promises.open(path.join(directory, filename), 'r');
    try {
      if ((await file.stat()).size > limit) return;
      const record = deserialize(await decompress(await file.readFile(), { maxOutputLength: limit }));
      if (record?.confirmed === true && record.identity === identity && valid(record.index, size)) return record.index;
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('跳过不可读的预览校正索引', error);
  }
}

export async function writeSavedSeekIndex(directory: string, identity: string, index: Mp4SeekOverlay) {
  const dest = path.join(directory, filename), staging = dest + '.' + randomUUID() + '.tmp';
  const bytes = await compress(serialize({ identity, confirmed: true, index }));
  const file = await fs.promises.open(staging, 'wx');
  try {
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    await fs.promises.rename(staging, dest);
  } finally { await fs.promises.rm(staging, { force: true }); }
}
