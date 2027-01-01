import { starterTemplates } from '@aiao-media/api-contracts/starter-templates';
import type { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixture, historicalSql, serveDatabase, type TestDatabase } from '../test/database.ts';
import { openInstalled } from '../test/stack.ts';
import { asAdministrator } from './acting-admin.ts';
import { runCommand } from './commands.ts';
import type { EditorClient } from './editor-client.ts';
import { installFiles } from './install-files.ts';
import { activeWorkbench, asOwner } from './owner.ts';
import { describe } from './refusal.ts';
import type { Environment } from './settings.ts';

interface Bench extends TestDatabase {
  /** 执行一条命令，返回它写出来的话。 */
  run(command: string, env?: Environment): Promise<string>;
  /** 执行一条应该被拒绝的命令，返回拒绝的说明。 */
  refuse(command: string, env?: Environment): Promise<string>;
  /** 由管理员改主干，走和页面相同的命令接口。 */
  edit<T>(work: (client: EditorClient) => Promise<T>): Promise<T>;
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
        ),
      edit: work => asOwner(base, async db => asAdministrator(base, db, await activeWorkbench(db), work))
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
/** 旧页面发布过的一条模板。`draft` 是之后又存下、还没公开的修改。 */
async function publish(db: PGlite, id: string, changes: object = {}, draft?: object): Promise<void> {
  const payload = { ...starterTemplates[0], id, title: `线上的 ${id}`, ...changes };
  await db.query(
    "INSERT INTO public.media_content_drafts (kind, key, payload, revision) VALUES ('template', $1, $2, $3)",
    [id, JSON.stringify({ ...payload, ...draft }), draft ? 5 : 4]
  );
  await db.query(
    "INSERT INTO public.media_public_content (kind, key, payload, revision) VALUES ('template', $1, $2, 4)",
    [id, JSON.stringify(payload)]
  );
}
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

/** 产品的数据库停在 schema 40：平台 SQL 还是 0.0.33 的。 */
async function formerProject(): Promise<PGlite> {
  const db = await fixture.emptyProject();
  await db.exec(await historicalSql(40));
  return db;
}
/** 另一个用 AiaoRX 0.1.0 的项目：平台 SQL 是新的，没有媒体的表。 */
async function otherProject(): Promise<PGlite> {
  const db = await fixture.emptyProject();
  for (const name of [
    '01-rx-system-tables',
    '02-rx-sync-functions',
    '04-rx-utils-functions',
    'production/rx-change-grants'
  ])
    await db.exec(await readFile(new URL(`../../../docker/sql/${name}.sql`, import.meta.url), 'utf8'));
  return db;
}
/** 平台 SQL 是新的，媒体的编号迁移停在半路。 */
async function unfinishedProject(): Promise<PGlite> {
  const db = await fixture.mediaProject();
  await db.exec('DROP TABLE media_private.provider_credentials');
  return db;
}
/** 协作包一开始安装就会改的两样：多出来的模式，和换掉的授权函数。 */
const packageTraces = ({ exclusive }: TestDatabase) =>
  exclusive(db =>
    fixture.rows(
      db,
      `SELECT to_regnamespace('rx_team') AS team, to_regnamespace('admin_private') AS admin, prosrc AS grants
         FROM pg_proc WHERE oid = 'public.rx_caller_grants()'::regprocedure`
    )
  );

