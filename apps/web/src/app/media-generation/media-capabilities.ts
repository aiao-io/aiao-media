import { validateMediaCapabilityCatalog, type MediaCapabilityCatalog } from '@aiao-media/api-contracts';
import { apiEndpoint } from '../../platform/local-backend';

/** 平台现在开放的音视频能力。读不到或内容无效时抛错。 */
export async function readMediaCapabilities(signal: AbortSignal): Promise<MediaCapabilityCatalog> {
  const response = await fetch(apiEndpoint('/api/media/capabilities'), {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal
  });
  if (!response.ok) throw new Error('媒体能力目录读取失败。');
  return validateMediaCapabilityCatalog(await response.json());
}
