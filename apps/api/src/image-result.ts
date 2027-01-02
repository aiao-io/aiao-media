import {
  deliverableImage,
  ImageResponseError,
  imageResponseSource,
  type ImageAspectRatio,
  type ImageResponseProtocol
} from '@aiao-media/api-contracts';
import { bounded } from './product-http.ts';
import type { WorkerRequest } from './worker-env.ts';

const imageBytes = 16 * 1024 * 1024;
/** 和生成的时限加起来不超过看门狗，不然图还在下载，任务已经被判成中断。 */
const downloadMs = 25_000;

function base64Text(bytes: Uint8Array): string {
  const step = 32_766;
  let text = '';
  for (let start = 0; start < bytes.length; start += step)
    text += btoa(String.fromCharCode(...bytes.subarray(start, start + step)));
  return text;
}
/**
 * 存结果之前先验图：结果一取走就扣费，不能交付的图不能走到那一步。返回要存的内容。
 * 供应商只给链接的，在这里下载好，换成图片本身再存：链接会过期，原样存下来等于让用户替坏链接付钱。
 */
export async function checkedImage(
  envelope: Uint8Array<ArrayBuffer>,
  protocol: ImageResponseProtocol,
  ratio: ImageAspectRatio,
  request: WorkerRequest
): Promise<Uint8Array<ArrayBuffer>> {
  const source = imageResponseSource(protocol, envelope);
  if ('bytes' in source) {
    deliverableImage(source.bytes, ratio);
    return envelope;
  }
  // 下载地址不是模型接口，不带凭据；也不跟着跳转走
  const response = await request(source.url, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(downloadMs)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new ImageResponseError('图片读取失败，请核对供应商结果。');
  }
  const bytes = await bounded(response, imageBytes);
  deliverableImage(bytes, ratio);
  const image = base64Text(bytes);
  return new TextEncoder().encode(
    JSON.stringify(
      protocol === 'minimax' ?
        { base_resp: { status_code: 0 }, data: { image_base64: [image] } }
      : { data: [{ b64_json: image }] }
    )
  );
}
