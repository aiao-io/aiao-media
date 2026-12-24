import { computed, DestroyRef, effect, inject, signal, untracked, type Signal } from '@angular/core';
import { OpsSession, type OpsFailure } from './ops-session';

/** 最近一次读取成功的结果，连同它是用什么条件、哪一页读出来的。 */
export interface RemoteView<Q, R> {
  readonly query: Q;
  readonly page: number;
  readonly data: R;
}
export interface RemoteList<Q, R> {
  readonly view: Signal<RemoteView<Q, R> | null>;
  readonly loading: Signal<boolean>;
  readonly failure: Signal<OpsFailure | null>;
  readonly pages: Signal<number>;
  /** 换条件，从第一页读起。传 null 表示现在没有要读的内容。 */
  search(query: Q | null): Promise<void>;
  go(page: number): Promise<void>;
  /** 再读一次最近请求的那一页，不一定是正在显示的那一页。 */
  reload(): Promise<void>;
}

/**
 * 服务端分页的列表，读取失败时保留上一次的内容。
 *
 * @remarks
 * 没有用 `@aiao/rx-model` 的列表控制器：它一翻页就清空记录，新的一页读不到时页面会变空。
 * 账号或权限变化时清空并重新读取，在途的结果作废。
 */
export function injectRemoteList<Q, R>(options: {
  readonly limit: number;
  readonly query: Q | null;
  load(query: Q, page: { page: number; limit: number; signal: AbortSignal }): Promise<R>;
  /** 总条数，用来算页数；不分页的读取不用给 */
  total?(data: R): number;
}): RemoteList<Q, R> {
  const session = inject(OpsSession);
  const view = signal<RemoteView<Q, R> | null>(null);
  const loading = signal(false);
  const failure = signal<OpsFailure | null>(null);
  let wanted = options.query === null ? null : { query: options.query, page: 1 };
  let turn = new AbortController();

  const cancel = () => {
    turn.abort();
    turn = new AbortController();
    loading.set(false);
  };
  const read = async (): Promise<void> => {
    cancel();
    const owner = session.owner();
    if (!owner || !wanted) return;
    const { query, page } = wanted;
    const { signal: current } = turn;
    const stale = () => current.aborted || session.owner() !== owner;
    loading.set(true);
    try {
      const data = await options.load(query, { page, limit: options.limit, signal: current });
      if (stale()) return;
      view.set({ query, page, data });
      failure.set(null);
    } catch (error) {
      if (!stale()) failure.set(session.fail(error));
    } finally {
      if (!current.aborted) loading.set(false);
    }
  };
  const clear = () => {
    view.set(null);
    failure.set(null);
  };

  effect(() => {
    session.owner();
    untracked(() => {
      clear();
      void read();
    });
  });
  inject(DestroyRef).onDestroy(cancel);

  return {
    view: view.asReadonly(),
    loading: loading.asReadonly(),
    failure: failure.asReadonly(),
    pages: computed(() => {
      const current = view();
      return current ? Math.max(1, Math.ceil((options.total?.(current.data) ?? 0) / options.limit)) : 1;
    }),
    search: query => {
      wanted = query === null ? null : { query, page: 1 };
      if (query === null) clear();
      return read();
    },
    go: page => {
      if (wanted) wanted = { ...wanted, page };
      return read();
    },
    reload: read
  };
}
