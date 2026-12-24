import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from '../test/database.ts';
import { editorOf, withService, withStack, type Stack } from '../test/stack.ts';
import { CommandRefused, readTrunk, type Fields, type Records } from './editor-client.ts';

/** 公开目录里的一条：标题和修订号。 */
const published = ({ database }: Stack) =>
  database.exclusive(async db =>
    Object.fromEntries(
      Object.entries(await fixture.catalogue(db)).map(([key, item]) => [key, [item['title'], item['revision']]])
    )
  );
const template = (key: string, fields?: Record<string, unknown>) => fixture.template(key, fields) as Fields;
const change = (records: Records, id: string, fields: Fields): Records =>
  new Map([...records, [id, { ...records.get(id), ...fields }]]);
const refusedWith =
  (code: string, details: Record<string, unknown> = {}) =>
  (error: unknown) => {
    assert.ok(error instanceof CommandRefused, String(error));
    assert.equal(error.code, code, error.message);
    for (const [name, value] of Object.entries(details)) assert.deepEqual(error.details[name], value);
    return true;
  };

/** 工作台建好，主干保护是「需要审核」，四种角色各一个人。 */
const withTeam = (
  work: (
    team: Record<'admin' | 'editor' | 'reviewer' | 'merger', ReturnType<typeof editorOf>> & { stack: Stack }
  ) => Promise<void>
) =>
  withStack(async stack => {
    const accounts = await stack.database.exclusive(async db => {
      const admin = await fixture.account(db, 'admin');
      await fixture.initialize(db, admin);
      const member = async (role: 'editor' | 'reviewer' | 'merger') => {
        const user = await fixture.account(db, role);
        await fixture.addMember(db, user, fixture.roles[role]);
        return user;
      };
      return {
        admin,
        editor: await member('editor'),
        reviewer: await member('reviewer'),
        merger: await member('merger')
      };
    });
    await withService(stack.env, base =>
      work({
        stack,
        admin: editorOf(stack, base, accounts.admin),
        editor: editorOf(stack, base, accounts.editor),
        reviewer: editorOf(stack, base, accounts.reviewer),
        merger: editorOf(stack, base, accounts.merger)
      })
    );
  });

test('编辑、推送、送审、审核、合并、恢复走一遍，公开目录只在合并时变', () =>
  withTeam(async ({ stack, editor, reviewer, merger }) => {
    const branch = editor.client.branch('新建陶杯', await editor.latest());
    await editor.client.push(branch, new Map([['cup', template('cup', { name: '陶杯' })]]), '新建陶杯');
    const pull = await editor.client.submit(branch, '新建陶杯');
    assert.deepEqual(pull.blockers, ['approvals_missing']);
    assert.deepEqual(await published(stack), {});

    await assert.rejects(editor.client.approve(pull.pullId), refusedWith('forbidden'));
    await assert.rejects(merger.client.merge(pull.pullId), refusedWith('blocked'));
    await reviewer.client.approve(pull.pullId);
    await assert.rejects(reviewer.client.merge(pull.pullId), refusedWith('forbidden'));
    assert.deepEqual(await published(stack), {});
    await merger.client.merge(pull.pullId);
    assert.deepEqual(await published(stack), { cup: ['陶杯', 1] });

    // 改两次再送审：同一条分支可以接着推送
    const rename = editor.client.branch('改标题', await editor.latest());
    for (const name of ['粗陶杯', '灰釉陶杯'])
      await editor.client.push(rename, change(rename.records, 'cup', { name }), `改成${name}`);
    const renamed = await editor.client.submit(rename, '改标题');
    await reviewer.client.approve(renamed.pullId);
    await merger.client.merge(renamed.pullId);
    assert.deepEqual(await published(stack), { cup: ['灰釉陶杯', 2] });

    // 一次合并在主干上只有一个版本；恢复要等合并才生效
    const versions = await editor.trunk();
    assert.deepEqual(
      versions.map(version => version.records.get('cup')?.['name']),
      [undefined, '陶杯', '灰釉陶杯']
    );
    const restored = await editor.client.restore(versions, versions[1]!.commitId);
    const back = await editor.client.submit(restored, restored.name);
    assert.deepEqual(await published(stack), { cup: ['灰釉陶杯', 2] });
    await reviewer.client.approve(back.pullId);
    await merger.client.merge(back.pullId);
    assert.deepEqual(await published(stack), { cup: ['陶杯', 3] });
    assert.equal((await editor.latest()).records.get('cup')?.['name'], '陶杯');
  }));

