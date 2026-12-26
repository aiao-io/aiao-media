import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

/** 目录里每个文件的摘要；发布目录里只该有普通文件和目录，别的一律报错。 */
export async function digestFiles(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries.filter(entry => !entry.isDirectory());
  const digests = await Promise.all(
    files.map(async entry => {
      const path = join(entry.parentPath, entry.name);
      const name = relative(directory, path).split(sep).join('/');
      if (!entry.isFile()) throw new Error(`发布包里的 ${name} 不是普通文件`);
      return [
        name,
        createHash('sha256')
          .update(await readFile(path))
          .digest('hex')
      ];
    })
  );
  return Object.fromEntries(digests.sort(([a], [b]) => (a < b ? -1 : 1)));
}
