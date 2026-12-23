import { packageFiles, teamSqlDirectory } from '@rx-admin-template/collaboration/server';
import { join, resolve } from 'node:path';

/** 安装要读的文件都在哪里。协作包打进单文件之后找不到自己的目录，所以每一项都明确给出。 */
export interface InstallFiles {
  /** 协作包的迁移。 */
  readonly migrations: string;
  /** 协作包的安装基线，核对时用。 */
  readonly baseline: string;
  /** 平台的同步 SQL。装进已有数据库时不执行它，只用来核对。 */
  readonly platform: string;
  /** 团队 SQL 的根目录，下面是 `sql/01-…`。 */
  readonly team: string;
  /** 媒体自己的工作台 SQL。 */
  readonly workbench: string;
  /** 实体的数据模式清单，由 `packages/domain` 生成。 */
  readonly schema: string;
}

/** 由构建脚本置为 true。直接运行源码时没有它。 */
declare const WORKBENCH_BUNDLED: boolean | undefined;

/** 打包后各份文件在 `dist` 里的位置，构建脚本照着它复制。 */
export const bundledFiles: InstallFiles = {
  migrations: 'sql/collaboration',
  baseline: 'sql/install-baseline-host.json',
  platform: 'sql/platform',
  team: 'sql/team',
  workbench: 'sql/workbench',
  schema: 'collaboration-schema.json'
};

export async function installFiles(): Promise<InstallFiles> {
  if (typeof WORKBENCH_BUNDLED !== 'undefined')
    return Object.fromEntries(
      Object.entries(bundledFiles).map(([name, path]) => [name, join(import.meta.dirname, path as string)])
    ) as unknown as InstallFiles;
  const { supabase, platform } = await packageFiles();
  const repository = resolve(import.meta.dirname, '../../..');
  return {
    migrations: join(supabase, 'migrations'),
    baseline: join(supabase, 'install-baseline-host.json'),
    platform,
    team: await teamSqlDirectory(),
    workbench: join(repository, 'infra/supabase/workbench'),
    schema: join(repository, 'schema/collaboration-schema.json')
  };
}
