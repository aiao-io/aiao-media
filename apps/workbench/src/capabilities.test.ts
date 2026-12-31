import type { PGlite } from '@electric-sql/pglite';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, serveDatabase, type TestDatabase } from '../test/database.ts';
import { editorOf, openInstalled, withService, withStack } from '../test/stack.ts';
import { runCommand } from './commands.ts';
import { CommandRefused, type Fields } from './editor-client.ts';
import { describe } from './refusal.ts';

/** 模型和音视频能力改由合并发布的两条命令（MEDIA-US-310 AC14、AC15 的命令行部分）。 */

const connection = (id: string, name: string) => ({ entity: 'ProviderConnection', id, fields: { name, key: id } });
const model = (id: string, name: string, connectionId: string) => ({
  entity: 'ImageModel',
  id,
  fields: {
    name,
    key: id,
    connectionId,
    upstreamModel: 'image-upstream',
    protocol: 'openai',
    credits: 1,
    visibility: 'public'
  }
});
const legacy = JSON.stringify([
  {
    id: 'legacy',
    name: '旧模型',
    model: 'x',
    baseUrl: 'https://legacy.example.test',
    apiKey: 'sk-legacy',
    credits: 1,
    protocol: 'openai'
  }
]);

interface Bench extends TestDatabase {
  readonly admin: string;
  run(command: string): Promise<string>;
  refuse(command: string): Promise<string>;
  models(): Promise<unknown>;
}
/** 已经启用的工作台，线上有一个用旧页面配好的模型，主干上什么能力都没有。 */
async function withBench(work: (bench: Bench) => Promise<void>): Promise<void> {
  const database = await serveDatabase(await openInstalled());
  const run = async (command: string) => {
    const lines: string[] = [];
    const env = { ADMIN_OWNER_DATABASE_URL: database.url('postgres') };
    await runCommand(command.split(' '), { env, log: line => lines.push(line) });
    return lines.join('\n');
  };
  try {
    const admin = await database.exclusive(async db => {
      const id = await fixture.account(db, 'admin');
      await fixture.initialize(db, id);
      await db.query('INSERT INTO public.media_platform_configuration (id, revision, models) VALUES ($1, 3, $2)', [
        'default',
        legacy
      ]);
      return id;
    });
    await work({
      ...database,
      admin,
      run,
      refuse: command =>
        run(command).then(
          output => assert.fail(`没有被拒绝：${output}`),
          (error: unknown) => describe(error)
        ),
      models: () =>
        database.exclusive(db =>
          fixture.value(
            db,
            `SELECT coalesce(jsonb_agg(m->>'id'), '[]') FROM public.media_platform_configuration, jsonb_array_elements(models) m`
          )
        )
    });
  } finally {
    await database.close();
  }
}
const setKey = (db: PGlite, admin: string, id: string) =>
  fixture.as(db, admin, () =>
    fixture.value(db, 'SELECT public.media_console_set_credential($1, $2, $3, gen_random_uuid())', [
      id,
      'https://marker-host.example.test',
      'sk-marker'
    ])
  );

test('启用能力：先演练，说清现在有多少、以后有多少、哪些缺密钥；停用以后恢复原来的，可以重复执行', () =>
  withBench(async bench => {
    await bench.exclusive(async db => {
      await fixture.merge(db, bench.admin, [
        connection('main', '主力'),
        connection('spare', '备用'),
        model('a', '甲', 'main'),
        model('b', '乙', 'spare')
      ]);
      await setKey(db, bench.admin, 'main');
    });
    const rehearsal = await bench.run('enable-capabilities --dry-run');
    assert.match(rehearsal, /现在公开的是 1 个图片模型、0 项音视频能力/);
    assert.match(rehearsal, /启用后是 1 个图片模型、0 项音视频能力/);
    assert.match(rehearsal, /图片模型「乙」（连接「备用」）/);
    assert.match(rehearsal, /只是演练，没有改数据/);
    assert.doesNotMatch(rehearsal, /marker/);
    assert.deepEqual(await bench.models(), ['legacy']);

    assert.match(await bench.run('enable-capabilities'), /已启用/);
    assert.deepEqual(await bench.models(), ['a']);
    assert.match(await bench.run('enable-capabilities'), /早已启用，没有改动/);
    assert.match(await bench.run('verify'), /核对全部通过/);

    assert.match(await bench.run('disable-capabilities'), /已停用/);
    assert.deepEqual(await bench.models(), ['legacy']);
    assert.match(await bench.run('disable-capabilities'), /没有启用，没有改动/);
    assert.match(await bench.run('verify'), /核对全部通过/);
  }));

test('主干发布不出任何内容、线上却有：演练和启用都拒绝，写明 --allow-empty 才清空', () =>
  withBench(async bench => {
    for (const command of ['enable-capabilities', 'enable-capabilities --dry-run'])
      assert.match(await bench.refuse(command), /全部撤下[\s\S]*--allow-empty/, command);
    assert.match(await bench.run('enable-capabilities --dry-run --allow-empty'), /只是演练/);
    assert.deepEqual(await bench.models(), ['legacy']);
    assert.match(await bench.run('enable-capabilities --allow-empty'), /启用后是 0 个图片模型/);
    assert.deepEqual(await bench.models(), []);
    // 整个工作台回退时，能力部分跟着恢复
    assert.match(
      await bench.run('rollback'),
      /模型和音视频能力也恢复成启用前的配置，连同当时的供应商密钥；之后换过的要在旧页面重新填/
    );
    assert.deepEqual(await bench.models(), ['legacy']);
  }));

