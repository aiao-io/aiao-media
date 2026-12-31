/**
 * 供应商连接、图片模型和音视频能力的合格与不合格样例。数据库发布函数、接口的契约和记录检查跑同一份，
 * 结论必须一致。新规则和踩过的坑都往这里加，不要在各自的测试里另写。
 *
 * 只含数据，Node 能直接加载 `.ts`：脚本里的用例按相对路径导入即可。
 */
import type {
  CapabilityRecordField,
  ConnectionField,
  ImageModelRecordField,
  ImageOptionRecordField,
  VoiceRecordField
} from './capability-fields.ts';
import type { CatalogRefusalCode, CatalogWaiting } from './platform-catalog.ts';
import type { CapabilityIdentity, ProviderCredential } from './platform-records.ts';
import { lines, samplesFrom, type RecordSample } from './record-sample.ts';
import type { RecordFields, WorkbenchRecord } from './record-values.ts';

const id = (kind: number, index: number) => `019b4a00-000${kind}-7000-8000-${String(index).padStart(12, '0')}`;
const CONNECTION = id(1, 1);

const connection: RecordFields = { name: '主力供应商', key: 'main', note: null };

/** 填完的 OpenAI 兼容模型。没填的列表各有默认。 */
const openai: RecordFields = {
  name: '平台生图',
  key: 'standard',
  connectionId: CONNECTION,
  upstreamModel: 'image-upstream',
  preset: null,
  protocol: 'openai',
  credits: 3,
  sizes: null,
  qualities: null,
  complexities: null,
  thinkingLevels: null,
  counts: null,
  supportsImageEditing: null,
  visibility: 'public',
  position: 1,
  note: '只给编辑看的说明'
};
const minimax: RecordFields = { ...openai, protocol: 'minimax', upstreamModel: 'image-01' };
const gemini: RecordFields = { ...openai, protocol: 'gemini', upstreamModel: 'gemini-custom' };
const official: RecordFields = { ...openai, preset: 'official', upstreamModel: 'gpt-image-2.6-flare' };

const onOpenai = samplesFrom<ImageModelRecordField>(openai);
const onMinimax = samplesFrom<ImageModelRecordField>(minimax);
const onGemini = samplesFrom<ImageModelRecordField>(gemini);
const onOfficial = samplesFrom<ImageModelRecordField>(official);

/**
 * 公开的图片模型。只看这一条记录：Gemini 自定义模型有没有画幅组合要看子记录，在 {@link catalogSamples} 里，
 * 跑这一组时给它们配一个合格的画幅组合。
 */
