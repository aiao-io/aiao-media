import { asAdministrator } from './acting-admin.ts';
import { disableCapabilities, enableCapabilities } from './capabilities.ts';
import { importTemplates } from './import-templates.ts';
import { install, rollback, setServicePassword, verify } from './install.ts';
import { activeWorkbench, asOwner } from './owner.ts';
import { Refusal } from './refusal.ts';
import { required, requiredAccount, secret, type Environment } from './settings.ts';
import { initialize, readSchema, reappointAdmin, registerSchema, wipe } from './workspace.ts';

export interface CommandContext {
  readonly env: Environment;
  readonly log: (line: string) => void;
}
interface Command {
  readonly summary: string;
  /** 能跟的参数，都不是机密。每个至多写一次。 */
  readonly options?: readonly string[];
  /** 几个参数能一起写，没有时只能写一个 */
  readonly combined?: true;
  run(context: CommandContext, options: readonly string[]): Promise<void>;
}

/** 部署时用的命令。都用数据库属主的连接 `ADMIN_OWNER_DATABASE_URL`，做完就退出。 */
export const commands: Readonly<Record<string, Command>> = {
  install: {
    summary: '安装或升级工作台，最后做全部核对。可以重复执行',
    run: ({ env, log }) => asOwner(env, db => install(db, log))
  },
  verify: {
    summary: '只做核对，逐条列出问题',
    run: ({ env, log }) => asOwner(env, db => verify(db, log))
  },
  'service-password': {
    summary: '设置命令服务的数据库口令 ADMIN_SERVICE_PASSWORD',
    run: async ({ env, log }) => {
      const password = await secret(env, 'ADMIN_SERVICE_PASSWORD');
      await asOwner(env, db => setServicePassword(db, password, log));
    }
  },
  init: {
    summary:
      '建工作台、指定首名管理员、导入模板。需要 ADMIN_TEAM_ID、ADMIN_INITIAL_USER_ID、MEDIA_WORKBENCH_ENVIRONMENT',
    run: async ({ env, log }) => {
      const input = {
        teamId: required(env, 'ADMIN_TEAM_ID'),
        name: env['ADMIN_TEAM_NAME'] || '内容工作台',
        environment: required(env, 'MEDIA_WORKBENCH_ENVIRONMENT'),
        adminId: requiredAccount(env, 'ADMIN_INITIAL_USER_ID'),
        schema: await readSchema(env['ADMIN_SCHEMA_FILE']),
        releaseId: env['ADMIN_RELEASE_ID'] || 'init'
      };
      // 导入要用命令服务的角色，先确认给了，免得建好工作台才发现
      await secret(env, 'ADMIN_DATABASE_URL');
      await asOwner(env, async db => importTemplates(env, db, await initialize(db, input, log), log));
    }
  },
  'register-schema': {
    summary: '登记数据模式，加 --dry-run 只演练。需要 ADMIN_RELEASE_ID',
    options: ['--dry-run'],
    run: async ({ env, log }, options) => {
      const input = {
        schema: await readSchema(env['ADMIN_SCHEMA_FILE']),
        releaseId: required(env, 'ADMIN_RELEASE_ID'),
        dryRun: options.includes('--dry-run')
      };
      await asOwner(env, db => registerSchema(db, input, log));
    }
  },
  'import-templates': {
    summary: '导入打包的模板，导入过的不再导',
    run: ({ env, log }) => asOwner(env, async db => importTemplates(env, db, await activeWorkbench(db), log))
  },
  'set-policy': {
    summary: '改主干保护：none 无需审核，review 需要审核',
    options: ['none', 'review'],
    run: async ({ env, log }, [option]) => {
      if (option !== 'none' && option !== 'review') throw new Refusal('要写明 none 或 review');
      await asOwner(env, async db =>
        asAdministrator(env, db, await activeWorkbench(db), client => client.setPolicy(option))
      );
      log(`主干保护已改成「${option === 'none' ? '无需审核' : '需要审核'}」`);
    }
  },
  'enable-capabilities': {
    summary: '模型和音视频能力改由合并发布，加 --dry-run 只演练，加 --allow-empty 允许清空线上的',
    options: ['--dry-run', '--allow-empty'],
    combined: true,
    run: ({ env, log }, options) => {
      const input = { dryRun: options.includes('--dry-run'), allowEmpty: options.includes('--allow-empty') };
      return asOwner(env, db => enableCapabilities(db, input, log));
    }
  },
  'disable-capabilities': {
    summary: '停用上一条，恢复启用前的模型和能力配置，提示词模板不受影响',
    run: ({ env, log }) => asOwner(env, db => disableCapabilities(db, log))
  },
  'reappoint-admin': {
    summary: '重新指定一名管理员 ADMIN_MEMBER_USER_ID，管理员都进不来时用',
    run: ({ env, log }) => {
      const userId = requiredAccount(env, 'ADMIN_MEMBER_USER_ID');
      return asOwner(env, db => reappointAdmin(db, userId, env['ADMIN_RELEASE_ID'] || 'emergency', log));
    }
  },
  rollback: {
    summary: '停用工作台，旧页面恢复可写。先停命令服务',
    run: ({ env, log }) => asOwner(env, db => rollback(db, log))
  },
  wipe: {
    summary: '清空工作台 ADMIN_TEAM_ID，只限本地和测试环境。先停命令服务',
    run: ({ env, log }) => {
      const teamId = required(env, 'ADMIN_TEAM_ID');
      return asOwner(env, db => wipe(db, teamId, log));
    }
  }
};

export const usage = [
  '用法：workbench <命令>',
  ...Object.entries(commands).map(([name, { summary }]) => `  ${name.padEnd(22)}${summary}`),
  '口令和连接串来自环境变量，或者 <变量名>_FILE 指向的只读文件，不写在命令行里。'
].join('\n');

/** 执行一条命令。参数不对时不把它写进报错：可能有人把口令写在了命令行里。 */
export async function runCommand(args: readonly string[], context: CommandContext): Promise<void> {
  const [name = '', ...options] = args;
  if (!Object.hasOwn(commands, name)) throw new Refusal(usage);
  const command = commands[name]!;
  const known = command.options ?? [];
  if (
    options.length > (command.combined ? known.length : 1) ||
    new Set(options).size < options.length ||
    !options.every(option => known.includes(option))
  )
    throw new Refusal(
      `${name} ${command.options ? `只能跟 ${command.options.join(' 或 ')}` : '不带参数'}。口令和连接串请放在环境变量里`
    );
  await command.run(context, options);
}
