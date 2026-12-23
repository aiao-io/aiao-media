import type { EntityDetailComponent, EntityDetailDialogData } from '@aiao/rx-model-angular';
import type { FormFieldValidationError } from '@aiao/rx-model/headless';
import type { DialogConfig, DialogRef } from '@angular/cdk/dialog';
import { effect } from '@angular/core';
import { templateFormErrors, templateFormFields } from '../entities/template-form';

function isTemplateForm(data: unknown): data is EntityDetailDialogData {
  const metadata = (data as Partial<EntityDetailDialogData> | null | undefined)?.metadata;
  return metadata?.namespace === 'media' && metadata.name === 'PromptTemplate';
}

/** 打开的是提示词模板的表单时，换上带说明和封面选择的字段；其他对话框原样返回。 */
export function withTemplateForm<D, R>(config?: DialogConfig<D, R>): DialogConfig<D, R> | undefined {
  const data: unknown = config?.data;
  if (!config || !isTemplateForm(data)) return config;
  return Object.assign(config, {
    data: { ...data, formFields: templateFormFields(data.formFields, data.formData?.['image']) }
  });
}

/**
 * 边填边查：提示词模板的表单内容一变就跑一遍记录检查，问题显示在对应字段下面。
 *
 * @remarks 只提醒，不拦保存：草稿允许没填完，把关在送审和合并时。表单自己的校验结果（必填、格式）保留，
 * 同一个字段不再重复报。类型只在这里断言，不导入组件：导入会把表格库带进工作台的首个分包。
 */
export function attachTemplateChecks<R, C>(ref: DialogRef<R, C>, data: unknown): void {
  if (!isTemplateForm(data) || !ref.componentRef) return;
  const form = ref.componentInstance as unknown as EntityDetailComponent;
  let shown: readonly FormFieldValidationError[] = [];
  effect(
    () => {
      const current = form.formErrors()?.errors ?? [];
      const own = current.filter(error => !shown.includes(error));
      const taken = new Set(own.map(error => error.field));
      const next = templateFormErrors(form.draftFormData()).filter(error => !taken.has(error.field));
      const visible = current.filter(error => shown.includes(error));
      if (same(next, visible)) return;
      shown = next;
      form.formErrors.set(own.length + next.length ? { valid: false, errors: [...own, ...next] } : null);
    },
    { injector: ref.componentRef.injector }
  );
}

const same = (a: readonly FormFieldValidationError[], b: readonly FormFieldValidationError[]): boolean =>
  a.length === b.length &&
  a.every((error, index) => error.field === b[index].field && error.message === b[index].message);
