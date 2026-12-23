import type { PromptTemplate } from './prompt-template.ts';

/**
 * 首批提示词模板。工作台的导入命令和 Cloudflare 部署的种子 SQL 都从这一份生成，标识、标题、正文和署名不要改动。
 *
 * 不从包入口导出：用户端只认线上目录，这份清单不能再打进用户端产物。
 */
export const starterTemplates: readonly PromptTemplate[] = [
  {
    id: 'ceramic',
    title: '一件陶器，也有自己的年轮',
    purpose: '产品海报',
    style: '陶瓷肌理 / 克制排版 / 静物',
    tags: ['陶瓷肌理', '克制排版', '静物'],
    prompt:
      '设计一张当代陶瓷展览海报。灰色肌理背景，俯拍陶盘与白色花器，釉面如同年轮，克制排版和斜射自然光，呈现安静的工艺质感。',
    image: '/image-examples/ceramic.jpg',
    alt: '一件陶器，也有自己的年轮 — 社区参考示例',
    updatedAt: '2026-10-23',
    author: '蛋黄堡',
    source: 'https://github.com/YouMind-OpenLab/awesome-gpt-image-2',
    rights: 'community-reference',
    referenceModel: null,
    needsReference: false,
    featuredRank: 2
  },
  {
    id: 'map',
    title: '画一张可以带走的城市记忆',
    purpose: '创意设计',
    style: '城市地图 / 美食手绘 / 旅行',
    tags: ['城市地图', '美食手绘', '旅行'],
    prompt:
      '为成都绘制一张温暖有趣的手绘美食地图。水彩与复古纸张，标记街道、小吃和地标，以可爱的大熊猫作为中心插画，加入清楚易读的中文地名。',
    image: '/image-examples/map.jpg',
    alt: '画一张可以带走的城市记忆 — 社区参考示例',
    updatedAt: '2026-10-23',
    author: '皮皮特',
    source: 'https://github.com/YouMind-OpenLab/awesome-gpt-image-2',
    rights: 'community-reference',
    referenceModel: null,
    needsReference: false,
    featuredRank: 3
  },
  {
    id: 'illustration',
    title: '把平凡日常，画成一个故事',
    purpose: '插画绘本',
    style: '手绘笔触 / 暖色纸张 / 日常',
    tags: ['手绘笔触', '暖色纸张', '日常'],
    prompt:
      '温暖的手绘绘本插画：妈妈和孩子在周末水果摊前挑选苹果，复古纸张肌理，柔和暖色，自然表情，植物细节和轻盈笔触，营造快乐的日常。',
    image: '/image-examples/illustration.jpg',
    alt: '把平凡日常，画成一个故事 — 社区参考示例',
    updatedAt: '2026-10-23',
    author: 'Simply Ray',
    source: 'https://github.com/YouMind-OpenLab/awesome-gpt-image-2',
    rights: 'community-reference',
    referenceModel: null,
    needsReference: false,
    featuredRank: 4
  },
  {
    id: 'vr',
    title: '让复杂产品，变得一目了然',
    purpose: '创意设计',
    style: '产品拆解 / 冷色背景 / 工业美学',
    tags: ['产品拆解', '冷色背景', '工业美学'],
    prompt:
      '精密的 VR 头显产品拆解海报，垂直爆炸视图，每层零件悬浮排列，浅灰蓝背景，柔和棚拍灯光，工业设计杂志风格，留出结构说明区。',
    image: '/image-examples/vr.jpg',
    alt: '让复杂产品，变得一目了然 — 社区参考示例',
    updatedAt: '2026-10-23',
    author: 'wory＠ホッピング中',
    source: 'https://github.com/YouMind-OpenLab/awesome-gpt-image-2',
    rights: 'community-reference',
    referenceModel: null,
    needsReference: false,
    featuredRank: 5
  },
  {
    id: 'portrait',
    title: '把喜欢的人，放进温柔的画里',
    purpose: '人像头像',
    style: '绘本头像 / 柔和配色 / 温暖',
    tags: ['绘本头像', '柔和配色', '温暖'],
    prompt:
      '创作一张绘本风格头像：母亲与小女孩亲密相拥，两个人都在微笑。彩铅与水彩手绘质感，奶油色背景，柔和粉色与蓝色，画面充满温暖。',
    image: '/image-examples/portrait.jpg',
    alt: '把喜欢的人，放进温柔的画里 — 社区参考示例',
    updatedAt: '2026-10-23',
    author: 'Sairah',
    source: 'https://github.com/YouMind-OpenLab/awesome-gpt-image-2',
    rights: 'community-reference',
    referenceModel: null,
    needsReference: false,
    featuredRank: 6
  },
  {
    id: 'minimal-perfume',
    title: '用留白，让产品成为主角',
    purpose: '产品海报',
    style: '品牌视觉 / 极简 / 产品摄影',
    tags: ['品牌视觉', '极简', '产品摄影'],
    prompt:
      '极简香水产品海报，透明玻璃瓶置于米色石材上，柔和侧光，精致的液体与玻璃细节，画面顶部留白，安静的高端杂志摄影风格。',
    image: '/prompt-art/minimal-perfume.svg',
    alt: '用留白，让产品成为主角 — 原创构图示意',
    updatedAt: '2026-10-23',
    author: 'Aiao',
    source: 'Aiao 原创文本与构图示意',
    rights: 'aiao-original-text-and-svg',
    referenceModel: null,
    needsReference: false,
    featuredRank: 7
  },
  {
    id: 'coastline',
    title: '把海风，留在一张照片里',
    purpose: '创意设计',
    style: '海岸 / 电影感 / 自然',
    tags: ['海岸', '电影感', '自然'],
    prompt:
      '一张电影感海岸风景照片，远处碧蓝海湾，近处白色岩石与绿色植物，清晨柔和金色光线，真实胶片颗粒，宁静宽阔的构图。',
    image: '/prompt-art/coastline.svg',
    alt: '把海风，留在一张照片里 — 原创构图示意',
    updatedAt: '2026-10-23',
    author: 'Aiao',
    source: 'Aiao 原创文本与构图示意',
    rights: 'aiao-original-text-and-svg',
    referenceModel: null,
    needsReference: false,
    featuredRank: 8
  },
  {
    id: 'botanical-poster',
    title: '为植物，写一首视觉的诗',
    purpose: '插画绘本',
    style: '植物 / 手绘 / 自然',
    tags: ['植物', '手绘', '自然'],
    prompt:
      '为春日植物展创作一张手绘插画海报。细腻水彩叶片、野花与植物标本，米白纸张，绿色和浅黄色，清晰而轻盈的画面。',
    image: '/prompt-art/botanical-poster.svg',
    alt: '为植物，写一首视觉的诗 — 原创构图示意',
    updatedAt: '2026-10-23',
    author: 'Aiao',
    source: 'Aiao 原创文本与构图示意',
    rights: 'aiao-original-text-and-svg',
    referenceModel: null,
    needsReference: false,
    featuredRank: 9
  },
  {
    id: 'quiet-portrait',
    title: '一束光，讲一个人的故事',
    purpose: '人像头像',
    style: '自然肖像 / 光影 / 胶片',
    tags: ['自然肖像', '光影', '胶片'],
    prompt:
      '创作一张自然人像，一位短发年轻人坐在窗边阅读，柔和侧光照亮面部，安静背景，真实皮肤细节，暖色胶片质感，友善平静的表情。',
    image: '/prompt-art/quiet-portrait.svg',
    alt: '一束光，讲一个人的故事 — 原创构图示意',
    updatedAt: '2026-10-23',
    author: 'Aiao',
    source: 'Aiao 原创文本与构图示意',
    rights: 'aiao-original-text-and-svg',
    referenceModel: null,
    needsReference: false,
    featuredRank: 10
  },
  {
    id: 'night-city',
    title: '收集城市，夜晚的颜色',
    purpose: '创意设计',
    style: '雨夜 / 霓虹 / 街头摄影',
    tags: ['雨夜', '霓虹', '街头摄影'],
    prompt: '雨夜的城市街道，霓虹灯倒映在路面，一位撑透明伞的行人，蓝色与暖橙色对比，纪实街头摄影，真实电影质感。',
    image: '/prompt-art/night-city.svg',
    alt: '收集城市，夜晚的颜色 — 原创构图示意',
    updatedAt: '2026-10-23',
    author: 'Aiao',
    source: 'Aiao 原创文本与构图示意',
    rights: 'aiao-original-text-and-svg',
    referenceModel: null,
    needsReference: false,
    featuredRank: 11
  },
  {
    id: 'festival-poster',
    title: '给重要的日子，一张海报',
    purpose: '产品海报',
    style: '节日 / 平面设计 / 中文排版',
    tags: ['节日', '平面设计', '中文排版'],
    prompt:
      '为秋日市集设计一张温暖的活动海报。橙色、米白与深绿配色，手绘食物、植物和手作摊位，加入清晰的「秋日好市」标题，排版简洁有趣。',
    image: '/prompt-art/festival-poster.svg',
    alt: '给重要的日子，一张海报 — 原创构图示意',
    updatedAt: '2026-10-23',
    author: 'Aiao',
    source: 'Aiao 原创文本与构图示意',
    rights: 'aiao-original-text-and-svg',
    referenceModel: null,
    needsReference: false,
    featuredRank: 12
  }
];
