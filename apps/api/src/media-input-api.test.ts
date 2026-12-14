import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWav } from './media-input-api.ts';
import { ProductApiError } from './product-http.ts';

/** 组一段 RIFF/WAVE：fmt 块参数与 data 块长度可调，用来覆盖解析器的每条拒绝分支。 */
function wav({
  format = 1,
  channels = 1,
  sampleRate = 8000,
  bitsPerSample = 16,
  dataBytes = 1600,
  fmt = true,
  data = true,
  riffSize
}: {
  format?: number;
  channels?: number;
  sampleRate?: number;
  bitsPerSample?: number;
  dataBytes?: number;
  fmt?: boolean;
  data?: boolean;
  riffSize?: number;
} = {}): Uint8Array {
  const chunks: Uint8Array[] = [];
  const chunk = (id: string, body: Uint8Array) => {
    const head = new Uint8Array(8);
    head.set(new TextEncoder().encode(id), 0);
    new DataView(head.buffer).setUint32(4, body.byteLength, true);
    chunks.push(head, body, ...(body.byteLength % 2 ? [new Uint8Array(1)] : []));
  };
  if (fmt) {
    const body = new Uint8Array(16);
    const view = new DataView(body.buffer);
    view.setUint16(0, format, true);
    view.setUint16(2, channels, true);
    view.setUint32(4, sampleRate, true);
    view.setUint32(8, sampleRate * channels * (bitsPerSample / 8), true);
    view.setUint16(12, channels * (bitsPerSample / 8), true);
    view.setUint16(14, bitsPerSample, true);
    chunk('fmt ', body);
  }
  chunk('LIST', new Uint8Array(4));
  if (data) chunk('data', new Uint8Array(dataBytes));
  const length = chunks.reduce((sum, item) => sum + item.byteLength, 0);
  const bytes = new Uint8Array(12 + length);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  new DataView(bytes.buffer).setUint32(4, riffSize ?? bytes.byteLength - 8, true);
  bytes.set(new TextEncoder().encode('WAVE'), 8);
  let offset = 12;
  for (const item of chunks) {
    bytes.set(item, offset);
    offset += item.byteLength;
  }
  return bytes;
}
const rejected = (pattern: RegExp) => (error: unknown) =>
  error instanceof ProductApiError && error.status === 400 && pattern.test(error.message);

test('解析受支持的 PCM WAV：跳过未知块，按 data 块与采样参数计算时长', () => {
  assert.deepEqual(parseWav(wav({ channels: 2, bitsPerSample: 8, dataBytes: 3200 })), {
    bytes: wav({ channels: 2, bitsPerSample: 8, dataBytes: 3200 }).byteLength,
    durationMs: 200,
    sampleRate: 8000,
    channels: 2,
    bitsPerSample: 8
  });
});

test('拒绝不是 RIFF/WAVE 容器或过短的输入', () => {
  assert.throws(() => parseWav(new Uint8Array(10)), rejected(/有效的 WAV/));
  const other = wav();
  other.set(new TextEncoder().encode('AVI '), 8);
  assert.throws(() => parseWav(other), rejected(/有效的 WAV/));
});

test('拒绝块长度越过文件末尾的输入', () => {
  const bytes = wav();
  new DataView(bytes.buffer).setUint32(bytes.byteLength - 1600 - 4, 1_000_000, true);
  assert.throws(() => parseWav(bytes), rejected(/音频块无效/));
});

test('只接受 PCM 编码与 1/2 声道、8/16/24/32 位采样', () => {
  assert.throws(() => parseWav(wav({ format: 3 })), rejected(/只支持 PCM/));
  assert.throws(() => parseWav(wav({ channels: 3 })), rejected(/格式不受支持/));
  assert.throws(() => parseWav(wav({ bitsPerSample: 12 })), rejected(/格式不受支持/));
});

test('缺少 fmt 或 data 块时拒绝', () => {
  assert.throws(() => parseWav(wav({ fmt: false })), rejected(/格式不受支持/));
  assert.throws(() => parseWav(wav({ data: false })), rejected(/格式不受支持/));
});

test('时长为 0 或超过 ASR 上限时拒绝', () => {
  assert.throws(() => parseWav(wav({ dataBytes: 0, data: true })), rejected(/格式不受支持/));
  assert.throws(() => parseWav(wav({ sampleRate: 1_000_000, dataBytes: 2 })), rejected(/时长超出/));
  assert.throws(() => parseWav(wav({ sampleRate: 1, bitsPerSample: 8, dataBytes: 700 })), rejected(/时长超出/));
});
