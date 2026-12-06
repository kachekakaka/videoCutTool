import { Worker } from 'node:worker_threads';
import { deserialize } from 'node:v8';
import { abortError } from '../src/main/services/MediaTools';
import type { SeekMediaInfo, Mp4SeekOverlay } from '../src/main/services/Mp4Index';

export function screenMp4(workerPath: string, file: string, getInfo: () => Promise<SeekMediaInfo>, signal: AbortSignal): Promise<Mp4SeekOverlay | undefined> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    const worker = new Worker(workerPath, { workerData: { file } });
    let done = false;
    function close() {
      done = true;
      signal.removeEventListener('abort', cancel);
    }
    function fail(reason: unknown) {
      if (done) return;
      close();
      void worker.terminate();
      reject(reason);
    }
    function cancel() { fail(abortError()); }
    signal.addEventListener('abort', cancel, { once: true });
    worker.once('error', fail);
    worker.once('exit', () => { if (!done) fail(new Error('起播位置抽查线程提前退出')); });
    worker.once('message', bytes => {
      if (done) return;
      try {
        const index = bytes ? deserialize(bytes) as Mp4SeekOverlay : undefined;
        close(); resolve(index);
      } catch (error) { fail(error); }
    });
    void getInfo().then(value => { if (!done) worker.postMessage(value); }).catch(fail);
  });
}
