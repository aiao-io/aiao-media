import type { PlatformModel } from '@aiao-media/api-contracts';
import type { WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalMediaStore } from '../../local-data/index';
import { LocalImageMvp } from '../local-image-mvp';
import { PromptInput } from '../prompts/prompt-input';
import { plainPrompt } from '../prompts/prompt-state';
import { cacheFixtureCatalog } from '../template-catalog.fixture';

const gpt: PlatformModel = {
  id: 'gpt',
  name: 'GPT 图片',
  credits: 3,
  protocol: 'openai',
  aspectRatios: ['1:1', '3:2'],
  sizes: ['1024x1024', '2048x2048', '1536x1024'],
  qualities: ['low', 'high'],
  complexities: ['low', 'high'],
  counts: [1, 2, 4],
  supportsImageEditing: true
};
const gemini: PlatformModel = {
  id: 'gemini',
  name: 'Gemini 图片',
  credits: 2,
  protocol: 'gemini',
  aspectRatios: ['1:1', '16:9'],
  resolutions: ['1K', '2K'],
  imageOptions: [
    { aspectRatio: '1:1', resolution: '1K', outputSize: '1024x1024' },
    { aspectRatio: '1:1', resolution: '2K', outputSize: '2048x2048' },
    { aspectRatio: '16:9', resolution: '2K', outputSize: '2752x1536' }
  ],
  thinkingLevels: ['minimal', 'high'],
  counts: [1, 2]
};