export const publicImageModelSamples: readonly RecordSample<ImageModelRecordField>[] = [
  onOpenai.good('OpenAI 兼容模型，列表都空着'),
  onOpenai.good('OpenAI 兼容模型，列表都填了', {
    sizes: '1024x1024\n1536x1024\n1024x1536\n2048x1152',
    qualities: 'auto\nlow\nmedium\nhigh\nxhigh\nmax',
    complexities: 'low\nmedium\nhigh',
    counts: '1\n2\n4\n10',
    supportsImageEditing: 1
  }),
  onOpenai.good('可以不填的字段都不存在', {
    preset: undefined,
    sizes: undefined,
    qualities: undefined,
    complexities: undefined,
    thinkingLevels: undefined,
    counts: undefined,
    supportsImageEditing: undefined,
    position: undefined,
    note: undefined
  }),
  onOpenai.good('列表只有空白，当作没填', { sizes: ' \n\t\n', qualities: '', counts: '\u3000' }),
  onOpenai.good('列表带空行、首尾空白和 Windows 换行', {
    sizes: '  1024x1024 \r\n\r\n\u30001536x1024\u3000\n',
    counts: ' 1 \r\n 2 \r\n'
  }),
  onOpenai.good('支持参考图写成 true', { supportsImageEditing: true }),
  onOpenai.good('支持参考图写成 0', { supportsImageEditing: 0 }),
  onOpenai.good('支持参考图写成 false', { supportsImageEditing: false }),
  onOpenai.good('能力预设写成空文本', { preset: '' }),
  onOpenai.good('标识带大写字母、点和下划线', { key: 'Image_2.0-Pro' }),
  onOpenai.good('标识以数字开头', { key: '4o-image' }),
  onOpenai.good('标识 80 个字符', { key: 'k'.repeat(80) }),
  onOpenai.good('名称 80 个字符', { name: '字'.repeat(80) }),
  onOpenai.good('名称里的表情按两个字符算，刚好 80', { name: '🎨'.repeat(40) }),
  onOpenai.good('上游型号带冒号', { upstreamModel: 'vendor:image-2.0_pro' }),
  onOpenai.good('上游型号 128 个字符', { upstreamModel: 'm'.repeat(128) }),
  onOpenai.good('积分取上限', { credits: 100_000 }),
  onOpenai.good('尺寸刚好 3 比 1', { sizes: '1536x512' }),
  onOpenai.good('尺寸取上限', { sizes: '4096x4096' }),
  onOpenai.good('40 个尺寸', { sizes: lines(40, i => `${(i + 25) * 16}x${(i + 25) * 16}`) }),
  onMinimax.good('MiniMax 模型'),
  onMinimax.good('MiniMax 模型写明不支持参考图', { supportsImageEditing: 0, sizes: '1024x1024', counts: '1\n2' }),
  onGemini.good('Gemini 自定义模型'),
  onGemini.good('Gemini 自定义模型填了思考强度和张数', {
    thinkingLevels: 'minimal\nlow\nmedium\nhigh',
    counts: '1\n4',
    supportsImageEditing: 1
  }),
  onOfficial.good('官方预设，其余空着'),
  onOfficial.good('官方预设，另选了尺寸、质量并关掉参考图', {
    sizes: '1024x1024',
    qualities: 'high',
    counts: '1',
    supportsImageEditing: 0
  }),
  onOfficial.good('Gemini 官方预设', { upstreamModel: 'gemini-3-pro-image', protocol: 'gemini' }),
  onOfficial.good('Gemini 官方预设另选思考强度', {
    upstreamModel: 'gemini-3.1-flash-image',
    protocol: 'gemini',
    thinkingLevels: 'high'
  }),

  onOpenai.bad('没有名称', 'name', { name: null }),
  onOpenai.bad('名称 81 个字符', 'name', { name: '字'.repeat(81) }),
  onOpenai.bad('名称里的表情按两个字符算，超过 80', 'name', { name: '🎨'.repeat(41) }),
  onOpenai.bad('没有标识', 'key', { key: null }),
  onOpenai.bad('标识带空格', 'key', { key: 'my model' }),
  onOpenai.bad('标识带冒号', 'key', { key: 'vendor:image' }),
  onOpenai.bad('标识带中文', 'key', { key: '生图' }),
  onOpenai.bad('标识带换行', 'key', { key: 'standard\n' }),
  onOpenai.bad('标识 81 个字符', 'key', { key: 'k'.repeat(81) }),
  onOpenai.bad('没有供应商连接', 'connectionId', { connectionId: null }),
  onOpenai.bad('没有上游型号', 'upstreamModel', { upstreamModel: '' }),
  onOpenai.bad('上游型号带空格', 'upstreamModel', { upstreamModel: 'image upstream' }),
  onOpenai.bad('上游型号带斜杠', 'upstreamModel', { upstreamModel: 'vendor/image' }),
  onOpenai.bad('上游型号带换行', 'upstreamModel', { upstreamModel: 'image-upstream\n' }),
  onOpenai.bad('上游型号 129 个字符', 'upstreamModel', { upstreamModel: 'm'.repeat(129) }),
  onOpenai.bad('能力预设不在范围内', 'preset', { preset: 'custom' }),
  onOfficial.bad('官方预设里没有这个型号', 'upstreamModel', { upstreamModel: 'image-upstream' }),
  onOfficial.bad('官方预设的型号大小写不对', 'upstreamModel', { upstreamModel: 'GPT-image-2.6-flare' }),
  onOfficial.bad('协议和官方预设的不一样', 'protocol', { protocol: 'gemini' }),
  onOpenai.bad('没有协议', 'protocol', { protocol: null }),
  onOpenai.bad('协议不在范围内', 'protocol', { protocol: 'azure' }),
  onOpenai.bad('没有积分', 'credits', { credits: null }),
  onOpenai.bad('积分为 0', 'credits', { credits: 0 }),
  onOpenai.bad('积分不是整数', 'credits', { credits: 1.5 }),
  onOpenai.bad('积分超过上限', 'credits', { credits: 100_001 }),
  onOpenai.bad('积分写成文本', 'credits', { credits: '3' }),
  onOpenai.bad('尺寸写法不对', 'sizes', { sizes: '1024*1024' }),
  onOpenai.bad('尺寸用了全角数字', 'sizes', { sizes: '１０２４x１０２４' }),
  onOpenai.bad('尺寸不是 16 的倍数', 'sizes', { sizes: '1024x1025' }),
  onOpenai.bad('尺寸为 0', 'sizes', { sizes: '0x1024' }),
  onOpenai.bad('尺寸超过 4096', 'sizes', { sizes: '4112x1024' }),
  onOpenai.bad('尺寸超过 3 比 1', 'sizes', { sizes: '2048x512' }),
  onOpenai.bad('尺寸约分后还有三位数', 'sizes', { sizes: '2048x2032' }),
  onOpenai.bad('尺寸重复', 'sizes', { sizes: '1024x1024\n 1024x1024' }),
  onOpenai.bad('41 个尺寸', 'sizes', { sizes: lines(41, i => `${(i + 25) * 16}x${(i + 25) * 16}`) }),
  onOpenai.bad('尺寸写成数字', 'sizes', { sizes: 1024 }),
  onGemini.bad('Gemini 填了尺寸', 'sizes', { sizes: '1024x1024' }),
  onOpenai.bad('质量不在范围内', 'qualities', { qualities: 'high\nultra' }),
  onOpenai.bad('质量重复', 'qualities', { qualities: 'high\nhigh' }),
  onMinimax.bad('MiniMax 填了质量', 'qualities', { qualities: 'high' }),
  onGemini.bad('Gemini 填了质量', 'qualities', { qualities: 'high' }),
  onOpenai.bad('复杂度不在范围内', 'complexities', { complexities: 'max' }),
  onMinimax.bad('MiniMax 填了复杂度', 'complexities', { complexities: 'low' }),
  onGemini.bad('Gemini 填了复杂度', 'complexities', { complexities: 'low' }),
  onOpenai.bad('OpenAI 兼容模型填了思考强度', 'thinkingLevels', { thinkingLevels: 'high' }),
  onMinimax.bad('MiniMax 填了思考强度', 'thinkingLevels', { thinkingLevels: 'high' }),
  onGemini.bad('思考强度不在范围内', 'thinkingLevels', { thinkingLevels: 'max' }),
  onOpenai.bad('张数为 0', 'counts', { counts: '0' }),
  onOpenai.bad('张数超过 10', 'counts', { counts: '1\n11' }),
  onOpenai.bad('张数不是整数', 'counts', { counts: '1.5' }),
  onOpenai.bad('张数不是数字', 'counts', { counts: '一张' }),
  onOpenai.bad('张数用逗号分隔', 'counts', { counts: '1,2,4' }),
  onOpenai.bad('张数写成科学计数', 'counts', { counts: '1e1' }),
  onOpenai.bad('张数带前导零', 'counts', { counts: '01' }),
  onOpenai.bad('张数重复', 'counts', { counts: '2\n2.0' }),
  onOpenai.bad('支持参考图写成 2', 'supportsImageEditing', { supportsImageEditing: 2 }),
  onOpenai.bad('支持参考图写成文本', 'supportsImageEditing', { supportsImageEditing: 'yes' }),
  onMinimax.bad('MiniMax 开了参考图', 'supportsImageEditing', { supportsImageEditing: 1 })
];

