import { signal } from '@angular/core';
import { ProductClient, type ProductAuthorization } from '../product-client';
import type { ConsoleAccess, ConsoleRole } from './console-access';

export const operator = '10000000-0000-4000-8000-000000000001';
export const member = '10000000-0000-4000-8000-000000000002';

/** 运营页面的测试外壳：账号和角色可以随时改，请求全部由测试接管。 */
export function fakeAccess(mode?: 'platform-sso') {
  const identity = signal<{ id: string; email: string } | null>({ id: operator, email: 'owner@example.test' });
  const role = signal<ConsoleRole | null | undefined>('admin');
  const client = new ProductClient(
    async () =>
      ({
        config: { url: 'https://account.example', anonKey: 'fixture-public-key', mode },
        userId: identity()?.id,
        session: { access_token: 'fixture-session' }
      }) as ProductAuthorization
  );
  return { client, identity, role } satisfies ConsoleAccess;
}

/** 由测试决定何时返回的请求。 */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}
