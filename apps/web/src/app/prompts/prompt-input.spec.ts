import { PLATFORM_ID } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as assets from './prompt-assets';
import * as runtime from './prompt-editor-runtime';
import { PromptInput } from './prompt-input';
import { plainPrompt, serializePrompt, type PromptState } from './prompt-state';

const fields: PromptState = {
  document: {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '画一张' },
          { type: 'templateField', attrs: { fieldId: 'subject' } }
        ]
      }
    ]
  },
  fields: [{ id: 'subject', label: '主体', defaultValue: '', required: true }],
  values: { subject: '猫' }
};
async function rig(state = plainPrompt('初始正文'), disabled = false) {
  const fixture = TestBed.createComponent(PromptInput);
  fixture.componentRef.setInput('state', structuredClone(state));
  fixture.componentRef.setInput('disabled', disabled);
  const changed = vi.fn();
  fixture.componentInstance.changed.subscribe(changed);
  const readiness = vi.fn();
  fixture.componentInstance.readiness.subscribe(readiness);
  fixture.detectChanges();
  await vi.waitFor(() => expect(fixture.componentInstance.ready()).toBe(true));
  const component = fixture.componentInstance;
  const editor = Reflect.get(component, 'editor') as Editor;
  return { fixture, component, editor, changed, readiness, element: fixture.nativeElement as HTMLElement };
}
function paste(element: HTMLElement, text: string) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
  element.querySelector('.ProseMirror')!.dispatchEvent(event);
  return event;
}
function loadingRig(state = plainPrompt('加载后聚焦')) {
  let resolve!: (value: typeof runtime) => void;
  vi.mocked(assets.loadPromptEditor).mockReturnValueOnce(
    new Promise(yes => {
      resolve = yes;
    })
  );
  const fixture = TestBed.createComponent(PromptInput);
  fixture.componentRef.setInput('state', state);
  fixture.detectChanges();
  return { fixture, component: fixture.componentInstance, resolve: () => resolve(runtime) };
}
function captureFrames() {
  const callbacks: FrameRequestCallback[] = [];
  vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
    callbacks.push(callback);
    return callbacks.length;
  });
  return () => callbacks.splice(0).forEach(callback => callback(0));
}
beforeEach(() => {
  vi.spyOn(assets, 'loadPromptEditor').mockResolvedValue(runtime);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn(async () => undefined) },
    configurable: true
  });
});
afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
});

