import { getEntityMetadata } from '@aiao/rx';
import type { EntityDetailComponent, EntityDetailDialogData } from '@aiao/rx-model-angular';
import type { FormFieldConfig, FormValidationResult } from '@aiao/rx-model/headless';
import type { DialogConfig, DialogRef } from '@angular/cdk/dialog';
import { Component, provideZonelessChangeDetection, signal, type ComponentRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { ENTITIES } from '../entities/workbench-entities';
import { attachTemplateChecks, withTemplateForm } from './template-form-dialog';

const fields = [{ field: 'image', displayName: '封面', type: 'string' }] as FormFieldConfig[];
const data = {
  metadata: getEntityMetadata(ENTITIES[0]),
  formFields: fields,
  formData: {},
  formMode: 'create'
} as unknown as EntityDetailDialogData;

/** 表单组件的替身：只有检查要用的草稿和错误。 */
@Component({ selector: 'app-form-probe', template: '' })
class FormProbe {
  readonly draftFormData = signal<Record<string, unknown>>({});
  readonly formErrors = signal<FormValidationResult | null>(null);
}

async function setup(dialogData: unknown = data) {
  TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
  const fixture = TestBed.createComponent(FormProbe);
  const form = fixture.componentInstance;
  attachTemplateChecks(
    {
      componentRef: fixture.componentRef as ComponentRef<FormProbe>,
      componentInstance: form as unknown as EntityDetailComponent
    } as unknown as DialogRef<unknown, EntityDetailComponent>,
    dialogData
  );
  const change = async (draft: Record<string, unknown>, errors = form.formErrors()) => {
    form.draftFormData.set(draft);
    form.formErrors.set(errors);
    await fixture.whenStable();
    return form.formErrors()?.errors.map(error => error.field) ?? [];
  };
  return { form, change };
}

describe('提示词模板的对话框', () => {
  it('只换提示词模板的字段，别的对话框原样返回', () => {
    const other = { data: { metadata: { namespace: 'media', name: 'Other' }, formFields: fields } } as DialogConfig;
    expect(withTemplateForm(other)).toBe(other);
    expect((other.data as EntityDetailDialogData).formFields).toBe(fields);
    expect(withTemplateForm(undefined)).toBeUndefined();
    const ours = withTemplateForm({ data } as DialogConfig)?.data as EntityDetailDialogData;
    expect(ours.formFields[0]).toMatchObject({ field: 'image', type: 'enum' });
    expect(fields[0].type).toBe('string');
  });

  it('边填边查：填错就在字段旁边提示，改对就消失', async () => {
    const { change } = await setup();
    const wrong = { name: '一只陶杯', key: 'cup', visibility: 'internal', tags: '字'.repeat(61) };
    expect(await change(wrong)).toEqual(['tags']);
    expect(await change({ ...wrong, tags: '陶器' })).toEqual([]);
  });

  it('表单自己的错误保留，同一个字段不重复报；表单清掉错误之后补回还没改对的', async () => {
    const { form, change } = await setup();
    const wrong = { name: '一只陶杯', key: 'Not A Key', visibility: 'internal', tags: '字'.repeat(61) };
    const required = { valid: false, errors: [{ field: 'key', message: '必填' }] };
    expect(await change(wrong, required)).toEqual(['key', 'tags']);
    expect(form.formErrors()?.errors[0].message).toBe('必填');
    expect((await change(wrong, null)).sort()).toEqual(['key', 'tags']);
  });

  it('不是提示词模板的表单不检查', async () => {
    const { change } = await setup({ metadata: { namespace: 'media', name: 'Other' } });
    expect(await change({ tags: '字'.repeat(61) })).toEqual([]);
  });
});
