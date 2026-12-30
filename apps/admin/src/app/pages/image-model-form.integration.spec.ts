import { ImageModel, ImageModelOption, ProviderConnection } from '@aiao-media/domain/workbench/entities';
import { getEntityMetadata, getEntityStatus, type AiaoRx } from '@aiao/rx';
import { provideI18n } from '@aiao/rx-i18n-angular';
import { EntityDetailComponent, EntityListComponent, type EntityDetailDialogData } from '@aiao/rx-model-angular';
import { buildFormFields } from '@aiao/rx-model/headless';
import { Dialog, type DialogRef } from '@angular/cdk/dialog';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchI18n } from '../i18n/workbench-i18n';
import { memoryDatabase } from './memory-database.testing';
import { SpaceDatabase } from './space-database';

const metadata = getEntityMetadata(ImageModel);
/** 等数据库里的记录读进表单：机器忙时超过默认的一秒。 */
const arriving = { timeout: 20_000 };

/** 真实的表单加一个内存里的数据库：看保存之后记录里到底是什么。下拉面板在 jsdom 里打不开，选择直接交给表单组件。 */
describe('图片模型的表单存进数据库', { timeout: 60_000 }, () => {
  let database: AiaoRx;
  let outlet: ComponentFixture<SpaceDatabase>;
  let ref: DialogRef<unknown, EntityDetailComponent>;

  beforeAll(async () => {
    database = await memoryDatabase('image-model-form-spec');
  }, 60_000);
  afterAll(async () => {
    await database.destroy();
    vi.unstubAllGlobals();
  });
  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideRouter([]), provideI18n(createWorkbenchI18n())]
    });
    // 页签里的列表用画布画表格，jsdom 没有画布
    TestBed.overrideComponent(EntityListComponent, { set: { template: '' } });
    outlet = TestBed.createComponent(SpaceDatabase);
    outlet.componentRef.setInput('database', database);
    await outlet.whenStable();
  });
  afterEach(() => TestBed.resetTestingModule());

  const open = async (formMode: 'create' | 'edit', entityId?: string) => {
    const data = { metadata, formMode, formFields: buildFormFields(metadata, formMode), formData: {}, entityId };
    ref = outlet.debugElement.injector.get(Dialog).open(EntityDetailComponent, {
      data: data as unknown as EntityDetailDialogData
    });
    await vi.waitFor(async () => {
      await outlet.whenStable();
      expect(ref.componentInstance!.draftFormData()['imageEditing']).toBeTruthy();
      if (entityId) expect(ref.componentInstance!.draftFormData()['id']).toBe(entityId);
    }, arriving);
  };
  const field = (name: string) => document.querySelector<HTMLElement>(`fieldset[data-field="${name}"]`);
  const type = async (name: string, value: string) => {
    const input = field(name)!.querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')!;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await outlet.whenStable();
  };
  const choose = async (name: string, value: string | null) => {
    const form = ref.componentInstance as unknown as { onFieldChanged(event: object): void };
    const previousValue = ref.componentInstance!.draftFormData()[name];
    form.onFieldChanged({ field: name, type: 'enum', value, previousValue });
    await outlet.whenStable();
  };
  const submit = () =>
    [...document.querySelectorAll<HTMLButtonElement>('rx-entity-detail button')]
      .find(button => button.textContent?.trim() === '保存')!
      .click();
  const save = async () => {
    const closed = firstValueFrom(ref.closed);
    submit();
    await closed;
    await outlet.whenStable();
  };
  const stored = async (key: string) => {
    const repository = database.entityManager.getRepository(ImageModel);
    const rows = await firstValueFrom(
      repository.find({ where: { combinator: 'and', rules: [{ field: 'key', operator: '=', value: key }] } })
    );
    return rows[0];
  };

  it.each([
    ['preset', null],
    ['yes', true],
    ['no', false]
  ])('新建时支持参考图选 %s，记录里是 %s', async (choice, value) => {
    await open('create');
    await type('name', `模型 ${choice}`);
    await type('key', `create-${choice}`);
    await choose('protocol', 'openai');
    if (choice !== 'preset') await choose('imageEditing', choice);
    await save();
    const record = await stored(`create-${choice}`);
    expect(record.supportsImageEditing).toBe(value);
    expect(record.protocol).toBe('openai');
    expect(getEntityStatus(record).modified).toBe(false);
  });

  it('修改：换协议不会丢掉已经改过的内容；用不到的尺寸留着；存完没有未保存的内容', async () => {
    const model = new ImageModel({ name: '旧名称', key: 'edit', protocol: 'openai', sizes: '1024x1024' });
    model.supportsImageEditing = true;
    await model.save();
    await open('edit', model.id);
    expect(ref.componentInstance!.draftFormData()['imageEditing']).toBe('yes');
    await type('name', '新名称');
    await choose('protocol', 'gemini');
    expect(field('name')!.querySelector('input')!.value).toBe('新名称');
    expect(field('sizes')!.textContent).toContain('填过的内容还留着');
    expect(field('qualities')).toBeNull();
    await choose('imageEditing', 'no');
    await save();
    const record = await stored('edit');
    expect(record).toMatchObject({
      name: '新名称',
      protocol: 'gemini',
      sizes: '1024x1024',
      supportsImageEditing: false
    });
    expect(getEntityStatus(record)).toMatchObject({ modified: false, patch: {} });
  });

  it('保存没成功之后接着改，再换协议：后来填的都还在，存得进去', async () => {
    const model = new ImageModel({ name: '旧名称', key: 'refused', protocol: 'openai' });
    await model.save();
    await open('edit', model.id);
    await type('name', '第一次');
    const refused = vi.spyOn(model, 'save').mockRejectedValue(new Error('disk full'));
    submit();
    await vi.waitFor(
      () => expect(document.querySelector('[data-testid="entity-detail-errors"]')?.textContent?.trim()).toBeTruthy(),
      arriving
    );
    refused.mockRestore();
    await type('name', '第二次');
    await type('note', '后来填的');
    await choose('imageEditing', 'yes');
    await choose('protocol', 'gemini');
    expect(field('name')!.querySelector('input')!.value).toBe('第二次');
    expect(ref.componentInstance!.draftFormData()).toMatchObject({ note: '后来填的', imageEditing: 'yes' });
    await save();
    expect(await stored('refused')).toMatchObject({
      name: '第二次',
      note: '后来填的',
      protocol: 'gemini',
      supportsImageEditing: true
    });
  });

  it('填的时候别处改了这条记录，再换协议：填过的都还在', async () => {
    const model = new ImageModel({ name: '旧名称', key: 'elsewhere', protocol: 'openai' });
    await model.save();
    await open('edit', model.id);
    await type('name', '正在填');
    (getEntityStatus(model) as unknown as { replace(data: object): void }).replace({ note: '别处写的' });
    await outlet.whenStable();
    await choose('protocol', 'gemini');
    expect(field('name')!.querySelector('input')!.value).toBe('正在填');
    expect(ref.componentInstance!.draftFormData()['protocol']).toBe('gemini');
    ref.close();
  });

  // 实体上不声明唯一：互换两条的标识时，中间会有一刻两条相同
  it('标识和另一个模型重复：说出是哪条，仍然存得下，好让两条互换', async () => {
    const [first, second] = [
      new ImageModel({ name: '甲', key: 'swap-a', protocol: 'minimax' }),
      new ImageModel({ name: '乙', key: 'swap-b', protocol: 'minimax' })
    ];
    await first.save();
    await second.save();
    await open('edit', first.id);
    await type('key', 'swap-b');
    await vi.waitFor(async () => {
      await outlet.whenStable();
      expect(field('key')!.textContent).toContain('和「乙」的标识重复');
    }, arriving);
    await save();
    await open('edit', second.id);
    await type('key', 'swap-a');
    await save();
    expect([(await stored('swap-a')).name, (await stored('swap-b')).name]).toEqual(['乙', '甲']);
  });

  it('打开之后什么都没改就保存：照常关掉，记录不变', async () => {
    const model = new ImageModel({ name: '不改', key: 'same', protocol: 'minimax' });
    await model.save();
    await open('edit', model.id);
    await save();
    expect(await stored('same')).toMatchObject({ name: '不改', supportsImageEditing: null });
    expect(getEntityStatus(model).modified).toBe(false);
  });

  it('还有画幅组合的模型换成别的协议：页签留着，提醒去删', async () => {
    const model = new ImageModel({ name: '组合', key: 'options', protocol: 'gemini' });
    await model.save();
    const option = new ImageModelOption({ aspectRatio: '1:1', resolution: '1K', outputSize: '1024x1024' });
    option.modelId = model.id;
    await option.save();
    await open('edit', model.id);
    const tabs = () => ref.componentInstance!.tabs().map(tab => tab.label);
    await choose('protocol', 'openai');
    await vi.waitFor(async () => {
      await outlet.whenStable();
      expect(field('protocol')!.textContent).toContain('公开前要到「画幅组合」里删掉');
    }, arriving);
    expect(tabs()).toContain('画幅组合');
  });

  it('连接还有模型在用时删不掉，数据库报的是外键错误', async () => {
    const connection = new ProviderConnection({ name: '在用', key: 'in-use' });
    await connection.save();
    const model = new ImageModel({ name: '用连接', key: 'uses-connection' });
    model.connectionId = connection.id;
    await model.save();
    await expect(connection.remove()).rejects.toThrow(/foreign key/i);
  });
});
