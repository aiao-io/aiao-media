import {
  capabilityProblems,
  IMAGE_PROTOCOLS,
  imageModelProblems,
  isBlank,
  MEDIA_CAPABILITY_OPERATIONS,
  toStoredCapability,
  type RecordFields
} from '@aiao-media/domain/workbench';
import {
  connectionSamples,
  draftCapabilitySamples,
  draftImageModelSamples,
  imageOptionSamples,
  publicCapabilitySamples,
  publicImageModelSamples,
  voiceSamples
} from '@aiao-media/domain/workbench/samples';
import { getEntityMetadata } from '@aiao/rx';
import { buildFormFields, type EntityFormData } from '@aiao/rx-model/headless';
import { describe, expect, it } from 'vitest';
import { isFilled, type EntityForm } from './entity-form';
import { entityFormOf } from './entity-forms';
import { imageEditingChoice } from './image-model-form';
import { ENTITIES } from './workbench-entities';

const entity = (name: string) => getEntityMetadata(ENTITIES.find(item => getEntityMetadata(item).name === name)!);
const form = (name: string): EntityForm => entityFormOf('media', name)!;
const declared = (name: string) => buildFormFields(entity(name), 'create');
const shown = (name: string, data: EntityFormData = {}, usedTabs: readonly string[] = []) =>
  form(name).fields(declared(name), data, { usedTabs });
const help = (name: string, field: string, data: EntityFormData = {}, usedTabs: readonly string[] = []) =>
  shown(name, data, usedTabs).find(item => item.field === field)?.helpText ?? '';
const unused = (name: string, data: EntityFormData) => form(name).unused?.(data) ?? [];
/** 样例是记录的写法，表单里参考图是三选一。 */
const imageForm = (fields: RecordFields): EntityFormData => ({
  ...fields,
  supportsImageEditing: null,
  imageEditing: imageEditingChoice(fields['supportsImageEditing'])
});

describe('能力目录的表单', () => {
  it.each(['ProviderConnection', 'ImageModel', 'ImageModelOption', 'MediaCapability', 'CapabilityVoice'])(
    '%s 的每个字段都有中文名和说明，字段一个不少',
    name => {
      const fields = shown(name);
      for (const field of fields.filter(item => !item.hidden)) {
        expect(field.displayName, field.field).toMatch(/[一-龥]/);
        expect(field.helpText, field.field).toMatch(/[一-龥]/);
      }
      expect(fields.map(field => field.field)).toEqual(
        expect.arrayContaining(declared(name).map(field => field.field))
      );
    }
  );

  it('供应商连接排在标识后面，按名称选', () => {
    for (const name of ['ImageModel', 'MediaCapability']) {
      const fields = shown(name);
      expect(fields.findIndex(field => field.field === 'connectionId')).toBeLessThan(5);
      expect(fields.find(field => field.field === 'connectionId')).toMatchObject({ type: 'manyToOne' });
      expect(help(name, 'connectionId')).toContain('供应商密钥');
    }
  });

  it('没有登记的实体没有专门的表单', () => {
    expect(entityFormOf('media', 'Other')).toBeUndefined();
    expect(entityFormOf('other', 'ImageModel')).toBeUndefined();
  });
});

