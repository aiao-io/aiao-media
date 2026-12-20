import { ASR_AUDIO_MAX_BYTES } from '@aiao-media/api-contracts';
import { reject } from './product-http.ts';
import type { RelayResultStore } from './worker-env.ts';

interface TemporaryInput {
  bytes: Uint8Array<ArrayBuffer>;
  metadata: Record<string, string>;
  expires: number;
  timer: NodeJS.Timeout;
}

/** 单进程 Node 只在上传与派发之间暂存原音频。重启后未提交的引用失效，原音频不进入任务库或备份。 */
export function nodeMediaInputs(maxBytes = 4 * ASR_AUDIO_MAX_BYTES) {
  const objects = new Map<string, TemporaryInput>();
  let used = 0;
  function remove(key: string) {
    const entry = objects.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    used -= entry.bytes.byteLength;
    objects.delete(key);
  }
  function current(key: string) {
    const entry = objects.get(key);
    if (entry && entry.expires <= Date.now()) {
      remove(key);
      return;
    }
    return entry;
  }
  const store: RelayResultStore = {
    async put(key, bytes, options) {
      const metadata = options?.customMetadata;
      const expires = Date.parse(metadata?.['expiresAt'] ?? '');
      const delay = expires - Date.now();
      if (!metadata?.['ownerId'] || !Number.isFinite(delay) || delay <= 0) reject(400, '音频引用无效。');
      if (objects.has(key)) reject(409, '音频引用已存在。');
      if (objects.size >= 256 || used + bytes.byteLength > maxBytes) reject(429, '临时音频存储已满，请稍后重试。');
      const timer = setTimeout(() => remove(key), delay);
      timer.unref();
      objects.set(key, { bytes: bytes.slice(), metadata: { ...metadata }, expires, timer });
      used += bytes.byteLength;
    },
    async get(key) {
      const entry = current(key);
      return entry ? { body: new Response(entry.bytes).body!, customMetadata: { ...entry.metadata } } : null;
    },
    async head(key) {
      const entry = current(key);
      return entry ? { size: entry.bytes.byteLength, customMetadata: { ...entry.metadata } } : null;
    },
    async delete(key) {
      remove(key);
    }
  };
  return {
    store,
    close: () => {
      for (const key of objects.keys()) remove(key);
    }
  };
}
