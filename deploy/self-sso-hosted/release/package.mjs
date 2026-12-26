import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digestFiles } from './digest.mjs';

/**
 * 在打好的目录里写一份清单，服务器按它核对有没有传全、有没有多出东西。
 *
 * @param description - `app`、`version`、`commit`；`assets` 是要给旧页面多留一版的静态目录。
 */
export async function createPackage(directory, description) {
  const files = await digestFiles(directory);
  if ('release.json' in files) throw new Error('目录里已经有 release.json，要重新打包');
  await writeFile(
    join(directory, 'release.json'),
    JSON.stringify({ format: 1, ...description, files }, null, 2) + '\n'
  );
}
