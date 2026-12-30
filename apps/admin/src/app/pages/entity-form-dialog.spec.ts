import { AiaoRx, getEntityMetadata } from '@aiao/rx';
import type { EntityDetailComponent, EntityDetailDialogData } from '@aiao/rx-model-angular';
import {
  buildFormFields,
  type FormFieldConfig,
  type FormFieldValidationError,
  type FormIssue
} from '@aiao/rx-model/headless';
import type { DialogConfig, DialogRef } from '@angular/cdk/dialog';
import {
  Component,
  input,
  output,
  provideZonelessChangeDetection,
  signal,
  type ComponentRef,
  type Signal
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { BehaviorSubject, of } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { ENTITIES } from '../entities/workbench-entities';
import { attachEntityForm, withEntityForm } from './entity-form-dialog';

const fields = [{ field: 'image', displayName: '封面', type: 'string' }] as FormFieldConfig[];
const data = {
  metadata: getEntityMetadata(ENTITIES[0]),
  formFields: fields,
  formData: {},
  formMode: 'create'
} as unknown as EntityDetailDialogData;

/** 表单组件的替身：草稿、错误、能换的字段和页签，还有所属记录的子记录。 */
@Component({ selector: 'app-form-probe', template: '' })
class FormProbe {
  readonly formFields = input<FormFieldConfig[]>();
  readonly creationChain = input<string[]>();
  readonly draftFormData = signal<Record<string, unknown>>({});
  /** 表单自己报的错 */
  readonly issues = signal<readonly FormIssue[]>([]);
  /** 显示在字段旁边的错误，保存失败的排在前面 */
  saveFieldErrors: Signal<readonly FormFieldValidationError[]> = signal([]);
  readonly options$ = new BehaviorSubject<unknown[]>([]);
  readonly parentEntityForRelation = signal({ id: 'record', options$: this.options$ });
  readonly draftEntitySignal = signal(null);
  readonly tabs = signal([]);
  readonly fieldChanged = output<{ field: string; value: unknown }>();
  readonly detailForm = () => ({
    setField: (field: string, value: unknown) => this.draftFormData.update(data => ({ ...data, [field]: value }))
  });
}

/** 本机库的替身：按标识查，查到的都是同一条。 */
const database = {
  entityManager: {
    getRepository: () => ({
      find: ({ where }: { where: { rules: readonly { value: unknown }[] } }) =>
        of(where.rules[0].value === 'taken' ? [{ id: 'other', name: '已有的' }] : [])
    })
  }
};

async function setup(dialogData: unknown = data) {
  TestBed.configureTestingModule({
    providers: [provideZonelessChangeDetection(), { provide: AiaoRx, useValue: database }]
  });
  const fixture = TestBed.createComponent(FormProbe);
  const form = fixture.componentInstance;
  attachEntityForm(
    {
      componentRef: fixture.componentRef as ComponentRef<FormProbe>,
      componentInstance: form as unknown as EntityDetailComponent
    } as unknown as DialogRef<unknown, EntityDetailComponent>,
    dialogData
  );
  const change = async (draft: Record<string, unknown>, issues: readonly FormIssue[] = []) => {
    form.draftFormData.set(draft);
    form.issues.set(issues);
    await fixture.whenStable();
    return form.saveFieldErrors().map(error => error.field);
  };
  const field = (name: string) => form.formFields()?.find(item => item.field === name);
  return { form, change, field, stable: () => fixture.whenStable() };
}

const imageModel = getEntityMetadata(ENTITIES.find(entity => getEntityMetadata(entity).name === 'ImageModel')!);
const imageData = (formMode: 'create' | 'edit' | 'view' = 'create') =>
  ({
    metadata: imageModel,
    formFields: buildFormFields(imageModel, 'create'),
    formData: {},
    formMode
  }) as unknown as EntityDetailDialogData;

describe('实体表单的对话框', () => {
  it('只换有专门表单的实体，别的对话框原样返回', () => {
    const other = { data: { metadata: { namespace: 'media', name: 'Other' }, formFields: fields } } as DialogConfig;
    expect(withEntityForm(other)).toBe(other);
    expect((other.data as EntityDetailDialogData).formFields).toBe(fields);
    expect(withEntityForm(undefined)).toBeUndefined();
    const config = { data } as DialogConfig;
    const ours = withEntityForm(config)?.data as EntityDetailDialogData;
    expect(config.data).toBe(data);
    expect(ours.formFields[0]).toMatchObject({ field: 'image', type: 'enum' });
    expect(fields[0].type).toBe('string');
  });

  it('边填边查：填错就在字段旁边提示，改对就消失', async () => {
    const { change } = await setup();
    const wrong = { name: '一只陶杯', key: 'cup', visibility: 'internal', tags: '字'.repeat(61) };
    expect(await change(wrong)).toEqual(['tags']);
    expect(await change({ ...wrong, tags: '陶器' })).toEqual([]);
  });

  it('表单自己报了错的字段不重复报；表单清掉错误之后补回还没改对的', async () => {
    const { change } = await setup();
    const wrong = { name: '一只陶杯', key: 'Not A Key', visibility: 'internal', tags: '字'.repeat(61) };
    const required: FormIssue = { key: 'field:key', source: 'validation', fields: ['key'], message: '必填' };
    expect(await change(wrong, [required])).toEqual(['tags']);
    expect((await change(wrong)).sort()).toEqual(['key', 'tags']);
  });

  it('标识和另一条记录重复时说出是哪条，改掉就消失；修改自己时不算', async () => {
    const { form, change } = await setup();
    const typed = { name: '一只陶杯', key: 'taken', visibility: 'internal' };
    expect(await change(typed)).toEqual(['key']);
    expect(form.saveFieldErrors()[0].message).toBe('和「已有的」的标识重复，合并前要改成不同的');
    expect(await change({ ...typed, key: 'free' })).toEqual([]);
    TestBed.resetTestingModule();
    const own = await setup({ ...data, formMode: 'edit', entityId: 'other' });
    expect(await own.change(typed)).toEqual([]);
  });

  it('没有专门表单的实体不检查', async () => {
    const { change } = await setup({ metadata: { namespace: 'media', name: 'Other' } });
    expect(await change({ tags: '字'.repeat(61) })).toEqual([]);
  });

  it('选了协议才显示它用得到的字段；换协议之后填过的留着并说明', async () => {
    const opened = withEntityForm({ data: imageData() } as DialogConfig)?.data as EntityDetailDialogData;
    expect(opened.formFields.find(item => item.field === 'sizes')?.hidden).toBe(true);
    const { change, field } = await setup(imageData());
    await change({ protocol: 'openai' });
    expect(field('sizes')?.hidden).toBeFalsy();
    expect(field('thinkingLevels')?.hidden).toBe(true);
    await change({ protocol: 'openai', sizes: '1024x1024' });
    await change({ protocol: 'gemini', sizes: '1024x1024' });
    expect(field('sizes')?.hidden).toBeFalsy();
    expect(field('sizes')?.helpText).toContain('填过的内容还留着');
    expect(field('qualities')?.hidden).toBe(true);
  });

  it('正在清空的字段不会突然消失，换了协议才收起来', async () => {
    const { change, field } = await setup(imageData());
    await change({ protocol: 'gemini', sizes: '1024x1024' });
    await change({ protocol: 'gemini', sizes: '' });
    expect(field('sizes')?.hidden).toBeFalsy();
    expect(field('sizes')?.helpText).toContain('空着就行');
    await change({ protocol: 'openai', sizes: '' });
    await change({ protocol: 'gemini', sizes: '' });
    expect(field('sizes')?.hidden).toBe(true);
  });

  it('支持参考图按记录里的值填上，已经选过的不改', async () => {
    const { form, change } = await setup(imageData('edit'));
    await change({ supportsImageEditing: false });
    expect(form.draftFormData()['imageEditing']).toBe('no');
    await change({ supportsImageEditing: false, imageEditing: 'yes' });
    expect(form.draftFormData()['imageEditing']).toBe('yes');
  });

  it('选了支持参考图，真正的字段马上跟着变；改别的字段不动它', async () => {
    const { form, change } = await setup(imageData());
    await change({ protocol: 'openai' });
    form.fieldChanged.emit({ field: 'imageEditing', value: 'no' });
    expect(form.draftFormData()['supportsImageEditing']).toBe(false);
    form.fieldChanged.emit({ field: 'protocol', value: 'gemini' });
    expect(form.draftFormData()['supportsImageEditing']).toBe(false);
  });

  it('只看不改时不补字段', async () => {
    const { form, change, field } = await setup(imageData('view'));
    await change({ supportsImageEditing: true });
    expect(form.draftFormData()).toEqual({ supportsImageEditing: true });
    expect(field('imageEditing')).toBeUndefined();
  });

  it('用不到的页签收起来；已经有子记录的留着，并提醒去删', async () => {
    const { form, change, field, stable } = await setup({
      ...imageData(),
      creationChain: ['media:ProviderConnection']
    });
    await change({ protocol: 'openai' });
    expect(form.creationChain()).toEqual(['media:ProviderConnection', 'media:ImageModelOption']);
    await change({ protocol: 'gemini' });
    expect(form.creationChain()).toEqual(['media:ProviderConnection']);
    form.options$.next([{}]);
    await change({ protocol: 'openai' });
    expect(form.creationChain()).toEqual(['media:ProviderConnection']);
    expect(field('protocol')?.helpText).toContain('公开前要到「画幅组合」里删掉');
    form.options$.next([]);
    await stable();
    expect(form.creationChain()).toEqual(['media:ProviderConnection', 'media:ImageModelOption']);
  });

  it('在还没保存的记录里新建：选什么协议都不给子记录的页签，说明保存之后再加', async () => {
    const nested = { ...imageData(), creationChain: ['media:ProviderConnection'], delegateSave: true };
    const { form, change, field } = await setup(nested);
    await change({ protocol: 'gemini' });
    expect(form.creationChain()).toEqual(['media:ProviderConnection', 'media:ImageModelOption']);
    expect(field('protocol')?.helpText).toContain('保存连接之后，再打开这个模型来加');
    await change({ protocol: 'openai' });
    expect(form.creationChain()).toEqual(['media:ProviderConnection', 'media:ImageModelOption']);
    expect(field('protocol')?.helpText).not.toContain('保存连接之后');
  });
});
