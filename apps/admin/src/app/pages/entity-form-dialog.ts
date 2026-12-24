import { AiaoRx, getEntityStatus } from '@aiao/rx';
import type { EntityDetailComponent, EntityDetailDialogData, EntityListComponent } from '@aiao/rx-model-angular';
import {
  entityToFormData,
  type EntityFormController,
  type EntityFormData,
  type FormFieldConfig,
  type FormFieldValidationError
} from '@aiao/rx-model/headless';
import type { DialogConfig, DialogRef } from '@angular/cdk/dialog';
import { afterRenderEffect, computed, effect, getDebugNode, signal, untracked, type Injector } from '@angular/core';
import type { Observable } from 'rxjs';
import { isFilled, type EntityForm, type EntityFormContext } from '../entities/entity-form';
import { entityFormOf } from '../entities/entity-forms';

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
  const context = { usedTabs: [], view: data.formMode === 'view', nested: data.delegateSave };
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
  /** 对话框里画出来的内容 */
  readonly element: HTMLElement;
  readonly setInput: (name: 'formFields' | 'creationChain', value: unknown) => void;
}

/** 表单的控制器只对子类开放，这里绕过去：公开的写法（`formData`、`onFormDataChanged`）会整份换掉数据。 */
const controllerOf = (detail: EntityDetailComponent) =>
  (detail as unknown as { detailForm(): Pick<EntityFormController, 'snapshot' | 'setData' | 'setField'> }).detailForm();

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
    element: component.location.nativeElement as HTMLElement,
    setInput: (name, value) => component.setInput(name, value)
  };
  const { injector } = component;
  const savedTabs = signal<readonly string[]>([]);
  const draftTabs = signal<readonly string[]>([]);
  const duplicate = signal<FormFieldValidationError | null>(null);
  effect(onCleanup => watchTabs(open, savedTabs.set, onCleanup), { injector });
  afterRenderEffect({ read: () => draftTabs.set(watchDraft(open)) }, { injector });
  effect(duplicateEffect(open, injector, duplicate.set), { injector });
  effect(
    fieldsEffect(open, () => [...savedTabs(), ...draftTabs()]),
    { injector }
  );
  effect(checksEffect(open, duplicate), { injector });
  open.detail.fieldChanged.subscribe(({ field, value }) => {
    for (const [name, next] of Object.entries(form.stored?.(field, value) ?? {}))
      controllerOf(open.detail).setField(name, next);
  });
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
  const { keyed } = form;
  const typed = computed(() => detail.draftFormData()['key']);
  return onCleanup => {
    const value = typed();
    update(null);
    if (!keyed || typeof value !== 'string' || !value || data.formMode === 'view') return;
    const others = injector
      .get(AiaoRx)
      .entityManager.getRepository(keyed)
      .find({ where: { combinator: 'and', rules: [{ field: 'key', operator: '=', value }] } })
      .subscribe((rows: readonly { readonly id: unknown; readonly name?: string }[]) => {
        const other = rows.find(row => row.id !== data.entityId);
        update(other ? { field: 'key', message: `和「${other.name}」的标识重复，合并前要改成不同的` } : null);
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
 * @remarks 在页签的列表里删掉还没存的子记录时，列表只改它自己，关系里还留着，保存时会一起存进数据库，
 * 所以在这里按列表去掉。对话框不给列表的引用，从画出来的元素上找。
 */
function watchDraft({ detail, data, element }: OpenForm): readonly string[] {
  // 页签变了，列表也跟着增减
  detail.tabs();
  const draft = detail.draftEntitySignal() as Record<string, unknown> | null;
  if (!draft) return [];
  const used: string[] = [];
  for (const node of element.querySelectorAll('rx-entity-list')) {
    const list = getDebugNode(node)!.componentInstance as EntityListComponent;
    const relation = data.metadata.relationMap.get(list.parentRelationName()!)!;
    const listed = list.m2mAlreadyLinkedIds();
    const children = draft[`${relation.name}$`] as { remove(child: object): void };
    for (const child of [...getEntityStatus(draft).getRelationCache(relation)])
      if (!listed.has((child as { id: string }).id)) children.remove(child);
    if (listed.size) used.push(`${relation.mappedNamespace}:${relation.mappedEntity}`);
  }
  return used;
}

/** 现在要收起来的页签：用不到、也没有子记录的。在还没保存的记录里新建时全收：这条记录还没有存，子记录没处可放。 */
function hiddenTabsOf({ form, data }: OpenForm, draft: EntityFormData, used: readonly string[]): readonly string[] {
  if (data.delegateSave) return form.unusedTabs?.({}) ?? [];
  return (form.unusedTabs?.(draft) ?? []).filter(tab => !used.includes(tab));
}

function fieldsEffect(open: OpenForm, usedTabs: () => readonly string[]): () => void {
  const { form, detail, data, setInput } = open;
  const visibility = new FieldVisibility(form);
  const view = data.formMode === 'view';
  let fields = '';
  let hiddenTabs = '';
  return () => {
    const draft = detail.draftFormData();
    const used = usedTabs();
    if (!view) untracked(() => fillDerived(form, detail, draft));
    const nextFields = visibility.apply(data.formFields, draft, { usedTabs: used, view, nested: data.delegateSave });
    const nextTabs = hiddenTabsOf(open, draft, used);
    // 换字段会让表单重新给出数据，内容一样时不再换，免得来回触发
    if (JSON.stringify(nextFields) !== fields) {
      if (data.formMode === 'edit') untracked(() => keepTyped(detail, nextFields));
      setInput('formFields', nextFields);
    }
    if (form.unusedTabs && nextTabs.join() !== hiddenTabs)
      setInput('creationChain', [...(data.creationChain ?? []), ...nextTabs]);
    fields = JSON.stringify(nextFields);
    hiddenTabs = nextTabs.join();
  };
}

/**
 * 换字段之前，让正在填的内容留得住。
 *
 * @remarks 换字段时表单会按记录重新算一遍数据，和它开始时的不一样就整份换掉：保存没成功、或者别处改了这条记录之后，
 * 填过的会全部变回记录里的样子。所以先把开始时的数据换成记录现在的，再把填过的放回去，表单就不会再换。
 */
function keepTyped(detail: EntityDetailComponent, fields: readonly FormFieldConfig[]): void {
  const record = detail.parentEntityForRelation() as unknown as Record<string, unknown> | null;
  const controller = controllerOf(detail);
  const { data, errors } = controller.snapshot;
  // 记录还没读进表单，没有填过的内容
  if (!record || data['id'] !== record['id']) return;
  controller.setData(entityToFormData(record, [...fields]));
  const current = controller.snapshot.data;
  for (const [field, value] of Object.entries(data)) if (current[field] !== value) controller.setField(field, value);
  for (const { field, reason } of errors) if (reason?.kind === 'parse') controller.setField(field, reason.value);
}

/** 表单自己多出来的字段，记录里读不到，载入之后按真正的字段填上。 */
function fillDerived(form: EntityForm, detail: EntityDetailComponent, draft: EntityFormData): void {
  for (const [field, value] of Object.entries(form.derived?.(draft) ?? {}))
    if (draft[field] === null || draft[field] === undefined) controllerOf(detail).setField(field, value);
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
