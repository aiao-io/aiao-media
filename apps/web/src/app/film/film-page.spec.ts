import { createFilmProject, createFilmShot, type FilmProject } from '@aiao-media/domain/film';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderFailure } from '../local-provider';
import type { ProductClient } from '../product-client';
import { WorkVisibleDirective } from '../work-visible.directive';
import { fakePlatform, fakeStore, speech, speechCatalog, stubCanvas, uuid } from './film-fixture';
import { FilmPage } from './film-page';

const film = (id: number, ...texts: string[]): FilmProject =>
  createFilmProject(
    uuid(id),
    texts.map((text, n) => ({ ...createFilmShot(uuid(id * 100 + n + 1), uuid(100 + n)), text }))
  );

describe('成片工程页面', () => {
  beforeEach(() => {
    stubCanvas();
    vi.spyOn(WorkVisibleDirective.prototype, 'ngAfterViewInit').mockImplementation(() => undefined);
    // 顺序固定的新标识，从 1 开始
    let next = 0;
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => uuid(++next) as ReturnType<Crypto['randomUUID']>);
    HTMLImageElement.prototype.decode = async () => undefined;
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    Reflect.deleteProperty(HTMLImageElement.prototype, 'decode');
  });

  async function rig(source: ReturnType<typeof fakeStore>, signedIn = false) {
    const fixture = TestBed.createComponent(FilmPage);
    fixture.componentRef.setInput('client', {
      authorization: async () => ({ userId: 'user', session: { access_token: 'fixture' } }),
      credits: async () => ({ account: { available: 100 } })
    } as unknown as ProductClient);
    fixture.componentRef.setInput('authReady', signedIn);
    fixture.componentRef.setInput('relayAccount', signedIn ? 'user' : null);
    document.body.append(fixture.nativeElement);
    const element: HTMLElement = fixture.nativeElement;
    const settle = async () => {
      for (let round = 0; round < 4; round++) {
        fixture.detectChanges();
        await new Promise<void>(resolve => setTimeout(resolve));
      }
      fixture.detectChanges();
    };
    fixture.componentRef.setInput('store', source.store);
    await settle();
    const button = (name: string, within: ParentNode = element) => {
      const found = [...within.querySelectorAll<HTMLButtonElement>('button')].find(
        item => (item.getAttribute('aria-label') ?? item.textContent)?.trim() === name
      );
      if (!found) throw new Error(`没有「${name}」按钮：${element.textContent}`);
      return found;
    };
    const press = async (name: string, within?: ParentNode) => {
      button(name, within).click();
      await settle();
    };
    const shots = () => [...element.querySelectorAll<HTMLElement>('.film-shot')];
    const texts = () => shots().map(shot => shot.querySelector('textarea')!.value);
    const change = async (field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => {
      field.value = value;
      field.dispatchEvent(new Event(field instanceof HTMLTextAreaElement ? 'input' : 'change'));
      await settle();
    };
    const save = async () => {
      await fixture.componentInstance.flush();
      await settle();
    };
    return {
      fixture,
      component: fixture.componentInstance,
      element,
      settle,
      button,
      press,
      shots,
      texts,
      change,
      save
    };
  }

  it('按点选顺序建镜头；写文案、排序、换画幅后重新打开都还在', async () => {
    const source = fakeStore(5);
    const page = await rig(source);
    await page.press('新建成片');
    for (const name of ['图片 3', '图片 1', '图片 2']) await page.press(`选择 ${name}`);
    await page.press('用 3 张图片新建');
    expect(page.shots()).toHaveLength(3);

    await page.change(page.shots()[0].querySelector('textarea')!, '第三张');
    await page.press('后移第 1 个镜头');
    await page.change(page.element.querySelector<HTMLSelectElement>('#film-frame')!, '9:16');
    await page.save();
    const [{ project }] = [...source.saved.values()];
    expect(project.frame).toBe('9:16');
    expect(project.shots.map(shot => [shot.imageJobId, shot.text])).toEqual([
      [uuid(100), ''],
      [uuid(102), '第三张'],
      [uuid(101), '']
    ]);
    page.fixture.destroy();

    const again = await rig(source);
    expect(again.element.textContent).toContain('第三张');
    expect(again.element.textContent).toContain('3 个镜头');
    await again.press('打开 第三张');
    expect(again.texts()).toEqual(['', '第三张', '']);
    expect(again.element.querySelector<HTMLSelectElement>('#film-frame')!.value).toBe('9:16');
    expect(source.calls.deleteFilmProject).not.toHaveBeenCalled();
  });

  it('取消选图不会留下空工程', async () => {
    const source = fakeStore(2);
    const page = await rig(source);
    await page.press('新建成片');
    expect(page.button('用 0 张图片新建').disabled).toBe(true);
    await page.press('取消');
    expect(source.saved.size).toBe(0);
    expect(page.button('新建成片')).toBeTruthy();
  });

  it('图库里没有图片时说明先去生成', async () => {
    const page = await rig(fakeStore(0));
    const studio = vi.fn();
    page.component.openStudio.subscribe(studio);
    await page.press('新建成片');
    expect(page.element.textContent).toContain('图库里还没有图片');
    await page.press('去生成图片');
    expect(studio).toHaveBeenCalledOnce();
  });

  it('移动镜头后焦点还在原来的按钮上，到头了换到能用的那个', async () => {
    const source = fakeStore(3);
    source.saved.set(uuid(9), { project: film(9, '甲', '乙', '丙'), revision: 1 });
    const page = await rig(source);
    await page.press('打开 甲');
    await page.press('后移第 1 个镜头');
    expect(page.texts()).toEqual(['乙', '甲', '丙']);
    expect(document.activeElement).toBe(page.button('后移第 2 个镜头'));
    await page.press('后移第 2 个镜头');
    expect(page.button('后移第 3 个镜头').disabled).toBe(true);
    expect(document.activeElement).toBe(page.button('前移第 3 个镜头'));
    expect(page.element.textContent).toContain('已移到第 3 个');
  });

  it('可以复制和删除镜头，最后一个不能删', async () => {
    const source = fakeStore(2);
    source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
    const page = await rig(source);
    await page.press('打开 甲');
    await page.press('复制第 1 个镜头');
    expect(page.texts()).toEqual(['甲', '甲', '乙']);
    await page.press('删除第 1 个镜头');
    await page.press('删除第 2 个镜头');
    expect(page.texts()).toEqual(['甲']);
    expect(page.button('删除第 1 个镜头').disabled).toBe(true);
  });

  it('手动时长超出范围或写错时改成能用的值，并说明', async () => {
    const source = fakeStore(1);
    source.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
    const page = await rig(source);
    await page.press('打开 甲');
    const input = () => page.shots()[0].querySelector<HTMLInputElement>('input[type="number"]')!;
    await page.change(input(), '4.56');
    expect(input().value).toBe('4.6');
    await page.change(input(), '90');
    expect([input().value, page.element.textContent?.includes('镜头时长要在 1～60 秒之间，已改为 60 秒')]).toEqual([
      '60',
      true
    ]);
    await page.change(input(), '');
    expect(input().value).toBe('60');
    await page.save();
    expect(source.saved.get(uuid(9))?.project.shots[0].durationMs).toBe(60_000);
  });

  it('字幕放不下时只在那个镜头提示拆分，换画幅后重新判断', async () => {
    const source = fakeStore(2);
    source.saved.set(uuid(9), { project: film(9, '短句', '春天的风吹过山谷，'.repeat(5)), revision: 1 });
    const page = await rig(source);
    await page.press('打开 短句');
    const warned = () => page.shots().map(shot => shot.textContent!.includes('拆成两个镜头'));
    expect(warned()).toEqual([false, false]);
    await page.change(page.element.querySelector<HTMLSelectElement>('#film-frame')!, '9:16');
    expect(warned()).toEqual([false, true]);
    const field = page.shots()[1].querySelector('textarea')!;
    expect(document.getElementById(field.getAttribute('aria-describedby')!)?.textContent).toContain('拆成两个镜头');
  });

  it('图片已经不在本机时指出是哪个镜头，换一张就好', async () => {
    const source = fakeStore(2);
    const project = film(9, '甲', '乙');
    project.shots[1].imageJobId = uuid(777);
    source.saved.set(uuid(9), { project, revision: 1 });
    const page = await rig(source);
    await page.press('打开 甲');
    const gone = () => page.shots().map(shot => shot.textContent!.includes('这张图片已经不在本机'));
    expect(gone()).toEqual([false, true]);
    await page.press('更换第 2 个镜头的图片');
    await page.press('选择 图片 1');
    expect(gone()).toEqual([false, false]);
    await page.save();
    expect(source.saved.get(uuid(9))?.project.shots[1]).toMatchObject({ imageJobId: uuid(100), text: '乙' });
  });

  it('最多 20 个镜头：满了不能再加，选图时也不能超过', async () => {
    const source = fakeStore(22);
    source.saved.set(uuid(9), { project: film(9, ...Array.from({ length: 19 }, (_, n) => `第${n}句`)), revision: 1 });
    const page = await rig(source);
    await page.press('打开 第0句');
    await page.press('添加镜头');
    await page.press('选择 图片 1');
    expect(page.button('选择 图片 2').disabled).toBe(true);
    await page.press('加入 1 张图片');
    expect(page.shots()).toHaveLength(20);
    expect(page.button('添加镜头').disabled).toBe(true);
    expect(page.button('复制第 1 个镜头').disabled).toBe(true);
    expect(page.element.textContent).toContain('最多 20 个镜头');
  });

  it('别的窗口改过时让用户选：读取最新，或保留这里的内容', async () => {
    const source = fakeStore(1);
    source.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
    const page = await rig(source);
    await page.press('打开 甲');
    source.saved.set(uuid(9), { project: film(9, '别处改的'), revision: 2 });
    await page.change(page.shots()[0].querySelector('textarea')!, '这里改的');
    await page.save();
    expect(page.element.textContent).toContain('另一个窗口改过或删除了这个工程');
    await expect(page.component.checkpoint()).rejects.toThrow(/「图文成片」.*「.+」还没有保存/);
    await page.press('读取最新内容');
    expect(page.texts()).toEqual(['别处改的']);

    source.saved.set(uuid(9), { project: film(9, '又改了'), revision: 3 });
    await page.change(page.shots()[0].querySelector('textarea')!, '以这里为准');
    await page.save();
    await page.press('保留这里的内容');
    expect(source.saved.get(uuid(9))).toMatchObject({ revision: 4, project: { shots: [{ text: '以这里为准' }] } });
  });

  it('删除工程先确认，只删工程；读不出来的也能删，不能打开', async () => {
    const source = fakeStore(1);
    source.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
    source.broken.add(uuid(8));
    const page = await rig(source);
    expect(page.element.textContent).toContain('这个工程读不出来');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    await page.press('删除 甲');
    expect(source.saved.size).toBe(1);
    await page.press('删除 甲');
    expect(confirm.mock.calls[1][0]).toContain('图片仍留在图库');
    await page.press('删除 读不出来的工程');
    expect([source.saved.size, source.broken.size]).toEqual([0, 0]);
    expect(page.element.textContent).toContain('还没有成片工程');
  });

  it('换了工作区就收起打开的工程，只列新工作区里的', async () => {
    const first = fakeStore(1);
    first.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
    const second = fakeStore(1);
    second.saved.set(uuid(8), { project: film(8, '乙'), revision: 1 });
    const page = await rig(first);
    await page.press('打开 甲');
    page.fixture.componentRef.setInput('store', second.store);
    await page.settle();
    expect(page.shots()).toHaveLength(0);
    expect(page.element.textContent).toContain('乙');
    expect(page.element.textContent).not.toContain('甲');
    expect(first.calls.release).toHaveBeenCalledWith(`blob:${uuid(100)}`);
  });

  it('离开这一页时释放图片，没写完的内容留着，回来接着写', async () => {
    const source = fakeStore(1);
    source.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
    const page = await rig(source);
    await page.press('打开 甲');
    await page.change(page.shots()[0].querySelector('textarea')!, '写到一半');
    page.fixture.componentRef.setInput('active', false);
    await page.settle();
    expect(source.calls.release).toHaveBeenCalledWith(`blob:${uuid(100)}`);
    page.fixture.componentRef.setInput('active', true);
    await page.settle();
    expect(page.texts()).toEqual(['写到一半']);
    expect(source.calls.previewImage).toHaveBeenCalledTimes(2);
  });

  it('说明工程不同步、不在备份里，还不能导出', async () => {
    const page = await rig(fakeStore(1));
    expect(page.element.textContent).toContain('不会同步');
    expect(page.element.textContent).toContain('不在本机备份里');
    expect(page.element.textContent).toContain('还不能导出');
  });

  it('很快连点两个工程的「打开」，以后点的为准', async () => {
    const source = fakeStore(2);
    source.saved.set(uuid(8), { project: film(8, '先点的'), revision: 1 });
    source.saved.set(uuid(9), { project: film(9, '后点的'), revision: 1 });
    const page = await rig(source);
    let release = () => undefined as void;
    const held = new Promise<void>(resolve => (release = resolve));
    source.calls.filmProject.mockImplementationOnce(async id => {
      await held;
      return source.saved.get(id) ?? null;
    });
    page.button('打开 先点的').click();
    page.button('打开 后点的').click();
    await page.settle();
    release();
    await page.settle();
    expect(page.texts()).toEqual(['后点的']);
    await page.change(page.shots()[0].querySelector('textarea')!, '改的是后点的');
    await page.save();
    expect(source.saved.get(uuid(8))!.project.shots[0].text).toBe('先点的');
    expect(source.saved.get(uuid(9))!.project.shots[0].text).toBe('改的是后点的');
  });

  it('打开还没读完就去新建，不会被读完的那个换掉', async () => {
    const source = fakeStore(2);
    source.saved.set(uuid(8), { project: film(8, '先点的'), revision: 1 });
    const page = await rig(source);
    let release = () => undefined as void;
    const held = new Promise<void>(resolve => (release = resolve));
    source.calls.filmProject.mockImplementationOnce(async id => {
      await held;
      return source.saved.get(id) ?? null;
    });
    page.button('打开 先点的').click();
    await page.press('新建成片');
    release();
    await page.settle();
    await page.press('选择 图片 1');
    await page.press('用 1 张图片新建');
    expect(page.texts()).toEqual(['']);
    expect(source.saved.size).toBe(2);
  });

  describe('配音', () => {
    beforeEach(() => {
      const locks = { request: async (_name: string, _options: object, work: () => Promise<unknown>) => work() };
      Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(speechCatalog(speech)));
      vi.spyOn(window, 'confirm').mockReturnValue(true);
    });
    afterEach(() => Reflect.deleteProperty(navigator, 'locks'));
    const seconds = (shot: HTMLElement) => shot.querySelector<HTMLInputElement>('input[type=number]');

    it('没有登录时说明要登录，照常编辑，不访问平台', async () => {
      const source = fakeStore(2);
      source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
      const page = await rig(source);
      await page.press('打开 甲');
      expect(page.element.textContent).toContain('登录平台账号后才能生成配音');
      expect(page.element.querySelector('#film-voice-generate')).toBeNull();
      expect(seconds(page.shots()[0])).not.toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('生成以后写进工程，时长跟着配音；改了文案可以改回，重新打开还在', async () => {
      const platform = fakePlatform();
      const source = fakeStore(2);
      source.saved.set(uuid(9), { project: film(9, '第一句话', '乙'), revision: 1 });
      const page = await rig(source, true);
      await page.press('打开 第一句话');
      await page.press('生成配音（2 段，共 4 积分）');
      await page.settle();
      expect(platform.submitted()).toEqual(['第一句话', '乙']);
      expect(page.shots()[0].textContent).toContain('已有配音');
      expect(page.shots()[0].textContent).toContain('时长跟着配音走');
      expect(page.shots()[0].textContent).toContain('0.9 秒');
      expect(seconds(page.shots()[0])).toBeNull();

      await page.change(page.shots()[1].querySelector('textarea')!, '改过的乙');
      expect(page.shots()[0].textContent).toContain('已有配音');
      expect(page.shots()[1].textContent).toContain('配音以后改过文案');
      expect(page.button('生成配音（1 段，共 2 积分）')).toBeTruthy();
      await page.press('改回第 2 个镜头的文案');
      expect(page.texts()).toEqual(['第一句话', '乙']);
      expect(document.activeElement).toBe(page.shots()[1].querySelector('textarea'));
      expect(page.element.textContent).toContain('配音都做好了');
      await page.save();
      page.fixture.destroy();

      const again = await rig(source, true);
      await again.press('打开 第一句话');
      expect(again.element.textContent).toContain('配音都做好了');
      expect(platform.calls).toHaveLength(2);
    });

    it('不使用配音时按手动时长，已有的配音留着，也不访问平台', async () => {
      const platform = fakePlatform();
      const source = fakeStore(1);
      source.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
      const page = await rig(source, true);
      await page.press('打开 甲');
      await page.press('生成配音（1 段，共 2 积分）');
      const toggle = page.element.querySelector<HTMLInputElement>('#film-narration')!;
      toggle.click();
      await page.settle();
      expect(seconds(page.shots()[0])?.value).toBe('3');
      expect(page.element.querySelector('app-film-voice-panel')).toBeNull();
      await page.save();
      expect(source.saved.get(uuid(9))!.project).toMatchObject({
        narration: false,
        shots: [{ voice: { text: '甲' } }]
      });
      page.fixture.destroy();
      vi.mocked(fetch).mockClear();

      const again = await rig(source, true);
      await again.press('打开 甲');
      expect(fetch).not.toHaveBeenCalled();
      expect(platform.calls).toHaveLength(1);
    });

    it('工程和别的窗口冲突、存不进去时，不提交配音，说明先处理', async () => {
      const platform = fakePlatform();
      const source = fakeStore(1);
      source.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
      const page = await rig(source, true);
      await page.press('打开 甲');
      source.saved.set(uuid(9), { project: film(9, '别的窗口写的'), revision: 2 });
      await page.press('生成配音（1 段，共 2 积分）');
      await page.settle();
      expect(platform.calls).toEqual([]);
      expect(page.element.textContent).toContain('成片工程还没有保存，请先处理冲突');
      expect(page.element.textContent).toContain('另一个窗口改过');
    });

    it('一段被拒：镜头上说明原因，只再试这一段', async () => {
      const platform = fakePlatform();
      platform.answer('乙', async accept => {
        await accept();
        throw new ProviderFailure('平台拒绝本次媒体任务，预占积分将释放。', true);
      });
      const source = fakeStore(2);
      source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
      const page = await rig(source, true);
      await page.press('打开 甲');
      await page.press('生成配音（2 段，共 4 积分）');
      await page.settle();
      expect(page.shots()[1].textContent).toContain('没有生成：平台拒绝');
      platform.answer('乙', accept => accept());
      await page.press('再试一次，第 2 个镜头');
      await page.settle();
      expect(platform.submitted()).toEqual(['甲', '乙', '乙']);
      expect(page.element.textContent).toContain('配音都做好了');
    });

    it('没能确认结果：保持待核查，核对以后说明怎么重做', async () => {
      const platform = fakePlatform();
      platform.answer('甲', async accept => {
        await accept();
        throw new ProviderFailure('平台没有拿到确定媒体结果，本次不扣积分。');
      });
      const source = fakeStore(1);
      source.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
      const page = await rig(source, true);
      await page.press('打开 甲');
      await page.press('生成配音（1 段，共 2 积分）');
      expect(page.shots()[0].textContent).toContain('不会自动重做');
      expect(page.element.querySelector('#film-voice-generate')).toBeNull();
      await page.press('记录已核查第 1 个镜头的配音');
      // 按钮没有了，要说清为什么、怎么办
      expect(page.shots()[0].textContent).toContain('为了不重复扣积分，同样的文案不会再提交');
      expect(page.shots()[0].textContent).toContain('改一下文案就能重新配音');
      expect(page.element.querySelector('app-film-voice-panel')!.textContent).toContain('请看下面各个镜头');
      expect(platform.calls).toHaveLength(1);
      await page.change(page.shots()[0].querySelector('textarea')!, '甲。');
      expect(page.button('生成配音（1 段，共 2 积分）').disabled).toBe(false);
    });
  });
});
