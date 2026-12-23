import { validatePublishedTemplate } from '@aiao-media/api-contracts';
import { getEntityMetadata } from '@aiao/rx';
import type { RecordCheck as CollaborationRecordCheck } from '@rx-admin-template/collaboration/server';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  connectionSamples,
  draftCapabilitySamples,
  draftImageModelSamples,
  imageOptionSamples,
  publicCapabilitySamples,
  publicImageModelSamples,
  voiceSamples
} from './capability-samples.js';
import { toPublicTemplate } from './public-template.js';
import { templateProblems, workbenchRecordCheck, type RecordCheck } from './record-checks.js';
import type { RecordSample } from './record-sample.js';
import type { RecordValue } from './record-values.js';
import { draftTemplateSamples, publicTemplateSamples, type TemplateSample } from './template-samples.js';
import { ENTITIES } from './workbench-entities.js';

const named = (samples: readonly TemplateSample[]) => samples.map(sample => [sample.name, sample] as const);
const fieldsOf = (sample: TemplateSample) => templateProblems(sample.fields).map(problem => problem.field);

/** 样例里不存在的键写成 undefined，记录里没有这种取值。 */
const recordOf = (sample: RecordSample, entity = 'PromptTemplate') => ({
  entity,
  fields: Object.fromEntries(
    Object.entries(sample.fields).filter((entry): entry is [string, RecordValue] => entry[1] !== undefined)
  )
});
const sampleNamed = (name: string) => {
  const found = [...publicTemplateSamples, ...draftTemplateSamples].find(sample => sample.name === name);
  if (!found) throw new Error(`没有样例：${name}`);
  return found;
};
const schema = { schemaVersion: 1, entities: [] };

describe('公开模板的检查', () => {
  it.each(named(publicTemplateSamples))('%s', (_, sample) => {
    const candidate = toPublicTemplate(sample.fields, '2026-12-23');
    if (sample.problem === null) expect(validatePublishedTemplate(candidate)).toEqual(candidate);
    else expect(() => validatePublishedTemplate(candidate)).toThrow();
    expect(fieldsOf(sample)).toEqual(sample.problem === null ? [] : [sample.problem]);
  });

  it('多处不合格时按字段顺序逐个列出，空着的说要填写，填错的说怎么填', () => {
    expect(templateProblems({ key: 'Bad Key', visibility: 'public', source: 'https://example.com' })).toEqual([
      { field: 'name', message: '公开前要填写标题' },
      { field: 'key', message: '标识以小写字母开头，只用小写字母、数字和连字符，最长 60 个字符' },
      { field: 'prompt', message: '公开前要填写提示词' },
      { field: 'image', message: '公开前要填写封面' },
      { field: 'alt', message: '公开前要填写封面替代文本' },
      { field: 'author', message: '公开前要填写作者' },
      { field: 'rights', message: '公开前要填写使用依据' }
    ]);
    expect(templateProblems(sampleNamed('社区参考用了原创封面').fields)).toEqual([
      { field: 'image', message: '社区参考的封面要选 /image-examples/ 下的 JPG 图片' }
    ]);
  });
});

describe('内部草稿的检查', () => {
  it.each(named(draftTemplateSamples))('%s', (_, sample) => {
    expect(fieldsOf(sample)).toEqual(sample.problem === null ? [] : [sample.problem]);
  });
});

// 协作包只装在 apps/admin 和 apps/workbench 里，这里只要它的类型，由 tsconfig.spec.json 的 paths 指过去
describe('交给协作包的记录检查', () => {
  it('签名与协作包的 RecordCheck 完全相同', () => {
    expectTypeOf<RecordCheck>().toEqualTypeOf<CollaborationRecordCheck>();
    expectTypeOf(workbenchRecordCheck).toEqualTypeOf<CollaborationRecordCheck>();
  });

  it('只看改动后的内容，按记录列出问题；不认识的实体不管', () => {
    const bad = recordOf(sampleNamed('没有封面'));
    const good = recordOf(sampleNamed('原创模板'));
    expect(
      workbenchRecordCheck({
        schema,
        changed: [
          { id: 'a', before: undefined, after: bad },
          { id: 'b', before: bad, after: good },
          { id: 'c', before: bad, after: undefined },
          { id: 'd', before: undefined, after: { ...bad, entity: 'SomethingElse' } },
          { id: 'e', before: good, after: recordOf(sampleNamed('标识格式不对')) }
        ]
      })
    ).toEqual([
      { recordId: 'a', field: 'image', message: '公开前要填写封面' },
      { recordId: 'e', field: 'key', message: '标识以小写字母开头，只用小写字母、数字和连字符，最长 60 个字符' }
    ]);
  });

  it('六个实体都有检查，每个实体用自己的规则', () => {
    const samples: [string, readonly RecordSample[]][] = [
      ['PromptTemplate', [...publicTemplateSamples, ...draftTemplateSamples]],
      ['ProviderConnection', connectionSamples],
      ['ImageModel', [...publicImageModelSamples, ...draftImageModelSamples]],
      ['ImageModelOption', imageOptionSamples],
      ['MediaCapability', [...publicCapabilitySamples, ...draftCapabilitySamples]],
      ['CapabilityVoice', voiceSamples]
    ];
    expect(samples.map(([entity]) => entity)).toEqual(ENTITIES.map(entity => getEntityMetadata(entity).name));
    for (const [entity, list] of samples)
      for (const sample of list) {
        const found = workbenchRecordCheck({
          schema,
          changed: [{ id: 'one', before: undefined, after: recordOf(sample, entity) }]
        });
        expect(
          found.map(({ recordId, field }) => [recordId, field]),
          `${entity}：${sample.name}`
        ).toEqual(sample.problem === null ? [] : [['one', sample.problem]]);
      }
  });

  // 看不到的事不猜：单条检查放行，由发布函数看整份主干
  it('公开的 Gemini 自定义模型和语音合成，看不到子记录时先放行', () => {
    const [gemini] = publicImageModelSamples.filter(sample => sample.name === 'Gemini 自定义模型');
    const [speech] = publicCapabilitySamples.filter(sample => sample.name === '语音合成');
    expect(
      workbenchRecordCheck({
        schema,
        changed: [
          { id: 'a', before: undefined, after: recordOf(gemini, 'ImageModel') },
          { id: 'b', before: undefined, after: recordOf(speech, 'MediaCapability') }
        ]
      })
    ).toEqual([]);
  });
});
