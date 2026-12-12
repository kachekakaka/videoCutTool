import fs from 'fs';
import path from 'path';
import { ProcessingError } from '../../shared/processingTask';
import { acquireDataDirectory, directorySocketName } from '../services/DataDirectoryLock';

export const cliMarker = '.videocuttool-cli.json';
export async function acquireCliDirectory(directory: string) {
  await fs.promises.mkdir(directory, { recursive: true });
  const lock = await acquireDataDirectory(directory);
  const real = lock.directory;
  try {
    const marker = path.join(real, cliMarker);
    const entries = await fs.promises.readdir(real);
    if (!entries.includes(cliMarker)) {
      if (entries.some(entry => entry !== directorySocketName)) throw new ProcessingError('DATA_DIRECTORY_INVALID', '已有非空目录不能作为新的 CLI 数据目录，请选择独立空目录');
      await fs.promises.writeFile(marker, JSON.stringify({ purpose: 'videocuttool-cli', version: 1 }), { flag: 'wx' });
    } else {
      const value = JSON.parse(await fs.promises.readFile(marker, 'utf8'));
      if (value.purpose !== 'videocuttool-cli' || value.version !== 1) throw new ProcessingError('DATA_DIRECTORY_INVALID', 'CLI 用途标记无效');
    }
    return lock;
  } catch (error) { await lock.close(); throw error; }
}
