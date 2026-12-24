/**
 * 给测试和脚本用的编辑者：不开浏览器，走和管理端相同的命令接口改内容、推送、提变更请求、审核、合并和恢复。
 *
 * 管理端的本机副本和冲突界面不在这里：每次从主干的完整内容出发，算出要改的部分直接推送。
 */
import type { TeamConflict, TeamPullView, TeamResolution } from '@aiao/rx-plugin-team';
import {
  computeCommitExchangeRecordFingerprint,
  serializeCommitExchangeRecord,
  type CommitExchangeRecord
} from '@aiao/rx-plugin-working-tree/exchange';
import { createHash, randomUUID } from 'node:crypto';

export type FieldValue = string | number | boolean | null;
export type Fields = Readonly<Record<string, FieldValue>>;
/** 记录标识到字段。 */
export type Records = ReadonlyMap<string, Fields>;
/** 记录标识到实体名。没写的都是提示词模板。 */
export type Entities = ReadonlyMap<string, string>;

/** 主干上的一个版本和它的完整内容。 */
export interface TrunkVersion {
  readonly commitId: string;
  readonly message: string;
  readonly authorId: string | null;
  readonly records: Records;
  /** 到这个版本为止出现过的全部记录各是哪个实体，删掉的也在：恢复旧版本时要用 */
  readonly entities: Entities;
}

/** 一条任务分支。推送之后 `head` 和 `records` 往前走。 */
export interface Branch {
  readonly id: string;
  readonly name: string;
  readonly base: string;
  head: string;
  records: Records;
  entities: Entities;
  pushed: boolean;
}

/** 变更请求和它此刻的合并预览。 */
export interface PullState {
  readonly pullId: string;
  readonly state: TeamPullView['pull']['state'];
  readonly candidate: TeamPullView['candidate'];
  /** 现在不能合并的原因。`ext:` 开头的来自协作包，例如 `ext:checks` 表示有记录没通过检查。 */
  readonly blockers: readonly string[];
}

/** 一处冲突怎么选：用这条分支的、用主干的，或者另填一个值。 */
export type ConflictChoice = 'source' | 'target' | { readonly value: FieldValue };

/** 一次合并的结果。 */
export interface MergeResult {
  readonly mergeCommitId: string;
}

/** 命令被拒绝。`code` 是接口的错误码，`details` 是它附带的说明。 */
export class CommandRefused extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(status: number, body: { error?: string; message?: string; details?: Record<string, unknown> }) {
    super(body.message ?? `命令接口返回 ${status}`);
    this.name = 'CommandRefused';
    this.status = status;
    this.code = body.error ?? 'unknown';
    this.details = body.details ?? {};
  }
}

export interface EditorOptions {
  /** 命令接口的地址，含前缀，例如 `http://127.0.0.1:8790/collaboration-api`。 */
  commands: string;
  teamId: string;
  appId?: string;
  /** 登录账号的标识，要和令牌是同一个人。 */
  userId: string;
  token: string;
  fetch?: typeof globalThis.fetch;
}
export interface TrunkOptions {
  /** Supabase 网关的地址和公开 key。 */
  supabaseUrl: string;
  supabaseKey: string;
  teamId: string;
  appId?: string;
  token: string;
  fetch?: typeof globalThis.fetch;
}

const defaultApp = 'media';
const trunkRef = 'shared';
const namespace = 'media';
const defaultEntity = 'PromptTemplate';

/**
 * 读主干的全部版本，旧的在前。内容由提交逐个重放得到，和浏览器读的是同一个函数。
 *
 * @returns 第一个是没有内容的起点；还没有合并过时只有它
 * @throws 令牌不是这个工作台的成员
 */
