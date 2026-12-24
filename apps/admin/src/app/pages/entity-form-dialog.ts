import { AiaoRx, getEntityMetadata, getEntityStatus, type EntityData, type EntityType } from '@aiao/rx';
import type { EntityDetailComponent, EntityDetailDialogData } from '@aiao/rx-model-angular';
import type {
  EntityFormController,
  EntityFormData,
  FormFieldConfig,
  FormFieldValidationError
} from '@aiao/rx-model/headless';
import type { DialogConfig, DialogRef } from '@angular/cdk/dialog';
import { computed, effect, signal, untracked, type Injector } from '@angular/core';
import type { Observable } from 'rxjs';
import { isFilled, type EntityForm, type EntityFormContext } from '../entities/entity-form';
import { entityFormOf } from '../entities/entity-forms';
import { ENTITIES } from '../entities/workbench-entities';

function formOf(data: unknown): EntityForm | undefined {
  const metadata = (data as Partial<EntityDetailDialogData> | null | undefined)?.metadata;
  return metadata && entityFormOf(metadata.namespace, metadata.name);
}

/**
 * 打开的是有专门表单的实体时，换上带说明和选项的字段；其他对话框原样返回。
 *
 * @remarks 返回新的一份，不改传进来的：{@link attachEntityForm} 还要用原来的字段，在换过的上面再换一次会多出重复的字段。
 */
export function withEntityForm<D, R>(config?: DialogConfig<D, R>): DialogConfig<D, R> | undefined {
  const form = formOf(config?.data);
  if (!config || !form) return config;
  const data = config.data as EntityDetailDialogData;
  const context = { usedTabs: [], view: data.formMode === 'view' };
  const formFields = new FieldVisibility(form).apply(data.formFields, data.formData ?? {}, context);
  return { ...config, data: { ...data, formFields } as D };
}

/**
 * 决定用不到的字段显示不显示：空着的不显示，填过的显示着，让人看到内容还在。
 *
 * @remarks 换协议或能力类型时重新算。同一个类型下，显示过的字段清空之后也先留着，否则正在清空的输入框会突然消失。
 */
class FieldVisibility {
  readonly #form: EntityForm;
  readonly #kept = new Set<string>();
  #unused = '';

  constructor(form: EntityForm) {
    this.#form = form;
  }

