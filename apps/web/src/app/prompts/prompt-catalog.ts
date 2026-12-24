import { plainPrompt, serializePrompt, type PromptField, type PromptNode, type PromptState } from './prompt-state';
export type PromptTemplate = {
  id: string;
  title: string;
  purpose: string;
  style: string;
  tags: string[];
  prompt: string;
  image: string;
  alt: string;
  updatedAt: string;
  author: string;
  source: string;
  /** Fixed first-party publication scope, not a licence inferred from an arbitrary source label. */
  rights: 'aiao-original-text-and-svg' | 'community-reference';
  referenceModel: string | null;
  needsReference: boolean;
  featuredRank: number | null;
  templateDocument?: PromptNode;
  fields?: PromptField[];
};
export function templateState(template: PromptTemplate): PromptState {
  if (!template.templateDocument) return plainPrompt(template.prompt);
  const fields = structuredClone(template.fields ?? []);
  return {
    document: structuredClone(template.templateDocument),
    fields,
    values: Object.fromEntries(fields.map(field => [field.id, field.defaultValue]))
  };
}
export function applyIssue(template: PromptTemplate, busy: boolean): string | null {
  if (busy) return '正在生成，不能替换当前输入';
  if (template.needsReference) return '本机 Demo 不支持参考图；可复制正文，但不能套用';
  const state = templateState(template),
    result = serializePrompt(state);
  return (
    result.issues.find(issue => !issue.startsWith('请填写') && !(issue === '请输入描述' && state.fields.length)) ?? null
  );
}
