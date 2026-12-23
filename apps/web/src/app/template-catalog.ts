import { validatePublishedTemplate } from '@aiao-media/api-contracts';
import type { PromptTemplate } from './prompts/prompt-catalog';

/** 本机保存上次读到的在线目录；格式变化时递增版本号，旧值不迁移。 */
export const templateCatalogStorageKey = 'aiao-media-template-catalog-v1';

/** 在线目录里的一条模板，以及它发布时的修订号。 */
export interface CatalogEntry {
  template: PromptTemplate;
  revision: number;
}

/**
 * 校验 `/api/templates` 的响应体并按推荐位排序，没有推荐位的排在最后。
 *
 * 接口按标识排序，展示顺序由这里决定。有一条不合法就整份拒绝：少几条的目录看起来像是被撤下了。
 */
export function parseCatalog(value: unknown): CatalogEntry[] {
  const rows = (value as { templates?: unknown } | null)?.templates;
  if (!Array.isArray(rows) || rows.length > 200) throw new Error('灵感目录无效');
  const entries = rows.map((row: { template?: unknown; revision?: unknown } | null): CatalogEntry => {
    const revision = row?.revision;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1)
      throw new Error('灵感目录版本无效');
    return { template: validatePublishedTemplate(row?.template), revision };
  });
  if (new Set(entries.map(entry => entry.template.id)).size !== entries.length) throw new Error('灵感标识重复');
  const rank = ({ template }: CatalogEntry) => template.featuredRank ?? Number.MAX_SAFE_INTEGER;
  return entries.sort((a, b) => rank(a) - rank(b) || a.template.id.localeCompare(b.template.id, 'en'));
}

/**
 * 读取上次保存的目录。从没读到过、内容损坏或存储被禁用时返回 null；上次读到的就是空目录时返回空数组。
 */
export function readCachedCatalog(storage: Pick<Storage, 'getItem'>): CatalogEntry[] | null {
  try {
    const saved = storage.getItem(templateCatalogStorageKey);
    return saved === null ? null : parseCatalog(JSON.parse(saved));
  } catch {
    return null;
  }
}

/** 保存这次读到的目录。空间不足或存储被禁用时抛出，已有的那一份不变。 */
export function saveCachedCatalog(storage: Pick<Storage, 'setItem'>, entries: readonly CatalogEntry[]): void {
  storage.setItem(templateCatalogStorageKey, JSON.stringify({ templates: entries }));
}
