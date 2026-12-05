// 仅对能够独立重建的开头画面声明恢复点：逐行 Baseline、单参考帧、单个完整 I 切片。
// 其他编码结构继续依赖原有 IDR，不能仅凭容器的关键帧标记推断没有前向依赖。
function bits(nal: Buffer) {
  const rbsp: number[] = [];
  for (let i = 1; i < nal.length; i++) {
    if (i >= 3 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    rbsp.push(nal[i]);
  }
  let pos = 0;
  const read = (n: number) => {
    if (pos + n > rbsp.length * 8) throw new Error('H.264 头部不完整');
    let result = 0;
    for (let i = 0; i < n; i++, pos++) result = result * 2 + ((rbsp[pos >> 3] >> (7 - pos % 8)) & 1);
    return result;
  };
  const ue = () => {
    let zeros = 0;
    while (!read(1)) if (++zeros > 30) throw new Error('无效的 H.264 码字');
    return 2 ** zeros - 1 + read(zeros);
  };
  return { read, ue };
}

export function leadingRecoveryNal(avc: Buffer, sliceHeader: Buffer, lengthBytes: number): Buffer | undefined {
  try {
    if (avc[0] !== 1 || avc[1] !== 66 || (avc[5] & 31) !== 1) return;
    const end = 8 + avc.readUInt16BE(6);
    if (avc[end] !== 1 || (avc[8] & 31) !== 7 || (avc[end + 3] & 31) !== 8) return;
    const s = bits(avc.subarray(8, end));
    if (s.read(8) !== 66) return;
    s.read(16);
    const spsId = s.ue();
    s.ue(); // log2_max_frame_num_minus4
    const poc = s.ue();
    if (poc === 0) s.ue(); else if (poc !== 2) return;
    if (s.ue() !== 1) return;
    s.read(1); s.ue(); s.ue();
    if (s.read(1) !== 1) return;
    const pps = bits(avc.subarray(end + 3, end + 3 + avc.readUInt16BE(end + 1)));
    const ppsId = pps.ue();
    if (pps.ue() !== spsId) return;
    pps.read(2);
    if (pps.ue() !== 0 || (sliceHeader[0] & 31) !== 1 || !(sliceHeader[0] & 0x60)) return;
    const slice = bits(sliceHeader);
    if (slice.ue() !== 0 || ![2, 7].includes(slice.ue()) || slice.ue() !== ppsId) return;
    // recovery_point SEI：当前帧即恢复完毕，保留原切片及所有后续参考帧。
    const nal = Buffer.from([6, 6, 1, 0xc4, 0x80]);
    const prefix = Buffer.alloc(lengthBytes);
    prefix.writeUIntBE(nal.length, 0, lengthBytes);
    return Buffer.concat([prefix, nal]);
  } catch { return; }
}
