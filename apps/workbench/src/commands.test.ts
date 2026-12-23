import { starterTemplates } from '@aiao-media/api-contracts/starter-templates';
import type { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixture, serveDatabase, type TestDatabase } from '../test/database.ts';
import { openInstalled } from '../test/stack.ts';
import { runCommand } from './commands.ts';
import { installFiles } from './install-files.ts';
import { describe } from './refusal.ts';
import type { Environment } from './settings.ts';

interface Bench extends TestDatabase {
  /** 执行一条命令，返回它写出来的话。 */
  run(command: string, env?: Environment): Promise<string>;
  /** 执行一条应该被拒绝的命令，返回拒绝的说明。 */
  refuse(command: string, env?: Environment): Promise<string>;
}

async function withBench(open: () => Promise<PGlite>, work: (bench: Bench) => Promise<void>): Promise<void> {
  const database = await serveDatabase(await open());
  const base: Environment = {
    ADMIN_OWNER_DATABASE_URL: database.url('postgres'),
    ADMIN_DATABASE_URL: database.url('admin_collaboration'),
    ADMIN_TEAM_ID: 'aiao-media',
    MEDIA_WORKBENCH_ENVIRONMENT: 'test'
  };
  const run = async (command: string, env: Environment = {}) => {
    const lines: string[] = [];
    await runCommand(command.split(' '), { env: { ...base, ...env }, log: line => lines.push(line) });
    return lines.join('\n');
  };
  try {
    await work({
      ...database,
      run,
      refuse: (command, env) =>
        run(command, env).then(
          output => assert.fail(`没有被拒绝：${output}`),
          (error: unknown) => describe(error)
        )
    });
  } finally {
    await database.close();
  }
}

const titles = ({ exclusive }: TestDatabase) =>
  exclusive(async db =>
    Object.fromEntries(Object.entries(await fixture.catalogue(db)).map(([key, item]) => [key, item['title']]))
  );
const count = ({ exclusive }: TestDatabase, table: string) =>
  exclusive(async db => Number(await fixture.value(db, `SELECT count(*) FROM ${table}`)));
const starterTitles = Object.fromEntries(starterTemplates.map(({ id, title }) => [id, title]));

test('安装、再安装、回退、再安装；没装时别的命令都说清楚要先装', () =>
  withBench(fixture.mediaProject, async bench => {
    for (const command of ['verify', 'rollback', 'import-templates', 'set-policy none'])
      assert.match(await bench.refuse(command), /先运行 install/, command);
    assert.match(await bench.run('install'), /核对全部通过/);
    assert.match(await bench.run('install'), /核对全部通过/);
    assert.match(await bench.run('verify'), /核对全部通过/);
    for (let times = 0; times < 2; times++) assert.match(await bench.run('rollback'), /已回退/);
    assert.match(await bench.run('install'), /核对全部通过/);
    assert.match(await bench.refuse('import-templates'), /先运行 init/);
  }));

test('权限被改过时核对逐条指出来；重跑安装能修好换掉的函数，修不了多给的权限', () =>
  withBench(openInstalled, async bench => {
    await bench.exclusive(db => fixture.resetCallerGrants(db));
    assert.match(
      await bench.refuse('verify'),
      /不要启动命令服务：[\s\S]*public\.rx_caller_grants\(\) 不是协作包的版本/
    );
    await bench.run('install');
    await bench.exclusive(db => db.exec('GRANT SELECT ON public.media_accounts TO admin_collaboration'));
    assert.match(
      await bench.refuse('install'),
      /95-assertions\.sql：[\s\S]*admin_collaboration 多了一项权限：public\.media_accounts SELECT/
    );
  }));

test('产品的迁移没做完时不安装', () =>
  withBench(fixture.mediaProject, async bench => {
    await bench.exclusive(db => db.exec('DROP TABLE media_private.workbench'));
    assert.match(await bench.refuse('install'), /先执行编号迁移/);
    assert.equal(await bench.exclusive(db => fixture.value(db, "SELECT to_regnamespace('rx_team')")), null);
  }));

