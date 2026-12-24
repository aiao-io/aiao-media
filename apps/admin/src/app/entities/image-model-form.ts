import { officialImagePresets, type ImageResponseProtocol } from '@aiao-media/api-contracts';
import {
  IMAGE_CREDITS_MAX,
  IMAGE_MODEL_FIELD_LABELS,
  IMAGE_OPTION_FIELD_LABELS,
  IMAGE_PROTOCOLS,
  imageModelProblems,
  imageOptionProblems,
  isBlank,
  PROTOCOL_NAMES,
  recordFlag,
  type ImageModelRecordField,
  type ImageOptionRecordField,
  type RecordFields
} from '@aiao-media/domain/workbench';
import { ImageModel } from '@aiao-media/domain/workbench/entities';
import type { EntityFormData, FormFieldConfig } from '@aiao/rx-model/headless';
import { CONNECTION_HELP } from './connection-form';
import { formErrors, orderFields, type EntityForm, type EntityFormContext } from './entity-form';

const OPTIONS_TAB = 'media:ImageModelOption';

/** 支持参考图的三种选择。记录里空着、是、否各有意思，一个开关分不出空着和否。 */
const EDITING_CHOICES = ['preset', 'yes', 'no'] as const;
type ImageEditingChoice = (typeof EDITING_CHOICES)[number];

export function imageEditingChoice(value: unknown): ImageEditingChoice {
  if (isBlank(value as RecordFields[string])) return 'preset';
  return recordFlag(value as RecordFields[string]) === true ? 'yes' : 'no';
}
const editingFlag = (choice: unknown): boolean | null => {
  if (choice === 'yes') return true;
  return choice === 'no' ? false : null;
};

/**
 * 表单里的三选一叫 `imageEditing`：下拉选择只存文本，而文本 `'false'` 写进 SQLite 的布尔列会变成「是」。
 * 选的时候由 {@link imageModelForm} 的 `stored` 换成真正的字段。
 *
 * @remarks 保存时表单把两个都写到实体上，这一个不要：不拦下来，实体会把这个没声明的名字也记成改动，
 * 保存之后一直显示有未保存的内容。
 */
Object.defineProperty(ImageModel.prototype, 'imageEditing', { configurable: true, set: () => undefined });

/** 只有部分协议用得到的字段。与记录检查的规则一致，`capability-forms.spec.ts` 逐个协议核对。 */
const PROTOCOL_FIELDS: Readonly<Record<string, readonly ImageResponseProtocol[]>> = {
  sizes: ['openai', 'minimax'],
  qualities: ['openai'],
  complexities: ['openai'],
  thinkingLevels: ['gemini']
};
const PRESET_MODELS = [...officialImagePresets.keys()].join('、');

const protocolOf = (data: EntityFormData) => IMAGE_PROTOCOLS.find(item => item === data['protocol']);
const isOfficial = (data: EntityFormData) => data['preset'] === 'official';

function unusedFields(data: EntityFormData): string[] {
  const protocol = protocolOf(data);
  const lists = Object.keys(PROTOCOL_FIELDS).filter(field => !protocol || !PROTOCOL_FIELDS[field].includes(protocol));
  return protocol === 'minimax' ? [...lists, 'imageEditing'] : lists;
}

function protocolHelp(data: EntityFormData, hasOptions: boolean, nested: boolean): string {
  const protocol = protocolOf(data);
  if (!protocol) return '先选协议，才会显示它用得到的尺寸、质量等字段。没选好可以先存着，送审前必须选。';
  const base = '按供应商接口的格式选。';
  if (protocol !== 'gemini')
    return hasOptions ?
        `${base}这个模型还有画幅组合，${PROTOCOL_NAMES[protocol]}用不到，公开前要到「画幅组合」里删掉。`
      : base;
  const later = nested ? '保存连接之后，再打开这个模型来加。' : '';
  return isOfficial(data) ?
      `${base}「画幅组合」空着就用官方预设的，加了就以加的为准。${later}`
    : `${base}公开前要在「画幅组合」里至少加一个组合。${later}`;
}

/** 列表怎么填，和空着时用什么。 */
function listHelp(data: EntityFormData): Record<string, string> {
  const blank = (custom: string) => (isOfficial(data) ? '空着就用官方预设的。' : custom);
  return {
    sizes: `写成 1024x1024，宽高是 16 的倍数。${blank('空着时是 1024x1024、1536x1024、1024x1536。')}`,
    qualities: `可以填 auto、low、medium、high、xhigh、max。${blank('空着时用户不能选质量。')}`,
    complexities: `可以填 low、medium、high。${blank('空着时用户不能选复杂度。')}`,
    thinkingLevels: `可以填 minimal、low、medium、high。${blank('空着时用户不能选思考强度。')}`,
    counts: `用户一次能生成几张，填 1 到 10 的整数。${blank('空着时只能一次一张。')}`
  };
}