  apply(declared: readonly FormFieldConfig[], data: EntityFormData, context: EntityFormContext): FormFieldConfig[] {
    const unused = this.#form.unused?.(data) ?? [];
    if (unused.join() !== this.#unused) this.#kept.clear();
    this.#unused = unused.join();
    for (const field of unused) if (isFilled(this.#form, data, field)) this.#kept.add(field);
    return this.#form
      .fields(declared, data, context)
      .map(field =>
        unused.includes(field.field) && !this.#kept.has(field.field) ? { ...field, hidden: true } : field
      );
  }
}

/** 对话框里正在编辑的表单，和打开它时给的数据。 */
interface OpenForm {
  readonly form: EntityForm;
  readonly detail: EntityDetailComponent;
  readonly data: EntityDetailDialogData;
  readonly setInput: (name: 'formFields' | 'creationChain', value: unknown) => void;
}

/**
 * 让表单跟着填的内容变：该显示哪些字段、说明怎么写、有什么问题。
 *
 * @remarks 类型只在这里断言，不导入组件：导入会把表格库带进工作台的首个分包。
 */
export function attachEntityForm<R, C>(ref: DialogRef<R, C>, data: unknown): void {
  const form = formOf(data);
  const component = ref.componentRef;
  if (!form || !component) return;
  const open: OpenForm = {
    form,
    detail: ref.componentInstance as unknown as EntityDetailComponent,
    data: data as EntityDetailDialogData,
    setInput: (name, value) => component.setInput(name, value)
  };
  const { injector } = component;
  const usedTabs = signal<readonly string[]>([]);
  const duplicate = signal<FormFieldValidationError | null>(null);
  effect(onCleanup => watchTabs(open, usedTabs.set, onCleanup), { injector });
  effect(duplicateEffect(open, injector, duplicate.set), { injector });
  effect(fieldsEffect(open, usedTabs), { injector });
  effect(checksEffect(open, duplicate), { injector });
}

/**
 * 另一条记录已经用了这个标识时，说出是哪条。
 *
 * @remarks 只看得到本机打开的这条分支；两条分支各写一条相同的，要到合并时由数据库拒绝。
 */
function duplicateEffect(
  { form, detail, data }: OpenForm,
  injector: Injector,
  update: (problem: FormFieldValidationError | null) => void
): (onCleanup: (stop: () => void) => void) => void {
  const { uniqueField: field } = form;
  // 字段名是表单给的，不是每个实体都有，按动态字段查
  const entity = ENTITIES.find(item => getEntityMetadata(item) === data.metadata) as
    EntityType<object, EntityData> | undefined;
  const typed = computed(() => field && detail.draftFormData()[field]);
  return onCleanup => {
    const value = typed();
    update(null);
    if (!field || !entity || typeof value !== 'string' || !value || data.formMode === 'view') return;
    const others = injector
      .get(AiaoRx)
      .entityManager.getRepository(entity)
      .find({ where: { combinator: 'and', rules: [{ field, operator: '=', value }] } })
      .subscribe((rows: readonly { readonly id: unknown; readonly name?: string }[]) => {
        const other = rows.find(row => row.id !== data.entityId);
        update(other ? { field, message: `和「${other.name}」的标识重复，合并前要改成不同的` } : null);
      });
    onCleanup(() => others.unsubscribe());
  };
}

/** 有子记录的页签。没用到、但已经有子记录的页签不能藏，否则那些记录看不到也删不掉。 */
function watchTabs(
  { form, detail, data }: OpenForm,
  update: (tabs: readonly string[]) => void,
  onCleanup: (stop: () => void) => void
): void {
  const owner = detail.parentEntityForRelation() as unknown as Record<string, Observable<readonly unknown[]>> | null;
  if (!form.unusedTabs || !owner) return;
  const used = new Set<string>();
  const watching = [...(data.metadata?.relationMap?.values() ?? [])]
    .map(relation => ({
      tab: `${relation.mappedNamespace}:${relation.mappedEntity}`,
      rows: owner[`${relation.name}$`]
    }))
    .filter(({ tab }) => form.unusedTabs!({}).includes(tab))
    .map(({ tab, rows }) =>
      rows.subscribe(list => {
        if (list.length) used.add(tab);
        else used.delete(tab);
        update([...used]);
      })
    );
  onCleanup(() => watching.forEach(subscription => subscription.unsubscribe()));
}

/**
 * 新建的记录里，已经加了子记录的页签。这些子记录要等整份保存才进数据库，{@link watchTabs} 查不到，只记在草稿的关系里。
 *
 * @remarks 关系里的变化没有通知，所以读一下当前页签：加完子记录切回来时重新算一遍。
 */
function draftTabs({ form, detail, data }: OpenForm): readonly string[] {
  detail.activeTabKey();
  const draft = detail.draftEntitySignal();
  if (!form.unusedTabs || !draft) return [];
  const status = getEntityStatus(draft);
  return [...(data.metadata?.relationMap?.values() ?? [])]
    .filter(relation => status.getRelationCache(relation).size > 0)
    .map(relation => `${relation.mappedNamespace}:${relation.mappedEntity}`);
}

function fieldsEffect(open: OpenForm, usedTabs: () => readonly string[]): () => void {
  const { form, detail, data, setInput } = open;
  const visibility = new FieldVisibility(form);
  const view = data.formMode === 'view';
  let fields = '';
  let hiddenTabs = '';
  return () => {
    const draft = detail.draftFormData();
    const used = [...usedTabs(), ...draftTabs(open)];
    if (!view) untracked(() => fillDerived(form, detail, draft));
    const nextFields = visibility.apply(data.formFields, draft, { usedTabs: used, view });
    const nextTabs = (form.unusedTabs?.(draft) ?? []).filter(tab => !used.includes(tab));
    // 换字段会让表单重新给出数据，内容一样时不再换，免得来回触发
    if (JSON.stringify(nextFields) !== fields) setInput('formFields', nextFields);
    if (form.unusedTabs && nextTabs.join() !== hiddenTabs)
      setInput('creationChain', [...(data.creationChain ?? []), ...nextTabs]);
    fields = JSON.stringify(nextFields);
    hiddenTabs = nextTabs.join();
  };
}

/**
 * 表单自己多出来的字段，记录里读不到，载入之后按真正的字段填上。
 *
 * @remarks 表单的控制器只对子类开放，这里绕过去：公开的写法（`formData`、`onFormDataChanged`）会整份换掉数据，
 * 之后再换字段时，已经改过的内容会被还原。
 */
function fillDerived(form: EntityForm, detail: EntityDetailComponent, draft: EntityFormData): void {
  const { detailForm } = detail as unknown as { detailForm: () => Pick<EntityFormController, 'setField'> };
  for (const [field, value] of Object.entries(form.derived?.(draft) ?? {}))
    if (draft[field] === null || draft[field] === undefined) detailForm().setField(field, value);
}

/**
 * 边填边查：表单内容一变就跑一遍记录检查，问题显示在对应字段下面。
 *
 * @remarks 只提醒，不拦保存：草稿允许没填完，把关在送审和合并时。表单自己的校验结果（必填、格式）保留，
 * 同一个字段不再重复报。
 */
function checksEffect({ form, detail }: OpenForm, duplicate: () => FormFieldValidationError | null): () => void {
  let shown: readonly FormFieldValidationError[] = [];
  return () => {
    const current = detail.formErrors()?.errors ?? [];
    const own = current.filter(error => !shown.includes(error));
    const taken = new Set(own.map(error => error.field));
    const problems = form.errors(detail.draftFormData());
    const repeated = duplicate();
    if (repeated && !problems.some(({ field }) => field === repeated.field)) problems.push(repeated);
    const next = problems.filter(error => !taken.has(error.field));
    const visible = current.filter(error => shown.includes(error));
    if (same(next, visible)) return;
    shown = next;
    detail.formErrors.set(own.length + next.length ? { valid: false, errors: [...own, ...next] } : null);
  };
}

const same = (a: readonly FormFieldValidationError[], b: readonly FormFieldValidationError[]): boolean =>
  a.length === b.length &&
  a.every((error, index) => error.field === b[index].field && error.message === b[index].message);