const draftModel: RecordFields = { name: '还没想好', key: 'new-model', protocol: 'openai', visibility: 'internal' };
const onDraftModel = samplesFrom<ImageModelRecordField>(draftModel);

/** 内部的图片模型：查标识格式、长度、枚举、协议有没有填、官方预设对不对得上，其余没填完也能合并。只有记录检查用。 */
export const draftImageModelSamples: readonly RecordSample<ImageModelRecordField>[] = [
  onDraftModel.good('只有名称、标识和协议'),
  onDraftModel.good('可见范围缺失时按内部处理', { visibility: null }),
  onDraftModel.good('选了官方预设，型号还没定', { preset: 'official' }),
  onDraftModel.good('列表和名称还不能公开', { sizes: '以后补', qualities: 'ultra', name: '字'.repeat(81) }),
  onDraftModel.bad('没有协议', 'protocol', { protocol: null }),
  onDraftModel.bad('协议不在范围内', 'protocol', { protocol: 'azure' }),
  onDraftModel.bad('标识格式不对', 'key', { key: 'new model' }),
  onDraftModel.bad('没有标识', 'key', { key: null }),
  onDraftModel.bad('能力预设不在范围内', 'preset', { preset: 'custom' }),
  onDraftModel.bad('官方预设里没有这个型号', 'upstreamModel', { preset: 'official', upstreamModel: 'image-upstream' }),
  onDraftModel.bad('协议和官方预设的不一样', 'protocol', { preset: 'official', upstreamModel: 'gemini-3-pro-image' }),
  onDraftModel.bad('可见范围不在范围内', 'visibility', { visibility: 'draft' }),
  onDraftModel.bad('名称太长', 'name', { name: '字'.repeat(10_001) }),
  onDraftModel.bad('列表太长', 'sizes', { sizes: '1'.repeat(10_001) }),
  onDraftModel.bad('备注太长', 'note', { note: '字'.repeat(10_001) })
];

const option: RecordFields = {
  modelId: id(2, 1),
  aspectRatio: '16:9',
  resolution: '1K',
  outputSize: '1376x768',
  position: 1
};
const onOption = samplesFrom<ImageOptionRecordField>(option);

/** 画幅组合。一条就是一项，不分内部和公开，三个取值都要合格。 */
export const imageOptionSamples: readonly RecordSample<ImageOptionRecordField>[] = [
  onOption.good('横向'),
  onOption.good('方形', { aspectRatio: '1:1', resolution: '512', outputSize: '512x512' }),
  onOption.good('纵向，尺寸不是 16 的倍数', { aspectRatio: '9:16', outputSize: '751x1335' }),
  onOption.good('没有排序', { position: null }),
  onOption.bad('没有画幅', 'aspectRatio', { aspectRatio: null }),
  onOption.bad('画幅不在范围内', 'aspectRatio', { aspectRatio: '2:1' }),
  onOption.bad('没有分辨率', 'resolution', { resolution: '' }),
  onOption.bad('分辨率不在范围内', 'resolution', { resolution: '8K' }),
  onOption.bad('没有输出尺寸', 'outputSize', { outputSize: null }),
  onOption.bad('输出尺寸写法不对', 'outputSize', { outputSize: '1376*768' }),
  onOption.bad('输出尺寸带空格', 'outputSize', { outputSize: ' 1376x768' }),
  onOption.bad('输出尺寸超过 4096', 'outputSize', { outputSize: '4097x768' }),
  onOption.bad('输出尺寸和画幅方向不一致', 'outputSize', { outputSize: '768x1376' })
];

const speech: RecordFields = {
  name: '文字转语音',
  modelKey: 'speech-2.8-hd',
  operation: 'text-to-speech',
  connectionId: CONNECTION,
  protocol: 'minimax',
  upstreamModel: 'speech-2.8-hd',
  path: '/t2a_v2',
  credits: 1,
  maxBytes: 8_388_608,
  maxDurationMs: 120_000,
  languages: 'zh-CN\nen-US',
  speeds: '0.8\n1\n1.25',
  durationsSeconds: null,
  ratios: null,
  resolutions: null,
  instrumental: null,
  visibility: 'public',
  position: 1,
  note: '只给编辑看的说明'
};
const transcription: RecordFields = {
  ...speech,
  name: '语音转文字',
  modelKey: 'asr',
  operation: 'speech-to-text',
  upstreamModel: 'asr-1.0',
  path: '/speech_to_text',
  maxBytes: 16_777_216,
  maxDurationMs: 500_000,
  languages: null,
  speeds: null
};
const music: RecordFields = {
  ...speech,
  name: '生成音乐',
  modelKey: 'music-2.6',
  operation: 'text-to-music',
  upstreamModel: 'music-2.6',
  path: null,
  maxBytes: 33_554_432,
  maxDurationMs: 300_000,
  languages: null,
  speeds: null,
  durationsSeconds: '30\n60',
  instrumental: 'both'
};
const video: RecordFields = {
  ...speech,
  name: '生成视频',
  modelKey: 'hailuo',
  operation: 'text-to-video',
  upstreamModel: 'MiniMax-Hailuo-02',
  path: '/video_generation',
  maxBytes: 67_108_864,
  maxDurationMs: 300_000,
  languages: null,
  speeds: null,
  durationsSeconds: '6\n10',
  ratios: '16:9\n9:16',
  resolutions: '720p\n1080p'
};
const onSpeech = samplesFrom<CapabilityRecordField>(speech);
const onTranscription = samplesFrom<CapabilityRecordField>(transcription);
const onMusic = samplesFrom<CapabilityRecordField>(music);
const onVideo = samplesFrom<CapabilityRecordField>(video);

