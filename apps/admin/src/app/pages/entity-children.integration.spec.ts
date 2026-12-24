import {
  CapabilityVoice,
  ImageModel,
  ImageModelOption,
  MediaCapability,
  ProviderConnection
} from '@aiao-media/domain/workbench/entities';
import { getEntityMetadata, type AiaoRx, type EntityType } from '@aiao/rx';
import { provideI18n } from '@aiao/rx-i18n-angular';
import {
  EntityDetailComponent,
  EntityListComponent,
  openEntityCreateDialog,
  type EntityTableRecord
} from '@aiao/rx-model-angular';
import { buildFormFields } from '@aiao/rx-model/headless';
import { Dialog, type DialogRef } from '@angular/cdk/dialog';
import { getDebugNode, provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchI18n } from '../i18n/workbench-i18n';
import { memoryDatabase } from './memory-database.testing';
import { SpaceDatabase } from './space-database';

type Detail = DialogRef<unknown, EntityDetailComponent>;
/** 等数据库读写完：机器忙时超过默认的一秒。 */
const arriving = { timeout: 20_000 };

/** 真实的表单、页签里真实的列表，加一个内存里的数据库：子记录都从页签的列表里新建和删除，和页面上走同一条路。 */
describe('在还没保存的记录里新建、删除子记录', { timeout: 60_000 }, () => {
  let database: AiaoRx;
  let outlet: ComponentFixture<SpaceDatabase>;

  beforeAll(async () => {
    database = await memoryDatabase('entity-children-spec');
  }, 60_000);
  afterAll(async () => {
    await database.destroy();
    vi.unstubAllGlobals();
  });
  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideRouter([]), provideI18n(createWorkbenchI18n())]
    });
    // 列表用画布画表格，jsdom 没有画布
    TestBed.overrideComponent(EntityListComponent, { set: { template: '' } });
    outlet = TestBed.createComponent(SpaceDatabase);
    outlet.componentRef.setInput('database', database);
    await outlet.whenStable();
  });
  afterEach(() => TestBed.resetTestingModule());

  const dialogs = () => outlet.debugElement.injector.get(Dialog).openDialogs as unknown as readonly Detail[];
  const create = async (entity: EntityType, values: Record<string, unknown>) => {
    const metadata = getEntityMetadata(entity);
    const ref = openEntityCreateDialog(outlet.debugElement.injector.get(Dialog), {
      metadata,
      formFields: buildFormFields(metadata, 'create'),
      formData: {}
    });
    await fill(ref, values);
    return ref;
  };
  /** 下拉面板在 jsdom 里打不开，填的内容直接交给表单组件。 */
  const fill = async (ref: Detail, values: Record<string, unknown>) => {
    await outlet.whenStable();
    const form = ref.componentInstance as unknown as { onFieldChanged(event: object): void };
    for (const [field, value] of Object.entries(values)) {
      const previousValue = ref.componentInstance!.draftFormData()[field];
      form.onFieldChanged({ field, type: typeof value === 'string' ? 'string' : 'enum', value, previousValue });
      await outlet.whenStable();
    }
  };
  const tabs = (ref: Detail) => ref.componentInstance!.tabs().map(tab => tab.label);
  /** 打开页签，拿到里面的列表。 */
  const children = async (ref: Detail, label: string, entity: string) => {
    const detail = ref.componentInstance!;
    detail.selectTab(detail.tabs().find(tab => tab.label === label)!.key);
    await outlet.whenStable();
    return [...document.querySelectorAll('rx-entity-list')]
      .map(element => getDebugNode(element)!.componentInstance as EntityListComponent)
      .find(list => list.name() === entity)!;
  };
  const createIn = async (list: EntityListComponent, values: Record<string, unknown>) => {
    const before = dialogs().length;
    list.openCreateDialog();
    expect(dialogs().length).toBe(before + 1);
    const ref = dialogs().at(-1)!;
    await fill(ref, values);
    return ref;
  };
  const save = async (ref: Detail) => {
    ref.componentInstance!.onSave();
    await vi.waitFor(() => expect(dialogs().includes(ref)).toBe(false), arriving);
    await outlet.whenStable();
  };
  /** 点行里的删除，再确认。 */
  const remove = async (list: EntityListComponent) => {
    const { sourceTableRecords: rows } = list as unknown as { sourceTableRecords(): readonly EntityTableRecord[] };
    await list.onIconClicked({ name: 'delete-action', record: rows()[0] } as never);
    await list.confirmDelete();
    await vi.waitFor(() => expect(rows().length).toBe(0), arriving);
    await outlet.whenStable();
  };
  const stored = async <T extends EntityType>(entity: T) =>
    (await firstValueFrom(
      database.entityManager.getRepository(entity).findAll({ where: { combinator: 'and', rules: [] } } as never)
    )) as InstanceType<T>[];

  /** 在新连接里新建时可见范围没有默认值，要自己选。 */
  const internal = { name: '连接里的', visibility: 'internal' };
  const option = { aspectRatio: '1:1', resolution: '1K', outputSize: '1024x1024' };

  it.each([
    ['preset', null],
    ['yes', true],
    ['no', false]
  ])('在新连接里新建模型：支持参考图选 %s，存完是 %s', async (choice, value) => {
    const connection = await create(ProviderConnection, { name: '新连接', key: `editing-${choice}` });
    const models = await children(connection, '图片模型', 'ImageModel');
    const model = await createIn(models, { ...internal, key: `editing-${choice}`, protocol: 'openai' });
    if (choice !== 'preset') await fill(model, { imageEditing: choice });
    await save(model);
    await save(connection);
    const record = (await stored(ImageModel)).find(item => item.key === `editing-${choice}`)!;
    expect(record.supportsImageEditing).toBe(value);
    expect(record.connectionId).toBeTruthy();
  });

  it('在新连接里新建模型和音视频能力：不给子记录的页签，说明保存之后再加', async () => {
    const other = new ImageModel({ name: '别的模型', key: 'other', protocol: 'gemini' });
    await other.save();
    await new ImageModelOption({ ...option, modelId: other.id } as never).save();
    const connection = await create(ProviderConnection, { name: '新连接', key: 'nested-tabs' });
    const field = (name: string) =>
      [...document.querySelectorAll(`rx-entity-detail fieldset[data-field="${name}"]`)].at(-1)!.textContent;

    const model = await createIn(await children(connection, '图片模型', 'ImageModel'), {
      ...internal,
      key: 'nested-tabs',
      protocol: 'gemini'
    });
    expect(tabs(model)).not.toContain('画幅组合');
    expect(field('protocol')).toContain('保存连接之后');
    await save(model);

    const capability = await createIn(await children(connection, '音视频能力', 'MediaCapability'), {
      ...internal,
      modelKey: 'nested-tabs',
      operation: 'text-to-speech'
    });
    expect(tabs(capability)).not.toContain('音色');
    expect(field('operation')).toContain('保存连接之后');
    await save(capability);
    await save(connection);
    expect((await stored(ImageModel)).map(item => item.key)).toContain('nested-tabs');
    expect((await stored(MediaCapability)).map(item => item.modelKey)).toContain('nested-tabs');
  });

  it('新建模型时加了画幅组合又删掉：存完没有这个组合，留下的还在', async () => {
    const model = await create(ImageModel, { name: '删组合', key: 'removed-option', protocol: 'gemini' });
    const options = await children(model, '画幅组合', 'ImageModelOption');
    await save(await createIn(options, option));
    await remove(options);
    await save(await createIn(options, { ...option, resolution: '2K', outputSize: '2048x2048' }));
    await save(model);
    const record = (await stored(ImageModel)).find(item => item.key === 'removed-option')!;
    const kept = (await stored(ImageModelOption)).filter(item => item.modelId === record.id);
    expect(kept.map(item => item.resolution)).toEqual(['2K']);
  });

  it('加了画幅组合再换协议：页签留着，提醒去删；存完组合还在', async () => {
    const model = await create(ImageModel, { name: '新组合', key: 'draft-options', protocol: 'gemini' });
    await save(await createIn(await children(model, '画幅组合', 'ImageModelOption'), option));
    await fill(model, { protocol: 'openai' });
    expect(document.querySelector('fieldset[data-field="protocol"]')!.textContent).toContain(
      '公开前要到「画幅组合」里删掉'
    );
    expect(tabs(model)).toContain('画幅组合');
    await save(model);
    const record = (await stored(ImageModel)).find(item => item.key === 'draft-options')!;
    const kept = (await stored(ImageModelOption)).filter(item => item.modelId === record.id);
    expect(kept.map(item => item.resolution)).toEqual(['1K']);
  });

  it('加了又删掉画幅组合之后换协议：不再说还有画幅组合，页签收起来', async () => {
    const model = await create(ImageModel, { name: '换协议', key: 'emptied', protocol: 'gemini' });
    const options = await children(model, '画幅组合', 'ImageModelOption');
    await save(await createIn(options, option));
    await remove(options);
    await fill(model, { protocol: 'openai' });
    expect(tabs(model)).not.toContain('画幅组合');
    model.close();
  });

  it('新建音视频能力时加了音色又删掉：存完没有这个音色', async () => {
    const capability = await create(MediaCapability, {
      name: '删音色',
      modelKey: 'removed-voice',
      operation: 'text-to-speech'
    });
    const voices = await children(capability, '音色', 'CapabilityVoice');
    await save(await createIn(voices, { name: '女声', voiceKey: 'removed-voice' }));
    await remove(voices);
    await save(capability);
    expect((await stored(MediaCapability)).map(item => item.modelKey)).toContain('removed-voice');
    expect((await stored(CapabilityVoice)).map(item => item.voiceKey)).not.toContain('removed-voice');
  });

  it('新建连接时加了模型又删掉：存完没有这个模型', async () => {
    const connection = await create(ProviderConnection, { name: '删模型', key: 'removed-model' });
    const models = await children(connection, '图片模型', 'ImageModel');
    await save(await createIn(models, { ...internal, key: 'removed-model', protocol: 'openai' }));
    await remove(models);
    await save(connection);
    expect((await stored(ProviderConnection)).map(item => item.key)).toContain('removed-model');
    expect((await stored(ImageModel)).map(item => item.key)).not.toContain('removed-model');
  });
});
