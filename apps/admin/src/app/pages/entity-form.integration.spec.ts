import { getEntityMetadata, type AiaoRx } from '@aiao/rx';
import { provideI18n } from '@aiao/rx-i18n-angular';
import { EntityDetailComponent, openEntityCreateDialog, type EntityDetailDialogData } from '@aiao/rx-model-angular';
import { buildFormFields } from '@aiao/rx-model/headless';
import { Dialog } from '@angular/cdk/dialog';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENTITIES } from '../entities/workbench-entities';
import { createWorkbenchI18n } from '../i18n/workbench-i18n';
import { memoryDatabase } from './memory-database.testing';
import { SpaceDatabase } from './space-database';

/** 真实的模型表单：经工作台出口的对话框服务打开，和实体列表点「新建」走同一条路。 */
describe('提示词模板的表单', { timeout: 60_000 }, () => {
  let database: AiaoRx;
  const i18n = createWorkbenchI18n();
  beforeAll(async () => {
    database = await memoryDatabase('entity-form-spec');
  }, 60_000);
  afterAll(async () => {
    await database.destroy();
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideRouter([]), provideI18n(i18n)]
    });
  });
  afterEach(() => TestBed.resetTestingModule());

  it('封面是下拉选择，字段有中文说明，填错时提示在字段旁边', async () => {
    const outlet = TestBed.createComponent(SpaceDatabase);
    outlet.componentRef.setInput('database', database);
    await outlet.whenStable();
    const metadata = getEntityMetadata(ENTITIES[0]);
    openEntityCreateDialog(outlet.debugElement.injector.get(Dialog), {
      metadata,
      formFields: buildFormFields(metadata, 'create'),
      formData: {}
    });
    await outlet.whenStable();
    const form = document.querySelector<HTMLElement>('rx-entity-detail')!;
    const field = (name: string) => form.querySelector<HTMLElement>(`fieldset[data-field="${name}"]`)!;
    const type = async (name: string, value: string) => {
      const input = field(name).querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')!;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await outlet.whenStable();
    };

    expect(field('key').textContent).toContain('小写字母开头');
    // 新记录一打开不先报错
    expect(form.textContent).not.toContain('标识以小写字母开头，只用');

    await type('key', 'Not A Key');
    expect(field('key').textContent).toContain('标识以小写字母开头，只用小写字母、数字和连字符，最长 60 个字符');
    await type('key', 'ceramic-cup');
    expect(field('key').textContent).not.toContain('最长 60 个字符');

    // 选项内容见 entities/template-form.spec.ts；下拉面板在 jsdom 里打不开
    expect(field('image').querySelector('[role="combobox"]')).not.toBeNull();
    expect(field('image').querySelector('input')).toBeNull();
  });

  it('在列表里直接填了清单以外的封面：打开这条记录，封面旁边写着原因', async () => {
    const outlet = TestBed.createComponent(SpaceDatabase);
    outlet.componentRef.setInput('database', database);
    await outlet.whenStable();
    const metadata = getEntityMetadata(ENTITIES[0]);
    const data = {
      metadata,
      formMode: 'edit',
      formFields: buildFormFields(metadata, 'edit'),
      formData: {
        name: '一只陶杯',
        key: 'ceramic-cup',
        prompt: '清晨的窗边',
        image: 'https://images.example.test/cup.jpg',
        alt: '窗边的陶杯',
        author: 'Aiao',
        source: 'Aiao 原创',
        rights: 'aiao-original-text-and-svg',
        visibility: 'public'
      }
    } as unknown as EntityDetailDialogData;
    outlet.debugElement.injector.get(Dialog).open(EntityDetailComponent, { data });
    await outlet.whenStable();
    const cover = document.querySelector<HTMLElement>('rx-entity-detail fieldset[data-field="image"]')!;
    expect(cover.textContent).toContain('原创模板的封面要选 /prompt-art/ 下的 SVG 图片');
    expect(cover.textContent).toContain('不在清单里 · https://images.example.test/cup.jpg');
  });
});
