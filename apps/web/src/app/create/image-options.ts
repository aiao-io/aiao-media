import { IMAGE_RESOLUTIONS, type ImageAspectRatio, type PlatformModel } from '@aiao-media/api-contracts';
import { computed, signal } from '@angular/core';
import { LocalMediaError, type LocalMediaStore } from '../../local-data/index';

export const imageModelKey = 'platform-model-v1';
export const imageParametersKey = 'image-options-v1';

/** 一组生成参数。分辨率按模型的接口用 size 或 resolution 里的一个，用不上的是空的。 */
export interface ImageParameters {
  aspectRatio: string;
  size: string;
  resolution: string;
  quality: string;
  complexity: string;
  thinkingLevel: string;
  count: number;
}

export const aspectCategory = (value: string): ImageAspectRatio => {
  const [width, height] = value.split(':').map(Number);
  return (
    width === height ? 'square'
    : width > height ? 'landscape'
    : 'portrait'
  );
};
const dimensionsRatio = (size: string): string => {
  const [width, height] = size.split('x').map(Number);
  const divisor = (a: number, b: number): number => (b ? divisor(b, a % b) : a);
  const common = divisor(width, height);
  return `${width / common}:${height / common}`;
};
const pixels = (size: string): number => size.split('x').reduce((area, side) => area * Number(side), 1);
export const formatImageSize = (size: string): string => size.replace('x', ' × ');

/** 模型卡片上的能力标签，只用目录里已有的字段。 */
export function modelTags(model: PlatformModel): string[] {
  const size = model.sizes?.reduce((best, value) => (pixels(value) > pixels(best) ? value : best), model.sizes[0]);
  const resolution = IMAGE_RESOLUTIONS.filter(value => model.resolutions?.includes(value)).at(-1);
  const largest =
    model.protocol === 'gemini' ? resolution
    : size ? formatImageSize(size)
    : undefined;
  return [
    model.supportsImageEditing && '支持参考图',
    largest && `最高 ${largest}`,
    `最多 ${Math.max(...(model.counts ?? [1]))} 张`
  ].filter((tag): tag is string => !!tag);
}

/** 本机存着的参数，读不懂的当成没有记过。 */
export function readImageParameters(payload: string | undefined): ImageParameters | null {
  try {
    const value = JSON.parse(payload ?? 'null') as Partial<ImageParameters> | null;
    const texts = [
      value?.aspectRatio,
      value?.size,
      value?.resolution,
      value?.quality,
      value?.complexity,
      value?.thinkingLevel
    ];
    if (!value || texts.some(text => typeof text !== 'string') || !Number.isSafeInteger(value.count)) return null;
    return value as ImageParameters;
  } catch {
    return null;
  }
}

/** 一起记住模型和参数。另一个标签页也在记时照最新的版本再写一次，以后写的为准。 */
export async function saveImageOptions(
  store: Pick<LocalMediaStore, 'preference' | 'savePreferences'>,
  modelId: string,
  parameters: ImageParameters
): Promise<void> {
  const wanted = [
    { key: imageModelKey, payload: JSON.stringify(modelId) },
    { key: imageParametersKey, payload: JSON.stringify(parameters) }
  ];
  for (;;) {
    const rows = await Promise.all(wanted.map(({ key }) => store.preference(key)));
    const changes = wanted
      .map((change, index) => ({ ...change, revision: rows[index]?.revision ?? null }))
      .filter((change, index) => change.payload !== rows[index]?.payload);
    if (!changes.length) return;
    try {
      await store.savePreferences(changes);
      return;
    } catch (error) {
      if (!(error instanceof LocalMediaError && error.code === 'conflict')) throw error;
    }
  }
}

export interface ImageOptionsHost {
  /** 本机数据正在变动，参数先不能改。 */
  locked(): boolean;
  /** 画幅跟着草稿走，改了要存草稿。 */
  ratioChanged(): void;
  /** 用户改了参数，要记住。 */
  changed(): void;
}

/**
 * 创作表单里选的模型、参数和参考图。
 *
 * 显示的参数由三样东西决定：当前模型开放什么，草稿记着的画幅是横、竖还是方，用户在这个工作区最后选的是什么。
 * 哪一样变了都重新算一遍，所以模型目录、草稿和本机设置谁先读到都一样。
 * 读目录、存本机设置和核对参考图文件由外壳负责。
 */
export class ImageOptions {
  /** 用户在这个工作区最后选的参数。模型不开放其中几项时也不改它，以后又开放了还能用上。 */
  private wanted: ImageParameters | null = null;
  /** 草稿记着的画幅，没有草稿时是 null。 */
  private category: ImageAspectRatio | null = null;

  readonly models = signal<PlatformModel[]>([]);
  readonly modelId = signal('');
  readonly ratio = signal<ImageAspectRatio>('square');
  readonly aspectRatioValue = signal('1:1');
  readonly imageSize = signal('1024x1024');
  readonly imageResolution = signal('');
  readonly imageQuality = signal('');
  readonly imageComplexity = signal('');
  readonly imageThinkingLevel = signal('');
  readonly imageCount = signal(1);
  readonly referenceImage = signal<File | null>(null);
  readonly referencePreviewUrl = signal<string | null>(null);

