import { TestBed } from '@angular/core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { coverRatio } from './inspiration-feed';
import { LocalImageMvp } from './local-image-mvp';
import type { PromptTemplate } from './prompts/prompt-catalog';
import { PromptInput } from './prompts/prompt-input';
import { cacheFixtureCatalog, catalogBody, fixtureTemplates } from './template-catalog.fixture';

class Observer implements ResizeObserver {
  static instances: Observer[] = [];
  readonly observe = vi.fn<(target: Element) => void>();
  readonly unobserve = vi.fn<(target: Element) => void>();
  readonly disconnect = vi.fn<() => void>();

  constructor(private readonly callback: ResizeObserverCallback) {
    Observer.instances.push(this);
  }

  emit(width: number): void {
    this.callback([{ contentRect: { width } } as ResizeObserverEntry], this);
  }
}

const originalInert = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'inert');
const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'inert', { value: false, writable: true, configurable: true });
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    }
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false;
    }
  });
});
afterAll(() => {
  if (originalInert) Object.defineProperty(HTMLElement.prototype, 'inert', originalInert);
  else Reflect.deleteProperty(HTMLElement.prototype, 'inert');
  if (originalShowModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', originalShowModal);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  if (originalClose) Object.defineProperty(HTMLDialogElement.prototype, 'close', originalClose);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});
beforeEach(() => {
  Observer.instances = [];
  cacheFixtureCatalog();
  vi.stubGlobal('ResizeObserver', Observer);
  vi.spyOn(LocalImageMvp.prototype, 'ngOnInit').mockImplementation(() => undefined);
  vi.spyOn(PromptInput.prototype, 'ngAfterViewInit').mockImplementation(() => undefined);
  vi.stubGlobal('scrollTo', vi.fn());
  history.replaceState(null, '', '/');
});
afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** 打开首页并让瀑布流量到一个内容宽度（默认是 1440 宽窗口里的主区）。 */
function home(width = 1168) {
  const fixture = TestBed.createComponent(LocalImageMvp);
  const component = fixture.componentInstance;
  component.localStatus.set('ready');
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  const settle = () => fixture.detectChanges();
  const resize = (next: number) => {
    for (const observer of Observer.instances) observer.emit(next);
    settle();
  };
  resize(width);
  const cards = () => [...element.querySelectorAll<HTMLElement>('.feed-card')];
  const columns = () => [...element.querySelectorAll<HTMLElement>('.feed-column')];
  const label = (template: PromptTemplate) => `查看${template.title}`;
  const cardOf = (template: PromptTemplate) =>
    cards().find(card => card.querySelector('button')?.getAttribute('aria-label') === label(template))!;
  return { fixture, component, element, settle, resize, cards, columns, cardOf, label };
}

describe('发现灵感首页', () => {
  it('首页是图片和一行快捷输入：每个灵感一张封面卡，没有英雄区、创作助手和生成表单', () => {
    const r = home();
    expect(r.component.view()).toBe('discover');
    expect(r.cards()).toHaveLength(r.component.templates().length);
    for (const template of r.component.templates())
      expect(r.cardOf(template).querySelector('img')?.getAttribute('src')).toBe(template.image);
    for (const gone of [
      '.discovery-intro',
      '.inspiration-showcase',
      '.creative-assistant',
      '.studio-grid',
      '.composer',
      '.privacy-line',
      'app-prompt-input'
    ])
      expect(r.element.querySelector(gone), gone).toBeNull();
    expect(r.element.querySelector('main h1')?.textContent?.trim()).toBe('发现灵感');
    // 快捷输入在分类和搜索框上面
    const quick = r.element.querySelector('.feed-section app-quick-input')!;
    expect(
      quick.compareDocumentPosition(r.element.querySelector('.feed-toolbar')!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    for (const word of ['积分', '模型', '生成图片']) expect(quick.textContent).not.toContain(word);
  });

  it('在首页写一句按回车：带着文字打开创作页，回到首页时输入行是空的', async () => {
    const r = home();
    const input = () => r.element.querySelector<HTMLTextAreaElement>('app-quick-input textarea')!;
    input().value = '雨后的山谷';
    input().dispatchEvent(new Event('input'));
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(r.component.view()).toBe('studio'));
    expect(r.component.serialized().text).toBe('雨后的山谷');
    r.settle();
    r.component.navigate('discover');
    r.settle();
    await r.fixture.whenStable();
    expect(input().value).toBe('');
  });

  it('按主区宽度分列，前五个灵感各占一列排在第一排', () => {
    const r = home(1168);
    const first = r.component.templates().slice(0, 5);
    expect(r.columns()).toHaveLength(5);
    expect(r.columns().map(column => column.querySelector('.feed-card button')?.getAttribute('aria-label'))).toEqual(
      first.map(r.label)
    );
  });

  it('窗口变窄时重新分列；元素被隐藏（宽度为 0）时保持原布局', () => {
    const r = home(1168);
    r.resize(429);
    expect(r.columns()).toHaveLength(2);
    expect(r.cards()).toHaveLength(r.component.templates().length);
    r.resize(0);
    expect(r.columns()).toHaveLength(2);
    expect(r.cards()).toHaveLength(r.component.templates().length);
  });

  it('封面按图片真实宽高比预留空间，加载前后卡片高度不变', () => {
    const r = home();
    for (const template of r.component.templates()) {
      const cover = r.cardOf(template).querySelector<HTMLElement>('.feed-cover')!;
      expect(Number(cover.style.getPropertyValue('--cover-ratio'))).toBeCloseTo(coverRatio(template.image), 6);
    }
  });

  it('卡片只露出标题、作者和参考示例标注，可用键盘按钮打开', () => {
    const r = home();
    const [coffee] = r.component.templates();
    const card = r.cardOf(coffee);
    expect(card.querySelector('.feed-title')?.textContent?.trim()).toBe(coffee.title);
    expect(card.querySelector('.feed-author')?.textContent?.trim()).toBe(coffee.author);
    expect(card.querySelector('.feed-rights')?.textContent?.trim()).toBe('参考示例');
    const original = r.component.templates().find(template => template.rights === 'aiao-original-text-and-svg')!;
    expect(r.cardOf(original).querySelector('.feed-rights')?.textContent?.trim()).toBe('原创示意');
    expect(r.cardOf(original).querySelector('.feed-author')?.textContent?.trim()).toBe('Aiao');
  });

  it('点开卡片显示完整媒体、提示词和套用入口，Esc 关闭', () => {
    const r = home();
    const [coffee] = r.component.templates();
    r.cardOf(coffee).querySelector<HTMLButtonElement>('button.feed-link')!.click();
    r.settle();
    const dialog = r.element.querySelector<HTMLDialogElement>('dialog.template-panel')!;
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('.media-stage img')?.getAttribute('src')).toBe(coffee.image);
    expect(dialog.querySelector('h2')?.textContent?.trim()).toBe(coffee.title);
    expect(dialog.querySelector('blockquote')?.textContent).toContain('手冲咖啡');
    expect(dialog.querySelector('small')?.textContent).toContain('作者：蛋黄堡');
    const source = [...dialog.querySelectorAll('a')].find(link => link.textContent?.startsWith('来源：'))!;
    expect(source.href).toBe('https://github.com/YouMind-OpenLab/awesome-gpt-image-2');
    expect(source.target).toBe('_blank');
    expect(source.rel).toBe('noopener noreferrer');
    const apply = dialog.querySelector<HTMLButtonElement>('button.primary')!;
    expect([apply.textContent?.trim(), apply.disabled]).toEqual(['用这个灵感创作', false]);
    r.component.localStatus.set('opening');
    r.settle();
    expect([apply.textContent?.trim(), apply.disabled]).toEqual(['正在读取本机草稿…', true]);
    r.component.onEscape();
    r.settle();
    expect(dialog.open).toBe(false);
    expect(r.element.querySelector('dialog')).toBeNull();
  });

  it('原创示意写作者和「Aiao 原创」，不给一条点不开的来源链接', () => {
    const r = home();
    const original = r.component.templates().find(template => template.rights === 'aiao-original-text-and-svg')!;
    r.cardOf(original).querySelector<HTMLButtonElement>('button.feed-link')!.click();
    r.settle();
    const dialog = r.element.querySelector<HTMLDialogElement>('dialog.template-panel')!;
    const note = dialog.querySelector('small')?.textContent;
    expect(note).toContain(`作者：${original.author}`);
    expect(note).toContain('Aiao 原创文本与构图示意');
    expect(dialog.querySelectorAll('a')).toHaveLength(0);
  });

  it('分类和搜索只改变卡片，并向读屏用户播报结果数', () => {
    const r = home();
    const total = r.component.templates().length;
    expect(r.element.querySelector('[role="status"].feed-count')?.textContent?.trim()).toBe(`共 ${total} 个灵感`);
    r.component.category.set('人像头像');
    r.settle();
    const portraits = r.component.templates().filter(template => template.purpose === '人像头像').length;
    expect(r.cards()).toHaveLength(portraits);
    expect(r.columns()).toHaveLength(5);
    expect(r.element.querySelector('.feed-count')?.textContent?.trim()).toBe(`共 ${portraits} 个灵感`);
    r.component.search.set('咖啡');
    r.settle();
    expect(r.cards()).toHaveLength(0);
  });

  it('没有结果时给出说明，重置后回到全部卡片', () => {
    const r = home();
    r.component.search.set('不存在的关键词');
    r.settle();
    expect(r.element.querySelector('.feed')).toBeNull();
    expect(r.element.querySelector('.no-results')?.textContent).toContain('没有找到相关灵感');
    r.element.querySelector<HTMLButtonElement>('.no-results button')!.click();
    r.settle();
    r.resize(1168);
    expect(r.cards()).toHaveLength(r.component.templates().length);
  });

  it('封面加载失败时卡片仍可打开，并说明示例图暂时无法加载', () => {
    const r = home();
    const [coffee] = r.component.templates();
    r.cardOf(coffee).querySelector('img')!.dispatchEvent(new Event('error'));
    r.settle();
    const card = r.cardOf(coffee);
    expect(card.querySelector('img')).toBeNull();
    expect(card.querySelector('button.feed-link')?.textContent).toContain('示例图暂时无法加载');
    expect(card.querySelector<HTMLElement>('.feed-cover')?.style.getPropertyValue('--cover-ratio')).not.toBe('');
  });

  it('创作页左侧生成、右侧图库，有任务时显示生成进度', () => {
    const r = home();
    r.component.view.set('studio');
    r.settle();
    expect(r.element.querySelector('.feed')).toBeNull();
    expect(r.element.querySelector('.studio-grid .composer')).not.toBeNull();
    expect(r.element.querySelector('.studio-grid .studio-library')).not.toBeNull();
    expect(r.element.querySelector('.studio-grid .result-panel')).toBeNull();
    r.component.sending.set(true);
    r.settle();
    expect(r.element.querySelector('.studio-library .result-panel')?.textContent).toContain('让灵感慢慢显影');
    expect(r.element.querySelector('.home-studio')).toBeNull();
  });
});

describe('灵感目录的几种状态', () => {
  /** 打开首页并读一次目录；`answer` 决定接口怎么应答。 */
  async function visit(answer: () => Response | Promise<Response>) {
    const request = vi.fn(async () => answer());
    vi.stubGlobal('fetch', request);
    const r = home();
    const status = () => r.element.querySelector('.feed-section [role="status"]')?.textContent?.trim();
    const count = () => r.element.querySelector('.feed-count')?.textContent?.trim();
    const retry = () => r.element.querySelector<HTMLButtonElement>('#catalog-retry');
    const loading = r.component.loadCatalog();
    r.settle();
    const during = { status: status(), cards: r.cards().length };
    await loading;
    r.settle();
    r.resize(1168);
    return { ...r, request, during, status, count, retry };
  }
  const offline = () => Promise.reject(new TypeError('Failed to fetch'));

  it('读取时先显示上次的卡片，不加说明；读到后换成线上目录', async () => {
    const r = await visit(() => Response.json(catalogBody(fixtureTemplates.slice(1, 4))));
    expect(r.during).toEqual({ status: '', cards: fixtureTemplates.length });
    expect(r.cards()).toHaveLength(3);
    expect(r.status()).toBe('');
    expect(r.retry()).toBeNull();
  });

  it('读不到时保留上次的卡片，说明原因并可以重试', async () => {
    const r = await visit(offline);
    expect(r.cards()).toHaveLength(fixtureTemplates.length);
    expect(r.status()).toContain('上次加载的内容');
    expect(r.element.querySelector('.feed-section .notice')).not.toBeNull();

    r.request.mockResolvedValue(Response.json(catalogBody()));
    r.retry()!.click();
    r.settle();
    expect(r.status()).toContain('正在重新读取');
    expect(r.retry()!.getAttribute('aria-disabled')).toBe('true');
    await vi.waitFor(() => expect(r.component.catalogState()).toBe('online'));
    r.settle();
    expect(r.status()).toBe('');
    expect(r.retry()).toBeNull();
  });

  it('网络恢复时重新读目录，也照常核对账号', async () => {
    const r = await visit(offline);
    const recheck = vi.spyOn(r.component, 'recheckAuth');
    r.request.mockResolvedValue(Response.json(catalogBody()));
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(r.component.catalogState()).toBe('online'));
    expect(recheck).toHaveBeenCalledTimes(1);
  });

  it('用键盘重试成功后，焦点交给页面标题', async () => {
    const r = await visit(offline);
    document.body.append(r.element);
    try {
      r.request.mockResolvedValue(Response.json(catalogBody()));
      r.retry()!.focus();
      r.retry()!.click();
      await vi.waitFor(() => expect(r.component.catalogState()).toBe('online'));
      await r.fixture.whenStable();
      r.settle();
      expect(document.activeElement).toBe(r.element.querySelector('#feed-title'));
    } finally {
      r.element.remove();
    }
  });

  it('第一次打开就断网：提示联网后再试，没有空的筛选栏和来源说明', async () => {
    localStorage.clear();
    const r = await visit(offline);
    expect(r.during).toEqual({ status: '正在加载灵感…', cards: 0 });
    expect(r.status()).toContain('联网后再试');
    expect(r.retry()).not.toBeNull();
    expect(r.count()).toBe('');
    for (const gone of ['.feed-toolbar', '.feed', '.source-note'])
      expect(r.element.querySelector(gone), gone).toBeNull();
    expect(r.element.querySelector('app-quick-input')).not.toBeNull();
    expect(r.element.textContent).not.toContain('没有找到相关灵感');
  });

  it('线上目录是空的：如实说明，给出去创作的入口，不出现任何模板', async () => {
    const r = await visit(() => Response.json({ templates: [] }));
    expect(r.status()).toBe('现在没有上架的灵感。');
    expect(r.element.querySelector('app-quick-input')).not.toBeNull();
    expect(r.cards()).toHaveLength(0);
    expect(r.retry()).toBeNull();
    for (const template of fixtureTemplates) expect(r.element.textContent).not.toContain(template.title);
    r.element.querySelector<HTMLAnchorElement>('.feed-section a[href="/images"]')!.click();
    r.settle();
    expect(r.component.view()).toBe('studio');
  });
});
