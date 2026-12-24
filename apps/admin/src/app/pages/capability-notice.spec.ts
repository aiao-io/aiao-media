import { EntityListComponent } from '@aiao/rx-model-angular';
import { Component, input, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsoleAccount } from '../console/console-account';
import EntityListPage from './entity-list-page';

vi.mock('@aiao/rx-i18n-angular', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@aiao/rx-angular', () => ({ useAiaoRx: () => ({ config: { entities: [] } }) }));
vi.mock('../entities/entity-registry', () => ({ findWorkbenchEntity: () => ({}) }));

/** 实体列表的替身：只有删除失败的提示。 */
@Component({ selector: 'rx-entity-list', template: '{{ deleteError() }}' })
class EntityListProbe {
  readonly name = input('');
  readonly namespace = input('');
  readonly fixedQuery = input<unknown>();
  readonly initialFilter = input<string>();
  readonly readOnly = input(false);
  readonly readOnlyReason = input<string>();
  readonly dirtyChange = output<boolean>();
  readonly deleteError = signal<string | null>(null);
}

const capabilities = signal<boolean | undefined>(false);
beforeEach(() => {
  capabilities.set(false);
  TestBed.configureTestingModule({
    providers: [
      provideZonelessChangeDetection(),
      provideRouter([{ path: 'entities/:namespace/:name', component: EntityListPage }]),
      { provide: ConsoleAccount, useValue: { capabilities } }
    ]
  });
  TestBed.overrideComponent(EntityListPage, {
    remove: { imports: [EntityListComponent] },
    add: { imports: [EntityListProbe] }
  });
});
afterEach(() => TestBed.resetTestingModule());

async function open(name: string) {
  const harness = await RouterTestingHarness.create();
  await harness.navigateByUrl(`/entities/media/${name}`);
  const root = harness.routeNativeElement as HTMLElement;
  const list = harness.fixture.debugElement.query(By.directive(EntityListProbe)).componentInstance as EntityListProbe;
  return {
    notice: () => root.querySelector('[data-testid="capability-notice"]')?.textContent?.trim() ?? null,
    failDelete: async (message: string) => {
      list.deleteError.set(message);
      await harness.fixture.whenStable();
      return list.deleteError();
    },
    stable: () => harness.fixture.whenStable()
  };
}

describe('能力目录的列表', () => {
  it.each(['ImageModel', 'MediaCapability', 'ProviderConnection'])(
    '%s：还没改由工作台发布时，说明合并之后用户端还看不到',
    async name => {
      const { notice, stable } = await open(name);
      expect(notice()).toContain('合并到主干也不会改变用户端');
      expect(notice()).toContain('「媒体平台」');
      capabilities.set(true);
      await stable();
      expect(notice()).toBeNull();
      // 还不知道时不下结论
      capabilities.set(undefined);
      await stable();
      expect(notice()).toBeNull();
    }
  );

  it('提示词模板没有这句说明', async () => {
    expect((await open('PromptTemplate')).notice()).toBeNull();
  });

  it('连接还有模型在用时删不掉：说明原因和怎么办，不显示数据库的原文', async () => {
    const { failDelete } = await open('ProviderConnection');
    for (const message of [
      'SQLITE_CONSTRAINT_FOREIGNKEY: sqlite3 result code 787: FOREIGN KEY constraint failed',
      'update or delete on table "provider_connection" violates RESTRICT setting of foreign key constraint "x"'
    ])
      expect(await failDelete(message)).toContain('还有图片模型或音视频能力在用这个连接');
    expect(await failDelete('磁盘已满')).toBe('磁盘已满');
  });

  it('别的实体的删除失败原样显示', async () => {
    expect(await (await open('ImageModel')).failDelete('FOREIGN KEY constraint failed')).toBe(
      'FOREIGN KEY constraint failed'
    );
  });
});
