/** 提示词模板：改、审、合、发布、冲突、恢复、停写。公开目录都经 API 的代码读。 */
import { validatePublishedTemplate } from '@aiao-media/api-contracts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { toPublicTemplate } from '../../../../packages/domain/src/workbench/public-template.ts';
import {
  draftTemplateSamples,
  publicTemplateSamples
} from '../../../../packages/domain/src/workbench/template-samples.ts';
import { handleAdmin } from '../../../api/src/admin-api.ts';
import { people } from './install.mjs';
import {
  check,
  contentOf,
  denied,
  editor,
  owner,
  publicTemplates,
  rows,
  rpc,
  run,
  serviceRole,
  supabase,
  teamId,
  without
} from './stack.mjs';
import { template } from './template.mjs';

/** 不用审核时改一次并合并。 */
export async function publish(title, changes, person = people.admin) {
  const own = editor(person);
  await own.client.mergeBranch(await own.edit(title, changes), title);
}
const trunkHead = async () => (await editor(people.admin).latest()).commitId;

check('309 AC1：编辑者改、推送、送审，审核者批准，合并者合并；/api/templates 合并前不变，合并后立即变', async () => {
  const [writer, reviewer, merger] = [people.editor, people.reviewer, people.merger].map(person => editor(person));
  const before = await publicTemplates();
  const branch = await writer.edit('灰釉陶杯', { 'role-one': { name: '灰釉陶杯' } });
  assert.deepEqual(await publicTemplates(), before);
  const { pullId, blockers } = await writer.client.submit(branch, '灰釉陶杯');
  assert.deepEqual(blockers, ['approvals_missing']);
  await assert.rejects(merger.client.merge(pullId), { name: 'CommandRefused', code: 'blocked' });
  await reviewer.client.approve(pullId);
  assert.deepEqual(await publicTemplates(), before);

  await merger.client.merge(pullId);
  const after = await publicTemplates();
  assert.equal(after['role-one'].title, '灰釉陶杯');
  assert.equal(after['role-one'].revision, before['role-one'].revision + 1);
  assert.deepEqual(without(after, 'role-one'), without(before, 'role-one'));
});

check('309 AC2：公开模板缺必填内容时能送审并列出问题，批准和合并被拒，公开目录不变', async () => {
  const before = await publicTemplates();
  const writer = editor(people.editor);
  const branch = await writer.edit('缺封面', { 'no-image': template('no-image', { image: null }) });
  const pull = await writer.client.submit(branch, '缺封面');
  assert.ok(pull.blockers.includes('ext:checks'), pull.blockers.join());
  const listed = error => {
    assert.match(JSON.stringify([error.message, error.details]), /封面/);
    return true;
  };
  await assert.rejects(editor(people.reviewer).client.approve(pull.pullId), listed);
  await assert.rejects(editor(people.merger).client.merge(pull.pullId), { name: 'CommandRefused' });
  assert.deepEqual(await publicTemplates(), before);
});

check('309 AC3：没填完的内部模板能合并但不公开；标识、长度、枚举不合法的仍被拒', async () => {
  await editor(people.admin).client.setPolicy('none');
  const before = await publicTemplates();
  await publish('还没想好', { idea: { key: 'idea', name: '还没想好', visibility: 'internal' } });
  assert.deepEqual(await publicTemplates(), before);
  assert.ok([...(await editor(people.admin).latest()).records.values()].some(({ key }) => key === 'idea'));
  for (const fields of [{ key: 'Not Valid' }, { name: '长'.repeat(10_001) }, { visibility: 'secret' }])
    await assert.rejects(
      publish('不合法', { idea: fields }),
      { name: 'CommandRefused' },
      JSON.stringify(fields).slice(0, 40)
    );
  assert.deepEqual(await publicTemplates(), before);
});

check('309 AC4：一次合并里互换两条公开模板的标识，内容和标识对应正确', async () => {
  const before = await publicTemplates();
  await publish('互换', { 'role-one': { key: 'role-four' }, 'role-four': { key: 'role-one' } });
  const after = await publicTemplates();
  assert.equal(after['role-one'].title, before['role-four'].title);
  assert.equal(after['role-four'].title, before['role-one'].title);
  assert.deepEqual(Object.keys(after), Object.keys(before));
});

check('309 AC5：撤下再公开时修订号接着加，没动过的条目修订号和更新日期都不变', async () => {
  // 日期只精确到天，先改成过去的一天才看得出有没有动
  for (const table of ['media_public_content', 'media_content_drafts'])
    await owner.query(
      `UPDATE public.${table} SET payload = payload || '{"updatedAt":"2026-01-01"}' WHERE kind = 'template'`
    );
  const before = await publicTemplates();
  await publish('撤下', { 'role-one': { visibility: 'internal' } });
  const { 'role-one': withdrawn, ...rest } = before;
  assert.deepEqual(await publicTemplates(), rest);
  await publish('再公开', { 'role-one': { visibility: 'public' } });
  const { 'role-one': again, ...untouched } = await publicTemplates();
  assert.deepEqual(untouched, rest);
  assert.equal(again.revision, withdrawn.revision + 1);
  assert.notEqual(again.updatedAt, '2026-01-01');
});

