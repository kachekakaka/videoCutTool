import { parentPort, workerData } from 'node:worker_threads';
import { serialize } from 'node:v8';
import { readMp4SeekOverlay } from '../src/main/services/Mp4Index';

const port = parentPort!;
void readMp4SeekOverlay(workerData.file, workerData.info).then(index => {
  port.postMessage(index ? serialize(index) : null);
}).finally(() => port.close());
