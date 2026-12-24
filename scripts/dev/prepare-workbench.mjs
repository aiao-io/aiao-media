import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { localEnvironment, run, workspaceRoot } from '../supabase/supabase-local.mjs';
import { developmentAccounts } from './seed-accounts.mjs';

const permissions = {
  editor: ['read', 'edit', 'comment'],
  reviewer: ['read', 'comment', 'review']
};

/** 用预置账号的密码登录，取得账号标识和能调函数的客户端。 */
async function signIn({ env, url }, { email, password }) {
  const client = createClient(url, env.ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return { id: data.user.id, client };
}

/** 命令服务的设置。只有公开 key 和受限角色的连接串，没有签名密钥，也没有服务角色密钥。 */
export const serviceSettings = ({ env, url }, databaseUrl) => ({
  SUPABASE_URL: url,
  SUPABASE_ANON_KEY: env.ANON_KEY,
  ADMIN_DATABASE_URL: databaseUrl,
  // 管理端经自己的开发服务器转发命令，来源就是它的地址
  ADMIN_ALLOWED_ORIGINS: 'http://localhost:4302',
  ADMIN_API_PORT: '8790'
});

/** 设置写进只有自己能读的文件，由命令服务启动时读。目录在忽略名单里。 */
export async function writeServiceSettings(file, settings) {
  await mkdir(dirname(file), { recursive: true });
  const text = Object.entries(settings).map(([name, value]) => `${name}=${value}\n`);
  await writeFile(file, text.join(''), { mode: 0o600 });
  // 文件已经存在时，写入不会改它的权限
  await chmod(file, 0o600);
}

/**
 * 还不是成员的预置账号由预置管理员加进来；已经是成员的不动，改过的角色保留。
 *
 * @returns 预置管理员自己已经不是管理员时返回 false，一个都没加
 */
export async function addDevelopmentMembers(admin, teamId, accounts) {
  const call = async (name, args) => {
    const { data, error } = await admin.client.rpc(name, args);
    if (error) throw error;
    return data;
  };
  if ((await call('media_console_account')).role !== 'admin') return false;
  const members = await call('rx_team_members', { p_team_id: teamId });
  for (const { id, role } of accounts)
    if (!members.some(member => member.user_id === id))
      await call('media_console_add_member', { p_target: id, p_permissions: permissions[role] });
  return true;
}

/**
 * 库里已有的工作台；回退过的也算，接着用同一个。没有就起一个新标识：
 * 清空或重建本地库之后标识不同，浏览器里留下的旧副本才不会混进来。
 *
 * `policyUntouched` 表示主干保护从来没有改过，按操作记录判断：上一次启动可能停在初始化之后、改它之前。
 */
export async function findWorkbench(owner) {
  const { rows } = await owner.query(
    `SELECT s.team_id AS "teamId", w.team_id IS NOT NULL AS active,
       NOT EXISTS (
         SELECT 1 FROM public.admin_audit a WHERE a.team_id = s.team_id AND a.app_id = s.app_id AND a.action = 'policy'
       ) AS "policyUntouched"
     FROM admin_private.workspaces s LEFT JOIN media_private.workbench w USING (team_id, app_id)
     WHERE s.app_id = 'media' ORDER BY active DESC LIMIT 1`
  );
  return rows[0] ?? { teamId: `local-${randomUUID().slice(0, 8)}`, active: false, policyUntouched: true };
}

/**
 * 模型和音视频能力要不要改由合并发布。只有第一次启动的新库自己启用；以后没启用的就是有人停用过，不再替他打开。
 * 旧页面已经配过、或主干上已经有内容的也留给人决定，启用会改掉本机正在用的模型。
 *
 * @returns `enable` 现在启用，`ask` 提示要执行的命令，`done` 已经启用
 */
export async function capabilityStep(owner, { fresh }) {
  const { rows } = await owner.query('SELECT media_private.workbench_capability_state() AS state');
  const { enabled, current, trunk, waiting, problems } = rows[0].state;
  if (enabled) return 'done';
  const present = current.models + current.capabilities + trunk.models + trunk.capabilities;
  return fresh && present + waiting.length + problems.length === 0 ? 'enable' : 'ask';
}

/** 装好工作台，第一次还要初始化；之后只登记新的数据模式、补导模板。可以重复执行。 */
export async function prepareWorkbench(local, root = workspaceRoot) {
  const { env } = local;
  const databaseUrl = (user, password) => `postgresql://${user}:${password}@127.0.0.1:${env.DB_PORT}/postgres`;
  const ownerUrl = databaseUrl('supabase_admin', env.POSTGRES_PASSWORD);
  const password = randomUUID();
  const serviceUrl = databaseUrl('admin_collaboration', password);
  const workbench = (command, settings = {}) =>
    run(process.execPath, [resolve(root, 'apps/workbench/dist/workbench.mjs'), ...command.split(' ')], {
      env: { PATH: process.env.PATH, ADMIN_OWNER_DATABASE_URL: ownerUrl, ...settings }
    });

  await workbench('install');
  // 口令每次启动都换，不用记在别处
  await workbench('service-password', { ADMIN_SERVICE_PASSWORD: password });
  await writeServiceSettings(resolve(root, 'apps/workbench/tmp/local-dev.env'), serviceSettings(local, serviceUrl));

  const [admin, ...members] = await Promise.all(
    developmentAccounts
      .filter(({ role }) => role !== 'user')
      .map(async account => ({ role: account.role, ...(await signIn(local, account)) }))
  );
  const asOwner = async work => {
    const owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    return work(owner).finally(() => owner.end());
  };
  const { teamId, active, policyUntouched } = await asOwner(findWorkbench);
  const asService = { ADMIN_DATABASE_URL: serviceUrl };
  if (active) {
    await workbench('register-schema', { ADMIN_RELEASE_ID: 'local' });
    await workbench('import-templates', asService);
  } else
    await workbench('init', {
      ADMIN_TEAM_ID: teamId,
      ADMIN_INITIAL_USER_ID: admin.id,
      MEDIA_WORKBENCH_ENVIRONMENT: 'local',
      ...asService
    });
  // 排在改主干保护之前：第一次启动停在中途的，下次还认得出是新库
  const step = await asOwner(owner => capabilityStep(owner, { fresh: policyUntouched }));
  if (step === 'enable') await workbench('enable-capabilities');
  if (step === 'ask')
    console.log(
      '本机的模型和音视频能力没有启用合并发布，仍在旧页面改。要启用：先在工作台里建好、设好密钥，再执行\n' +
        '  node apps/workbench/dist/workbench.mjs enable-capabilities --dry-run（连接方法见 deploy/supabase/workbench.md 的「本地开发」）'
    );

  // 预置了编辑者和审核者，要审核才看得出两者的分工；之后在界面上改过的不再动
  if (policyUntouched) await workbench('set-policy review', asService);
  if (!(await addDevelopmentMembers(admin, teamId, members)))
    console.log('预置的管理员账号已经不是管理员，没有补预置的成员。都进不来时执行 workbench.mjs reappoint-admin');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await prepareWorkbench(await localEnvironment());
  console.log('内容工作台已准备：命令服务 http://127.0.0.1:8790，经管理端 http://localhost:4302/admin/ 使用');
}