test('公开模板没填完时能送审，批准和合并都被拒，公开目录不变', () =>
  withTeam(async ({ stack, admin, editor, reviewer }) => {
    const branch = editor.client.branch('半成品', await editor.latest());
    await editor.client.push(branch, new Map([['cup', template('cup', { image: null })]]), '半成品');
    const pull = await editor.client.submit(branch, '半成品');
    assert.ok(pull.blockers.includes('ext:checks'), pull.blockers.join());
    await assert.rejects(reviewer.client.approve(pull.pullId), CommandRefused);

    await admin.client.setPolicy('none');
    await assert.rejects(admin.client.merge(pull.pullId), CommandRefused);
    await assert.rejects(admin.client.mergeBranch(branch, '半成品'), CommandRefused);
    assert.deepEqual(await published(stack), {});

    // 同一条改成内部就能合并，只是不进公开目录
    const draft = admin.client.branch('内部草稿', await admin.latest());
    await admin.client.push(
      draft,
      new Map([['cup', template('cup', { image: null, visibility: 'internal' })]]),
      '草稿'
    );
    await admin.client.mergeBranch(draft, '内部草稿');
    assert.deepEqual(await published(stack), {});
    assert.equal((await admin.latest()).records.size, 1);
  }));

test('无需审核时直接合并：标识互换对得上，重复标识被拒并说明是哪一条', () =>
  withTeam(async ({ stack, admin, editor }) => {
    await admin.client.setPolicy('none');
    const first = admin.client.branch('两条', await admin.latest());
    await admin.client.push(
      first,
      new Map([
        ['one', template('cup', { name: '杯' })],
        ['two', template('map', { name: '图' })]
      ]),
      '两条'
    );
    await admin.client.mergeBranch(first, '两条');

    const swap = admin.client.branch('互换', await admin.latest());
    await admin.client.push(swap, change(change(swap.records, 'one', { key: 'map' }), 'two', { key: 'cup' }), '互换');
    await admin.client.mergeBranch(swap, '互换');
    assert.deepEqual(await published(stack), { cup: ['图', 2], map: ['杯', 2] });

    const before = await admin.latest();
    const duplicate = admin.client.branch('重复', before);
    await admin.client.push(duplicate, change(duplicate.records, 'one', { key: 'cup' }), '重复');
    // 整份目录才看得出来的问题由发布函数拦下，说明原样交给用户
    await assert.rejects(admin.client.mergeBranch(duplicate, '重复'), (error: unknown) => {
      assert.ok(error instanceof CommandRefused);
      assert.match(error.message, /标识和另一条模板重复/);
      assert.equal(error.details['reason'], 'duplicate-key');
      return true;
    });
    const many = admin.client.branch('太多', before);
    await admin.client.push(
      many,
      new Map([
        ...before.records,
        ...Array.from({ length: 199 }, (_, i) => [`more-${i}`, template(`more-${i}`)] as const)
      ]),
      '太多'
    );
    await assert.rejects(admin.client.mergeBranch(many, '太多'), (error: unknown) => {
      assert.ok(error instanceof CommandRefused);
      assert.match(error.message, /200/);
      assert.equal(error.details['reason'], 'too-many-public');
      return true;
    });
    assert.deepEqual(await published(stack), { cup: ['图', 2], map: ['杯', 2] });
    assert.equal((await admin.latest()).commitId, before.commitId);

    // 编辑者能推送，不能合并，也不能改主干保护
    const own = editor.client.branch('编辑者', await editor.latest());
    await editor.client.push(own, change(own.records, 'one', { name: '新杯' }), '改名');
    await assert.rejects(editor.client.mergeBranch(own, '改名'), refusedWith('forbidden'));
    await assert.rejects(editor.client.setPolicy('review'), refusedWith('forbidden'));
    await assert.rejects(editor.client.push(own, own.records, '没改'), /内容没有变化/);
  }));

