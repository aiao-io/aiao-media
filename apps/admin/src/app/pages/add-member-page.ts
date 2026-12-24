import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import type { RoleId } from '@rx-admin-template/collaboration/auth';
import { roleLabel } from '@rx-admin-template/collaboration/auth';
import { addMember, findCandidates } from '../console/add-member';
import { CONSOLE_SESSION } from '../console/console-session';
import { submit } from '../console/public-page';
import { CONSOLE_ACCESS, isDenied } from '../ops/console-access';
import type { ConsoleUser } from '../product-client-console';

/** 五个角色各能做什么，按权限从多到少。 */
const ROLES: readonly { readonly id: RoleId; readonly help: string }[] = [
  { id: 'admin', help: '管理成员、权限和主干保护，能用运营页面，也能做合并者的全部工作' },
  { id: 'merger', help: '编辑、评论、审核，能把修改合并到主干' },
  { id: 'editor', help: '编辑模板、推送自己的分支并送审，可以评论' },
  { id: 'reviewer', help: '查看和评论，批准或退回修改，不能编辑' },
  { id: 'viewer', help: '只能查看' }
];

/** 添加成员：找到已有的账号，选角色，直接加入工作台。没有邀请链接。 */
@Component({
  selector: 'app-add-member-page',
  imports: [FormsModule, RouterLink],
  host: { class: 'page-host gap-4 overflow-auto p-4' },
  template: `<header>
      <h2 class="text-lg font-semibold">添加成员</h2>
      <p class="text-base-content/70 mt-1 text-sm">
        把已经注册、邮箱已验证的账号加进协作工作台。加入后对方就能登录后台。改角色和移出成员在
        <a class="link" routerLink="/members">成员与权限</a>
        。
      </p>
    </header>
    @if (message()) {
      <p class="alert alert-warning alert-soft text-base-content" role="alert">{{ message() }}</p>
    }
    @if (added()) {
      <p class="alert alert-success alert-soft text-base-content" role="status">{{ added() }}</p>
    }
    <form class="flex flex-wrap items-end gap-3" (ngSubmit)="search()" role="search">
      <label class="flex flex-col gap-1 text-sm">
        邮箱或账号标识
        <input class="input input-sm w-72" [(ngModel)]="text" maxlength="254" name="search" required type="search" />
      </label>
      <button class="btn btn-primary btn-sm" [disabled]="busy() || !text.trim()" type="submit">查找账号</button>
    </form>
    @if (candidates(); as accounts) {
      <form class="flex max-w-2xl flex-col gap-4" (ngSubmit)="add()">
        <fieldset class="flex flex-col gap-2" [disabled]="busy()">
          <legend class="mb-1 text-sm font-semibold">选择账号</legend>
          <!-- 停用的账号写 attr.disabled：同名单选共用一个表单控件，用 [disabled] 会把整组都禁掉 -->
          @for (account of accounts; track account.id) {
            <label class="flex items-center gap-2 text-sm">
              <input
                class="radio radio-sm"
                [(ngModel)]="target"
                [attr.disabled]="account.disabled ? '' : null"
                [value]="account.id"
                name="target"
                type="radio"
              />
              <span class="break-all">{{ account.email || account.id }}</span>
              @if (account.displayName) {
                <span class="text-base-content/70">{{ account.displayName }}</span>
              }
              @if (account.disabled) {
                <span class="badge badge-sm">已停用</span>
              }
            </label>
          } @empty {
            <p class="text-sm" role="status">
              {{
                joint ? '没有找到。只列出本组织里有媒体管理权限的账号。' : (
                  '没有找到账号。对方要先在用户端注册并验证邮箱。'
                )
              }}
            </p>
          }
        </fieldset>
        @if (accounts.length) {
          <fieldset class="flex flex-col gap-2" [disabled]="busy()">
            <legend class="mb-1 text-sm font-semibold">选择角色</legend>
            @for (role of roles; track role.id) {
              <label class="flex items-start gap-2 text-sm">
                <input class="radio radio-sm" [(ngModel)]="selected" [value]="role.id" name="role" type="radio" />
                <span>
                  {{ label(role.id) }}
                  <span class="text-base-content/70 block text-xs">{{ role.help }}</span>
                </span>
              </label>
            }
          </fieldset>
          <button class="btn btn-primary btn-sm self-start" [disabled]="busy() || !target" type="submit">
            {{ busy() ? '正在添加…' : '添加成员' }}
          </button>
        }
      </form>
    }`
})
export default class AddMemberPage {
  private readonly access = inject(CONSOLE_ACCESS);
  private readonly console = inject(CONSOLE_SESSION);
  /** 联合部署的账号由平台管，不在用户端注册 */
  readonly joint = Boolean(this.console.installation()?.sso);
  readonly roles = ROLES;
  readonly label = roleLabel;
  readonly busy = signal(false);
  readonly message = signal('');
  readonly added = signal('');
  readonly candidates = signal<readonly ConsoleUser[] | null>(null);
  text = '';
  target = '';
  selected: RoleId = 'editor';

  search(): Promise<void> {
    this.added.set('');
    return this.submit(async () => {
      this.target = '';
      this.candidates.set(await findCandidates(this.access.client, this.text));
    });
  }

  add(): Promise<void> {
    const account = this.candidates()?.find(item => item.id === this.target);
    if (!account) return Promise.resolve();
    const role = this.selected;
    this.added.set('');
    return this.submit(async () => {
      await addMember(await this.console.authorization(), account.id, role);
      this.candidates.set(null);
      this.text = this.target = '';
      this.added.set(`已把 ${account.email ?? account.id} 加为${roleLabel(role)}。`);
    });
  }

  private submit(operation: () => Promise<void>): Promise<void> {
    return submit(this, async () => {
      try {
        await operation();
      } catch (error) {
        if (isDenied(error)) void this.access.check();
        throw error;
      }
    });
  }
}
