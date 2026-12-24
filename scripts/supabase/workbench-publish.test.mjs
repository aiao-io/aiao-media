/** 合并即发布（MEDIA-US-309 AC3～AC8、AC10、AC12 的 SQL 部分）。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { validatePublishedTemplate } from '../../packages/api-contracts/src/contracts/product-data.mjs';
import { templateProblems, toPublicTemplate } from '../../packages/domain/src/workbench/index.ts';
import { draftTemplateSamples, publicTemplateSamples } from '../../packages/domain/src/workbench/template-samples.ts';
import {
  account,
  catalogue,
  hostRefusalState,
  initialize,
  install,
  installedProject,
  merge,
  platformConfiguration,
  rows,
  template,
  value
} from './workbench-fixture.mjs';

/** 初始化好的工作台，跑完关掉。 */
async function withWorkbench(work) {
  const db = await installedProject();
  try {
    const admin = await account(db, 'admin');
    await initialize(db, admin);
    await work(db, admin);
  } finally {
    await db.close();
  }
}
const today = db => value(db, `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD')`);
/** 把公开目录里的更新日期改早，看得出来哪一条被重写过。 */
const backdate = db =>
  db.exec(`UPDATE public.media_public_content SET payload = payload || '{"updatedAt":"2026-01-01"}';
    UPDATE public.media_content_drafts SET payload = payload || '{"updatedAt":"2026-01-01"}';`);
/** 协作包把消息原样显示给合并的人，`detail` 给程序看。 */
const refused = (message, detail) => ({ code: hostRefusalState, message, detail });
const trunk = async db =>
  JSON.stringify(await rows(db, 'SELECT entity_id, fields FROM rx_team.records ORDER BY entity_id'));

test('命令服务的角色没有产品表的权限，它写下的合并照样发布', () =>
  withWorkbench(async (db, admin) => {
    for (const table of ['media_public_content', 'media_content_drafts'])
      assert.equal(
        await value(db, `SELECT has_table_privilege('admin_collaboration', $1, 'SELECT, INSERT, UPDATE, DELETE')`, [
          `public.${table}`
        ]),
        false
      );
    await merge(db, admin, { one: template('cup'), two: template('draft', { visibility: 'internal' }) });
    const published = await catalogue(db);
    assert.deepEqual(Object.keys(published), ['cup']);
    const { revision, ...payload } = published.cup;
    assert.equal(revision, 1);
    assert.doesNotThrow(() => validatePublishedTemplate(payload));
  }));

test('没有合并过的主干不发布；线上的模板没有全部导入之前不能合并，导入以后以主干为准', () =>
  withWorkbench(async (db, admin) => {
    for (const key of ['kept', 'old'])
      await db.exec(`
        INSERT INTO public.media_content_drafts (kind, key, payload, revision) VALUES ('template', '${key}', '{"id":"${key}"}', 7);
        INSERT INTO public.media_public_content (kind, key, payload, revision) VALUES ('template', '${key}', '{"id":"${key}"}', 7);
      `);
    const before = await catalogue(db);
    assert.equal(await value(db, 'SELECT media_private.publish_workbench()'), null);
    // 导入没做完就开始编辑：放行的话，没带上的都会从灵感页消失
    for (const changes of [{ one: template('cup') }, { one: template('cup'), two: template('old') }])
      await assert.rejects(
        merge(db, admin, changes),
        refused(
          `线上还有 ${3 - Object.keys(changes).length} 条模板没有导入工作台，现在合并会把它们撤下。请部署的人先运行 import-templates`,
          'catalogue-not-imported'
        )
      );
    assert.deepEqual([await catalogue(db), await trunk(db)], [before, '[]']);

    await merge(db, admin, {
      one: template('cup'),
      two: template('old', { visibility: 'internal' }),
      three: template('kept')
    });
    assert.deepEqual(Object.keys(await catalogue(db)), ['cup', 'kept']);
    // 撤下的旧条目记住了修订号，再公开时接着加
    await merge(db, admin, { two: template('old') });
    assert.equal((await catalogue(db)).old.revision, 8);
    await merge(db, admin, { three: null });
    assert.deepEqual(Object.keys(await catalogue(db)), ['cup', 'old']);
  }));

