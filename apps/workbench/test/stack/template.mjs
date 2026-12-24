/** 一条合格的公开模板，字段写法和浏览器提交上来的相同。 */
export const template = (key, fields = {}) => ({
  key,
  name: `模板 ${key}`,
  prompt: '清晨窗边的一只陶杯',
  image: '/prompt-art/ceramic-still.svg',
  alt: '窗边的陶杯',
  author: 'Aiao',
  source: 'Aiao 原创',
  rights: 'aiao-original-text-and-svg',
  needsReference: 0,
  visibility: 'public',
  ...fields
});