/**
 * 公开的音视频能力。只看这一条记录：语音合成有没有音色要看子记录，在 {@link catalogSamples} 里，
 * 跑这一组时给它们配一个合格的音色。
 */
export const publicCapabilitySamples: readonly RecordSample<CapabilityRecordField>[] = [
  onSpeech.good('语音合成'),
  onTranscription.good('语音转写，语言空着表示不限'),
  onTranscription.good('语音转写限定语言', { languages: 'zh\nen\nyue' }),
  onTranscription.good('OpenAI 兼容的转写可以到 600 秒', { protocol: 'openai', path: null, maxDurationMs: 600_000 }),
  onTranscription.good('MiniMax 转写用别的路径也可以到 600 秒', {
    path: '/audio/transcriptions',
    maxDurationMs: 600_000
  }),
  onMusic.good('生成音乐，纯音乐由用户选'),
  onMusic.good('生成音乐，始终是纯音乐', { instrumental: 'yes' }),
  onMusic.good('生成音乐，始终有人声', { instrumental: 'no' }),
  onVideo.good('生成视频'),
  onVideo.good('可选分辨率写中文', { resolutions: '标清\n高清' }),
  onSpeech.good('没有路径，用默认的', { path: '' }),
  onSpeech.good('路径末尾带斜杠', { path: '/t2a_v2/' }),
  onSpeech.good('路径 181 个字符', { path: `/${'p'.repeat(180)}` }),
  onSpeech.good('用不到的字段填了也不影响', {
    durationsSeconds: '不是数字',
    ratios: '宽屏',
    resolutions: '720p',
    instrumental: 'both'
  }),
  onSpeech.good('列表带空行、首尾空白和 Windows 换行', { languages: ' zh-CN \r\n\r\n en-US', speeds: ' 1 \r\n2\n' }),
  onSpeech.good('语速写成 1.0', { speeds: '1.0' }),
  onSpeech.good('语速取上限', { speeds: '4' }),
  onSpeech.good('20 个语速', { speeds: lines(20, i => `${(i + 1) / 10}`) }),
  onSpeech.good('50 种语言', { languages: lines(50, i => `zh-A${i + 10}`) }),
  onSpeech.good('模型标识带大写字母和冒号', { modelKey: 'Vendor:Speech_2.8' }),
  onSpeech.good('模型标识 128 个字符', { modelKey: 'm'.repeat(128) }),
  onSpeech.good('积分取上限', { credits: 2_147_483_647 }),
  onSpeech.good('名称里的表情按两个字符算，刚好 80', { name: '🎵'.repeat(40) }),

  onSpeech.bad('没有名称', 'name', { name: null }),
  onSpeech.bad('名称 81 个字符', 'name', { name: '字'.repeat(81) }),
  onSpeech.bad('名称带换行', 'name', { name: '文字\n转语音' }),
  onSpeech.bad('名称带制表符', 'name', { name: '文字\t转语音' }),
  onSpeech.bad('没有模型标识', 'modelKey', { modelKey: null }),
  onSpeech.bad('模型标识带空格', 'modelKey', { modelKey: 'speech 2.8' }),
  onSpeech.bad('模型标识带斜杠', 'modelKey', { modelKey: 'vendor/speech' }),
  onSpeech.bad('模型标识 129 个字符', 'modelKey', { modelKey: 'm'.repeat(129) }),
  onSpeech.bad('没有能力类型', 'operation', { operation: null }),
  onSpeech.bad('能力类型不在范围内', 'operation', { operation: 'image-to-video' }),
  onSpeech.bad('没有供应商连接', 'connectionId', { connectionId: '' }),
  onSpeech.bad('没有协议', 'protocol', { protocol: null }),
  onSpeech.bad('协议不支持音视频', 'protocol', { protocol: 'gemini' }),
  onSpeech.bad('没有上游型号', 'upstreamModel', { upstreamModel: null }),
  onSpeech.bad('上游型号带空格', 'upstreamModel', { upstreamModel: 'speech 2.8' }),
  onSpeech.bad('路径没有以斜杠开头', 'path', { path: 't2a_v2' }),
  onSpeech.bad('路径写成完整网址', 'path', { path: 'https://api.example.test/t2a_v2' }),
  onSpeech.bad('路径只有斜杠', 'path', { path: '/' }),
  onSpeech.bad('路径带参数', 'path', { path: '/t2a_v2?debug=1' }),
  onSpeech.bad('路径带锚点', 'path', { path: '/t2a_v2#top' }),
  onSpeech.bad('路径带空格', 'path', { path: '/t2a v2' }),
  onSpeech.bad('路径带换行', 'path', { path: '/t2a_v2\n' }),
  onSpeech.bad('路径带中文', 'path', { path: '/语音' }),
  onSpeech.bad('路径 182 个字符', 'path', { path: `/${'p'.repeat(181)}` }),
  onSpeech.bad('没有积分', 'credits', { credits: null }),
  onSpeech.bad('积分为 0', 'credits', { credits: 0 }),
  onSpeech.bad('积分超过上限', 'credits', { credits: 2_147_483_648 }),
  onSpeech.bad('没有大小上限', 'maxBytes', { maxBytes: null }),
  onSpeech.bad('大小上限不是整数', 'maxBytes', { maxBytes: 1024.5 }),
  onSpeech.bad('语音合成超过 8 MB', 'maxBytes', { maxBytes: 8_388_609 }),
  onTranscription.bad('语音转写超过 16 MB', 'maxBytes', { maxBytes: 16_777_217 }),
  onMusic.bad('生成音乐超过 32 MB', 'maxBytes', { maxBytes: 33_554_433 }),
  onVideo.bad('生成视频超过 64 MB', 'maxBytes', { maxBytes: 67_108_865 }),
  onSpeech.bad('没有时长上限', 'maxDurationMs', { maxDurationMs: null }),
  onSpeech.bad('语音合成超过 120 秒', 'maxDurationMs', { maxDurationMs: 120_001 }),
  onMusic.bad('生成音乐超过 300 秒', 'maxDurationMs', { maxDurationMs: 300_001 }),
  onVideo.bad('生成视频超过 300 秒', 'maxDurationMs', { maxDurationMs: 300_001 }),
  onTranscription.bad('OpenAI 兼容的转写超过 600 秒', 'maxDurationMs', {
    protocol: 'openai',
    path: null,
    maxDurationMs: 600_001
  }),
  onTranscription.bad('MiniMax 自己的转写接口超过 500 秒', 'maxDurationMs', { maxDurationMs: 500_001 }),
  onTranscription.bad('MiniMax 转写路径末尾带斜杠，一样最长 500 秒', 'maxDurationMs', {
    path: '/v1/speech_to_text/',
    maxDurationMs: 500_001
  }),
  onSpeech.bad('语音合成没有语言', 'languages', { languages: null }),
  onSpeech.bad('语言写成中文', 'languages', { languages: '中文' }),
  onSpeech.bad('语言用下划线', 'languages', { languages: 'zh_CN' }),
  onSpeech.bad('语言重复', 'languages', { languages: 'zh-CN\nzh-CN' }),
  onSpeech.bad('51 种语言', 'languages', { languages: lines(51, i => `zh-A${i + 10}`) }),
  onTranscription.bad('语音转写的语言写法不对', 'languages', { languages: 'zh\n中文' }),
  onSpeech.bad('没有语速', 'speeds', { speeds: null }),
  onSpeech.bad('语速为 0', 'speeds', { speeds: '0' }),
  onSpeech.bad('语速超过 4', 'speeds', { speeds: '1\n4.1' }),
  onSpeech.bad('语速写成倍数', 'speeds', { speeds: '1x' }),
  onSpeech.bad('语速是负数', 'speeds', { speeds: '-1' }),
  onSpeech.bad('语速重复', 'speeds', { speeds: '1\n1.0' }),
  onSpeech.bad('21 个语速', 'speeds', { speeds: lines(21, i => `${(i + 1) / 10}`) }),
  onMusic.bad('没有可选时长', 'durationsSeconds', { durationsSeconds: null }),
  onMusic.bad('时长不是整数', 'durationsSeconds', { durationsSeconds: '30.5' }),
  onMusic.bad('时长超过 300 秒', 'durationsSeconds', { durationsSeconds: '301' }),
  onMusic.bad('时长带单位', 'durationsSeconds', { durationsSeconds: '30秒' }),
  onVideo.bad('视频时长重复', 'durationsSeconds', { durationsSeconds: '6\n6' }),
  onVideo.bad('没有画面比例', 'ratios', { ratios: null }),
  onVideo.bad('画面比例写法不对', 'ratios', { ratios: '16/9' }),
  onVideo.bad('画面比例用了全角冒号', 'ratios', { ratios: '16：9' }),
  onVideo.bad('没有分辨率', 'resolutions', { resolutions: ' ' }),
  onVideo.bad('分辨率 81 个字符', 'resolutions', { resolutions: 'p'.repeat(81) }),
  onVideo.bad('分辨率中间有制表符', 'resolutions', { resolutions: '720p\t高清' }),
  onMusic.bad('没有选纯音乐', 'instrumental', { instrumental: null }),
  onMusic.bad('纯音乐不在范围内', 'instrumental', { instrumental: 'sometimes' }),
  onMusic.bad('纯音乐写成布尔值', 'instrumental', { instrumental: true })
];