for (const [name, open] of [
  ['停在 schema 40 ', formerProject],
  ['缺媒体的表', unfinishedProject],
  ['是别的项目的库', otherProject]
] as const)
  test(`产品的数据库${name}时不安装，说明要先升到哪一版，什么都不改`, () =>
    withBench(open, async bench => {
      const before = await packageTraces(bench);
      assert.equal(await bench.refuse('install'), '产品的数据库还没升级到 schema 41，先执行编号迁移');
      assert.deepEqual(await packageTraces(bench), before);
      assert.deepEqual([before[0]!['team'], before[0]!['admin']], [null, null]);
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
      await publish(db, 'own');
      await publish(db, 'with-fields', { fields: [{ id: 'who' }] });
      await publish(db, 'ceramic');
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

test('初始化停在导入之前：这时合并别的会被拒，线上的模板还在；补导以后一条不少', () =>
  withBench(fixture.installedProject, async bench => {
    const admin = await bench.exclusive(async db => {
      await publish(db, 'own');
      return fixture.account(db, 'admin');
    });
    assert.match(await bench.refuse('init', { ADMIN_INITIAL_USER_ID: admin }), /service-password/);
    const before = await titles(bench);
    const merge = () => bench.exclusive(db => fixture.merge(db, admin, { new: fixture.template('new') }));
    await assert.rejects(merge(), { code: 'ZA001', message: /线上还有 1 条模板没有导入工作台.*import-templates/ });
    assert.deepEqual(await titles(bench), before);

    await bench.run('service-password', { ADMIN_SERVICE_PASSWORD: 'correct-horse' });
    assert.match(await bench.run('import-templates'), /导入了 12 条模板/);
    await merge();
    assert.deepEqual(await titles(bench), { ...starterTitles, own: '线上的 own', new: '模板 new' });
  }));

test('线上有不合格的模板：说清怎么改，照着做就能导入', () =>
  withBench(openInstalled, async bench => {
    const admin = await bench.exclusive(async db => {
      await publish(db, 'own', { alt: '' });
      return fixture.account(db, 'admin', { admin: true });
    });
    const env = { ADMIN_INITIAL_USER_ID: admin };
    assert.match(
      await bench.refuse('init', env),
      /一条都没有导入。先运行 rollback，在旧页面改好，再运行 install 和 init：[\s\S]*「线上的 own」（own）：公开前要填写封面替代文本/
    );
    await bench.run('rollback');
    await bench.exclusive(db =>
      fixture.as(db, admin, async () => {
        const edit = (action: string, revision: number, payload: object | null) =>
          db.query("SELECT public.media_admin_content_self('template', 'own', $1, $2, gen_random_uuid(), $3)", [
            action,
            revision,
            payload && JSON.stringify(payload)
          ]);
        await edit('save', 4, { ...starterTemplates[0], id: 'own', title: '改好了' });
        await edit('publish', 5, null);
      })
    );
    await bench.run('install');
    assert.match(await bench.run('init', env), /导入了 12 条模板/);
    assert.deepEqual(await titles(bench), { ...starterTitles, own: '改好了' });
  }));

test('撤下过的打包模板导入以后仍不公开，操作的人看得到说明', () =>
  withBench(openInstalled, async bench => {
    const [withdrawn, hidden, kept] = [starterTemplates[0]!, starterTemplates[1]!, starterTemplates[2]!];
    const admin = await bench.exclusive(async db => {
      for (const starter of [withdrawn, kept]) await publish(db, starter.id, starter);
      // 在旧页面撤下：草稿还在，公开的那份没有了
      await db.query('DELETE FROM public.media_public_content WHERE key = $1', [withdrawn.id]);
      return fixture.account(db, 'admin');
    });
    const env = { ADMIN_INITIAL_USER_ID: admin };
    const without = (...templates: { id: string }[]) =>
      Object.fromEntries(Object.entries(starterTitles).filter(([id]) => !templates.some(item => item.id === id)));
    const notice = ({ id, title }: { id: string; title: string }) =>
      `「${title}」（${id}）在线上没有公开，导入后也只在工作台里能看到`;

    const output = await bench.run('init', env);
    assert.match(output, /导入了 11 条模板/);
    assert.ok(output.includes(notice(withdrawn)), output);
    assert.ok(!output.includes(notice(kept)));
    assert.deepEqual(await titles(bench), without(withdrawn));

    // 在工作台里改成内部的也一样：回退以后换一个团队重建，不会又公开
    await bench.exclusive(async db => {
      const [record] = await fixture.rows(
        db,
        "SELECT entity_id AS id, fields FROM rx_team.records WHERE fields ->> 'key' = $1",
        [hidden.id]
      );
      await fixture.merge(db, admin, {
        [String(record!['id'])]: { ...Object(record!['fields']), visibility: 'internal' }
      });
    });
    await bench.run('rollback');
    await bench.run('install');
    const again = await bench.run('init', { ...env, ADMIN_TEAM_ID: 'aiao-media-2' });
    for (const template of [withdrawn, hidden]) assert.ok(again.includes(notice(template)), again);
    assert.deepEqual(await titles(bench), without(withdrawn, hidden));
  }));

test('线上的模板存过没公开的修改：导入的是线上的版本，并说明那份修改没有带上', () =>
  withBench(openInstalled, async bench => {
    const starter = starterTemplates[0]!;
    const admin = await bench.exclusive(async db => {
      await publish(db, 'own', {}, { title: '没公开的修改' });
      await publish(db, starter.id, starter, { title: '没公开的修改' });
      await publish(db, 'plain');
      return fixture.account(db, 'admin');
    });
    const output = await bench.run('init', { ADMIN_INITIAL_USER_ID: admin });
    for (const [id, title] of [
      ['own', '线上的 own'],
      [starter.id, starter.title]
    ])
      assert.ok(output.includes(`「${title}」（${id}）存过还没公开的修改，没有导入`), output);
    assert.doesNotMatch(output, /（plain）/);
    assert.deepEqual(await titles(bench), { ...starterTitles, own: '线上的 own', plain: '线上的 plain' });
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
  entities: { entity: string; fields: { field: string; required: boolean; nullable: boolean }[] }[];
}
/** 造几份下一版的清单，用完删掉。 */
async function withNextSchema(
  work: (
    write: (name: string, change: (entities: Manifest['entities']) => void) => Promise<Environment>,
    version: number
  ) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'aiao-media-workbench-schema-'));
  const manifest = JSON.parse(await readFile((await installFiles()).schema, 'utf8')) as Manifest;
  try {
    await work(async (name, change) => {
      const next = structuredClone(manifest);
      next.schemaVersion++;
      change(next.entities);
      const path = join(directory, name);
      await writeFile(path, JSON.stringify(next));
      return { ADMIN_SCHEMA_FILE: path, ADMIN_RELEASE_ID: 'release-2' };
    }, manifest.schemaVersion);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
/** 已有实体加不了字段：打开过旧版的浏览器补不上新列。新增实体是支持的升级方式。 */
const addEntity = (entities: Manifest['entities']) => {
  entities.push({ ...structuredClone(entities[0]!), entity: 'TemplateNote' });
};

test('换一份数据模式：先演练不改数据，再登记；主干上有不满足的记录时拒绝', () =>
  withBench(openInstalled, bench =>
    withNextSchema(async (write, current) => {
      const admin = await bench.exclusive(db => fixture.account(db, 'admin'));
      await bench.run('init', { ADMIN_INITIAL_USER_ID: admin });
      // 浏览器写的和导入的记录都带着系统字段，登记时要认
      assert.equal(await count(bench, "rx_team.records WHERE fields ? 'createdBy'"), 11);
      const versions = () =>
        bench.exclusive(async db => [
          await fixture.value(db, 'SELECT schema_version FROM rx_team.workbenches'),
          await fixture.value(db, 'SELECT schema_version FROM media_private.workbench')
        ]);

      assert.match(await bench.refuse('register-schema'), /ADMIN_RELEASE_ID/);
      assert.match(await bench.run('register-schema --dry-run', { ADMIN_RELEASE_ID: 'release-1' }), /已经是 \d+/);
      const strict = await write('strict.json', ([template]) => {
        Object.assign(
          template!.fields.find(({ field }) => field === 'note')!,
          { required: true, nullable: false }
        );
      });
      for (const command of ['register-schema --dry-run', 'register-schema'])
        assert.match(await bench.refuse(command, strict), /主干上有 11 处不满足数据模式[\s\S]* note：/);

      const wider = await write('wider.json', addEntity);
      assert.match(await bench.run('register-schema --dry-run', wider), /只是演练/);
      assert.deepEqual(await versions(), [current, current]);
      assert.match(await bench.run('register-schema', wider), /已登记/);
      assert.deepEqual(await versions(), [current + 1, current + 1]);
      assert.match(await bench.run('register-schema', wider), /已经是/);
    })
  ));

test('新增的实体：登记之前和演练之后都不能编辑，登记以后可以', () =>
  withBench(openInstalled, bench =>
    withNextSchema(async write => {
      const admin = await bench.exclusive(db => fixture.account(db, 'admin'));
      await bench.run('init', { ADMIN_INITIAL_USER_ID: admin });
      const next = await write('entity.json', addEntity);
      const add = (id: string) =>
        bench.edit(async client => {
          const head = await bench.exclusive(db =>
            fixture.value(db, "SELECT head FROM rx_team.refs WHERE ref = 'shared'")
          );
          const branch = client.branch(id, { commitId: String(head), records: new Map(), entities: new Map() });
          await client.push(branch, new Map([[id, fixture.template(id)]]), id, new Map([[id, 'TemplateNote']]));
          await client.mergeBranch(branch, id);
        });
      const notes = () =>
        bench.exclusive(async db =>
          (await fixture.rows(db, "SELECT entity_id AS id FROM rx_team.records WHERE entity = 'TemplateNote'")).map(
            row => row['id']
          )
        );
      const refused = { name: 'CommandRefused', code: 'invalid', message: '实体不受支持' };

      await assert.rejects(add('before'), refused);
      await bench.run('register-schema --dry-run', next);
      await assert.rejects(add('dry-run'), refused);
      assert.deepEqual(await notes(), []);

      const before = await titles(bench);
      await bench.run('register-schema', next);
      await add('registered');
      assert.deepEqual(await notes(), ['registered']);
      // 新实体不是模板，灵感页不受影响
      assert.deepEqual(await titles(bench), before);
    })
  ));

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

test('生产环境的工作台回退以后，不能换成测试环境启用再清空', () =>
  withBench(openInstalled, async bench => {
    const admin = await bench.exclusive(db => fixture.account(db, 'admin'));
    const env = { ADMIN_INITIAL_USER_ID: admin };
    const production = { ...env, MEDIA_WORKBENCH_ENVIRONMENT: 'production' };
    await bench.run('init', production);
    // 启用着也改不了，而且不让人先去回退：回退以后同样改不了
    const refusal = /第一次启用时的环境是 production，不能改成 test/;
    const refused = await bench.refuse('init', env);
    assert.match(refused, refusal);
    assert.doesNotMatch(refused, /先回退/);

    await bench.run('rollback');
    await bench.run('install');
    assert.match(await bench.refuse('init', env), refusal);
    assert.match(await bench.refuse('wipe'), /aiao-media 没有启用|先运行 init/);
    assert.match(await bench.run('init', production), /重新启用/);
    assert.match(await bench.refuse('wipe'), /只有本地和测试环境能清空/);
    assert.equal(await count(bench, 'rx_team.records'), 11);
  }));

test('回退以后首名管理员停用或删掉了，换一个账号也能重新启用；成员和名称都是原来的', () =>
  withBench(openInstalled, async bench => {
    const people = await bench.exclusive(async db => ({
      first: await fixture.account(db, 'first'),
      second: await fixture.account(db, 'second', { admin: true }),
      outsider: await fixture.account(db, 'outsider')
    }));
    const members = () =>
      bench.exclusive(db =>
        fixture.rows(db, 'SELECT user_id, permissions FROM rx_team.members WHERE active ORDER BY user_id')
      );
    await bench.run('init', { ADMIN_INITIAL_USER_ID: people.first, ADMIN_TEAM_NAME: '原来的名称' });
    const before = await members();
    const enable = async () => {
      await bench.run('rollback');
      await bench.run('install');
      return bench.run('init', { ADMIN_INITIAL_USER_ID: people.outsider });
    };

    await bench.exclusive(db =>
      db.query('INSERT INTO public.media_accounts (user_id, disabled) VALUES ($1, true)', [people.first])
    );
    const output = await enable();
    assert.match(output, /工作台 aiao-media 重新启用，内容、成员和名称都是原来的/);
    assert.match(output, /ADMIN_INITIAL_USER_ID 只在新建工作台时有用[\s\S]*reappoint-admin/);
    assert.deepEqual(await members(), before);
    assert.equal(
      await bench.exclusive(db => fixture.value(db, 'SELECT name FROM media_private.workbench')),
      '原来的名称'
    );
    // 命令由还能登录的那名管理员执行
    assert.match(await bench.run('set-policy review'), /需要审核/);

    await bench.exclusive(async db => {
      await db.query('DELETE FROM public.media_workspaces WHERE owner_id = $1', [people.first]);
      await db.query('DELETE FROM auth.users WHERE id = $1', [people.first]);
    });
    assert.match(await enable(), /重新启用/);
    assert.match(await bench.run('set-policy none'), /无需审核/);
  }));

test('旧管理员里有邮箱没验证的：初始化被拒，什么都没建，处理好以后可以换一个首名管理员', () =>
  withBench(openInstalled, async bench => {
    const { first, second, blocked } = await bench.exclusive(async db => ({
      first: await fixture.account(db, 'first'),
      second: await fixture.account(db, 'second'),
      blocked: await fixture.account(db, 'blocked', { verified: false, admin: true })
    }));
    const refusal = await bench.refuse('init', { ADMIN_INITIAL_USER_ID: first });
    assert.match(refusal, /邮箱没验证，不能加为成员/);
    assert.ok(refusal.includes(blocked));
    assert.equal(await count(bench, 'rx_team.teams'), 0);

    await bench.exclusive(db =>
      db.query('UPDATE public.media_admin_memberships SET enabled = false WHERE user_id = $1', [blocked])
    );
    assert.match(await bench.run('init', { ADMIN_INITIAL_USER_ID: second }), /已启用，管理员 second@example\.test/);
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
