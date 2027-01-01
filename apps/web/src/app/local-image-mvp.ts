import type {
  GenerationJobSummary,
  ImageAspectRatio,
  ImageJobRequest,
  MediaCapabilityCatalog,
  MediaGenerationJobSummary
} from '@aiao-media/api-contracts';
import {
  createRelayTaskToken,
  imageExtension,
  MediaAccessRefused,
  mediaSsoCallbacks,
  productRecordId,
  validatePlatformModels,
  validateSyncPayload,
  type CreditAccount,
  type ImageMimeType,
  type PlatformModel,
  type PublicWorkPayload
} from '@aiao-media/api-contracts';
import { NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  afterRenderEffect,
  ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  HostListener,
  inject,
  Injector,
  OnDestroy,
  OnInit,
  signal,
  viewChild,
  ViewEncapsulation
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { concatMap, EMPTY, Subscription } from 'rxjs';
import { filmExportLock } from '../local-data/film-export-lock';
import type { ImageDeleteController, ImageDeleteReview } from '../local-data/image-delete';
import type { ImageSyncController } from '../local-data/image-sync';
import type { ImageSyncSelection } from '../local-data/image-sync-selection';
import { ImageTransferError } from '../local-data/image-transfer-error';
import type { ImageQueueFileProgress, ImageQueueSummary, ImageUploadQueue } from '../local-data/image-upload-queue';
import type {
  LocalFilmSummary,
  LocalMediaStore,
  LocalMediaWorkSummary,
  LocalWorkSummary,
  StudioPromptState
} from '../local-data/index';
import { transcriptDownload } from '../local-data/index';
import { libraryWhere, type LocalWorkFilters } from '../local-data/library-query';
import { applyProductProjection, collectProductSnapshot } from '../local-data/product-projection';
import type { ProductRecord } from '../local-data/product-sync-store';
import {
  boundTo,
  WorkspaceRegistry,
  type WorkspaceProfile,
  type WorkspaceRegistryState
} from '../local-data/workspace-registry';
import type { WorkspaceRegistryStore } from '../local-data/workspace-registry-store';
import {
  apiEndpoint,
  confirmAction,
  initialProfile,
  interceptDownload,
  nativeBackend,
  persistNativeProfile,
  saveDownload
} from '../platform/local-backend';
import { SyncTargetSettings } from './account/sync-target-settings';
import {
  consumeBackupSelection,
  readBackupSelection,
  readBackupWorkspaces,
  rememberBackupSelection,
  rememberBackupWorkspace,
  type BackupWorkspace
} from './backup-workspaces';
import { Composer } from './create/composer';
import {
  formatImageSize,
  imageModelKey,
  ImageOptions,
  imageParametersKey,
  readImageParameters,
  saveImageOptions
} from './create/image-options';
import { CreditsPanel } from './credits-panel';
import {
  cardSizeOptions,
  clearDisplayPreferences,
  contentAlignOptions,
  defaultDisplayPreferences,
  displayStorageKey,
  feedColumnMin,
  isDefaultDisplay,
  libraryCardMin,
  maxColumns,
  pageMaxWidth,
  pageWidthOptions,
  readDisplayPreferences,
  saveDisplayPreferences,
  type DisplayPreferences
} from './display-preferences';
import { ElementWidthDirective } from './element-width.directive';
import { CopyKept, SwitchUnconfirmed } from './film/film-export-running';
import { FilmPage } from './film/film-page';
import { QuickInput } from './home/quick-input';
import { transitionImage } from './image-view-transition';
import { authorInitial, columnCount, coverRatio, distribute } from './inspiration-feed';
import { icpFiling } from './installation';
import { ProviderFailure, publicProvider, type LocalProvider } from './local-provider';
import { readMediaCapabilities } from './media-generation/media-capabilities';
import { MediaGeneration, type MediaOperation } from './media-generation/media-generation';
import { ProductClient, type RemoteWorkspace } from './product-client';
import { ProductWorkspaceController, type ProductWorkspaceState } from './product-workspace';
import { applyIssue, templateState, type PromptTemplate } from './prompts/prompt-catalog';
import { plainPrompt, serializePrompt, type PromptState } from './prompts/prompt-state';
import { StudioDraftSession, type StudioDraftStatus } from './prompts/studio-draft-session';
import {
  changeRelayTickets,
  deleteRelayTask,
  foreignTaskMessage,
  relayAccess,
  relayAuthorization,
  RelayContinuationFailure,
  relayOwners,
  relayOwnersKey,
  relaySubmittersKey,
  relayTickets,
  retryDelay,
  runRelayTask,
  type RelayTicket
} from './relay-task-client';
import {
  remoteImageKey,
  remoteImagePage,
  RemoteImagePreviewSession,
  type RemoteImagePreview
} from './remote-image-preview-session';
import { keepReturnPage, takeReturnPage, type ReturnPage } from './return-page';
import {
  readSupabaseAuthConfig,
  SupabaseAuthClient,
  type SupabaseAuthMode,
  type SupabaseAuthState,
  type SupabaseAuthUser
} from './supabase-auth';
import {
  readSyncTarget,
  saveSyncTarget,
  verifyImageSyncTarget,
  verifySyncTarget,
  type SyncTarget
} from './sync-target';
import { unfinishedTask, writeTaskJournal } from './task-journal';
import { foreignTask, reviewRefusal, type SignInState } from './task-review';
import { parseCatalog, readCachedCatalog, saveCachedCatalog, type CatalogEntry } from './template-catalog';
import { WorkLibrarySession, type LibraryState, type LibraryWork } from './work-library-session';
import { WorkMetadataSession } from './work-metadata-session';
import { WorkVisibleDirective } from './work-visible.directive';
import { WorkspaceSession } from './workspace-session';

type MediaView = 'tts' | 'asr' | 'music' | 'video';
type View = 'discover' | 'studio' | 'library' | 'providers' | 'film' | MediaView;
type SettingsTab = 'providers' | 'sync' | 'data' | 'display';
type Work = LibraryWork;
type WorkViewer = { work: Work; image: { url: string; mimeType: ImageMimeType } | null; failed: boolean };
interface ImageDownloadState {
  status: 'loading' | 'saved' | 'failed';
  message: string;
}
type TaskState = {
  channel?: 'direct' | 'proxy' | 'platform';
  saved?: boolean;
  acknowledged?: boolean;
};
type ImageLocalTask = GenerationJobSummary & TaskState;
type LocalTask = MediaGenerationJobSummary & TaskState;
// 瀑布流变更列数时，原卡片可能已被另一列中同一模板的新节点替换。
function templateCard(trigger: HTMLElement | null) {
  if (trigger?.isConnected) return trigger;
  return trigger?.id ? document.getElementById(trigger.id) : null;
}

const mediaPages: Record<MediaView, { operation: MediaOperation; title: string; intro: string }> = {
  tts: {
    operation: 'text-to-speech',
    title: 'TTS 配音',
    intro: '把文字变成可播放、可下载的语音。'
  },
  asr: {
    operation: 'speech-to-text',
    title: 'ASR 转写',
    intro: '上传 WAV 音频，生成可复制、可下载的文字。'
  },
  music: {
    operation: 'text-to-music',
    title: '生成音乐',
    intro: '用文字描述曲风、情绪和场景，生成可交付的音频。'
  },
  video: {
    operation: 'text-to-video',
    title: '生成视频',
    intro: '用文字描述主体、动作和镜头，生成可播放的视频。'
  }
};
const isMediaView = (view: View): view is MediaView => view in mediaPages;
const paths: Record<View, string> = {
  discover: '/',
  studio: '/images',
  library: '/library',
  providers: '/providers',
  film: '/film',
  tts: '/tts',
  asr: '/asr',
  music: '/music',
  video: '/video'
};
const routeViews: Record<string, View> = {
  '/': 'discover',
  '/create': 'studio',
  '/images': 'studio',
  '/library': 'library',
  '/providers': 'providers',
  '/film': 'film',
  '/tts': 'tts',
  '/asr': 'asr',
  '/music': 'music',
  '/video': 'video'
} satisfies Record<string, View>;
const routeView = (path: string): View => routeViews[path] ?? 'discover';
/** 登录回来要打开的地址；记下的不是用户端页面时回首页。 */
const returnAddress = (page: ReturnPage | null): string =>
  page && Object.hasOwn(routeViews, page.path) ? page.path + page.hash : '/';
// Settings sections are in-page tabs; the hash only deep-links a tab and never adds a route.
const settingsTabs: { id: SettingsTab; label: string }[] = [
  { id: 'providers', label: '平台生图' },
  { id: 'sync', label: '同步' },
  { id: 'data', label: '本机数据' },
  { id: 'display', label: '显示' }
];
const hashTab = (hash: string): SettingsTab =>
  hash === '#sync' ? 'sync'
  : hash === '#data' ? 'data'
  : hash === '#display' ? 'display'
  : 'providers';
const displaySessionOnly = '无法写入当前浏览器的存储，显示设置仅在本次打开期间生效。';
const downloadHint = '请查看浏览器下载记录。若被拦截，请允许本站下载后重试。';
const ratioSizes: Record<ImageAspectRatio, string> = {
  square: '1024 × 1024',
  landscape: '1536 × 1024',
  portrait: '1024 × 1536'
};
const encodeBase64 = (bytes: Uint8Array) => {
  let value = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000)
    value += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(value);
};
const dateFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' });
const dateTimeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
/** 短片一分钟里能导出好几次，要写到秒。 */
const exportTimeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' });
/** Local display time; an unparsable stored value is shown verbatim instead of throwing. */
function formatTime(value: string | undefined, format: Intl.DateTimeFormat): string {
  const time = Date.parse(value ?? '');
  return Number.isNaN(time) ? (value ?? '') : format.format(time);
}
const exportTime = (film: LocalFilmSummary): string => formatTime(film.createdAt, exportTimeFormat);
function formatBytes(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatSyncQuota(value: unknown): string {
  if (!value || typeof value !== 'object') throw new Error('配额回执无效');
  const { records, active, bytes, recordLimit, byteLimit, metadataOnly, retention } = value as Record<string, unknown>;
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (
    metadataOnly !== true ||
    retention !== 'manual-with-tombstones' ||
    !count(records) ||
    !count(active) ||
    active > records ||
    !count(bytes) ||
    !count(recordLimit) ||
    !count(byteLimit)
  )
    throw new Error('配额回执无效');
  return `远端当前记录 ${records}/${recordLimit}（有效 ${active}），正文 ${Math.ceil(bytes / 1024)} KiB / ${byteLimit / 1024 / 1024} MiB。历史、冲突和删除标记持续保留；此配额仅统计元数据，原图存储单独计算。`;
}

const emptyLibrary = (): LibraryState => ({
  works: [],
  total: null,
  page: 1,
  pageSize: 24,
  loading: false,
  error: null
});
/** 成片是自己导出的，没有任务号，用它自己的标识。 */
const mediaWorkId = (work: LocalMediaWorkSummary): string => (work.kind === 'film' ? work.id : work.jobId);
const mediaWorkKey = (work: LocalMediaWorkSummary): string => `${work.kind}:${mediaWorkId(work)}`;
/** 时长写成「分:秒」。 */
function formatDuration(durationMs: number): string {
  const seconds = Math.round(durationMs / 1000);
  return `${Math.floor(seconds / 60)}:${(seconds % 60).toString().padStart(2, '0')}`;
}
/** 旧平台副本的处理结果：接入了、用户说不接入、和现在的远端工作区对不上、另一个窗口已经接入了。 */
type Adoption = 'adopted' | 'moved' | 'declined' | 'unmatched' | 'already';
/** 核对账号的本机副本时，用户自己选过什么。 */
interface AccountCheck {
  adopt?: string;
  asked?: boolean;
  keep?: boolean;
}
/** 这个账号留在旧平台名下的本机副本。 */
interface PreviousCopy {
  id: string;
  /** 同步过：接入前要核对远端工作区。 */
  synced: boolean;
  /** 同步过的副本，这个账号在新平台启用同步以后就不能再接入，只能导出。 */
  adoptable: boolean;
}
const adoptionMessages: Record<Adoption, string> = {
  adopted: '已接入旧副本，同步保持暂停，可以手动恢复。',
  moved: '已接入旧副本。它还没有启用同步，内容只在这台设备上。',
  declined: '没有接入，旧副本仍留在这台设备上。',
  unmatched: '旧副本和这个账号现在的远端工作区对不上，没有接入，旧副本没有改动。需要里面的内容，可以导出旧副本。',
  already: '这份旧副本已经在另一个窗口接入了。'
};
/** 自动核对没有接入时的说明。打开的是这个账号自己的副本，不说的话旧作品就像不见了。 */
const leftNotices = {
  declined: '没有接入旧平台账号的本机副本，它仍留在这台设备上。可以在账号窗口里点「接入旧副本」或「导出旧副本」。',
  unmatched:
    '这台设备上有旧平台账号的本机副本，和这个账号现在的远端工作区对不上，没有接入，也没有改动。需要里面的内容，可以在账号窗口里导出。'
};
const syncPauseKey = (origin: string, userId: string, profileId: string): string =>
  `aiao-media-sync-paused-v1:${encodeURIComponent(origin)}:${userId}:${profileId}`;
/** 换了账号、新旧来源或另一份旧副本，都要重新问、重新说明。记的是 `'1'` 就是说明过了。 */
const adoptionKey = (
  kind: keyof typeof leftNotices,
  userId: string,
  origin: string,
  previousOrigin: string,
  id: string
): string =>
  `aiao-media-adoption-${kind}-v1:${encodeURIComponent(origin)}:${encodeURIComponent(previousOrigin)}:${userId}:${id}`;
function copyResult(count: number, skipped: number): string {
  const missing = skipped ? `有 ${skipped} 个作品的文件已损坏，没有导出。` : '';
  if (!count) return missing || '旧副本里没有可以导出的内容，成片工程不能导出。';
  return `旧副本已打包成 ${count} 个文件。浏览器询问时，请允许下载多个文件。backup 开头那部分可以用「导入备份」读回；音频、视频和转写在 media 那部分里，可以直接打开；导出过的成片是单独的 MP4，成片工程不在里面。${missing}旧副本没有改动。`;
}
/** 核对旧副本时没连上平台：还没问过用户，也没改动本机，可以自己再试。 */
class CopyCheckFailure extends Error {}
/** 页面不在前台，浏览器会压掉询问窗口，直接当成「否」。等用户回到页面再核对，不用自己重试。 */
class PageInBackground extends CopyCheckFailure {
  constructor() {
    super('回到这个页面以后，会接着核对旧平台账号的本机副本。');
  }
}

const heldNotices = {
  /** 登录的是别人，主区收着。 */
  blocked: '正在导出视频，先不换本机工作区。导出结束或取消以后，会自动换过去。',
  exporting: '正在导出视频，先不换本机工作区，也先不能提交新的生成任务。导出结束或取消以后，可以在这里换过去。',
  ready:
    '导出视频时没有换本机工作区，现在打开的还是原来那一份。换过去以后，才能提交新的生成任务。原来那一份的内容和没做完的任务都会留着。'
};
/** 模型不支持、没能留下的几项。 */
function replacedNotice(model: string, lost: string[]): string {
  const options = lost.filter(label => label !== '参考图');
  return (
    (options.length ? `「${model}」不支持原来选的${options.join('、')}，已换成默认值。` : '') +
    (lost.includes('参考图') ? `「${model}」不支持参考图，已移除。` : '')
  );
}
/** 等着换副本时，各页的提交按钮旁边说的。 */
const switchReasons = {
  exporting: '正在导出视频。结束或取消以后，请点页面最上面的「现在换过去」，才能提交新的生成任务。',
  ready: '请先点页面最上面的「现在换过去」，才能提交新的生成任务。'
};

@Component({
  selector: 'app-root',
  imports: [
    FormsModule,
    NgTemplateOutlet,
    Composer,
    WorkVisibleDirective,
    ElementWidthDirective,
    SyncTargetSettings,
    CreditsPanel,
    FilmPage,
    MediaGeneration,
    QuickInput
  ],
  templateUrl: './local-image-mvp.html',
  host: {
    class: 'image-mvp',
    '[attr.data-page-width]': 'display().pageWidth',
    '[attr.data-align]': 'display().align',
    '[style.--page-max]': 'pageMaxStyle()',
    '[style.--library-card-min]': 'libraryCardMinStyle()',
    '[style.--library-columns]': 'libraryColumnsStyle()',
    '(window:storage)': 'onStorage($event); onWorkspaceChanged($event)',
    '(window:online)': 'onOnline()'
  },
  encapsulation: ViewEncapsulation.None,
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class LocalImageMvp implements OnInit, OnDestroy {
  private store: LocalMediaStore | null = null;
  private registryStore?: WorkspaceRegistryStore;
  private registry?: WorkspaceRegistry;
  private workspaceSession?: WorkspaceSession<LocalMediaStore>;
  private product?: ProductWorkspaceController;
  /** 图片传输的作用域：同步目标、项目账号或本机工作区一变就中止，旧传输的迟到结果不进入新目标。 */
  private imageSyncScope = new AbortController();
  private metadataScope = new AbortController();
  private quotaRequest?: AbortController;
  private readonly removedImageSources = new Set<string>();
  private imageQueueRun: { signal: AbortSignal; promise: Promise<void> } | null = null;
  private imageQueueRequested = false;
  private imageSelectionScope: AbortController | null = null;
  private imageDeleteScope: AbortController | null = null;
  private imageDeletion: { controller: ImageDeleteController; review: ImageDeleteReview; signal: AbortSignal } | null =
    null;
  private imageQueueTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly imageDownloads = signal<ReadonlyMap<string, ImageDownloadState>>(new Map());
  private registryState?: WorkspaceRegistryState;
  private rootId = '';
  private transitionCount = 0;
  private attachment = Promise.resolve();
  private workspaceSubscriptions = new Subscription();
  /** 上次读到的灵感目录；先于首屏读取，断网打开时页面一开始就有内容。null 表示从没读到过。 */
  private readonly catalog = signal<CatalogEntry[] | null>(readCachedCatalog(localStorage));
  /** 当前草稿来自哪个模板。目录里没有这个模板（撤下了，或目录还没读到）时也要留着，再次保存才不会丢。 */
  private draftTemplateId: string | null = null;
  private identityVersion = 0;
  /** 最后核对过的账号，退出才清掉；会话失效时还记着，好认出回来的是不是同一个人。 */
  private lastAccount: string | null = null;
  /** 正在核对、询问或接入旧副本的账号。 */
  private readonly adoptions = new Map<string, Promise<Adoption | null>>();
  /** 页面上「没有接入」说的是哪一份旧副本。 */
  private leftCopy: string | null = null;
  private identitySelection: string | null = null;
  /** 登录状态刚变，还没定下来该用哪一份副本。核对可能要先等别的操作做完才开始。 */
  private readonly identitySettling = signal(false);
  /** 切换到账号的本机副本没有走完；`version` 是哪一次核对。 */
  private readonly identityFailure = signal<{ error: Error; version: number } | null>(null);
  /** 平台明确不让用的原因。 */
  private readonly authRefusal = signal('');
  private accountRetry?: ReturnType<typeof setTimeout>;
  private readonly accountRetries = signal(0);
  /** 显示着的任务是另一个账号留下的：只说明，不挡住自己的。 */
  private readonly foreignJob = computed(() => {
    const job = this.job();
    return !!job && this.foreignTask(job);
  });
  /** 有任务在跑，或者本机数据正在变动。等人核对的任务不算。 */
  private readonly activityBusy = computed(
    () =>
      this.sending() ||
      // A relay task keeps running on the server while this page waits for the tab that resumes it.
      (!this.foreignJob() &&
        (this.job()?.status === 'processing' ||
          (this.job()?.status === 'completed' && !this.job()?.saved && !!this.tickets[this.job()!.id]))) ||
      this.modelBusy() ||
      this.dataBusy() ||
      this.sync().busy
  );
  private readonly operationBusy = computed(
    () =>
      this.imageDeleteBusy() ||
      this.sending() ||
      this.modelBusy() ||
      this.dataBusy() ||
      this.sync().busy ||
      this.workspaceChecking()
  );

  private studio: StudioDraftSession | null = null;
  private readonly lifetime = new AbortController();
  private auth: SupabaseAuthClient | null = null;
  private unsubscribeAuth?: () => void;
  private legacyProviders: LocalProvider[] = [];
  private legacyDefaultId = '';
  private creditVersion = 0;
  private modelVersion = 0;
  private readonly backupWorkspaceHistory = signal<BackupWorkspace[]>([]);
  /** 导出成片时拦下过换副本，还没换。换到哪一份不记，每次照当时的目录和账号算；没有要换的了就不再等。 */
  private readonly switchHeld = signal(false);
  /** 用户自己要换副本，正在换：答应的是哪一份，null 是哪一份都行。 */
  private readonly switchGrants = new Set<{ to: string | null }>();
  /** 别的窗口换了整组副本（导入了备份），这个页面要刷新才能跟上。 */
  private rootChanged = false;
  /**
   * 打开着的这一份是谁登录着在用，开始导出时重新记。没归属的副本，要靠它看出登录的换了人。
   * 没登录时开始导出就是空的：途中登录的是同一个人，那是他自己的导出。
   */
  private copyUser: string | null = null;
  private profileId = '';
  private epoch = 0;
  private disposed = false;
  /** 灵感请求还没结束时网络恢复了：这一次若失败就再读一次，不会再有别的事件来提醒。 */
  private catalogReloadPending = false;
  private dirtyInput = false;
  /** 正在存模型和参数，存的时候又改了就再存一次。 */
  private optionsSaving: Promise<void> | null = null;
  private readonly rememberingOptions = signal(false);
  private optionsChanged = false;
  /** 本机记着的模型或参数已经不开放，现在用的是换上的。 */
  private optionsReplaced = false;
  /** 已经读过哪一份工作区记着的参数。 */
  private optionsEpoch = -1;
  private readonly subscriptions = new Subscription();
  private library?: WorkLibrarySession;
  private workMetadata?: WorkMetadataSession;
  private libraryFilters: LocalWorkFilters = {};
  private readonly localWorkIds = computed(() => new Set(this.works().map(work => work.jobId)));
  private toastTimer?: ReturnType<typeof setTimeout>;
  private dialogTrigger: HTMLElement | null = null;
  private readonly pendingTemplateFocus = signal<HTMLElement | null>(null);
  private resultBlob: Blob | null = null;
  /** Device-only relay tickets from the last journal read, keyed by task id. */
  private tickets: Record<string, RelayTicket> = {};
  /** 联合部署里提交各个任务的账号，只留在这台设备。 */
  private readonly taskOwners = signal<Record<string, string>>({});
  /** 独立部署里提交各个任务的账号，只用来判断谁能解除锁定。 */
  private readonly taskSubmitters = signal<Record<string, string>>({});
  private relayResuming: { id: string } | null = null;
  /** 正在取任务结果，同步等取完再恢复。 */
  private syncAfterRelay = false;
  private releasing = false;
  private releaseAgain = false;
  private readonly injector = inject(Injector);
  private readonly application = inject(ApplicationRef);
  private readonly composer = viewChild(Composer);
  private readonly promptInput = computed(() => this.composer()?.promptInput());
  /** 等创作页画好再放焦点；`end` 是把光标放到文字末尾。 */
  private readonly promptFocusRequested = signal<boolean | 'end'>(false);
  /** 上一次从首页快捷输入打开创作页的时间。 */
  private quickOpenedAt = -Infinity;
  private confirmationPending = false;
  private elapsedTimer?: ReturnType<typeof setInterval>;
  private releaseViewerImage?: () => void;
  private viewerPageTarget: { page: number; index: number } | null = null;
  private viewerGeneration = 0;
  private readonly filtersApplied = signal(false);
  private mediaRefresh = 0;
  private readonly remotePage = signal(1);
  private readonly remotePreviews = signal<ReadonlyMap<string, RemoteImagePreview>>(new Map());
  private readonly remoteImages = new RemoteImagePreviewSession(
    {
      preview: (work, visibleSignal) => this.readRemoteImagePreview(work, visibleSignal),
      release: url => URL.revokeObjectURL(url)
    },
    state => this.remotePreviews.set(state)
  );
  /** 上次提交以后又动过表单。 */
  preparingNext = false;
  readonly resultMimeType = signal<ImageMimeType | null>(null);
  readonly imageExtension = imageExtension;
  readonly formatBytes = formatBytes;
  readonly coverRatio = coverRatio;
  readonly authorInitial = authorInitial;
  /** 正在核对该用哪一份副本。先不开始新任务，页面和输入照常。 */
  readonly workspaceChecking = signal(false);
  /** 确定要换成另一份副本，页面先收起来。 */
  readonly workspaceSwitching = signal(false);
  readonly identityBlocked = signal(false);
  readonly filmExporting = computed(() => this.film()?.exporting() ?? false);
  readonly heldNotice = computed(() => {
    if (!this.switchHeld()) return '';
    if (this.filmExporting()) return this.identityBlocked() ? heldNotices.blocked : heldNotices.exporting;
    return this.identityBlocked() || this.workspaceSwitching() ? '' : heldNotices.ready;
  });
  /** 要先换副本才能提交任务时，告诉用户做什么；不用换时是空的。 */
  readonly switchReason = computed(() => {
    if (!this.switchHeld()) return '';
    return this.filmExporting() ? switchReasons.exporting : switchReasons.ready;
  });
  /** 主区收着的时候说明在做什么。打开着的是别人的副本时，核对还没开始主区就收起来了。 */
  readonly switchNotice = computed(
    () => this.workspaceSwitching() || (this.identityBlocked() && (this.workspaceChecking() || !this.storageMessage()))
  );
  /** 媒体任务先不能提交：可能要换副本，任务会留在换走的那份里。 */
  readonly mediaPaused = computed(
    () =>
      this.switchHeld() ||
      this.workspaceChecking() ||
      this.identityBlocked() ||
      // 本机数据没能完整打开时不会再核对，也就不会换副本
      (this.identitySettling() && this.localStatus() !== 'unavailable')
  );
  readonly sync = signal<ProductWorkspaceState>({
    status: 'local',
    busy: false,
    message: '',
    confirmation: null,
    conflicts: [],
    draftDeleted: false,
    pending: 0
  });
  /** 账号窗口里说的同步情况。主区收着时打开的是上一个人的副本，冲突和说明里有他写的内容，不给现在登录的人看。 */
  readonly accountSync = computed(() =>
    this.identityBlocked() ? { message: '', confirmation: null, conflicts: [] } : this.sync()
  );
  readonly syncedWorks = signal<PublicWorkPayload[]>([]);
  readonly remoteOnlyWorks = computed(() =>
    this.localWorksKnown() ? this.syncedWorks().filter(work => !this.localWorkIds().has(work.jobId)) : []
  );
  readonly remotePreviewGeneration = signal(0);
  readonly remoteLibraryPage = computed(() => remoteImagePage(this.remoteOnlyWorks(), this.remotePage()));
  readonly availableProfiles = signal<WorkspaceProfile[]>([]);
  readonly currentProfileId = signal('');
  readonly mediaStore = signal<LocalMediaStore | null>(null);
  readonly syncInitialized = signal(false);
  readonly syncReady = signal(false);
  readonly syncLabel = computed(
    () =>
      ({
        local: '仅在本机',
        pending: '有待同步改动',
        syncing: '正在同步…',
        synced: '同步已确认',
        paused: '同步已暂停',
        conflict: '存在待处理冲突',
        failed: '同步未完成'
      })[this.sync().status]
  );
  readonly adminApi = new ProductClient(
    () => {
      if (!this.auth) throw new MediaAccessRefused('账号服务不可用。');
      return this.auth.authorizeProduct();
    },
    () => void this.checkAccount()
  );
  readonly nativeMode = nativeBackend;
  readonly view = signal<View>('discover');
  /** 打开过图文成片页才有。只用到类型，页面的代码仍然按需加载。 */
  readonly film = viewChild<FilmPage>('film');
  readonly mediaPageVisible = computed(() => isMediaView(this.view()));
  readonly mediaOperation = computed<MediaOperation>(() => {
    const view = this.view();
    return isMediaView(view) ? mediaPages[view].operation : 'text-to-speech';
  });
  readonly mediaPageTitle = computed(() => {
    const view = this.view();
    return isMediaView(view) ? mediaPages[view].title : '';
  });
  readonly mediaPageIntro = computed(() => {
    const view = this.view();
    return isMediaView(view) ? mediaPages[view].intro : '';
  });
  /** 上次读到的音视频能力目录，还没有读到时是空的。 */
  readonly mediaCatalog = signal<MediaCapabilityCatalog | null>(null);
  /** 平台没有开放的音视频入口。目录还没有读到时不知道，不标。 */
  readonly closedMedia = computed<ReadonlySet<View>>(() => {
    const open = this.mediaCatalog()?.capabilities.map(item => item.operation);
    const pages = Object.keys(mediaPages) as MediaView[];
    return new Set(open && pages.filter(view => !open.includes(mediaPages[view].operation)));
  });
  readonly mediaClosed = computed(() => this.closedMedia().has(this.view()));
  readonly headerTitle = computed(() => {
    const view = this.view();
    if (view === 'discover') return '发现灵感';
    if (view === 'studio') return '图片创作';
    if (view === 'library') return '我的图片';
    if (view === 'film') return '图文成片';
    if (isMediaView(view)) return mediaPages[view].title;
    return '设置';
  });
  readonly templates = computed(() => (this.catalog() ?? []).map(entry => entry.template));
  readonly selectedVersion = signal(1);
  /** loading 还没有结果；online 已读到线上目录；cached 读不到，显示上次的；unavailable 读不到，也没有上次的。 */
  readonly catalogState = signal<'loading' | 'online' | 'cached' | 'unavailable'>('loading');
  readonly catalogBusy = signal(false);
  readonly catalogFailed = computed(() => this.catalogState() === 'cached' || this.catalogState() === 'unavailable');
  /** 灵感页的目录说明，状态变化时由读屏播报；目录正常显示时为空。 */
  readonly catalogStatus = computed(() => {
    const state = this.catalogState(),
      empty = !this.templates().length;
    if (state === 'loading') return empty ? '正在加载灵感…' : '';
    if (state === 'online') return empty ? '现在没有上架的灵感。' : '';
    if (this.catalogBusy()) return '正在重新读取灵感…';
    if (state === 'unavailable') return '灵感需要联网加载，请联网后再试。';
    return empty ? '在线灵感暂时读不到，上次加载时没有上架的灵感。' : '在线灵感暂时读不到，显示的是上次加载的内容。';
  });

  readonly categories = ['全部灵感', '产品海报', '人像头像', '插画绘本', '创意设计'];
  readonly category = signal('全部灵感');
  readonly search = signal('');
  readonly filtered = computed(() => {
    const words = this.search().trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return this.templates().filter(
      t =>
        (this.category() === '全部灵感' || t.purpose === this.category()) &&
        words.every(w => `${t.title} ${t.prompt} ${t.tags.join(' ')}`.toLocaleLowerCase().includes(w))
    );
  });
  /** 这台设备的排版偏好；先于首屏读取，页面一开始就按用户选的宽度和卡片大小排版。 */
  readonly display = signal<DisplayPreferences>(readDisplayPreferences(localStorage));
  readonly displayMessage = signal('');
  readonly displayIsDefault = computed(() => isDefaultDisplay(this.display()));
  readonly defaults = defaultDisplayPreferences;
  readonly pageWidthOptions = pageWidthOptions;
  readonly cardSizeOptions = cardSizeOptions;
  readonly contentAlignOptions = contentAlignOptions;
  /** 内容区最大宽度；「铺满窗口」不设上限，返回 null 让样式移除该变量。 */
  readonly pageMaxStyle = computed(() => {
    const max = pageMaxWidth(this.display().pageWidth);
    return max === null ? null : `${max}px`;
  });
  readonly libraryCardMinStyle = computed(() => `${libraryCardMin(this.display().cardSize)}px`);
  readonly libraryColumnsStyle = computed(() => String(maxColumns(this.display().cardSize)));
  /** 瀑布流容器的内容宽度；量到之前为 0，不渲染任何列。 */
  readonly feedWidth = signal(0);
  readonly feedColumns = computed(() =>
    this.feedWidth() ?
      distribute(
        this.filtered(),
        columnCount(this.feedWidth(), feedColumnMin(this.display().cardSize), maxColumns(this.display().cardSize))
      )
    : []
  );
  readonly detail = signal<PromptTemplate | null>(null);
  readonly failedTemplateImages = signal(new Set<string>());
  readonly selected = signal<PromptTemplate | null>(null);
  readonly promptState = signal<PromptState>(plainPrompt(''));
  readonly serialized = computed(() => serializePrompt(this.promptState()));
  readonly imageOptions = new ImageOptions({
    locked: () => this.optionsLocked(),
    ratioChanged: () => this.keepDraft(),
    changed: () => void this.rememberOptions()
  });
  readonly models = this.imageOptions.models;
  readonly modelId = this.imageOptions.modelId;
  readonly selectedModel = this.imageOptions.selectedModel;
  readonly ratio = this.imageOptions.ratio;
  readonly imageSize = this.imageOptions.imageSize;
  readonly imageResolution = this.imageOptions.imageResolution;
  readonly imageQuality = this.imageOptions.imageQuality;
  readonly imageCount = this.imageOptions.imageCount;
  readonly referenceImage = this.imageOptions.referenceImage;
  /** 媒体页里的文字和上传的音频名，去统一登录之前要看它们会不会丢。 */
  readonly mediaText = signal('');
  /** 首页快捷输入里还没带走的文字，只在内存里，刷新后不保留。 */
  readonly quickText = signal('');
  readonly mediaAudio = signal('');
  readonly editorReady = signal(false);
  readonly settingsTabs = settingsTabs;
  readonly settingsTab = signal<SettingsTab>('providers');
  readonly viewer = signal<WorkViewer | null>(null);
  readonly viewerPosition = signal(0);
  readonly viewerTotal = signal(0);
  readonly viewerPaging = signal(false);
  readonly viewerMessage = signal('');
  readonly viewerOriginal = signal(false);
  readonly deletingWork = signal<string | null>(null);
  readonly deleteError = signal('');
  readonly deleteErrorWork = signal<string | null>(null);
  readonly viewerIndex = computed(() => {
    const current = this.viewer();
    return current ? this.libraryPage().works.findIndex(work => work.jobId === current.work.jobId) : -1;
  });
  /** The page copy carries file details loaded after the viewer opened. */
  readonly viewerWork = computed(() => {
    const current = this.viewer();
    return current && (this.libraryPage().works.find(work => work.jobId === current.work.jobId) ?? current.work);
  });
  readonly elapsedSeconds = signal(0);
  readonly elapsedLabel = computed(() => {
    const seconds = this.elapsedSeconds();
    return seconds < 60 ?
        `${seconds} 秒`
      : `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒`;
  });
  readonly filtersOpen = signal(false);

  readonly modelBusy = signal(false);
  readonly modelMessage = signal('');
  readonly referenceMessage = signal('');
  readonly creditAccount = signal<CreditAccount | null>(null);
  readonly creditBusy = signal(false);
  readonly creditMessage = signal('');
  readonly dataBusy = signal(false);
  readonly dataMessage = signal('');
  readonly backupWorkspaces = computed(() =>
    this.backupWorkspaceHistory().filter(workspace => workspace.id !== this.currentProfileId())
  );
  readonly storageInfo = signal('');
  readonly offlineReady = signal(false);
  readonly localStatus = signal<'opening' | 'ready' | 'unavailable'>('opening');
  readonly draftStatus = signal<StudioDraftStatus | 'inactive'>('inactive');
  readonly storageMessage = signal('');
  readonly works = signal<LocalWorkSummary[]>([]);
  readonly localWorksKnown = signal(false);
  readonly localWorksError = signal('');
  readonly libraryPage = signal<LibraryState>(emptyLibrary());
  readonly librarySearch = signal('');
  readonly libraryModel = signal('');
  readonly libraryFrom = signal('');
  readonly libraryTo = signal('');
  readonly libraryFilterError = signal('');
  readonly mediaWorks = signal<LocalMediaWorkSummary[]>([]);
  readonly mediaLibraryReady = signal(false);
  readonly mediaLibraryBusy = signal(false);
  readonly mediaLibraryError = signal('');
  readonly mediaPreviewUrls = signal<ReadonlyMap<string, string>>(new Map());
  readonly mediaPreviewBusy = signal<ReadonlySet<string>>(new Set());
  readonly mediaPages = computed(() => this.mediaWorks().filter(work => work.kind !== 'image'));
  readonly mediaWorkKey = mediaWorkKey;
  readonly libraryPages = computed(() => Math.max(1, Math.ceil((this.libraryPage().total ?? 0) / 24)));
  readonly advancedFilterCount = computed(
    () => [this.libraryModel(), this.libraryFrom(), this.libraryTo()].filter(value => value.trim()).length
  );
  readonly filtersActive = computed(
    () => this.filtersApplied() || Boolean(this.librarySearch().trim()) || this.advancedFilterCount() > 0
  );
  readonly history = signal<LocalTask[]>([]);
  readonly job = signal<ImageLocalTask | null>(null);
  readonly resultUrl = signal<string | null>(null);
  readonly saved = signal(false);
  readonly sending = signal(false);
  readonly uncertain = signal(false);
  readonly error = signal('');
  readonly toast = signal('');
  readonly feedbackOpen = signal(false);
  readonly targetKind = signal<SyncTarget['kind']>('disconnected');
  readonly targetMessage = signal('');
  readonly targetBusy = signal(false);
  readonly syncPaused = signal(false);
  readonly lastSyncedAt = signal('');
  readonly remoteQuota = signal('');
  readonly imageDeleteReview = signal<ImageDeleteReview | null>(null);
  readonly imageDeletePrompt = signal('');
  readonly imageReuploadSelected = signal(false);
  readonly imageDeleteBusy = signal(false);
  readonly imageDeleteMessage = signal('');
  readonly imageDeleteStates = signal<ReadonlyMap<string, 'pending' | 'complete'>>(new Map());
  readonly imageSyncEnabled = signal(false);
  readonly imageSyncBusy = signal(false);
  readonly imageUploads = signal(0);
  readonly syncActive = computed(() => this.sync().busy || this.imageSyncBusy() || this.imageUploads() > 0);
  readonly imageSyncMessage = signal('');
  readonly imageSyncProgress = signal('');
  readonly imageSyncFileProgress = signal<ImageQueueFileProgress | null>(null);
  readonly imageSyncSelection = signal<ImageSyncSelection | null>(null);
  readonly imageSyncSelectionTarget = signal<{ account: string; workspaceId: string } | null>(null);
  readonly imageSyncSelectionLoading = signal(false);
  readonly imageSyncSelectionProgress = signal('');
  readonly imageSyncChoice = signal<'future' | 'existing' | null>(null);
  readonly imageSyncSelectionPage = signal(0);
  readonly imageSyncSelectionItems = computed(
    () => this.imageSyncSelection()?.page(this.imageSyncSelectionPage()) ?? []
  );
  readonly platformAvailable = signal(false);
  readonly authConfigured = signal(false);
  readonly usesPlatformSso = signal(false);
  readonly icpFiling = icpFiling();
  readonly authStatus = signal<SupabaseAuthState['status']>('signed-out');
  readonly authConfigError = signal('');
  readonly authOpen = signal(false);
  readonly authBusy = signal(false);
  readonly authMessage = signal('');
  readonly authEmail = signal('');
  readonly authPassword = signal('');
  readonly authPasswordVisible = signal(false);
  readonly authMode = signal<SupabaseAuthMode>('sign-in');
  readonly authUser = signal<SupabaseAuthUser | null>(null);
  /** 核对完、也切到了自己副本的账号；联合部署里只有这时才能继续没取完结果的任务。 */
  readonly relayAccount = signal<string | null>(null);
  /** 这台设备上还有这个账号在旧平台的副本，可以手动接入。 */
  readonly previousCopies = signal<PreviousCopy[]>([]);
  /** 启用同步以后，有旧副本会从此接不进来。 */
  readonly syncBlocksAdoption = computed(() => this.previousCopies().some(copy => copy.synced && copy.adoptable));
  readonly adoptingWorkspace = signal(false);
  readonly taskBusy = computed(() => this.uncertain() || this.activityBusy());
  /** 不能换掉正在写的内容：本机数据正在变动，或者页面收着。有任务在跑不算，写的是下一次的；只是在核对该用哪一份副本时也可以。 */
  readonly editingBlocked = computed(
    () => this.dataBusy() || this.sync().busy || this.workspaceSwitching() || this.identityBlocked()
  );
  /** 模型和参数存在本机，读出来以前也先不能改。 */
  readonly optionsLocked = computed(() => this.editingBlocked() || this.localStatus() !== 'ready');
  /** 不能动任务和作品，也不能再提交。 */
  readonly inFlight = computed(() => this.taskBusy() || this.editingBlocked() || this.workspaceChecking());
  /** 导出只读本机数据，等人核对的任务不挡住它：核对要登录，没登录也要能备份。 */
  readonly exportBlocked = computed(
    () => this.activityBusy() || this.workspaceSwitching() || this.identityBlocked() || this.workspaceChecking()
  );
  readonly settingsBusy = computed(() => this.operationBusy() || this.identityBlocked());
  /** 账号还没核对完时也能导出旧副本：打开着的可能就是那一份，导出只读它。 */
  readonly copyBusy = computed(() => this.operationBusy() || this.adoptingWorkspace());
  readonly working = computed(
    () => this.sending() || (!this.foreignJob() && ['queued', 'processing'].includes(this.job()?.status ?? ''))
  );
  /** Failed and uncertain requests explain their error inside the result panel. */
  readonly panelError = computed(() => this.uncertain() || this.job()?.status === 'failed');
  /** 账号还不能继续任务的原因；正在核对账号时不用说明，自己重试时说明不变。 */
  readonly accountNotice = computed(() => {
    if (this.relayAccount() || this.authBusy()) return '';
    const status = this.authStatus(),
      failure = this.identityFailure()?.error;
    if (status === 'signed-out') return '请登录后继续这个任务。';
    if (this.authRefusal()) return this.authRefusal();
    if (failure instanceof MediaAccessRefused) return failure.message;
    if (failure && this.switchHeld()) return '等着换本机工作区，先不取回这个任务的结果。任务留在现在这一份里。';
    if (failure) return '这个账号的本机副本还没有核对完，核对后会接着取回结果。';
    return status === 'unverified' || (status === 'checking' && this.accountRetries()) ?
        '账号还没有通过验证，验证后会接着取回结果。'
      : '';
  });
  /** 任务还不能继续的原因。 */
  readonly relayNotice = computed(() => {
    const job = this.job();
    if (!job || job.saved || this.resultUrl()) return '';
    // 自己这次出了错就先说自己的
    if (this.foreignJob()) {
      if (job.status === 'failed' || this.error()) return '';
      return job.status === 'needs_review' ? this.unlockNotice() : foreignTaskMessage;
    }
    if (!['processing', 'completed'].includes(job.status)) return '';
    return this.taskAccess(job.id) === 'waiting' ? this.accountNotice() : '';
  });
  /** 现在怎么登录、登录到哪一步。要人核对的任务用它说明原因。 */
  readonly signInState = computed<SignInState>(() => {
    const available = this.platformAvailable(),
      disconnected = available && this.targetKind() === 'disconnected';
    return {
      available,
      disconnected,
      // 断开以后页面上不再算联合部署，要看部署方的配置
      joint: disconnected ? readSupabaseAuthConfig()?.mode === 'platform-sso' : this.usesPlatformSso(),
      signedOut: this.authStatus() === 'signed-out',
      refusal: this.authRefusal()
    };
  });
  /** 现在的账号不能解除锁定的原因，能解除时是空的。 */
  readonly unlockNotice = computed(() => {
    const job = this.job();
    return job ? this.unlockRefusal(job) : '';
  });
  readonly resultState = computed(() =>
    this.saved() ? 'saved'
    : this.resultUrl() ? 'unsaved'
    : this.working() ? 'working'
    : this.uncertain() ? 'review'
    : this.job()?.status === 'failed' ? 'failed'
    : 'idle'
  );
  readonly resultLabel = computed(
    () =>
      ({
        saved: '已保存到本机',
        unsaved: '已生成，等待本机保存',
        working: '正在创作',
        review: '待核对平台任务',
        failed: '未生成',
        idle: '等待你的想法'
      })[this.resultState()]
  );
  readonly resultSize = computed(() => {
    const request = this.job()?.request,
      mimeType = this.resultMimeType();
    return [
      request?.kind === 'image' && request.size ? formatImageSize(request.size)
      : request?.kind === 'image' && request.resolution ? request.resolution
      : request?.kind === 'image' && request.aspectRatio ? ratioSizes[request.aspectRatio]
      : '',
      request?.kind === 'image' ? (request.aspectRatioValue ?? '') : '',
      mimeType === 'image/png' ? 'PNG'
      : mimeType ? 'JPEG'
      : ''
    ]
      .filter(Boolean)
      .join(' · ');
  });
  /** 要先登录平台账号才能提交。正在核对保存着的登录时还不知道，先等它。 */
  readonly needsSignIn = computed(
    () => this.targetKind() !== 'platform' || !['signed-in', 'checking'].includes(this.authStatus())
  );
  /** 没登录时随时可以点，点了去登录。 */
  readonly canGenerate = computed(() =>
    this.needsSignIn() ?
      !this.working()
    : this.authStatus() === 'signed-in' &&
      this.localStatus() === 'ready' &&
      this.editorReady() &&
      this.serialized().valid &&
      this.serialized().text.length <= 2000 &&
      Boolean(this.selectedModel()) &&
      !this.switchHeld() &&
      !this.inFlight()
  );
  readonly generateLabel = computed(() =>
    this.working() ? '正在生成…'
    : this.needsSignIn() ? '登录后生成图片'
    : this.authStatus() === 'checking' ? '正在核对账号…'
    : this.modelBusy() ? '正在读取模型…'
    : this.sync().busy ? '正在同步…'
    : this.taskBusy() ? '请先核对原请求'
    : this.selectedModel() ? `✧ 生成图片 · ${this.imageOptions.totalCredits()} 积分`
    : '✧ 生成图片'
  );
  /** 现在不能提交的原因，写在生成按钮旁边。 */
  readonly submitReason = computed(
    () => this.switchReason() || (this.working() ? '这一次完成后才能再提交。现在改的内容用在下一次。' : '')
  );
  /** 失败和待核对的原因写在结果旁边，表单里不重复。 */
  readonly composerNotice = computed(() => this.relayNotice() || (this.panelError() ? '' : this.error()));
  readonly draftMessage = computed(
    () =>
      // 参数和提示词各存各的，都存完才算存好
      (this.rememberingOptions() && ['ready', 'saved'].includes(this.draftStatus()) && '正在保存输入…') ||
      {
        inactive: '本机保存不可用',
        loading: '正在恢复本机草稿…',
        ready: '输入会自动保存到本机',
        dirty: '正在保存输入…',
        saving: '正在保存输入…',
        saved: '输入已保存到本机',
        failed: '草稿保存失败，当前输入仍保留',
        conflict: '另一标签页已修改草稿，请选择保留或载入',
        closed: '本机数据已关闭'
      }[this.draftStatus()]
  );

  constructor() {
    effect(() => this.remoteImages.page(this.remotePreviewWorks()));
    // 上传的音频跟着媒体页一起没了，文件名不能留下
    effect(() => {
      if (!this.mediaPageVisible()) this.mediaAudio.set('');
    });
    afterRenderEffect(() => {
      const requested = this.promptFocusRequested();
      if (!requested) return;
      if (this.view() !== 'studio') {
        this.promptFocusRequested.set(false);
        return;
      }
      const prompt = this.promptInput();
      if (!prompt || this.workspaceSwitching() || this.identityBlocked() || prompt.disabled()) return;
      this.promptFocusRequested.set(false);
      prompt.focus(requested === 'end');
    });
    afterRenderEffect(() => {
      if (!this.detail() && !this.feedbackOpen() && !this.authOpen() && !this.viewer() && !this.imageDeleteReview()) {
        const trigger = this.dialogTrigger;
        this.dialogTrigger = null;
        if (trigger?.isConnected) trigger.focus();
        return;
      }
      const panel = document.querySelector<HTMLDialogElement>('dialog.modal-panel');
      if (panel && !panel.open) {
        this.dialogTrigger ??= document.activeElement instanceof HTMLElement ? document.activeElement : null;
        panel.showModal();
      }
    });
    afterRenderEffect(() => {
      const card = this.pendingTemplateFocus();
      if (!card) return;
      // 首次加载可能在弹窗关闭后才切换工作区。主区恢复前不能聚焦，也不能抢走用户已移动的焦点。
      if (this.localStatus() === 'opening' || this.workspaceSwitching() || this.identityBlocked()) return;
      this.pendingTemplateFocus.set(null);
      if (document.activeElement === document.body && !document.querySelector('dialog[open]'))
        templateCard(card)?.focus();
    });
  }
  ngOnInit() {
    const initialPath = location.pathname;
    const kept = takeReturnPage();
    if (kept) {
      this.mediaText.set(kept.text);
      this.quickText.set(kept.quickText ?? '');
      this.lastAccount = kept.account;
    }
    this.view.set(routeView(initialPath));
    if (initialPath === '/create') history.replaceState(null, '', `${paths.studio}${location.search}${location.hash}`);
    this.settingsTab.set(hashTab(location.hash));
    try {
      const platform = readSupabaseAuthConfig();
      this.platformAvailable.set(platform !== null);
      const isCallback = initialPath === mediaSsoCallbacks[0] && platform?.mode === 'platform-sso';
      this.configureTarget(readSyncTarget(localStorage, platform), !isCallback);
      if (isCallback) {
        const callback = new URL(location.href);
        history.replaceState(null, '', returnAddress(kept));
        this.view.set(routeView(location.pathname));
        this.settingsTab.set(hashTab(location.hash));
        void this.completePlatformLogin(callback);
      }
    } catch {
      this.authConfigError.set('账号服务配置无效，请联系部署方。本机创作仍可继续。');
    }
    void this.openLocal();
    void this.refreshModels();
    void this.loadCatalog();
    // 直接打开媒体页时由那一页读，读到会通知这里，不重复请求
    if (!this.mediaPageVisible()) void this.readMediaCatalog();
    if (!nativeBackend && 'serviceWorker' in navigator) {
      void navigator.serviceWorker
        .register('/offline-worker.js', {
          scope: '/',
          updateViaCache: 'none'
        })
        .then(registration => registration.update().then(() => registration))
        .then(() => navigator.serviceWorker.ready)
        .then(() => this.offlineReady.set(true))
        .catch(() => undefined);
    }
    if (nativeBackend) this.storageInfo.set('SQLite 数据库与原图保存在原生应用数据目录，可用空间由系统文件系统决定');
    else
      void navigator.storage
        ?.estimate()
        .then(info =>
          this.storageInfo.set(
            `本机已用 ${Math.ceil((info.usage ?? 0) / 1024 / 1024)} MiB / 约 ${Math.floor((info.quota ?? 0) / 1024 / 1024)} MiB 可用配额`
          )
        );
  }
  ngOnDestroy() {
    this.imageOptions.clearReferenceImage();
    this.disposed = true;
    ++this.epoch;
    this.lifetime.abort();
    this.resetSyncScope();
    this.stopElapsed();
    this.closeViewer();
    this.unsubscribeAuth?.();
    this.auth?.dispose();
    clearTimeout(this.accountRetry);
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.workspaceSession?.close();
    this.product?.close();
    this.workspaceSubscriptions.unsubscribe();
    this.subscriptions.unsubscribe();
    void this.registryStore?.close();
    this.library?.close();
    this.remoteImages.close();
    this.revokeResult();
    this.releaseMediaPreviews();
    void this.closeStore();
    this.mediaStore.set(null);
  }
  /** 从登录页退回来，浏览器原样恢复了页面：输入都在，暂存的那份用不上了。 */
  @HostListener('window:pageshow', ['$event']) onPageShow(event: PageTransitionEvent) {
    if (event.persisted) takeReturnPage();
  }
  @HostListener('window:popstate') onPopState() {
    const next = routeView(location.pathname);
    if (location.pathname === '/create')
      history.replaceState(null, '', `${paths.studio}${location.search}${location.hash}`);
    if (next !== this.view()) this.releaseLibraryPreviews();
    this.view.set(next);
    this.closeViewer();
    if (next === 'library') void this.refreshMediaLibrary();
    if (next === 'providers') this.settingsTab.set(hashTab(location.hash));
  }
  @HostListener('document:keydown.escape', ['$event']) onEscape(event?: Event) {
    if (this.detail()) event?.preventDefault();
    this.closeTemplate();
    this.feedbackOpen.set(false);
    this.closeAuth();
    this.closeViewer();
    this.cancelImageDelete();
  }
  @HostListener('document:visibilitychange') onVisibility() {
    if (document.visibilityState !== 'hidden') return;
    void this.studio?.flush();
    void this.film()?.flush();
  }
  /** 其他标签页改了排版偏好（或清空了站点数据）时，本页跟着更新。 */
  onStorage(event: StorageEvent) {
    if (event.storageArea === localStorage && (event.key === null || event.key === displayStorageKey))
      this.display.set(readDisplayPreferences(localStorage));
  }
  /** 同一个组件对同一个事件只能登记一个处理函数，网络恢复后要做的事都放在这里。 */
  onOnline() {
    this.recheckAuth();
    if (this.catalogBusy()) this.catalogReloadPending = true;
    else if (this.catalogFailed()) void this.loadCatalog();
    if (!this.mediaCatalog()) void this.readMediaCatalog();
  }
  navigate(view: View, event?: Event) {
    if (
      event instanceof MouseEvent &&
      (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)
    )
      return;
    event?.preventDefault();
    if (view !== this.view()) this.releaseLibraryPreviews();
    if (this.view() !== view) {
      history.pushState(null, '', paths[view]);
      this.settingsTab.set('providers');
    }
    this.view.set(view);
    if (view === 'library') void this.refreshMediaLibrary();
    this.detail.set(null);
    this.closeViewer();
    window.scrollTo({ top: 0 });
    this.promptFocusRequested.set(view === 'studio');
    return true;
  }
  openSettings(tab: SettingsTab, event?: Event) {
    if (this.navigate('providers', event) !== true) return;
    this.selectSettingsTab(tab);
  }
  selectSettingsTab(tab: SettingsTab) {
    this.settingsTab.set(tab);
    history.replaceState(null, '', tab === 'providers' ? paths.providers : `${paths.providers}#${tab}`);
  }
  /** Arrow keys, Home and End move between tabs with automatic activation. */
  moveSettingsTab(event: KeyboardEvent) {
    const ids = settingsTabs.map(tab => tab.id);
    const index = ids.indexOf(this.settingsTab());
    const next =
      event.key === 'ArrowRight' ? ids[(index + 1) % ids.length]
      : event.key === 'ArrowLeft' ? ids[(index + ids.length - 1) % ids.length]
      : event.key === 'Home' ? ids[0]
      : event.key === 'End' ? ids[ids.length - 1]
      : null;
    if (!next) return;
    event.preventDefault();
    this.selectSettingsTab(next);
    document.getElementById(`settings-tab-${next}`)?.focus();
  }
  openTemplate(template: PromptTemplate, event: Event) {
    this.pendingTemplateFocus.set(null);
    const trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    this.transitionTemplate(template, trigger);
  }
  closeTemplate() {
    if (this.detail()) this.transitionTemplate(null, this.dialogTrigger);
  }
  /** 容器被隐藏时宽度为 0，保持原有分列，恢复显示后再按真实宽度重排。 */
  feedWidthChange(width: number) {
    if (width > 0) this.feedWidth.set(width);
  }
  /** 调整排版偏好：立即生效并保存在此浏览器；保存失败时本次打开期间仍按新选择排版。 */
  setDisplay(change: Partial<DisplayPreferences>) {
    const next = { ...this.display(), ...change };
    this.display.set(next);
    try {
      saveDisplayPreferences(localStorage, next);
      this.displayMessage.set('');
    } catch {
      this.displayMessage.set(displaySessionOnly);
    }
  }
  resetDisplay() {
    this.display.set({ ...defaultDisplayPreferences });
    try {
      clearDisplayPreferences(localStorage);
      this.displayMessage.set('');
    } catch {
      this.displayMessage.set(displaySessionOnly);
    }
    this.notify('已恢复默认显示设置');
  }
  resetGallery() {
    this.search.set('');
    this.category.set('全部灵感');
  }
  /** 读取线上灵感目录。每个页面打开时都会读，与账号和同步目标无关；读不到时保留已经显示的内容。 */
  async loadCatalog(): Promise<void> {
    if (this.catalogBusy()) return;
    this.catalogBusy.set(true);
    this.catalogReloadPending = false;
    // 15 秒没有结果按读不到处理。旧版桌面端 WebKit 没有 AbortSignal.any，这里自己转发页面关闭时的中止。
    const controller = new AbortController();
    const stop = () => controller.abort();
    this.lifetime.signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, 15000);
    try {
      const response = await fetch(apiEndpoint('/api/templates'), {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal
      });
      if (!response.ok) throw new Error('灵感目录不可用');
      const entries = parseCatalog(await response.json());
      if (!this.disposed) this.acceptCatalog(entries);
    } catch {
      if (!this.disposed) this.catalogState.set(this.catalog() ? 'cached' : 'unavailable');
    } finally {
      clearTimeout(timer);
      this.lifetime.signal.removeEventListener('abort', stop);
      this.catalogBusy.set(false);
    }
    if (this.catalogReloadPending && this.catalogFailed() && !this.disposed) void this.loadCatalog();
  }
  async changeSyncTarget(kind: SyncTarget['kind']) {
    if (this.settingsBusy() || this.targetBusy()) return;
    this.targetBusy.set(true);
    this.targetMessage.set('');
    try {
      const config = kind === 'platform' ? readSupabaseAuthConfig() : null;
      if (kind === 'platform' && !config) throw new Error('平台账号服务尚未启用，请稍后重试。');
      if (
        kind === 'disconnected' &&
        !(await this.confirm('断开平台同步？本机和云端内容保留，之后可重新登录并开启同步。'))
      )
        return;
      await this.checkpoint();
      const target: SyncTarget = config ? { kind: 'platform', config } : { kind: 'disconnected', config: null };
      saveSyncTarget(localStorage, target);
      this.configureTarget(target);
      await this.reconcileIdentity();
      this.targetMessage.set(
        kind === 'disconnected' ? '已断开同步；本机和云端数据保留。' : '注册或登录平台账号后即可开启跨设备同步。'
      );
      if (kind === 'platform') this.openAuth();
    } catch (error) {
      this.targetMessage.set(error instanceof Error ? error.message : '平台同步连接失败，本机数据保留。');
    } finally {
      this.targetBusy.set(false);
    }
  }
  stopSync() {
    this.product?.pause();
    this.resetSyncScope();
    this.imageSyncEnabled.set(false);
    this.imageSyncMessage.set('');
    this.syncPaused.set(true);
    localStorage.setItem(this.syncPauseKey(), '1');
    this.authMessage.set('同步已停止。本机内容保留，远端数据未删除。');
    this.notify('同步已停止，本机内容保留。');
  }
  async restoreAuth() {
    await this.auth?.restore();
  }
  /** 说过不接入旧平台的副本以后，用户自己再来接入；核对和自动询问时一样。 */
  async adoptPreviousWorkspace(id: string): Promise<void> {
    if (this.settingsBusy() || this.filmExporting() || this.adoptingWorkspace()) return;
    this.adoptingWorkspace.set(true);
    this.identitySelection = null;
    const syncing = this.syncInitialized();
    let message = '没有完成核对，请稍后重试。';
    try {
      const adoption = await this.allowSwitch(id, () => this.reconcileIdentity({ adopt: id, asked: true }));
      if (adoption) message = adoptionMessages[adoption];
      if (adoption === 'moved' && syncing)
        message += '原来在同步的那份已经暂停，内容还在，可以在「本机副本」里切换回去。';
    } catch (error) {
      if (error instanceof MediaAccessRefused || error instanceof CopyKept) message = error.message;
    }
    this.adoptingWorkspace.set(false);
    this.authMessage.set(message);
  }
  /** 把旧平台账号的一份副本打包下载。只读它，不换当前副本，也不改归属。 */
  async exportPreviousWorkspace(id: string): Promise<void> {
    const user = this.authUser()?.id;
    if (!this.previousCopies().some(copy => copy.id === id) || this.copyBusy()) return;
    this.dataBusy.set(true);
    this.authMessage.set('正在读取旧副本并打包，请不要关闭页面…');
    let message: string;
    try {
      message = await navigator.locks.request(
        `aiao-local-generation-${id}`,
        { ifAvailable: true },
        async (lock): Promise<string> => {
          if (!lock) throw new Error('另一个标签页正在使用这份旧副本，请稍后再导出。');
          return this.downloadCopy(id, () => !this.disposed && this.authUser()?.id === user);
        }
      );
    } catch (error) {
      message = error instanceof Error ? error.message : '导出失败，旧副本没有改动。';
    }
    this.dataBusy.set(false);
    this.authMessage.set(message);
    void this.reconcileIdentity();
  }
  openAuth(event?: Event) {
    if (!this.auth) return;
    event?.preventDefault();
    this.detail.set(null);
    this.feedbackOpen.set(false);
    this.dialogTrigger = event?.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    this.authOpen.set(true);
  }
  closeAuth() {
    this.cancelImageSyncSelection();
    this.authOpen.set(false);
    this.clearAuthPassword();
  }
  toggleAuthMode() {
    if (this.authBusy()) return;
    this.authMode.update(mode => (mode === 'sign-in' ? 'sign-up' : 'sign-in'));
    this.clearAuthPassword();
    this.authMessage.set('');
  }
  async beginPlatformLogin() {
    if (!this.auth || this.authBusy()) return;
    this.authBusy.set(true);
    this.authMessage.set('');
    try {
      if (await this.readyToLeave()) location.assign(await this.auth.startPlatformLogin());
    } catch (error) {
      // 没去成，页面上的内容都还在；不清掉的话，以后刷新时旧的会冒出来
      takeReturnPage();
      this.authMessage.set(error instanceof Error ? error.message : '统一登录暂不可用。');
    } finally {
      this.authBusy.set(false);
    }
  }
  async submitAuth() {
    if (!this.auth || this.authBusy()) return;
    this.authBusy.set(true);
    this.authMessage.set('');
    const email = this.authEmail().trim();
    const password = this.authPassword();
    // Remove the password from component state before waiting on the network.
    this.clearAuthPassword();
    try {
      if (this.authMode() === 'sign-in') await this.auth.signIn(email, password);
      else await this.auth.signUp(email, password);
      if (!this.disposed && this.authUser()) this.notify('账号已登录');
    } catch (error) {
      if (!this.disposed) this.authMessage.set(error instanceof Error ? error.message : '账号操作失败，请稍后重试。');
    } finally {
      this.authBusy.set(false);
    }
  }
  async signOut() {
    if (!this.auth || this.authBusy()) return;
    this.authBusy.set(true);
    this.clearAuthPassword();
    this.leaveAccount();
    this.lastAccount = null;
    try {
      const changed = await this.auth.signOut();
      if (this.disposed) return;
      if (changed) {
        const user = this.authUser();
        const now = user ? `现在登录的是 ${user.email || user.id}，没有退出。` : '那个账号没有退出。';
        const message = `别的标签页已经换了账号，${now}`;
        this.authMessage.set(message);
        this.notify(message);
        return;
      }
      this.authMessage.set(
        nativeBackend ? '已退出账号。本机数据保留在此应用目录。' : '已退出账号。本机数据保留在当前浏览器。'
      );
      this.notify('已退出账号');
    } catch {
      if (!this.disposed) this.authMessage.set('本机会话已清除，远程退出未确认。请联网后在账号服务检查会话。');
    } finally {
      this.authBusy.set(false);
    }
  }
  @HostListener('window:focus')
  recheckAuth() {
    const retry = () => {
      if (this.authStatus() === 'unverified') void this.auth?.restore(true);
    };
    // 正在验证时先等这一次的结果（restore 返回的就是它），没验证成再来一次
    if (this.authStatus() === 'checking') void this.auth?.restore(true).then(retry);
    else retry();
    const failure = this.pendingFailure();
    if (failure instanceof CopyCheckFailure || failure instanceof MediaAccessRefused) void this.reconcileIdentity();
    if (this.imageSyncEnabled()) void this.resumeImageQueue();
  }
  async refreshModels(): Promise<void> {
    const version = ++this.modelVersion;
    const current = () => !this.disposed && version === this.modelVersion;
    this.modelBusy.set(true);
    this.modelMessage.set('');
    try {
      const models = await this.readModels();
      if (!current()) return;
      this.models.set(models);
      await this.readSettings();
      if (!current()) return;
      if (!this.store && models.length) this.imageOptions.adopt(models[0]);
      if (!models.length) this.modelMessage.set('平台暂未开放模型，请稍后刷新。');
    } catch (error) {
      if (!current()) return;
      this.models.set([]);
      this.modelId.set('');
      this.modelMessage.set(error instanceof Error ? error.message : '平台模型暂不可用。');
    } finally {
      if (current()) this.finishModelOperation();
    }
  }
  async chooseModel(id: string): Promise<void> {
    if (this.optionsLocked() || !this.models().some(model => model.id === id)) return;
    const lost = this.imageOptions.choose(id);
    this.modelMessage.set(replacedNotice(this.selectedModel()!.name, lost));
    this.referenceMessage.set('');
    await this.rememberOptions();
  }
  async refreshCredits(): Promise<void> {
    const version = ++this.creditVersion,
      identity = this.authUser()?.id;
    this.creditMessage.set('');
    if (this.authStatus() !== 'signed-in' || this.targetKind() !== 'platform' || !identity) {
      this.creditAccount.set(null);
      this.creditBusy.set(false);
      return;
    }
    this.creditBusy.set(true);
    try {
      const snapshot = await this.adminApi.credits();
      if (version === this.creditVersion && identity === this.authUser()?.id) this.creditAccount.set(snapshot.account);
    } catch (error) {
      if (version === this.creditVersion) {
        // 读的时候留着原来的数，读不到就不能再当真
        this.creditAccount.set(null);
        this.creditMessage.set(error instanceof Error ? error.message : '积分暂不可读，请重试。');
      }
    } finally {
      if (version === this.creditVersion) this.creditBusy.set(false);
    }
  }
  async openGenerationAccount(): Promise<void> {
    if (this.auth) {
      this.openAuth();
      return;
    }
    await this.changeSyncTarget('platform');
    if (this.targetKind() !== 'platform') this.error.set(this.targetMessage());
  }
  /** 提示词里按了 Ctrl/⌘ + 回车。在首页连按两次时，第二次会落到这里：还没看到模型和积分，不能算提交。 */
  generateFromPrompt(pressedAt: number) {
    if (pressedAt - this.quickOpenedAt >= 1000) void this.generate();
  }
  async generate() {
    if (!this.canGenerate()) return;
    if (this.needsSignIn()) {
      await this.openGenerationAccount();
      return;
    }
    const model = this.selectedModel(),
      count = this.imageCount(),
      identity = this.authUser()?.id;
    if (!model || !identity) return;
    const ratio = this.ratio(),
      aspectRatio = this.imageOptions.aspectRatioValue(),
      prompt = this.serialized().text,
      file = this.referenceImage(),
      epoch = this.epoch;
    const options = this.imageOptions.request(model);
    this.preparingNext = false;
    this.sending.set(true);
    this.error.set('');
    // 用了换上的模型或参数，下次打开就不用再说明一遍
    if (this.optionsReplaced) void this.rememberOptions();
    try {
      await this.refreshCredits();
      if (identity !== this.authUser()?.id || this.authStatus() !== 'signed-in' || this.targetKind() !== 'platform')
        throw new Error('账号已变化，请重新登录。');
      const balance = this.creditAccount();
      if (!balance) throw new Error(this.creditMessage() || '积分暂不可确认，未发送生成请求。');
      const requiredCredits = model.credits * count;
      if (balance.available < requiredCredits)
        throw new Error(
          `可用积分不足：当前 ${balance.available}，本次最多需要 ${requiredCredits}，还差 ${requiredCredits - balance.available}。未发送生成请求。`
        );
      const access = await this.adminApi.authorization();
      if (
        access.userId !== identity ||
        identity !== this.authUser()?.id ||
        this.authStatus() !== 'signed-in' ||
        this.targetKind() !== 'platform'
      )
        throw new Error('账号已变化，请重新登录。');
      await navigator.locks.request(`aiao-local-generation-${this.profileId}`, { ifAvailable: true }, async lock => {
        if (!lock) {
          this.error.set('另一标签页正在生成，请等待原任务完成。');
          return;
        }
        await this.readTasks();
        if (this.uncertain() || (this.job()?.status === 'processing' && !this.foreignJob())) return;
        await this.studio?.flush();
        const referenceImage = await this.readReferenceImage(model, file);
        for (let index = 0; index < count; index++) {
          if (this.disposed || epoch !== this.epoch || identity !== this.authUser()?.id) break;
          const now = new Date().toISOString(),
            taskId = crypto.randomUUID(),
            ticket: RelayTicket = { token: createRelayTaskToken(), accepted: false, protocol: model.protocol };
          const request: ImageJobRequest = {
            kind: 'image',
            operation: referenceImage ? 'reference-image' : 'text-to-image',
            ...(referenceImage ? { referenceImageSource: 'inline' } : {}),
            providerInstanceId: '00000000-0000-4000-8000-000000000000',
            providerRevision: 1,
            modelId: model.id,
            prompt,
            aspectRatio: ratio,
            aspectRatioValue: aspectRatio,
            ...options
          };
          const task: ImageLocalTask = {
            id: taskId,
            channel: 'platform',
            request,
            status: 'processing',
            createdAt: now,
            updatedAt: now,
            delivery: { status: 'pending', expiresAt: null, acknowledgedAt: null },
            failure: null
          };
          await this.writeTask(task, ticket, identity);
          await this.runTask(
            task,
            signal =>
              runRelayTask({
                id: task.id,
                authorize: this.relayAuthorization(identity),
                send: this.adminApi.send,
                ticket,
                ratio,
                signal,
                dispatch: {
                  modelId: model.id,
                  accessToken: access.session.access_token,
                  prompt,
                  aspectRatio,
                  ...options,
                  ...(referenceImage ? { referenceImage } : {})
                },
                accepted: () => this.acceptRelay(task.id, ticket)
              }),
            null
          );
          if (this.job()?.status !== 'completed' || !this.saved()) break;
        }
      });
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : '本机提交记录写入失败，没有重复发送。');
    } finally {
      this.sending.set(false);
      this.stopElapsed();
      if (this.resultUrl() || this.panelError()) this.revealResult();
      void this.refreshCredits();
      void this.reconcileIdentity();
      this.releaseRelay();
    }
  }
  async acknowledgeUnknown() {
    const current = this.job();
    if (
      this.settingsBusy() ||
      !current ||
      this.unlockRefusal(current) ||
      !(await this.confirm('请先核对平台任务与积分流水。继续会解除本机锁定；下一次生成会创建新任务并预占积分。')) ||
      // 确认窗口开着时账号可能又重新核对了
      this.unlockRefusal(current)
    )
      return;
    try {
      const task = { ...current, acknowledged: true };
      await this.writeTask(task);
      this.uncertain.set(false);
      this.job.set(null);
      this.error.set('');
      this.releaseRelay();
    } catch {
      this.error.set('无法保存核对记录，请重试。');
    }
  }
  async saveResult() {
    const job = this.job(),
      blob = this.resultBlob,
      store = this.store;
    if (!job || !blob || !store || this.sync().busy) return;
    const epoch = this.epoch;
    const current = () =>
      !this.disposed &&
      epoch === this.epoch &&
      store === this.store &&
      blob === this.resultBlob &&
      job.id === this.job()?.id;
    try {
      await store.saveResult(job, blob);
      if (!current()) return;
      const task = { ...job, saved: true };
      await this.writeTask(task);
      if (!current()) return;
      this.job.set(task);
      this.saved.set(true);
      this.releaseRelay();
      this.storageMessage.set('');
      void this.syncSavedImage(task);
    } catch {
      if (current()) this.storageMessage.set('图片已生成，本机保存失败。请先下载，再释放空间并重试保存。');
    }
  }
  onPromptChanged(state: PromptState) {
    this.dirtyInput = true;
    // 带参数的草稿改成了纯文本，就不再算来自那个模板。模板不在目录里时，按草稿自己带的参数判断。
    const template = this.selected();
    if ((template ? template.fields : this.promptState().fields)?.length && !state.fields.length)
      this.useTemplate(null);
    this.promptState.set(state);
    this.studio?.edit(this.draftState());
    this.product?.captureSoon();
  }
  setRatio(ratio: ImageAspectRatio) {
    this.imageOptions.setRatio(ratio);
  }
  setAspectRatioValue(value: string) {
    this.imageOptions.setAspectRatioValue(value);
  }
  setImageSize(value: string) {
    this.imageOptions.setImageSize(value);
  }
  setImageResolution(value: string) {
    this.imageOptions.setImageResolution(value);
  }
  setImageCount(value: number) {
    this.imageOptions.setImageCount(value);
  }
  async readReferenceFile(event: Event) {
    const model = this.selectedModel();
    const input = event.target as HTMLInputElement,
      file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const epoch = this.epoch;
    // 换了副本会丢掉选好的图，等核对完再选
    const refused = () => {
      if (!this.workspaceChecking() && !this.editingBlocked()) return false;
      this.referenceMessage.set(
        `${this.workspaceChecking() ? '正在核对本机工作区' : '本机数据正在更新'}，请稍后再选择图片。`
      );
      return true;
    };
    if (refused()) return;
    if (
      !model?.supportsImageEditing ||
      !['image/png', 'image/jpeg'].includes(file.type) ||
      !file.size ||
      file.size > 4 * 1024 * 1024
    ) {
      this.referenceMessage.set('参考图片仅支持不超过 4 MiB 的 PNG/JPEG。');
      return;
    }
    let decoded: ImageBitmap;
    try {
      decoded = await createImageBitmap(file);
    } catch {
      this.referenceMessage.set('参考图片无法解码。');
      return;
    }
    try {
      if (decoded.width > 2048 || decoded.height > 2048) {
        this.referenceMessage.set('参考图片尺寸不能超过 2048 × 2048。');
        return;
      }
    } finally {
      decoded.close();
    }
    if (epoch !== this.epoch || !this.selectedModel()?.supportsImageEditing || this.disposed || refused()) return;
    this.imageOptions.setReferenceImage(file);
    this.referenceMessage.set('');
  }
  async reloadDraft() {
    if (this.editingBlocked()) return;
    await this.studio?.reload();
    await this.reconcileIdentity();
  }
  async overwriteDraft() {
    if (this.editingBlocked()) return;
    await this.studio?.keepCurrent();
    await this.reconcileIdentity();
  }
  async applyTemplate(template: PromptTemplate) {
    if (this.keepsPrompt()) return;
    const issue = applyIssue(template, false);
    if (issue) {
      this.notify(issue);
      return;
    }
    if (
      this.promptEdited() &&
      !(await this.confirmReplacing(`用「${template.title}」替换当前输入？改过的内容不会保留。`))
    )
      return;
    this.useTemplate(template);
    this.selectedVersion.set(this.catalog()?.find(entry => entry.template.id === template.id)?.revision ?? 1);
    this.onPromptChanged(templateState(template));
    this.navigate('studio');
  }
  templateImageFailed(id: string) {
    this.failedTemplateImages.update(ids => new Set([...ids, id]));
  }
  async newImage() {
    // 会收起正在跑的任务，所以要等它完成
    if (this.taskBusy()) {
      this.navigate('studio');
      return;
    }
    if (this.keepsPrompt()) return;
    if (this.serialized().text.trim() && !(await this.confirm('开始新的创作并清空当前输入？'))) return;
    this.job.set(null);
    this.revokeResult();
    this.saved.set(false);
    this.error.set('');
    this.useTemplate(null);
    this.onPromptChanged(plainPrompt(''));
    this.navigate('studio');
  }
  async deleteWork(work: Work): Promise<boolean> {
    if (!this.store || this.deletingWork()) return false;
    if (this.inFlight()) {
      this.deleteErrorWork.set(work.jobId);
      this.deleteError.set('当前任务处理期间，删除暂不可用，请稍后重试。');
      return false;
    }
    if (!(await this.confirm(`删除本机图片「${work.prompt.slice(0, 80)}」及其记录？下载过的文件不受影响。`)))
      return false;
    this.deletingWork.set(work.jobId);
    this.deleteError.set('');
    this.deleteErrorWork.set(null);
    const epoch = this.epoch,
      store = this.store;
    try {
      await store.delete(work.jobId);
      if (epoch !== this.epoch) return false;
      this.imageDownloads.update(current => new Map([...current].filter(([key]) => !key.startsWith(`${work.jobId}:`))));
      if (this.resultUrl() && !this.resultBlob) this.revokeResult();
      if (this.job()?.id === work.jobId) {
        this.revokeResult();
        this.job.set(null);
        this.saved.set(false);
      }
      this.notify('已删除本机图片。');
      if (this.storageMessage().startsWith('删除未完成')) this.storageMessage.set('');
      return true;
    } catch {
      if (epoch === this.epoch) {
        this.deleteErrorWork.set(work.jobId);
        this.deleteError.set('删除未完成，原图保留，请重试。');
        this.storageMessage.set('删除未完成，原图保留，请重试。');
      }
      return false;
    } finally {
      this.deletingWork.set(null);
    }
  }
  /** The viewer reads its own original, so the grid can release off-screen previews while it is open. */
  openViewer(work: Work, event: Event) {
    this.dialogTrigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    this.viewerTotal.set(this.libraryPage().total ?? this.libraryPage().works.length);
    void this.showWork(work);
  }
  stepViewer(offset: number) {
    if (!this.viewer() || this.viewerPosition() < 1 || this.viewerPaging() || this.deletingWork()) return;
    const position = this.viewerPosition() + offset;
    if (position < 1 || position > this.viewerTotal()) return;
    const page = Math.floor((position - 1) / 24) + 1,
      index = (position - 1) % 24,
      current = this.libraryPage();
    this.viewerMessage.set('');
    if (current.page === page && !current.loading && !current.error && current.works[index]) {
      void this.showWork(current.works[index]);
      return;
    }
    this.viewerPageTarget = { page, index };
    this.viewerPaging.set(true);
    this.library?.query({ ...this.libraryFilters, offset: (page - 1) * 24 });
  }
  retryViewer() {
    const current = this.viewer();
    if (current) void this.showWork(current.work);
  }
  closeViewer() {
    ++this.viewerGeneration;
    this.releaseViewerImage?.();
    this.releaseViewerImage = undefined;
    this.viewer.set(null);
    this.viewerPageTarget = null;
    this.viewerPaging.set(false);
    this.viewerOriginal.set(false);
  }
  async deleteViewed() {
    const current = this.viewer(),
      generation = this.viewerGeneration;
    if (!current || !(await this.deleteWork(current.work))) return;
    if (generation === this.viewerGeneration && this.viewer()?.work === current.work) this.closeViewer();
  }
  hasLocalCopy(task: LocalTask) {
    return (
      task.request.kind === 'image' && this.works().some(work => work.jobId === task.id && work.status === 'saved')
    );
  }
  async loadWorkInfo(work: Work, event: Event) {
    if ((event.target as HTMLDetailsElement).open) await this.fetchWorkInfo(work, true);
  }
  async reuseWork(work: Work) {
    if (this.keepsPrompt()) return;
    if (this.serialized().text.trim() && !(await this.confirmReplacing('用这张图片的提示词替换当前输入？'))) return;
    this.useTemplate(null);
    this.onPromptChanged(plainPrompt(work.prompt));
    this.navigate('studio');
  }
  /** 首页快捷输入：带着文字打开创作页，只换提示词，不提交。 */
  async openQuickInput() {
    const text = this.quickText();
    if (text.trim()) {
      if (this.keepsDraft()) return;
      if (
        this.promptEdited() &&
        !this.promptInWorks() &&
        !(await this.confirmReplacing('用首页写的文字替换创作页的输入？改过的内容不会保留。'))
      )
        return;
      // 确认窗口开着时，另一个标签页可能改了草稿
      if (this.keepsDraft()) return;
      this.useTemplate(null);
      this.onPromptChanged(plainPrompt(text));
    }
    this.quickText.set('');
    this.navigate('studio');
    this.promptFocusRequested.set('end');
    this.quickOpenedAt = performance.now();
  }
  filterLibrary(event: Event) {
    event.preventDefault();
    const filters = {
      search: this.librarySearch(),
      model: this.libraryModel(),
      from: this.libraryFrom(),
      to: this.libraryTo()
    };
    try {
      libraryWhere(filters);
      this.libraryFilterError.set('');
      this.libraryFilters = filters;
      this.filtersApplied.set(Object.values(filters).some(value => value.trim()));
      this.library?.query(filters);
    } catch (error) {
      this.libraryFilterError.set(error instanceof Error ? error.message : '作品筛选条件无效。');
    }
  }
  clearLibraryFilters() {
    this.librarySearch.set('');
    this.libraryModel.set('');
    this.libraryFrom.set('');
    this.libraryTo.set('');
    this.libraryFilterError.set('');
    this.libraryFilters = {};
    this.filtersApplied.set(false);
    this.library?.query({});
  }
  libraryGo(page: number) {
    if (this.libraryPage().loading || page < 1 || page > this.libraryPages()) return;
    this.library?.query({ ...this.libraryFilters, offset: (page - 1) * 24 });
  }
  retryLibrary() {
    this.library?.query({ ...this.libraryFilters, offset: (this.libraryPage().page - 1) * 24 });
    this.workMetadata?.start();
  }
  libraryVisibility(work: Work, visible: boolean) {
    if (this.view() !== 'library' && this.view() !== 'studio') return;
    if (!this.libraryPage().works.some(item => item.viewKey === work.viewKey)) return;
    this.library?.setVisible(work.jobId, visible);
  }
  retryWork(work: Work) {
    this.library?.retry(work.jobId);
  }
  async downloadImage(event: Event, url: string, name: string, jobId?: string) {
    const store = this.store,
      blob = this.resultBlob;
    try {
      await interceptDownload(event, url, name, async () => {
        if (jobId && store) return (await store.backupImage(jobId)).blob;
        if (blob) return blob;
        throw new Error('原图暂不可读。');
      });
      if (!nativeBackend) this.notify(downloadHint);
    } catch (error) {
      const reason = error instanceof Error ? `原因：${error.message}` : '';
      this.notify(`文件保存未完成，请重试；原图保留。${reason}`);
    }
  }
  async exportBackup() {
    if (!this.store || this.exportBlocked()) return;
    this.dataBusy.set(true);
    this.dataMessage.set('正在校验全部已保存图片并打包 ZIP…');
    try {
      await navigator.locks.request(`aiao-local-generation-${this.profileId}`, { ifAvailable: true }, async lock => {
        if (!lock) throw new Error('另一标签页正在生成，请稍后备份。');
        await this.studio?.flush();
        await this.readSettings();
        await this.readTasks();
        const { createLocalBackup } = await import('./local-backup');
        if (!this.store) throw new Error('本机工作区不可用。');
        // 没取完、没核对的留在这份副本里等本人：放进备份，导入以后还要再核对一次
        const journal = this.history().filter((task): task is ImageLocalTask => task.request.kind === 'image');
        const imageTasks = journal.filter(task => !unfinishedTask(task));
        const blob = await createLocalBackup(this.store, this.legacyProviders, this.legacyDefaultId, imageTasks);
        const saved = await saveDownload(blob, `aiao-backup-${new Date().toISOString().slice(0, 10)}.zip`);
        if (saved === false) {
          this.dataMessage.set('已取消导出，原数据保留。');
          return;
        }
        const status = saved === true ? 'ZIP 备份已导出。' : `ZIP 备份已打包。${downloadHint}`;
        const left =
          imageTasks.length < journal.length ? '还没有结果或没有核对的任务不在备份里，仍留在当前工作区。' : '';
        this.dataMessage.set(
          `${status}备份包含全部已保存原图和 backup.json（草稿、配置及任务记录），不含 API Key。${left}`
        );
      });
    } catch (e) {
      this.dataMessage.set(e instanceof Error ? e.message : '导出失败，原数据未更改。');
    } finally {
      this.dataBusy.set(false);
      void this.reconcileIdentity();
    }
  }
  async importBackup(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || this.inFlight() || this.dataBusy()) return;
    this.dataBusy.set(true);
    this.dataMessage.set('正在校验备份，原工作区会保留…');
    try {
      const { readLocalBackup } = await import('./local-backup');
      const { backup, files, digest } = await readLocalBackup(file);
      if (!(await this.confirm(`导入备份「${file.name}」并切换到独立工作区？原工作区会保留，可在本机数据中切回。`))) {
        this.dataMessage.set('已取消导入，当前工作区未更改。');
        return;
      }
      await this.undisturbed('导入', async () => {
        await navigator.locks.request('aiao-local-profile-v1', async () => {
          if (localStorage.getItem('aiao-local-profile-v1') !== this.profileId)
            throw new Error('工作区已变化，请刷新后重试。');
          await this.studio?.flush();
          await this.film()?.leave();
          const { LocalMediaStore } = await import('../local-data/index');
          const stagingKey = 'aiao-local-import-staging-v1';
          const previous = JSON.parse(localStorage.getItem(stagingKey) || 'null') as {
            digest: string;
            id: string;
          } | null;
          const nextId =
            (
              previous?.digest === digest &&
              /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(previous.id) &&
              previous.id !== this.profileId &&
              previous.id !== localStorage.getItem('aiao-local-previous-profile-v1')
            ) ?
              previous.id
            : crypto.randomUUID();
          localStorage.setItem(stagingKey, JSON.stringify({ digest, id: nextId }));
          const next = await LocalMediaStore.open(nextId);
          try {
            // Retry resumes this isolated staging workspace. No current data is overwritten.
            for (let i = 0; i < backup.images.length; i++) await next.saveResult(backup.images[i].job, files[i]);
            const settings = await next.preference('providers-v1');
            await next.savePreference(
              'providers-v1',
              JSON.stringify({
                providers: backup.providers,
                defaultId: backup.defaultId
              }),
              settings?.revision ?? null
            );
            const tasks = await next.preference('tasks-v1');
            const restored = backup.tasks.map(t => ({
              ...t,
              saved: backup.images.some(image => image.job.id === t.id)
            }));
            await next.savePreference('tasks-v1', JSON.stringify(restored), tasks?.revision ?? null);
            if (backup.draft) await next.saveStudioDraft(backup.draft, (await next.studioDraft())?.revision ?? null);
          } finally {
            await next.close();
          }
          rememberBackupWorkspace(
            localStorage,
            this.profileId,
            nextId,
            file.name.slice(0, 200),
            new Date().toISOString()
          );
          rememberBackupSelection(
            sessionStorage,
            nextId,
            this.backupIdentity(),
            '备份已导入当前工作区。原工作区已保留，可在下方切回。'
          );
          await persistNativeProfile(nextId);
          localStorage.setItem('aiao-local-profile-v1', nextId);
          localStorage.removeItem(stagingKey);
          history.replaceState(null, '', `${paths.providers}#data`);
          location.reload();
        });
      });
    } catch (e) {
      this.dataMessage.set(
        e instanceof Error ? e.message : '备份无效或恢复失败。原工作区保留，可重新选择备份继续恢复。'
      );
    } finally {
      this.dataBusy.set(false);
      void this.reconcileIdentity();
    }
  }
  async restoreBackupWorkspace(id: string) {
    if (!this.store || this.localStatus() !== 'ready' || this.inFlight() || this.modelBusy()) return;
    try {
      const workspace = readBackupWorkspaces(localStorage).find(item => item.id === id && item.id !== this.profileId);
      if (!workspace) throw new Error('未找到可返回的本机工作区。');
      const identity = this.backupIdentity();
      if (!identity)
        throw new Error(
          this.authRefusal() ?
            `${this.authRefusal()}也可以先在账号窗口退出此设备会话，再切换本机工作区。`
          : '账号正在验证，请稍后切换本机工作区。'
        );
      if (!(await this.confirm(`切换到「${workspace.label}」？当前草稿和作品会保留，两边内容不会合并。`))) return;
      this.dataBusy.set(true);
      this.dataMessage.set('正在打开所选本机工作区…');
      await this.undisturbed('切换', () => {
        return navigator.locks.request(`aiao-local-generation-${id}`, { ifAvailable: true }, targetLock => {
          if (!targetLock) throw new Error('目标工作区正在生成，请稍后切换。');
          return this.switchBackupWorkspace(workspace, identity);
        });
      });
    } catch (error) {
      this.dataMessage.set(error instanceof Error ? error.message : '工作区切换失败，当前数据保留。');
    } finally {
      this.dataBusy.set(false);
      void this.reconcileIdentity();
    }
  }
  async requestPersistence() {
    try {
      this.dataMessage.set(
        (await navigator.storage.persist()) ?
          '浏览器已允许持久存储。仍建议定期导出备份。'
        : '浏览器暂未允许持久存储，请定期导出备份。'
      );
    } catch {
      this.dataMessage.set('此浏览器不支持申请持久存储，请定期导出备份。');
    }
  }
  onWorkspaceChanged(event: StorageEvent) {
    if (event.key === this.imageSyncKey()) {
      if (event.newValue === null) {
        this.resetImageSync();
        this.imageSyncEnabled.set(false);
      } else this.restoreImageSyncPreference();
      return;
    }
    if (event.key === this.syncPauseKey() && event.newValue === '1') {
      this.product?.pause();
      this.resetSyncScope();
      this.imageSyncEnabled.set(false);
      this.syncPaused.set(true);
      return;
    }
    if (event.key !== 'aiao-local-profile-v1') return;
    const following = event.newValue === this.profileId ? this.windowReturned() : this.followWorkspace(event.newValue);
    void following.catch(error => this.notFollowed(error, '工作区已变化；当前输入尚未保存，请处理后刷新。'));
  }
  async enableSync() {
    const product = this.product,
      version = this.identityVersion,
      signal = this.metadataScope.signal;
    if (!product || !this.syncReady()) {
      this.authMessage.set('本机工作区尚未就绪，请稍后启用同步。');
      return;
    }
    this.authMessage.set('');
    try {
      await verifySyncTarget(await this.adminApi.authorization(), this.adminApi.send);
      if (
        signal.aborted ||
        version !== this.identityVersion ||
        product !== this.product ||
        this.targetKind() !== 'platform'
      )
        return;
      this.syncPaused.set(false);
      await product.requestEnable();
    } catch (error) {
      if (!signal.aborted) this.authMessage.set(error instanceof Error ? error.message : '平台同步服务检查失败。');
    }
  }
  async confirmSync() {
    localStorage.removeItem(this.syncPauseKey());
    this.syncPaused.set(false);
    await this.product?.confirmEnable();
    this.restoreImageSyncPreference();
  }
  cancelSync() {
    this.product?.cancelEnable();
  }
  async synchronize() {
    localStorage.removeItem(this.syncPauseKey());
    this.syncPaused.set(false);
    await this.product?.synchronize();
    this.restoreImageSyncPreference();
  }

  async prepareImageSync(): Promise<void> {
    if (this.imageSyncBusy() || this.settingsBusy() || this.targetKind() !== 'platform' || !this.syncInitialized())
      return;
    this.clearImageSyncSelection();
    const scope = new AbortController();
    this.imageSelectionScope = scope;
    const parent = this.imageSyncScope.signal;
    const signal = AbortSignal.any([scope.signal, parent]);
    this.imageSyncSelectionLoading.set(true);
    try {
      this.imageSyncSelectionTarget.set(this.imageSyncDestination());
      const { scanImageSyncSelection } = await import('../local-data/image-sync-selection');
      const store = this.requireStore();
      const selection = await scanImageSyncSelection(
        {
          list: async () => (await store.list()).filter(work => !this.removedImageSources.has(work.jobId)),
          imageInfo: sourceId => store.imageInfo(sourceId)
        },
        signal,
        value => {
          if (!signal.aborted) this.imageSyncSelectionProgress.set(`${value.checked}/${value.total}`);
        }
      );
      signal.throwIfAborted();
      this.imageSyncSelection.set(selection);
    } catch (error) {
      if (!signal.aborted) {
        this.imageSyncMessage.set(error instanceof Error ? error.message : '本机原图范围核对失败，未启用同步。');
        this.clearImageSyncSelection();
      }
    } finally {
      if (scope === this.imageSelectionScope) this.imageSyncSelectionLoading.set(false);
    }
  }
  cancelImageSyncSelection(): void {
    if (!this.imageSyncBusy()) this.clearImageSyncSelection();
  }
  async enableImageSync(): Promise<void> {
    const scope = this.imageSyncChoice();
    const selection = this.imageSyncSelection();
    if (
      !scope ||
      !selection ||
      this.imageSyncSelectionLoading() ||
      this.imageSyncBusy() ||
      this.settingsBusy() ||
      this.targetKind() !== 'platform' ||
      !this.syncInitialized()
    )
      return;
    this.imageSyncBusy.set(true);
    this.imageSyncMessage.set('正在保存已确认的图片同步范围…');
    const signal = this.imageSyncScope.signal;
    try {
      await verifyImageSyncTarget(await this.adminApi.authorization(), this.adminApi.send);
      signal.throwIfAborted();
      const queue = await this.imageUploadQueue(signal);
      if (scope === 'existing')
        await queue.enqueueSelection(
          selection.items.flatMap(item =>
            item.info ?
              [
                {
                  sourceId: item.work.jobId,
                  sha256: item.info.sha256,
                  bytes: item.info.bytes
                }
              ]
            : []
          )
        );
      signal.throwIfAborted();
      localStorage.setItem(this.imageSyncKey(), scope);
      this.imageSyncEnabled.set(true);
      this.clearImageSyncSelection();
      this.imageSyncBusy.set(false);
      await this.resumeImageQueue();
      if (
        !this.currentImageSync(signal) ||
        (scope === 'existing' && selection.eligibleCount) ||
        (await queue.snapshot()).selected
      )
        return;
      this.imageSyncMessage.set(
        scope === 'existing' ? '当前没有可上传的本机原图，已开启以后保存图片的自动同步。' : (
          '已确认以后保存的图片自动同步；已有图片未上传。'
        )
      );
    } catch (error) {
      if (this.currentImageSync(signal))
        this.imageSyncMessage.set(error instanceof Error ? error.message : '图片范围未完成入队，本机原图保留。');
    } finally {
      if (this.currentImageSync(signal)) this.imageSyncBusy.set(false);
    }
  }
  async retryImageSync(): Promise<void> {
    const signal = this.imageSyncScope.signal;
    if (!this.imageSyncEnabled() || this.imageUploads()) return;
    try {
      await (await this.imageUploadQueue(signal)).retry();
      await this.resumeImageQueue();
    } catch (error) {
      if (this.currentImageSync(signal))
        this.imageSyncMessage.set(error instanceof Error ? error.message : '图片队列重试未完成。');
    }
  }
  async stopImageSync() {
    if (!(await this.confirm('停止以后图片自动上传？平台账号里的原图和本机原图都保留。'))) return;
    this.stopImageTransfers();
    localStorage.removeItem(this.imageSyncKey());
    this.imageSyncEnabled.set(false);
    this.imageSyncMessage.set('图片自动同步已停止；远端原图未删除。');
  }
  async removeSyncedWork(sourceId: string, prompt: string): Promise<void> {
    if (!this.product || this.settingsBusy() || this.targetKind() !== 'platform' || !this.syncInitialized()) return;
    if (
      !(await this.confirm(
        `从同步图库移除“${prompt}”？各设备原图和云端对象都保留；旧上传和离线编辑不能重新加入此作品。`
      ))
    )
      return;
    const product = this.product,
      identity = this.backupIdentity(),
      profileId = this.profileId,
      target = this.targetKind();
    const saved = await product.removeWork(sourceId);
    if (
      this.disposed ||
      product !== this.product ||
      identity !== this.backupIdentity() ||
      profileId !== this.profileId ||
      target !== this.targetKind() ||
      !saved
    )
      return;
    this.imageSyncMessage.set(product.state.message || '已从同步图库移除，各设备原图和云端对象均保留。');
    this.notify(this.imageSyncMessage());
  }
  async prepareImageReupload(sourceId: string, prompt: string, digest?: string): Promise<void> {
    await this.prepareImageDelete(sourceId, prompt, digest, true);
  }
  async prepareImageDelete(sourceId: string, prompt: string, digest?: string, reupload = false): Promise<void> {
    if (this.settingsBusy() || this.targetKind() !== 'platform' || !this.syncInitialized()) return;
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.cancelImageDelete();
    this.imageReuploadSelected.set(reupload);
    const scope = new AbortController();
    this.imageDeleteScope = scope;
    this.imageDeleteBusy.set(true);
    this.imageDeleteMessage.set('正在核对远端原图与保留引用…');
    try {
      const hash = digest ?? (await this.requireStore().imageInfo(sourceId)).sha256;
      scope.signal.throwIfAborted();
      const controller = await this.imageDeleteController(scope.signal);
      const review =
        reupload ? await controller.previewReupload(sourceId, hash) : await controller.preview(sourceId, hash);
      scope.signal.throwIfAborted();
      if (reupload && (!review.file.deleted || review.deletion?.state !== 'complete'))
        throw new Error('远端删除尚未完成，请先核对删除结果，再重新上传新版本。');
      this.imageDeletion = { controller, review, signal: scope.signal };
      this.dialogTrigger = trigger;
      this.imageDeleteReview.set(review);
      this.imageDeletePrompt.set(prompt);
      this.imageDeleteMessage.set('');
    } catch (error) {
      if (!scope.signal.aborted)
        this.imageDeleteMessage.set(error instanceof Error ? error.message : '远端原图核对失败，未执行删除。');
    } finally {
      if (this.imageDeleteScope === scope) this.imageDeleteBusy.set(false);
    }
  }
  cancelImageDelete(): void {
    this.imageDeleteScope?.abort();
    this.imageDeleteScope = null;
    this.imageDeletion = null;
    this.imageDeleteReview.set(null);
    this.imageDeletePrompt.set('');
    this.imageReuploadSelected.set(false);
    this.imageDeleteBusy.set(false);
  }
  async confirmImageReupload(): Promise<void> {
    const plan = this.imageDeletion;
    if (!plan || !this.imageReuploadSelected() || this.settingsBusy() || plan.signal.aborted) return;
    this.imageDeleteBusy.set(true);
    this.imageDeleteMessage.set('正在上传新版本并核对原图完整性…');
    try {
      this.stopImageTransfers();
      await (
        await this.imageUploadQueue(this.imageSyncScope.signal)
      ).removeSources(new Set([plan.review.file.sourceId]));
      plan.signal.throwIfAborted();
      await (await this.imageSyncController(plan.signal)).reupload(plan.review);
      plan.signal.throwIfAborted();
      if (this.imageDeletion !== plan) return;
      this.imageDeleteStates.update(states => {
        const next = new Map(states);
        next.delete(`${plan.review.file.sourceId}:${plan.review.file.sha256}`);
        return next;
      });
      this.cancelImageDelete();
      const message = '远端原图新版本已上传并核对完整性，本机原图保留。';
      this.imageDeleteMessage.set(message);
      this.notify(message);
      if (this.imageSyncEnabled()) void this.resumeImageQueue();
    } catch (error) {
      if (!plan.signal.aborted && this.imageDeletion === plan)
        this.imageDeleteMessage.set(
          error instanceof Error ? error.message : '新版本尚未确认，本机原图和重试记录保留。'
        );
    } finally {
      if (this.imageDeletion === plan) this.imageDeleteBusy.set(false);
    }
  }
  async confirmImageDelete(): Promise<void> {
    const plan = this.imageDeletion;
    if (!plan || this.imageReuploadSelected() || this.settingsBusy() || plan.signal.aborted) return;
    this.imageDeleteBusy.set(true);
    this.imageDeleteMessage.set('正在提交删除并核对远端对象…');
    try {
      const receipt = await plan.controller.confirm(plan.review, async () => {
        plan.signal.throwIfAborted();
        this.stopImageTransfers();
        await (
          await this.imageUploadQueue(this.imageSyncScope.signal)
        ).removeSources(new Set([plan.review.file.sourceId]));
        plan.signal.throwIfAborted();
      });
      plan.signal.throwIfAborted();
      if (this.imageDeletion !== plan) return;
      const file = plan.review.file;
      this.imageDeleteStates.update(states => new Map(states).set(`${file.sourceId}:${file.sha256}`, receipt.state));
      const message =
        receipt.state === 'complete' ?
          '远端原图已删除；本机原图和同步图库信息保留。'
        : '远端删除待核对，尚未确认对象已消失；本机原图和恢复回执保留，可再次核对。';
      this.imageDeleteMessage.set(message);
      if (receipt.state === 'complete') {
        this.cancelImageDelete();
        if (this.imageSyncEnabled()) void this.resumeImageQueue();
      }
      this.notify(message);
    } catch (error) {
      if (!plan.signal.aborted && this.imageDeletion === plan)
        this.imageDeleteMessage.set(
          error instanceof Error ? error.message : '远端删除尚未确认，本机原图和恢复回执保留。'
        );
    } finally {
      if (this.imageDeletion === plan) {
        this.imageDeleteBusy.set(false);
        if (this.imageSyncEnabled()) void this.resumeImageQueue();
      }
    }
  }
  remoteImageDeleteState(sourceId: string, digest: string): 'pending' | 'complete' | null {
    return this.imageDeleteStates().get(`${sourceId}:${digest}`) ?? null;
  }
  isSyncedWork(sourceId: string): boolean {
    return this.syncedWorks().some(work => work.jobId === sourceId);
  }
  remoteLibraryGo(page: number): void {
    this.remotePage.set(page);
  }
  remoteWorkVisible(work: PublicWorkPayload, visible: boolean): void {
    this.remoteImages.page(this.remotePreviewWorks());
    this.remoteImages.visible(work, visible);
  }
  remoteImagePreview(work: PublicWorkPayload): RemoteImagePreview | undefined {
    return this.remotePreviews().get(remoteImageKey(work));
  }
  retryRemotePreview(work: PublicWorkPayload): void {
    this.remoteImages.retry(work);
  }
  async restoreRemoteWork(work: PublicWorkPayload) {
    if (this.imageSyncBusy() || this.settingsBusy() || this.targetKind() !== 'platform') return;
    const signal = this.imageSyncScope.signal;
    const existing = this.history().find(item => item.id === work.jobId);
    const task: ImageLocalTask =
      (existing?.request.kind === 'image' ? (existing as ImageLocalTask) : null) ??
      ({
        id: work.jobId,
        request: {
          kind: 'image',
          operation: 'text-to-image',
          providerInstanceId: work.providerInstanceId,
          providerRevision: 1,
          modelId: work.modelId,
          prompt: work.prompt,
          aspectRatio:
            work.width > work.height ? 'landscape'
            : work.height > work.width ? 'portrait'
            : 'square'
        },
        status: 'completed',
        createdAt: work.createdAt,
        updatedAt: work.createdAt,
        delivery: { status: 'available', expiresAt: null, acknowledgedAt: null },
        failure: null
      } as ImageLocalTask);
    this.imageSyncBusy.set(true);
    this.setImageDownloadState(work, { status: 'loading', message: '正在从平台账号取回原图…' });
    try {
      await (await this.imageSyncController(signal)).download(work.jobId, work.sha256, task);
      if (!this.currentImageSync(signal)) return;
      await this.readTasks();
      if (!this.currentImageSync(signal)) return;
      this.retryLibrary();
      this.setImageDownloadState(work, { status: 'saved', message: '原图已校验并保存到本机。' });
      this.notify('原图已校验并保存到本机。');
    } catch (error) {
      if (this.currentImageSync(signal))
        this.setImageDownloadState(work, {
          status: 'failed',
          message: error instanceof Error ? error.message : '原图取回失败，本机数据保留。'
        });
    } finally {
      if (this.currentImageSync(signal)) this.imageSyncBusy.set(false);
    }
  }
  imageDownloadState(work: Pick<PublicWorkPayload, 'jobId' | 'sha256'>): ImageDownloadState | null {
    return this.imageDownloads().get(`${work.jobId}:${work.sha256}`) ?? null;
  }
  async rescanSync() {
    if (
      await this.confirm(
        '重新扫描此账号的远程记录？本机未上传改动和冲突副本会保留，遇到冲突仍需你选择；不会重新生成图片。'
      )
    )
      await this.product?.synchronize({ rescan: true });
  }
  async reportTasks() {
    if (await this.confirm('上报本机任务的状态、模型、时间和用量来源？不包含提示词、图片、账号会话或任务令牌。'))
      await this.product?.reportTasks();
  }
  async inspectRemoteQuota() {
    this.quotaRequest?.abort();
    this.quotaRequest = new AbortController();
    const signal = AbortSignal.any([this.metadataScope.signal, this.quotaRequest.signal]);
    this.remoteQuota.set('正在查询远端配额…');
    try {
      const data = await this.adminApi.manageSync('status', undefined, signal);
      if (!signal.aborted) this.remoteQuota.set(formatSyncQuota(data));
    } catch {
      if (!signal.aborted) this.remoteQuota.set('平台同步配额暂不可读，请稍后重试或联系服务方。');
    }
  }
  async exportRemoteMetadata() {
    const signal = this.metadataScope.signal;
    try {
      const data = await this.adminApi.manageSync('export', undefined, signal);
      if (signal.aborted) return;
      await saveDownload(new Blob([JSON.stringify(data)], { type: 'application/json' }), 'aiao-sync-metadata.json');
    } catch {
      if (!signal.aborted) this.authMessage.set('远端导出未完成，本机数据保留。');
    }
  }
  async deleteRemoteMetadata() {
    if (
      this.settingsBusy() ||
      !(await this.confirm(
        '停止此设备同步并删除远端当前元数据？本机内容保留。删除标记、冲突版本与历史日志继续保留，其他已同步设备会收到删除。以后恢复同步可能合并或产生冲突。此操作不删除原图，也不是彻底清除历史。'
      ))
    )
      return;
    this.stopSync();
    const signal = this.metadataScope.signal;
    try {
      await this.adminApi.manageSync('delete', crypto.randomUUID(), signal);
      if (signal.aborted) return;
      this.authMessage.set('远端当前记录已标记删除，此设备同步已停止；本机内容、远端历史与删除标记保留。');
    } catch {
      if (!signal.aborted) this.authMessage.set('远端删除尚未确认；此设备已停止同步，本机内容保留。');
    }
  }
  async deleteSyncedDraft() {
    if (await this.confirm('删除同步端草稿？当前本机输入和原图保留，其他设备会收到删除标记。'))
      await this.product?.deleteDraft();
  }
  conflictPreview(record: ProductRecord | null): string {
    if (!record) return '同步端记录暂不可读';
    if (record.deleted) return '已删除';
    if (record.kind === 'draft')
      return serializePrompt(validateSyncPayload('draft', record.payload).state).text || '空草稿';
    if (record.kind === 'provider') {
      const provider = validateSyncPayload('provider', record.payload);
      return `${provider.name} · ${provider.baseUrl} · ${provider.model} · ${provider.mode === 'direct' ? '直连' : '代理'}`;
    }
    return validateSyncPayload('work', record.payload).prompt;
  }
  async resolveSyncConflict(id: string, choice: 'local' | 'remote') {
    await this.product?.resolveConflict(id, choice);
  }
  async selectWorkspace(id: string) {
    if (this.settingsBusy()) return;
    try {
      await this.allowSwitch(id, async () => {
        await this.workspaceSession?.selectLocal(id);
        await this.attachment;
        // 登录以后还没核对完就选了：按选好的这一份接着核对
        await this.reconcileIdentity({ keep: true });
      });
    } catch (error) {
      this.storageMessage.set(error instanceof Error ? error.message : '工作区切换未完成。');
    }
  }
  /** 用户点了「现在换过去」。没换成就说明原因，那条提示还留着。 */
  async switchNow(): Promise<void> {
    try {
      await this.allowSwitch(null, () => this.catchUpSwitches());
      if (this.heldNotice())
        this.notify(
          ['signed-in', 'signed-out'].includes(this.authStatus()) ? '当前操作尚未完成，请稍后切换。' : (
            '账号还没有通过验证，验证以后再换。'
          )
        );
    } catch (error) {
      this.notify(error instanceof Error ? error.message : '工作区切换未完成。');
    }
  }
  /** 开始导出成片：导出的是现在登录的人的。会话只是还没验证成时，还算原来那个人的。 */
  filmStarted(): void {
    const user = this.authUser()?.id ?? null;
    if (user || this.authStatus() === 'signed-out') this.copyUser = user;
  }
  /** 成片导出结束了，不管做没做成。人在别的页面时说一声。途中拦下的换副本等用户来点，登录的是别人就马上换。 */
  async filmEnded(message: string): Promise<void> {
    // 主区收着时登录的是别人，不能让他看到成片的名字
    if (this.view() !== 'film' && !this.identityBlocked()) this.notify(message);
    if (this.view() === 'library') void this.refreshMediaLibrary();
    await this.passToOwner();
  }
  openFeedback() {
    this.detail.set(null);
    this.closeAuth();
    this.feedbackOpen.set(true);
  }
  async copyFeedback(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      this.notify('反馈已复制');
    } catch {
      this.notify('复制失败，请手动复制反馈内容。');
    }
  }
  formatDate(value: string | undefined) {
    return formatTime(value, dateFormat);
  }
  formatDateTime(value: string | undefined) {
    return formatTime(value, dateTimeFormat);
  }
  mediaPreview(work: LocalMediaWorkSummary): string | null {
    return this.mediaPreviewUrls().get(mediaWorkKey(work)) ?? null;
  }
  mediaPreviewLoading(work: LocalMediaWorkSummary): boolean {
    return this.mediaPreviewBusy().has(mediaWorkKey(work));
  }
  mediaTitle(work: LocalMediaWorkSummary): string {
    if (work.kind === 'film') return work.title;
    return work.kind === 'transcript' ? '语音转写' : work.prompt;
  }
  /** 按钮和播放器的名称。同一个工程导出几次标题都一样，要带上时间。 */
  mediaName(work: LocalMediaWorkSummary): string {
    const title = this.mediaTitle(work);
    return work.kind === 'film' ? `${title}，${exportTime(work)} 导出` : title;
  }
  mediaMeta(work: LocalMediaWorkSummary): string {
    if (work.kind === 'transcript') return `${work.characters} 字 · ${work.language}`;
    if (work.kind === 'film')
      return [
        formatDuration(work.durationMs),
        `${work.width}×${work.height}`,
        formatBytes(work.bytes),
        'MP4',
        `${exportTime(work)} 导出`
      ].join(' · ');
    return `${formatBytes(work.bytes)} · ${work.kind === 'audio' ? 'WAV' : 'MP4'}`;
  }
  async previewMedia(work: LocalMediaWorkSummary): Promise<void> {
    if (work.kind === 'image' || work.kind === 'transcript') return;
    if (work.status !== 'saved' || this.mediaPreview(work)) return;
    const store = this.store;
    if (!store) return;
    const key = mediaWorkKey(work);
    this.mediaPreviewBusy.update(current => new Set(current).add(key));
    try {
      const url =
        work.kind === 'film' ? await store.previewFilm(work.id) : await store.previewAsset(work.kind, work.jobId);
      if (this.disposed || store !== this.store) {
        store.release(url);
        return;
      }
      this.mediaPreviewUrls.update(current => new Map(current).set(key, url));
    } catch (error) {
      this.mediaLibraryError.set(error instanceof Error ? error.message : '媒体预览失败，本机文件保留。');
    } finally {
      this.mediaPreviewBusy.update(current => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }
  async downloadMedia(work: LocalMediaWorkSummary): Promise<void> {
    const store = this.store;
    if (!store || work.status !== 'saved') return;
    try {
      if (work.kind === 'transcript') {
        if (!work.result) throw new Error('Transcript 结果不可用。');
        await saveDownload(transcriptDownload(work.result), `transcript-${work.jobId}.txt`);
        return;
      }
      if (work.kind === 'film') {
        await saveDownload(await store.filmBlob(work.id), `film-${work.id}.mp4`);
        return;
      }
      if (work.kind !== 'audio' && work.kind !== 'video') return;
      // 直接取原文件：安装版的 WebView 读不了自己的 blob 地址
      const blob = await store.assetBlob(work.kind, work.jobId);
      await saveDownload(blob, `${work.kind}-${work.jobId}.${work.kind === 'audio' ? 'wav' : 'mp4'}`);
    } catch (error) {
      this.mediaLibraryError.set(error instanceof Error ? error.message : '媒体下载失败，本机文件保留。');
    }
  }
  async deleteMedia(work: LocalMediaWorkSummary): Promise<void> {
    const store = this.store;
    const question =
      work.kind === 'film' ?
        `删除本机 ${exportTime(work)} 导出的成片「${work.title}」？工程和里面的图片、声音都保留，下载过的文件不受影响。`
      : `删除本机${work.kind === 'transcript' ? ' Transcript' : '媒体'}「${work.jobId}」？下载过的文件不受影响。`;
    if (!store || !(await this.confirm(question))) return;
    const key = mediaWorkKey(work);
    const url = this.mediaPreviewUrls().get(key);
    if (url) store.release(url);
    this.mediaPreviewUrls.update(current => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    try {
      if (work.kind === 'transcript') await store.deleteTranscript(work.jobId);
      else if (work.kind === 'film') {
        await store.deleteFilm(work.id);
        this.film()?.forgetFilm(work.id);
      } else if (work.kind === 'audio' || work.kind === 'video') await store.deleteAsset(work.kind, work.jobId);
      await this.refreshMediaLibrary(store, this.epoch);
    } catch (error) {
      this.mediaLibraryError.set(error instanceof Error ? error.message : '媒体删除失败，本机文件保留。');
    }
  }
  /** 只用来标出侧边栏里没有开放的入口。读不到就先不标，媒体页自己会读，读不到会说明。 */
  private async readMediaCatalog(): Promise<void> {
    const catalog = await readMediaCapabilities(this.lifetime.signal).catch(() => null);
    // 等的时候媒体页可能已经读到更新的
    if (catalog && !this.mediaCatalog()) this.mediaCatalog.set(catalog);
  }
  private clearAuthPassword() {
    this.authPassword.set('');
    this.authPasswordVisible.set(false);
  }
  private transitionTemplate(template: PromptTemplate | null, trigger: HTMLElement | null) {
    const blockedAtClose = !template && (this.workspaceSwitching() || this.identityBlocked());
    const detailImage = () => document.querySelector<HTMLImageElement>('.template-panel .media-stage img');
    const coverImage = () => templateCard(trigger)?.querySelector<HTMLImageElement>('.feed-cover img') ?? null;
    const source = template ? coverImage() : detailImage();
    void transitionImage(source, () => {
      if (!template) document.querySelector<HTMLDialogElement>('.template-panel')?.close();
      this.dialogTrigger = template ? trigger : null;
      this.detail.set(template);
      return new Promise(resolve => {
        afterNextRender({ read: () => resolve(template ? detailImage() : coverImage()) }, { injector: this.injector });
      });
    }).then(() => {
      if (template || this.disposed || !trigger || document.querySelector('dialog[open]')) return;
      const blocked = blockedAtClose || this.workspaceSwitching() || this.identityBlocked();
      if (!blocked) templateCard(trigger)?.focus();
      if (blocked || this.localStatus() === 'opening') this.pendingTemplateFocus.set(trigger);
    });
  }
  private backupIdentity(): string | null {
    if (!['signed-in', 'signed-out'].includes(this.authStatus())) return null;
    return `${this.authStatus()}:${this.auth?.config.url ?? ''}:${this.authUser()?.id ?? ''}`;
  }
  private async switchBackupWorkspace(workspace: BackupWorkspace, identity: string) {
    await navigator.locks.request('aiao-local-profile-v1', async () => {
      if (localStorage.getItem('aiao-local-profile-v1') !== this.profileId)
        throw new Error('工作区已变化，请刷新后重试。');
      const metadata = this.registryStore;
      if (!metadata) throw new Error('本机工作区目录尚未就绪。');
      const root = await metadata.rootOf(workspace.id);
      const registry = new WorkspaceRegistry(root, {
        read: () => metadata.read(root),
        write: (payload, revision) => metadata.write(root, payload, revision),
        exclusive: operation => operation()
      });
      const state = await registry.read();
      const profile = state.profiles.find(item => item.id === workspace.id);
      if (!profile || !this.canActivate(profile))
        throw new Error('请先退出当前账号，或登录此工作区绑定的账号后再切换。');
      await this.studio?.flush();
      await this.film()?.leave();
      const { LocalMediaStore } = await import('../local-data/index');
      const target = await LocalMediaStore.open(workspace.id);
      await target.close();
      if (identity !== this.backupIdentity() || !this.canActivate(profile))
        throw new Error('账号已变化，未切换本机工作区，请重试。');
      if (state.selectedId !== workspace.id) await registry.selectProfile(workspace.id, state.generation);
      rememberBackupWorkspace(localStorage, this.profileId, workspace.id, workspace.label, new Date().toISOString());
      rememberBackupSelection(sessionStorage, workspace.id, identity, '已切回所选本机工作区。草稿和作品仍分别保留。');
      await persistNativeProfile(workspace.id);
      localStorage.setItem('aiao-local-profile-v1', workspace.id);
      history.replaceState(null, '', `${paths.providers}#data`);
      location.reload();
    });
  }
  private restoreImageSyncPreference() {
    this.imageSyncEnabled.set(
      this.targetKind() === 'platform' &&
        this.authStatus() === 'signed-in' &&
        this.syncInitialized() &&
        !this.syncPaused() &&
        localStorage.getItem(this.imageSyncKey()) !== null
    );
    if (this.imageSyncEnabled()) void this.resumeImageQueue();
  }
  private remotePreviewWorks(): PublicWorkPayload[] {
    return (
        this.view() === 'library' &&
          this.targetKind() === 'platform' &&
          this.syncInitialized() &&
          this.authUser() &&
          !this.workspaceSwitching() &&
          !this.identityBlocked() &&
          !this.syncPaused()
      ) ?
        this.remoteLibraryPage().works.filter(
          work => this.remoteImageDeleteState(work.jobId, work.sha256) !== 'pending'
        )
      : [];
  }
  private async readRemoteImagePreview(work: PublicWorkPayload, visibleSignal: AbortSignal) {
    const signal = AbortSignal.any([this.imageSyncScope.signal, visibleSignal]);
    const image = await (await this.imageSyncController(signal)).preview(work);
    if (image && !signal.aborted && this.remoteImageDeleteState(work.jobId, work.sha256) === 'complete') {
      const states = new Map(this.imageDeleteStates());
      states.delete(`${work.jobId}:${work.sha256}`);
      this.imageDeleteStates.set(states);
    }
    return image;
  }
  private imageSyncKey(): string {
    return `aiao-media-image-sync-v1:${encodeURIComponent(this.auth?.config.url ?? '')}:${this.authUser()?.id ?? ''}:${this.profileId}`;
  }
  /** 每次传输按当前目标、项目账号和工作区新建控制器，不跨目标复用；作用域中止时在途请求一并取消。 */
  private async imageDeleteController(signal: AbortSignal): Promise<ImageDeleteController> {
    const { store, access, workspaceId } = await this.imageTransferAccess(signal);
    const { ImageDeleteController } = await import('../local-data/image-delete');
    signal.throwIfAborted();
    return new ImageDeleteController(store, access, workspaceId, this.adminApi.send, signal);
  }
  private async imageSyncController(signal = this.imageSyncScope.signal): Promise<ImageSyncController> {
    const { store, access, workspaceId } = await this.imageTransferAccess(signal);
    const { ImageSyncController } = await import('../local-data/image-sync');
    signal.throwIfAborted();
    return new ImageSyncController(store, access, workspaceId, this.adminApi.send, signal);
  }
  /** 请求因为没有权限被拒，可能只是这一项，也可能账号已经不能用：再问一次账号服务和同步服务，账号不能用就断开实时连接。 */
  private async checkAccount(): Promise<void> {
    await this.auth?.authorizeProduct().catch(() => undefined);
    await this.product?.checkAccount();
  }
  private async imageTransferAccess(signal: AbortSignal) {
    const store = this.requireStore(),
      profile = this.currentProfile(),
      access = await this.auth?.authorizeProduct().catch(() => {
        signal.throwIfAborted();
        throw new ImageTransferError(401, '请先验证平台账号，再重试图片队列。');
      });
    // 授权期间换了目标、账号或工作区：这次授权属于旧目标，不能和新的工作区拼在一起。
    signal.throwIfAborted();
    if (
      !profile?.binding?.initialized ||
      !profile.binding.remoteWorkspaceId ||
      !access ||
      profile.account?.userId !== access.userId ||
      profile.account.projectOrigin !== access.config.url ||
      this.targetKind() !== 'platform'
    )
      throw new ImageTransferError(401, '请先登录平台账号并开启工作区同步。');
    return { store, access, workspaceId: profile.binding.remoteWorkspaceId };
  }
  private resetSyncScope() {
    this.metadataScope.abort();
    this.metadataScope = new AbortController();
    this.remoteQuota.set('');
    this.resetImageSync();
  }
  private resetImageSync() {
    this.cancelImageDelete();
    this.imageDeleteStates.set(new Map());
    this.imageDeleteMessage.set('');
    this.removedImageSources.clear();
    this.stopImageTransfers();
  }
  private stopImageTransfers() {
    this.remoteImages.reset();
    this.remotePreviewGeneration.update(value => value + 1);
    this.clearImageSyncSelection();
    if (this.imageQueueTimer) clearTimeout(this.imageQueueTimer);
    this.imageQueueTimer = null;
    this.imageQueueRun = null;
    this.imageQueueRequested = false;
    this.imageSyncProgress.set('');
    this.imageSyncFileProgress.set(null);
    this.imageSyncScope.abort(new Error('同步目标、账号或工作区已变化，旧的图片传输已停止；本机原图保留。'));
    this.imageSyncScope = new AbortController();
    this.imageSyncBusy.set(false);
    this.imageUploads.set(0);
    this.imageDownloads.set(new Map());
  }
  private async excludeRemovedImages(records: ProductRecord[], blocked: Set<string>): Promise<boolean> {
    const sourceIds = new Set(
      records
        .filter(record => record.kind === 'work' && record.deleted && !blocked.has(record.id))
        .map(record => record.sourceId)
        .filter(sourceId => !this.removedImageSources.has(sourceId))
    );
    if (!sourceIds.size) return false;
    this.stopImageTransfers();
    const signal = this.imageSyncScope.signal;
    await (await this.imageUploadQueue(signal)).removeSources(sourceIds);
    signal.throwIfAborted();
    for (const sourceId of sourceIds) this.removedImageSources.add(sourceId);
    return true;
  }
  private setImageDownloadState(work: PublicWorkPayload, state: ImageDownloadState) {
    this.imageDownloads.update(current => new Map(current).set(`${work.jobId}:${work.sha256}`, state));
  }
  private currentImageSync(signal: AbortSignal): boolean {
    return !this.disposed && signal === this.imageSyncScope.signal && !signal.aborted;
  }
  private imageSyncDestination(): { account: string; workspaceId: string } {
    const profile = this.currentProfile();
    if (!profile?.account || !profile.binding?.initialized || !profile.binding.remoteWorkspaceId)
      throw new Error('请先登录平台账号并开启工作区同步。');
    const user = this.authUser();
    return {
      account: user?.id === profile.account.userId && user.email ? user.email : profile.account.userId,
      workspaceId: profile.binding.remoteWorkspaceId
    };
  }
  private clearImageSyncSelection(): void {
    this.imageSelectionScope?.abort(new Error('图片范围确认已取消。'));
    this.imageSelectionScope = null;
    this.imageSyncSelection.set(null);
    this.imageSyncSelectionTarget.set(null);
    this.imageSyncSelectionLoading.set(false);
    this.imageSyncSelectionProgress.set('');
    this.imageSyncChoice.set(null);
    this.imageSyncSelectionPage.set(0);
  }
  private async imageUploadQueue(signal: AbortSignal): Promise<ImageUploadQueue> {
    const profile = this.currentProfile();
    if (!profile?.account || !profile.binding?.remoteWorkspaceId || !profile.binding.initialized)
      throw new Error('请先登录平台账号并开启工作区同步。');
    const { ImageUploadQueue } = await import('../local-data/image-upload-queue');
    return ImageUploadQueue.open(
      this.requireStore(),
      {
        origin: profile.account.projectOrigin,
        userId: profile.account.userId,
        workspaceId: profile.binding.remoteWorkspaceId,
        profileId: this.profileId
      },
      signal
    );
  }
  private async resumeImageQueue(): Promise<void> {
    if (!this.imageSyncEnabled() || this.targetKind() !== 'platform') return;
    const signal = this.imageSyncScope.signal;
    this.imageQueueRequested = true;
    if (this.imageQueueRun?.signal === signal) return this.imageQueueRun.promise;
    const promise = this.runImageQueue(signal);
    this.imageQueueRun = { signal, promise };
    return promise;
  }
  private async runImageQueue(signal: AbortSignal): Promise<void> {
    this.imageUploads.update(count => count + 1);
    if (this.imageQueueTimer) clearTimeout(this.imageQueueTimer);
    this.imageQueueTimer = null;
    try {
      const queue = await this.imageUploadQueue(signal);
      let summary: ImageQueueSummary;
      do {
        this.imageQueueRequested = false;
        summary = await queue.run(
          async (sourceId, identity, progress) =>
            (await this.imageSyncController(signal)).upload(sourceId, identity, progress),
          (state, file) => this.showImageQueue(state, signal, file)
        );
      } while (this.currentImageSync(signal) && this.imageQueueRequested);
      if (!this.currentImageSync(signal) || summary.paused || summary.nextAttemptAt === null) return;
      this.imageQueueTimer = setTimeout(
        () => {
          if (this.currentImageSync(signal)) void this.resumeImageQueue();
        },
        Math.max(0, summary.nextAttemptAt - Date.now())
      );
    } catch (error) {
      if (this.currentImageSync(signal))
        this.imageSyncMessage.set(error instanceof Error ? error.message : '图片队列未完成，本机原图保留。');
    } finally {
      if (this.currentImageSync(signal)) {
        this.imageSyncFileProgress.set(null);
        this.imageUploads.update(count => count - 1);
        this.imageQueueRun = null;
      }
    }
  }
  private showImageQueue(
    summary: ImageQueueSummary,
    signal: AbortSignal,
    file: ImageQueueFileProgress | null = null
  ): void {
    if (!this.currentImageSync(signal)) return;
    this.imageSyncFileProgress.set(file);
    this.imageSyncProgress.set(
      `已选 ${summary.selected} 张，共 ${summary.bytes} 字节；已确认 ${summary.confirmedBytes} 字节；` +
        `成功 ${summary.succeeded}，待传 ${summary.pending}，失败 ${summary.failed}。` +
        (summary.lastSuccessAt === null ? '' : ` 最近成功：${new Date(summary.lastSuccessAt).toLocaleString()}。`)
    );
    const reasons: string[] = [];
    if (summary.remoteRemoved)
      reasons.push(`有 ${summary.remoteRemoved} 张图片的远端原图版本已删除，或作品已从同步图库移除。本机原图保留。`);
    if (summary.sourceFailures)
      reasons.push(`有 ${summary.sourceFailures} 张本机原图无法读取或与入队时不一致，请恢复所选原图后重试。`);
    if (summary.paused) {
      const reason =
        summary.pauseReason ?
          {
            'read-only': '平台处于只读状态',
            'file-limit': '原图超过存储服务的单文件限制',
            authorization: '账号或存储权限受限',
            quota: '远端存储空间不足'
          }[summary.pauseReason]
        : '授权或容量受限';
      reasons.push(`${reason}，图片队列已暂停。本机原图保留，限制解除后请点击“重试图片队列”。`);
    }
    if (reasons.length) {
      this.imageSyncMessage.set(reasons.join(' '));
      return;
    }
    this.imageSyncMessage.set(
      summary.failed || summary.pending ?
        `图片队列：成功 ${summary.succeeded}，待传 ${summary.pending}，失败 ${summary.failed}。`
      : `已同步 ${summary.succeeded} 张原图。`
    );
  }
  private async syncSavedImage(task: ImageLocalTask) {
    if (
      !this.imageSyncEnabled() ||
      this.targetKind() !== 'platform' ||
      task.status !== 'completed' ||
      this.removedImageSources.has(task.id)
    )
      return;
    const signal = this.imageSyncScope.signal;
    this.imageUploads.update(count => count + 1);
    try {
      await (await this.imageUploadQueue(signal)).enqueue(task.id, 'future');
      await this.resumeImageQueue();
    } catch (error) {
      if (this.currentImageSync(signal))
        this.imageSyncMessage.set(error instanceof Error ? error.message : '新作品入队失败，本机原图保留。');
    } finally {
      if (this.currentImageSync(signal)) this.imageUploads.update(count => count - 1);
    }
  }
  private releaseLibraryPreviews() {
    for (const work of this.libraryPage().works) this.library?.setVisible(work.jobId, false);
    this.releaseMediaPreviews();
  }
  private releaseMediaPreviews() {
    const store = this.store;
    for (const url of this.mediaPreviewUrls().values()) store?.release(url);
    this.mediaPreviewUrls.set(new Map());
    this.mediaPreviewBusy.set(new Set());
  }
  private async refreshMediaLibrary(store = this.store, epoch = this.epoch): Promise<void> {
    if (!store) return;
    const refresh = ++this.mediaRefresh;
    this.mediaLibraryBusy.set(true);
    this.mediaLibraryError.set('');
    try {
      const media = await store.listMedia();
      // 成片的标识不带时间，读出来时已经是新的在前
      const films = media.filter(work => work.kind === 'film');
      const others = media
        .filter(work => work.kind !== 'image' && work.kind !== 'film')
        .sort((left, right) => mediaWorkId(right).localeCompare(mediaWorkId(left)));
      const works = [...films, ...others];
      if (this.disposed || store !== this.store || epoch !== this.epoch || refresh !== this.mediaRefresh) return;
      this.mediaWorks.set(works);
      this.mediaLibraryReady.set(true);
    } catch (error) {
      if (this.disposed || store !== this.store || epoch !== this.epoch || refresh !== this.mediaRefresh) return;
      this.mediaLibraryError.set(error instanceof Error ? error.message : '已保存媒体暂时无法读取。');
      this.mediaLibraryReady.set(true);
    } finally {
      if (!this.disposed && store === this.store && epoch === this.epoch && refresh === this.mediaRefresh)
        this.mediaLibraryBusy.set(false);
    }
  }
  private startElapsed(started = Date.now()) {
    this.stopElapsed();
    this.elapsedSeconds.set(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    this.elapsedTimer = setInterval(() => this.elapsedSeconds.set(Math.floor((Date.now() - started) / 1000)), 1000);
  }
  private stopElapsed() {
    clearInterval(this.elapsedTimer);
    this.elapsedTimer = undefined;
  }
  /**
   * The stacked narrow layout puts the result below the form, so progress and outcomes are scrolled into view.
   * 提交以后已经在表单里准备下一次的，不把页面从手底下滚走。
   */
  private revealResult() {
    if (this.preparingNext) return;
    afterNextRender(
      () => {
        const panel = document.querySelector<HTMLElement>('.result-panel'),
          composer = document.querySelector<HTMLElement>('.composer');
        if (!panel || !composer || panel.offsetTop <= composer.offsetTop) return;
        const top = panel.getBoundingClientRect().top;
        if (top >= 0 && top < innerHeight * 0.4) return;
        panel.scrollIntoView({
          behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
          block: 'start'
        });
      },
      { injector: this.injector }
    );
  }
  private async showWork(work: Work) {
    const store = this.store,
      epoch = this.epoch;
    this.releaseViewerImage?.();
    this.releaseViewerImage = undefined;
    this.viewerMessage.set('');
    this.deleteError.set('');
    this.viewerOriginal.set(false);
    const page = this.libraryPage(),
      index = page.works.findIndex(entry => entry.jobId === work.jobId);
    if (index >= 0) this.viewerPosition.set((page.page - 1) * 24 + index + 1);
    this.viewer.set({ work, image: null, failed: false });
    if (!store) return;
    void this.fetchWorkInfo(work, false);
    try {
      const image = await store.previewImage(work.jobId);
      if (epoch !== this.epoch || this.viewer()?.work !== work) {
        store.release(image.url);
        return;
      }
      this.releaseViewerImage = () => store.release(image.url);
      this.viewer.set({ work, image, failed: false });
    } catch {
      if (epoch === this.epoch && this.viewer()?.work === work) this.viewer.set({ work, image: null, failed: true });
    }
  }
  private async fetchWorkInfo(work: Work, report: boolean) {
    if (work.info || !this.store) return;
    const epoch = this.epoch;
    try {
      const info = await this.store.imageInfo(work.jobId);
      if (epoch === this.epoch)
        this.libraryPage.update(page => ({
          ...page,
          works: page.works.map(current => (this.sameWorkFile(current, work) ? { ...current, info } : current))
        }));
    } catch {
      if (report && epoch === this.epoch && this.libraryPage().works.some(current => this.sameWorkFile(current, work)))
        this.notify('本机无可读取的原图，无法核验文件信息。');
    }
  }
  private syncPauseKey() {
    return syncPauseKey(this.auth?.config.url ?? '', this.authUser()?.id ?? '', this.profileId);
  }
  /** 去统一登录会离开这个页面：存好草稿，记下回来的地方；有存不下来的内容先问。 */
  private async readyToLeave(): Promise<boolean> {
    await Promise.all([this.studio?.flush(), this.optionsSaving]);
    await this.film()?.flush();
    const text = this.mediaText();
    const quickText = this.quickText();
    const kept = keepReturnPage({
      path: location.pathname,
      hash: location.hash,
      text,
      quickText,
      account: this.lastAccount
    });
    const lost = [
      this.referenceImage() && '选好的参考图',
      this.mediaAudio() && '上传的音频',
      (['dirty', 'saving', 'failed', 'conflict'].includes(this.draftStatus()) || (!this.studio && this.dirtyInput)) &&
        '没有保存成功的生图草稿',
      this.film()?.unsaved() && '没有保存成功的成片工程',
      this.film()?.exporting() && '正在导出的成片',
      !kept && text && '媒体页里的文字',
      !kept && quickText && '首页写的文字'
    ].filter(Boolean);
    if (!lost.length) return true;
    if (await this.confirm(`前往统一登录会离开这个页面，${lost.join('、')}不会保留。仍要前往吗？`)) return true;
    takeReturnPage();
    return false;
  }
  private async completePlatformLogin(callback: URL) {
    this.authOpen.set(true);
    this.authBusy.set(true);
    try {
      if (!this.auth) throw new Error('请先在设置中连接平台账号。');
      await this.auth.completePlatformLogin(callback);
    } catch (error) {
      this.authMessage.set(error instanceof Error ? error.message : '统一登录失败，请重试。');
    } finally {
      this.authBusy.set(false);
    }
  }
  private configureTarget(target: SyncTarget, restore = true) {
    this.unsubscribeAuth?.();
    this.auth?.dispose();
    this.auth = null;
    this.product?.pause();
    this.resetSyncScope();
    ++this.identityVersion;
    this.identitySelection = null;
    ++this.creditVersion;
    this.creditAccount.set(null);
    this.authStatus.set('signed-out');
    this.authUser.set(null);
    this.relayAccount.set(null);
    this.authRefusal.set('');
    this.clearIdentityFailure();
    clearTimeout(this.accountRetry);
    this.accountRetry = undefined;
    this.accountRetries.set(0);
    this.authConfigured.set(target.config !== null);
    this.usesPlatformSso.set(target.config?.mode === 'platform-sso');
    this.targetKind.set(target.kind);
    this.imageSyncEnabled.set(false);
    this.imageSyncMessage.set('');
    this.imageSyncProgress.set('');
    this.syncReady.set(false);
    if (!target.config) return;
    this.auth = new SupabaseAuthClient(target.config);
    this.unsubscribeAuth = this.auth.subscribe(state => {
      // 令牌轮换会以同一账号重新发布 signed-in，不打断传输；退出或换账号才让旧传输失效。
      if (state.status !== 'signed-in' || state.user?.id !== this.authUser()?.id) {
        this.resetSyncScope();
        this.imageSyncEnabled.set(false);
        this.creditAccount.set(null);
      }
      this.syncReady.set(false);
      if (state.user?.id !== this.relayAccount()) {
        this.relayAccount.set(null);
        this.reviewLock();
      }
      this.clearIdentityFailure();
      if (state.user) this.enterAccount(state.user.id);
      this.authUser.set(state.user);
      this.authStatus.set(state.status);
      this.authRefusal.set(state.refused ? state.message : '');
      if (state.refused || state.status === 'signed-out') this.accountRetries.set(0);
      void this.refreshCredits();
      this.authMessage.set(state.message);
      this.product?.pause();
      this.identitySelection = null;
      this.identitySettling.set(state.status === 'signed-in');
      this.refreshProfiles();
      void this.reconcileIdentity();
      this.retryAccount();
    });
    if (restore) void this.restoreAuth();
  }
  /** 没登录时写的、自己重新登录的都留着。 */
  private enterAccount(account: string): void {
    if (this.lastAccount && this.lastAccount !== account) this.leaveAccount();
    this.lastAccount = account;
    this.copyUser ??= account;
  }
  /** 换了个人登录，上一个人没提交的文字、他的旧副本说明都不给看。 */
  private leaveAccount(): void {
    this.mediaText.set('');
    this.quickText.set('');
    this.dropLeftNotice();
  }
  private dropLeftNotice(): void {
    this.leftCopy = null;
    if (Object.values(leftNotices).includes(this.storageMessage())) this.storageMessage.set('');
  }
  private acceptCatalog(entries: CatalogEntry[]): void {
    // 读到之后「重试」按钮会消失；焦点还在它上面时交给标题，键盘和读屏用户不会掉回页首。
    const retrying = document.activeElement?.id === 'catalog-retry';
    this.catalog.set(entries);
    this.catalogState.set('online');
    this.resolveDraftTemplate();
    if (retrying) afterNextRender(() => document.getElementById('feed-title')?.focus(), { injector: this.injector });
    try {
      saveCachedCatalog(localStorage, entries);
    } catch {
      // 空间不足或存储被禁用：线上目录已经显示，本机上次的那一份还在。
    }
  }
  /** 换掉当前输入会不会丢东西：空的、或者套用以后没动过的模板不会。 */
  private promptEdited(): boolean {
    const { document, fields, values } = this.promptState();
    const nodes = (document.content ?? []).flatMap(paragraph => paragraph.content ?? []);
    // 只看正文里还在的参数：全部删掉以后，参数的值还留在状态里
    const used = new Set(nodes.map(node => node.attrs?.fieldId));
    if (fields.some(field => used.has(field.id) && values[field.id] !== field.defaultValue)) return true;
    if (!nodes.some(node => (node.attrs ? values[node.attrs.fieldId] : node.text)?.trim())) return false;
    const template = this.selected();
    return !template || this.serialized().text !== serializePrompt(templateState(template)).text;
  }
  /** 从作品里还能找回正在写的文字。带参数的不算：作品里只有展开后的文字。 */
  private promptInWorks(): boolean {
    const { text } = this.serialized();
    return (
      !this.promptState().fields.length && this.works().some(work => work.status === 'saved' && work.prompt === text)
    );
  }
  private useTemplate(template: PromptTemplate | null): void {
    this.draftTemplateId = template?.id ?? null;
    this.selected.set(template);
  }
  /** 草稿和目录谁先读到都可以；目录里没有这个模板时不显示来源，草稿照常使用。 */
  private resolveDraftTemplate(): void {
    this.selected.set(this.templates().find(template => template.id === this.draftTemplateId) ?? null);
  }
  private async confirm(message: string): Promise<boolean> {
    return (await this.ask(message)) === true;
  }
  /** 只换掉正在写的内容：窗口开着时任务完成了也照做。 */
  private async confirmReplacing(message: string): Promise<boolean> {
    return (await this.ask(message, this.editingBlocked)) === true;
  }
  /**
   * 只有用户真的答了才是 true 或 false；窗口没能打开、回答时状态已经变了都是 null。
   * `busy` 是不能做这件事的情形，回答时和问的时候不一样就不做。
   */
  private async ask(
    message: string,
    busy: () => boolean = () => this.taskBusy() || this.editingBlocked()
  ): Promise<boolean | null> {
    if (this.confirmationPending || this.disposed) return null;
    const profileId = this.profileId,
      identity = this.backupIdentity(),
      epoch = this.epoch,
      target = this.targetKind(),
      blocked = busy(),
      checking = this.workspaceChecking();
    this.confirmationPending = true;
    try {
      const accepted = await confirmAction(message);
      if (this.disposed) return null;
      if (
        profileId !== this.profileId ||
        identity !== this.backupIdentity() ||
        epoch !== this.epoch ||
        target !== this.targetKind() ||
        blocked !== busy() ||
        // 问之前就在核对、现在核对完了，还是同一份：不算变化
        (!blocked && !checking && this.workspaceChecking())
      ) {
        if (accepted) this.notify('当前状态已变化，请重新确认。');
        return null;
      }
      return accepted;
    } catch {
      if (!this.disposed) this.notify('确认窗口未能打开，请重试；当前操作未执行。');
      return null;
    } finally {
      this.confirmationPending = false;
    }
  }
  /** 现在不能换掉正在写的内容时说明原因。 */
  private keepsPrompt(): boolean {
    if (this.workspaceSwitching()) this.notify('正在切换本机工作区，请稍后再试。');
    else if (this.editingBlocked()) this.notify('本机数据正在更新，请稍后再试。');
    // 存着的草稿读出来以前，看不出会不会盖掉它
    else if (this.localStatus() === 'opening') this.notify('正在读取本机草稿，请稍后再试。');
    else return false;
    return true;
  }
  /** 草稿现在不能换掉时说明原因。有冲突也不行：换了以后再选「载入另一标签页的草稿」，刚带来的就没了。 */
  private keepsDraft(): boolean {
    if (this.keepsPrompt()) return true;
    if (this.draftStatus() !== 'conflict') return false;
    this.notify('另一个标签页也改了草稿，请先到创作页选择保留哪一份。');
    return true;
  }
  private notify(text: string) {
    this.toast.set(text);
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toast.set(''), 3500);
  }
  private async openLocal() {
    try {
      if (!navigator.locks) throw new Error('Web Locks unavailable');
      this.profileId = await navigator.locks.request('aiao-local-profile-v1', async () => {
        const key = 'aiao-local-profile-v1';
        const existing = localStorage.getItem(key);
        if (existing && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(existing))
          throw new Error('Invalid local profile');
        const id = await initialProfile(existing ?? crypto.randomUUID());
        localStorage.setItem(key, id);
        return id;
      });
      const [{ LocalMediaStore }, { WorkspaceRegistryStore }] = await Promise.all([
        import('../local-data/index'),
        import('../local-data/workspace-registry-store')
      ]);
      this.registryStore = await WorkspaceRegistryStore.open();
      const metadata = this.registryStore;
      this.rootId = await metadata.rootOf(this.profileId);
      const rootId = this.rootId;
      this.registry = new WorkspaceRegistry(rootId, {
        read: () => metadata.read(rootId),
        write: (payload, revision) => metadata.write(rootId, payload, revision),
        exclusive: operation =>
          navigator.locks.request('aiao-local-profile-v1', async () => {
            await this.assertRoot();
            return operation();
          }),
        // 先看能不能离开，再记下换到哪一份：记了又不换，下次打开就是另一份
        beforeSelect: id => {
          if (id !== this.profileId) this.requireSwitchable(id);
        }
      });
      this.registryState = await this.registry.read();
      const selected = this.registryState.profiles.find(profile => profile.id === this.registryState?.selectedId);
      if (!selected) throw new Error('当前工作区未注册。');
      const store = await LocalMediaStore.open(selected.id);
      if (this.disposed) {
        await store.close();
        return;
      }
      this.attachWorkspace(store, selected, true);
      await this.attachment;
      this.workspaceSession = new WorkspaceSession(selected.id, this.registry, {
        checkpoint: () => this.checkpoint(),
        pause: () => this.product?.pause(),
        open: id => LocalMediaStore.open(id),
        discard: store => store.close(),
        activate: (store, profile) => this.attachWorkspace(store, profile),
        selected: state => this.acceptRegistry(state),
        transition: active => {
          this.transitionCount += active ? 1 : -1;
          this.workspaceChecking.set(this.transitionCount > 0);
          if (!this.transitionCount && this.workspaceSwitching()) void this.showWorkspace();
        },
        leave: id => this.leaveWorkspace(id),
        canActivate: profile => this.canActivate(profile)
      });
      {
        const api = this.adminApi;
        this.product = new ProductWorkspaceController(this.registry, this.workspaceSession, api, {
          profile: () => this.currentProfile(),
          registry: state => {
            this.registryState = state;
            this.refreshProfiles();
          },
          ready: () => this.attachment,
          checkpoint: () => this.checkpoint(),
          busy: () => this.sending() || this.dataBusy() || this.modelBusy() || this.workspaceChecking(),
          counts: async () => {
            await this.checkpoint();
            const snapshot = await collectProductSnapshot(this.requireStore(), []);
            return {
              drafts: snapshot.entries.filter(entry => entry.kind === 'draft').length,
              providers: snapshot.entries.filter(entry => entry.kind === 'provider').length,
              works: snapshot.entries.filter(entry => entry.kind === 'work').length
            };
          },
          snapshot: records => collectProductSnapshot(this.requireStore(), records),
          project: async (records, blocked, versions, force) => {
            const store = this.requireStore();
            const removed = await this.excludeRemovedImages(records, blocked);
            await applyProductProjection(store, records, blocked, versions, force);
            if (store === this.store) {
              await this.readSettings();
              if (removed) this.restoreImageSyncPreference();
            }
          },
          reports: async workspaceId => {
            const tasks = this.history();
            return Promise.all(
              tasks
                .filter(
                  task =>
                    task.channel !== 'platform' &&
                    ['processing', 'completed', 'failed', 'needs_review'].includes(task.status)
                )
                .map(async task => ({
                  id: await productRecordId(workspaceId, 'work', task.id),
                  taskId: task.id,
                  workspaceId,
                  model: task.request.modelId,
                  providerId: task.request.providerInstanceId,
                  channel: task.channel === 'proxy' ? ('proxy' as const) : ('direct' as const),
                  status: task.status as 'processing' | 'completed' | 'failed' | 'needs_review',
                  startedAt: task.createdAt,
                  source: 'application' as const,
                  requestCount: task.status === 'completed' ? 1 : null,
                  providerUnits: null,
                  verifiedCost: null,
                  currency: null
                }))
            );
          }
        });
        this.subscriptions.add(
          this.product.state$.subscribe(state => {
            this.sync.set(state);
            if (state.status === 'synced') this.lastSyncedAt.set(new Date().toLocaleString());
          })
        );
        this.product.selection();
      }
      await this.acceptRegistry(this.registryState);
      try {
        this.backupWorkspaceHistory.set(readBackupWorkspaces(localStorage));
        const selection = readBackupSelection(sessionStorage);
        if (selection?.profileId === this.profileId) this.dataMessage.set(selection.message);
      } catch (error) {
        this.dataMessage.set(error instanceof Error ? error.message : '本机恢复记录不可读，现有工作区仍可使用。');
      }
      this.subscriptions.add(
        metadata.watch(rootId).subscribe({
          next: payload => {
            if (!payload || this.disposed) return;
            void this.refreshRegistry().catch(error =>
              this.notFollowed(error, '本机工作区目录读取失败，当前副本保留。')
            );
          },
          error: () => this.storageMessage.set('本机工作区目录读取失败，当前副本保留。')
        })
      );
      await this.reconcileIdentity();
      this.localStatus.set('ready');
    } catch (error) {
      this.localStatus.set('unavailable');
      this.storageMessage.set(
        (error as { code?: string })?.code === 'incompatible' ?
          '本机数据版本与此应用不兼容，请更新应用后重试；原数据未更改。'
        : '无法打开本机数据。请使用支持持久存储的现代浏览器，允许站点存储后刷新；原数据未清除。'
      );
    }
  }
  private attachWorkspace(store: LocalMediaStore, profile: WorkspaceProfile, initial = false): void {
    this.imageOptions.forget();
    // 换掉了哪几项说的是上一份；目录没读到的提示还用得上
    if (this.models().length) this.modelMessage.set('');
    this.referenceMessage.set('');
    const old = this.store;
    ++this.epoch;
    this.resetSyncScope();
    this.workspaceSubscriptions.unsubscribe();
    this.workspaceSubscriptions = new Subscription();
    this.workMetadata = undefined;
    this.studio?.close();
    this.library?.close();
    this.revokeResult();
    if (this.registryState)
      this.registryState = {
        ...this.registryState,
        selectedId: profile.id,
        profiles: [...this.registryState.profiles.filter(item => item.id !== profile.id), profile]
      };
    this.releaseMediaPreviews();
    this.mediaWorks.set([]);
    this.mediaLibraryReady.set(false);
    this.mediaLibraryError.set('');
    this.store = store;
    this.mediaStore.set(store);
    store.activateDevTools();
    this.profileId = profile.id;
    this.currentProfileId.set(profile.id);
    // 换好了，不用再等
    this.switchHeld.set(false);
    this.rootChanged = false;
    this.copyUser = this.authUser()?.id ?? null;
    this.refreshProfiles();
    this.closeViewer();
    this.history.set([]);
    this.works.set([]);
    this.localWorksKnown.set(false);
    this.localWorksError.set('');
    this.libraryPage.set(emptyLibrary());
    this.libraryFilters = {};
    this.librarySearch.set('');
    this.libraryModel.set('');
    this.libraryFrom.set('');
    this.libraryTo.set('');
    this.libraryFilterError.set('');
    this.filtersApplied.set(false);
    this.syncedWorks.set([]);
    this.job.set(null);
    this.saved.set(false);
    this.uncertain.set(false);
    this.error.set('');
    if (!initial) {
      this.promptInput()?.forgetFocus();
      this.dirtyInput = false;
      this.promptState.set(plainPrompt(''));
      this.useTemplate(null);
    }
    this.localStatus.set('opening');
    const epoch = this.epoch;
    this.attachment = (async () => {
      await this.readSettings();
      await this.readTasks();
      if (epoch !== this.epoch) return;
      this.studio = new StudioDraftSession(
        store,
        state => {
          if (epoch !== this.epoch) return;
          this.promptState.set(state);
          this.imageOptions.restoreRatio(state.aspectRatio ?? null);
          this.draftTemplateId = state.templateId ?? null;
          this.resolveDraftTemplate();
          this.selectedVersion.set(state.templateVersion ?? 1);
        },
        status => {
          if (epoch === this.epoch) {
            this.draftStatus.set(status);
            if (status === 'saved') this.product?.captureSoon();
          }
        }
      );
      if (this.dirtyInput) this.studio.edit(this.draftState());
      await this.studio.start();
      if (epoch !== this.epoch) return;
      this.library = new WorkLibrarySession(
        store,
        page => {
          if (epoch === this.epoch) {
            this.acceptLibraryPage(page);
          }
        },
        () => {
          if (epoch === this.epoch) this.notify('本机作品暂时无法读取，请重试查询。');
        }
      );
      this.library.start();
      this.watchWorks(store);
      void this.refreshMediaLibrary(store, epoch);
      this.watchPreferences(store);
      this.workspaceSubscriptions.add(
        store.syncedWorks$().subscribe({
          next: works => {
            if (epoch === this.epoch) this.syncedWorks.set(works);
          },
          error: () => {
            if (epoch === this.epoch) this.storageMessage.set('同步作品信息暂不可读。');
          }
        })
      );
      if (!initial) this.localStatus.set('ready');
      this.product?.selection();
    })();
    if (old && old !== store) void old.close();
  }
  private requireStore(): LocalMediaStore {
    if (!this.store) throw new Error('本机工作区尚未就绪。');
    return this.store;
  }
  private currentProfile(): WorkspaceProfile | null {
    return this.registryState?.profiles.find(profile => profile.id === this.profileId) ?? null;
  }
  private canActivate(profile: WorkspaceProfile): boolean {
    if (!profile.account || profile.id === this.profileId || this.authStatus() === 'signed-out') return true;
    return (
      this.authStatus() === 'signed-in' &&
      profile.account.userId === this.authUser()?.id &&
      profile.account.projectOrigin === this.auth?.config.url
    );
  }
  private async checkpoint(): Promise<void> {
    await this.attachment;
    if (this.sending() || this.dataBusy() || this.modelBusy()) throw new Error('当前操作尚未完成，请稍后切换。');
    await this.studio?.checkpoint();
    await this.film()?.checkpoint();
    await this.optionsSaving;
  }
  /** 要换成另一份副本：收起页面，把刚写的存回现在这份。存不进去就抛错，留在现在这份。 */
  private async leaveWorkspace(to: string): Promise<void> {
    // 现在不能换的话，页面也不用收起来
    this.requireSwitchable(to);
    this.promptInput()?.finishTyping();
    // 查看器在主区外面，不关掉还能从里面改输入
    this.closeViewer();
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.id.startsWith('template-card-'))
      this.pendingTemplateFocus.set(focused);
    this.workspaceSwitching.set(true);
    // 立刻画出来，等到下一帧的话这中间还能打字
    this.application.tick();
    await this.studio?.checkpoint();
    await this.film()?.leave();
    await this.optionsSaving;
  }
  /** 换好了，或者没换成：新的那份读完草稿再让人写，不然刚打的几个字会盖掉存着的草稿。 */
  private async showWorkspace(): Promise<void> {
    // 没读成的原因由等它的核对去说明
    await this.attachment?.catch(() => undefined);
    if (!this.transitionCount) this.workspaceSwitching.set(false);
  }
  /** 自动保存要等一会儿才写，关库前先把最后的输入写完。 */
  private async closeStore(): Promise<void> {
    const { studio, store } = this;
    await Promise.all([studio?.flush(), this.film()?.flush(), this.optionsSaving]);
    studio?.close();
    await store?.close();
  }
  private async assertRoot(): Promise<void> {
    const selected = localStorage.getItem('aiao-local-profile-v1');
    if (!selected || (await this.registryStore?.rootOf(selected)) !== this.rootId)
      throw new Error('另一窗口已切换工作区组，请保存输入后刷新。');
  }
  private async acceptRegistry(state: WorkspaceRegistryState): Promise<void> {
    this.registryState = state;
    await navigator.locks.request('aiao-local-profile-v1', async () => {
      await this.assertRoot();
      if (state.selectedId === this.profileId) {
        await persistNativeProfile(this.profileId);
        localStorage.setItem('aiao-local-profile-v1', this.profileId);
      }
    });
    this.refreshProfiles();
    this.product?.selection();
  }
  private refreshProfiles(): void {
    this.settleSwitch();
    const account = this.currentProfile()?.account;
    const others =
      !!account && (account.userId !== this.authUser()?.id || account.projectOrigin !== this.auth?.config.url);
    // 没归属的副本谁都能打开；要换走却被导出拦下时，不能让后登录的人看着上一个人的内容等
    const handedOver = this.switchHeld() && this.copyUser !== null && this.copyUser !== this.authUser()?.id;
    this.identityBlocked.set(this.authStatus() === 'signed-in' && (others || handedOver));
    // 大图在主区外面，主区收起来挡不住它
    if (this.identityBlocked()) this.closeViewer();
    this.syncInitialized.set(!!this.currentProfile()?.binding?.initialized);
    this.availableProfiles.set(this.registryState?.profiles.filter(profile => this.canActivate(profile)) ?? []);
    const user = this.authUser(),
      config = this.auth?.config;
    this.previousCopies.set(
      user && config?.mode === 'platform-sso' && config.previousDataOrigin ?
        this.copiesOf(user.id, config.url, config.previousDataOrigin)
      : []
    );
    // 说的那一份已经接入了，可能是另一个窗口接的；会话失效时看不出来，先留着
    if (user && this.leftCopy && !this.previousCopies().some(copy => copy.id === this.leftCopy)) this.dropLeftNotice();
  }
  private async refreshRegistry(): Promise<void> {
    if (!this.registry) return;
    const state = await this.registry.read();
    this.registryState = state;
    this.refreshProfiles();
    if (state.selectedId !== this.profileId && !this.transitionCount && !this.sending() && !this.dataBusy()) {
      await this.workspaceSession?.follow();
      await this.attachment;
    }
  }
  private async followWorkspace(id: string | null): Promise<void> {
    if (!id || this.disposed) return;
    this.product?.pause();
    this.rootChanged = (await this.registryStore?.rootOf(id)) !== this.rootId;
    if (!this.rootChanged) {
      await this.refreshRegistry();
      return;
    }
    this.requireSwitchable();
    await this.checkpoint();
    await this.film()?.leave();
    this.switchHeld.set(false);
    location.reload();
  }
  /** 别的窗口又换回了这一份，不用跟了。等着换的时候账号没核对完的，照用户选定的这一份核对完。 */
  private async windowReturned(): Promise<void> {
    this.rootChanged = false;
    if (!this.switchHeld()) return;
    await this.readRegistry();
    await this.reconcileIdentity({ keep: true });
  }
  /** 别的窗口换了副本，这里没跟上。在等导出就记下来，别的情况说明原因。 */
  private notFollowed(error: unknown, message: string): void {
    if (!this.holdSwitch(error)) this.storageMessage.set(message);
  }
  /**
   * 现在不能换到 `to` 就抛错：正在导出不换；导出途中拦下过的，等用户点了再换，他自己选的那一份除外。
   * 登录的是别人时不用等，他看不到也点不了这一份里的东西。
   */
  private requireSwitchable(to?: string): void {
    this.film()?.requireIdle();
    const granted = [...this.switchGrants].some(grant => grant.to === null || grant.to === to);
    if (this.switchHeld() && !granted && !this.identityBlocked()) throw new SwitchUnconfirmed();
  }
  /** 换副本是因为导出没换成的，就记下来，返回 true。别的原因不管。 */
  private holdSwitch(error: unknown): boolean {
    if (!(error instanceof CopyKept)) return false;
    this.switchHeld.set(true);
    this.refreshProfiles();
    // 走到这里时导出可能刚好结束，不会再有人来叫
    void this.passToOwner();
    return true;
  }
  /** 不用换了就不再等：目录里选着的就是这一份，或者是现在的账号打不开的；账号也按这一份核对完了。 */
  private settleSwitch(): void {
    if (this.rootChanged || this.chosenElsewhere() || this.identitySelection !== this.identityKey()) return;
    this.switchHeld.set(false);
  }
  /** 目录里选着的另一份，现在的账号也打得开的才算。 */
  private chosenElsewhere(): WorkspaceProfile | undefined {
    const chosen = this.registryState?.profiles.find(profile => profile.id === this.registryState?.selectedId);
    return chosen && chosen.id !== this.profileId && this.canActivate(chosen) ? chosen : undefined;
  }
  /** 用户自己要换到 `to`（null 是哪一份都行），不用再等他点「现在换过去」。只管这一份，途中别的窗口换到哪里不算他答应的。 */
  private async allowSwitch<T>(to: string | null, operation: () => Promise<T>): Promise<T> {
    const grant = { to };
    this.switchGrants.add(grant);
    try {
      return await operation();
    } finally {
      this.switchGrants.delete(grant);
    }
  }
  /** 补上拦下的换副本：别的窗口选过就跟上它选的，没选过就换到账号的那一份。没换成时抛出原因。 */
  private async catchUpSwitches(): Promise<void> {
    await this.readRegistry();
    const chosen = this.chosenElsewhere();
    // 登录的换了人时，没归属的那一份可能是上一个人选的，不算
    const keep = !!chosen && (!this.identityBlocked() || !!chosen.account);
    await this.followWorkspace(localStorage.getItem('aiao-local-profile-v1'));
    await this.reconcileIdentity({ keep, asked: true });
  }
  /** 登录的是别人，主区收着：导出一结束就换到他的那一份。 */
  private async passToOwner(): Promise<void> {
    if (!this.switchHeld() || !this.identityBlocked() || this.filmExporting()) return;
    await this.catchUpSwitches().catch((error: Error) => this.storageMessage.set(error.message));
  }
  /** 占住生图和导出成片再换工作区：换了会刷新打开着这一份的窗口，那里正在做的就丢了。`action` 是要做什么。 */
  private async undisturbed(action: string, operation: () => Promise<void>): Promise<void> {
    this.film()?.requireIdle();
    const hold = (lock: string, doing: string, next: () => Promise<void>): Promise<void> =>
      navigator.locks.request(lock, { ifAvailable: true }, held => {
        if (!held) throw new Error(`另一标签页正在${doing}，请稍后${action}。`);
        return next();
      });
    await hold(`aiao-local-generation-${this.profileId}`, '生成', () =>
      hold(filmExportLock(this.profileId), '导出成片', operation)
    );
  }
  private finishModelOperation(): void {
    this.modelBusy.set(false);
    void this.reconcileIdentity();
  }
  private copiesOf(userId: string, origin: string, previousOrigin: string): PreviousCopy[] {
    const own = (this.registryState?.profiles ?? []).filter(profile => profile.account?.userId === userId);
    const bound = this.boundCopy(userId, origin);
    return own
      .filter(profile => profile.account?.projectOrigin === previousOrigin)
      .map(({ id, binding }) => {
        const synced = !!binding?.initialized;
        return { id, synced, adoptable: !synced || !bound };
      });
  }
  /** 这个账号在现在的平台上已经启用过同步。 */
  private boundCopy(userId: string, origin: string): boolean {
    return (this.registryState?.profiles ?? []).some(profile => boundTo(profile, { userId, projectOrigin: origin }));
  }
  /** 登录后自动问哪一份：先问同步过的；都没同步过时问最近的，已经在用新平台同步就不问。 */
  private copyToOffer(userId: string, origin: string, previousOrigin: string): PreviousCopy | undefined {
    if (this.boundCopy(userId, origin)) return undefined;
    const copies = this.copiesOf(userId, origin, previousOrigin);
    return copies.find(copy => copy.synced) ?? copies.at(-1);
  }
  /** 每次登录都会核对，每份只说一次。换好副本再说：没换成时说的是没换成的原因，会把它盖掉。 */
  private explainLeft(kind: keyof typeof leftNotices, userId: string, origin: string, previousOrigin: string): void {
    const copy = this.copyToOffer(userId, origin, previousOrigin);
    if (!copy) return;
    const key = adoptionKey(kind, userId, origin, previousOrigin, copy.id);
    if (localStorage.getItem(key) === '1') return;
    localStorage.setItem(key, '1');
    this.leftCopy = copy.id;
    this.notify(leftNotices[kind]);
    this.storageMessage.set(leftNotices[kind]);
  }
  /** 逐个下载一份副本打包出来的文件，返回给用户看的结果。 */
  private async downloadCopy(id: string, current: () => boolean): Promise<string> {
    const { LocalMediaStore } = await import('../local-data/index');
    const { exportCopy } = await import('./previous-copy');
    // 核对没走完时，打开着的可能就是这一份
    const opened = id === this.profileId ? this.store : undefined;
    const store = opened ?? (await LocalMediaStore.open(id));
    let count = 0;
    try {
      const files = exportCopy(store);
      for (;;) {
        const next = await files.next();
        if (!current()) return '账号已变化，没有导出完。旧副本没有改动。';
        if (next.done) return copyResult(count, next.value);
        if ((await saveDownload(next.value.blob, next.value.name)) === false) return '已取消导出，旧副本没有改动。';
        count++;
      }
    } finally {
      if (!opened) await store.close();
    }
  }
  /** 这个账号现在的远端工作区；会话已经不是这个账号时是 undefined。 */
  private async remoteWorkspace(userId: string, origin: string): Promise<RemoteWorkspace | null | undefined> {
    try {
      const access = await this.adminApi.authorization();
      if (access.userId !== userId || access.config.url !== origin) return undefined;
      return await this.adminApi.ownWorkspace(access);
    } catch (error) {
      if (error instanceof MediaAccessRefused) throw error;
      throw new CopyCheckFailure(error instanceof Error ? error.message : '暂时不能核对远端工作区。');
    }
  }
  /**
   * 同一个账号一次只核对一份旧副本，从核对远端到接入写完：途中又来核对的（令牌续期、退出又登录）等它走完，
   * 它接入了就用它的结果，没接入再自己核对。各走各的，就会再问一遍、再接入一次。
   */
  private async adoptSsoWorkspace(
    userId: string,
    origin: string,
    previousOrigin: string,
    chosen: string | null
  ): Promise<Adoption | null> {
    const version = this.identityVersion;
    const account = `${origin}:${userId}`;
    for (let running = this.adoptions.get(account); running; running = this.adoptions.get(account)) {
      const adoption = await running.catch(() => null);
      const left = this.copiesOf(userId, origin, previousOrigin).some(copy => copy.id === chosen);
      if ((adoption === 'adopted' || adoption === 'moved') && !left) return adoption;
      // 等的时候又有更新的一次核对，由那一次接着走
      if (!chosen && version !== this.identityVersion) return null;
    }
    const run = this.offerCopy(userId, origin, previousOrigin, chosen).finally(() => this.adoptions.delete(account));
    this.adoptions.set(account, run);
    return run;
  }
  private async offerCopy(
    userId: string,
    origin: string,
    previousOrigin: string,
    chosen: string | null
  ): Promise<Adoption | null> {
    await this.readRegistry();
    const askAgain = chosen !== null;
    const isOld = (id: string) => this.copiesOf(userId, origin, previousOrigin).some(item => item.id === id);
    /** 不再是旧副本：另一个窗口已经接入了，可能还恢复了同步；不是的话就是删掉了。 */
    const settledElsewhere = (id: string) => {
      const account = this.registryState?.profiles.find(profile => profile.id === id)?.account;
      return account?.userId === userId && account.projectOrigin === origin ? 'already' : null;
    };
    if (chosen && !isOld(chosen)) return settledElsewhere(chosen);
    const copy =
      askAgain ?
        this.copiesOf(userId, origin, previousOrigin).find(item => item.id === chosen && item.adoptable)
      : this.copyToOffer(userId, origin, previousOrigin);
    const previous = this.registryState?.profiles.find(profile => profile.id === copy?.id);
    if (!this.workspaceSession || !copy || !previous?.account) return null;
    const { id } = previous;
    const remoteId = copy.synced ? (previous.binding?.remoteWorkspaceId ?? null) : null;
    const declinedKey = adoptionKey('declined', userId, origin, previousOrigin, id);
    if (!askAgain && localStorage.getItem(declinedKey)) return 'declined';
    const assertForeground = () => {
      if (!askAgain && !document.hasFocus()) throw new PageInBackground();
    };
    const sameAccount = () => this.authUser()?.id === userId && this.auth?.config.url === origin;
    assertForeground();
    if (copy.synced) {
      const current = await this.remoteWorkspace(userId, origin);
      if (current === undefined) return null;
      if (!isOld(id)) return settledElsewhere(id);
      if (current?.id !== remoteId || current.owner_id !== userId) return 'unmatched';
      assertForeground();
    }
    // 等别的核对、查远端的时候，账号可能已经退出或者换了
    if (!sameAccount()) return null;
    // 答应了也换不过去，先不问
    if (id !== this.profileId) this.requireSwitchable(id);
    const answer = await this.ask(
      copy.synced ?
        '已核对到同一远端工作区。是否保留本机副本并接入新的统一登录？同步会保持暂停，直到您手动恢复。不接入的话，旧副本仍留在这台设备上，以后可以在账号窗口里再接入；启用同步以后就不能再接入，只能导出。'
      : '这台设备上有旧平台账号的本机副本，它没有同步过，内容只在这台设备上。是否接入新的统一登录并打开它？同步不会自动启用。不接入的话，它仍留在这台设备上，以后可以在账号窗口里再接入。'
    );
    if (this.disposed) return null;
    await this.readRegistry();
    if (!isOld(id)) return settledElsewhere(id);
    if (answer === null) return null;
    if (!answer) {
      // 浏览器没弹出确认框时得到的也是「否」，自动问的还要说明；自己来接入的，账号窗口里会说
      localStorage.setItem(declinedKey, askAgain ? '1' : 'asked');
      return 'declined';
    }
    if (!sameAccount()) throw new Error('账号已切换，未迁移工作区。');
    // 接入以后页面随时可能关掉，再打开时就按这个标记决定要不要同步：先写好，再接入
    if (copy.synced) localStorage.setItem(syncPauseKey(origin, userId, id), '1');
    await this.workspaceSession.adopt(id, previous.account, { userId, projectOrigin: origin }, remoteId);
    await this.readRegistry();
    // 还没开始写就退出了账号，等于没接入，下次再问
    if (isOld(id)) return null;
    return copy.synced ? 'adopted' : 'moved';
  }
  private async readRegistry(): Promise<void> {
    if (!this.registry) return;
    this.registryState = await this.registry.read();
    this.refreshProfiles();
  }

  private identityKey(): string {
    return `${this.authStatus()}:${this.auth?.config.url ?? ''}:${this.authUser()?.id ?? ''}`;
  }

  /**
   * `adopt` 是用户自己来接入的那份旧副本，说过不接入也再问一次。`asked` 是用户在等结果，出错时抛出原因。
   * `keep` 是目录里选着的那一份由用户选定，只核对账号，不换成账号默认的那一份。
   * 返回旧副本的处理结果，没走完是 null；途中又核对过一次的也照样返回，换副本和同步由那一次接着做。
   */
  private async reconcileIdentity({ adopt, asked, keep }: AccountCheck = {}): Promise<Adoption | null> {
    if (
      !this.workspaceSession ||
      this.sending() ||
      this.dataBusy() ||
      this.modelBusy() ||
      !['signed-in', 'signed-out'].includes(this.authStatus())
    )
      return null;
    const config = this.auth?.config ?? null,
      user = this.authUser();
    const identityKey = this.identityKey();
    if (identityKey === this.identitySelection) return null;
    const version = ++this.identityVersion;
    this.identitySettling.set(true);
    // 会话失效时不会再核对，也不能照原来的账号做完：重新通过验证后会再来一次
    const stale = () => version !== this.identityVersion || this.disposed || this.identityKey() !== identityKey;
    try {
      const previousOrigin = config?.mode === 'platform-sso' ? config.previousDataOrigin : undefined;
      const adoption =
        user && config && previousOrigin ?
          await this.adoptSsoWorkspace(user.id, config.url, previousOrigin, adopt ?? null)
        : null;
      if (stale()) return adoption;
      // 他只答应过接入这一份：没有接入，本来等着换的就还等他点
      if (adopt && this.switchHeld()) {
        this.identitySettling.set(false);
        return adoption;
      }
      const explicitSelection = consumeBackupSelection(sessionStorage, this.profileId, identityKey);
      // 打开着的已经是这个账号的：可能是用户自己选的，不换成在同步的那一份
      const own = this.usesPlatformSso() && !!user && !!this.currentProfile()?.account && !this.identityBlocked();
      const chosen = explicitSelection || (keep && !!user);
      if (own || (chosen && !this.identityBlocked())) await this.workspaceSession.follow();
      else
        await this.workspaceSession.select(
          this.authStatus() === 'signed-in' && user && config ? { userId: user.id, projectOrigin: config.url } : null
        );
      await this.attachment;
      if (stale()) return adoption;
      this.identitySelection = identityKey;
      this.identitySettling.set(false);
      this.copyUser = user?.id ?? this.copyUser;
      this.clearIdentityFailure();
      this.refreshProfiles();
      if ((adoption === 'declined' || adoption === 'unmatched') && !adopt && user && config && previousOrigin)
        this.explainLeft(adoption, user.id, config.url, previousOrigin);
      this.syncReady.set(this.product !== undefined);
      this.syncPaused.set(localStorage.getItem(this.syncPauseKey()) === '1');
      this.restoreImageSyncPreference();
      await this.resumeVerified(user?.id ?? null);
      if (stale()) return adoption;
      // 同步中不能保存图片，取结果时也不能同步：先取完结果
      this.syncAfterRelay = this.usesPlatformSso() && this.relayResuming !== null;
      if (!this.syncAfterRelay) this.resumeSync();
      return adoption;
    } catch (error) {
      if (version === this.identityVersion) {
        this.identitySettling.set(false);
        const failure = error instanceof Error ? error : new Error('账号工作区切换未完成，本机输入保留。');
        this.clearIdentityFailure();
        if (this.usesPlatformSso()) this.identityFailure.set({ error: failure, version });
        if (!this.holdSwitch(failure)) this.storageMessage.set(failure.message);
        this.retryAccount();
      }
      if (asked) throw error;
      return null;
    }
  }
  private clearIdentityFailure(): void {
    const message = this.identityFailure()?.error.message;
    if (message && this.storageMessage() === message) this.storageMessage.set('');
    this.identityFailure.set(null);
  }
  /** 上一次核对账号的本机副本为什么没走完；正在重新核对时是 null。 */
  private pendingFailure(): Error | null {
    const failure = this.identityFailure();
    return failure?.version === this.identityVersion ? failure.error : null;
  }
  /** 有平台任务要等账号核对完才能继续。 */
  private awaitingAccount(): boolean {
    return this.history().some(
      task =>
        !!this.tickets[task.id] &&
        ['processing', 'completed'].includes(task.status) &&
        !task.saved &&
        this.taskAccess(task.id) === 'waiting'
    );
  }
  /** 账号一时没核对成，可以自己再试；被拒绝、退出或已经核对完都不用试。 */
  private accountUnfinished(): boolean {
    if (this.disposed || !this.usesPlatformSso()) return false;
    if (this.authStatus() === 'signed-in') {
      const failure = this.pendingFailure();
      return failure instanceof CopyCheckFailure && !(failure instanceof PageInBackground);
    }
    return this.authStatus() === 'unverified' && !this.authRefusal() && this.awaitingAccount();
  }
  /** 平台恢复时浏览器不会通知页面，按取结果的间隔自己再核对，不用等用户切换窗口。 */
  private retryAccount(): void {
    if (this.accountRetry || !this.accountUnfinished()) return;
    this.accountRetry = setTimeout(() => {
      this.accountRetry = undefined;
      if (!this.accountUnfinished()) return;
      this.accountRetries.update(count => count + 1);
      void (this.authStatus() === 'signed-in' ? this.reconcileIdentity() : this.auth?.restore(true));
    }, retryDelay(this.accountRetries()));
  }
  /** 账号核对完以后，接着处理等它的任务。令牌续期还是同一个账号，不会再来一次。 */
  private async resumeVerified(account: string | null): Promise<void> {
    this.accountRetries.set(0);
    const changed = account !== this.relayAccount();
    this.relayAccount.set(account);
    // 独立部署凭设备令牌取结果，和登录无关，只重新看锁
    if (!account || !this.usesPlatformSso()) {
      this.reviewLock();
      return;
    }
    if (!changed || this.sending() || (this.resultUrl() && !this.saved())) return;
    await this.readTasks().catch(() => this.storageMessage.set('任务记录读取失败，请刷新后重试。'));
    // 上一个账号留下的提示和现在的账号无关
    if (this.foreignJob()) this.error.set('');
  }
  /** 账号变了，重新看要核对的任务该不该锁：是别人的就放开，没人登录或者还没核对完时又锁上。 */
  private reviewLock(): void {
    if ((this.uncertain() && !this.foreignJob()) || this.working() || (this.resultUrl() && !this.saved())) return;
    const review = this.history().find(
      (task): task is ImageLocalTask =>
        task.request.kind === 'image' && task.status === 'needs_review' && !task.acknowledged && !this.foreignTask(task)
    );
    // 上一个账号留下的提示和现在的账号无关
    if (review || this.uncertain()) this.error.set('');
    if (review) this.showReview(review);
    else this.uncertain.set(false);
  }
  /** 锁住新的生成，显示要核对的任务。 */
  private showReview(task: ImageLocalTask): void {
    // 存好的图片在作品库里；不收起来，创作页就只显示它，看不到要核对的任务
    if (this.resultUrl() && this.saved()) {
      this.revokeResult();
      this.saved.set(false);
    }
    this.job.set({ ...task, status: 'needs_review' });
    this.uncertain.set(true);
  }
  private resumeSync(): void {
    this.syncAfterRelay = false;
    if (!this.syncPaused() && this.authStatus() === 'signed-in' && this.currentProfile()?.binding?.initialized)
      void this.product?.resume();
  }
  /** 没连上、服务出错或者读到的不对，用户能做的都是稍后再刷新。 */
  private async readModels() {
    try {
      const response = await fetch(apiEndpoint('/api/models'), {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: this.lifetime.signal
      });
      if (response.ok) return validatePlatformModels(await response.json());
    } catch {
      // 和下面同一句说明
    }
    throw new Error('平台模型暂不可用，请稍后刷新。');
  }
  private async readSettings() {
    const store = this.store,
      epoch = this.epoch;
    if (!store) return;
    const [selection, parameters, legacy] = await Promise.all([
      store.preference(imageModelKey),
      store.preference(imageParametersKey),
      store.preference('providers-v1')
    ]);
    if (epoch !== this.epoch || store !== this.store) return;
    if (this.optionsEpoch !== epoch) {
      this.optionsEpoch = epoch;
      this.imageOptions.recall(readImageParameters(parameters?.payload));
    }
    // 刚选的还没存完时，读到的是旧的
    this.useModel(
      this.optionsSaving ? this.modelId()
      : selection ? JSON.parse(selection.payload)
      : ''
    );
    const old = legacy ? (JSON.parse(legacy.payload) as { providers: unknown[]; defaultId: string }) : null;
    this.legacyProviders = old ? old.providers.map(publicProvider) : [];
    this.legacyDefaultId = old?.defaultId ?? '';
  }
  /** 用本机记着的模型和参数，已经不开放的换成能用的并说明。目录没读到时都先留着，不当成下架。 */
  private useModel(selected: unknown): void {
    if (typeof selected !== 'string') throw new Error('本机模型选择无效。');
    const models = this.models(),
      model = models.find(model => model.id === selected) ?? models[0];
    if (!model) {
      this.modelId.set('');
      return;
    }
    const switched = model.id !== this.modelId(),
      lost = this.imageOptions.adopt(model);
    const withdrawn = selected && model.id !== selected ? `上次用的模型已经不开放，换成了「${model.name}」。` : '';
    const notice = withdrawn + replacedNotice(model.name, lost);
    this.optionsReplaced = !!notice;
    if (notice || switched) this.modelMessage.set(notice);
  }
  /** 记住这个工作区现在选的模型和参数。接连改几次时，存完一次再存最后的样子。 */
  private rememberOptions(): Promise<void> {
    this.optionsChanged = true;
    this.optionsReplaced = false;
    this.rememberingOptions.set(true);
    this.optionsSaving ??= this.saveOptions().finally(() => {
      this.optionsSaving = null;
      this.rememberingOptions.set(false);
    });
    return this.optionsSaving;
  }
  private async saveOptions(): Promise<void> {
    while (this.optionsChanged) {
      this.optionsChanged = false;
      const store = this.store,
        epoch = this.epoch;
      if (!store) return;
      try {
        await saveImageOptions(store, this.modelId(), this.imageOptions.snapshot());
      } catch {
        if (epoch === this.epoch && !this.disposed)
          this.modelMessage.set('没能记住这次选的模型和参数，刷新后会变回原来的。');
      }
    }
  }
  /** Follows one task to a settled state: a saved image, a definite failure, or a locked uncertain outcome. */
  private async runTask(
    task: ImageLocalTask,
    produce: (signal: AbortSignal) => Promise<Blob>,
    timeoutMs: number | null
  ): Promise<void> {
    this.job.set(task);
    this.revokeResult();
    this.saved.set(false);
    this.startElapsed(Date.parse(task.createdAt));
    this.revealResult();
    const controller = new AbortController();
    const abort = () => controller.abort();
    this.lifetime.signal.addEventListener('abort', abort, { once: true });
    const timer = timeoutMs === null ? undefined : setTimeout(abort, timeoutMs);
    try {
      const blob = await produce(controller.signal);
      if (this.disposed) return;
      task = {
        ...task,
        status: 'completed',
        updatedAt: new Date().toISOString(),
        delivery: {
          status: 'available',
          expiresAt: null,
          acknowledgedAt: null
        }
      };
      this.job.set(task);
      this.resultBlob = blob;
      this.resultMimeType.set(blob.type as ImageMimeType);
      this.resultUrl.set(URL.createObjectURL(blob));
      await this.writeTask(task);
      await this.saveResult();
    } catch (e) {
      if (this.disposed) return;
      // A local save/journal failure after receiving a result never causes redispatch.
      if (this.resultBlob) {
        this.storageMessage.set('图片已收到，但本机保存未完成。请先下载，再重试保存。');
        return;
      }
      if (e instanceof RelayContinuationFailure) {
        this.error.set(e.message);
        return;
      }
      const rejected = e instanceof ProviderFailure && e.rejected;
      task = {
        ...task,
        status: rejected ? 'failed' : 'needs_review',
        updatedAt: new Date().toISOString()
      };
      this.job.set(task);
      // 别人的任务只说明是别人的，不锁住现在的账号，也不叫他去核对
      const foreign = this.foreignJob();
      this.uncertain.set(!rejected && !foreign);
      try {
        await this.writeTask(task);
      } catch {
        this.storageMessage.set('任务记录更新失败；请保留当前页面并核对平台任务。');
      }
      if (!rejected && foreign) this.error.set('');
      else
        this.error.set(
          e instanceof ProviderFailure ?
            e.message
          : '平台连接或结果暂不可确认。请核对平台任务与积分流水，系统不会自动重发。'
        );
    } finally {
      clearTimeout(timer);
      this.lifetime.signal.removeEventListener('abort', abort);
    }
  }
  private async readReferenceImage(model: PlatformModel, file: File | null) {
    if (!file) return undefined;
    if (!model.supportsImageEditing) throw new Error('当前模型不支持图生图。');
    return {
      mimeType: file.type as 'image/png' | 'image/jpeg',
      data: encodeBase64(new Uint8Array(await file.arrayBuffer()))
    };
  }
  private async readTasks() {
    const store = this.store,
      epoch = this.epoch;
    const [row, relay, owners, submitters] = await Promise.all([
      store?.preference('tasks-v1'),
      store?.preference('relay-tasks-v1'),
      store?.preference(relayOwnersKey),
      store?.preference(relaySubmittersKey)
    ]);
    if (epoch !== this.epoch || store !== this.store) return;
    const tasks =
      store && row ?
        (await store.collection('tasks')).map(row => {
          const task = JSON.parse(row.payload) as Partial<LocalTask>;
          return { ...task, channel: task.channel ?? 'direct' } as LocalTask;
        })
      : [];
    if (epoch !== this.epoch || store !== this.store) return;
    if (!Array.isArray(tasks)) throw new Error('Invalid task journal');
    this.tickets = relayTickets(relay?.payload ?? null);
    this.taskOwners.set(relayOwners(owners?.payload ?? null));
    this.taskSubmitters.set(relayOwners(submitters?.payload ?? null));
    this.history.set(tasks);
    const waiting = tasks.filter(
      (t): t is ImageLocalTask =>
        t.request.kind === 'image' &&
        !t.acknowledged &&
        (['processing', 'needs_review'].includes(t.status) ||
          (t.status === 'completed' && !t.saved && !!this.tickets[t.id]))
    );
    // 别的账号的任务不能挡住自己的；只剩它的时候显示出来说明，自己的结果或失败原因还在页面上就不换
    const unresolved = waiting.find(t => !this.foreignTask(t));
    if (
      unresolved &&
      (unresolved.status === 'processing' || (unresolved.status === 'completed' && !unresolved.saved)) &&
      this.tickets[unresolved.id] &&
      unresolved.request.aspectRatio
    ) {
      // The relay keeps working without this page; continue the task instead of asking for a review.
      this.job.set(unresolved);
      this.uncertain.set(false);
      this.resumeRelay(unresolved);
    } else if (unresolved) {
      this.showReview(unresolved);
    } else {
      this.uncertain.set(false);
      const current = this.job();
      const failed = current?.status === 'failed' && !this.foreignJob();
      if (waiting.length && !this.resultUrl() && !failed) this.job.set(waiting[0]);
      else if (current && ['processing', 'needs_review'].includes(current.status)) this.job.set(null);
    }
    if (Object.keys(this.tickets).some(id => this.settledTask(id))) this.releaseRelay();
    this.retryAccount();
    // The task's old saved flag can outlive a deletion or lag journal recovery.
    // The library compares tasks with readable works instead of trusting it.
  }
  private async writeTask(task: LocalTask, ticket: RelayTicket | null = null, submitter: string | null = null) {
    const store = this.store,
      epoch = this.epoch,
      [key, known] =
        this.usesPlatformSso() ? [relayOwnersKey, this.taskOwners] : [relaySubmittersKey, this.taskSubmitters];
    if (!store) throw new Error('本机记录不可用，未发送请求。');
    const next = await writeTaskJournal<LocalTask>(store, task, ticket, submitter ? { key, id: submitter } : null);
    if (!this.disposed && epoch === this.epoch && store === this.store) {
      if (ticket) this.tickets = { ...this.tickets, [task.id]: ticket };
      if (submitter) known.update(submitters => ({ ...submitters, [task.id]: submitter }));
      this.history.set(next);
    }
  }
  /** A ticket is released only once its task is in the journal and no longer processing. */
  private settledTask(id: string): boolean {
    const task = this.history().find(task => task.id === id);
    return (
      !!task &&
      (task.status === 'failed' ||
        (task.status === 'needs_review' && !!task.acknowledged) ||
        (task.status === 'completed' && !!task.saved))
    );
  }
  /** Continues an unsettled relay task once no other tab of this workspace is generating or resuming. */
  private resumeRelay(task: ImageLocalTask): void {
    if (this.relayResuming?.id === task.id || this.taskAccess(task.id) !== 'ready') return;
    const resuming = { id: task.id };
    this.relayResuming = resuming;
    const finished = () => {
      if (this.relayResuming === resuming) this.relayResuming = null;
    };
    if (this.usesPlatformSso()) this.error.set('');
    const epoch = this.epoch;
    navigator.locks
      .request(`aiao-local-generation-${this.profileId}`, { signal: this.lifetime.signal }, async () => {
        if (epoch !== this.epoch || this.disposed) return;
        this.sending.set(true);
        try {
          await this.readTasks();
          await this.continueRelay(task.id);
        } finally {
          this.sending.set(false);
          this.stopElapsed();
          if (this.resultUrl() || this.panelError()) this.revealResult();
          // 收尾期间可能又登录过，先让出位置，下面核对完账号才能重新续接
          finished();
          if (!this.disposed && epoch === this.epoch) {
            void this.refreshCredits();
            void this.reconcileIdentity();
          }
          this.releaseRelay();
        }
      })
      .catch(() => {
        if (!this.disposed) this.storageMessage.set('平台任务续接失败，请刷新页面重试；任务不会重复生成。');
      })
      .finally(() => {
        finished();
        // 账号又变过时，由那一次核对来恢复同步
        if (this.syncAfterRelay && !this.relayResuming && this.identitySelection) this.resumeSync();
      });
  }
  private taskAccess(id: string) {
    return relayAccess(this.taskOwners()[id], this.usesPlatformSso(), this.relayAccount());
  }
  /** 提交这个任务的账号；以前的版本没有记下来的是 undefined。 */
  private submitter(id: string): string | undefined {
    return this.taskOwners()[id] ?? this.taskSubmitters()[id];
  }
  private foreignTask(task: LocalTask): boolean {
    return foreignTask(task.status, this.taskAccess(task.id), this.submitter(task.id), this.relayAccount());
  }
  /** 不能解除这个任务的锁定的原因，能解除时是空的。 */
  private unlockRefusal(task: LocalTask): string {
    // 以前用自己供应商的任务和平台账号无关
    if (task.channel !== 'platform') return '';
    return reviewRefusal('解除锁定', this.submitter(task.id), this.relayAccount(), this.signInState());
  }
  private relayAuthorization(owner?: string) {
    return this.usesPlatformSso() ? relayAuthorization(this.adminApi, owner) : undefined;
  }
  private async continueRelay(id: string): Promise<void> {
    // Another tab may have settled the task while this one waited for the lock.
    const task = this.history().find(item => item.id === id),
      ticket = this.tickets[id];
    if (
      !task ||
      task.request.kind !== 'image' ||
      !['processing', 'completed'].includes(task.status) ||
      task.saved ||
      !ticket ||
      this.taskAccess(id) !== 'ready'
    )
      return;
    const imageTask = task as ImageLocalTask;
    const ratio = imageTask.request.aspectRatio;
    if (!ratio) return;
    await this.runTask(
      imageTask,
      signal =>
        runRelayTask({
          id,
          authorize: this.relayAuthorization(this.taskOwners()[id]),
          send: this.adminApi.send,
          ticket,
          ratio,
          signal,
          dispatch: null,
          accepted: () => this.acceptRelay(id, ticket)
        }),
      null
    );
  }
  private async acceptRelay(id: string, ticket: RelayTicket): Promise<void> {
    try {
      await this.writeTickets(tickets => ({ ...tickets, [id]: { ...ticket, accepted: true } }));
    } catch {
      this.storageMessage.set('本站已接单，但回执未能写入本机；图片保存前请保留当前页面。');
    }
  }
  private async writeTickets(update: (tickets: Record<string, RelayTicket>) => Record<string, RelayTicket>) {
    if (!this.store) throw new Error('本机记录不可用。');
    await changeRelayTickets(this.store, update);
  }
  /** Removes settled tasks from the relay, then forgets their tickets. A failed removal retries on a later read. */
  private releaseRelay(): void {
    if (this.disposed) return;
    if (this.releasing) {
      this.releaseAgain = true;
      return;
    }
    this.releasing = true;
    this.releaseSettled()
      .catch(() => {
        if (!this.disposed) this.storageMessage.set('本机平台任务记录更新失败，请刷新后重试。');
      })
      .finally(() => {
        this.releasing = false;
        if (!this.releaseAgain) return;
        this.releaseAgain = false;
        this.releaseRelay();
      });
  }
  private async releaseSettled(): Promise<void> {
    const store = this.store;
    if (!store) return;
    const settled = Object.entries(relayTickets((await store.preference('relay-tasks-v1'))?.payload ?? null)).filter(
      ([id]) => this.settledTask(id) && this.taskAccess(id) === 'ready'
    );
    const released: string[] = [];
    // Bounded by this page's lifetime and 30 seconds; AbortSignal.any is missing from older desktop WebKit.
    const controller = new AbortController();
    const stop = () => controller.abort();
    this.lifetime.signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(stop, 30000);
    try {
      for (const [id, ticket] of settled) {
        const authorize = this.relayAuthorization(this.taskOwners()[id]);
        await deleteRelayTask(id, ticket, controller.signal, this.adminApi.send, authorize).then(
          () => released.push(id),
          // The relay keeps the task until it expires; the ticket stays so a later read can retry.
          () => undefined
        );
      }
    } finally {
      clearTimeout(timer);
      this.lifetime.signal.removeEventListener('abort', stop);
    }
    if (!released.length || store !== this.store) return;
    await this.writeTickets(tickets =>
      Object.fromEntries(Object.entries(tickets).filter(([id]) => !released.includes(id)))
    );
  }
  private acceptLibraryPage(page: LibraryState): void {
    const previous = new Map(this.libraryPage().works.map(work => [work.jobId, work]));
    this.libraryPage.set({
      ...page,
      works: page.works.map(work => {
        const before = previous.get(work.jobId);
        return before?.info && this.sameWorkFile(before, work) ? { ...work, info: before.info } : work;
      })
    });
    if (this.viewer() && page.total !== null) this.viewerTotal.set(page.total);
    this.acceptViewerPage(page);
  }
  private acceptViewerPage(page: LibraryState): void {
    const target = this.viewerPageTarget;
    if (page.loading || !this.viewer()) return;
    if (!target) {
      if (!page.error) this.refreshViewerPosition(page);
      return;
    }
    this.viewerPageTarget = null;
    this.viewerPaging.set(false);
    if (page.error) {
      this.viewerMessage.set('作品读取失败，当前原图保留，请再次切换重试。');
      return;
    }
    const next = page.works[target.index];
    if (page.page !== target.page || !next) {
      this.viewerMessage.set('作品列表已变化，请关闭大图后重新选择。');
      return;
    }
    void this.showWork(next);
  }
  private refreshViewerPosition(page: LibraryState): void {
    const index = page.works.findIndex(work => work.jobId === this.viewer()?.work.jobId);
    this.viewerPosition.set(index < 0 ? 0 : (page.page - 1) * 24 + index + 1);
    this.viewerMessage.set(index < 0 ? '作品列表已变化，当前作品已不在此页；已加载的预览保留，请关闭后重新选择。' : '');
  }
  private watchWorks(store: LocalMediaStore): void {
    const epoch = this.epoch;
    const metadata = new WorkMetadataSession(store, state => {
      if (epoch !== this.epoch) return;
      const changed = this.works() !== state.works;
      this.works.set(state.works);
      this.localWorksKnown.set(state.known);
      this.localWorksError.set(state.error ?? '');
      if (changed && state.known) this.product?.captureSoon();
    });
    this.workMetadata = metadata;
    this.workspaceSubscriptions.add(() => metadata.close());
    metadata.start();
  }
  private sameWorkFile(left: Work, right: Work): boolean {
    return (
      left.viewKey === right.viewKey &&
      left.bytes === right.bytes &&
      left.createdAt === right.createdAt &&
      left.status === right.status
    );
  }
  private watchPreferences(store: LocalMediaStore): void {
    this.workspaceSubscriptions.add(
      store
        .preference$(imageModelKey)
        .pipe(
          concatMap(() => this.readSettings().catch(() => this.storageMessage.set('模型选择读取失败，请刷新后重试。')))
        )
        .subscribe({ error: () => this.storageMessage.set('模型选择读取失败，请刷新后重试。') })
    );
    this.workspaceSubscriptions.add(
      store
        .preference$('tasks-v1')
        .pipe(
          concatMap(() =>
            this.sending() ? EMPTY : (
              this.readTasks().catch(() => this.storageMessage.set('任务记录读取失败，请刷新后重试。'))
            )
          )
        )
        .subscribe({ error: () => this.storageMessage.set('任务记录读取失败，请刷新后重试。') })
    );
  }
  private revokeResult() {
    const url = this.resultUrl();
    if (url) URL.revokeObjectURL(url);
    this.resultUrl.set(null);
    this.resultBlob = null;
    this.resultMimeType.set(null);
  }
  private keepDraft() {
    this.dirtyInput = true;
    this.studio?.edit(this.draftState());
    this.product?.captureSoon();
  }
  private draftState(): StudioPromptState {
    return {
      ...this.promptState(),
      aspectRatio: this.ratio(),
      ...(this.draftTemplateId ? { templateId: this.draftTemplateId, templateVersion: this.selectedVersion() } : {})
    };
  }
}