const draftCapability: RecordFields = {
  name: '还没想好',
  modelKey: 'new-capability',
  operation: 'text-to-speech',
  visibility: 'internal'
};
const onDraftCapability = samplesFrom<CapabilityRecordField>(draftCapability);

/** 内部的音视频能力：只查标识格式、长度和枚举。只有记录检查用。 */
export const draftCapabilitySamples: readonly RecordSample<CapabilityRecordField>[] = [
  onDraftCapability.good('只有名称、模型标识和能力类型'),
  onDraftCapability.good('可见范围缺失时按内部处理', { visibility: null }),
  onDraftCapability.good('列表和路径还不能公开', { languages: '中文', speeds: '快', path: '以后补' }),
  onDraftCapability.bad('没有模型标识', 'modelKey', { modelKey: null }),
  onDraftCapability.bad('模型标识格式不对', 'modelKey', { modelKey: 'new capability' }),
  onDraftCapability.bad('能力类型不在范围内', 'operation', { operation: 'image-to-video' }),
  onDraftCapability.bad('协议不在范围内', 'protocol', { protocol: 'gemini' }),
  onDraftCapability.bad('纯音乐不在范围内', 'instrumental', { instrumental: 'sometimes' }),
  onDraftCapability.bad('可见范围不在范围内', 'visibility', { visibility: 'draft' }),
  onDraftCapability.bad('备注太长', 'note', { note: '字'.repeat(10_001) }),
  onDraftCapability.bad('列表太长', 'languages', { languages: 'z'.repeat(10_001) })
];