describe('图片模型的表单', () => {
  const listValues = { sizes: '1024x1024', qualities: 'high', complexities: 'low', thinkingLevels: 'low' };
  const complete = publicImageModelSamples[0].fields;

  it.each(IMAGE_PROTOCOLS)('%s：用不到的字段正好是记录检查要求清空的那些', protocol => {
    const refused = Object.entries(listValues)
      .filter(([field, value]) =>
        imageModelProblems({ ...complete, protocol, [field]: value }).some(problem => problem.field === field)
      )
      .map(([field]) => field);
    expect(unused('ImageModel', { protocol }).filter(field => field in listValues)).toEqual(refused);
  });

  it('没选协议时，看协议的字段都先不显示，说明里写着原因', () => {
    expect(unused('ImageModel', {})).toEqual(Object.keys(listValues));
    expect(help('ImageModel', 'protocol')).toContain('先选协议');
  });

  it('换协议之后用不到的字段里还有内容：说明内容还留着，公开前要清空', () => {
    expect(help('ImageModel', 'sizes', { protocol: 'gemini', sizes: '1024x1024' })).toBe(
      'Gemini 协议用不到这一项。填过的内容还留着，公开前要清空。'
    );
    expect(help('ImageModel', 'sizes', { protocol: 'openai', sizes: '1024x1024' })).toContain('1024x1024');
  });

  it('空着的选项用什么：选了官方预设就跟随预设，没选就写明默认', () => {
    const custom = { protocol: 'openai' };
    expect(help('ImageModel', 'sizes', custom)).toContain('空着时是 1024x1024、1536x1024、1024x1536');
    expect(help('ImageModel', 'counts', custom)).toContain('空着时只能一次一张');
    for (const field of ['sizes', 'qualities', 'complexities', 'counts'])
      expect(help('ImageModel', field, { ...custom, preset: 'official' }), field).toContain('空着就用官方预设的');
  });

  it('支持参考图分成跟随预设、支持、不支持，真正的开关藏起来，不会把没选写成不支持', () => {
    const choice = (data: EntityFormData) => shown('ImageModel', data).find(field => field.field === 'imageEditing')!;
    expect(choice({})).toMatchObject({ type: 'enum', enumValues: ['preset', 'yes', 'no'], displayName: '支持参考图' });
    expect(choice({}).nullable).toBeFalsy();
    expect(choice({ preset: 'official' }).options?.['preset'].label).toBe('跟随官方预设');
    expect(choice({}).options?.['preset'].label).toBe('不填（等于不支持）');
    const fields = shown('ImageModel');
    const raw = fields.findIndex(field => field.field === 'supportsImageEditing');
    // 存进记录的是真正的字段，写成只读就填不进去
    expect(fields[raw]).toMatchObject({ hidden: true });
    expect(fields[raw].readonly).toBeFalsy();
    expect(fields[raw + 1].field).toBe('imageEditing');
    const stored = ['preset', 'yes', 'no'].map(value => form('ImageModel').stored?.('imageEditing', value));
    expect(stored.map(item => item?.['supportsImageEditing'])).toEqual([null, true, false]);
    expect(form('ImageModel').stored?.('protocol', 'yes')).toEqual({});
    expect([null, undefined, true, 1, false, 0].map(imageEditingChoice)).toEqual([
      'preset',
      'preset',
      'yes',
      'yes',
      'no',
      'no'
    ]);
  });

  it('只看不改时，显示记录里原来的开关', () => {
    const fields = form('ImageModel').fields(declared('ImageModel'), {}, { usedTabs: [], view: true });
    expect(fields.some(field => field.field === 'imageEditing')).toBe(false);
    expect(fields.find(field => field.field === 'supportsImageEditing')?.hidden).toBeFalsy();
  });

  it('MiniMax 不支持参考图：没填时不显示，选了支持的要改', () => {
    const minimax = { ...complete, protocol: 'minimax' };
    expect(unused('ImageModel', { protocol: 'minimax' })).toContain('imageEditing');
    expect(help('ImageModel', 'imageEditing', { protocol: 'minimax', imageEditing: 'yes' })).toContain('不支持参考图');
    expect(form('ImageModel').errors(imageForm({ ...minimax, supportsImageEditing: true }))).toEqual([
      { field: 'imageEditing', message: 'MiniMax 协议不支持参考图' }
    ]);
  });

  it('画幅组合只有 Gemini 用得到；别的协议还带着组合时提醒去删', () => {
    expect(form('ImageModel').unusedTabs?.({ protocol: 'gemini' })).toEqual([]);
    expect(form('ImageModel').unusedTabs?.({ protocol: 'openai' })).toEqual(['media:ImageModelOption']);
    expect(help('ImageModel', 'protocol', { protocol: 'gemini' })).toContain('至少加一个组合');
    expect(help('ImageModel', 'protocol', { protocol: 'gemini', preset: 'official' })).toContain('空着就用官方预设的');
    expect(help('ImageModel', 'protocol', { protocol: 'openai' })).not.toContain('画幅组合');
    expect(help('ImageModel', 'protocol', { protocol: 'openai' }, ['media:ImageModelOption'])).toContain('删掉');
  });

  // 三选一里填不出来的写法，表单里不会出现
  const fillable = [...publicImageModelSamples, ...draftImageModelSamples].filter(
    ({ fields, problem }) =>
      problem !== 'supportsImageEditing' || [true, false, 0, 1].some(value => value === fields['supportsImageEditing'])
  );
  it.each(fillable)('与记录检查一致，问题都落在看得见的字段上：$name', ({ fields, problem }) => {
    const data = imageForm(fields);
    const errors = form('ImageModel').errors(data);
    const hidden = unused('ImageModel', data).filter(field => !isFilled(form('ImageModel'), data, field));
    expect(errors.some(error => hidden.includes(error.field))).toBe(false);
    const names = shown('ImageModel', data)
      .filter(field => !field.hidden)
      .map(field => field.field);
    for (const error of errors) expect(names).toContain(error.field);
    // 必填的空着，由表单自己在保存时说
    const own = (problem === 'name' || problem === 'key') && isBlank(fields[problem]);
    const expected = problem === 'supportsImageEditing' ? 'imageEditing' : problem;
    if (expected && !own) expect(errors.map(error => error.field)).toContain(expected);
    if (!problem) expect(errors).toEqual([]);
  });
  it('刚打开的新记录不先报错', () => {
    expect(form('ImageModel').errors({ visibility: 'internal' })).toEqual([]);
    expect(form('ImageModel').errors({ visibility: 'internal', name: '出图' })).toEqual([
      { field: 'protocol', message: '请选择请求协议' }
    ]);
  });

  it.each(imageOptionSamples)('画幅组合：$name', ({ fields, problem }) => {
    const errors = form('ImageModelOption').errors(fields as EntityFormData);
    const own = problem && isBlank(fields[problem]);
    expect(errors.map(error => error.field)).toEqual(problem && !own ? [problem] : []);
  });
});

