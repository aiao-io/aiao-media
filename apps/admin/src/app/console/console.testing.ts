import { signal } from '@angular/core';
import type { AuthSession } from '@rx-admin-template/collaboration/auth';
import type { AdminAccountIdentity } from '../admin-profile';
import type { ConsoleRole } from '../ops/console-access';
import { ConsoleAccount } from './console-account';
import type { ConsoleSession } from './console-session';
import type { Installation } from './installation';

/** 装好的独立部署。 */
export const STANDALONE: Installation = {
  status: {
    initialized: true,
    bootstrapRequired: false,
    managed: true,
    auth: { url: 'https://media.example.test', anonKey: 'anon-key' }
  } as Installation['status'],
  sso: null,
  preview: false
};

/** 联合部署：用平台统一登录。 */
export const JOINT: Installation = {
  ...STANDALONE,
  sso: { appId: 'aiao-media' } as Installation['sso']
};

/** 还没有初始化的部署。 */
export const EMPTY: Installation = {
  ...STANDALONE,
  status: { ...STANDALONE.status, initialized: false, bootstrapRequired: true }
};

/** 单测用的会话：只有后台用到的那几个成员，换账号用 {@link FakeSession.become}。 */
export class FakeSession extends EventTarget {
  user: { id: string; email: string } | null = null;
  /** 本机存着登录状态的账号：和真的会话一样，`initialize()` 之前 `user` 还是空的。 */
  stored: string | null = null;
  initialized = 0;
  /** 最近一次有没有连上账号服务。 */
  online = true;
  /** 恢复联网时账号服务确认出来的账号；和真的会话一样，断网时过期的登录要到这时才恢复。 */
  renewed: string | null = null;
  reconnects = 0;
  /** 调过哪些退出方法，按先后。 */
  readonly exits: string[] = [];

  async initialize(): Promise<void> {
    this.initialized += 1;
    const { stored } = this;
    this.stored = null;
    if (stored) this.become(stored);
  }

  async reconnect(): Promise<void> {
    this.reconnects += 1;
    this.online = navigator.onLine;
    if (this.online && this.renewed) this.become(this.renewed);
    this.dispatchEvent(new Event('change'));
  }

  async logout(): Promise<void> {
    this.exits.push('logout');
    this.become(null);
  }

  signOut(): void {
    this.exits.push('signOut');
    this.become(null);
  }

  become(id: string | null): void {
    this.user = id ? { id, email: `${id}@example.test` } : null;
    this.dispatchEvent(new Event('identity'));
  }
}

/** 单测用的登录和账号：安装状态、会话和账号函数的结果都可以换。 */
export function fakeConsole(installation: Installation | Error = STANDALONE) {
  const session = new FakeSession();
  const reply = { value: { role: 'admin', workbench: true } as Partial<AdminAccountIdentity> | Error };
  const profile = { name: null as string | null | Error };
  const state = { installation };
  const answer = async (): Promise<Installation> => {
    if (state.installation instanceof Error) throw state.installation;
    gate.installation.set(state.installation);
    return state.installation;
  };
  const gate = {
    session: session as unknown as AuthSession,
    installation: signal<Installation | null>(null),
    notice: signal(''),
    load: answer,
    reload: answer,
    authorization: async () => ({ userId: session.user?.id })
  };
  const account = new ConsoleAccount(gate.session, {
    adminAccountIdentity: async () => {
      if (reply.value instanceof Error) throw reply.value;
      return {
        userId: session.user?.id ?? '',
        email: null,
        createdAt: '2026-01-01T00:00:00Z',
        lastSignInAt: null,
        ...reply.value
      };
    },
    adminProfile: async () => {
      if (profile.name instanceof Error) throw profile.name;
      return {
        userId: session.user?.id ?? '',
        displayName: profile.name,
        revision: 1,
        updatedAt: null,
        adminEnabled: true,
        accessDisabled: false
      };
    }
  });
  return {
    session,
    account,
    gate: gate as unknown as ConsoleSession,
    /** 换账号函数的结果，或让它失败。 */
    answerWith: (value: Partial<AdminAccountIdentity> | Error) => (reply.value = value),
    install: (value: Installation | Error) => (state.installation = value),
    /** 换管理员资料里的名称，或让它读不出来。 */
    nameIs: (value: string | null | Error) => (profile.name = value),
    /** 登录成某个角色，并等账号核对完。 */
    async signInAs(role: ConsoleRole | null, workbench = true, id = 'alice', capabilities = false) {
      reply.value = { role, workbench, capabilities };
      session.become(id);
      await account.ready();
    }
  };
}