  readonly selectedModel = computed(() => this.models().find(model => model.id === this.modelId()) ?? null);
  readonly aspectRatios = computed(() => this.selectedModel()?.aspectRatios ?? []);
  readonly resolutions = computed(() => resolutionsOf(this.selectedModel(), this.aspectRatioValue()));
  readonly sizes = computed(() => sizesOf(this.selectedModel(), this.aspectRatioValue()));
  readonly qualities = computed(() => this.selectedModel()?.qualities ?? []);
  readonly complexities = computed(() => this.selectedModel()?.complexities ?? []);
  readonly thinkingLevels = computed(() => this.selectedModel()?.thinkingLevels ?? []);
  readonly counts = computed(() => this.selectedModel()?.counts ?? [1]);
  readonly totalCredits = computed(() => (this.selectedModel()?.credits ?? 0) * this.imageCount());
  /** 参数按钮上的一行：宽高比、分辨率、张数。 */
  readonly summary = computed(() => {
    const model = this.selectedModel();
    if (!model) return '';
    const resolution = model.protocol === 'gemini' ? this.imageResolution() : formatImageSize(this.imageSize());
    return [this.aspectRatioValue(), resolution, `${this.imageCount()} 张`].filter(Boolean).join(' · ');
  });

  constructor(private readonly host: ImageOptionsHost) {}

  setRatio(ratio: ImageAspectRatio): void {
    if (this.host.locked()) return;
    const option = this.aspectRatios().find(value => aspectCategory(value) === ratio);
    if (option) this.setAspectRatioValue(option);
    else {
      this.ratio.set(ratio);
      this.category = ratio;
      this.host.ratioChanged();
    }
  }
  setAspectRatioValue(value: string): void {
    const model = this.selectedModel();
    if (this.host.locked() || !model?.aspectRatios?.includes(value)) return;
    this.category = aspectCategory(value);
    this.apply(model, { ...this.snapshot(), aspectRatio: value });
    this.keep();
    this.host.ratioChanged();
  }
  setImageSize(value: string): void {
    if (this.host.locked() || !this.selectedModel()?.sizes?.includes(value)) return;
    const ratio = dimensionsRatio(value);
    if (ratio !== this.aspectRatioValue()) this.setAspectRatioValue(ratio);
    this.set(this.imageSize, value);
  }
  setImageResolution(value: string): void {
    if (this.resolutions().includes(value)) this.set(this.imageResolution, value);
  }
  setImageQuality(value: string): void {
    if (this.qualities().includes(value)) this.set(this.imageQuality, value);
  }
  setImageComplexity(value: string): void {
    if (this.complexities().includes(value)) this.set(this.imageComplexity, value);
  }
  setImageThinkingLevel(value: string): void {
    if (this.thinkingLevels().includes(value)) this.set(this.imageThinkingLevel, value);
  }
  setImageCount(value: number): void {
    if (this.counts().includes(value)) this.set(this.imageCount, value);
  }

  setReferenceImage(file: File): void {
    this.clearReferenceImage();
    this.referenceImage.set(file);
    this.referencePreviewUrl.set(URL.createObjectURL(file));
  }
  clearReferenceImage(): void {
    const preview = this.referencePreviewUrl();
    if (preview) URL.revokeObjectURL(preview);
    this.referenceImage.set(null);
    this.referencePreviewUrl.set(null);
  }

  /** 换了工作区：上一份选的都不带过去。 */
  forget(): void {
    this.wanted = null;
    this.category = null;
    this.ratio.set('square');
    this.clearReferenceImage();
  }
  /** 读到了这个工作区记住的参数。 */
  recall(parameters: ImageParameters | null): void {
    this.wanted = parameters;
  }
  /** 读到了草稿。草稿只记画幅是横、竖还是方，记住的宽高比属于同一档就用它，否则用模型里这一档的第一个。 */
  restoreRatio(ratio: ImageAspectRatio | null): void {
    this.category = ratio;
    if (ratio) this.ratio.set(ratio);
    const model = this.selectedModel();
    if (model) this.apply(model, this.wanted);
  }
  /** 用户换了模型：新模型支持的保留，其余用它的默认值。返回自己选过、没能留下的几项。 */
  choose(id: string): string[] {
    const before = this.selectedModel(),
      parameters = this.snapshot();
    this.modelId.set(id);
    const model = this.selectedModel();
    if (!model) return [];
    // 这里以屏幕上的画幅为准，草稿跟着改：不然新模型没有草稿那一档时，换回来又变回去了
    const draft = this.category;
    if (draft) this.category = this.ratio();
    const lost = this.replaced(model, this.apply(model, parameters), parameters, before);
    this.wanted = this.snapshot();
    if (draft) {
      this.category = this.ratio();
      if (this.category !== draft) this.host.ratioChanged();
    }
    return lost;
  }
  /** 目录或者本机设置读到了：照记住的参数重新算。返回已经不开放的几项。 */
  adopt(model: PlatformModel): string[] {
    this.modelId.set(model.id);
    return this.replaced(model, this.apply(model, this.wanted), this.wanted, null);
  }

