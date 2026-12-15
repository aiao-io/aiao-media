import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProductApiError } from './product-http.ts';
import { reportFilter } from './product-reports.ts';

const filter = (query: string) => reportFilter(new URL(`https://app.example.test/api/admin/tasks?${query}`));
const rejected = (pattern: RegExp) => (error: unknown) =>
  error instanceof ProductApiError && error.status === 400 && pattern.test(error.message);

test('任务报表筛选：合法的账号、模型、通道、状态和带时区的时间窗原样转成 PostgREST 条件', () => {
  const user = '10000000-0000-4000-8000-000000000001';
  const query = filter(
    `userId=${user}&model=gpt-image:1&channel=proxy&status=needs_review&from=2026-12-01T00:00:00Z&to=2026-12-02T08:00:00%2B08:00&page=3`
  );
  assert.equal(query.get('owner_id'), `eq.${user}`);
  assert.equal(query.get('model'), 'eq.gpt-image:1');
  assert.equal(query.get('channel'), 'eq.proxy');
  assert.equal(query.get('status'), 'eq.needs_review');
  assert.deepEqual(query.getAll('started_at'), ['gte.2026-12-01T00:00:00.000Z', 'lt.2026-12-02T00:00:00.000Z']);
  assert.equal(query.get('offset'), '200');
  assert.equal(filter('').get('offset'), '0');
});

test('任务报表筛选：每类非法参数都被拒绝，不拼进查询', () => {
  for (const query of ['userId=me', 'model=bad%20model', 'channel=email', 'status=done'])
    assert.throws(() => filter(query), rejected(/筛选参数无效/), query);
  for (const query of ['from=2026-12-01', 'to=2026-13-40T00:00:00Z'])
    assert.throws(() => filter(query), rejected(/时区/), query);
  for (const query of ['page=0', 'page=1.5', 'page=100001'])
    assert.throws(() => filter(query), rejected(/分页无效/), query);
});