describe('prompt editor behavior', () => {
  it('loads the real editor and emits validated document updates', async () => {
    const r = await rig();
    expect(r.readiness.mock.calls.map(([ready]) => ready)).toEqual([false, true]);
    expect(r.element.querySelector('[role="textbox"]')?.textContent).toBe('初始正文');
    r.editor.commands.insertContentAt(r.editor.state.doc.content.size - 1, '补充');
    expect(r.changed).toHaveBeenCalledWith(expect.objectContaining({ fields: [], values: {} }));
    expect(r.editor.getText()).toContain('补充');
    r.component.undo();
    expect(r.editor.getText()).toBe('初始正文');
    r.component.redo();
    expect(r.editor.getText()).toContain('补充');
  });

  it('treats pasted HTML as plain text and blocks oversized text', async () => {
    const r = await rig(plainPrompt(''));
    const event = paste(r.element, '<script>example</script>');
    expect(event.defaultPrevented).toBe(true);
    expect(r.editor.getText()).toBe('<script>example</script>');
    expect(r.element.querySelector('script')).toBeNull();
    paste(r.element, 'a'.repeat(30001));
    expect(r.editor.getText()).toBe('<script>example</script>');
    expect(r.component.message()).toContain('安全上限');
  });

  it('undoes a paste separately from text entered immediately before or after it', async () => {
    const r = await rig(plainPrompt(''));
    r.editor.commands.insertContent('山谷');
    paste(r.element, '，雾气弥漫');
    r.editor.commands.insertContent('。');
    expect(r.editor.getText()).toBe('山谷，雾气弥漫。');
    r.component.undo();
    expect(r.editor.getText()).toBe('山谷，雾气弥漫');
    r.component.undo();
    expect(r.editor.getText()).toBe('山谷');
    r.component.redo();
    expect(r.editor.getText()).toBe('山谷，雾气弥漫');
  });

  it('keeps the selected text when the clipboard has no plain text', async () => {
    const r = await rig();
    r.editor.commands.selectAll();
    paste(r.element, '');
    expect(r.editor.getText()).toBe('初始正文');
    expect(r.component.message()).toContain('原输入已保留');
    expect(r.changed).not.toHaveBeenCalled();
    paste(r.element, '新正文');
    expect(r.editor.getText()).toBe('新正文');
    expect(r.component.message()).toBe('');
  });

  it('keeps native fields and editor content disabled while a generation is active', async () => {
    const r = await rig(fields);
    r.fixture.componentRef.setInput('disabled', true);
    r.fixture.detectChanges();
    const input = r.element.querySelector<HTMLInputElement>('.prompt-field input')!;
    expect(input.disabled).toBe(true);
    expect(r.editor.isEditable).toBe(false);
    input.value = '不应保存';
    input.dispatchEvent(new Event('input'));
    paste(r.element, '不应粘贴');
    r.component.undo();
    r.component.redo();
    expect(r.changed).not.toHaveBeenCalled();
    expect(r.editor.getText()).toBe('画一张');
  });

  it('commits parameter input only at composition end and includes the value in the emitted state', async () => {
    const r = await rig(fields);
    const input = r.element.querySelector<HTMLInputElement>('[aria-label="模板参数：主体"]')!;
    expect(input.value).toBe('猫');
    expect(input.placeholder).toBe('必填');
    input.dispatchEvent(new Event('compositionstart'));
    input.value = '新的主体';
    input.dispatchEvent(new Event('input'));
    expect(r.changed).not.toHaveBeenCalled();
    input.dispatchEvent(new Event('compositionend'));
    // Some mobile keyboards emit a final input with the same committed text.
    input.dispatchEvent(new Event('input'));
    expect(r.changed).toHaveBeenLastCalledWith(expect.objectContaining({ values: { subject: '新的主体' } }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(input.value).toBe('猫');
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'z', metaKey: true, shiftKey: true, bubbles: true, cancelable: true })
    );
    expect(input.value).toBe('新的主体');
  });

  it.each([
    ['正文', '.ProseMirror'],
    ['参数框', '.prompt-field input']
  ])('在%s里按 Ctrl/⌘ + 回车提交，不换行；按住不放只算一次，只按回车不提交', async (_name, selector) => {
    const r = await rig(fields);
    const submitted = vi.fn();
    r.component.submitted.subscribe(submitted);
    const target = r.element.querySelector<HTMLElement>(selector)!;
    const press = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const before = r.editor.getJSON();
    expect([press({ ctrlKey: true }), press({ metaKey: true })]).toEqual([true, true]);
    expect(submitted).toHaveBeenCalledTimes(2);
    expect(press({ ctrlKey: true, repeat: true })).toBe(true);
    expect(r.editor.getJSON()).toEqual(before);
    press({});
    press({ shiftKey: true });
    expect(submitted).toHaveBeenCalledTimes(2);
  });

  it('输入法组字时按 Ctrl/⌘ + 回车不提交，选完字才算', async () => {
    const r = await rig(fields);
    const submitted = vi.fn();
    r.component.submitted.subscribe(submitted);
    const input = r.element.querySelector<HTMLInputElement>('.prompt-field input')!;
    const press = (target: HTMLElement, init: KeyboardEventInit = {}) =>
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true, ...init })
      );
    press(input, { isComposing: true });
    press(input, { keyCode: 229 });
    press(r.element.querySelector<HTMLElement>('.ProseMirror')!, { isComposing: true });
    input.dispatchEvent(new Event('compositionstart'));
    // 有的浏览器组字时的按键不带标记
    press(input);
    expect(submitted).not.toHaveBeenCalled();
    input.value = '燕麦拿铁';
    input.dispatchEvent(new Event('compositionend'));
    press(input);
    expect(submitted).toHaveBeenCalledOnce();
    expect(r.changed).toHaveBeenLastCalledWith(expect.objectContaining({ values: { subject: '燕麦拿铁' } }));
  });

  it('resets undo history when an external template replaces the document', async () => {
    const r = await rig();
    r.editor.commands.insertContent('旧草稿');
    r.fixture.componentRef.setInput('state', plainPrompt('新的模板'));
    r.fixture.detectChanges();
    r.component.undo();
    expect(r.editor.getText()).toBe('新的模板');
    expect(r.component.serialized().text).toBe('新的模板');
  });

  it('turns the current expanded template into editable plain text without losing line breaks', async () => {
    const state = structuredClone(fields);
    state.values['subject'] = '猫\n窗边的自然光';
    const r = await rig(state);
    r.component.changed.subscribe(next => r.fixture.componentRef.setInput('state', next));
    r.fixture.detectChanges();
    const button = Array.from(r.element.querySelectorAll('button')).find(
      item => item.textContent?.trim() === '转为普通提示词'
    );
    expect(button).toBeDefined();
    button!.click();
    r.fixture.detectChanges();
    expect(r.component.serialized()).toEqual({ text: '画一张猫\n窗边的自然光', valid: true, issues: [] });
    expect(r.component.state().fields).toEqual([]);
    expect(r.component.state().values).toEqual({});
    expect(r.element.querySelector('.prompt-field')).toBeNull();
    expect(Array.from(r.element.querySelectorAll('.prompt-editor p')).map(item => item.textContent)).toEqual([
      '画一张猫',
      '窗边的自然光'
    ]);
    r.component.undo();
    expect(r.element.querySelector('.prompt-field')).toBeNull();
    expect(button!.isConnected).toBe(false);
  });

  it('allows a rewritten template with removed required fields to recover as a plain prompt', async () => {
    const r = await rig({ ...fields, document: plainPrompt('重新写过的普通描述').document });
    r.component.changed.subscribe(next => r.fixture.componentRef.setInput('state', next));
    r.fixture.detectChanges();
    expect(r.component.serialized().valid).toBe(false);
    const button = Array.from(r.element.querySelectorAll('button')).find(
      item => item.textContent?.trim() === '转为普通提示词'
    );
    expect(button).toBeDefined();
    button!.click();
    r.fixture.detectChanges();
    expect(serializePrompt(r.changed.mock.lastCall![0])).toEqual({
      text: '重新写过的普通描述',
      valid: true,
      issues: []
    });
    expect(r.component.serialized().valid).toBe(true);
  });

  it('disables template conversion with the editor and hides it for an ordinary prompt', async () => {
    const r = await rig(fields, true);
    r.fixture.detectChanges();
    const button = Array.from(r.element.querySelectorAll('button')).find(
      item => item.textContent?.trim() === '转为普通提示词'
    );
    expect(button).toBeDefined();
    expect(button!.disabled).toBe(true);
    button!.click();
    expect(r.changed).not.toHaveBeenCalled();
    r.fixture.componentRef.setInput('state', plainPrompt('普通正文'));
    r.fixture.detectChanges();
    expect(button!.isConnected).toBe(false);
  });

  it('copies only the final valid text and offers a visible preview if clipboard access fails', async () => {
    const r = await rig(fields);
    await r.component.copyFinal();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('画一张猫');
    expect(r.component.message()).toBe('最终提示词已复制');
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new Error('denied'));
    await r.component.copyFinal();
    expect(r.component.preview()).toBe(true);
    expect(r.component.message()).toContain('手动选择');
    r.fixture.componentRef.setInput('state', { ...fields, values: { subject: '' } });
    r.fixture.detectChanges();
    vi.mocked(navigator.clipboard.writeText).mockClear();
    await r.component.copyFinal();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('retains the draft and allows an explicit retry when editor loading fails', async () => {
    vi.mocked(assets.loadPromptEditor).mockRejectedValueOnce(new Error('missing runtime'));
    const fixture = TestBed.createComponent(PromptInput);
    fixture.componentRef.setInput('state', fields);
    fixture.detectChanges();
    await vi.waitFor(() => expect(fixture.componentInstance.error()).toContain('正文与参数已保留'));
    expect(fixture.componentInstance.ready()).toBe(false);
    expect(fixture.componentInstance.serialized().text).toBe('画一张猫');
    await fixture.componentInstance.copyFinal();
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
    await fixture.componentInstance.initialize();
    expect(fixture.componentInstance.ready()).toBe(true);
    expect(fixture.componentInstance.error()).toBe('');
  });

  it('honors focus requested before the editor runtime finishes loading', async () => {
    const runFrames = captureFrames();
    const r = loadingRig();
    r.component.focus();
    r.resolve();
    await vi.waitFor(() => expect(r.component.ready()).toBe(true));
    const editor = Reflect.get(r.component, 'editor') as Editor;
    const focus = vi.spyOn(editor.view, 'focus');
    runFrames();
    expect(focus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(editor.view.dom);
  });

  it.each([
    ['要求放到末尾时光标在最后一个字后面', true, '第一段\n第二段，接着写'],
    ['不要求时光标留在原处', false, '，接着写第一段\n第二段']
  ])('%s', async (_name, atEnd, text) => {
    const r = await rig(plainPrompt('第一段\n第二段'));
    const run = captureFrames();
    r.component.focus(atEnd);
    r.fixture.detectChanges();
    run();
    expect(document.activeElement).toBe(r.editor.view.dom);
    r.editor.commands.insertContent('，接着写');
    expect(r.editor.getText({ blockSeparator: '\n' })).toBe(text);
  });

  it('在首页按住回车过来的，后面的重复不算换行；在这里自己按的照常', async () => {
    const r = await rig(plainPrompt('雨后的山谷'));
    const run = captureFrames();
    const enter = (repeat: boolean) =>
      r.editor.view.dom.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true, repeat })
      );
    const lines = () => r.editor.getText({ blockSeparator: '\n' }).split('\n').length;
    r.component.focus(true);
    r.fixture.detectChanges();
    run();
    enter(true);
    enter(true);
    expect(lines()).toBe(1);
    enter(false);
    enter(true);
    expect(lines()).toBe(3);
  });

  it('按 Ctrl/⌘ + 回车时一起交出按下的时间', async () => {
    const r = await rig();
    const submitted = vi.fn();
    r.component.submitted.subscribe(submitted);
    const event = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    r.editor.view.dom.dispatchEvent(event);
    expect(submitted.mock.calls).toEqual([[event.timeStamp]]);
  });

  it('restores editor-owned focus after a temporary disabled cycle', async () => {
    const r = await rig();
    document.body.append(r.element);
    const runFrames = captureFrames();
    r.editor.view.focus();
    expect(document.activeElement).toBe(r.editor.view.dom);
    r.fixture.componentRef.setInput('disabled', true);
    r.fixture.detectChanges();
    const focus = vi.spyOn(r.editor.view, 'focus');
    r.editor.view.dom.blur();
    r.fixture.componentRef.setInput('disabled', false);
    r.fixture.detectChanges();
    runFrames();
    expect(focus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(r.editor.view.dom);
  });

  it('参数框停用又恢复后，焦点回到原来的参数框，不跳到正文', async () => {
    const r = await rig(fields);
    document.body.append(r.element);
    const runFrames = captureFrames();
    const input = r.element.querySelector<HTMLInputElement>('.prompt-field input')!;
    input.focus();
    r.fixture.componentRef.setInput('disabled', true);
    r.fixture.detectChanges();
    // 浏览器会让停用的输入框失去焦点，测试环境不会：借另一个控件把焦点放回页面
    const other = document.createElement('button');
    document.body.append(other);
    other.focus();
    other.remove();
    expect(document.activeElement).toBe(document.body);
    r.fixture.componentRef.setInput('disabled', false);
    r.fixture.detectChanges();
    runFrames();
    expect(document.activeElement).toBe(input);
  });

  it('输入法还没选完字就要存的时候，把参数框里已有的字先交出来', async () => {
    const r = await rig(fields);
    const input = r.element.querySelector<HTMLInputElement>('.prompt-field input')!;
    input.dispatchEvent(new Event('compositionstart'));
    input.value = '燕麦拿铁';
    input.dispatchEvent(new Event('input'));
    r.component.finishTyping();
    expect(r.changed).toHaveBeenLastCalledWith(expect.objectContaining({ values: { subject: '燕麦拿铁' } }));
    expect(input.value).toBe('燕麦拿铁');
    // 有的浏览器过一会儿才通知选字结束，这时可能已经换了副本
    input.value = '晚到的字';
    input.dispatchEvent(new Event('compositionend'));
    expect(r.changed).toHaveBeenCalledOnce();
  });

  it('输入法选字途中别处更新了草稿，不把没选完的字交出去', async () => {
    const r = await rig(fields);
    const input = r.element.querySelector<HTMLInputElement>('.prompt-field input')!;
    input.dispatchEvent(new Event('compositionstart'));
    input.value = 'yanmai';
    r.fixture.componentRef.setInput('state', { ...structuredClone(fields), values: { subject: '狗' } });
    r.fixture.detectChanges();
    expect(r.changed).not.toHaveBeenCalled();
    expect(input.value).toBe('yanmai');
    input.dispatchEvent(new Event('compositionend'));
    expect(r.changed).toHaveBeenLastCalledWith(expect.objectContaining({ values: { subject: 'yanmai' } }));
  });

  it.each(['正文', '参数框'])('要换副本却没换成时，焦点回到原来的%s', async where => {
    const r = await rig(fields);
    document.body.append(r.element);
    const runFrames = captureFrames();
    const target = where === '正文' ? r.editor.view.dom : r.element.querySelector<HTMLElement>('.prompt-field input')!;
    target.focus();
    expect(document.activeElement).toBe(target);
    r.component.finishTyping();
    expect(document.activeElement).toBe(document.body);
    r.fixture.componentRef.setInput('disabled', true);
    r.fixture.detectChanges();
    r.fixture.componentRef.setInput('disabled', false);
    r.fixture.detectChanges();
    runFrames();
    expect(document.activeElement).toBe(target);
  });

  it.each(['正文', '参数框'])('真的换了副本以后，焦点不再回到%s，接着打的字不会进新的那份', async where => {
    const r = await rig(fields);
    document.body.append(r.element);
    const runFrames = captureFrames();
    const target = where === '正文' ? r.editor.view.dom : r.element.querySelector<HTMLElement>('.prompt-field input')!;
    target.focus();
    r.component.finishTyping();
    r.fixture.componentRef.setInput('disabled', true);
    r.fixture.detectChanges();
    r.component.forgetFocus();
    r.fixture.componentRef.setInput('disabled', false);
    r.fixture.detectChanges();
    runFrames();
    expect(document.activeElement).toBe(document.body);
  });

  it('选字途中被停用，浏览器没通知选字结束，恢复后把字交出来，接着打的也算', async () => {
    const r = await rig(fields);
    const input = r.element.querySelector<HTMLInputElement>('.prompt-field input')!;
    input.dispatchEvent(new Event('compositionstart'));
    input.value = '燕麦';
    input.dispatchEvent(new Event('input'));
    for (const disabled of [true, false]) {
      r.fixture.componentRef.setInput('disabled', disabled);
      r.fixture.detectChanges();
    }
    expect(r.changed).toHaveBeenLastCalledWith(expect.objectContaining({ values: { subject: '燕麦' } }));
    input.value = '燕麦拿铁';
    input.dispatchEvent(new Event('input'));
    expect(r.changed).toHaveBeenLastCalledWith(expect.objectContaining({ values: { subject: '燕麦拿铁' } }));
  });

  it.each(['正文', '参数框'])('焦点还没放回%s又被停用，这期间用了别的控件就不再抢', async where => {
    const r = await rig(fields);
    const other = document.createElement('button');
    document.body.append(r.element, other);
    const runFrames = captureFrames();
    const target = where === '正文' ? r.editor.view.dom : r.element.querySelector<HTMLElement>('.prompt-field input')!;
    target.focus();
    r.component.finishTyping();
    for (const disabled of [true, false, true]) {
      r.fixture.componentRef.setInput('disabled', disabled);
      r.fixture.detectChanges();
    }
    runFrames();
    other.focus();
    r.fixture.componentRef.setInput('disabled', false);
    r.fixture.detectChanges();
    runFrames();
    expect(document.activeElement).toBe(other);
  });

  it('参数框的焦点还没放回去又被停用，下次恢复时再放', async () => {
    const r = await rig(fields);
    document.body.append(r.element);
    const runFrames = captureFrames();
    const input = r.element.querySelector<HTMLInputElement>('.prompt-field input')!;
    input.focus();
    r.component.finishTyping();
    for (const disabled of [true, false, true]) {
      r.fixture.componentRef.setInput('disabled', disabled);
      r.fixture.detectChanges();
    }
    runFrames();
    expect(document.activeElement).toBe(document.body);
    r.fixture.componentRef.setInput('disabled', false);
    r.fixture.detectChanges();
    runFrames();
    expect(document.activeElement).toBe(input);
  });

  it('输入法选字时被停用，选到一半的字也交出来，不等恢复', async () => {
    const r = await rig(fields);
    const input = r.element.querySelector<HTMLInputElement>('.prompt-field input')!;
    input.dispatchEvent(new Event('compositionstart'));
    input.value = '燕麦拿铁';
    r.fixture.componentRef.setInput('disabled', true);
    r.fixture.detectChanges();
    input.dispatchEvent(new Event('compositionend'));
    expect(input.value).toBe('燕麦拿铁');
    expect(r.changed).toHaveBeenLastCalledWith(expect.objectContaining({ values: { subject: '燕麦拿铁' } }));
  });

  it('does not restore disabled-editor focus over another control selected by the user', async () => {
    const r = await rig();
    document.body.append(r.element);
    const runFrames = captureFrames();
    r.editor.view.focus();
    r.fixture.componentRef.setInput('disabled', true);
    r.fixture.detectChanges();
    const other = document.createElement('button');
    r.element.append(other);
    other.focus();
    const focus = vi.spyOn(r.editor.view, 'focus');
    r.fixture.componentRef.setInput('disabled', false);
    r.fixture.detectChanges();
    runFrames();
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(other);
  });

  it('retains one focus request when a save disables the editor at the animation boundary', async () => {
    const r = await rig();
    document.body.append(r.element);
    const runFrames = captureFrames();
    const focus = vi.spyOn(r.editor.view, 'focus');
    r.component.focus();
    r.fixture.detectChanges();
    r.fixture.componentRef.setInput('disabled', true);
    r.fixture.detectChanges();
    runFrames();
    expect(focus).not.toHaveBeenCalled();

    r.fixture.componentRef.setInput('disabled', false);
    r.fixture.detectChanges();
    runFrames();
    expect(focus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(r.editor.view.dom);
  });

  it('keeps a native parameter focused while an early focus request waits for its animation frame', async () => {
    const runFrames = captureFrames();
    const r = loadingRig(fields);
    r.component.focus();
    r.resolve();
    await vi.waitFor(() => expect(r.component.ready()).toBe(true));
    const editor = Reflect.get(r.component, 'editor') as Editor;
    const focus = vi.spyOn(editor.view, 'focus');
    const input = r.fixture.nativeElement.querySelector('.prompt-field input') as HTMLInputElement;
    input.focus();
    runFrames();
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
  });

  it('drops early focus when the editor becomes disabled before initialization completes', async () => {
    const runFrames = captureFrames();
    const r = loadingRig();
    r.component.focus();
    r.fixture.componentRef.setInput('disabled', true);
    r.fixture.detectChanges();
    r.resolve();
    await vi.waitFor(() => expect(r.component.ready()).toBe(true));
    const editor = Reflect.get(r.component, 'editor') as Editor;
    const focus = vi.spyOn(editor.view, 'focus');
    runFrames();
    expect(focus).not.toHaveBeenCalled();
  });

  it('does not create an editor after the component is destroyed while loading', async () => {
    let resolve!: (value: typeof runtime) => void;
    vi.mocked(assets.loadPromptEditor).mockReturnValue(
      new Promise(yes => {
        resolve = yes;
      })
    );
    const fixture = TestBed.createComponent(PromptInput);
    fixture.componentRef.setInput('state', plainPrompt('保留正文'));
    fixture.detectChanges();
    const component = fixture.componentInstance;
    component.focus();
    await component.initialize();
    expect(assets.loadPromptEditor).toHaveBeenCalledTimes(1);
    fixture.destroy();
    resolve(runtime);
    await Promise.resolve();
    expect(component.ready()).toBe(false);
    expect(Reflect.get(component, 'editor')).toBeUndefined();
    await component.initialize();
    expect(assets.loadPromptEditor).toHaveBeenCalledTimes(1);
  });

  it('does not load browser assets during server rendering', async () => {
    TestBed.configureTestingModule({ providers: [{ provide: PLATFORM_ID, useValue: 'server' }] });
    const fixture = TestBed.createComponent(PromptInput);
    fixture.componentRef.setInput('state', plainPrompt('服务端正文'));
    fixture.detectChanges();
    await fixture.componentInstance.initialize();
    fixture.componentInstance.focus();
    expect(assets.loadPromptEditor).not.toHaveBeenCalled();
    expect(fixture.componentInstance.ready()).toBe(false);
  });
});