function modelHelp(
  data: EntityFormData,
  { usedTabs, nested = false }: EntityFormContext
): Record<ImageModelRecordField, string> {
  return {
    name: '用户选模型时看到的名字，最长 80 个字符。',
    key: '用户的作品和设置靠它认出这个模型，只用字母、数字、点、下划线和连字符。公开以后不要改，改了等于换一个模型。',
    connectionId: CONNECTION_HELP,
    upstreamModel:
      isOfficial(data) ?
        `发给供应商的型号名。官方预设里有：${PRESET_MODELS}。`
      : '发给供应商的型号名，照供应商的文档填。',
    preset: '选了官方预设，尺寸、质量这些空着时就用预设的值；不选就按下面填的来。',
    protocol: protocolHelp(data, usedTabs.includes(OPTIONS_TAB), nested),
    credits: `每生成一张图扣多少积分，填 1 到 ${IMAGE_CREDITS_MAX} 的整数。`,
    ...(listHelp(data) as Pick<
      Record<ImageModelRecordField, string>,
      'sizes' | 'qualities' | 'complexities' | 'thinkingLevels' | 'counts'
    >),
    supportsImageEditing: '用户能不能带上参考图来修改。空着时跟随官方预设，没有预设就是不支持。',
    visibility: '「公开」的模型合并进主干，并且连接设置了密钥，才会出现在用户端；改回「内部」再合并就是撤下。',
    position: '数字小的排在前面，排第一的是用户端的默认模型；空着排在最后。',
    note: '只有后台看得到。'
  };
}

/** 用不到的字段还显示着，是因为填过内容；说清楚内容会怎样。 */
const unusedHelp = (protocol: ImageResponseProtocol, filled: boolean) =>
  `${PROTOCOL_NAMES[protocol]}用不到这一项${filled ? '。填过的内容还留着，公开前要清空。' : '，空着就行。'}`;

function editingField(raw: FormFieldConfig, data: EntityFormData): FormFieldConfig {
  return {
    ...raw,
    field: 'imageEditing',
    type: 'enum',
    nullable: false,
    enumValues: [...EDITING_CHOICES],
    options: {
      preset: { label: isOfficial(data) ? '跟随官方预设' : '不填（等于不支持）' },
      yes: { label: '支持' },
      no: { label: '不支持' }
    },
    helpText:
      protocolOf(data) === 'minimax' ?
        `${PROTOCOL_NAMES.minimax}不支持参考图，只能选「不支持」或者不填。`
      : '用户能不能带上参考图来修改。选了「支持」或「不支持」就不再跟随官方预设。'
  };
}

/** 图片模型的表单。 */
export const imageModelForm: EntityForm = {
  fields(fields, data, context) {
    const help = modelHelp(data, context);
    const protocol = protocolOf(data);
    const unused = unusedFields(data);
    return orderFields(fields, IMAGE_MODEL_FIELD_LABELS).flatMap(field => {
      const name = field.field as ImageModelRecordField;
      if (name === 'supportsImageEditing' && !context.view)
        // 真正的字段留着但不显示：存进记录的是它，有冲突时也靠它认出是哪一项
        return [{ ...field, hidden: true }, editingField(field, data)];
      const helpText =
        protocol && unused.includes(name) ?
          unusedHelp(protocol, !isBlank(data[name] as string | null))
        : (help[name] ?? field.helpText);
      return [{ ...field, helpText }];
    });
  },
  errors(data) {
    // 名称和标识都还没填的是刚打开的新记录，先不提醒
    if (isBlank(data['name'] as string | null) && isBlank(data['key'] as string | null)) return [];
    const record = { ...data, supportsImageEditing: editingFlag(data['imageEditing']) } as RecordFields;
    return formErrors(imageModelProblems(record), data, { required: ['name', 'key'], whole: 'visibility' }).map(
      error => (error.field === 'supportsImageEditing' ? { ...error, field: 'imageEditing' } : error)
    );
  },
  keyed: ImageModel,
  unused: unusedFields,
  blank: { imageEditing: 'preset' },
  unusedTabs: data => (protocolOf(data) === 'gemini' ? [] : [OPTIONS_TAB]),
  derived: data => ({ imageEditing: imageEditingChoice(data['supportsImageEditing']) }),
  stored: (field, value) => (field === 'imageEditing' ? { supportsImageEditing: editingFlag(value) } : {})
};

const OPTION_HELP: Record<ImageOptionRecordField, string> = {
  modelId: '这个组合属于哪个图片模型。',
  aspectRatio: '用户看到的画面比例。',
  resolution: '用户看到的清晰度。同一个模型里，画幅和分辨率都一样的组合只能有一个。',
  outputSize: '实际生成的宽和高，写成 1376x768，方向要和画幅一致。',
  position: '数字小的排在前面，排第一的是默认组合；空着排在最后。'
};

/** 画幅组合的表单，在图片模型的「画幅组合」里打开。 */
export const imageOptionForm: EntityForm = {
  fields: fields =>
    orderFields(fields, IMAGE_OPTION_FIELD_LABELS).map(field => ({
      ...field,
      helpText: OPTION_HELP[field.field as ImageOptionRecordField] ?? field.helpText
    })),
  errors: data =>
    formErrors(imageOptionProblems(data as RecordFields), data, {
      required: ['aspectRatio', 'resolution', 'outputSize'],
      whole: 'outputSize'
    })
};
