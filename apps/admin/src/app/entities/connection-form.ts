import {
  CONNECTION_FIELD_LABELS,
  connectionProblems,
  type ConnectionField,
  type RecordFields
} from '@aiao-media/domain/workbench';
import { ProviderConnection } from '@aiao-media/domain/workbench/entities';
import { formErrors, orderFields, type EntityForm } from './entity-form';

/** 图片模型和音视频能力里「供应商连接」一项的说明。 */
export const CONNECTION_HELP =
  '按名称选。地址和密钥由管理员在「供应商密钥」里设置；没设置的，公开了也不会出现在用户端。';

const HELP: Record<ConnectionField, string> = {
  name: '给编辑看的名字，选连接时按它找。这里不填地址和密钥：连接合并到主干之后，由管理员在「供应商密钥」里设置。',
  key: '给这个连接编个号，小写字母开头，只用小写字母、数字和连字符，最长 60 个字符。',
  note: '只有后台看得到。不要把地址和密钥写在这里。'
};

/** 供应商连接的表单。 */
export const connectionForm: EntityForm = {
  fields: fields =>
    orderFields(fields, CONNECTION_FIELD_LABELS).map(field => ({
      ...field,
      helpText: HELP[field.field as ConnectionField] ?? field.helpText
    })),
  errors: data =>
    formErrors(connectionProblems(data as RecordFields), data, { required: ['name', 'key'], whole: 'name' }),
  keyed: ProviderConnection
};