test('一次合并里互换标识：内容和标识对应正确，没有丢条目', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, { one: template('cup', { name: '甲' }), two: template('lamp', { name: '乙' }) });
    await merge(db, admin, { one: template('lamp', { name: '甲' }), two: template('cup', { name: '乙' }) });
    const published = await catalogue(db);
    assert.deepEqual(
      Object.entries(published).map(([key, item]) => [key, item.id, item.title, item.revision]),
      [
        ['cup', 'cup', '乙', 2],
        ['lamp', 'lamp', '甲', 2]
      ]
    );
  }));

test('撤下再公开时修订号接着加，没动过的条目连更新日期都不变', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, { one: template('cup'), two: template('lamp') });
    await backdate(db);
    const before = await catalogue(db);

    await merge(db, admin, { one: template('cup', { visibility: 'internal' }) });
    assert.deepEqual(await catalogue(db), { lamp: before.lamp });
    await merge(db, admin, { one: template('cup') });
    const after = await catalogue(db);
    assert.deepEqual(after.lamp, before.lamp);
    assert.equal(after.cup.revision, before.cup.revision + 1);
    assert.equal(after.cup.updatedAt, await today(db));

    // 只改备注和可见范围以外不公开的字段，不算内容变化
    await backdate(db);
    await merge(db, admin, { one: template('cup', { note: '给编辑看的' }) });
    assert.deepEqual(await catalogue(db), {
      cup: { ...after.cup, updatedAt: '2026-01-01' },
      lamp: before.lamp
    });
    // 删掉记录也是撤下
    await merge(db, admin, { two: null });
    assert.deepEqual(Object.keys(await catalogue(db)), ['cup']);
  }));

test('标识重复：合并失败，指出这次改的那条，主干和目录都不变', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, { one: template('cup'), two: template('lamp', { visibility: 'internal' }) });
    const before = [await trunk(db), await catalogue(db)];
    // 内部模板也占着标识
    for (const visibility of ['public', 'internal'])
      await assert.rejects(
        merge(db, admin, { three: template('lamp', { name: '第三条', visibility }) }),
        refused('模板「第三条」（lamp）不能合并：标识和另一条模板重复', 'duplicate-key')
      );
    assert.deepEqual([await trunk(db), await catalogue(db)], before);
  }));

test('公开的模板超过 200 条：合并失败，指出新公开的那条', () =>
  withWorkbench(async (db, admin) => {
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`r${i}`, template(`t-${i}`)]));
    await merge(db, admin, many);
    const before = [await trunk(db), await catalogue(db)];
    assert.equal(Object.keys(before[1]).length, 200);
    await assert.rejects(
      merge(db, admin, { r0: template('t-0', { name: '改过的旧模板' }), zz: template('zz') }),
      refused('模板「模板 zz」（zz）不能合并：公开的模板最多 200 条', 'too-many-public')
    );
    assert.deepEqual([await trunk(db), await catalogue(db)], before);
    await merge(db, admin, { zz: template('zz', { visibility: 'internal' }) });
    assert.equal(Object.keys(await catalogue(db)).length, 200);
  }));

test('没填完的内部模板能合并；公开的缺一项就失败，报错说清是哪一条、不带提示词', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, { one: { key: 'idea', name: '还没想好' }, two: template('cup') });
    assert.deepEqual(Object.keys(await catalogue(db)), ['cup']);
    await assert.rejects(
      merge(db, admin, { one: { key: 'idea', name: '还没想好', visibility: 'public' } }),
      refused('模板「还没想好」（idea）不能合并：公开前要填写提示词', 'invalid-field')
    );
    await assert.rejects(
      merge(db, admin, { one: { key: 'idea', name: '还没想好', visibility: 'secret' } }),
      refused('模板「还没想好」（idea）不能合并：可见范围只能是内部或公开', 'invalid-field')
    );
    // 标题和标识都没填、标题太长，也说得清楚
    await assert.rejects(
      merge(db, admin, { one: { prompt: '不该出现在报错里', visibility: 'public' } }),
      refused('模板「没有标题」不能合并：公开前要填写标题', 'invalid-field')
    );
    await assert.rejects(
      merge(db, admin, { one: template('idea', { name: '长'.repeat(10001) }) }),
      refused(`模板「${'长'.repeat(40)}」（idea）不能合并：标题最长 10000 个字符`, 'invalid-field')
    );
    assert.deepEqual(Object.keys(await catalogue(db)), ['cup']);
  }));

