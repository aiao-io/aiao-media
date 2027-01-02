import { describe, expect, it } from 'vitest';
import { ImageFormatError } from './image-format';
import { deliverableImage, ImageResponseError, imageResponseSource, shapedImage } from './image-response';

const chunk = (type: string, data: number[] = []) => [
  0,
  0,
  0,
  data.length,
  ...[...type].map(char => char.charCodeAt(0)),
  ...data,
  0,
  0,
  0,
  0
];
const signature = [137, 80, 78, 71, 13, 10, 26, 10];
const header = (width: number, height: number) =>
  chunk('IHDR', [0, 0, width >> 8, width & 255, 0, 0, height >> 8, height & 255, 8, 2, 0, 0, 0]);
const png = (width = 64, height = 64, rest = [...chunk('IDAT', [1, 2, 3]), ...chunk('IEND')]) =>
  new Uint8Array([...signature, ...header(width, height), ...rest]);
const encoded = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe('从供应商回应里取图', () => {
  it.each([
    ['openai', { data: [{ b64_json: encoded(png()) }] }],
    ['minimax', { base_resp: { status_code: 0 }, data: { image_base64: [encoded(png())] } }],
    ['gemini', { output_image: { data: encoded(png()), mime_type: 'image/png' } }]
  ] as const)('%s 直接带着内容的，取出原字节', (protocol, value) => {
    expect(imageResponseSource(protocol, json(value))).toEqual({ bytes: png() });
  });
  it('跨过分块边界的大图，字节一个不差', () => {
    const bytes = Uint8Array.from({ length: 200_001 }, (_, index) => index % 251);
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    expect(imageResponseSource('openai', json({ data: [{ b64_json: btoa(text) }] }))).toEqual({ bytes });
  });
  it.each(['', '=', '====', 'YQ=', 'Y Q=', 'YWJj\n', ' YQ==', 'Y\nQ==', '    YQ==', 'YQ==YQ==', '%%%%', 'A'])(
    '拒绝不合法的 base64 %j',
    text => {
      expect(() => imageResponseSource('openai', json({ data: [{ b64_json: text }] }))).toThrow(ImageResponseError);
    }
  );
  it('只给链接的原样返回，只收不带账号的 https', () => {
    const link = (url: string) => imageResponseSource('openai', json({ data: [{ url }] }));
    expect(link('https://cdn.example/a.png?sign=1')).toEqual({ url: 'https://cdn.example/a.png?sign=1' });
    expect(() => link('http://cdn.example/a.png')).toThrow('图片地址无效');
    expect(() => link('https://user:pass@cdn.example/a.png')).toThrow('图片地址无效');
  });
  it.each([
    [1026, true],
    [1001, false]
  ])('MiniMax 错误码 %i 分得清是不是明确拒绝', (code, rejected) => {
    const read = () => imageResponseSource('minimax', json({ base_resp: { status_code: code } }));
    expect(read).toThrow(ImageResponseError);
    expect(read).toThrow(expect.objectContaining({ rejected }));
  });
});

describe('能不能交给用户', () => {
  it('完整的 PNG 可以，结尾后面多出来的字节不影响', () => {
    expect(deliverableImage(png(), 'square')).toEqual({ mimeType: 'image/png', width: 64, height: 64 });
    expect(deliverableImage(new Uint8Array([...png(), 0, 0]), 'square').width).toBe(64);
  });
  it.each([
    ['只有文件头', []],
    ['像素没传完', [...chunk('IDAT', [1, 2, 3]).slice(0, 9)]],
    ['没有结尾', chunk('IDAT', [1, 2, 3])],
    ['没有像素', chunk('IEND')],
    ['分段长度越界', [255, 255, 255, 255, 73, 68, 65, 84, 0, 0, 0, 0]]
  ])('PNG %s 时不行', (_, rest) => {
    expect(() => deliverableImage(png(64, 64, rest), 'square')).toThrow(ImageFormatError);
  });
  it.each([
    ['square', 64, 32],
    ['landscape', 32, 64],
    ['landscape', 64, 64],
    ['portrait', 64, 32]
  ] as const)('选了 %s 却给 %i×%i 时不行', (ratio, width, height) => {
    expect(() => shapedImage(png(width, height), ratio)).toThrow('图片尺寸不符合选择');
  });
});
