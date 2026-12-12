/** 当前展示帧的已知边界。局部读取没有找到下一帧，不能据此判定已到片尾。 */
export interface FrameBounds { next?: number; first: boolean; last: boolean }

// 仅抵消媒体时间戳在秒、毫秒间换算的舍入误差。
export const frameEpsilon = 0.01;
export function frameMatches(target: number, shown: number, expected?: number, bounds?: FrameBounds): boolean | undefined {
  if (expected !== undefined) return Math.abs(shown - expected) < frameEpsilon;
  if (Math.abs(target - shown) < frameEpsilon) return true;
  if (shown > target) return target === 0 ? bounds?.first : false;
  if (bounds?.next !== undefined) return target < bounds.next - frameEpsilon;
  return bounds?.last ? true : undefined;
}
