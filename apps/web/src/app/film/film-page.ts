import { AUDIO_TEXT_MAX_LENGTH, type CreditAccount } from '@aiao-media/api-contracts';
import {
  addFilmShots,
  createFilmProject,
  createFilmShot,
  duplicateFilmShot,
  FILM_FPS,
  FILM_SHOT_LIMIT,
  FILM_SHOT_MAX_MS,
  FILM_SHOT_MIN_MS,
  FILM_SHOT_STEP_MS,
  FILM_STYLES,
  filmTimeline,
  moveFilmShot,
  playedVoice,
  removeFilmShot,
  updateFilmShot,
  type FilmFrame,
  type FilmImageFit,
  type FilmProject,
  type FilmShot,
  type FilmStyle
} from '@aiao-media/domain/film';
import { NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  input,
  OnDestroy,
  output,
  signal,
  untracked,
  viewChild
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { LocalAssetSummary, LocalFilmProjectSummary, LocalMediaStore } from '../../local-data';
import { confirmAction } from '../../platform/local-backend';
import type { ProductClient } from '../product-client';
import type { SignInState } from '../task-review';
import { filmContext, filmSubtitleLayout } from './film-canvas';
import { filmExportIssues } from './film-export-issues';
import { FilmExportPanel } from './film-export-panel';
import { FilmExportRunning } from './film-export-running';
import { FilmExporter, filmGapMessage, filmName } from './film-exporter';
import { filmEncoderGaps } from './film-format';
import { FilmImages, type FilmImage } from './film-images';
import { FilmMusicPanel, FilmMusicPicker, type FilmAudioWork } from './film-music';
import { FilmPicker, type FilmPickPurpose } from './film-picker';
import { FilmPreview } from './film-preview';
import { FilmProjectSession, type FilmEdit, type FilmSaveStatus } from './film-project-session';
import { FilmSounds } from './film-sound';
import { FilmShotVoicePanel, FilmVoicePanel } from './film-voice-panel';
import { FilmVoices } from './film-voices';

const saveLabels: Record<FilmSaveStatus, string> = {
  saved: '已保存在本机',
  dirty: '正在保存…',
  saving: '正在保存…',
  conflict: '还没有保存',
  failed: '还没有保存'
};
const noImages: ReadonlyMap<string, FilmImage> = new Map();
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const isUsable = (work: LocalAssetSummary): work is FilmAudioWork => work.kind === 'audio' && work.status === 'saved';
const seconds = (ms: number): string => (ms / 1000).toFixed(1);

/** 图文成片：工程列表、镜头编辑和预览。离开这一页后组件还在，没写完的内容不会丢。 */
@Component({
  selector: 'app-film-page',
  imports: [
    FilmExportPanel,
    FilmMusicPanel,
    FilmMusicPicker,
    FilmPicker,
    FilmPreview,
    FilmShotVoicePanel,
    FilmVoicePanel,
    FormsModule,
    NgTemplateOutlet
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(window:beforeunload)': 'askBeforeClosing($event)' },
  templateUrl: './film-page.html',
  styleUrl: './film-page.css'
})
export class FilmPage implements OnDestroy {
  private readonly injector = inject(Injector);
  private readonly destroyRef = inject(DestroyRef);
  private readonly preview = viewChild(FilmPreview);
  private readonly measure = filmContext(document.createElement('canvas'));
  private readonly session = signal<FilmProjectSession | null>(null);
  private readonly images = signal<FilmImages | null>(null);
  /** 第几次打开，只有最后一次算数。 */
  private turn = 0;

  readonly store = input<LocalMediaStore | null>(null);
  /** 正在看这一页。离开时暂停播放，并释放图片。 */
  readonly active = input(true);
  /** 平台的接口，只有配音要用。 */
  readonly client = input.required<ProductClient>();
  readonly appSessionRequired = input(false);
  readonly authReady = input(false);
  /** 正在核对本机工作区，先不能提交配音。 */
  readonly paused = input(false);
  /** 要用户先换本机工作区才能提交时的说明；只是在核对时是空的。 */
  readonly switchReason = input('');
  /** 已经核对完的账号。 */
  readonly relayAccount = input<string | null>(null);
  readonly accountNotice = input('');
  readonly credits = input<CreditAccount | null>(null);
  readonly signInState = input<SignInState>({
    available: false,
    disconnected: false,
    joint: false,
    signedOut: true,
    refusal: ''
  });
  readonly openStudio = output<Event>();
  /** 配音提交过或者扣过积分，可用的积分要重新读。 */
  readonly creditsChanged = output<void>();
  readonly openMusic = output<Event>();
  readonly openLibrary = output<Event>();
  /** 开始导出了。 */
  readonly exportStarted = output();
  /** 导出结束了，不管做没做成。内容是给人看的结果。 */
  readonly exportEnded = output<string>();

  /** 还没读到时为空。 */
  readonly projects = signal<LocalFilmProjectSummary[] | null>(null);
  readonly project = signal<FilmProject | null>(null);
  readonly voices = signal<FilmVoices | null>(null);
  readonly sounds = signal<FilmSounds | null>(null);
  readonly exporter = signal<FilmExporter | null>(null);
  /** 这个环境不能导出的原因，能导出时是空的。工程换不了浏览器，所以一进来就要说。 */
  readonly unsupported = signal('');
  /** 本机读得出来的音频，还没读到时为空。 */
  readonly audio = signal<readonly FilmAudioWork[] | null>(null);
  /** 正在选图。替换时记着是哪个镜头。 */
  readonly picking = signal<{ purpose: FilmPickPurpose; shotId: string } | null>(null);
  readonly pickingMusic = signal(false);
  readonly problem = signal('');
  /** 刚做完什么，由读屏播报。 */
  readonly notice = signal('');

  readonly status = computed(() => this.session()?.status() ?? 'saved');
  readonly unsaved = computed(() => this.status() !== 'saved');
  readonly statusLabel = computed(() => saveLabels[this.status()]);
  readonly states = computed(() => this.images()?.states() ?? noImages);
  readonly timeline = computed(() => {
    const project = this.project();
    return project && filmTimeline(project);
  });
  readonly full = computed(() => (this.project()?.shots.length ?? 0) >= FILM_SHOT_LIMIT);
  readonly pickLimit = computed(() => FILM_SHOT_LIMIT - (this.project()?.shots.length ?? 0));
  /** 字幕放不下的镜头。 */
  readonly crowded = computed(() => {
    const project = this.project();
    const shots = project?.shots.filter(shot => !filmSubtitleLayout(this.measure, project, shot.text).fits);
    return new Set(shots?.map(shot => shot.id));
  });

  /** 导出前发现的问题。 */
  readonly issues = computed(() => {
    const project = this.project();
    const audio = this.audio();
    if (!project) return null;
    return filmExportIssues(project, {
      images: new Map([...this.states()].map(([jobId, image]) => [jobId, image.status])),
      audio: audio && new Set(audio.map(work => work.jobId)),
      crowded: this.crowded()
    });
  });

  /** 跟着配音走的镜头，时长不能手动改。 */
  readonly voiced = computed(() => {
    const project = this.project();
    return new Set(project?.shots.filter(shot => playedVoice(project, shot)).map(shot => shot.id));
  });

  readonly styles = Object.entries(FILM_STYLES).map(([id, style]) => ({ id: id as FilmStyle, ...style }));
  readonly styleDescription = computed(() => FILM_STYLES[this.project()?.style ?? 'gentle'].description);
  readonly textLimit = AUDIO_TEXT_MAX_LENGTH;
  readonly shotLimit = FILM_SHOT_LIMIT;
  readonly seconds = seconds;

  constructor() {
    effect(onCleanup => {
      const store = this.store();
      untracked(() => this.attach(store));
      onCleanup(() => untracked(() => this.images()?.use([])));
    });
    effect(onCleanup => {
      const store = this.store();
      this.audio.set(null);
      const watching = store?.assets$('audio').subscribe({
        next: works => this.audio.set(works.filter(isUsable)),
        error: () => this.audio.set(null)
      });
      onCleanup(() => watching?.unsubscribe());
    });
    effect(() => {
      const sounds = this.sounds();
      // 离开这一页，或者收起工程，读好的声音就放掉
      if (!this.active() || !this.project()) sounds?.release();
    });
    const visited = computed(() => this.active() && !!this.store());
    effect(() => {
      if (visited())
        void filmEncoderGaps('16:9').then(gaps => this.unsupported.set(gaps.length ? filmGapMessage(gaps) : ''));
    });
    effect(() => {
      const images = this.images();
      const shots = this.active() && this.project()?.shots;
      untracked(() => images?.use(shots ? shots.map(shot => shot.imageJobId) : []));
    });
    // 要配音的工程，不配音时不碰平台
    const narrated = computed(() => (this.project()?.narration ? this.project()?.id : undefined));
    effect(() => {
      const voices = this.voices();
      // 账号核对完、工作区核对完、重新读了工程，都再接着取一次
      this.relayAccount();
      this.session();
      const id = narrated();
      this.paused();
      this.switchReason();
      untracked(() => {
        if (!id) voices?.setAside();
        else void voices?.resume();
      });
    });
    effect(() => {
      const voices = this.voices();
      if (narrated() && this.active() && this.authReady()) untracked(() => void voices?.loadCatalog());
    });
    effect(() => {
      if (this.active()) return;
      untracked(() => {
        this.preview()?.pause();
        void this.flush();
      });
    });
  }

  ngOnDestroy(): void {
    const session = this.session();
    void session?.flush().finally(() => session.close());
    this.images()?.use([]);
    this.sounds()?.release();
    this.voices()?.close();
    this.exporter()?.cancel();
  }

  /** 把没写的写完，写不进去不抛错。 */
  async flush(): Promise<void> {
    await this.session()?.flush();
  }

  /** 是不是正在导出。这时离开网页，这一条就没了。 */
  exporting(): boolean {
    return this.exporter()?.busy() ?? false;
  }

  /** 正在导出就抛错。 */
  requireIdle(): void {
    if (this.exporting()) throw new FilmExportRunning();
  }

  cancelExport(): void {
    this.exporter()?.cancel();
  }

  /** 换到另一份本机副本之前调用：正在导出就先不换，还要把刚写的存好。 */
  async leave(): Promise<void> {
    this.requireIdle();
    await this.checkpoint();
  }

  /** 把刚写的存好，存不进去就抛错。错误显示在别的页面上，要说清是哪一页的哪个工程。 */
  async checkpoint(): Promise<void> {
    try {
      await this.session()?.checkpoint();
    } catch {
      const name = filmName(this.title(this.project()));
      throw new Error(`「图文成片」页面里的工程${name}还没有保存，请先回到那一页处理。`);
    }
  }

  title(project: FilmProject | null): string {
    if (!project) return '读不出来的工程';
    return project.shots.find(shot => shot.text.trim())?.text.trim() ?? '还没写文案的成片';
  }

  facts(item: LocalFilmProjectSummary): string {
    const changed = `${timeFormat.format(new Date(item.updatedAt))} 改过`;
    if (!item.project) return changed;
    const { shots, frame } = item.project;
    return `${shots.length} 个镜头 · ${seconds(filmTimeline(item.project).durationMs)} 秒 · ${frame} · ${changed}`;
  }

  shotSeconds(index: number): string {
    return seconds(((this.timeline()?.shots[index].frameCount ?? 0) * 1000) / FILM_FPS);
  }

  async open(id: string): Promise<void> {
    const store = this.store();
    if (!store) return;
    this.problem.set('');
    const turn = ++this.turn;
    // 读的时候又打开了别的、去新建了，或者换了本机副本
    const outdated = () => turn !== this.turn || store !== this.store();
    try {
      const snapshot = await store.filmProject(id);
      if (outdated()) return;
      if (!snapshot) {
        await this.showList();
        this.problem.set('这个工程已经在别的窗口删除了。');
        return;
      }
      this.session()?.close();
      this.session.set(new FilmProjectSession(store, snapshot, this.replaced));
      this.project.set(snapshot.project);
      this.focus('film-heading');
    } catch {
      if (!outdated()) this.problem.set('这个工程读不出来，原数据没有改动。');
    }
  }

  /** 回到列表。还有没存进去的就留在这里。 */
  async close(): Promise<void> {
    try {
      await this.checkpoint();
    } catch {
      return;
    }
    await this.showList();
    this.focus('film-heading');
  }

  async remove(item: LocalFilmProjectSummary): Promise<void> {
    const store = this.store();
    if (!store) return;
    const name = this.title(item.project);
    if (!(await confirmAction(`删除成片工程「${name}」？不能恢复。用到的图片和声音仍留在本机。`))) return;
    try {
      await store.deleteFilmProject(item.id);
      this.notice.set(`已删除「${name}」。`);
    } catch {
      this.problem.set('没有删除成功，工程还在，请重试。');
      return;
    }
    await this.loadList();
    this.focus('film-heading');
  }

  pick(purpose: FilmPickPurpose, shotId = ''): void {
    this.turn++;
    this.notice.set('');
    this.picking.set({ purpose, shotId });
  }

  cancelPick(): void {
    const picking = this.picking();
    this.picking.set(null);
    this.focus(picking?.purpose === 'replace' ? `film-image-${picking.shotId}` : 'film-pick');
  }

  async use(jobIds: readonly string[]): Promise<void> {
    const picking = this.picking();
    const store = this.store();
    const project = this.project();
    if (!picking || !store) return;
    const shots = jobIds.map(jobId => createFilmShot(crypto.randomUUID(), jobId));
    this.picking.set(null);
    if (picking.purpose === 'replace') {
      this.change(current => updateFilmShot(current, picking.shotId, { imageJobId: jobIds[0] }));
      this.focus(`film-image-${picking.shotId}`);
    } else if (project) {
      this.change(current => addFilmShots(current, shots));
      this.focus(`film-text-${shots[0].id}`);
    } else {
      const created = createFilmProject(crypto.randomUUID(), shots);
      const session = new FilmProjectSession(store, { project: created, revision: null }, this.replaced);
      session.edit(created);
      this.session.set(session);
      this.project.set(created);
      this.focus(`film-text-${shots[0].id}`);
      await this.flush();
    }
  }

  /** 按现在的内容导出。先停下预览，免得两边抢着解码。 */
  async exportFilm(): Promise<void> {
    const project = this.project();
    const exporter = this.exporter();
    if (!project || !exporter || exporter.busy()) return;
    this.preview()?.pause();
    this.exportStarted.emit();
    await exporter.start(project, this.title(project));
    // 换了副本，或者页面已经关了
    if (this.destroyRef.destroyed || exporter !== this.exporter()) return;
    // 可能是图片在别处删了，缩略图还是之前读的
    if (exporter.problem()) this.images()?.recheck();
    this.exportEnded.emit(exporter.message());
  }

  /** 图库里删掉了一条成片。 */
  forgetFilm(id: string): void {
    this.exporter()?.forget(id);
  }

  /** 关掉网页，正在导出的就没了，让浏览器先问一声。 */
  askBeforeClosing(event: Event): void {
    if (this.exporting()) event.preventDefault();
  }

  pickMusic(): void {
    this.notice.set('');
    this.pickingMusic.set(true);
  }

  /** 选好背景音乐，或者取消、不用了。 */
  useMusic(jobId: string | null): void {
    this.change(project => ({ ...project, music: jobId === null ? null : { jobId } }));
    this.closeMusic();
  }

  closeMusic(): void {
    this.pickingMusic.set(false);
    this.focus('film-music-pick');
  }

  setFrame(frame: FilmFrame): void {
    this.change(project => ({ ...project, frame }));
  }

  setStyle(style: FilmStyle): void {
    this.change(project => ({ ...project, style }));
  }

  setNarration(narration: boolean): void {
    this.problem.set('');
    this.change(project => ({ ...project, narration }));
  }

  /** 改回配音时的文案，就不用重做。 */
  restoreText(shot: FilmShot, text: string): void {
    this.setText(shot, text);
    this.notice.set('已改回配音时的文案。');
    this.focus(`film-text-${shot.id}`);
  }

  setText(shot: FilmShot, text: string): void {
    this.change(project => updateFilmShot(project, shot.id, { text }));
  }

  setFit(shot: FilmShot, fit: FilmImageFit): void {
    this.change(project => updateFilmShot(project, shot.id, { fit }));
  }

  /** 时长只能是 0.1 秒的整数倍。写错的改回原来的，超出范围的改成最近的。 */
  setDuration(shot: FilmShot, field: HTMLInputElement): void {
    const typed = field.valueAsNumber;
    const rounded = Math.round((typed * 1000) / FILM_SHOT_STEP_MS) * FILM_SHOT_STEP_MS;
    const durationMs =
      Number.isFinite(rounded) ? Math.min(FILM_SHOT_MAX_MS, Math.max(FILM_SHOT_MIN_MS, rounded)) : shot.durationMs;
    field.value = String(durationMs / 1000);
    this.notice.set(durationMs === rounded ? '' : `镜头时长要在 1～60 秒之间，已改为 ${durationMs / 1000} 秒。`);
    this.change(project => updateFilmShot(project, shot.id, { durationMs }));
  }

  move(shot: FilmShot, offset: -1 | 1): void {
    this.change(project => moveFilmShot(project, shot.id, offset));
    const shots = this.project()?.shots ?? [];
    const index = shots.findIndex(item => item.id === shot.id);
    this.notice.set(`已移到第 ${index + 1} 个。`);
    // 到头以后原来的按钮不能用了，换到另一个
    const up = index > 0 && (offset < 0 || index === shots.length - 1);
    this.focus(`film-${up ? 'up' : 'down'}-${shot.id}`);
  }

  duplicate(shot: FilmShot, index: number): void {
    const id = crypto.randomUUID();
    this.change(project => duplicateFilmShot(project, shot.id, id));
    this.notice.set(`已复制为第 ${index + 2} 个镜头。`);
    this.focus(`film-text-${id}`);
  }

  removeShot(shot: FilmShot, index: number): void {
    this.change(project => removeFilmShot(project, shot.id));
    const shots = this.project()?.shots ?? [];
    this.notice.set(`已删除第 ${index + 1} 个镜头。`);
    this.focus(`film-text-${shots[Math.min(index, shots.length - 1)].id}`);
  }

  show(shot: FilmShot): void {
    this.preview()?.show(shot.id);
  }

  retry(): void {
    void this.flush();
  }

  overwrite(): void {
    void this.session()?.overwrite();
  }

  /** 放弃这里的改动，换成别的窗口存的。 */
  reload(): void {
    const id = this.project()?.id;
    if (id) void this.open(id);
  }

  /** 自动保存换成了别的窗口存的最新内容。 */
  private readonly replaced = (project: FilmProject): void => this.project.set(project);

  private change(edit: FilmEdit): void {
    const next = this.edited(edit);
    if (next) this.session()?.edit(next);
  }

  /** 自动挂上的配音和默认的声音，不算用户改的。 */
  private attachVoice(edit: FilmEdit): void {
    const next = this.edited(edit);
    if (next) this.session()?.attach(next, edit);
  }

  /** 改打开着的工程，没有要改的返回空。 */
  private edited(edit: FilmEdit): FilmProject | null {
    const current = this.project();
    const next = current && edit(current);
    if (!next || next === current) return null;
    this.project.set(next);
    return next;
  }

  /** 换了本机副本：收起打开的工程，读新的这份。换之前外层已经存好了。 */
  private attach(store: LocalMediaStore | null): void {
    this.session()?.close();
    this.session.set(null);
    this.project.set(null);
    this.picking.set(null);
    this.pickingMusic.set(false);
    this.projects.set(null);
    this.problem.set('');
    this.notice.set('');
    this.images.set(store && new FilmImages(store));
    this.sounds()?.release();
    this.sounds.set(store && new FilmSounds(store));
    // 换了工作区，原来那一条就不做了：没有做完的不会留下
    this.exporter()?.cancel();
    this.exporter.set(store && new FilmExporter(store));
    this.voices()?.close();
    this.voices.set(
      store &&
        new FilmVoices(store, {
          client: this.client,
          appSessionRequired: this.appSessionRequired,
          authReady: this.authReady,
          paused: this.paused,
          switchReason: this.switchReason,
          account: this.relayAccount,
          signInState: this.signInState,
          project: this.project,
          change: edit => this.change(edit),
          attach: edit => this.attachVoice(edit),
          checkpoint: async () => this.session()?.catchUp(),
          explain: text => this.explainUnvoiced(text),
          creditsChanged: () => this.creditsChanged.emit()
        })
    );
    if (store) void this.loadList();
  }

  /** 不用配音了，配音面板已经收起来：原因说在上面，焦点原来在面板里就放到开关上。 */
  private explainUnvoiced(reason: string): void {
    this.problem.set(reason);
    afterNextRender(
      () => {
        if (document.activeElement === document.body) document.getElementById('film-narration')?.focus();
      },
      { injector: this.injector }
    );
  }

  private async showList(): Promise<void> {
    this.session()?.close();
    this.session.set(null);
    this.project.set(null);
    this.problem.set('');
    this.notice.set('');
    await this.loadList();
  }

  private async loadList(): Promise<void> {
    const store = this.store();
    if (!store) return;
    try {
      const projects = await store.filmProjects();
      if (store === this.store()) this.projects.set(projects);
    } catch {
      if (store === this.store()) this.problem.set('读取成片工程失败，请刷新后重试。');
    }
  }

  private focus(id: string): void {
    afterNextRender(() => document.getElementById(id)?.focus(), { injector: this.injector });
  }
}
