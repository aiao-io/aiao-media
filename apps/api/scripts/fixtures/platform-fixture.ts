import type { WorkerEnv } from '../../src/worker-env.ts';

export const fixtureOwner = '00000000-0000-4000-8000-000000000001';
export const fixtureProvider = 'https://provider.example.test/v1';
export const fixtureModel = {
  id: 'standard',
  name: '平台生图',
  baseUrl: fixtureProvider,
  model: 'private-image-model',
  secret: 'MEDIA_IMAGE_KEY',
  credits: 3
};

/** 结构完整的 PNG，像素是假的：服务端只查格式、尺寸和分段，不解码。`mark` 用来在密文外面找它有没有泄露。 */
export function fixtureImage(width = 1024, height = 1024, mark = 'private-image-pixels'): string {
  const chunk = (type: string, data: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    return Buffer.concat([size, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', Buffer.from(mark, 'latin1')),
    chunk('IEND', Buffer.alloc(0))
  ]).toString('base64');
}

/** 为任务测试提供可观察账本和受限账号服务，真实 SQL 并发由数据库套件验证。 */
export function platformFixture() {
  const holds = new Map<string, { state: string; cost: number; usage: (string | null)[] }>();
  const ledger = { balance: 10, reserved: 0, charges: 0, disabled: false };
  const images = { limit: 3, generating: new Set<string>() };
  const env: WorkerEnv = {
    MEDIA_SUPABASE_URL: 'https://account.example.test',
    MEDIA_SUPABASE_ANON_KEY: 'fixture-public',
    MEDIA_SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-private',
    MEDIA_PLATFORM_MODELS: JSON.stringify([fixtureModel]),
    MEDIA_IMAGE_KEY: 'fixture-model-private',
    ALLOWED_PROVIDER_BASE_URLS: JSON.stringify([fixtureProvider])
  };
  const backendFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init),
      path = new URL(request.url).pathname;
    if (path === '/auth/v1/user')
      return request.headers.get('authorization') === 'Bearer fixture-session' ?
          Response.json({ id: fixtureOwner })
        : Response.json({}, { status: 401 });
    if (path === '/rest/v1/media_platform_configuration') {
      const configured = (raw: string | undefined, key: string): unknown[] => {
        let value: unknown;
        try {
          value = JSON.parse(raw ?? '[]');
        } catch {
          value = [];
        }
        if (!Array.isArray(value)) {
          const row =
            value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
          value = row[key];
        }
        return Array.isArray(value) ?
            value.map(entry => {
              if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
              const row = entry as Record<string, unknown>;
              return typeof row['secret'] === 'string' ? { ...row, apiKey: env[row['secret']] } : row;
            })
          : [];
      };
      return Response.json([
        {
          revision: 1,
          models: configured(env.MEDIA_PLATFORM_MODELS, 'models'),
          capabilities: configured(env.MEDIA_PLATFORM_CAPABILITIES, 'capabilities')
        }
      ]);
    }
    if (path === '/rest/v1/media_accounts') return Response.json([{ disabled: ledger.disabled }]);
    if (!path.startsWith('/rest/v1/rpc/media_')) throw new Error('Unexpected fixture backend endpoint');
    const value = (await request.json()) as Record<'p_operation' | 'p_model_id' | 'p_model_label', string | null> & {
      p_task: string;
      p_cost: number;
    };
    const hold = holds.get(value.p_task);
    const usage = [value.p_operation, value.p_model_id, value.p_model_label];
    if (path.endsWith('/media_generation_limits')) return Response.json({ imageLimit: images.limit });
    if (path.endsWith('/media_reserve_generation')) {
      if (hold) return Response.json({ state: hold.state });
      if (ledger.balance - ledger.reserved < value.p_cost) return Response.json({ code: 'PT402' }, { status: 402 });
      if (['text-to-image', 'reference-image'].includes(value.p_operation ?? '')) {
        if (images.generating.size >= images.limit) return Response.json({ code: 'PT429' }, { status: 429 });
        images.generating.add(value.p_task);
      }
      ledger.reserved += value.p_cost;
      holds.set(value.p_task, { state: 'reserved', cost: value.p_cost, usage });
      return Response.json({ state: 'reserved' });
    }
    if (path.endsWith('/media_finish_generation')) {
      if (!hold) return Response.json({ code: 'PT404' }, { status: 404 });
      images.generating.delete(value.p_task);
      return Response.json({ state: hold.state });
    }
    if (path.endsWith('/media_settle_credits')) {
      if (!hold || hold.state === 'released') return Response.json({ code: 'PT409' }, { status: 409 });
      if (hold.state !== 'charged') {
        ledger.balance -= hold.cost;
        ledger.reserved -= hold.cost;
        ledger.charges++;
        hold.state = 'charged';
        images.generating.delete(value.p_task);
      }
      return Response.json({ state: hold.state });
    }
    if (path.endsWith('/media_abort_task')) {
      if (hold?.state === 'reserved') ledger.reserved -= hold.cost;
      const next = hold?.state === 'charged' ? hold : { state: 'released', cost: value.p_cost, usage };
      holds.set(value.p_task, next);
      images.generating.delete(value.p_task);
      return Response.json({ state: next.state });
    }
    throw new Error('Unexpected fixture ledger operation');
  };
  return { env, ledger, holds, images, backendFetch };
}