const voice: RecordFields = {
  capabilityId: id(4, 1),
  name: '青涩青年',
  voiceKey: 'male-qn-qingse',
  position: 1
};
const onVoice = samplesFrom<VoiceRecordField>(voice);

/** 音色。一条就是一项，不分内部和公开。 */
export const voiceSamples: readonly RecordSample<VoiceRecordField>[] = [
  onVoice.good('音色'),
  onVoice.good('标识带大写字母和下划线', { voiceKey: 'Voice_01' }),
  onVoice.good('标识 128 个字符', { voiceKey: 'v'.repeat(128) }),
  onVoice.good('没有排序', { position: null }),
  onVoice.bad('没有名称', 'name', { name: null }),
  onVoice.bad('名称 81 个字符', 'name', { name: '字'.repeat(81) }),
  onVoice.bad('名称带换行', 'name', { name: '青涩\n青年' }),
  onVoice.bad('没有音色标识', 'voiceKey', { voiceKey: '' }),
  onVoice.bad('音色标识带空格', 'voiceKey', { voiceKey: 'male qn' }),
  onVoice.bad('音色标识带点', 'voiceKey', { voiceKey: 'male.qn' }),
  onVoice.bad('音色标识 129 个字符', 'voiceKey', { voiceKey: 'v'.repeat(129) })
];

const onConnection = samplesFrom<ConnectionField>(connection);

/** 供应商连接。没有公开不公开，只查标识和长度；地址和密钥不在记录里。 */
export const connectionSamples: readonly RecordSample<ConnectionField>[] = [
  onConnection.good('连接'),
  onConnection.good('标识 60 个字符', { key: 'k'.repeat(60) }),
  onConnection.bad('没有名称', 'name', { name: ' ' }),
  onConnection.bad('没有标识', 'key', { key: null }),
  onConnection.bad('标识带大写字母', 'key', { key: 'Main' }),
  onConnection.bad('标识 61 个字符', 'key', { key: 'k'.repeat(61) }),
  onConnection.bad('备注太长', 'note', { note: '字'.repeat(10_001) })
];

/** 密钥页收到的一个取值，以及收不收。 */
export interface CredentialSample {
  readonly name: string;
  readonly value: string;
  readonly valid: boolean;
}

/** 供应商地址。 */
export const providerBaseUrlSamples: readonly CredentialSample[] = [
  { name: '只有域名', value: 'https://api.example.test', valid: true },
  { name: '带路径', value: 'https://api.example.test/v1', valid: true },
  { name: '末尾带斜杠', value: 'https://api.example.test/v1/', valid: true },
  { name: '写明默认端口', value: 'https://api.example.test:443/v1', valid: true },
  { name: '名字里带着 local 的普通域名', value: 'https://local.example.test/v1', valid: true },
  { name: '空文本', value: '', valid: false },
  { name: '不是 https', value: 'http://api.example.test/v1', valid: false },
  { name: '没有协议', value: 'api.example.test/v1', valid: false },
  { name: '没有域名', value: 'https:///v1', valid: false },
  { name: '前面有空格', value: ' https://api.example.test/v1', valid: false },
  { name: '末尾有换行', value: 'https://api.example.test/v1\n', valid: false },
  { name: '中间有空格', value: 'https://api.example.test/v 1', valid: false },
  { name: '带账号', value: 'https://user:secret@api.example.test/v1', valid: false },
  { name: '带参数', value: 'https://api.example.test/v1?key=1', valid: false },
  { name: '带锚点', value: 'https://api.example.test/v1#top', valid: false },
  { name: '带反斜杠', value: 'https://api.example.test\\v1', valid: false },
  { name: '别的端口', value: 'https://api.example.test:8443/v1', valid: false },
  { name: 'IPv4', value: 'https://10.0.0.1/v1', valid: false },
  { name: '公网的 IPv4', value: 'https://203.0.113.7/v1', valid: false },
  { name: '写成十六进制的 IPv4', value: 'https://0x7f000001/v1', valid: false },
  { name: 'IPv6', value: 'https://[::1]/v1', valid: false },
  { name: '只有一段的主机名', value: 'https://gateway/v1', valid: false },
  { name: '本机', value: 'https://localhost/v1', valid: false },
  { name: 'localhost 结尾', value: 'https://api.localhost/v1', valid: false },
  { name: 'local 结尾', value: 'https://nas.local/v1', valid: false },
  { name: 'internal 结尾', value: 'https://metadata.Internal/v1', valid: false }
];

/** 供应商密钥。 */
export const providerApiKeySamples: readonly CredentialSample[] = [
  { name: '普通密钥', value: 'sk-fixture_0123.ABC', valid: true },
  { name: '可见字符的两端', value: '!~', valid: true },
  { name: '4096 个字符', value: 'k'.repeat(4096), valid: true },
  { name: '空文本', value: '', valid: false },
  { name: '中间有空格', value: 'sk fixture', valid: false },
  { name: '末尾有换行', value: 'sk-fixture\n', valid: false },
  { name: '前面有制表符', value: '\tsk-fixture', valid: false },
  { name: '带中文', value: 'sk-密钥', valid: false },
  { name: '带不换行空格', value: 'sk-fixture\u00a0', valid: false },
  { name: '4097 个字符', value: 'k'.repeat(4097), valid: false }
];

