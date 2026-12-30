import { isPlatformBrowser } from '@angular/common';
import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  PLATFORM_ID,
  ViewEncapsulation,
  afterRenderEffect,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild
} from '@angular/core';
import type { Editor, JSONContent } from '@tiptap/core';
import { loadPromptEditor } from './prompt-assets';
import { schedulePromptFocus } from './prompt-focus';
import { plainPrompt, serializePrompt, type PromptNode, type PromptState } from './prompt-state';

@Component({
  selector: 'app-prompt-input',
  template: ` <div class="prompt-input">
    <div class="prompt-editor-host" #host></div>
    @if (error()) {
      <p role="alert">{{ error() }}</p>
      <pre tabindex="0">{{ serialized().text }}</pre>
      @for (field of state().fields; track field.id) {
        <p>{{ field.label }}：{{ state().values[field.id] || '未填写' }}</p>
      }
      <button (click)="initialize()" type="button">重试输入编辑器</button>
    }
    <div class="prompt-input-tools">
      <button [disabled]="!ready() || disabled()" (click)="undo()" type="button">撤销</button>
      <button [disabled]="!ready() || disabled()" (click)="redo()" type="button">重做</button>
      <button (click)="preview.set(!preview())" type="button">预览最终提示词</button>
      <button [disabled]="!ready() || !serialized().valid" (click)="copyFinal()" type="button">复制最终提示词</button>
      @if (state().fields.length) {
        <button [disabled]="disabled()" (click)="convertToPlain()" type="button">转为普通提示词</button>
      }
      <span data-testid="prompt-count">{{ serialized().text.length }} / 2000</span>
    </div>
    @if (serialized().issues.length && serialized().text.length) {
      <p class="prompt-input-issue" role="status">
        {{ serialized().issues.join('；') }}
      </p>
    }
    @if (preview()) {
      <pre class="prompt-final" aria-label="最终提示词预览" tabindex="0">{{ serialized().text }}</pre>
    }
    @if (message()) {
      <p role="status">{{ message() }}</p>
    }
  </div>`,
  styleUrl: './prompt-input.css',
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class PromptInput implements AfterViewInit, OnDestroy {
  private readonly platform = inject(PLATFORM_ID);
  private editor?: Editor;
  private lastState?: PromptState;
  private destroyed = false;
  private initializing = false;
  /** 停用前焦点在哪里，恢复后放回去。 */
  private focusTarget: 'editor' | HTMLInputElement | null = null;
  private readonly focusPending = signal(false);
  private caretAtEnd = false;
  /** 每个参数框结束选字的办法：输入法选到一半的字也交给编辑器。 */
  private readonly finishFields = new Set<() => void>();
  private historyBoundary?: () => void;
  readonly state = input.required<PromptState>();
  readonly disabled = input(false);
  readonly changed = output<PromptState>();
  readonly readiness = output<boolean>();
  /** 按了 Ctrl/⌘ + 回车，值是按下的时间，和 `performance.now()` 同一个起点。 */
  readonly submitted = output<number>();
  readonly host = viewChild.required<ElementRef<HTMLElement>>('host');
  readonly error = signal('');
  readonly ready = signal(false);
  readonly preview = signal(false);
  readonly message = signal('');
  constructor() {
    afterRenderEffect(() => {
      if (!this.focusPending() || !this.ready() || this.disabled()) return;
      const editor = this.editor;
      if (!editor) return;
      schedulePromptFocus(
        this.host().nativeElement,
        () => {
          if (this.destroyed || this.editor !== editor || this.disabled() || !this.focusPending()) return false;
          this.focusPending.set(false);
          return true;
        },
        () => {
          if (this.caretAtEnd) editor.commands.setTextSelection(editor.state.doc.content.size - 1);
          editor.view.focus();
        }
      );
    });
    effect(() => {
      const state = this.state(),
        disabled = this.disabled();
      if (!this.editor) return;
      const resumed = !disabled && !this.editor.isEditable;
      if (disabled && this.editor.isEditable) this.focusTarget = this.focusedPart(this.editor) ?? this.focusTarget;
      this.editor.setEditable(!disabled, false);
      // ProseMirror editability does not update native inputs inside node views.
      for (const input of this.host().nativeElement.querySelectorAll<HTMLInputElement>('.prompt-field input'))
        input.disabled = disabled;
      if (state !== this.lastState) {
        this.lastState = state;
        this.editor.commands.setContent(this.editorDocument(state), {
          emitUpdate: false
        });
        this.historyBoundary?.();
      }
      if (resumed) {
        // 停用时有的浏览器不通知选字结束，不补这一次，之后打的字都不算
        untracked(() => this.finishComposing());
        this.restoreFocus();
      }
    });
  }
  /** 要换副本了：让输入法马上结束选字，字交给现在这份，不会晚到新副本里。没换成时焦点还能放回来。 */
  finishTyping() {
    if (this.editor) this.focusTarget = this.focusedPart(this.editor);
    const active = document.activeElement;
    if (active instanceof HTMLElement && this.host().nativeElement.contains(active)) active.blur();
    // 有的浏览器失去焦点后过一会儿才通知选字结束
    this.finishComposing();
  }
  /** 换好副本了：焦点不放回来，不然接着打的字会进新的那份。 */
  forgetFocus() {
    this.focusTarget = null;
  }
  serialized() {
    return serializePrompt(this.state());
  }
  ngAfterViewInit() {
    if (isPlatformBrowser(this.platform)) void this.initialize();
  }
  ngOnDestroy() {
    this.destroyed = true;
    this.focusPending.set(false);
    this.editor?.destroy();
  }
  async initialize() {
    if (this.destroyed || this.initializing || !isPlatformBrowser(this.platform)) return;
    this.initializing = true;
    this.ready.set(false);
    this.readiness.emit(false);
    this.editor?.destroy();
    this.editor = undefined;
    try {
      const { Editor, Node, Document, Paragraph, Text, HardBreak, UndoRedo, closeHistory, EditorState } =
        await loadPromptEditor();
      if (this.destroyed) return;
      const fieldNode = Node.create({
        name: 'templateField',
        group: 'inline',
        inline: true,
        atom: true,
        selectable: false,
        addAttributes: () => ({
          fieldId: { default: '' },
          value: { default: '' }
        }),
        // Never trust HTML/paste as an application-declared parameter node.
        parseHTML: () => [],
        renderHTML: () => ['span', { class: 'prompt-field' }],
        addNodeView: () => {
          return ({ node, editor }) => {
            const dom = document.createElement('span');
            dom.className = 'prompt-field';
            dom.contentEditable = 'false';
            const label = document.createElement('span');
            const field = this.state().fields.find(value => value.id === node.attrs['fieldId']);
            label.textContent = `${field?.label ?? '未知字段'}${field?.required ? '*' : ''}：`;
            const input = document.createElement('input');
            input.type = 'text';
            input.value = node.attrs['value'];
            input.setAttribute('aria-label', `模板参数：${field?.label ?? '未知字段'}`);
            input.placeholder = field?.required ? '必填' : '可选';
            input.disabled = !editor.isEditable;
            const fieldId = node.attrs['fieldId'];
            const commit = () => {
              const transaction = editor.state.tr;
              editor.state.doc.descendants((current, pos) => {
                if (
                  current.type.name === 'templateField' &&
                  current.attrs['fieldId'] === fieldId &&
                  current.attrs['value'] !== input.value
                )
                  transaction.setNodeMarkup(pos, undefined, {
                    ...current.attrs,
                    value: input.value
                  });
              });
              // 组字结束后的同值 input 不能再创建一条撤销记录。
              if (!transaction.docChanged) return;
              editor.view.dispatch(closeHistory(transaction));
              editor.view.dispatch(closeHistory(editor.state.tr));
            };
            let composing = false;
            input.addEventListener('compositionstart', () => {
              composing = true;
            });
            // 选字途中被停用的，字是停用前打的，照样交出来
            const finish = () => {
              if (!composing) return;
              composing = false;
              commit();
            };
            input.addEventListener('compositionend', finish);
            input.addEventListener('input', () => {
              if (!composing && !this.disabled()) commit();
            });
            this.finishFields.add(finish);
            input.addEventListener('keydown', event => {
              if (!composing && this.submitKey(event)) return;
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && !composing) {
                event.preventDefault();
                if (event.shiftKey) editor.commands.redo();
                else editor.commands.undo();
              }
            });
            dom.append(label, input);
            return {
              dom,
              stopEvent: () => true,
              ignoreMutation: () => true,
              update: updated => {
                if (updated.type.name !== 'templateField' || updated.attrs['fieldId'] !== fieldId) return false;
                if (!composing && input.value !== updated.attrs['value']) input.value = updated.attrs['value'];
                input.disabled = this.disabled();
                return true;
              },
              destroy: () => this.finishFields.delete(finish)
            };
          };
        }
      });
      this.lastState = this.state();
      this.editor = new Editor({
        element: this.host().nativeElement,
        extensions: [Document, Paragraph, Text, HardBreak, UndoRedo, fieldNode],
        content: this.editorDocument(this.state()),
        editable: !this.disabled(),
        editorProps: {
          attributes: {
            role: 'textbox',
            'aria-label': '创意描述',
            'aria-multiline': 'true',
            class: 'prompt-editor',
            id: 'image-prompt'
          },
          handleDOMEvents: {
            // 在首页按住回车过来的，后面的重复不算在这里换行。iPad 和 Android 上 handleKeyDown 收到的回车
            // 是编辑器补发的，看不出是不是重复，所以要看原来的按键
            keydown: (_view, event) => {
              const held = this.caretAtEnd && event.key === 'Enter' && event.repeat;
              if (held) event.preventDefault();
              else this.caretAtEnd = false;
              return held;
            }
          },
          // 编辑器原来把这个组合键当成换行，要先接住
          handleKeyDown: (_view, event) => this.submitKey(event),
          handlePaste: (view, event) => {
            if (this.disabled()) return true;
            event.preventDefault();
            const text = event.clipboardData?.getData('text/plain') ?? '';
            if (!text) {
              this.message.set('未读取到可粘贴的文字，原输入已保留');
              return true;
            }
            if (text.length > 30000) {
              this.message.set('粘贴超过安全上限，原输入已保留');
              return true;
            }
            this.message.set('');
            // 一次粘贴独立撤销，保留紧邻的组字提交和后续输入。
            view.dispatch(closeHistory(view.state.tr.insertText(text)));
            view.dispatch(closeHistory(view.state.tr));
            return true;
          },
          handleDrop: () => true
        },
        onUpdate: ({ editor }) => {
          const document = editor.getJSON() as PromptNode;
          const values = { ...this.state().values };
          for (const paragraph of document.content ?? [])
            for (const node of paragraph.content ?? [])
              if (node.type === 'templateField' && node.attrs) values[node.attrs.fieldId] = node.attrs.value ?? '';
          const next = { document, fields: this.state().fields, values };
          this.lastState = next;
          this.changed.emit(next);
        }
      });
      this.historyBoundary = () => {
        if (this.editor) {
          const { doc, plugins } = this.editor.state;
          // External replacement starts a new editing session. closeHistory()
          // only separates undo groups and would still allow undoing into the
          // previous template with the new template's field definitions.
          this.editor.view.updateState(EditorState.create({ doc, plugins }));
        }
      };
      this.error.set('');
      this.ready.set(true);
      this.readiness.emit(true);
    } catch {
      this.error.set('编辑器初始化失败，当前正文与参数已保留；重试成功前不能生成。');
      this.ready.set(false);
      this.readiness.emit(false);
    } finally {
      this.initializing = false;
    }
  }
  /** 默认不动光标；`atEnd` 放到文字末尾，接着往下写。 */
  focus(atEnd = false) {
    if (this.destroyed || this.disabled()) return;
    this.caretAtEnd = atEnd;
    this.focusPending.set(true);
  }
  undo() {
    if (!this.disabled()) this.editor?.commands.undo();
  }
  redo() {
    if (!this.disabled()) this.editor?.commands.redo();
  }
  convertToPlain() {
    if (this.disabled() || !this.state().fields.length) return;
    this.changed.emit(plainPrompt(this.serialized().text));
    this.message.set('已转为普通提示词，当前正文已保留');
    this.focus();
  }
  async copyFinal() {
    const result = this.serialized();
    if (!this.ready() || !result.valid) return;
    try {
      await navigator.clipboard.writeText(result.text);
      this.message.set('最终提示词已复制');
    } catch {
      this.preview.set(true);
      this.message.set('复制失败，请在预览中手动选择正文');
    }
  }
  /** 是提交的组合键就处理掉。输入法组字时的不算，按住不放也只算一次。 */
  private submitKey(event: KeyboardEvent): boolean {
    if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey) || event.isComposing || event.keyCode === 229)
      return false;
    event.preventDefault();
    if (!event.repeat) this.submitted.emit(event.timeStamp);
    return true;
  }
  private finishComposing() {
    for (const finish of this.finishFields) finish();
  }
  private restoreFocus() {
    const target = this.focusTarget;
    if (!target) return;
    if (document.activeElement !== document.body) {
      this.focusTarget = null;
      return;
    }
    schedulePromptFocus(
      this.host().nativeElement,
      () => {
        // 又停用了：留到下次恢复
        if (this.destroyed || this.disabled() || this.focusTarget !== target) return false;
        this.focusTarget = null;
        return document.activeElement === document.body && (target === 'editor' || target.isConnected);
      },
      () => (target === 'editor' ? this.editor?.view.focus() : target.focus())
    );
  }
  private focusedPart(editor: Editor): 'editor' | HTMLInputElement | null {
    const active = document.activeElement;
    if (active === editor.view.dom) return 'editor';
    return active instanceof HTMLInputElement && editor.view.dom.contains(active) ? active : null;
  }
  private editorDocument(state: PromptState): JSONContent {
    const doc = structuredClone(state.document);
    for (const paragraph of doc.content ?? [])
      for (const node of paragraph.content ?? [])
        if (node.type === 'templateField' && node.attrs) node.attrs.value = state.values[node.attrs.fieldId] ?? '';
    return doc;
  }
}
