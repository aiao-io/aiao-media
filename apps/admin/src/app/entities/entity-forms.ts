import { PromptTemplate } from '@aiao-media/domain/workbench/entities';
import { connectionForm } from './connection-form';
import type { EntityForm } from './entity-form';
import { imageModelForm, imageOptionForm } from './image-model-form';
import { mediaCapabilityForm, voiceForm } from './media-capability-form';
import { templateFormErrors, templateFormFields } from './template-form';

/** 有专门表单的工作台实体；没有列在这里的用实体声明生成的表单。 */
const FORMS: Readonly<Record<string, EntityForm>> = {
  'media/PromptTemplate': {
    fields: (fields, data) => templateFormFields(fields, data['image']),
    errors: templateFormErrors,
    keyed: PromptTemplate
  },
  'media/ProviderConnection': connectionForm,
  'media/ImageModel': imageModelForm,
  'media/ImageModelOption': imageOptionForm,
  'media/MediaCapability': mediaCapabilityForm,
  'media/CapabilityVoice': voiceForm
};

export function entityFormOf(namespace: string, name: string): EntityForm | undefined {
  const key = `${namespace}/${name}`;
  return Object.hasOwn(FORMS, key) ? FORMS[key] : undefined;
}
