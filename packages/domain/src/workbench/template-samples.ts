/**
 * 提示词模板的合格与不合格样例（MEDIA-US-309 AC8）。数据库发布函数、公开目录的校验函数和记录检查跑同一份，
 * 结论必须一致。新规则和踩过的坑都往这里加，不要在各自的测试里另写。
 *
 * 只含数据，Node 能直接加载 `.ts`：脚本里的用例按相对路径导入即可。取值为 undefined 表示记录里没有这个键，
 * `JSON.stringify` 会去掉它。
 */
import type { RecordFields } from './public-template.ts';
import type { TemplateField } from './template-fields.ts';

/** 一条样例。`fields` 就是工作台记录里的字段，写法与浏览器或脚本提交上来的相同。 */
export interface TemplateSample {
  /** 说明，用作用例名 */
  readonly name: string;
  readonly fields: RecordFields;
  /** 不合格的字段；合格时为 null */
  readonly problem: TemplateField | null;
}

const original: RecordFields = {
  name: '一只陶杯',
  key: 'ceramic-cup',
  prompt: '清晨窗边的一只陶杯\n柔和的侧光',
  purpose: '产品图',
  style: '写实',
  tags: '静物\n暖色',
  image: '/prompt-art/ceramic-still.svg',
  alt: '窗边的陶杯',
  author: 'Aiao',
  source: 'Aiao 原创文本与构图示意',
  rights: 'aiao-original-text-and-svg',
  needsReference: 0,
  referenceModel: null,
  featuredRank: 3,
  visibility: 'public',
  note: '只给编辑看的说明'
};
const reference: RecordFields = {
  ...original,
  image: '/image-examples/ceramic.jpg',
  source: 'https://github.com/YouMind-OpenLab/awesome-gpt-image-2',
  rights: 'community-reference'
};

const good = (name: string, fields: RecordFields, base = original): TemplateSample => ({
  name,
  fields: { ...base, ...fields },
  problem: null
});
const bad = (
  name: string,
  problem: TemplateField,
  fields: RecordFields,
  base: RecordFields = original
): TemplateSample => ({ name, fields: { ...base, ...fields }, problem });

const lines = (count: number, text: (index: number) => string) =>
  Array.from({ length: count }, (_, i) => text(i)).join('\n');