/** 一份主干，和它发布出来应有的样子。 */
export interface CatalogSample {
  /** 说明，用作用例名 */
  readonly name: string;
  readonly records: readonly WorkbenchRecord[];
  /** 设了密钥的连接，键是连接的记录标识 */
  readonly credentials: Readonly<Record<string, ProviderCredential>>;
  /** 能力的公开标识，键是能力的记录标识 */
  readonly identities: Readonly<Record<string, CapabilityIdentity>>;
  /** 拒绝合并时是哪条公开记录、什么原因；为 null 表示能发布 */
  readonly refusal: { readonly recordId: string; readonly code: CatalogRefusalCode } | null;
  /** 发布出来的图片模型的标识，按目录里的顺序。拒绝时为空 */
  readonly models: readonly string[];
  /** 发布出来的能力的记录标识，按目录里的顺序。拒绝时为空 */
  readonly capabilities: readonly string[];
  /** 公开了但缺密钥、所以不出现的条目，先图片模型后能力 */
  readonly waiting: readonly CatalogWaiting[];
}

const SPARE = id(1, 2);
const record = (entity: string, recordId: string, fields: RecordFields): WorkbenchRecord => ({
  id: recordId,
  entity,
  fields
});
const connections = [
  record('ProviderConnection', CONNECTION, connection),
  record('ProviderConnection', SPARE, { ...connection, name: '备用供应商', key: 'spare' })
];
const imageModel = (index: number, fields: RecordFields, base = openai) =>
  record('ImageModel', id(2, index), { ...base, key: `model-${index}`, name: `模型 ${index}`, ...fields });
const imageOption = (index: number, model: number, fields: RecordFields = {}) =>
  record('ImageModelOption', id(3, index), { ...option, modelId: id(2, model), ...fields });
const mediaCapability = (index: number, fields: RecordFields, base = transcription) =>
  record('MediaCapability', id(4, index), {
    ...base,
    modelKey: `capability-${index}`,
    name: `能力 ${index}`,
    ...fields
  });
const capabilityVoice = (index: number, capability: number, fields: RecordFields = {}) =>
  record('CapabilityVoice', id(5, index), {
    ...voice,
    capabilityId: id(4, capability),
    voiceKey: `voice-${index}`,
    ...fields
  });
const many = (count: number, make: (index: number) => WorkbenchRecord) =>
  Array.from({ length: count }, (_, i) => make(i + 1));

const credential: ProviderCredential = { baseUrl: 'https://api.example.test/v1', apiKey: 'sk-fixture' };
const everyKey = { [CONNECTION]: credential, [SPARE]: { ...credential, baseUrl: 'https://spare.example.test' } };
/** 每项能力一个固定的公开标识。契约只收 UUID 的版本 1 到 5，记录标识是版本 7，不能直接用。 */
const identitiesOf = (records: readonly WorkbenchRecord[]) =>
  Object.fromEntries(
    records
      .filter(item => item.entity === 'MediaCapability')
      .map((item): [string, CapabilityIdentity] => [
        item.id,
        { id: `10000000-0000-4000-8000-${item.id.slice(-12)}`, revision: 3 }
      ])
  );

interface Outcome {
  readonly models?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly waiting?: readonly CatalogWaiting[];
  readonly credentials?: Readonly<Record<string, ProviderCredential>>;
}
const published = (name: string, records: readonly WorkbenchRecord[], outcome: Outcome): CatalogSample => ({
  name,
  records: [...connections, ...records],
  credentials: outcome.credentials ?? everyKey,
  identities: identitiesOf(records),
  refusal: null,
  models: outcome.models ?? [],
  capabilities: outcome.capabilities ?? [],
  waiting: outcome.waiting ?? []
});
const refused = (
  name: string,
  code: CatalogRefusalCode,
  recordId: string,
  records: readonly WorkbenchRecord[],
  credentials: Readonly<Record<string, ProviderCredential>> = everyKey
): CatalogSample => ({
  name,
  records: [...connections, ...records],
  credentials,
  identities: identitiesOf(records),
  refusal: { recordId, code },
  models: [],
  capabilities: [],
  waiting: []
});