check('309 AC6：标识重复、公开超过 200 条时合并失败，说出是哪条、什么原因，主干和目录不变', async () => {
  const [before, head] = [await publicTemplates(), await trunkHead()];
  await assert.rejects(publish('重复', { 'role-one': { key: 'role-four' } }), error => {
    assert.equal(error.code, 'blocked');
    assert.deepEqual(
      error.details.findings.map(({ problem, field }) => [problem, field]),
      [['unique', 'key']]
    );
    return true;
  });
  const many = Array.from({ length: 201 - Object.keys(before).length }, (_, index) => `many-${index}`);
  await assert.rejects(publish('太多', Object.fromEntries(many.map(key => [key, template(key)]))), error => {
    assert.match(error.message, /模板 many-\d+.*最多 200 条/);
    assert.equal(error.details.reason, 'too-many-public');
    return true;
  });
  assert.deepEqual([await publicTemplates(), await trunkHead()], [before, head]);
});

check('309 AC7：多行标签、两种布尔写法和空字段都转成公开目录的格式，备注和可见范围不公开', async () => {
  // PGlite 的本机副本给真假值，SQLite 的给 1 和 0，两种都会推上来
  await publish('格式', {
    'format-number': template('format-number', { tags: ' 静物 \n\n暖色\n', needsReference: 1, note: '内部说明' }),
    'format-boolean': template('format-boolean', {
      needsReference: true,
      referenceModel: 'gpt-image-2',
      featuredRank: 3
    }),
    'format-false': template('format-false', { needsReference: false }),
    'format-zero': template('format-zero', { needsReference: 0 })
  });
  const found = await publicTemplates();
  const [number, boolean] = [found['format-number'], found['format-boolean']];
  assert.deepEqual(number.tags, ['静物', '暖色']);
  assert.deepEqual(
    [number.purpose, number.style, number.referenceModel, number.featuredRank],
    ['创意设计', '通用', null, null]
  );
  assert.deepEqual([boolean.referenceModel, boolean.featuredRank], ['gpt-image-2', 3]);
  assert.deepEqual(
    ['format-number', 'format-boolean', 'format-false', 'format-zero'].map(key => found[key].needsReference),
    [true, true, false, false]
  );
  // 契约会丢掉不认识的字段，所以要看库里存的原文
  const [{ payload }] = await rows(`SELECT payload FROM public.media_public_content WHERE key = 'format-number'`);
  assert.ok(!('note' in payload) && !('visibility' in payload));
});

check('309 AC8：同一批样例，数据库发布函数和 api-contracts 的结论一致', async () => {
  const convert = samples =>
    rows(
      `SELECT t.payload FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS f(fields, n),
         LATERAL media_private.public_template(f.fields) t ORDER BY f.n`,
      [JSON.stringify(samples.map(({ fields }) => fields))]
    );
  const accepted = payload => {
    try {
      validatePublishedTemplate(payload);
      return true;
    } catch {
      return false;
    }
  };
  const date = '2026-12-23';
  const results = await convert(publicTemplateSamples);
  assert.ok(results.length > 50 && results.length === publicTemplateSamples.length);
  for (const [index, { name, fields, problem }] of publicTemplateSamples.entries()) {
    const { payload } = results[index];
    assert.equal(payload !== null, problem === null, name);
    assert.equal(accepted(toPublicTemplate(fields, date)), problem === null, name);
    if (payload) assert.deepEqual({ ...payload, updatedAt: date }, toPublicTemplate(fields, date), name);
  }
  // 内部模板不公开，但两边对「能不能公开」的判断同样要一致
  for (const [index, { payload }] of (await convert(draftTemplateSamples)).entries()) {
    const { name, fields } = draftTemplateSamples[index];
    assert.equal(payload !== null, accepted(toPublicTemplate(fields, date)), name);
  }
});

check('309 AC10：公开目录和主干不一致时，重跑安装就对齐', async () => {
  const before = await publicTemplates();
  await owner.query(`DELETE FROM public.media_public_content WHERE key = 'role-one'`);
  await owner.query(
    `UPDATE public.media_public_content SET payload = payload || '{"title":"被改过"}' WHERE key = 'role-four'`
  );
  await assert.rejects(run('verify'), /公开目录与主干不一致：role-/);
  await run('install');
  const after = await publicTemplates();
  assert.deepEqual(contentOf(after), contentOf(before));
  for (const key of Object.keys(before)) assert.ok(after[key].revision >= before[key].revision, key);
});