test('设口令之前命令服务登录不了；口令只以校验值发给数据库，命令的输出里也没有', () =>
  withBench(fixture.installedProject, async bench => {
    const admin = await bench.exclusive(db => fixture.account(db, 'admin'));
    const env = { ADMIN_INITIAL_USER_ID: admin };
    assert.match(await bench.refuse('init', env), /数据库拒绝登录（28P01）[\s\S]*service-password/);
    assert.match(await bench.refuse('service-password'), /ADMIN_SERVICE_PASSWORD/);
    const output = await bench.run('service-password', { ADMIN_SERVICE_PASSWORD: 'correct-horse' });
    assert.doesNotMatch(output, /correct-horse/);
    const [role] = await bench.exclusive(db =>
      fixture.rows(db, "SELECT rolcanlogin, rolpassword FROM pg_authid WHERE rolname = 'admin_collaboration'")
    );
    assert.equal(role!['rolcanlogin'], true);
    assert.match(String(role!['rolpassword']), /^SCRAM-SHA-256\$/);
    // 上一次停在半路，接着执行就能做完
    assert.match(await bench.run('init', env), /导入了 11 条模板/);
  }));

test('初始化只收邮箱已验证、没停用的账号；被拒时什么都没建', () =>
  withBench(openInstalled, async bench => {
    const { unverified, disabled } = await bench.exclusive(async db => ({
      unverified: await fixture.account(db, 'unverified', { verified: false }),
      disabled: await fixture.account(db, 'disabled', { disabled: true })
    }));
    const missing = '00000000-0000-4000-8000-000000000000';
    assert.match(await bench.refuse('init', { ADMIN_INITIAL_USER_ID: unverified }), /邮箱还没有确认/);
    assert.match(await bench.refuse('init', { ADMIN_INITIAL_USER_ID: disabled }), /已停用/);
    assert.match(await bench.refuse('init', { ADMIN_INITIAL_USER_ID: missing }), /找不到这个账号/);
    assert.match(await bench.refuse('init', { ADMIN_INITIAL_USER_ID: 'someone@example.test' }), /UUID/);
    assert.match(
      await bench.refuse('init', { ADMIN_INITIAL_USER_ID: disabled, MEDIA_WORKBENCH_ENVIRONMENT: 'staging' }),
      /local、test、production/
    );
    assert.match(
      await bench.refuse('init', { ADMIN_INITIAL_USER_ID: disabled, ADMIN_DATABASE_URL: '' }),
      /ADMIN_DATABASE_URL/
    );
    assert.equal(await count(bench, 'rx_team.teams'), 0);
  }));

test('初始化：旧管理员都成为成员，线上已有的和打包的模板一次合并导入，重跑不改任何东西', () =>
  withBench(openInstalled, async bench => {
    const { admin, colleague, former } = await bench.exclusive(async db => {
      const publish = async (id: string, changes: object = {}) => {
        await db.query(
          "INSERT INTO public.media_content_drafts (kind, key, payload, revision) VALUES ('template', $1, '{}', 4)",
          [id]
        );
        await db.query(
          `INSERT INTO public.media_public_content (kind, key, payload, revision) VALUES ('template', $1, $2, 4)`,
          [id, JSON.stringify({ ...starterTemplates[0], id, title: `线上的 ${id}`, ...changes })]
        );
      };
      await publish('own');
      await publish('with-fields', { fields: [{ id: 'who' }] });
      await publish('ceramic');
      const former = await fixture.account(db, 'former', { admin: true });
      await db.query('UPDATE public.media_admin_memberships SET enabled = false WHERE user_id = $1', [former]);
      return {
        admin: await fixture.account(db, 'admin'),
        colleague: await fixture.account(db, 'colleague', { admin: true }),
        former
      };
    });
    const env = { ADMIN_INITIAL_USER_ID: admin };
    const output = await bench.run('init', env);
    assert.match(output, /工作台 aiao-media 已启用，管理员 admin@example\.test/);
    assert.match(output, /「线上的 with-fields」（with-fields）带有可填的参数/);
    assert.match(output, /「线上的 ceramic」（ceramic）和打包的版本不同/);
    assert.match(output, /导入了 13 条模板/);
    assert.deepEqual(await titles(bench), {
      ...starterTitles,
      own: '线上的 own',
      'with-fields': '线上的 with-fields'
    });

    const state = () =>
      bench.exclusive(async db => ({
        members: await fixture.rows(db, 'SELECT user_id, permissions FROM rx_team.members ORDER BY user_id'),
        merges: await fixture.value(
          db,
          'SELECT count(*)::int FROM rx_team.trunk_commits WHERE mainline_seq IS NOT NULL'
        ),
        policy: await fixture.value(db, `SELECT policy -> 'stages' FROM rx_team.workbenches`)
      }));
    const first = await state();
    assert.deepEqual(
      first.members.map(member => member['user_id']),
      [admin, colleague].sort()
    );
    assert.ok(!JSON.stringify(first.members).includes(former));
    assert.equal(first.merges, 1);
    assert.deepEqual(first.policy, []);

    const again = await bench.run('init', env);
    assert.match(again, /早已启用，没有改动/);
    assert.match(again, /没有要导入的/);
    assert.match(await bench.run('import-templates'), /没有要导入的/);
    assert.deepEqual(await state(), first);
    assert.match(await bench.refuse('init', { ...env, ADMIN_TEAM_ID: 'other' }), /已经启用了工作台 aiao-media/);
    assert.equal(await count(bench, 'rx_team.teams'), 1);
    assert.match(await bench.run('verify'), /核对全部通过/);
  }));