  snapshot(): ImageParameters {
    return {
      aspectRatio: this.aspectRatioValue(),
      size: this.imageSize(),
      resolution: this.imageResolution(),
      quality: this.imageQuality(),
      complexity: this.imageComplexity(),
      thinkingLevel: this.imageThinkingLevel(),
      count: this.imageCount()
    };
  }
  /** 提交时用的参数，只带当前模型开放的。 */
  request(model: PlatformModel) {
    return {
      ...(model.protocol === 'gemini' ? { resolution: this.imageResolution() } : { size: this.imageSize() }),
      ...(this.imageQuality() ? { quality: this.imageQuality() } : {}),
      ...(this.imageComplexity() ? { complexity: this.imageComplexity() } : {}),
      ...(this.imageThinkingLevel() ? { thinkingLevel: this.imageThinkingLevel() } : {})
    };
  }

  private set<T>(option: { set(value: T): void }, value: T): void {
    if (this.host.locked()) return;
    option.set(value);
    this.keep();
  }
  private keep(): void {
    this.wanted = this.snapshot();
    this.host.changed();
  }
  /** 按模型算出要用的参数。返回参考图是不是因为模型不支持被拿掉了。 */
  private apply(model: PlatformModel, wanted: ImageParameters | null): boolean {
    const ratios = model.aspectRatios ?? [],
      category = this.category;
    const fits = (value: string) => !category || aspectCategory(value) === category;
    const aspectRatio =
      [wanted?.aspectRatio, ...ratios].find(value => value && ratios.includes(value) && fits(value)) ??
      ratios[0] ??
      '1:1';
    this.aspectRatioValue.set(aspectRatio);
    this.ratio.set(aspectCategory(aspectRatio));
    this.imageSize.set(kept(wanted?.size, sizesOf(model, aspectRatio)) || (model.sizes?.[0] ?? ''));
    this.imageResolution.set(kept(wanted?.resolution, resolutionsOf(model, aspectRatio)));
    this.imageQuality.set(kept(wanted?.quality, model.qualities));
    this.imageComplexity.set(kept(wanted?.complexity, model.complexities));
    this.imageThinkingLevel.set(kept(wanted?.thinkingLevel, model.thinkingLevels));
    const counts = model.counts ?? [1];
    this.imageCount.set(wanted && counts.includes(wanted.count) ? wanted.count : counts[0]);
    if (model.supportsImageEditing || !this.referenceImage()) return false;
    this.clearReferenceImage();
    return true;
  }
  /** `before` 是换之前的模型：停在它的默认值上的，不算自己选过。读目录时没有它，记住的都算。 */
  private replaced(
    model: PlatformModel,
    referenceRemoved: boolean,
    from: ImageParameters | null,
    before: PlatformModel | null
  ): string[] {
    if (!from) return referenceRemoved ? ['参考图'] : [];
    const now = this.snapshot();
    const picked = <T>(value: T, options: readonly T[] | undefined) => !before || value !== options?.[0];
    const size = from.resolution || from.size;
    const sameRatio = now.aspectRatio === from.aspectRatio;
    const offered = model.sizes?.includes(size) || model.resolutions?.includes(size);
    const sizes = before?.protocol === 'gemini' ? resolutionsOf : sizesOf;
    return [
      !model.aspectRatios?.includes(from.aspectRatio) && '宽高比',
      size &&
        size !== (now.resolution || now.size) &&
        (sameRatio || !offered) &&
        picked(size, sizes(before, from.aspectRatio)) &&
        '分辨率',
      from.quality && from.quality !== now.quality && picked(from.quality, before?.qualities) && '质量',
      from.complexity &&
        from.complexity !== now.complexity &&
        picked(from.complexity, before?.complexities) &&
        '复杂度',
      from.thinkingLevel &&
        from.thinkingLevel !== now.thinkingLevel &&
        picked(from.thinkingLevel, before?.thinkingLevels) &&
        '思考强度',
      from.count !== now.count && picked(from.count, before?.counts) && '张数',
      referenceRemoved && '参考图'
    ].filter((label): label is string => !!label);
  }
}

const kept = (wanted: string | undefined, options: readonly string[] | undefined): string =>
  wanted && options?.includes(wanted) ? wanted : (options?.[0] ?? '');
/** 这个宽高比下能选的尺寸。 */
function sizesOf(model: PlatformModel | null, aspectRatio: string): string[] {
  return (model?.sizes ?? []).filter(size => dimensionsRatio(size) === aspectRatio);
}
/** 这个宽高比下能选的分辨率档位。 */
function resolutionsOf(model: PlatformModel | null, aspectRatio: string): string[] {
  if (model?.protocol === 'gemini' && model.imageOptions)
    return model.imageOptions.filter(option => option.aspectRatio === aspectRatio).map(option => option.resolution);
  return model?.resolutions ?? [];
}
