import fs from 'fs';
import path from 'path';
import net from 'net';
import { ProcessingError } from '../../shared/processingTask';

export const directorySocketName = '.vct-data-owner.sock';

export function directoryIdentity(directory: string) {
  const stat = fs.statSync(directory, { bigint: true });
  if (!stat.isDirectory()) throw new Error(`数据目录无效：${directory}`);
  return `${stat.dev}-${stat.ino}`;
}

/** 同一物理目录的不同入口共用一个系统锁。 */
export async function acquireDataDirectory(directory: string) {
  const real = await fs.promises.realpath(directory);
  const identity = directoryIdentity(real);
  const address = process.platform === 'win32'
    ? `\\\\.\\pipe\\vct-data-${identity}`
    : path.join(real, directorySocketName);
  const server = net.createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once('error', error => reject(new ProcessingError('DIRECTORY_BUSY', `数据目录无法独占，可能正由其他进程使用：${real}（${error.message}）`, 4)));
    server.listen(address, resolve);
  });
  return { directory: real, identity, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}