test('需要审核时不导入，并说明怎么办；主干保护能来回改', () =>
  withBench(openInstalled, async bench => {
    await bench.exclusive(async db => {
      const admin = await fixture.account(db, 'admin');
      await fixture.initialize(db, admin);
    });
    assert.match(await bench.refuse('import-templates'), /先运行 set-policy none/);
    assert.equal(await count(bench, 'rx_team.pulls'), 0);
    assert.match(await bench.run('set-policy none'), /无需审核/);
    assert.match(await bench.run('import-templates'), /导入了 11 条模板/);
    assert.deepEqual(await titles(bench), starterTitles);
    assert.match(await bench.run('set-policy review'), /需要审核/);
    assert.match(await bench.refuse('set-policy'), /none 或 review/);
  }));

interface Manifest {
  schemaVersion: number;
  entities: { fields: { field: string; required: boolean; nullable: boolean }[] }[];
}
/** 造几份下一版的清单，用完删掉。 */
async function withNextSchema(
  work: (
    write: (name: string, change: (fields: Manifest['entities'][0]['fields']) => void) => Promise<Environment>,
    version: number
  ) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-workbench-schema-'));
  const manifest = JSON.parse(await readFile((await installFiles()).schema, 'utf8')) as Manifest;
  try {
    await work(async (name, change) => {
      const next = structuredClone(manifest);
      next.schemaVersion++;
      change(next.entities[0]!.fields);
      const path = join(directory, name);
      await writeFile(path, JSON.stringify(next));
      return { ADMIN_SCHEMA_FILE: path, ADMIN_RELEASE_ID: 'release-2' };
    }, manifest.schemaVersion);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
const addRemark = (fields: Manifest['entities'][0]['fields']) => {
  fields.push({ ...fields.find(({ field }) => field === 'note')!, field: 'remark' });
};

test('换一份数据模式：先演练不改数据，再登记；主干上有不满足的记录时拒绝', () =>
  withBench(openInstalled, bench =>
    withNextSchema(async (write, current) => {
      const admin = await bench.exclusive(db => fixture.account(db, 'admin'));
      await bench.run('init', { ADMIN_INITIAL_USER_ID: admin });
      // 去掉系统字段：带着它们会撞上下面那条待修的问题
      await bench.exclusive(db =>
        db.exec("UPDATE rx_team.records SET fields = fields - '{createdAt,updatedAt,createdBy,updatedBy}'::text[]")
      );
      const versions = () =>
        bench.exclusive(async db => [
          await fixture.value(db, 'SELECT schema_version FROM rx_team.workbenches'),
          await fixture.value(db, 'SELECT schema_version FROM media_private.workbench')
        ]);

      assert.match(await bench.refuse('register-schema'), /ADMIN_RELEASE_ID/);
      assert.match(await bench.run('register-schema --dry-run', { ADMIN_RELEASE_ID: 'release-1' }), /已经是 \d+/);
      const strict = await write('strict.json', all => {
        Object.assign(
          all.find(({ field }) => field === 'note')!,
          { required: true, nullable: false }
        );
      });
      for (const command of ['register-schema --dry-run', 'register-schema'])
        assert.match(await bench.refuse(command, strict), /主干上有 11 处不满足数据模式[\s\S]* note：/);

      const wider = await write('wider.json', addRemark);
      assert.match(await bench.run('register-schema --dry-run', wider), /只是演练/);
      assert.deepEqual(await versions(), [current, current]);
      assert.match(await bench.run('register-schema', wider), /已登记/);
      assert.deepEqual(await versions(), [current + 1, current + 1]);
      assert.match(await bench.run('register-schema', wider), /已经是/);
    })
  ));

// 协作包 h200fa3ad3f 登记数据模式时不认系统字段，而浏览器写的和导入的记录都带着它们，所以有内容以后升不了级。
// 要在协作包里修：schemaViolations() 改用 entity.accepts()。修好后去掉 todo
test('导入过模板的工作台能升级数据模式', { todo: '等协作包放行系统字段' }, () =>
  withBench(openInstalled, bench =>
    withNextSchema(async write => {
      const admin = await bench.exclusive(db => fixture.account(db, 'admin'));
      await bench.run('init', { ADMIN_INITIAL_USER_ID: admin });
      assert.match(await bench.run('register-schema', await write('wider.json', addRemark)), /已登记/);
    })
  )
);

test('重新指定管理员只收能登录的账号', () =>
  withBench(openInstalled, async bench => {
    const { admin, next, disabled } = await bench.exclusive(async db => ({
      admin: await fixture.account(db, 'admin'),
      next: await fixture.account(db, 'next'),
      disabled: await fixture.account(db, 'disabled', { disabled: true })
    }));
    assert.match(await bench.refuse('reappoint-admin', { ADMIN_MEMBER_USER_ID: next }), /先运行 init/);
    await bench.run('init', { ADMIN_INITIAL_USER_ID: admin });
    assert.match(await bench.refuse('reappoint-admin', { ADMIN_MEMBER_USER_ID: disabled }), /已停用/);
    await bench.run('reappoint-admin', { ADMIN_MEMBER_USER_ID: next });
    assert.deepEqual(
      await bench.exclusive(db =>
        fixture.value(db, 'SELECT permissions FROM rx_team.members WHERE user_id = $1', [next])
      ),
      fixture.roles.admin
    );
    // 首名管理员停用以后，命令换这名管理员执行
    await bench.exclusive(db =>
      db.query('INSERT INTO public.media_accounts (user_id, disabled) VALUES ($1, true)', [admin])
    );
    assert.match(await bench.run('set-policy review'), /需要审核/);
  }));

test('只有本地和测试环境能清空，清空后换一个团队能重建，公开目录一直在', () =>
  withBench(openInstalled, async bench => {
    const admin = await bench.exclusive(db => fixture.account(db, 'admin'));
    await bench.run('init', { ADMIN_INITIAL_USER_ID: admin });
    assert.match(await bench.refuse('wipe', { ADMIN_TEAM_ID: 'other' }), /other 没有启用/);
    await bench.exclusive(db => db.exec("UPDATE media_private.workbench SET environment = 'production'"));
    assert.match(await bench.refuse('wipe'), /只有本地和测试环境能清空/);
    assert.equal(await count(bench, 'rx_team.records'), 11);

    await bench.exclusive(db => db.exec("UPDATE media_private.workbench SET environment = 'local'"));
    assert.match(await bench.run('wipe'), /已清空/);
    assert.equal(await count(bench, 'rx_team.records'), 0);
    assert.deepEqual(await titles(bench), starterTitles);
    await bench.run('init', { ADMIN_INITIAL_USER_ID: admin, ADMIN_TEAM_ID: 'aiao-media-2' });
    assert.deepEqual(await titles(bench), starterTitles);
  }));

test('不认识的命令和多余的参数都拒绝，报错里不重复写过的内容', async () => {
  const context = { env: {}, log: () => undefined };
  for (const args of [[], ['help'], ['constructor'], ['postgres://postgres:hunter2@db/postgres']])
    await assert.rejects(runCommand(args, context), (error: Error) => {
      assert.match(error.message, /用法：workbench <命令>/);
      assert.doesNotMatch(error.message, /hunter2/);
      return true;
    });
  for (const args of [
    ['service-password', 'hunter2'],
    ['set-policy', 'hunter2'],
    ['register-schema', '--dry-run', 'hunter2']
  ])
    await assert.rejects(runCommand(args, context), (error: Error) => {
      assert.match(error.message, /口令和连接串请放在环境变量里/);
      assert.doesNotMatch(error.message, /hunter2/);
      return true;
    });
});
