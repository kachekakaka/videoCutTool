import { Worker } from 'node:worker_threads';
import { deserialize } from 'node:v8';
import { abortError } from '../src/main/services/MediaTools';
import type { SeekMediaInfo, Mp4SeekOverlay } from '../src/main/services/Mp4Index';

export function buildSeekOverlay(workerPath: string, file: string, info: SeekMediaInfo, signal: AbortSignal): Promise<Mp4SeekOverlay | undefined> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const worker = new Worker(workerPath, { workerData: { file, info } });
    let done = false;
    function close() {
      done = true;
      signal.removeEventListener('abort', cancel);
    }
    function fail(reason: unknown) {
      if (done) return;
      close();
      void worker.terminate().then(() => reject(reason), reject);
    }
    function cancel() { fail(abortError()); }
    signal.addEventListener('abort', cancel, { once: true });
    worker.once('error', fail);
    worker.once('exit', () => { if (!done) fail(new Error('预览校正线程提前退出')); });
    worker.once('message', bytes => {
      if (done) return;
      try {
        const index = bytes ? deserialize(bytes) as Mp4SeekOverlay : undefined;
        close(); resolve(index);
      } catch (error) { fail(error); }
    });
  });
}
