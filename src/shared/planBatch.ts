import type { ExecutionStatus } from './types';

export const planActions = ['execute', 'retry', 'dequeue', 'delete'] as const;
export type PlanAction = typeof planActions[number];
export type PlanFilter = 'all' | ExecutionStatus;
export const batchLimit = 10000;
export interface PlanBatchRequest {
  action: PlanAction;
  filter: PlanFilter;
  ids: string[];
  generation: number;
}
export interface PlanActionResult {
  id: string;
  outcome: 'success' | 'skipped' | 'failed';
  reason?: string;
}
export interface PlanBatchResult {
  items: PlanActionResult[];
  stopReason?: string;
}
export function canApply(action: PlanAction, status: ExecutionStatus) {
  switch (action) {
    case 'execute': return status === 'ready';
    case 'retry': return status === 'failed';
    case 'dequeue': return status === 'queued';
    case 'delete': return status !== 'processing';
  }
}

export async function submitPlanBatches(request: PlanBatchRequest, send: (part: PlanBatchRequest) => Promise<PlanBatchResult>) {
  const items: PlanActionResult[] = [];
  const ids = [...new Set(request.ids)];
  for (let offset = 0; offset < ids.length; offset += batchLimit) {
    const part = ids.slice(offset, offset + batchLimit);
    let stopReason: string | undefined;
    try {
      const result = await send({ ...request, ids: part });
      items.push(...result.items);
      stopReason = result.stopReason;
    } catch (error) {
      for (const id of part) items.push({ id, outcome: 'failed', reason: '未收到操作回执：' + String(error) });
      stopReason = '批量操作因通信异常中止';
    }
    if (stopReason) {
      for (const id of ids.slice(offset + part.length)) items.push({ id, outcome: 'skipped', reason: stopReason });
      break;
    }
  }
  return items;
}
