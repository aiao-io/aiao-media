import { createFilmProject, createFilmShot, type FilmProject } from '@aiao-media/domain/film';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalMediaError } from '../../local-data/local-media-error';
import { ProviderFailure } from '../local-provider';
import { freeLocks } from '../media-generation/queued-locks.fixture';
import type { ProductClient } from '../product-client';
import { WorkVisibleDirective } from '../work-visible.directive';
import * as encoding from './film-encoding';
import { clip, fakeAudio, fakePlatform, fakeStore, speech, speechCatalog, stubCanvas, uuid } from './film-fixture';
import * as format from './film-format';
import { FilmPage } from './film-page';

const film = (id: number, ...texts: string[]): FilmProject =>
  createFilmProject(
    uuid(id),
    texts.map((text, n) => ({ ...createFilmShot(uuid(id * 100 + n + 1), uuid(100 + n)), text }))
  );

/** 没有选过时用的第一个声音。 */
const firstSpeaker = {
  providerInstanceId: speech.providerInstanceId,
  modelId: speech.modelId,
  language: 'zh-CN',
  voiceId: 'alloy',
  speed: 1
};

describe('成片工程页面', () => {
  beforeEach(() => {
    stubCanvas();
    vi.spyOn(WorkVisibleDirective.prototype, 'ngAfterViewInit').mockImplementation(() => undefined);
    // 顺序固定的新标识，从 1 开始
    let next = 0;
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => uuid(++next) as ReturnType<Crypto['randomUUID']>);
    HTMLImageElement.prototype.decode = async () => undefined;
    vi.spyOn(format, 'filmEncoderGaps').mockResolvedValue([]);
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
    expect(confirm.mock.calls[1][0]).toContain('图片和声音仍留在本机');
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

  it('说明工程不同步、不在备份里', async () => {
    const page = await rig(fakeStore(1));
    expect(page.element.textContent).toContain('不会同步');
    expect(page.element.textContent).toContain('不在本机备份里');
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

  describe('导出', () => {
    /** 编码的替身：由用例决定什么时候做完。 */
    function fakeEncoding() {
      const runs: { ratio(value: number): void; finish(): void; fail(error: Error): void }[] = [];
      vi.spyOn(encoding, 'runFilmEncoding').mockImplementation(
        ({ progress, signal }) =>
          new Promise<void>((resolve, reject) => {
            runs.push({ ratio: progress, finish: resolve, fail: reject });
            signal.addEventListener('abort', () => reject(signal.reason));
          })
      );
      return runs;
    }
    async function openFilm(source = fakeStore(2)) {
      const project = { ...film(9, '甲', '乙'), narration: false };
      source.saved.set(project.id, { project, revision: 1 });
      const page = await rig(source);
      await page.press('打开 甲');
      return { ...page, source };
    }

    it('显示进度，做完可以下载或去图库看；导出时照常编辑', async () => {
      const runs = fakeEncoding();
      const page = await openFilm();
      await page.press('导出视频');
      expect(page.element.textContent).toContain('正在检查这台设备');
      expect(page.element.textContent).toContain('请让这个页面一直留在屏幕上');
      runs[0].ratio(0.426);
      await page.settle();
      expect(page.element.querySelector('progress')!.value).toBeCloseTo(0.426);
      expect(page.element.textContent).toContain('42%');
      await page.change(page.shots()[0].querySelector('textarea')!, '改过了');
      runs[0].finish();
      await page.settle();
      expect(page.source.films.map(item => item.title)).toEqual(['甲']);
      expect(page.element.textContent).toContain('「甲」已导出');
      const opened = vi.fn();
      page.component.openLibrary.subscribe(opened);
      await page.press('去图库看');
      expect(opened).toHaveBeenCalledOnce();
      // 还可以再导出一条
      expect(page.button('导出视频').disabled).toBe(false);
    });

    it('取消以后说明没有留下文件，焦点回到导出按钮', async () => {
      fakeEncoding();
      const page = await openFilm();
      await page.press('导出视频');
      page.button('取消导出').focus();
      await page.press('取消导出');
      expect(page.element.textContent).toContain('已取消导出');
      expect(page.source.films).toEqual([]);
      expect(document.activeElement).toBe(page.button('导出视频'));
    });

    it('回到全部成片还看得到进度，可以取消', async () => {
      const runs = fakeEncoding();
      const page = await openFilm();
      await page.press('导出视频');
      runs[0].ratio(0.1);
      await page.press('返回全部成片');
      expect(page.element.textContent).toContain('10%');
      runs[0].finish();
      await page.settle();
      expect(page.element.textContent).toContain('「甲」已导出');
    });

    it('导出时关页或刷新，浏览器会先问；没在导出时不问', async () => {
      const runs = fakeEncoding();
      const page = await openFilm();
      expect(asksFirst()).toBe(false);
      await page.press('导出视频');
      expect([asksFirst(), page.component.exporting()]).toEqual([true, true]);
      await expect(page.component.leave()).rejects.toThrow('正在导出视频');
      runs[0].finish();
      await page.settle();
      expect([asksFirst(), page.component.exporting()]).toEqual([false, false]);
      await expect(page.component.leave()).resolves.toBeUndefined();
    });

    /** 关页时浏览器会不会先问。 */
    const asksFirst = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    it.each(['添加镜头', '更换第 1 个镜头的图片', '选择音乐'])(
      '导出时打开「%s」：进度、取消和关页前的提醒都还在，做完也看得到',
      async name => {
        const runs = fakeEncoding();
        const page = await openFilm();
        await page.press('导出视频');
        runs[0].ratio(0.3);
        await page.press(name);
        expect(page.element.textContent).toContain('30%');
        expect(page.button('取消导出')).toBeTruthy();
        expect(asksFirst()).toBe(true);
        runs[0].finish();
        await page.settle();
        expect(page.element.textContent).toContain('「甲」已导出');
        expect(asksFirst()).toBe(false);
      }
    );

    it('说清是哪一部：换到别的工程，进度和失败都不会看成这一部的', async () => {
      const runs = fakeEncoding();
      const source = fakeStore(2);
      source.saved.set(uuid(8), { project: { ...film(8, '丙'), narration: false }, revision: 1 });
      const page = await openFilm(source);
      const panel = () => page.element.querySelector('app-film-export-panel')!.textContent!;
      await page.press('导出视频');
      runs[0].ratio(0.2);
      await page.press('返回全部成片');
      await page.press('打开 丙');
      expect(panel()).toContain('正在导出「甲」');
      runs[0].fail(new Error('encoder crashed'));
      await page.settle();
      expect(panel()).toMatch(/「甲」没有导出成功.*encoder crashed/);
    });

    it('打开着的工程用的图片在别处删了：说清是哪个镜头，也不能再点导出', async () => {
      const runs = fakeEncoding();
      const page = await openFilm();
      page.source.works.next(page.source.works.value.slice(0, 1));
      await page.press('导出视频');
      expect(runs).toHaveLength(0);
      expect(page.element.textContent).toContain('「甲」没有导出成功：镜头「乙」的图片不在本机');
      expect(page.button('导出视频').disabled).toBe(true);
      expect(page.shots()[1].textContent).toContain('没有图片');
      expect(page.shots()[0].querySelector('img')).not.toBeNull();
    });

    it('上一条下载失败的提示不留给下一条', async () => {
      const runs = fakeEncoding();
      const page = await openFilm();
      const make = async () => {
        await page.press('导出视频');
        runs.at(-1)!.finish();
        await page.settle();
      };
      await make();
      page.source.calls.filmBlob.mockRejectedValueOnce(new LocalMediaError('corrupt', '这条成片的文件已经不在本机'));
      await page.press('下载视频');
      expect(page.element.textContent).toContain('文件已经不在本机');
      await make();
      expect(page.element.textContent).toContain('「甲」已导出');
      expect(page.element.textContent).not.toContain('文件已经不在本机');
    });

    it('导出结束告诉外层结果：做完、失败、取消都说；换了工作区就不说', async () => {
      const runs = fakeEncoding();
      const page = await openFilm();
      const ended = vi.fn();
      page.component.exportEnded.subscribe(ended);
      await page.press('导出视频');
      expect(ended).not.toHaveBeenCalled();
      runs[0].finish();
      await page.settle();
      await page.press('导出视频');
      runs[1].fail(new Error('encoder crashed'));
      await page.settle();
      await page.press('导出视频');
      page.component.cancelExport();
      await page.settle();
      expect(ended.mock.calls.flat()).toEqual([
        '「甲」已导出，存在图库里。',
        expect.stringMatching(/^「甲」没有导出成功/),
        '已取消导出「甲」，没有留下文件。'
      ]);
      await page.press('导出视频');
      page.fixture.componentRef.setInput('store', fakeStore(1).store);
      await page.settle();
      expect(ended).toHaveBeenCalledTimes(3);
    });

    describe('键盘焦点', () => {
      const region = (page: Awaited<ReturnType<typeof openFilm>>) =>
        page.element.querySelector('app-film-export-panel [role=status]');
      async function begin() {
        const runs = fakeEncoding();
        const page = await openFilm();
        page.button('导出视频').focus();
        await page.press('导出视频');
        return { runs, page };
      }

      it('开始以后到「取消导出」，做完以后到结果上', async () => {
        const { runs, page } = await begin();
        const status = region(page);
        expect(document.activeElement).toBe(page.button('取消导出'));
        runs[0].finish();
        await page.settle();
        expect(document.activeElement).toBe(status);
        // 读屏只播报已有区域里的变化，所以一直是同一个
        expect(region(page)).toBe(status);
        expect(status!.textContent).toContain('「甲」已导出');
      });

      it('取消以后还没停下时去写文案，不把焦点抢回来', async () => {
        const { page } = await begin();
        page.button('取消导出').click();
        const text = page.shots()[0].querySelector('textarea')!;
        text.focus();
        await page.settle();
        expect(region(page)!.textContent).toContain('已取消导出');
        expect(document.activeElement).toBe(text);
      });
    });

    it('缺素材、文案和配音对不上时不能导出，解决以后就可以', async () => {
      const page = await openFilm(fakeStore(1));
      expect(page.button('导出视频').disabled).toBe(true);
      expect(page.element.querySelector('#film-export-help')!.textContent).toContain('第 2 个镜头的图片不在本机');
      await page.press('删除第 2 个镜头');
      expect(page.button('导出视频').disabled).toBe(false);
    });

    it('浏览器缺少编码能力时，一进来就说明，也不能点导出', async () => {
      vi.mocked(format.filmEncoderGaps).mockResolvedValue(['audio']);
      const source = fakeStore(2);
      const project = { ...film(9, '甲', '乙'), narration: false };
      source.saved.set(project.id, { project, revision: 1 });
      const page = await rig(source);
      expect(page.element.textContent).toContain('缺少声音编码（AAC）');
      expect(page.element.textContent).toContain('工程搬不到别的浏览器');
      await page.press('打开 甲');
      expect(page.button('导出视频').disabled).toBe(true);
      expect(page.element.querySelector('#film-export-help')!.textContent).toContain('缺少声音编码（AAC）');
    });

    it('换了工作区就停下，不在另一个工作区里显示', async () => {
      fakeEncoding();
      const page = await openFilm();
      await page.press('导出视频');
      page.fixture.componentRef.setInput('store', fakeStore(1).store);
      await page.settle();
      expect(page.source.films).toEqual([]);
      expect(page.element.querySelector('progress')).toBeNull();
      expect(page.element.textContent).not.toContain('已取消导出');
    });
  });

  describe('背景音乐', () => {
    const songs = [clip(301, '念过的一句', false, 3), clip(302, '轻快的钢琴', true, 95.4)];
    async function openFilm(patch: Partial<FilmProject> = {}, audio = songs) {
      const source = fakeStore(1);
      source.audio.next(audio);
      source.saved.set(uuid(9), { project: { ...film(9, '甲'), ...patch }, revision: 1 });
      const page = await rig(source);
      await page.press('打开 甲');
      const panel = () => page.element.querySelector('app-film-music-panel')!.textContent!;
      return { ...page, source, panel };
    }
    /** 让浏览器放得出声音。 */
    function playable() {
      const audio = fakeAudio();
      vi.stubGlobal('AudioContext', function () {
        return audio.create();
      });
      return audio;
    }
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('先列音乐再列配音，试听以后选用，重新打开还在；可以换也可以不用', async () => {
      const page = await openFilm();
      expect(page.panel()).toContain('没有背景音乐');
      await page.press('选择音乐');
      const names = [...page.element.querySelectorAll('.music-list strong')].map(item => item.textContent);
      expect(names).toEqual(['轻快的钢琴', '念过的一句']);
      expect(page.element.querySelector('.music-list')!.textContent).toContain('音乐 · 95.4 秒');
      await page.press('试听 轻快的钢琴');
      expect(page.element.querySelector('audio')!.getAttribute('src')).toBe(`blob:${uuid(302)}`);
      await page.press('试听 念过的一句');
      expect(page.element.querySelectorAll('audio')).toHaveLength(1);
      expect(page.source.calls.release).toHaveBeenCalledWith(`blob:${uuid(302)}`);
      await page.press('用 轻快的钢琴');
      expect(page.source.calls.release).toHaveBeenCalledWith(`blob:${uuid(301)}`);
      expect(page.panel()).toContain('轻快的钢琴');
      expect(document.activeElement?.id).toBe('film-music-pick');
      await page.save();
      expect(page.source.saved.get(uuid(9))!.project.music).toEqual({ jobId: uuid(302) });
      page.fixture.destroy();

      const again = await rig(page.source);
      await again.press('打开 甲');
      expect(again.element.querySelector('app-film-music-panel')!.textContent).toContain('轻快的钢琴');
      await again.press('换一段音乐');
      await again.press('取消');
      expect(again.element.querySelector('app-film-music-panel')!.textContent).toContain('轻快的钢琴');
      await again.press('不用音乐');
      await again.save();
      expect(page.source.saved.get(uuid(9))!.project.music).toBeNull();
      expect(document.activeElement?.id).toBe('film-music-pick');
    });

    it('音乐已经不在本机时说明，可以换掉或不用', async () => {
      const page = await openFilm({ music: { jobId: uuid(302) } });
      expect(page.panel()).not.toContain('不在本机');
      page.source.audio.next([songs[0]]);
      await page.settle();
      expect(page.panel()).toContain('这段音乐已经不在本机');
      await page.press('不用音乐');
      expect(page.panel()).toContain('没有背景音乐');
    });

    it('本机没有音频时说明去哪里做；读不出来的不列', async () => {
      const page = await openFilm({}, [{ ...songs[1], status: 'broken', result: null } as (typeof songs)[number]]);
      const music = vi.fn();
      page.component.openMusic.subscribe(music);
      await page.press('选择音乐');
      expect(page.element.textContent).toContain('本机还没有音频');
      await page.press('去生成音乐');
      expect(music).toHaveBeenCalledOnce();
    });

    it('试听时离开这一页就停；回来还在选，刚生成的也在里面', async () => {
      const page = await openFilm();
      await page.press('选择音乐');
      await page.press('试听 轻快的钢琴');
      page.fixture.componentRef.setInput('active', false);
      await page.settle();
      expect(page.element.querySelector('audio')).toBeNull();
      expect(page.source.calls.release).toHaveBeenCalledWith(`blob:${uuid(302)}`);
      page.source.audio.next([...songs, clip(303, '新做的鼓点', true, 20)]);
      page.fixture.componentRef.setInput('active', true);
      await page.settle();
      expect(page.element.querySelector('.music-list')!.textContent).toContain('新做的鼓点');
    });

    it('一页放不下时翻页', async () => {
      const many = Array.from({ length: 25 }, (_, n) => clip(400 + n, `曲子 ${n + 1}`, true, 10));
      const page = await openFilm({}, many);
      await page.press('选择音乐');
      expect(page.element.querySelectorAll('.music-list li')).toHaveLength(24);
      await page.press('下一页');
      expect([...page.element.querySelectorAll('.music-list strong')].map(item => item.textContent)).toEqual([
        '曲子 25'
      ]);
      expect(page.button('下一页').disabled).toBe(true);
    });

    it('试听没读完就点了别的，不放旧的，也不留下', async () => {
      const page = await openFilm();
      await page.press('选择音乐');
      let release = () => undefined as void;
      const held = new Promise<void>(resolve => (release = resolve));
      page.source.calls.previewAsset.mockImplementationOnce(async (_kind, jobId) => {
        await held;
        return `blob:${jobId}`;
      });
      await page.press('试听 轻快的钢琴');
      await page.press('试听 念过的一句');
      release();
      await page.settle();
      expect(page.element.querySelector('audio')!.getAttribute('src')).toBe(`blob:${uuid(301)}`);
      expect(page.source.calls.release).toHaveBeenCalledWith(`blob:${uuid(302)}`);
    });

    it('预览带着音乐放；离开这一页就停下，并放掉读好的声音', async () => {
      const audio = playable();
      const page = await openFilm({ music: { jobId: uuid(302) } });
      await page.press('播放');
      await vi.waitFor(() => expect(audio.sources).toHaveLength(1));
      expect(audio.sources[0].loop).toBe(true);
      page.fixture.componentRef.setInput('active', false);
      await page.settle();
      expect(audio.sources[0].stopped).toBe(true);
      expect(audio.contexts[0].close).toHaveBeenCalledOnce();
    });

    it('声音读不出来的提示只说这部成片现在要用的，不留到别处', async () => {
      playable();
      const page = await openFilm({ music: { jobId: uuid(302) } }, [songs[0]]);
      page.source.saved.set(uuid(8), { project: film(8, '没有声音的'), revision: 1 });
      const warning = () => page.element.querySelector('.film-sound-problem')?.textContent ?? '';
      await page.press('播放');
      expect(warning()).toContain('有 1 段声音读不出来');
      await page.press('不用音乐');
      expect(warning()).toBe('');
      await page.press('暂停');
      await page.press('返回全部成片');
      await page.press('打开 没有声音的');
      expect(warning()).toBe('');
      await page.press('播放');
      expect(warning()).toBe('');
    });

    it('点了试听，焦点到播放器上', async () => {
      const page = await openFilm();
      await page.press('选择音乐');
      page.button('试听 轻快的钢琴').focus();
      await page.press('试听 轻快的钢琴');
      const player = page.element.querySelector('audio');
      expect(player).not.toBeNull();
      expect(document.activeElement).toBe(player);
    });

    it('试听还没读完，焦点已经去了别处，就不抢过来', async () => {
      const page = await openFilm();
      await page.press('选择音乐');
      let release = () => undefined as void;
      const held = new Promise<void>(resolve => (release = resolve));
      page.source.calls.previewAsset.mockImplementationOnce(async (_kind, jobId) => {
        await held;
        return `blob:${jobId}`;
      });
      await page.press('试听 轻快的钢琴');
      page.button('取消').focus();
      release();
      await page.settle();
      expect(page.element.querySelector('audio')).not.toBeNull();
      expect(document.activeElement).toBe(page.button('取消'));
    });

    it('连点两下同一段的试听，多读的那一份也放掉', async () => {
      const page = await openFilm();
      await page.press('选择音乐');
      let made = 0;
      const urls: ((url: string) => void)[] = [];
      page.source.calls.previewAsset.mockImplementation(() => new Promise<string>(resolve => urls.push(resolve)));
      const listen = page.button('试听 轻快的钢琴');
      listen.click();
      listen.click();
      for (const resolve of urls) resolve(`blob:copy-${++made}`);
      await page.settle();
      await page.press('取消');
      expect(made).toBe(2);
      expect(
        page.source.calls.release.mock.calls
          .flat()
          .filter(url => String(url).includes('copy'))
          .sort()
      ).toEqual(['blob:copy-1', 'blob:copy-2']);
    });
  });

  describe('配音', () => {
    beforeEach(() => {
      freeLocks();
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(speechCatalog(speech)));
      vi.spyOn(window, 'confirm').mockReturnValue(true);
    });
    afterEach(() => Reflect.deleteProperty(navigator, 'locks'));
    /** 停住平台的这一句，`release` 以后才有结果。 */
    function hold(platform: ReturnType<typeof fakePlatform>, text: string) {
      let release = () => undefined as void;
      const held = new Promise<void>(resolve => (release = resolve));
      platform.answer(text, async accept => {
        await accept();
        await held;
      });
      return () => release();
    }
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
      await page.change(page.shots()[0].querySelector('textarea')!, '这里写的');
      source.saved.set(uuid(9), { project: film(9, '别的窗口写的'), revision: 2 });
      await page.press('生成配音（1 段，共 2 积分）');
      await page.settle();
      expect(platform.calls).toEqual([]);
      expect(page.element.textContent).toContain('成片工程还没有保存，请先处理冲突');
      expect(page.element.textContent).toContain('另一个窗口改过');
      expect(page.texts()).toEqual(['这里写的']);
    });

    describe('别的窗口存过新的，这边没有改过', () => {
      const speaker = firstSpeaker;
      /** 打开以后，别的窗口把工程存成 `latest`；空的就是删掉。 */
      async function outdated(opened: FilmProject, latest: FilmProject | null) {
        const platform = fakePlatform();
        const source = fakeStore(2);
        source.saved.set(uuid(9), { project: opened, revision: 1 });
        const page = await rig(source, true);
        await page.press('打开 甲');
        if (latest) source.saved.set(uuid(9), { project: latest, revision: 2 });
        else source.saved.delete(uuid(9));
        return { platform, source, page };
      }

      it.each([
        ['还没有选过声音', null],
        ['已经选过声音', speaker]
      ])('改过文案，工程%s：换成最新的，请用户看过再点，不直接扣积分', async (_name, chosen) => {
        const { platform, page } = await outdated(
          { ...film(9, '甲'), speaker: chosen },
          { ...film(9, '别的窗口写的'), speaker: chosen }
        );
        await page.press('生成配音（1 段，共 2 积分）');
        expect(window.confirm).not.toHaveBeenCalled();
        expect(page.texts()).toEqual(['别的窗口写的']);
        expect(page.component.status()).toBe('saved');
        expect(page.element.textContent).toContain('请看过最新的内容，再点一次');
        await page.press('生成配音（1 段，共 2 积分）');
        expect(platform.submitted()).toEqual(['别的窗口写的']);
      });

      it('换了声音并且已经生成：换成最新的，不按旧声音再买一次', async () => {
        const platform = fakePlatform();
        const source = fakeStore(2);
        source.saved.set(uuid(9), { project: { ...film(9, '甲', '乙'), speaker }, revision: 1 });
        const a = await rig(source, true);
        const b = await rig(source, true);
        await a.press('打开 甲');
        await b.press('打开 甲');
        await b.change(b.element.querySelector<HTMLSelectElement>('#film-voice-id')!, 'onyx');
        await b.press('生成配音（2 段，共 4 积分）');
        await b.settle();
        await b.save();
        vi.mocked(window.confirm).mockClear();
        await a.press('生成配音（2 段，共 4 积分）');
        expect(window.confirm).not.toHaveBeenCalled();
        expect(platform.submitted()).toEqual(['甲', '乙']);
        expect(a.element.querySelector<HTMLSelectElement>('#film-voice-id')!.value).toBe('onyx');
        expect(a.shots().every(shot => shot.textContent!.includes('已有配音'))).toBe(true);
      });

      it.each([
        ['还没有选过声音', null],
        ['已经选过声音', speaker]
      ])('改成不用配音，工程%s：不问价格，原因说在配音面板外面', async (_name, chosen) => {
        const { platform, page } = await outdated(
          { ...film(9, '甲'), speaker: chosen },
          { ...film(9, '甲'), speaker: chosen, narration: false }
        );
        await page.press('生成配音（1 段，共 2 积分）');
        expect(window.confirm).not.toHaveBeenCalled();
        expect(platform.submitted()).toEqual([]);
        expect(page.element.querySelector('app-film-voice-panel')).toBeNull();
        expect(page.element.querySelector('[role=alert]')!.textContent).toContain('工程已经改成不用配音');
        // 自己再打开配音，或者回到列表，就不用再说了
        page.element.querySelector<HTMLInputElement>('#film-narration')!.click();
        await page.settle();
        expect(page.element.textContent).not.toContain('工程已经改成不用配音');
      });

      it.each([
        [
          '换了声音',
          { speaker: { ...speaker, voiceId: 'onyx' } },
          '工程的声音已经换过。还有 2 段没有生成，也没有扣积分。'
        ],
        [
          '改过文案',
          film(9, '新甲', '新乙'),
          '有 2 段的文案已经改过或删掉，没有生成，也没有扣积分。请看过最新的内容，再点一次。'
        ],
        ['只剩一个镜头', { shots: film(9, '甲').shots }, '有 1 段的文案已经改过或删掉，没有生成，也没有扣积分。'],
        ['改成不用配音', { narration: false }, '工程已经改成不用配音。还有 2 段没有生成，也没有扣积分。'],
        ['删掉了工程', null, '成片工程还没有保存，请先处理冲突']
      ])('问要不要花积分的时候，那边%s：按旧内容的一段都不提交，说明原因', async (name, change, reason) => {
        const platform = fakePlatform();
        const source = fakeStore(2);
        const opened = { ...film(9, '甲', '乙'), speaker };
        source.saved.set(uuid(9), { project: opened, revision: 1 });
        const page = await rig(source, true);
        await page.press('打开 甲');
        vi.mocked(window.confirm).mockImplementation(() => {
          if (change) source.saved.set(uuid(9), { project: { ...opened, ...change, speaker, ...change }, revision: 2 });
          else source.saved.delete(uuid(9));
          return true;
        });
        page.button('生成配音（2 段，共 4 积分）').focus();
        await page.press('生成配音（2 段，共 4 积分）');
        await page.settle();
        expect(window.confirm).toHaveBeenCalledOnce();
        expect(platform.submitted()).toEqual(name === '只剩一个镜头' ? ['甲'] : []);
        expect(page.element.textContent).toContain(reason);
        // 剩下的都做好了，就不用再点
        if (name === '只剩一个镜头') expect(page.element.textContent).not.toContain('再点一次');
        // 配音面板收起来以后，焦点不掉到页面开头
        if (name === '改成不用配音') expect(document.activeElement?.id).toBe('film-narration');
        else expect(document.activeElement).not.toBe(document.body);
      });

      it('那边已经把配音都做好了：这边再点生成，说清没有扣积分', async () => {
        const platform = fakePlatform();
        const source = fakeStore(2);
        source.saved.set(uuid(9), { project: { ...film(9, '甲', '乙'), speaker }, revision: 1 });
        const a = await rig(source, true);
        const b = await rig(source, true);
        await a.press('打开 甲');
        await b.press('打开 甲');
        await b.press('生成配音（2 段，共 4 积分）');
        await b.settle();
        await b.save();
        vi.mocked(window.confirm).mockClear();
        await a.press('生成配音（2 段，共 4 积分）');
        await a.settle();
        expect(window.confirm).not.toHaveBeenCalled();
        expect(platform.submitted()).toEqual(['甲', '乙']);
        expect(a.element.textContent).toContain('已经用上以前生成的配音，没有扣积分。');
      });

      it('那边只做好了这一段：这边点「只配这一段」，也说清没有扣积分', async () => {
        const platform = fakePlatform();
        const source = fakeStore(2);
        source.saved.set(uuid(9), { project: { ...film(9, '甲', '乙'), speaker }, revision: 1 });
        const a = await rig(source, true);
        const b = await rig(source, true);
        await a.press('打开 甲');
        await b.press('打开 甲');
        await b.press('只配这一段，第 2 个镜头');
        await b.settle();
        await b.save();
        await a.press('只配这一段，第 2 个镜头');
        await a.settle();
        expect(platform.submitted()).toEqual(['乙']);
        expect(a.element.textContent).toContain('已经用上以前生成的配音，没有扣积分。');
        expect(a.button('生成配音（1 段，共 2 积分）')).toBeTruthy();
      });

      it('别的镜头用上了以前的配音，点的这一段别处还在做：不说已经用上', async () => {
        const platform = fakePlatform();
        const release = hold(platform, '乙');
        const source = fakeStore(2);
        source.saved.set(uuid(9), { project: { ...film(9, '甲', '乙'), speaker }, revision: 1 });
        source.saved.set(uuid(8), { project: { ...film(8, '子', '甲', '乙'), speaker }, revision: 1 });
        const a = await rig(source, true);
        const b = await rig(source, true);
        await a.press('打开 甲');
        await b.press('打开 子');
        await b.press('生成配音（3 段，共 6 积分）');
        await a.press('只配这一段，第 2 个镜头');
        expect(a.shots()[0].textContent).toContain('已有配音');
        expect(a.element.textContent).toContain('别处已经提交过这些配音，这次没有再提交，也没有扣积分。');
        release();
        await b.settle();
        await a.settle();
        expect(platform.submitted()).toEqual(['子', '甲', '乙']);
        expect(a.shots()[1].textContent).toContain('已有配音');
      });

      it('那边正在生成同样的配音：这边再点生成，说清没有再提交，做完两边都有', async () => {
        const platform = fakePlatform();
        const release = hold(platform, '甲');
        const source = fakeStore(1);
        source.saved.set(uuid(9), { project: { ...film(9, '甲'), speaker }, revision: 1 });
        const a = await rig(source, true);
        const b = await rig(source, true);
        await a.press('打开 甲');
        await b.press('打开 甲');
        await b.press('生成配音（1 段，共 2 积分）');
        await a.press('生成配音（1 段，共 2 积分）');
        expect(a.element.textContent).toContain('别处已经提交过这些配音，这次没有再提交，也没有扣积分。');
        release();
        await b.settle();
        await a.settle();
        expect(platform.submitted()).toEqual(['甲']);
        expect(a.shots()[0].textContent).toContain('已有配音');
      });

      it('删掉了工程：不提交，留在这里由用户决定', async () => {
        const { platform, source, page } = await outdated({ ...film(9, '甲'), speaker }, null);
        await page.press('生成配音（1 段，共 2 积分）');
        expect(window.confirm).not.toHaveBeenCalled();
        expect(platform.submitted()).toEqual([]);
        expect(page.element.textContent).toContain('另一个窗口改过或删除了这个工程');
        expect(page.element.textContent).toContain('成片工程还没有保存，请先处理冲突');
        await page.press('保留这里的内容');
        expect(source.saved.get(uuid(9))!.project.shots[0].text).toBe('甲');
        await page.press('生成配音（1 段，共 2 积分）');
        expect(platform.submitted()).toEqual(['甲']);
      });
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

    const narration = (page: Awaited<ReturnType<typeof rig>>) =>
      page.element.querySelector<HTMLInputElement>('#film-narration')!;
    const status = (page: Awaited<ReturnType<typeof rig>>) =>
      page.element.querySelector('#film-voice-status')!.textContent!.trim();

    describe('两个页面打开同一个工程', () => {
      it('一边排着队，另一边先做好了剩下的：每段只扣一次，两边都不冲突', async () => {
        const platform = fakePlatform();
        const release = hold(platform, '甲');
        const source = fakeStore(3);
        source.saved.set(uuid(9), { project: film(9, '甲', '乙', '丙'), revision: 1 });
        const a = await rig(source, true);
        const b = await rig(source, true);
        await a.press('打开 甲');
        await b.press('打开 甲');
        await a.press('生成配音（3 段，共 6 积分）');
        await b.press('只配这一段，第 2 个镜头');
        await b.press('只配这一段，第 3 个镜头');
        await b.save();
        release();
        await a.settle();
        await a.save();
        await b.save();
        expect(platform.submitted()).toEqual(['甲', '乙', '丙']);
        expect([...platform.confirmed].sort()).toEqual(['丙', '乙', '甲']);
        expect([a.component.status(), b.component.status()]).toEqual(['saved', 'saved']);
        expect(status(a)).toBe('配音都做好了。');
        expect(source.saved.get(uuid(9))!.project.shots.every(shot => shot.voice)).toBe(true);
      });

      it('另一边只是打开看看：配音做好以后两边都有，都不提示冲突', async () => {
        const platform = fakePlatform();
        const release = hold(platform, '甲');
        const source = fakeStore(2);
        source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
        const a = await rig(source, true);
        await a.press('打开 甲');
        await a.press('生成配音（2 段，共 4 积分）');
        const b = await rig(source, true);
        await b.press('打开 甲');
        release();
        for (const page of [a, b, a, b]) {
          await page.settle();
          await page.save();
        }
        expect([a.component.status(), b.component.status()]).toEqual(['saved', 'saved']);
        expect(b.element.textContent).not.toContain('另一个窗口改过');
        expect(b.shots()[0].textContent).toContain('已有配音');
        expect(source.saved.get(uuid(9))!.project.shots.map(shot => shot.voice?.text)).toEqual(['甲', '乙']);
        expect(platform.submitted()).toEqual(['甲', '乙']);
        // 换成最新内容以后照常能改、能存
        await b.change(b.shots()[1].querySelector('textarea')!, '改过的乙');
        await b.save();
        expect([b.component.status(), source.saved.get(uuid(9))!.project.shots[1].text]).toEqual(['saved', '改过的乙']);
      });

      it('两边都改过文案：由用户决定，处理完才接着提交', async () => {
        const platform = fakePlatform();
        const release = hold(platform, '甲');
        const source = fakeStore(3);
        source.saved.set(uuid(9), { project: film(9, '甲', '乙', '丙'), revision: 1 });
        const a = await rig(source, true);
        await a.press('打开 甲');
        await a.press('生成配音（3 段，共 6 积分）');
        // 改的是排在后面的，下一段的文案没有变
        await a.change(a.shots()[2].querySelector('textarea')!, '这边改的丙');
        // 那边改在先
        source.saved.set(uuid(9), { project: film(9, '甲', '乙', '那边改的丙'), revision: 5 });
        release();
        await a.settle();
        expect(platform.submitted()).toEqual(['甲']);
        expect(a.component.status()).toBe('conflict');
        expect(a.element.textContent).toContain('成片工程还没有保存');
        expect(a.element.textContent).toContain('还有 2 段没有生成，也没有扣积分');
        expect(a.texts()).toEqual(['甲', '乙', '这边改的丙']);
        expect(source.saved.get(uuid(9))!.project.shots[2].text).toBe('那边改的丙');
      });

      it.each([
        ['换了声音', { speaker: { ...firstSpeaker, voiceId: 'onyx' } }, '工程的声音已经换过'],
        ['改成不用配音', { narration: false }, '工程已经改成不用配音']
      ])('另一边途中%s并且存好了：剩下的不再提交，看得到原因', async (_name, change, reason) => {
        const platform = fakePlatform();
        const release = hold(platform, '甲');
        const source = fakeStore(3);
        source.saved.set(uuid(9), { project: { ...film(9, '甲', '乙', '丙'), speaker: firstSpeaker }, revision: 1 });
        const a = await rig(source, true);
        await a.press('打开 甲');
        await a.press('生成配音（3 段，共 6 积分）');
        const { project, revision } = source.saved.get(uuid(9))!;
        source.saved.set(uuid(9), { project: { ...project, ...change }, revision: revision + 1 });
        const text = a.shots()[1].querySelector('textarea')!;
        text.focus();
        release();
        await a.settle();
        await a.save();
        expect(platform.submitted()).toEqual(['甲']);
        expect(a.component.status()).toBe('saved');
        // 正在写文案，焦点不抢过来
        expect(document.activeElement).toBe(text);
        const alert = a.element.querySelector('[role=alert]')!.textContent!;
        expect(alert).toContain(reason);
        expect(alert).toMatch(/还有 [23] 段没有生成，也没有扣积分/);
      });

      it('另一边途中改了后面的文案：旧的不提交，说清有几段没有生成', async () => {
        const platform = fakePlatform();
        const release = hold(platform, '甲');
        const source = fakeStore(3);
        source.saved.set(uuid(9), { project: { ...film(9, '甲', '乙', '丙'), speaker: firstSpeaker }, revision: 1 });
        const a = await rig(source, true);
        await a.press('打开 甲');
        await a.press('生成配音（3 段，共 6 积分）');
        const latest = { ...film(9, '甲', '新乙', '新丙'), speaker: firstSpeaker };
        source.saved.set(uuid(9), { project: latest, revision: 2 });
        release();
        await a.settle();
        await a.save();
        expect(platform.submitted()).toEqual(['甲']);
        expect(a.element.textContent).toContain('有 2 段的文案已经改过或删掉，没有生成，也没有扣积分。');
        expect(a.button('生成配音（2 段，共 4 积分）')).toBeTruthy();
      });

      describe('最后一段还在生成，另一边改了内容，这边重新打开', () => {
        /** 「甲」做好了，「乙」已经提交、还没有结果。 */
        async function reopened(change: Partial<FilmProject>) {
          const platform = fakePlatform();
          const release = hold(platform, '乙');
          const source = fakeStore(2);
          const project = { ...film(9, '甲', '乙'), speaker: firstSpeaker };
          source.saved.set(uuid(9), { project, revision: 1 });
          const page = await rig(source, true);
          await page.press('打开 甲');
          await page.press('生成配音（2 段，共 4 积分）');
          expect(platform.submitted()).toEqual(['甲', '乙']);
          await page.save();
          const latest = source.saved.get(uuid(9))!;
          source.saved.set(uuid(9), { project: { ...latest.project, ...change }, revision: latest.revision + 1 });
          await page.press('返回全部成片');
          await page.press(`打开 ${source.saved.get(uuid(9))!.project.shots[0].text}`);
          return { platform, page, release };
        }
        const speaker = { ...firstSpeaker, voiceId: 'onyx' };

        it('声音和文案都改了：两段都扣过积分，不说没有扣', async () => {
          const { platform, page, release } = await reopened({ speaker, shots: film(9, '新甲', '新乙').shots });
          release();
          await page.settle();
          expect([...platform.confirmed].sort()).toEqual(['乙', '甲']);
          expect(page.element.textContent).not.toContain('没有扣积分');
        });

        it('只改了声音，这时先停下：提交过的那一段不算没有扣积分', async () => {
          const { platform, page, release } = await reopened({ speaker });
          await page.press('先停下');
          expect(page.element.textContent).toContain('已停下。提交过的以后可以接着取回，不会重复扣积分。');
          expect(page.element.textContent).not.toContain('没有扣积分');
          release();
          await page.settle();
          expect(platform.submitted()).toEqual(['甲', '乙']);
        });
      });

      it('正在生成的那一段改了文案：已经扣过积分，不说没有生成', async () => {
        const platform = fakePlatform();
        const release = hold(platform, '甲');
        const source = fakeStore(1);
        source.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
        const page = await rig(source, true);
        await page.press('打开 甲');
        await page.press('生成配音（1 段，共 2 积分）');
        await page.change(page.shots()[0].querySelector('textarea')!, '改过的甲');
        release();
        await page.settle();
        expect(platform.submitted()).toEqual(['甲']);
        expect(page.element.textContent).not.toContain('没有扣积分');
      });

      it('这边在改画幅，另一边只是自动挂上配音：两样都留下，不提示冲突', async () => {
        const platform = fakePlatform();
        const release = hold(platform, '甲');
        const source = fakeStore(2);
        source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
        const a = await rig(source, true);
        const b = await rig(source, true);
        await a.press('打开 甲');
        await b.press('打开 甲');
        await a.press('生成配音（2 段，共 4 积分）');
        release();
        await a.settle();
        await a.save();
        await b.change(b.element.querySelector<HTMLSelectElement>('#film-frame')!, '9:16');
        await b.save();
        expect(b.component.status()).toBe('saved');
        const { project } = source.saved.get(uuid(9))!;
        expect([project.frame, project.shots.map(shot => shot.voice?.text)]).toEqual(['9:16', ['甲', '乙']]);
        expect(b.shots().every(shot => shot.textContent!.includes('已有配音'))).toBe(true);
        expect(platform.submitted()).toEqual(['甲', '乙']);
      });

      it('另一边换了声音，这边读取最新内容：剩下的不按旧声音买', async () => {
        const platform = fakePlatform();
        const release = hold(platform, '乙');
        const source = fakeStore(3);
        source.saved.set(uuid(9), { project: film(9, '甲', '乙', '丙'), revision: 1 });
        const a = await rig(source, true);
        await a.press('打开 甲');
        await a.press('生成配音（3 段，共 6 积分）');
        await a.save();
        const stored = source.saved.get(uuid(9))!;
        const speaker = { ...stored.project.speaker!, voiceId: 'onyx' };
        source.saved.set(uuid(9), { project: { ...stored.project, speaker }, revision: stored.revision + 1 });
        await a.change(a.shots()[2].querySelector('textarea')!, '丙。');
        await a.save();
        await a.press('读取最新内容');
        release();
        await a.settle();
        expect(platform.submitted()).toEqual(['甲', '乙']);
        expect(a.element.textContent).toContain('工程的声音已经换过');
        expect(a.element.textContent).toContain('还有 1 段没有生成，也没有扣积分');
      });
    });

    it('没取完又断了网：开关和声音照常能用，别的工程不受影响，可以停下', async () => {
      const platform = fakePlatform();
      const source = fakeStore(2);
      source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
      source.saved.set(uuid(8), { project: film(8, '子'), revision: 1 });
      platform.answer('甲', async accept => {
        await accept();
        throw new TypeError('Failed to fetch');
      });
      const first = await rig(source, true);
      await first.press('打开 甲');
      await first.press('只配这一段，第 1 个镜头');
      await first.save();
      first.fixture.destroy();
      // 一直没有网络
      hold(platform, '甲');

      const page = await rig(source, true);
      await page.press('打开 甲');
      expect(status(page)).toContain('正在取回以前提交的配音');
      expect(narration(page).disabled).toBe(false);
      expect(page.element.querySelector<HTMLSelectElement>('#film-voice-id')!.disabled).toBe(false);
      expect(page.button('生成配音（1 段，共 2 积分）').getAttribute('aria-disabled')).toBeNull();

      await page.press('返回全部成片');
      await page.press('打开 子');
      expect(status(page)).toBe('还有 1 段没有配音。');
      expect(narration(page).disabled).toBe(false);
      await page.press('返回全部成片');

      await page.press('打开 甲');
      page.button('先停下').focus();
      await page.press('先停下');
      expect(page.shots()[0].textContent).toContain('不会重复提交');
      expect(document.activeElement).toBe(page.element.querySelector('#film-voice-generate'));
      expect(page.button('接着取回没取完的配音')).toBeTruthy();

      // 不用配音了：不再等，时长改回手动
      await page.press('接着取回没取完的配音');
      narration(page).click();
      await page.settle();
      expect(page.component.voices()!.busy()).toBe(false);
      expect(seconds(page.shots()[0])?.value).toBe('3');
      platform.answer('甲', accept => accept());
      narration(page).click();
      await page.settle();
      expect(page.shots()[0].textContent).toContain('已有配音');
      expect(platform.submitted()).toEqual(['甲']);
    });

    it('生成时不能换声音、不能关掉配音；去看别的工程，那边不显示这边的进度和报错', async () => {
      const platform = fakePlatform();
      let fail = () => undefined as void;
      const held = new Promise<void>(resolve => (fail = resolve));
      platform.answer('甲', async accept => {
        await accept();
        await held;
        throw new ProviderFailure('平台没有拿到确定媒体结果，本次不扣积分。');
      });
      const source = fakeStore(3);
      source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
      source.saved.set(uuid(8), { project: film(8, '子', '丑', '寅'), revision: 1 });
      const page = await rig(source, true);
      await page.press('打开 甲');
      await page.press('生成配音（2 段，共 4 积分）');
      expect(status(page)).toContain('第 1 段，共 2 段');
      expect(narration(page).disabled).toBe(true);
      expect(page.element.querySelector<HTMLSelectElement>('#film-voice-id')!.disabled).toBe(true);

      await page.press('返回全部成片');
      await page.press('打开 子');
      expect(status(page)).toContain('另一个成片的配音还在生成');
      expect(narration(page).disabled).toBe(false);
      fail();
      await page.settle();
      expect(status(page)).toBe('还有 3 段没有配音。');
      expect(page.element.querySelector('app-film-voice-panel [role=alert]')).toBeNull();
      expect(platform.submitted()).toEqual(['甲']);
    });

    it('读价格的请求一直没有回应：可以先停下，开关和别的工程都恢复', async () => {
      const platform = fakePlatform();
      const source = fakeStore(2);
      source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
      const page = await rig(source, true);
      await page.press('打开 甲');
      vi.mocked(fetch).mockImplementation(() => new Promise(() => undefined));
      await page.press('生成配音（2 段，共 4 积分）');
      expect(status(page)).toContain('现在的价格');
      expect(narration(page).disabled).toBe(true);
      await page.press('先停下');
      expect(narration(page).disabled).toBe(false);
      expect(page.component.voices()!.busy()).toBe(false);
      expect(page.element.querySelector('app-film-voice-panel')!.textContent).toContain(
        '已停下，没有提交，也没有扣积分'
      );
      expect(window.confirm).not.toHaveBeenCalled();
      expect(platform.calls).toEqual([]);
    });

    it('别的成片正在生成：这边照样能记录核查', async () => {
      const platform = fakePlatform();
      platform.answer('子', async accept => {
        await accept();
        throw new ProviderFailure('平台没有拿到确定媒体结果，本次不扣积分。');
      });
      const release = hold(platform, '甲');
      const source = fakeStore(1);
      source.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
      source.saved.set(uuid(8), { project: film(8, '子'), revision: 1 });
      const page = await rig(source, true);
      await page.press('打开 子');
      await page.press('生成配音（1 段，共 2 积分）');
      await page.press('返回全部成片');
      await page.press('打开 甲');
      await page.press('生成配音（1 段，共 2 积分）');
      await page.press('返回全部成片');
      await page.press('打开 子');
      expect(status(page)).toContain('另一个成片的配音还在生成');
      const review = page.button('记录已核查第 1 个镜头的配音');
      expect(review.getAttribute('aria-disabled')).toBeNull();
      await page.press('记录已核查第 1 个镜头的配音');
      expect(page.shots()[0].textContent).toContain('已经核对过');
      release();
      await page.settle();
      await page.press('返回全部成片');
      await page.press('打开 甲');
      expect(page.shots()[0].textContent).toContain('已有配音');
      expect(platform.submitted()).toEqual(['子', '甲']);
    });

    it('别的成片刚做完、正在重新读本机记录时记下核查：不会又变回要核对', async () => {
      const platform = fakePlatform();
      platform.answer('子', async accept => {
        await accept();
        throw new ProviderFailure('平台没有拿到确定媒体结果，本次不扣积分。');
      });
      const release = hold(platform, '甲');
      const source = fakeStore(1);
      source.saved.set(uuid(9), { project: film(9, '甲'), revision: 1 });
      source.saved.set(uuid(8), { project: film(8, '子'), revision: 1 });
      const page = await rig(source, true);
      await page.press('打开 子');
      await page.press('生成配音（1 段，共 2 积分）');
      await page.press('返回全部成片');
      await page.press('打开 甲');
      await page.press('生成配音（1 段，共 2 积分）');
      await page.press('返回全部成片');
      await page.press('打开 子');
      let read = () => undefined as void;
      const reading = new Promise<void>(resolve => (read = resolve));
      source.calls.listAssets.mockClear().mockImplementation(async () => {
        await reading;
        return source.audio.value;
      });
      release();
      await page.settle();
      expect(source.calls.listAssets).toHaveBeenCalled();
      await page.press('记录已核查第 1 个镜头的配音');
      expect(page.shots()[0].textContent).toContain('已经核对过');
      read();
      await page.settle();
      expect(page.shots()[0].textContent).toContain('已经核对过');
    });

    describe('导出时拦下了换副本，等用户点「现在换过去」', () => {
      const reason = '请先点页面最上面的「现在换过去」，才能提交新的生成任务。';
      const wait = async (page: Awaited<ReturnType<typeof rig>>, waiting: boolean) => {
        page.fixture.componentRef.setInput('paused', waiting);
        page.fixture.componentRef.setInput('switchReason', waiting ? reason : '');
        await page.settle();
      };

      it('正在生成的停在这一段，说的是先换过去，不说正在核对；打开别的工程就不再提', async () => {
        const platform = fakePlatform();
        const release = hold(platform, '甲');
        const source = fakeStore(2);
        source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
        source.saved.set(uuid(8), { project: film(8, '子'), revision: 1 });
        const page = await rig(source, true);
        await page.press('打开 甲');
        await page.press('生成配音（2 段，共 4 积分）');
        await wait(page, true);
        release();
        await page.settle();
        expect(platform.submitted()).toEqual(['甲']);
        expect(status(page)).toBe(reason);
        const alert = () => page.element.querySelector('app-film-voice-panel [role=alert]')?.textContent?.trim();
        expect(alert()).toBe('还有 1 段没有生成，也没有扣积分。');
        expect(page.element.textContent).not.toContain('正在核对');
        // 不用换了：不再叫人点那个已经没有了的按钮
        await wait(page, false);
        expect(alert()).toBe('还有 1 段没有生成，也没有扣积分。');
        expect(page.element.textContent).not.toContain('现在换过去');
        await wait(page, true);
        await page.press('返回全部成片');
        await page.press('打开 子');
        expect([alert(), status(page)]).toEqual([undefined, reason]);
      });

      it.each([
        ['目录是空的', () => Response.json(speechCatalog())],
        ['平台还没有这个接口', () => new Response('Not Found', { status: 404 })]
      ])('平台没有开放配音（%s）：换过去也不能提交，不叫人先换；没取完的照样说明', async (_name, answer) => {
        const release = hold(fakePlatform(), '甲');
        const source = fakeStore(2);
        source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
        const page = await rig(source, true);
        await page.press('打开 甲');
        await page.press('生成配音（2 段，共 4 积分）');
        await page.press('先停下');
        release();
        await page.press('返回全部成片');
        vi.mocked(fetch).mockImplementation(async () => answer());
        await wait(page, true);
        await page.press('打开 甲');
        const closed = '平台还没有开放配音，请联系管理员。';
        expect(status(page)).toBe(closed);
        // 联合部署也给普通用户用，他们没有管理员可以联系
        page.fixture.componentRef.setInput('appSessionRequired', true);
        await page.settle();
        expect(status(page)).toBe('配音还没有开放，可以稍后再来看。');
        page.fixture.componentRef.setInput('appSessionRequired', false);
        await page.settle();
        expect(page.element.textContent).not.toContain('现在换过去');
        expect(page.element.textContent).toContain('提交过的配音先不取回，不用换了或者换回这一份以后会接着取');
        // 只是在核对时也一样
        page.fixture.componentRef.setInput('switchReason', '');
        await page.settle();
        expect(status(page)).toBe(closed);
      });

      it('打开工程照样用上本机已有的配音，但不去平台取没取完的；换过去或者不用换了再接着取', async () => {
        const platform = fakePlatform();
        const source = fakeStore(2);
        source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
        source.saved.set(uuid(8), { project: film(8, '子', '甲', '乙'), revision: 1 });
        const page = await rig(source, true);
        await page.press('打开 甲');
        await page.press('只配这一段，第 1 个镜头');
        const release = hold(platform, '乙');
        await page.press('生成配音（1 段，共 2 积分）');
        await page.press('先停下');
        release();
        await page.press('返回全部成片');
        // 只是在核对：核对完也许就换走了，先不动这一份
        page.fixture.componentRef.setInput('paused', true);
        await page.settle();
        const calls = platform.calls.length;
        await page.press('打开 子');
        expect(page.element.textContent).not.toContain('接着取回没取完的配音');
        expect(page.shots()[1].textContent).not.toContain('已有配音');
        await wait(page, true);
        expect(page.shots()[1].textContent).toContain('已有配音');
        expect(page.shots()[2].textContent).not.toContain('已有配音');
        expect(platform.calls).toHaveLength(calls);
        const later = '提交过的配音先不取回，不用换了或者换回这一份以后会接着取，不会重复扣积分。';
        expect(page.element.textContent).toContain(later);
        expect(page.element.textContent).not.toContain('接着取回没取完的配音');
        // 登录的账号另有一份时，账号也没有核对完：先说要做什么
        page.fixture.componentRef.setInput('accountNotice', '这个账号的本机副本还没有核对完');
        await page.settle();
        expect(status(page)).toBe(reason);
        page.fixture.componentRef.setInput('accountNotice', '');
        await wait(page, false);
        expect(page.shots()[2].textContent).toContain('已有配音');
        expect(page.element.textContent).not.toContain(later);
        expect(platform.submitted()).toEqual(['甲', '乙']);
      });
    });

    describe('键盘焦点', () => {
      async function script() {
        const platform = fakePlatform();
        const source = fakeStore(3);
        source.saved.set(uuid(9), { project: film(9, '甲', '乙', '丙'), revision: 1 });
        // 读写本机要等一会儿，中间会先重画一次
        const read = source.calls.collection.getMockImplementation()!;
        source.calls.collection.mockImplementation(async () => {
          await new Promise<void>(resolve => setTimeout(resolve));
          return read();
        });
        const page = await rig(source, true);
        await page.press('打开 甲');
        const activate = async (name: string) => {
          page.button(name).focus();
          await page.press(name);
          await page.settle();
        };
        return { platform, page, activate };
      }

      it('取消确认以后，还在原来的按钮上', async () => {
        const { page, activate } = await script();
        vi.mocked(window.confirm).mockReturnValue(false);
        await activate('生成配音（3 段，共 6 积分）');
        expect(document.activeElement).toBe(page.button('生成配音（3 段，共 6 积分）'));
        await activate('只配这一段，第 2 个镜头');
        expect(document.activeElement).toBe(page.button('只配这一段，第 2 个镜头'));
      });

      it('生成途中留在主按钮上，全部做好以后到说明上', async () => {
        const { platform, page, activate } = await script();
        const release = hold(platform, '丙');
        await activate('生成配音（3 段，共 6 积分）');
        const main = page.element.querySelector('#film-voice-generate')!;
        expect(document.activeElement).toBe(main);
        expect([main.getAttribute('aria-disabled'), main.textContent!.trim()]).toEqual(['true', '正在生成配音…']);
        await page.press('正在生成配音…');
        release();
        await page.settle();
        expect(document.activeElement).toBe(page.element.querySelector('#film-voice-status'));
        expect(status(page)).toBe('配音都做好了。');
        expect(platform.submitted()).toEqual(['甲', '乙', '丙']);
      });

      it('只配一段、记录已核查以后，到这个镜头的说明上', async () => {
        const { platform, page, activate } = await script();
        const line = (n: number) => page.shots()[n].querySelector('app-film-shot-voice p');
        await activate('只配这一段，第 1 个镜头');
        expect(line(0)!.textContent).toContain('已有配音');
        expect(document.activeElement).toBe(line(0));
        platform.answer('乙', async accept => {
          await accept();
          throw new ProviderFailure('平台没有拿到确定媒体结果，本次不扣积分。');
        });
        await activate('只配这一段，第 2 个镜头');
        expect(document.activeElement).toBe(line(1));
        await activate('记录已核查第 2 个镜头的配音');
        expect(line(1)!.textContent).toContain('已经核对过');
        expect(document.activeElement).toBe(line(1));
      });
    });

    it('一批做完，或者取回扣了积分，都让外层重新读可用积分', async () => {
      fakePlatform();
      const source = fakeStore(2);
      source.saved.set(uuid(9), { project: film(9, '甲', '乙'), revision: 1 });
      const page = await rig(source, true);
      const changed = vi.fn();
      page.component.creditsChanged.subscribe(changed);
      await page.press('打开 甲');
      expect(changed).not.toHaveBeenCalled();
      await page.press('生成配音（2 段，共 4 积分）');
      await page.settle();
      expect(changed).toHaveBeenCalledOnce();
    });
  });
});