test('主干上有发布不了的公开条目：逐条列出，不启用', () =>
  withBench(async bench => {
    await bench.exclusive(db =>
      fixture.merge(db, bench.admin, [model('a', '甲', 'gone'), { ...model('b', '乙', 'gone') }])
    );
    const refusal = await bench.refuse('enable-capabilities');
    assert.match(refusal, /图片模型「甲」用的供应商连接已经不在了/);
    assert.match(refusal, /图片模型「乙」用的供应商连接已经不在了/);
    assert.deepEqual(await bench.models(), ['legacy']);
  }));

test('启用前的配置里有不合格的地址：停用和回退照常恢复，并逐条写明要换掉哪些，不带地址', () =>
  withBench(async bench => {
    const warning = /读不出来[\s\S]*「媒体平台」页[\s\S]*图片模型「旧模型」\n {2}- 音视频能力「旧配音」$/;
    await bench.exclusive(db =>
      db.query(
        `UPDATE public.media_platform_configuration
         SET models = jsonb_set(models, '{0,baseUrl}', '"https://marker-host.example.test:8443"')
             || jsonb_build_array(models->0 || '{"id": "good", "name": "新模型"}'),
           capabilities = '[{"label": "旧配音", "baseUrl": "https://203.0.113.7/marker"}]'`
      )
    );
    for (const command of ['disable-capabilities', 'rollback']) {
      await bench.run('enable-capabilities --allow-empty');
      const output = await bench.run(command);
      assert.match(output, warning, command);
      assert.doesNotMatch(output, /marker|新模型/, command);
      assert.deepEqual(await bench.models(), ['legacy', 'good']);
    }
  }));

test('不认识的参数、写了两遍的参数都拒绝', () =>
  withBench(async bench => {
    assert.match(await bench.refuse('enable-capabilities --force'), /只能跟 --dry-run 或 --allow-empty/);
    assert.match(await bench.refuse('enable-capabilities --dry-run --dry-run'), /只能跟/);
    assert.match(await bench.refuse('disable-capabilities --dry-run'), /不带参数/);
    assert.match(await bench.refuse('set-policy none review'), /只能跟/);
  }));

test('公开的模型缺协议、官方预设的型号不认识：预览列出问题，批准和合并都被拒；改好以后能合并', () =>
  withStack(async stack => {
    const { admin, reviewer } = await stack.database.exclusive(async db => {
      const accounts = { admin: await fixture.account(db, 'admin'), reviewer: await fixture.account(db, 'reviewer') };
      await fixture.initialize(db, accounts.admin);
      await fixture.addMember(db, accounts.reviewer, fixture.roles.reviewer);
      return accounts;
    });
    await withService(stack.env, async base => {
      const [own, other] = [editorOf(stack, base, admin), editorOf(stack, base, reviewer)];
      await own.client.setPolicy('none');
      const items = [connection('main', '主力'), model('a', '甲', 'main')];
      const entities = new Map(items.map(({ id, entity }) => [id, entity]));
      const contents = (fields: Fields) =>
        new Map<string, Fields>(
          items.map(item => [item.id, item.id === 'a' ? { ...item.fields, ...fields } : item.fields])
        );
      for (const [title, fields, field] of [
        ['缺协议', { protocol: null }, 'protocol'],
        ['型号不认识', { preset: 'official', upstreamModel: 'unknown-model' }, 'upstreamModel']
      ] as const) {
        const branch = own.client.branch(title, await own.latest());
        await own.client.push(branch, contents(fields), title, entities);
        const pull = await own.client.submit(branch, title);
        assert.ok(pull.blockers.includes('ext:checks'), pull.blockers.join());
        await assert.rejects(other.client.approve(pull.pullId), CommandRefused);
        await assert.rejects(own.client.merge(pull.pullId), CommandRefused);
        // 不经审核直接合并的那条路也一样，拒绝时说得出是哪个字段
        const direct = own.client.branch(title, await own.latest());
        await own.client.push(direct, contents(fields), title, entities);
        await assert.rejects(own.client.mergeBranch(direct, title), (error: unknown) => {
          assert.ok(error instanceof CommandRefused);
          assert.match(JSON.stringify(error.details), new RegExp(`"${field}"`));
          return true;
        });
      }
      assert.equal((await own.latest()).records.size, 0);
      const branch = own.client.branch('改好了', await own.latest());
      await own.client.push(branch, contents({}), '改好了', entities);
      await own.client.mergeBranch(branch, '改好了');
      const latest = await own.latest();
      assert.equal(latest.entities.get('a'), 'ImageModel');
      assert.equal(latest.records.get('a')?.['protocol'], 'openai');
    });
  }));