/** 要看整份主干才知道结论的样例：排序、缺密钥、子记录、重复和数量上限。 */
export const catalogSamples: readonly CatalogSample[] = [
  published('只有连接，没有条目', [], {}),
  published(
    '内部的条目不公开，没填完、缺子记录也不管',
    [
      imageModel(1, { visibility: 'internal', upstreamModel: null }),
      imageModel(2, { visibility: 'internal' }, gemini),
      imageModel(3, { visibility: null }),
      mediaCapability(1, { visibility: 'internal' }, speech)
    ],
    {}
  ),
  published(
    '按排序从小到大，空着的排在最后，一样的按记录标识',
    [
      imageModel(4, { position: null }),
      imageModel(3, { position: 0 }),
      imageModel(2, { position: 5 }),
      imageModel(1, { position: 5 }),
      mediaCapability(3, { position: undefined }),
      mediaCapability(2, { position: 10 }),
      mediaCapability(1, { position: 9 })
    ],
    {
      models: ['model-3', 'model-1', 'model-2', 'model-4'],
      capabilities: [id(4, 1), id(4, 2), id(4, 3)]
    }
  ),
  published(
    '自定义的 Gemini 模型带画幅组合',
    [
      imageModel(1, {}, gemini),
      imageOption(1, 1, { position: 2 }),
      imageOption(2, 1, { aspectRatio: '1:1', outputSize: '1024x1024', position: 1 }),
      imageOption(3, 1, { resolution: '2K', outputSize: '2752x1536', position: null })
    ],
    { models: ['model-1'] }
  ),
  published(
    'Gemini 官方预设不用填画幅组合',
    [imageModel(1, { preset: 'official', upstreamModel: 'gemini-3-pro-image' }, gemini)],
    { models: ['model-1'] }
  ),
  published(
    'Gemini 官方预设填了画幅组合，以填的为准',
    [imageModel(1, { preset: 'official', upstreamModel: 'gemini-3-pro-image' }, gemini), imageOption(1, 1)],
    { models: ['model-1'] }
  ),
  published(
    '语音合成带音色',
    [mediaCapability(1, {}, speech), capabilityVoice(1, 1, { position: 2 }), capabilityVoice(2, 1, { position: 1 })],
    { capabilities: [id(4, 1)] }
  ),
  published('改成转写的能力还留着音色，用不到就不管', [mediaCapability(1, {}), capabilityVoice(1, 1)], {
    capabilities: [id(4, 1)]
  }),
  published(
    '缺密钥的条目不出现，其余照常',
    [
      imageModel(1, {}),
      imageModel(2, { connectionId: SPARE }),
      mediaCapability(1, { connectionId: SPARE }),
      mediaCapability(2, {})
    ],
    {
      credentials: { [CONNECTION]: credential },
      models: ['model-1'],
      capabilities: [id(4, 2)],
      waiting: [
        { kind: 'image-model', id: id(2, 2), name: '模型 2', key: 'model-2', connectionId: SPARE },
        { kind: 'media-capability', id: id(4, 1), name: '能力 1', key: 'capability-1', connectionId: SPARE }
      ]
    }
  ),
  published(
    '同一个模型标识可以有几种能力，也能接在不同的连接上',
    [
      mediaCapability(1, { modelKey: 'shared' }),
      mediaCapability(2, { modelKey: 'shared', connectionId: SPARE }),
      mediaCapability(3, { modelKey: 'shared' }, music)
    ],
    { capabilities: [id(4, 1), id(4, 2), id(4, 3)] }
  ),
  published(
    '刚好 20 个公开的图片模型',
    [...many(20, i => imageModel(i, { position: i })), imageModel(21, { visibility: 'internal' })],
    { models: many(20, i => imageModel(i, {})).map(item => String(item.fields['key'])) }
  ),
  published(
    '刚好 200 项公开的能力',
    many(200, i => mediaCapability(i, { position: i })),
    {
      capabilities: many(200, i => mediaCapability(i, {})).map(item => item.id)
    }
  ),
  published('刚好 200 个音色', [mediaCapability(1, {}, speech), ...many(200, i => capabilityVoice(i, 1))], {
    capabilities: [id(4, 1)]
  }),

  refused('公开的图片模型没填完', 'invalid-field', id(2, 1), [imageModel(1, { credits: null })]),
  refused('公开的能力没填完', 'invalid-field', id(4, 1), [mediaCapability(1, { maxBytes: null })]),
  refused('连接已经不在主干上', 'missing-connection', id(2, 1), [imageModel(1, { connectionId: id(1, 9) })]),
  refused('能力的连接已经不在主干上', 'missing-connection', id(4, 1), [mediaCapability(1, { connectionId: id(1, 9) })]),
  refused('自定义的 Gemini 模型没有画幅组合', 'missing-child', id(2, 1), [
    imageModel(1, {}, gemini),
    imageModel(2, { visibility: 'internal' }, gemini),
    imageOption(1, 2)
  ]),
  refused('没有画幅组合的模型缺密钥时一样拒绝', 'missing-child', id(2, 1), [imageModel(1, {}, gemini)], {}),
  refused('语音合成没有音色', 'missing-child', id(4, 1), [mediaCapability(1, {}, speech)]),
  refused('画幅和分辨率的组合重复', 'duplicate-child', id(2, 1), [
    imageModel(1, {}, gemini),
    imageOption(1, 1),
    imageOption(2, 1, { outputSize: '1280x720' })
  ]),
  refused('音色重复', 'duplicate-child', id(4, 1), [
    mediaCapability(1, {}, speech),
    capabilityVoice(1, 1, { voiceKey: 'same' }),
    capabilityVoice(2, 1, { voiceKey: 'same', name: '另一个名字' })
  ]),
  refused('不是 Gemini 的模型带着画幅组合', 'unexpected-child', id(2, 1), [imageModel(1, {}), imageOption(1, 1)]),
  refused('画幅组合不合格', 'invalid-child', id(2, 1), [
    imageModel(1, {}, gemini),
    imageOption(1, 1, { outputSize: '768x1376' })
  ]),
  refused('音色不合格', 'invalid-child', id(4, 1), [
    mediaCapability(1, {}, speech),
    capabilityVoice(1, 1, { voiceKey: 'male qn' })
  ]),
  refused('201 个音色', 'too-many-children', id(4, 1), [
    mediaCapability(1, {}, speech),
    ...many(201, i => capabilityVoice(i, 1))
  ]),
  refused('两个公开的图片模型标识重复', 'duplicate-key', id(2, 2), [
    imageModel(1, { key: 'same' }),
    imageModel(2, { key: 'same' })
  ]),
  refused(
    '21 个公开的图片模型',
    'too-many-public',
    id(2, 21),
    many(21, i => imageModel(i, { position: i }))
  ),
  refused(
    '21 个公开的图片模型都缺密钥，一样算超过',
    'too-many-public',
    id(2, 21),
    many(21, i => imageModel(i, { position: i })),
    {}
  ),
  refused(
    '201 项公开的能力',
    'too-many-public',
    id(4, 201),
    many(201, i => mediaCapability(i, { position: i }))
  )
];
