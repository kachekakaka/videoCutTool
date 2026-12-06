import { parentPort, workerData } from 'node:worker_threads';
import { serialize } from 'node:v8';
import { readMp4SeekOverlay, type SeekMediaInfo } from '../src/main/services/Mp4Index';

const port = parentPort!;
const info = new Promise<SeekMediaInfo>(resolve => port.once('message', resolve));
void readMp4SeekOverlay(workerData.file, info, true).then(index => {
  port.postMessage(index ? serialize(index) : null);
}).finally(() => port.close());
