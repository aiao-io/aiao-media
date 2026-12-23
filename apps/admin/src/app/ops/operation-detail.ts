import { formatCount, formatDelta } from './ops-format';

export interface OperationChange {
  readonly label: string;
  readonly before: string;
  readonly after: string;
}
export interface TemplateRelease {
  readonly actorName: string | null;
  readonly message: string;
  readonly templates: readonly {
    readonly key: string;
    readonly operation: string;
    readonly changes: readonly OperationChange[];
  }[];
}

type Fields = Readonly<Record<string, unknown>>;
const fields = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

/** 没登记的字段原样显示字段名。 */
const fieldLabels: Readonly<Record<string, string>> = {
  disabled: '已停用',
  enabled: '已启用',
  revision: '版本',
  reason: '原因',
  delta: '变动',
  balance_after: '调整后余额',
  display_name: '名称',
  user_id: '账号标识',
  actor_id: '操作人标识',
  request_id: '请求标识',
  created_at: '创建时间',
  updated_at: '更新时间'
};
const releaseLabels: Readonly<Record<string, string>> = {
  key: '标识',
  title: '标题',
  image: '封面',
  alt: '封面替代文本',
  author: '作者',
  source: '来源',
  rights: '使用依据'
};
const rights: Readonly<Record<string, string>> = {
  'aiao-original-text-and-svg': 'Aiao 原创',
  'community-reference': '社区参考'
};

function show(name: string, value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number') return name === 'delta' ? formatDelta(value) : formatCount(value);
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/** 写入前后不一样的字段。内容当文字显示，不当 HTML。 */
export function operationChanges(before: unknown, after: unknown): OperationChange[] {
  const [old, next] = [fields(before), fields(after)];
  return [...new Set([...Object.keys(old), ...Object.keys(next)])]
    .filter(name => JSON.stringify(old[name]) !== JSON.stringify(next[name]))
    .map(name => ({
      label: Object.hasOwn(fieldLabels, name) ? fieldLabels[name] : name,
      before: show(name, old[name]),
      after: show(name, next[name])
    }));
}

const releaseValue = (name: string, value: unknown): string =>
  name === 'rights' && typeof value === 'string' && Object.hasOwn(rights, value) ? rights[value] : show(name, value);

/** 模板发布保存的是公开内容的前后快照。早期的记录没有保存，返回 null。 */
export function templateRelease(after: unknown): TemplateRelease | null {
  const receipt = fields(after);
  const { templates, message, actorName } = receipt;
  if (!Array.isArray(templates)) return null;
  return {
    actorName: typeof actorName === 'string' ? actorName : null,
    message: show('message', message),
    templates: templates.map(item => {
      const { key, before, after: published } = fields(item);
      const [old, next] = [fields(before), fields(published)];
      return {
        key: show('key', key),
        operation:
          before ?
            published ? '更新'
            : '撤下'
          : published ? '新增'
          : '已处于未公开状态',
        changes: Object.keys(releaseLabels)
          .filter(name => old[name] !== next[name])
          .map(name => ({
            label: releaseLabels[name],
            before: releaseValue(name, old[name]),
            after: releaseValue(name, next[name])
          }))
      };
    })
  };
}