/** 公开模板：发布函数与 `validatePublishedTemplate` 对每一条的结论都要与 `problem` 一致。 */
export const publicTemplateSamples: readonly TemplateSample[] = [
  good('原创模板', {}),
  good('社区参考', {}, reference),
  good('社区参考来自 x.com', { source: 'https://x.com/someone/status/1' }, reference),
  good('来源域名大小写不限', { source: 'https://GitHub.com/aiao-io' }, reference),
  good('来源只有域名', { source: 'https://github.com' }, reference),
  good('只有必填内容，其余字段不存在', {
    purpose: undefined,
    style: undefined,
    tags: undefined,
    needsReference: undefined,
    referenceModel: undefined,
    featuredRank: undefined,
    note: undefined
  }),
  good('用途和风格空着', { purpose: '', style: '  ' }),
  good('标签带空行、首尾空白和 Windows 换行', { tags: '  静物 \r\n\r\n\u3000暖色\u3000\n\n' }),
  good('标签只有空白', { tags: ' \n \n' }),
  good('20 个标签', { tags: lines(20, i => `标签${i}`) }),
  good('标签 60 个字符', { tags: '字'.repeat(60) }),
  good('标签里的表情按两个字符算，刚好 60', { tags: '🎨'.repeat(30) }),
  good('需要参考图写成 1', { needsReference: 1, referenceModel: 'gpt-image-2' }),
  good('需要参考图写成 true', { needsReference: true, referenceModel: 'gpt-image-2' }),
  good('需要参考图写成 false', { needsReference: false }),
  good('参考模型空文本', { referenceModel: '' }),
  good('推荐位为 0', { featuredRank: 0 }),
  good('推荐位取上限', { featuredRank: 1_000_000 }),
  good('标识一个字母', { key: 'a' }),
  good('标识 60 个字符', { key: `a${'-1'.repeat(29)}b` }),
  good('标题带首尾空白', { name: ' 一只陶杯 ' }),
  good('提示词 10000 个字符', { prompt: '字'.repeat(10_000) }),
  good('提示词 1000 行', { prompt: lines(1000, () => '行') }),

  bad('没有标识', 'key', { key: null }),
  bad('标识以数字开头', 'key', { key: '1-cup' }),
  bad('标识带大写字母', 'key', { key: 'Cup' }),
  bad('标识带下划线', 'key', { key: 'ceramic_cup' }),
  bad('标识带换行', 'key', { key: 'ceramic-cup\n' }),
  bad('标识 61 个字符', 'key', { key: 'a'.repeat(61) }),
  bad('没有标题', 'name', { name: undefined }),
  bad('标题 10001 个字符', 'name', { name: '字'.repeat(10_001) }),
  bad('标题里的表情按两个字符算，超过 10000', 'name', { name: '🎨'.repeat(5001) }),
  bad('没有提示词', 'prompt', { prompt: null }),
  bad('提示词只有空白', 'prompt', { prompt: ' \n\t' }),
  bad('提示词 10001 个字符', 'prompt', { prompt: '字'.repeat(10_001) }),
  bad('提示词 1001 行', 'prompt', { prompt: lines(1001, () => '行') }),
  bad('没有封面', 'image', { image: null }),
  bad('封面是外部地址', 'image', { image: 'https://example.com/cover.svg' }),
  bad('封面路径跳出目录', 'image', { image: '/prompt-art/../secret.svg' }),
  bad('封面路径带换行', 'image', { image: '/prompt-art/ceramic-still.svg\n' }),
  bad('原创模板用了社区参考的封面', 'image', { image: '/image-examples/ceramic.jpg' }),
  bad('社区参考用了原创封面', 'image', { image: '/prompt-art/ceramic-still.svg' }, reference),
  bad('没有封面替代文本', 'alt', { alt: '' }),
  bad('没有作者', 'author', { author: null }),
  bad('作者只有全角空格', 'author', { author: '\u3000' }),
  bad('作者只有不换行空格', 'author', { author: '\u00a0' }),
  bad('没有来源', 'source', { source: null }),
  bad('社区参考的来源不是网址', 'source', { source: 'Aiao 原创' }, reference),
  bad('社区参考的来源不是 https', 'source', { source: 'http://github.com/aiao-io' }, reference),
  bad('社区参考的来源是别的网站', 'source', { source: 'https://example.com/github.com' }, reference),
  bad('社区参考的来源只是像 github.com', 'source', { source: 'https://github.com.example.com/a' }, reference),
  bad('社区参考的来源带参数', 'source', { source: 'https://github.com/aiao-io?tab=repositories' }, reference),
  bad('社区参考的来源带锚点', 'source', { source: 'https://github.com/aiao-io#readme' }, reference),
  bad('社区参考的来源带账号', 'source', { source: 'https://user:secret@github.com/aiao-io' }, reference),
  bad('社区参考的来源超过 2048 个字符', 'source', { source: `https://github.com/${'a'.repeat(2030)}` }, reference),
  bad('没有使用依据', 'rights', { rights: null }),
  bad('使用依据不在范围内', 'rights', { rights: 'cc-by' }),
  bad('21 个标签', 'tags', { tags: lines(21, i => `标签${i}`) }),
  bad('标签 61 个字符', 'tags', { tags: '字'.repeat(61) }),
  bad('标签里的表情按两个字符算，超过 60', 'tags', { tags: '🎨'.repeat(31) }),
  bad('需要参考图写成 2', 'needsReference', { needsReference: 2 }),
  bad('需要参考图写成文本', 'needsReference', { needsReference: 'yes' }),
  bad('参考模型 129 个字符', 'referenceModel', { referenceModel: 'm'.repeat(129) }),
  bad('推荐位为负数', 'featuredRank', { featuredRank: -1 }),
  bad('推荐位不是整数', 'featuredRank', { featuredRank: 1.5 }),
  bad('推荐位超过上限', 'featuredRank', { featuredRank: 1_000_001 }),
  bad('推荐位写成文本', 'featuredRank', { featuredRank: '3' })
];

const draft: RecordFields = { name: '还没想好', key: 'new-idea', visibility: 'internal' };

/** 内部草稿：只查标识格式、长度和枚举，没填完也能合并。只有记录检查用；发布函数不看内部模板。 */
export const draftTemplateSamples: readonly TemplateSample[] = [
  good('只有标题和标识', {}, draft),
  good('填完的内部模板', { visibility: 'internal' }),
  good('可见范围缺失时按内部处理', { visibility: null }, draft),
  good('封面和来源还不能公开', { image: '/covers/todo.png', source: '以后补', rights: 'community-reference' }, draft),
  bad('标识格式不对', 'key', { key: 'New Idea' }, draft),
  bad('没有标识', 'key', { key: null }, draft),
  bad('可见范围不在范围内', 'visibility', { visibility: 'draft' }, draft),
  bad('使用依据不在范围内', 'rights', { rights: 'cc-by' }, draft),
  bad('提示词太长', 'prompt', { prompt: '字'.repeat(10_001) }, draft),
  bad('备注太长', 'note', { note: '字'.repeat(10_001) }, draft),
  bad('参考模型太长', 'referenceModel', { referenceModel: 'm'.repeat(129) }, draft),
  bad('标签太多', 'tags', { tags: lines(21, i => `标签${i}`) }, draft),
  bad('标签太长', 'tags', { tags: '字'.repeat(61) }, draft)
];