test('多行标签、两种布尔写法和空字段都转成公开目录的格式', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, {
      one: template('cup', {
        tags: ' 静物 \r\n\r\n\u3000暖色\u3000\n',
        needsReference: 1,
        note: '内部说明',
        purpose: ' '
      }),
      two: template('lamp', { needsReference: true, referenceModel: 'gpt-image-2', featuredRank: 3 }),
      three: template('vase', { needsReference: false, referenceModel: '', featuredRank: null, tags: null })
    });
    const { cup, lamp, vase } = await catalogue(db);
    assert.deepEqual(
      [cup.tags, cup.needsReference, cup.purpose, cup.style],
      [['静物', '暖色'], true, '创意设计', '通用']
    );
    assert.deepEqual([lamp.needsReference, lamp.referenceModel, lamp.featuredRank], [true, 'gpt-image-2', 3]);
    assert.deepEqual([vase.needsReference, vase.referenceModel, vase.featuredRank, vase.tags], [false, null, null, []]);
    assert.ok(!('note' in cup) && !('visibility' in cup));
  }));

const date = '2026-12-23';
/** 契约校验放不放行。 */
function publishable(payload) {
  try {
    validatePublishedTemplate(payload);
    return true;
  } catch {
    return false;
  }
}
/** 数据库对一批模板的结论，顺序与传入的相同。 */
const convert = (db, templates) =>
  rows(
    db,
    `SELECT t.payload, t.field, t.reason
     FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS f(fields, n), LATERAL media_private.public_template(f.fields) t
     ORDER BY f.n`,
    [JSON.stringify(templates)]
  );

test('同一份样例，数据库和 validatePublishedTemplate 的结论一致，转出的内容和指出的问题也相同', () =>
  withWorkbench(async db => {
    assert.ok(publicTemplateSamples.length > 50);
    const results = await convert(
      db,
      publicTemplateSamples.map(sample => sample.fields)
    );
    for (const [index, { name, fields, problem }] of publicTemplateSamples.entries()) {
      const { payload, field, reason } = results[index];
      const expected = toPublicTemplate(fields, date);
      assert.equal(publishable(expected), problem === null, name);
      assert.deepEqual(payload && { ...payload, updatedAt: date }, problem === null ? expected : null, name);
      // 合并前的检查用 templateProblems，两处说同一句话
      const first = templateProblems(fields)[0];
      assert.deepEqual([field, reason], first ? [first.field, first.message] : [null, null], name);
    }
  }));

test('数据库放行的，契约校验一定放行：放过一条，用户端整个目录都打不开', () =>
  withWorkbench(async db => {
    const original = template('cup', {
      purpose: '海报',
      style: '静物',
      tags: '暖色',
      referenceModel: 'm',
      featuredRank: 1
    });
    const community = {
      ...original,
      rights: 'community-reference',
      image: '/image-examples/cup.jpg',
      source: 'https://github.com/aiao/cup'
    };
    // 各种空白、控制字符、换行和占两个字符的表情，放在开头、结尾、中间或单独出现
    const odd = [
      ...'\t\n\v\f\r\u001c\u0085\u00a0\u1680\u180e\u2000\u200b\u2028\u2029\u202f\u205f\u2060\u3000\ufeff\u0001 ',
      '\r\n',
      '🎨'
    ];
    const values = [0, 1, 2, -0.5, 1e21, true, false, '0', 'true', '', [], ['a'], {}];
    const sources = [
      'https://github.com:443/a',
      'https://github.com@evil.test/',
      'https://github.com\\@evil.test/',
      'https://x.com/a?b=1',
      'https://x.com/a#b',
      'http://x.com/a',
      'https://x.com.evil.test/',
      'HTTPS://X.com',
      'https://www.github.com/a'
    ];
    const templates = [original, community].flatMap(base => [
      base,
      ...sources.map(source => ({ ...base, source })),
      ...Object.keys(base).flatMap(key => [
        ...odd
          .flatMap(mark => [mark, mark + base[key], base[key] + mark, `${base[key]}${mark}q`])
          .map(text => ({ ...base, [key]: text })),
        ...values.map(item => ({ ...base, [key]: item }))
      ])
    ]);
    const results = await convert(db, templates);
    const accepted = results.filter(result => result.payload);
    assert.ok(accepted.length > 100 && accepted.length < templates.length);
    assert.deepEqual(
      accepted.filter(result => !publishable({ ...result.payload, updatedAt: date })),
      []
    );
  }));

