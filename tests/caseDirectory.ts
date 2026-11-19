import fs from 'fs';
import path from 'path';
import { onTestFinished } from 'vitest';

export async function caseDirectory(defaultBase: string, prefix: string) {
  const isolatedRoot = process.env.VCT_TEST_OUTPUT_ROOT;
  const base = isolatedRoot ? path.join(isolatedRoot, path.basename(path.dirname(defaultBase)), path.basename(defaultBase)) : defaultBase;
  await fs.promises.mkdir(base, { recursive: true });
  const realBase = await fs.promises.realpath(base);
  const directory = await fs.promises.mkdtemp(path.join(realBase, prefix));
  onTestFinished(async ({ task }) => {
    if (task.result?.state !== 'pass') return;
    const resolved = await fs.promises.realpath(directory);
    if (path.dirname(resolved) !== realBase || resolved !== directory) throw new Error('用例目录位置发生变化，已保留');
    await fs.promises.rm(resolved, { recursive: true });
  });
  return directory;
}
