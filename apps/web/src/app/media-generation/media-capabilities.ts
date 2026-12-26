import { validateMediaCapabilityCatalog, type MediaCapabilityCatalog } from '@aiao-media/api-contracts';
import { apiEndpoint } from '../../platform/local-backend';

/** 平台现在开放的音视频能力。读不到、内容无效，或者 15 秒还没有读完时抛错。 */
export async function readMediaCapabilities(signal: AbortSignal): Promise<MediaCapabilityCatalog> {
  signal.throwIfAborted();
  // 旧版桌面端 WebKit 没有 AbortSignal.any，这里自己转发
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, 15_000);
  try {
    const response = await fetch(apiEndpoint('/api/media/capabilities'), {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal
    });
    if (!response.ok) throw new Error('媒体能力目录读取失败。');
    return validateMediaCapabilityCatalog(await response.json());
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}
