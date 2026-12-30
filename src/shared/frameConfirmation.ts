/** 当前展示帧的已知边界。局部读取没有找到下一帧，不能据此判定已到片尾。 */
export interface FrameBounds { start: number; next?: number; first: boolean; last: boolean }

// 仅抵消媒体时间戳在秒、毫秒间换算的舍入误差。
export const frameEpsilon = 0.01;

// 稍微避开帧起点的换算误差。长展示帧中间可能已越过下一组画面的解码起点。
export function seekInsideFrame(start: number, end: number): number {
  return start + Math.min(1, Math.max(0, end - start) / 2);
}

/** 取包含目标时刻的帧。目标在第一帧之前时返回 -1。 */
export function frameIndexAt(points: ArrayLike<number>, target: number): number {
  let low = 0, high = points.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (points[mid] - target < frameEpsilon) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

export function frameMatches(target: number, shown: number, expected?: number, bounds?: FrameBounds): boolean | undefined {
  if (expected !== undefined) return Math.abs(shown - expected) < frameEpsilon;
  if (Math.abs(target - shown) < frameEpsilon) return true;
  if (bounds && Math.abs(bounds.start - shown) >= frameEpsilon) return false;
  if (shown > target) return target === 0 ? bounds?.first : false;
  if (bounds?.next !== undefined) return target < bounds.next - frameEpsilon;
  return bounds?.last ? true : undefined;
}