describe('音视频能力的表单', () => {
  const values: RecordFields = {
    languages: 'zh',
    speeds: '1',
    durationsSeconds: '6',
    ratios: '16:9',
    resolutions: '720p',
    instrumental: 'both'
  };
  const stored = (fields: RecordFields) =>
    JSON.stringify(toStoredCapability(fields, [], { baseUrl: '', apiKey: '' }, { id: '', revision: 1 }));

  it.each(MEDIA_CAPABILITY_OPERATIONS)('%s：用不到的字段正好是发布时不带过去的那些', operation => {
    const ignored = Object.keys(values).filter(
      field => stored({ operation }) === stored({ operation, [field]: values[field] })
    );
    expect(unused('MediaCapability', { operation })).toEqual(ignored);
  });

  it('没选能力类型时，看类型的字段都先不显示，说明里写着原因', () => {
    expect(unused('MediaCapability', {})).toEqual(Object.keys(values));
    expect(help('MediaCapability', 'operation')).toContain('先选能力类型');
  });

  it('换类型之后用不到的字段里还有内容：说明内容留着，不会发布', () => {
    expect(help('MediaCapability', 'speeds', { operation: 'text-to-music', speeds: '1' })).toBe(
      '「生成音乐」用不到这一项。填过的内容还留着，不会发布，也不影响公开。'
    );
  });

  it.each(MEDIA_CAPABILITY_OPERATIONS)('%s：说明里写的上限就是检查用的上限', operation => {
    const base = publicCapabilitySamples.find(
      sample => !sample.problem && sample.fields['operation'] === operation
    )!.fields;
    const data = { ...base, protocol: 'openai', path: null };
    for (const field of ['maxBytes', 'maxDurationMs']) {
      const limit = Number(/最多 (\d+)/.exec(help('MediaCapability', field, data))?.[1]);
      const fields = (value: number) => capabilityProblems({ ...data, [field]: value }).map(problem => problem.field);
      expect(fields(limit), field).not.toContain(field);
      expect(fields(limit + 1), field).toContain(field);
    }
  });

  it('音色只有文字转语音用得到；别的类型还带着音色时说明不会发布', () => {
    expect(form('MediaCapability').unusedTabs?.({ operation: 'text-to-speech' })).toEqual([]);
    expect(form('MediaCapability').unusedTabs?.({ operation: 'text-to-music' })).toEqual(['media:CapabilityVoice']);
    expect(help('MediaCapability', 'operation', { operation: 'text-to-speech' })).toContain('至少加一个音色');
    expect(help('MediaCapability', 'operation', { operation: 'text-to-music' }, ['media:CapabilityVoice'])).toContain(
      '不会发布'
    );
  });

  it.each([...publicCapabilitySamples, ...draftCapabilitySamples])(
    '与记录检查一致，问题都落在看得见的字段上：$name',
    ({ fields, problem }) => {
      const errors = form('MediaCapability').errors(fields as EntityFormData);
      const hidden = unused('MediaCapability', fields as EntityFormData).filter(field => isBlank(fields[field]));
      expect(errors.some(error => hidden.includes(error.field))).toBe(false);
      const own = problem && ['name', 'modelKey', 'operation'].includes(problem) && isBlank(fields[problem]);
      if (problem && !own) expect(errors.map(error => error.field)).toContain(problem);
      if (!problem) expect(errors).toEqual([]);
    }
  );

  it.each(voiceSamples)('音色：$name', ({ fields, problem }) => {
    const errors = form('CapabilityVoice').errors(fields as EntityFormData);
    const own = problem && isBlank(fields[problem]);
    expect(errors.map(error => error.field)).toEqual(problem && !own ? [problem] : []);
  });
});

describe('供应商连接的表单', () => {
  it.each(connectionSamples)('$name', ({ fields, problem }) => {
    const errors = form('ProviderConnection').errors(fields as EntityFormData);
    const own = problem && isBlank(fields[problem]);
    expect(errors.map(error => error.field)).toEqual(problem && !own ? [problem] : []);
  });

  it('说明地址和密钥不在这里填', () => {
    expect(help('ProviderConnection', 'name')).toContain('供应商密钥');
  });
});
