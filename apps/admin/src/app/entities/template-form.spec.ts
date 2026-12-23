import { workbenchRecordCheck } from '@aiao-media/domain/workbench';
import { getEntityMetadata } from '@aiao/rx';
import type { FormFieldConfig } from '@aiao/rx-model/headless';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TEMPLATE_COVERS, templateFormErrors, templateFormFields } from './template-form';
import { ENTITIES } from './workbench-entities';

const publicFolder = resolve(import.meta.dirname, '../../../../web/public');
const declared = getEntityMetadata(ENTITIES[0]);
const fields: FormFieldConfig[] = declared.properties.map(property => ({
  field: property.name,
  displayName: property.displayName ?? property.name,
  type: 'string'
})) as FormFieldConfig[];

const complete = {
  name: '一只陶杯',
  key: 'ceramic-cup',
  prompt: '清晨的窗边，一只手工陶杯',
  tags: '陶器',
  image: '/prompt-art/ceramic-still.svg',
  alt: '窗边的陶杯',
  author: 'Aiao',
  source: 'Aiao 原创文本与构图示意',
  rights: 'aiao-original-text-and-svg',
  needsReference: 0,
  visibility: 'public'
};

describe('提示词模板的表单', () => {
  it('封面清单和用户端实际发布的图片一致', () => {
    const shipped = ['prompt-art', 'image-examples'].flatMap(folder =>
      readdirSync(resolve(publicFolder, folder))
        .filter(file => /\.(svg|jpg)$/.test(file))
        .map(file => `/${folder}/${file}`)
    );
    expect(Object.keys(TEMPLATE_COVERS).sort()).toEqual(shipped.sort());
  });

  it('封面只能从清单里选，选项是中文说明；其他字段的类型不动', () => {
    const form = templateFormFields(fields);
    const cover = form.find(field => field.field === 'image')!;
    expect(cover.type).toBe('enum');
    expect(cover.enumValues).toEqual(Object.keys(TEMPLATE_COVERS));
    expect(cover.options?.['/prompt-art/coastline.svg']).toEqual({ label: '原创 · 海岸线' });
    expect(form.filter(field => field.field !== 'image').every(field => field.type === 'string')).toBe(true);
    expect(form.map(field => field.field)).toEqual(fields.map(field => field.field));
  });

  it('记录现有的封面不在清单里时仍可保留，清单里有的不重复列', () => {
    const values = (cover?: string) =>
      templateFormFields(fields, cover).find(field => field.field === 'image')?.enumValues;
    expect(values('/prompt-art/retired.svg')?.[0]).toBe('/prompt-art/retired.svg');
    expect(values('/prompt-art/coastline.svg')).toEqual(Object.keys(TEMPLATE_COVERS));
    expect(values('')).toEqual(Object.keys(TEMPLATE_COVERS));
  });

  it('每个要填的字段都有中文名和中文说明', () => {
    for (const field of templateFormFields(fields)) {
      if (['id', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy'].includes(field.field)) continue;
      expect(field.displayName, field.field).toMatch(/[一-龥]/);
      expect(field.helpText, field.field).toMatch(/[一-龥]/);
    }
  });

  it('每张封面和它的来源、权利说明配得上：清单里没有发布不了的图片', () => {
    for (const image of Object.keys(TEMPLATE_COVERS)) {
      const community = image.startsWith('/image-examples/');
      const problems = templateFormErrors({
        ...complete,
        image,
        ...(community && { rights: 'community-reference', source: 'https://github.com/aiao-io/example' })
      });
      expect(problems, image).toEqual([]);
    }
  });

  it('问题落在对应的字段上；整条记录的问题放在可见范围旁边', () => {
    expect(templateFormErrors({ ...complete, image: '/image-examples/ceramic.jpg' })).toEqual([
      { field: 'image', message: expect.stringMatching(/[一-龥]/) }
    ]);
    expect(templateFormErrors({ ...complete, prompt: null }).map(error => error.field)).toEqual(['prompt']);
  });

  it('列表里直接改封面绕过了选择：清单以外的地址送审时不通过，表单在封面旁边说原因', () => {
    const check = (image: string) =>
      workbenchRecordCheck({
        schema: { schemaVersion: 1, entities: [] },
        changed: [{ id: 'cup', before: undefined, after: { entity: 'PromptTemplate', fields: { ...complete, image } } }]
      });
    for (const image of [
      'https://images.example.test/cup.svg',
      '/prompt-art/../secret.svg',
      '/prompt-art/ceramic-still.png',
      'ceramic-still.svg',
      ''
    ]) {
      const [problem, ...rest] = check(image);
      expect(rest, image).toEqual([]);
      expect(problem, image).toMatchObject({ recordId: 'cup', field: 'image' });
      expect(templateFormErrors({ ...complete, image }), image).toEqual([{ field: 'image', message: problem.message }]);
    }
    expect(check(complete.image)).toEqual([]);
  });

  it('地址的写法对、但没有这张图片时，公开的模板在封面旁边提醒', () => {
    const missing = { ...complete, image: '/prompt-art/retired.svg' };
    expect(templateFormErrors(missing)).toEqual([{ field: 'image', message: '用户端没有这张图片，请从清单里重选' }]);
    expect(templateFormErrors({ ...missing, visibility: 'internal' })).toEqual([]);
  });

  it('新记录的标识还空着时先不提，填错了才提', () => {
    expect(templateFormErrors({ visibility: 'internal' }).map(error => error.field)).not.toContain('key');
    expect(templateFormErrors({ ...complete, key: 'Not A Key' }).map(error => error.field)).toEqual(['key']);
  });
});
