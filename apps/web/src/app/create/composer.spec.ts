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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** 只从页面上看和点，不看表单内部怎么分工。 */
function rig(nativeMode = false) {
  const fixture = TestBed.createComponent(LocalImageMvp),
    shell = fixture.componentInstance;
  const saved: string[] = [];
  const store = {
    preference: vi.fn(async () => null),
    savePreference: vi.fn(async (key: string, payload: string) => saved.push(`${key}=${payload}`)),
    close: vi.fn(async () => undefined)
  } as unknown as LocalMediaStore;
  Object.assign(shell, { store, nativeMode });
  shell.models.set([gpt, gemini]);
  shell.modelId.set('gpt');
  shell.localStatus.set('ready');
  shell.editorReady.set(true);
  shell.promptState.set(plainPrompt('窗边的猫'));
  shell.authStatus.set('signed-in');
  shell.targetKind.set('platform');
  shell.creditAccount.set({ balance: 10, reserved: 1, available: 9 });
  shell.view.set('studio');
  fixture.detectChanges();
  const form = () => (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('.composer')!;
  const text = () => form().textContent!.replace(/\s+/g, ' ');
  const button = (name: string) =>
    [...form().querySelectorAll('button')].find(item => item.textContent!.replace(/\s+/g, ' ').trim() === name)!;
  const click = (name: string) => {
    button(name).click();
    fixture.detectChanges();
  };
  const field = (id: string) => form().querySelector<HTMLSelectElement>(`#${id}`);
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
  return { fixture, shell, saved, form, text, button, click, field, choose, options };
}

describe('创作表单', () => {
  it('只列出模型开放的选项，改了以后积分跟着变', async () => {
    const r = rig();
    await r.fixture.whenStable();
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
    expect(r.text()).toContain('本次最多预占 12 积分');
    expect(r.text()).toContain('可用积分 9 · 预占 1');
    expect(r.text()).toContain('积分不足');
    expect(r.text()).toContain('成功后保存到当前浏览器');
  });

  it('换模型后换成它的选项，记住选了哪个，参考图不能用就移除', async () => {
    const r = rig();
    r.shell.referenceImage.set(new File(['png'], 'cat.png', { type: 'image/png' }));
    r.fixture.detectChanges();
    expect(r.text()).toContain('cat.png');
    await r.choose('selected-model', 'gemini');
    await vi.waitFor(() => expect(r.saved).toEqual(['platform-model-v1="gemini"']));
    r.fixture.detectChanges();
    await r.fixture.whenStable();
    expect(r.text()).not.toContain('参考图片');
    expect(r.options('image-resolution')).toEqual(['1K', '2K']);
    r.click('16:9');
    await r.choose('image-thinking-level', 'high');
    expect([r.options('image-resolution'), r.field('image-thinking-level')!.value]).toEqual([['2K'], 'high']);
  });

  it('选参考图交给外壳核对，可以移除', () => {
    const r = rig();
    const read = vi.spyOn(r.shell, 'readReferenceFile').mockResolvedValue(undefined);
    const input = r.form().querySelector<HTMLInputElement>('#reference-image-upload')!;
    input.dispatchEvent(new Event('change'));
    expect(read.mock.calls[0][0].target).toBe(input);
    r.shell.referenceImage.set(new File(['png'], 'cat.png', { type: 'image/png' }));
    r.fixture.detectChanges();
    r.click('移除');
    expect(r.text()).toContain('添加图片');
    expect(r.shell.referenceImage()).toBeNull();
  });

  it('草稿冲突、更换模板、刷新积分和模型、提交，都交给外壳', () => {
    const r = rig();
    const calls: string[] = [];
    for (const name of ['reloadDraft', 'overwriteDraft', 'refreshCredits', 'refreshModels', 'generate'] as const)
      vi.spyOn(r.shell, name).mockImplementation(async () => void calls.push(name));
    r.shell.draftStatus.set('conflict');
    r.shell.selected.set(r.shell.templates()[0]);
    r.shell.editorReady.set(true);
    r.fixture.detectChanges();
    for (const name of ['载入另一标签页的草稿', '保留本页输入', '刷新积分', '刷新模型', '✧ 生成图片']) r.click(name);
    expect(calls).toEqual(['reloadDraft', 'overwriteDraft', 'refreshCredits', 'refreshModels', 'generate']);

    r.form().querySelector('.template-chip img')!.dispatchEvent(new Event('error'));
    r.fixture.detectChanges();
    expect(r.form().querySelector('.template-chip img')).toBeNull();
    const navigate = vi.spyOn(r.shell, 'navigate').mockImplementation(() => undefined);
    r.click('更换');
    expect(navigate).toHaveBeenCalledWith('discover');
  });

  it('生成时停用参数和提交，说明现在在做什么；出错写在表单里，失败写在结果旁边', async () => {
    const r = rig();
    const submit = () => r.form().querySelector<HTMLButtonElement>('.generate-button')!;
    r.shell.sending.set(true);
    r.fixture.detectChanges();
    await r.fixture.whenStable();
    expect([submit().textContent!.trim(), submit().disabled, submit().getAttribute('aria-busy')]).toEqual([
      '正在生成…',
      true,
      'true'
    ]);
    expect([r.button('1:1').disabled, r.field('image-count')!.disabled]).toEqual([true, true]);
    r.shell.sending.set(false);
    r.shell.error.set('参考图片无法解码。');
    r.fixture.detectChanges();
    expect(r.form().querySelector('[role=alert]')!.textContent).toBe('参考图片无法解码。');
    r.shell.uncertain.set(true);
    r.fixture.detectChanges();
    expect(r.form().querySelector('[role=alert]')).toBeNull();
    r.shell.uncertain.set(false);
    r.shell.authStatus.set('signed-out');
    r.fixture.detectChanges();
    expect(submit().textContent!.trim()).toBe('登录后生成图片');
    expect(r.text()).toContain('登录平台账号并取得积分后即可生成');
  });

  it('读积分、改设置、等着换副本时，写明原因并停用对应的按钮；安装版说清存在哪里', async () => {
    const r = rig(true);
    expect(r.text()).toContain('成功后保存到此应用的本机目录');
    const prompt = r.fixture.debugElement.query(By.directive(PromptInput)).componentInstance as PromptInput;
    expect([prompt.disabled(), prompt.state()]).toEqual([false, r.shell.promptState()]);
    r.shell.sending.set(true);
    r.fixture.detectChanges();
    expect(prompt.disabled()).toBe(true);
    r.shell.sending.set(false);

    r.shell.creditMessage.set('积分暂时读不到。');
    r.shell.modelMessage.set('模型选择未保存，请刷新后重试。');
    r.shell.creditBusy.set(true);
    r.fixture.detectChanges();
    expect(r.text()).toContain('积分暂时读不到。');
    expect(r.text()).toContain('模型选择未保存，请刷新后重试。');
    expect(r.button('正在读取积分…').disabled).toBe(true);
    expect(r.button('刷新模型').disabled).toBe(false);
    r.shell.dataBusy.set(true);
    r.fixture.detectChanges();
    expect(r.button('刷新模型').disabled).toBe(true);
    r.shell.dataBusy.set(false);

    const submit = r.form().querySelector<HTMLButtonElement>('.generate-button')!;
    expect([r.form().querySelector('#switch-reason'), submit.getAttribute('aria-describedby')]).toEqual([null, null]);
    (r.shell as unknown as { switchHeld: WritableSignal<boolean> }).switchHeld.set(true);
    r.fixture.detectChanges();
    expect(r.form().querySelector('#switch-reason')!.textContent).toContain('现在换过去');
    expect([submit.disabled, submit.getAttribute('aria-describedby')]).toEqual([true, 'switch-reason']);

    r.shell.localStatus.set('unavailable');
    r.fixture.detectChanges();
    await r.fixture.whenStable();
    expect(r.field('selected-model')!.disabled).toBe(true);
    expect(r.text()).toContain('本机保存不可用');
  });

  it('提示词改了、编辑器准备好了，都告诉外壳', () => {
    const r = rig();
    const prompt = r.fixture.debugElement.query(By.directive(PromptInput)).componentInstance as PromptInput;
    prompt.changed.emit(plainPrompt('雨后的街道'));
    expect(r.shell.promptState()).toEqual(plainPrompt('雨后的街道'));
    r.shell.editorReady.set(false);
    prompt.readiness.emit(true);
    expect(r.shell.editorReady()).toBe(true);
  });
});