test('领域规则放行的内部模板都能合并，不进公开目录', () =>
  withWorkbench(async (db, admin) => {
    const drafts = draftTemplateSamples.filter(sample => sample.problem === null);
    assert.ok(drafts.length > 2);
    await merge(db, admin, {
      ...Object.fromEntries(drafts.map(({ fields }, index) => [`d${index}`, { ...fields, key: `draft-${index}` }])),
      one: template('cup')
    });
    assert.deepEqual(Object.keys(await catalogue(db)), ['cup']);
  }));

test('公开目录被改动过：重跑安装以后和主干一致，修订号不倒退', () =>
  withWorkbench(async (db, admin) => {
    await merge(db, admin, { one: template('cup'), two: template('lamp') });
    const before = await catalogue(db);
    await db.exec(`
      UPDATE public.media_public_content SET payload = payload || '{"title":"被改过"}' WHERE key = 'cup';
      DELETE FROM public.media_public_content WHERE key = 'lamp';
      INSERT INTO public.media_content_drafts (kind, key, payload, revision) VALUES ('template', 'extra', '{}', 1);
      INSERT INTO public.media_public_content (kind, key, payload, revision) VALUES ('template', 'extra', '{}', 1);
    `);
    await assert.rejects(
      db.exec(`DO $$ BEGIN PERFORM 1 FROM media_private.workbench_problems() p WHERE p LIKE '公开目录与主干不一致%';
        IF FOUND THEN RAISE EXCEPTION '不一致'; END IF; END $$`),
      /不一致/
    );
    await install(db);
    const after = await catalogue(db);
    assert.deepEqual(Object.keys(after), ['cup', 'lamp']);
    assert.equal(after.cup.title, before.cup.title);
    assert.ok(after.cup.revision > before.cup.revision && after.lamp.revision > before.lamp.revision);
  }));

test('只碰提示词模板：供应商策略和模型配置不动', () =>
  withWorkbench(async (db, admin) => {
    await db.exec(`
      INSERT INTO public.media_content_drafts (kind, key, payload, revision) VALUES ('provider-policy', 'policy', '{"a":1}', 4);
      INSERT INTO public.media_public_content (kind, key, payload, revision) VALUES ('provider-policy', 'policy', '{"a":1}', 4);
      ${platformConfiguration}
    `);
    const others = async () => [
      await rows(db, `SELECT * FROM public.media_public_content WHERE kind <> 'template'`),
      await rows(db, `SELECT * FROM public.media_content_drafts WHERE kind <> 'template'`),
      await rows(db, 'SELECT * FROM public.media_platform_configuration')
    ];
    const before = await others();
    await merge(db, admin, { one: template('cup') });
    await merge(db, admin, { one: null });
    assert.deepEqual(await others(), before);
  }));

test('登记了还不会发布的种类：合并失败，不悄悄略过', () =>
  withWorkbench(async (db, admin) => {
    await db.exec(`ALTER TABLE media_private.workbench DROP CONSTRAINT workbench_kinds_check;
      UPDATE media_private.workbench SET kinds = '{template,something-new}'`);
    await assert.rejects(merge(db, admin, { one: template('cup') }), { code: '0A000' });
  }));