export async function readTrunk(options: TrunkOptions): Promise<TrunkVersion[]> {
  const { supabaseKey, teamId, appId = defaultApp, token, fetch = globalThis.fetch } = options;
  const versions: TrunkVersion[] = [];
  for (let more = true; more;) {
    const response = await fetch(`${options.supabaseUrl}/rest/v1/rpc/rx_team_commit_page`, {
      method: 'POST',
      headers: { apikey: supabaseKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        p_team_id: teamId,
        p_app_id: appId,
        p_ref: trunkRef,
        p_after: versions.at(-1)?.commitId ?? null
      })
    });
    if (!response.ok) throw new Error(`读不到主干：${response.status} ${await response.text()}`);
    const page = (await response.json()) as CommitPage | null;
    if (!page) throw new Error(`读不到主干：这个账号不是工作台 ${teamId} 的成员`);
    for (const commit of page.commits) {
      const last = versions.at(-1);
      versions.push({
        commitId: commit.commitId,
        message: commit.message,
        authorId: commit.authorId,
        records: replay(last?.records ?? new Map(), commit.units),
        entities: new Map([
          ...(last?.entities ?? []),
          ...commit.units.map(unit => [unit.entityId, unit.entity] as const)
        ])
      });
    }
    more = page.more;
  }
  return versions;
}
interface CommitPage {
  more: boolean;
  commits: { commitId: string; message: string; authorId: string | null; units: PageUnit[] }[];
}
interface PageUnit {
  entity: string;
  entityId: string;
  operation: 'insert' | 'update' | 'delete';
  patch: Fields | null;
}
function replay(before: Records, units: readonly PageUnit[]): Records {
  const records = new Map(before);
  for (const { entityId, operation, patch } of units) {
    if (operation === 'delete') records.delete(entityId);
    else records.set(entityId, { ...(operation === 'update' ? records.get(entityId) : {}), ...patch });
  }
  return records;
}

/**
 * 读变更请求的修订号，{@link EditorClient.resolve} 要带上它：读完之后别人先动过，选择就会被拒绝。
 * 命令接口不返回这个数，管理端也是从这个只读视图拿的。
 */
export async function readPullRevision(options: TrunkOptions, pullId: string): Promise<number> {
  const { supabaseKey, teamId, appId = defaultApp, token, fetch = globalThis.fetch } = options;
  const query = new URLSearchParams({
    select: 'revision',
    team_id: `eq.${teamId}`,
    app_id: `eq.${appId}`,
    id: `eq.${pullId}`
  });
  const response = await fetch(`${options.supabaseUrl}/rest/v1/admin_prs?${query}`, {
    headers: { apikey: supabaseKey, authorization: `Bearer ${token}` }
  });
  if (!response.ok) throw new Error(`读不到变更请求：${response.status} ${await response.text()}`);
  const [pull] = (await response.json()) as { revision: number }[];
  if (!pull) throw new Error(`读不到变更请求 ${pullId}`);
  return pull.revision;
}

type Unit = CommitExchangeRecord['units'][number];

/** 两份内容之间的差，写成提交里的变更：改动的只带改过的字段，旧值一起带上，服务端靠它核对和回退。 */
function changesBetween(before: Records, after: Records, entities: Entities, userId: string, now: string): Unit[] {
  const unit = (entityId: string, operation: Unit['operation'], patch: Fields | null, inversePatch: Fields | null) =>
    ({
      namespace,
      entity: entities.get(entityId) ?? defaultEntity,
      unitId: randomUUID(),
      transactionId: null,
      entityId,
      operation,
      patch,
      inversePatch,
      origin: 'local'
    }) satisfies Unit;
  const units: Unit[] = [];
  for (const [id, previous] of before) if (!after.has(id)) units.push(unit(id, 'delete', null, previous));
  for (const [id, fields] of after) {
    const previous = before.get(id);
    if (!previous) {
      const stamps = { createdAt: now, updatedAt: now, createdBy: userId, updatedBy: userId };
      units.push(unit(id, 'insert', { ...stamps, ...fields }, null));
      continue;
    }
    const names = [...new Set([...Object.keys(previous), ...Object.keys(fields)])];
    const changed = names.filter(name => !stampFields.has(name) && (previous[name] ?? null) !== (fields[name] ?? null));
    if (changed.length === 0) continue;
    const pick = (source: Fields) => Object.fromEntries(changed.map(name => [name, source[name] ?? null]));
    units.push(
      unit(
        id,
        'update',
        { ...pick(fields), updatedAt: now, updatedBy: userId },
        { ...pick(previous), updatedAt: previous['updatedAt'] ?? null, updatedBy: previous['updatedBy'] ?? null }
      )
    );
  }
  return units;
}
/** 由保存动作写的字段，不算内容的改动。 */
const stampFields = new Set(['createdAt', 'updatedAt', 'createdBy', 'updatedBy']);