check('309 AC11：登录账号和服务角色经旧函数、旧接口和直接写表都改不了公开模板，合并发布照常', async () => {
  const { admin } = people;
  const before = await publicTemplates();
  const change = {
    p_kind: 'template',
    p_key: 'role-one',
    p_action: 'withdraw',
    p_revision: before['role-one'].revision,
    p_request_id: randomUUID()
  };
  await assert.rejects(rpc(admin, 'media_admin_content_self', change), denied);
  await assert.rejects(rpc(admin, 'release_media_template_commit', { p_commit_id: randomUUID() }), denied);
  const server = { client: serviceRole };
  await assert.rejects(rpc(server, 'media_admin_content', { p_actor: admin.id, ...change }), denied);
  for (const table of ['media_public_content', 'media_content_drafts'])
    for (const write of [
      serviceRole.from(table).delete().eq('key', 'role-one'),
      serviceRole.from(table).update({ revision: 99 }).eq('key', 'role-one'),
      serviceRole.from(table).insert({ kind: 'template', key: 'x', payload: {}, revision: 1 })
    ])
      assert.equal((await write).error?.code, '42501', table);
  // 旧管理接口带着服务角色密钥，也一样
  const { url, env } = supabase;
  const response = await handleAdmin(
    new Request('http://127.0.0.1:4300/api/admin/content/template/role-one/withdraw', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${admin.token}`,
        origin: 'http://127.0.0.1:4300',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ revision: change.p_revision, requestId: randomUUID() })
    }),
    {
      MEDIA_SUPABASE_URL: url,
      MEDIA_SUPABASE_ANON_KEY: env.ANON_KEY,
      MEDIA_SUPABASE_SERVICE_ROLE_KEY: env.SERVICE_ROLE_KEY
    }
  );
  assert.ok(response.status >= 400, String(response.status));
  assert.deepEqual(await publicTemplates(), before);

  await publish('照常发布', { 'role-one': { name: '合并照常' } });
  assert.equal((await publicTemplates())['role-one'].title, '合并照常');
});

check('309 AC17：两个人改同一个字段，后合并的要选留哪一边，结果和选择一致', async () => {
  const { admin } = people;
  await publish('冲突准备', {
    'conflict-mine': template('conflict-mine'),
    'conflict-theirs': template('conflict-theirs')
  });
  const [mine, theirs] = [editor(people.editor), editor(admin)];
  const rename = suffix => ({ 'conflict-mine': { name: suffix }, 'conflict-theirs': { name: suffix } });
  // 两条分支从同一个版本出发
  const [late, early] = [await mine.edit('后合并', rename('乙')), await theirs.edit('先合并', rename('甲'))];
  const { pullId } = await mine.client.submit(late, '后合并');
  await theirs.client.mergeBranch(early, '先合并');

  const conflicted = await mine.client.resolve(pullId, await mine.pullRevision(pullId), () => null);
  assert.deepEqual(
    conflicted.candidate.conflicts.map(({ field, source, target }) => [field, source, target]),
    [
      ['name', '乙', '甲'],
      ['name', '乙', '甲']
    ]
  );
  await assert.rejects(theirs.client.merge(pullId), { name: 'CommandRefused', code: 'conflict' });
  const keyOf = new Map([...late.records].map(([id, { key }]) => [id, key]));
  const chosen = await mine.client.resolve(pullId, await mine.pullRevision(pullId), ({ entityId }) =>
    keyOf.get(entityId) === 'conflict-mine' ? 'source' : 'target'
  );
  assert.deepEqual(chosen.candidate.conflicts, []);
  await theirs.client.merge(pullId);
  const found = await publicTemplates();
  assert.deepEqual([found['conflict-mine'].title, found['conflict-theirs'].title], ['乙', '甲']);
});

check('309 AC18：恢复到某个版本，合并前访客看到的不变，合并后和那个版本一致', async () => {
  const own = editor(people.admin);
  const [chosen, recordsThen, publicThen] = [await trunkHead(), (await own.latest()).records, await publicTemplates()];
  await publish('又改了', { 'role-one': { name: '不要的标题' }, 'role-four': null, extra: template('extra') });
  const changed = await publicTemplates();
  const branch = await own.client.restore(await own.trunk(), chosen);
  assert.deepEqual(await publicTemplates(), changed);
  await own.client.mergeBranch(branch, branch.name);
  assert.deepEqual(contentOf(await publicTemplates()), contentOf(publicThen));
  const stamps = records =>
    new Map([...records].map(([id, fields]) => [id, without(fields, 'updatedAt', 'updatedBy')]));
  assert.deepEqual(stamps((await own.latest()).records), stamps(recordsThen));
  assert.equal(
    (await rows('SELECT count(*)::int AS n FROM rx_team.records WHERE team_id = $1', [teamId]))[0].n,
    recordsThen.size
  );
});