const originalInert = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'inert');
beforeAll(() =>
  Object.defineProperty(HTMLElement.prototype, 'inert', { value: false, writable: true, configurable: true })
);
afterAll(() => {
  if (originalInert) Object.defineProperty(HTMLElement.prototype, 'inert', originalInert);
  else Reflect.deleteProperty(HTMLElement.prototype, 'inert');
});
beforeEach(() => {
  cacheFixtureCatalog();
  vi.spyOn(LocalImageMvp.prototype, 'ngOnInit').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', vi.fn());
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reference');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});
afterEach(() => {
  TestBed.resetTestingModule();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** 只从页面上看和点，不看表单内部怎么分工。 */
function rig() {
  const fixture = TestBed.createComponent(LocalImageMvp),
    shell = fixture.componentInstance;
  const saved = new Map<string, unknown>();
  const store = {
    preference: vi.fn(async () => null),
    savePreferences: vi.fn(async (changes: Parameters<LocalMediaStore['savePreferences']>[0]) =>
      changes.map(({ key, payload }) => saved.set(key, JSON.parse(payload)).size)
    ),
    close: vi.fn(async () => undefined)
  } as unknown as LocalMediaStore;
  Object.assign(shell, { store });
  shell.models.set([gpt, gemini]);
  shell.localStatus.set('ready');
  shell.imageOptions.adopt(gpt);
  shell.editorReady.set(true);
  shell.promptState.set(plainPrompt('窗边的猫'));
  shell.authStatus.set('signed-in');
  shell.targetKind.set('platform');
  shell.creditAccount.set({ balance: 10, reserved: 1, available: 9 });
  shell.view.set('studio');
  document.body.append(fixture.nativeElement);
  fixture.detectChanges();
  const form = () => (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('.composer')!;
  const plain = (element: Element) => element.textContent!.replace(/\s+/g, ' ').trim();
  const text = () => plain(form());
  const button = (name: string) =>
    [...form().querySelectorAll('button')].find(item => [plain(item), item.getAttribute('aria-label')].includes(name))!;
  const click = (name: string) => {
    button(name).click();
    fixture.detectChanges();
  };
  const field = (id: string) => form().querySelector<HTMLSelectElement>(`#${id}`);
  const trigger = (id: 'selected-model' | 'image-parameters') => form().querySelector<HTMLButtonElement>(`#${id}`)!;
  const open = async (id: 'selected-model' | 'image-parameters') => {
    trigger(id).click();
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const choose = async (id: string, value: string) => {
    await fixture.whenStable();
    const select = field(id)!;
    // 停用的下拉框也会响应脚本发的事件，用户却选不了
    expect(select.disabled).toBe(false);
    select.value = value;
    select.dispatchEvent(new Event('change'));
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const options = (id: string) => [...field(id)!.options].map(option => option.value);
  const submit = () => form().querySelector<HTMLButtonElement>('.generate-button')!;
  const prompt = () =>
    fixture.debugElement.query(By.directive(PromptInput)).componentInstance as InstanceType<typeof PromptInput>;
  return {
    fixture,
    shell,
    saved,
    form,
    plain,
    text,
    button,
    click,
    field,
    trigger,
    open,
    choose,
    options,
    submit,
    prompt
  };
}

describe('创作表单', () => {
  it('参数收在面板里，只列出模型开放的选项，按钮上的一行和积分跟着变', async () => {
    const r = rig();
    expect(r.plain(r.trigger('image-parameters'))).toBe('1:1 · 1024 × 1024 · 1 张');
    expect(r.field('image-size')).toBeNull();
    await r.open('image-parameters');
    expect(r.options('image-size')).toEqual(['1024x1024', '2048x2048']);
    expect([r.options('image-quality'), r.options('image-complexity'), r.options('image-count')]).toEqual([
      ['low', 'high'],
      ['low', 'high'],
      ['1', '2', '4']
    ]);
    expect([r.field('image-resolution'), r.field('image-thinking-level')]).toEqual([null, null]);

    r.click('3:2');
    await r.fixture.whenStable();
    expect(r.button('3:2').getAttribute('aria-pressed')).toBe('true');
    expect(r.options('image-size')).toEqual(['1536x1024']);
    await r.choose('image-quality', 'high');
    await r.choose('image-complexity', 'high');
    await r.choose('image-count', '4');
    expect(['image-quality', 'image-complexity', 'image-count'].map(id => r.field(id)!.value)).toEqual([
      'high',
      'high',
      '4'
    ]);
    expect(r.plain(r.trigger('image-parameters'))).toBe('3:2 · 1536 × 1024 · 4 张');
    expect(r.trigger('image-parameters').getAttribute('aria-label')).toBe('参数：3:2 · 1536 × 1024 · 4 张');
    expect(r.plain(r.submit())).toBe('✧ 生成图片 · 12 积分');
    expect(r.text()).toContain('可用积分 9 · 预占 1');
    expect(r.text()).toContain('积分不足：可用 9，本次需要 12，还差 3。');
    await vi.waitFor(() =>
      expect(r.saved.get('image-options-v1')).toEqual({
        aspectRatio: '3:2',
        size: '1536x1024',
        resolution: '',
        quality: 'high',
        complexity: 'high',
        thinkingLevel: '',
        count: 4
      })
    );
  });

  it('面板用 Esc、「完成」或点外面关上，焦点回到打开它的按钮；点别的输入框时焦点去那里', async () => {
    const r = rig();
    const trigger = r.trigger('image-parameters');
    const panel = () => r.form().querySelector('#parameter-panel');
    await r.open('image-parameters');
    expect([trigger.getAttribute('aria-expanded'), trigger.getAttribute('aria-controls')]).toEqual([
      'true',
      'parameter-panel'
    ]);
    r.field('image-count')!.focus();
    r.field('image-count')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    r.fixture.detectChanges();
    expect([panel(), document.activeElement, trigger.getAttribute('aria-expanded')]).toEqual([null, trigger, 'false']);

    await r.open('image-parameters');
    r.field('image-count')!.focus();
    r.click('完成');
    expect([panel(), document.activeElement]).toEqual([null, trigger]);

    await r.open('image-parameters');
    r.field('image-count')!.focus();
    const focus = vi.spyOn(trigger, 'focus');
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    r.fixture.detectChanges();
    expect(panel()).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    // 按钮可能已经滚出画面，点一下空白处不该把页面拉回去
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);

    await r.open('image-parameters');
    r.field('image-count')!.focus();
    const other = r.trigger('selected-model');
    other.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    other.focus();
    r.fixture.detectChanges();
    await new Promise(resolve => setTimeout(resolve));
    expect([panel(), document.activeElement]).toEqual([null, other]);
  });

  it('模型用卡片选，写明单价和能力；只有一个模型时直接写名称', async () => {
    const r = rig();
    expect(r.plain(r.trigger('selected-model'))).toBe('GPT 图片');
    await r.open('selected-model');
    const cards = [...r.form().querySelectorAll('.model-card')];
    expect(
      cards.map(card =>
        [...card.querySelectorAll('strong, :scope > span:not(.model-tags), .model-tags > span')].map(r.plain)
      )
    ).toEqual([
      ['GPT 图片', '3 积分 / 张', '支持参考图', '最高 2048 × 2048', '最多 4 张'],
      ['Gemini 图片', '2 积分 / 张', '最高 2K', '最多 2 张']
    ]);
    expect(cards.map(card => card.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    r.shell.models.set([gemini]);
    r.shell.modelId.set('gemini');
    r.fixture.detectChanges();
    expect(r.form().querySelector('#model-panel, button#selected-model')).toBeNull();
    expect(r.plain(r.form().querySelector('#selected-model')!)).toBe('Gemini 图片 2 积分 / 张');
    r.shell.models.set([]);
    r.fixture.detectChanges();
    expect(r.text()).toContain('暂无可用模型');
    expect(r.form().querySelector('#image-parameters')).toBeNull();
  });

  it('换模型时保留支持的参数，说明换掉了哪几项，记住选了哪个', async () => {
    const r = rig();
    r.shell.referenceImage.set(new File(['png'], 'cat.png', { type: 'image/png' }));
    r.shell.referenceMessage.set('参考图片无法解码。');
    r.shell.setImageSize('2048x2048');
    r.shell.imageOptions.setImageQuality('high');
    r.shell.setImageCount(2);
    r.fixture.detectChanges();
    expect(r.text()).toContain('cat.png');
    await r.open('selected-model');
    (r.form().querySelector('[data-model="gemini"]') as HTMLButtonElement).click();
    r.fixture.detectChanges();
    expect([r.form().querySelector('#model-panel'), document.activeElement]).toEqual([
      null,
      r.trigger('selected-model')
    ]);
    expect(r.trigger('selected-model').getAttribute('data-value')).toBe('gemini');
    expect(r.text()).toContain(
      '「Gemini 图片」不支持原来选的分辨率、质量，已换成默认值。「Gemini 图片」不支持参考图，已移除。'
    );
    expect(r.text()).not.toContain('参考图片无法解码');
    expect(r.plain(r.trigger('image-parameters'))).toBe('1:1 · 1K · 2 张');
    await vi.waitFor(() => expect(r.saved.get('platform-model-v1')).toBe('gemini'));
    expect(r.saved.get('image-options-v1')).toMatchObject({ resolution: '1K', quality: '', count: 2 });

    await r.open('image-parameters');
    expect(r.options('image-resolution')).toEqual(['1K', '2K']);
    expect(r.options('image-thinking-level')).toEqual(['minimal', 'high']);
    r.click('16:9');
    await r.choose('image-thinking-level', 'high');
    expect([r.options('image-resolution'), r.field('image-thinking-level')!.value]).toEqual([['2K'], 'high']);
  });

  it('选参考图交给外壳核对，可以移除，出错写在旁边', () => {
    const r = rig();
    const read = vi.spyOn(r.shell, 'readReferenceFile').mockResolvedValue(undefined);
    const input = r.form().querySelector<HTMLInputElement>('#reference-image-upload')!;
    input.dispatchEvent(new Event('change'));
    expect(read.mock.calls[0][0].target).toBe(input);
    r.shell.referenceMessage.set('参考图片无法解码。');
    r.fixture.detectChanges();
    expect(r.form().querySelector('[role=alert]')!.textContent).toBe('参考图片无法解码。');
    r.shell.referenceImage.set(new File(['png'], 'cat.png', { type: 'image/png' }));
    r.fixture.detectChanges();
    r.click('移除参考图');
    expect(r.form().querySelector('#reference-image-upload')).not.toBeNull();
    expect(r.shell.referenceImage()).toBeNull();
  });

  it('草稿冲突、更换模板、刷新积分和模型、提交，都交给外壳', async () => {
    const r = rig();
    const calls: string[] = [];
    for (const name of ['reloadDraft', 'overwriteDraft', 'refreshCredits', 'refreshModels', 'generate'] as const)
      vi.spyOn(r.shell, name).mockImplementation(async () => void calls.push(name));
    r.shell.draftStatus.set('conflict');
    r.shell.selected.set(r.shell.templates()[0]);
    r.shell.editorReady.set(true);
    r.fixture.detectChanges();
    await r.open('selected-model');
    for (const name of ['载入另一标签页的草稿', '保留本页输入', '刷新积分', '刷新模型', '✧ 生成图片 · 3 积分'])
      r.click(name);
    expect(calls).toEqual(['reloadDraft', 'overwriteDraft', 'refreshCredits', 'refreshModels', 'generate']);

    r.form().querySelector('.template-chip img')!.dispatchEvent(new Event('error'));
    r.fixture.detectChanges();
    expect(r.form().querySelector('.template-chip img')).toBeNull();
    const navigate = vi.spyOn(r.shell, 'navigate').mockImplementation(() => undefined);
    r.click('更换');
    expect(navigate).toHaveBeenCalledWith('discover');
  });

  it('生成时只停用提交并写明原因，提示词、模型、参数和参考图都能接着改', async () => {
    const r = rig();
    r.shell.selected.set(r.shell.templates()[0]);
    r.shell.sending.set(true);
    r.fixture.detectChanges();
    expect([r.plain(r.submit()), r.submit().disabled, r.submit().getAttribute('aria-busy')]).toEqual([
      '正在生成…',
      true,
      'true'
    ]);
    expect(r.plain(r.form().querySelector(`#${r.submit().getAttribute('aria-describedby')}`)!)).toBe(
      '这一次完成后才能再提交。现在改的内容用在下一次。'
    );
    expect([r.prompt().disabled(), r.button('更换').disabled]).toEqual([false, false]);
    expect(r.form().querySelector<HTMLInputElement>('#reference-image-upload')!.disabled).toBe(false);
    await r.open('image-parameters');
    await r.choose('image-count', '2');
    r.click('3:2');
    expect(r.plain(r.trigger('image-parameters'))).toBe('3:2 · 1536 × 1024 · 2 张');
    await r.open('selected-model');
    (r.form().querySelector('[data-model="gemini"]') as HTMLButtonElement).click();
    r.fixture.detectChanges();
    expect(r.shell.modelId()).toBe('gemini');
  });

  it('本机数据正在变动或者还没读出来时，模型、参数和参考图先不能改', async () => {
    const r = rig();
    await r.open('selected-model');
    await r.open('image-parameters');
    const locked = () => {
      r.fixture.detectChanges();
      return [
        r.trigger('selected-model').disabled,
        r.trigger('image-parameters').disabled,
        r.button('1:1').disabled,
        r.form().querySelector<HTMLInputElement>('#reference-image-upload')!.disabled,
        r.button('刷新模型').disabled
      ];
    };
    expect(locked()).toEqual([false, false, false, false, false]);
    r.shell.dataBusy.set(true);
    expect(locked()).toEqual([true, true, true, true, true]);
    await r.fixture.whenStable();
    expect(r.field('image-count')!.disabled).toBe(true);
    r.shell.setImageCount(4);
    r.shell.setAspectRatioValue('3:2');
    await r.shell.chooseModel('gemini');
    expect([r.shell.modelId(), r.shell.imageCount(), r.shell.ratio()]).toEqual(['gpt', 1, 'square']);
    r.shell.dataBusy.set(false);
    r.shell.localStatus.set('unavailable');
    expect(locked()).toEqual([true, true, true, true, true]);
    expect(r.text()).toContain('本机保存不可用');
  });

  it('出错写在表单里，要核对的写在结果旁边', () => {
    const r = rig();
    r.shell.error.set('账号已变化，请重新登录。');
    r.fixture.detectChanges();
    expect(r.form().querySelector('[role=alert]')!.textContent).toBe('账号已变化，请重新登录。');
    r.shell.uncertain.set(true);
    r.fixture.detectChanges();
    expect(r.form().querySelector('[role=alert]')).toBeNull();
    expect([r.plain(r.submit()), r.submit().disabled]).toEqual(['请先核对原请求', true]);
  });

  it('没登录时按钮随时可以点，没写提示词也去登录；正在核对保存着的登录时先等一下', () => {
    const r = rig();
    const login = vi.spyOn(r.shell, 'openGenerationAccount').mockResolvedValue();
    r.shell.promptState.set(plainPrompt(''));
    r.shell.authStatus.set('checking');
    r.fixture.detectChanges();
    expect([r.plain(r.submit()), r.submit().disabled]).toEqual(['正在核对账号…', true]);
    for (const status of ['signed-out', 'unverified'] as const) {
      login.mockClear();
      r.shell.authStatus.set(status);
      r.fixture.detectChanges();
      expect([r.plain(r.submit()), r.submit().disabled]).toEqual(['登录后生成图片', false]);
      expect(r.text()).not.toContain('可用积分');
      r.submit().click();
      expect(login).toHaveBeenCalledOnce();
    }
    r.shell.authStatus.set('signed-in');
    r.fixture.detectChanges();
    expect([r.plain(r.submit()), r.submit().disabled]).toEqual(['✧ 生成图片 · 3 积分', true]);
  });

  it('读积分、等着换副本时，写明原因并停用对应的按钮', () => {
    const r = rig();
    r.shell.creditAccount.set(null);
    r.shell.creditMessage.set('积分暂时读不到。');
    r.shell.creditBusy.set(true);
    r.fixture.detectChanges();
    expect(r.text()).toContain('积分暂时读不到。');
    expect(r.button('正在读取积分…').disabled).toBe(true);

    expect([r.form().querySelector('#submit-reason'), r.submit().getAttribute('aria-describedby')]).toEqual([
      null,
      null
    ]);
    (r.shell as unknown as { switchHeld: WritableSignal<boolean> }).switchHeld.set(true);
    r.fixture.detectChanges();
    expect(r.form().querySelector('#submit-reason')!.textContent).toContain('现在换过去');
    expect([r.submit().disabled, r.submit().getAttribute('aria-describedby')]).toEqual([true, 'submit-reason']);
  });

  it('提示词改了、编辑器准备好了、按了提交的组合键，都告诉外壳', () => {
    const r = rig();
    const generate = vi.spyOn(r.shell, 'generate').mockResolvedValue();
    const prompt = r.prompt();
    expect(prompt.state()).toBe(r.shell.promptState());
    prompt.changed.emit(plainPrompt('雨后的街道'));
    expect(r.shell.promptState()).toEqual(plainPrompt('雨后的街道'));
    r.shell.editorReady.set(false);
    r.fixture.detectChanges();
    prompt.readiness.emit(true);
    expect(r.shell.editorReady()).toBe(true);
    prompt.submitted.emit(5000);
    expect(generate).toHaveBeenCalledOnce();
  });
});