export class EditorClient {
  readonly #options: EditorOptions;
  readonly #base: string;

  constructor(options: EditorOptions) {
    this.#options = options;
    const { commands, teamId, appId = defaultApp } = options;
    this.#base = `${commands.replace(/\/+$/, '')}/teams/${encodeURIComponent(teamId)}/apps/${encodeURIComponent(appId)}`;
  }

  /** 从主干的一个版本开一条分支。只在本机，第一次推送时才登记到服务端。 */
  branch(
    name: string,
    { commitId, records, entities }: Pick<TrunkVersion, 'commitId' | 'records' | 'entities'>
  ): Branch {
    return { id: randomUUID(), name, base: commitId, head: commitId, records, entities, pushed: false };
  }

  /**
   * 把分支的内容改成 `records` 并推送成一个版本。
   *
   * @param added - 新记录里不是提示词模板的，各是哪个实体
   * @throws 内容没有变化；或者 {@link CommandRefused}，例如没有编辑权限、分支在别处已经往前走了
   */
  async push(branch: Branch, records: Records, message: string, added: Entities = new Map()): Promise<void> {
    const { userId } = this.#options;
    const createdAt = new Date();
    const entities = new Map([...branch.entities, ...added]);
    const units = changesBetween(branch.records, records, entities, userId, createdAt.toISOString());
    if (units.length === 0) throw new Error('内容没有变化，不用推送');
    const draft = {
      commitId: randomUUID(),
      parentIds: [branch.head],
      kind: 'normal' as const,
      message,
      authorId: userId,
      createdAt,
      units
    };
    const commit = { ...draft, contentFingerprint: computeCommitExchangeRecordFingerprint(draft) };
    await this.#command(
      'commits',
      'upload',
      {
        ref: `tasks/${branch.id}`,
        expectedHead: branch.pushed ? branch.head : null,
        commits: [serializeCommitExchangeRecord(commit)]
      },
      {},
      branch.pushed ? {} : { register: { name: branch.name, base: branch.base } }
    );
    branch.head = commit.commitId;
    branch.records = replay(branch.records, units as readonly PageUnit[]);
    branch.entities = entities;
    branch.pushed = true;
  }

  /** 送审：建一条变更请求并算出合并预览。有记录没通过检查也能提交，问题写在 `blockers` 里。 */
  async submit(branch: Branch, title: string, description = ''): Promise<PullState> {
    const pullId = randomUUID();
    await this.#command(
      'pulls/submit',
      'submit',
      { pullId, sourceRef: `tasks/${branch.id}`, title, description, expectedSourceHead: branch.head },
      { expectedSource: branch.head }
    );
    return this.pull(pullId);
  }

  /** 读一条变更请求。 */
  async pull(pullId: string): Promise<PullState> {
    return stateOf(await this.#view(pullId));
  }

  /**
   * 重算合并预览，并给每处冲突一个选择。主干在送审之后变过时先要这样重算，才看得到冲突。
   *
   * @param revision - {@link readPullRevision} 的结果
   * @param choose - 逐处决定，返回 `null` 表示先不选，冲突留在预览里
   */
  async resolve(
    pullId: string,
    revision: number,
    choose: (conflict: TeamConflict) => ConflictChoice | null
  ): Promise<PullState> {
    const { pull, candidate } = await this.#view(pullId);
    const resolutions = (candidate?.conflicts ?? []).flatMap((conflict): TeamResolution[] => {
      const choice = choose(conflict);
      if (choice === null) return [];
      const { namespace, entity, entityId, field } = conflict;
      const place = { namespace, entity, entityId, field };
      return [typeof choice === 'string' ? { ...place, choice } : { ...place, choice: 'custom', value: choice.value }];
    });
    await this.#command(
      `pulls/${pullId}/candidates`,
      'candidate',
      { expectedRevision: pull.revision, resolutions: [...(candidate?.resolutions ?? []), ...resolutions] },
      { revision }
    );
    return this.pull(pullId);
  }

  /** 批准当前的合并预览。自己提交的不能自己批准。 */
  async approve(pullId: string, reason = '同意'): Promise<void> {
    const { candidate, viewer } = await this.#view(pullId);
    await this.#command(
      `pulls/${pullId}/reviews`,
      'review',
      {
        verdict: 'approve',
        candidateId: candidate?.candidateId ?? null,
        reason,
        expectedRevision: viewer.reviewRevision
      },
      { expectedSource: candidate?.source ?? null }
    );
  }

  /** 合并一条变更请求，合并的同时发布到公开目录。 */
  async merge(pullId: string): Promise<MergeResult> {
    const { candidate } = await this.#view(pullId);
    if (!candidate) throw new Error('还没有合并预览');
    return (await this.#command(`pulls/${pullId}/merge`, 'merge', {
      candidateId: candidate.candidateId,
      expectedSourceHead: candidate.source,
      expectedTargetHead: candidate.target
    })) as MergeResult;
  }

  /** 不经审核直接合并分支。只在主干保护为「无需审核」时能用；有冲突或没通过检查时什么都不留下。 */
  async mergeBranch(branch: Branch, title: string, description = ''): Promise<MergeResult> {
    const { merge } = (await this.#command(
      'pulls/merge-branch',
      'merge_branch',
      { sourceRef: `tasks/${branch.id}`, title, description, expectedSourceHead: branch.head },
      { expectedSource: branch.head }
    )) as { merge: MergeResult };
    return merge;
  }

  /**
   * 恢复到主干的某个版本：从最新的主干开一条分支，把内容改回那个版本并推送。合并之前访客看到的不变。
   *
   * @param versions - {@link readTrunk} 的结果
   * @returns 推送好的分支，接着送审或直接合并
   */
  async restore(versions: readonly TrunkVersion[], commitId: string): Promise<Branch> {
    const chosen = versions.find(version => version.commitId === commitId);
    if (!chosen) throw new Error(`主干上没有版本 ${commitId}`);
    const title = `恢复到「${chosen.message}」`;
    const branch = this.branch(title, versions.at(-1)!);
    await this.push(branch, chosen.records, title);
    return branch;
  }

  /** 改主干保护：`none` 无需审核，`review` 需要一名审核者批准。只有管理员能改。 */
  async setPolicy(protection: 'none' | 'review'): Promise<void> {
    const workbench = (await this.#request('workbench')) as { policyRevision: number } | null;
    if (!workbench) throw new Error('工作台还没有初始化');
    const stages = protection === 'none' ? [] : [{ id: 'review', name: '审核', minimum: 1, reviewers: [], after: [] }];
    await this.#command('workbench/policy', 'policy', {
      expectedRevision: workbench.policyRevision,
      policy: { stages, keepApprovals: false, mergeMethod: 'squash' }
    });
  }

  #view(pullId: string): Promise<TeamPullView> {
    return this.#request(`pulls/${encodeURIComponent(pullId)}`) as Promise<TeamPullView>;
  }

  /** 发一条命令。协作包只收带 `meta.admin` 的：命令名、请求的指纹，和各命令自己要核对的几项。 */
  #command(path: string, type: string, input: object, admin: object = {}, meta: object = {}): Promise<unknown> {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([type, input]))
      .digest('hex');
    return this.#request(path, {
      operationId: randomUUID(),
      ...input,
      meta: { ...meta, admin: { type, fingerprint, ...admin } }
    });
  }

  async #request(path: string, body?: object): Promise<unknown> {
    const { token, fetch = globalThis.fetch } = this.#options;
    const response = await fetch(`${this.#base}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const answer: unknown = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new CommandRefused(response.status, answer as ConstructorParameters<typeof CommandRefused>[1]);
    return answer;
  }
}

const stateOf = ({ pull, candidate, blockers, extensionBlockers }: TeamPullView): PullState => ({
  pullId: pull.pullId,
  state: pull.state,
  candidate,
  blockers: [...blockers, ...extensionBlockers.map(({ reason }) => reason)]
});
