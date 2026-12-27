import type { ImageAspectRatio, PlatformModel } from '@aiao-media/api-contracts';
import { computed, signal } from '@angular/core';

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
export const formatImageSize = (size: string): string => size.replace('x', ' × ');

export interface ImageOptionsHost {
  /** 有图片任务在跑，参数先不能改。 */
  locked(): boolean;
  /** 画幅跟着草稿走，改了要存草稿。 */
  ratioChanged(): void;
}

/**
 * 创作表单里选的模型、参数和参考图。
 * 读模型目录、记住选了哪个模型和核对参考图文件由外壳负责，这里只保证选的都是当前模型开放的。
 */
export class ImageOptions {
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
  readonly resolutions = computed(() => {
    const model = this.selectedModel();
    if (model?.protocol === 'gemini' && model.imageOptions)
      return model.imageOptions
        .filter(option => option.aspectRatio === this.aspectRatioValue())
        .map(option => option.resolution);
    return model?.resolutions ?? [];
  });
  readonly sizes = computed(() =>
    (this.selectedModel()?.sizes ?? []).filter(size => dimensionsRatio(size) === this.aspectRatioValue())
  );
  readonly qualities = computed(() => this.selectedModel()?.qualities ?? []);
  readonly complexities = computed(() => this.selectedModel()?.complexities ?? []);
  readonly thinkingLevels = computed(() => this.selectedModel()?.thinkingLevels ?? []);
  readonly counts = computed(() => this.selectedModel()?.counts ?? [1]);
  readonly totalCredits = computed(() => (this.selectedModel()?.credits ?? 0) * this.imageCount());

  constructor(private readonly host: ImageOptionsHost) {}

  setRatio(ratio: ImageAspectRatio): void {
    if (this.host.locked()) return;
    const option = this.aspectRatios().find(value => aspectCategory(value) === ratio);
    if (option) this.setAspectRatioValue(option);
    else this.ratio.set(ratio);
    this.host.ratioChanged();
  }
  setAspectRatioValue(value: string): void {
    const model = this.selectedModel();
    if (this.host.locked() || !model?.aspectRatios?.includes(value)) return;
    this.aspectRatioValue.set(value);
    this.ratio.set(aspectCategory(value));
    this.normalize(model);
    this.host.ratioChanged();
  }
  setImageSize(value: string): void {
    if (this.host.locked() || !this.selectedModel()?.sizes?.includes(value)) return;
    this.setAspectRatioValue(dimensionsRatio(value));
    this.imageSize.set(value);
  }
  setImageResolution(value: string): void {
    if (this.host.locked() || !this.resolutions().includes(value)) return;
    this.imageResolution.set(value);
  }
  setImageQuality(value: string): void {
    if (this.host.locked() || !this.qualities().includes(value)) return;
    this.imageQuality.set(value);
  }
  setImageComplexity(value: string): void {
    if (this.host.locked() || !this.complexities().includes(value)) return;
    this.imageComplexity.set(value);
  }
  setImageThinkingLevel(value: string): void {
    if (this.host.locked() || !this.thinkingLevels().includes(value)) return;
    this.imageThinkingLevel.set(value);
  }
  setImageCount(value: number): void {
    if (this.host.locked() || !this.counts().includes(value)) return;
    this.imageCount.set(value);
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

  /** 草稿只记三档画幅，换成当前模型里同一档的第一个宽高比。 */
  restoreRatio(ratio: ImageAspectRatio): void {
    this.ratio.set(ratio);
    const value = this.aspectRatios().find(option => aspectCategory(option) === ratio);
    if (!value) return;
    this.aspectRatioValue.set(value);
    const size = this.sizes()[0];
    if (size) this.imageSize.set(size);
  }
  /** 换了模型：全部回到它的默认值，参考图也移除。 */
  reset(model: PlatformModel): void {
    const aspectRatio = model.aspectRatios?.[0] ?? '1:1';
    this.aspectRatioValue.set(aspectRatio);
    this.ratio.set(aspectCategory(aspectRatio));
    this.imageSize.set(model.sizes?.find(size => dimensionsRatio(size) === aspectRatio) ?? model.sizes?.[0] ?? '');
    this.imageResolution.set(
      model.protocol === 'gemini' && model.imageOptions ?
        (model.imageOptions.find(option => option.aspectRatio === aspectRatio)?.resolution ?? '')
      : (model.resolutions?.[0] ?? '')
    );
    this.imageQuality.set(model.qualities?.[0] ?? '');
    this.imageComplexity.set(model.complexities?.[0] ?? '');
    this.imageThinkingLevel.set(model.thinkingLevels?.[0] ?? '');
    this.imageCount.set(model.counts?.[0] ?? 1);
    this.clearReferenceImage();
  }
  /** 目录或宽高比变了：还开放的保留，其余换成默认值。 */
  normalize(model: PlatformModel): void {
    const aspectRatio =
      model.aspectRatios?.includes(this.aspectRatioValue()) ?
        this.aspectRatioValue()
      : (model.aspectRatios?.[0] ?? '1:1');
    this.aspectRatioValue.set(aspectRatio);
    this.ratio.set(aspectCategory(aspectRatio));
    const sizes = (model.sizes ?? []).filter(size => dimensionsRatio(size) === aspectRatio);
    if (!sizes.includes(this.imageSize())) this.imageSize.set(sizes[0] ?? model.sizes?.[0] ?? '');
    if (!this.resolutions().includes(this.imageResolution())) this.imageResolution.set(this.resolutions()[0] ?? '');
    if (!model.qualities?.includes(this.imageQuality())) this.imageQuality.set(model.qualities?.[0] ?? '');
    if (!model.complexities?.includes(this.imageComplexity())) this.imageComplexity.set(model.complexities?.[0] ?? '');
    if (!model.thinkingLevels?.includes(this.imageThinkingLevel()))
      this.imageThinkingLevel.set(model.thinkingLevels?.[0] ?? '');
    if (!model.counts?.includes(this.imageCount())) this.imageCount.set(model.counts?.[0] ?? 1);
    if (!model.supportsImageEditing) this.clearReferenceImage();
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
}
