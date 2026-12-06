import fs from 'fs/promises';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { recoveryNal } from '../src/main/services/H264RecoveryPoint';
import { previewExtraBytes, readMp4SeekRange, type Mp4SeekOverlay } from '../src/main/services/Mp4SeekRange';

describe('MP4 预览恢复点', () => {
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
