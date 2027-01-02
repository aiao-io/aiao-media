import type { ImageResponseProtocol } from '../platform-model.ts';
import type { ImageAspectRatio } from './generation-jobs.ts';
import { imageComplete, ImageFormatError, imageMetadata, type ImageMetadata } from './image-format.ts';

/** 供应商的回应里没有可以用的单张图片。`rejected` 表示供应商明确拒绝，没有生成。 */
export class ImageResponseError extends Error {
  readonly rejected: boolean;
  constructor(message: string, rejected = false) {
    super(message);
    this.rejected = rejected;
  }
}
/** 回应里的图片：多数直接带着内容，少数只给一个链接。 */
export type ImageResponseSource = { bytes: Uint8Array<ArrayBuffer> } | { url: string };

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ?
      (value as Record<string, unknown>)
    : null;
}
function miniMaxImageResult(envelope: Record<string, unknown> | null): Record<string, unknown> | null {
  const code = object(envelope?.['base_resp'])?.['status_code'];
  if (typeof code !== 'number' || !Number.isSafeInteger(code) || code < 0)
    throw new ImageResponseError('MiniMax 响应状态无效，请核对供应商记录。');
  if (code !== 0)
    throw new ImageResponseError(
      `MiniMax 返回错误码 ${code}。请核对供应商记录。`,
      [1002, 1004, 1008, 1026, 2013, 2049].includes(code)
    );
  const data = object(envelope?.['data']);
  const urls = data?.['image_urls'];
  const base64 = data?.['image_base64'];
  if ((urls !== undefined && !Array.isArray(urls)) || (base64 !== undefined && !Array.isArray(base64))) return null;
  const urlItems: unknown[] = Array.isArray(urls) ? urls : [];
  const base64Items: unknown[] = Array.isArray(base64) ? base64 : [];
  if (urlItems.length + base64Items.length !== 1) return null;
  return { url: urlItems[0], b64_json: base64Items[0] };
}
function geminiImageResult(envelope: Record<string, unknown> | null): Record<string, unknown> | null {
  const outputImage = object(envelope?.['output_image']);
  if (outputImage && typeof outputImage['data'] === 'string')
    return { b64_json: outputImage['data'], mimeType: outputImage['mime_type'] };
  const candidates = envelope?.['candidates'];
  const content = object(
    Array.isArray(candidates) && candidates.length === 1 ? object(candidates[0])?.['content'] : null
  );
  const parts = content?.['parts'];
  const steps = envelope?.['steps'];
  const images =
    Array.isArray(steps) ?
      steps.flatMap(step => {
        const stepContent = object(step);
        if (stepContent?.['type'] !== 'model_output') return [];
        const contentItems = stepContent?.['content'];
        return Array.isArray(contentItems) ? contentItems.flatMap(imagePart) : [];
      })
    : Array.isArray(parts) ? parts.flatMap(imagePart)
    : [];
  if (images.length !== 1) return null;
  return { b64_json: images[0]['data'], mimeType: images[0]['mimeType'] };
}
function imagePart(part: unknown): Record<string, unknown>[] {
  const item = object(part);
  const inline = object(item?.['inlineData']);
  if (inline && typeof inline['data'] === 'string') return [{ data: inline['data'], mimeType: inline['mimeType'] }];
  if (item?.['type'] === 'image' && typeof item['data'] === 'string')
    return [{ data: item['data'], mimeType: item['mime_type'] }];
  return [];
}
/**
 * 分块解码：一次转完会先建一个和字节数一样长的数组，大图在 Worker 里放不下。
 * 字符不用另外扫一遍：不合法的 `atob` 会拒绝，夹着空白或多出 `=` 的长度对不上。
 */
function base64Bytes(text: string): Uint8Array<ArrayBuffer> {
  const padding =
    text.endsWith('==') ? 2
    : text.endsWith('=') ? 1
    : 0;
  const bytes = new Uint8Array(Math.max(0, Math.floor((text.length * 3) / 4) - padding));
  const step = 65536;
  let offset = 0;
  try {
    for (let start = 0; start < text.length; start += step) {
      const part = atob(text.slice(start, start + step));
      for (let index = 0; index < part.length; index++) bytes[offset++] = part.charCodeAt(index);
    }
  } catch {
    offset = 0;
  }
  // 夹一个空白、恰好不改变字节数的，靠总长看出来：旧版用户端不认空白，放过去就成了扣了费却打不开
  const whole = padding ? text.length % 4 === 0 : text.length % 4 !== 1;
  if (!offset || offset !== bytes.length || !whole) throw new ImageResponseError('图片数据无效，请核对供应商结果。');
  return bytes;
}
/** 按公开协议从供应商的回应里取出唯一的一张图片，不下载、不解码。 */
export function imageResponseSource(
  protocol: ImageResponseProtocol,
  json: Uint8Array<ArrayBuffer>
): ImageResponseSource {
  const data = object(JSON.parse(new TextDecoder().decode(json)));
  if (data?.['error'] !== undefined) {
    const error = object(data['error']);
    const code = data['status'] ?? error?.['code'];
    const status = typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599 ? code : 502;
    throw new ImageResponseError(`供应商或代理返回 HTTP ${status}。请核对配置和供应商记录。`);
  }
  const items = data?.['data'];
  const item =
    protocol === 'minimax' ? miniMaxImageResult(data)
    : protocol === 'gemini' ? geminiImageResult(data)
    : object(Array.isArray(items) && items.length === 1 ? items[0] : null);
  const encoded = item?.['b64_json'];
  if (typeof encoded === 'string') {
    if (encoded.length > 23 * 1024 * 1024) throw new ImageResponseError('图片数据无效，请核对供应商结果。');
    if (item?.['mimeType'] !== undefined && !['image/png', 'image/jpeg'].includes(String(item['mimeType'])))
      throw new ImageResponseError('Gemini 返回的图片格式无效。');
    return { bytes: base64Bytes(encoded) };
  }
  if (typeof item?.['url'] === 'string') {
    const url = new URL(item['url']);
    if (url.protocol !== 'https:' || url.username || url.password) throw new ImageResponseError('图片地址无效。');
    return { url: url.href };
  }
  throw new ImageResponseError('供应商没有返回单张图片，请核对供应商记录。');
}
/** 读出图片的格式和尺寸，画幅要和提交时选的一致。 */
export function shapedImage(bytes: Uint8Array, ratio: ImageAspectRatio): ImageMetadata {
  const metadata = imageMetadata(bytes);
  const { width, height } = metadata;
  if (
    ratio === 'square' ? width !== height
    : ratio === 'landscape' ? width <= height
    : width >= height
  )
    throw new ImageResponseError('图片尺寸不符合选择，结果未保存。');
  return metadata;
}
/** 能不能交给用户：格式、尺寸和画幅都对，字节也没有缺。像素要解码才知道，由页面在本机再查。 */
export function deliverableImage(bytes: Uint8Array, ratio: ImageAspectRatio): ImageMetadata {
  const metadata = shapedImage(bytes, ratio);
  if (!imageComplete(bytes, metadata.mimeType)) throw new ImageFormatError('图片不完整，结果未保存。');
  return metadata;
}