test('两个人改了同一个字段：合并前要逐处选择，合并出来的就是选中的值', () =>
  withTeam(async ({ stack, admin, editor, reviewer }) => {
    await admin.client.setPolicy('none');
    const first = admin.client.branch('两条', await admin.latest());
    await admin.client.push(
      first,
      new Map([
        ['one', template('cup', { name: '杯' })],
        ['two', template('map', { name: '图' })]
      ]),
      '两条'
    );
    await admin.client.mergeBranch(first, '两条');

    const start = await admin.latest();
    const rename = async (person: typeof admin, suffix: string) => {
      const branch = person.client.branch(suffix, start);
      const records = change(change(start.records, 'one', { name: `杯${suffix}` }), 'two', { name: `图${suffix}` });
      await person.client.push(branch, records, suffix);
      return branch;
    };
    const theirs = await rename(admin, '甲');
    const mine = await rename(editor, '乙');
    const pull = await editor.client.submit(mine, '乙');
    assert.deepEqual(pull.candidate?.conflicts, []);
    await admin.client.mergeBranch(theirs, '甲');

    const before = await editor.pullRevision(pull.pullId);
    const conflicted = await editor.client.resolve(pull.pullId, before, () => null);
    assert.deepEqual(
      conflicted.candidate?.conflicts.map(({ entityId, field, source, target }) => [entityId, field, source, target]),
      [
        ['one', 'name', '杯乙', '杯甲'],
        ['two', 'name', '图乙', '图甲']
      ]
    );
    assert.ok(conflicted.blockers.includes('conflicts'), conflicted.blockers.join());
    await assert.rejects(admin.client.merge(pull.pullId), refusedWith('conflict'));

    // 预览已经重算过，照旧修订号再选一次会被拒绝
    await assert.rejects(
      editor.client.resolve(pull.pullId, before, () => 'source'),
      refusedWith('stale')
    );
    await assert.rejects(
      reviewer.client.resolve(pull.pullId, await reviewer.pullRevision(pull.pullId), () => 'source'),
      refusedWith('forbidden')
    );
    const chosen = await editor.client.resolve(pull.pullId, await editor.pullRevision(pull.pullId), conflict =>
      conflict.entityId === 'one' ? 'source' : { value: '两人商量的名字' }
    );
    assert.deepEqual(chosen.candidate?.conflicts, []);
    await admin.client.merge(pull.pullId);
    assert.deepEqual(await published(stack), { cup: ['杯乙', 3], map: ['两人商量的名字', 3] });
  }));

test('不是成员的账号读不到主干', () =>
  withTeam(async ({ stack }) => {
    const visitor = await stack.database.exclusive(db => fixture.account(db, 'visitor'));
    await assert.rejects(editorOf(stack, 'http://127.0.0.1:1', visitor).trunk(), /不是工作台 aiao-media 的成员/);
  }));

test('主干有很多版本时一页一页读完', async () => {
  const asked: unknown[] = [];
  const pages = [
    { more: true, commits: [{ commitId: 'root', message: '起点', authorId: null, units: [] }] },
    {
      more: false,
      commits: [
        {
          commitId: 'one',
          message: '新建',
          authorId: 'user',
          units: [{ entityId: 'cup', operation: 'insert', patch: { key: 'cup', name: '杯' } }]
        }
      ]
    }
  ];
  const versions = await readTrunk({
    supabaseUrl: 'http://rest',
    supabaseKey: 'key',
    teamId: 'team',
    token: 'token',
    fetch: async (_, init) => {
      asked.push((JSON.parse(String(init?.body)) as { p_after: unknown }).p_after);
      return Response.json(pages.shift());
    }
  });
  assert.deepEqual(asked, [null, 'root']);
  assert.deepEqual(versions.at(-1)?.records, new Map([['cup', { key: 'cup', name: '杯' }]]));
});
