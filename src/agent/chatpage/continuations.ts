import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from '../../platform/atomic-write';
import type { ChatPageNoticePart } from '../../card/chatpage-markdown';
import type { ChatPageHistoryStatus } from './adapter';

export interface ChatPageTarget {
  clientId: string;
  browserInstanceId: string;
}

export interface TaskReference {
  full?: boolean;
  taskId: string;
  conversationId: string;
  status: string;
}

export interface ChatPageTabSelection extends ChatPageTarget {
  tabId: number;
}

export interface ChatPageDispatch {
  workspaceId?: string;
  tab?: ChatPageTabSelection;
  actionId?: string;
  replyTo?: string;
}

export interface ChatPageSessionPage {
  heading: string;
  page: number;
  pages: number;
  sessions: { number: number; label: string; detail: string; current: boolean }[];
}

interface Delivery extends ChatPageNoticePart {
  id: string;
  generation: number;
  firstAttemptAt?: number;
}

export const FEISHU_RESULT_RETRY_MS = 55 * 60_000;

export interface HistoryWatchTarget {
  browserInstanceId: string;
  grantId: string;
  conversationId: string;
  runId: string;
}

export interface HistoryWatch extends HistoryWatchTarget {
  id: string;
  createdAt: number;
  observedAt?: number;
  status?: ChatPageHistoryStatus;
  text?: string;
  noticeParts?: ChatPageNoticePart[];
  noticeIndex?: number;
  firstAttemptAt?: number;
  settledAt?: number;
  deliveryUnconfirmed?: boolean;
}

interface Generation {
  browserInstanceId?: string;
  workspaceId?: string;
  resumeFrom?: number;
  lastUsedAt?: number;
  alias?: string;
  /** ChatPage 侧的会话标题（查询成功后缓存），/resume 列表展示用。 */
  title?: string;
  /** 该会话第一个任务的文本摘要：标题查询失败时的兜底名称。 */
  preview?: string;
  target?: ChatPageTarget;
  conversationId?: string;
  attempt?: { id: string; task?: TaskReference };
  unconfirmedTasks?: TaskReference[];
}

interface Binding {
  tab?: ChatPageTabSelection;
  tabs?: Record<string, ChatPageTabSelection>;
  nextTaskTabs?: Record<string, ChatPageTabSelection>;
  replies?: Record<string, number>;
  pinnedActions?: string[];
  profileActions?: Record<string, string[]>;
  outbox?: Delivery[];
  historyWatches?: HistoryWatch[];
  generation: number;
  newPending?: boolean;
  generations: Record<number, Generation>;
  messages: Record<string, number>;
  latest?: { task: TaskReference; settled: boolean; browserInstanceId?: string };
}

export interface ChatPageTurnBinding {
  readonly dispatch?: ChatPageDispatch;
  readonly requestId?: string;
  readonly browserInstanceId?: string;
  prepare(target: ChatPageTarget, full?: boolean): Promise<{ conversationId?: string; prior?: TaskReference; pendingRequestId?: string } | null>;
  reconcile?(requestId: string, task: TaskReference): Promise<void>;
  reserve(unconfirmedPrior?: TaskReference): Promise<boolean>;
  accepted(task: TaskReference): Promise<void>;
  settled(task: TaskReference): Promise<void>;
  rejected(): Promise<void>;
}

const MESSAGE_RETENTION_MS = 7 * 24 * 60 * 60_000;
const MESSAGE_LIMIT = 4096;
const UNCONFIRMED_TASK_LIMIT = 8;
const SESSIONS_PER_PAGE = 10;

// Queue generations stay distinct across switches. All generations for the same
// conversation share its canonical record, including any unresolved submission.
function sourceGeneration(binding: Binding | undefined, generation: number): number {
  return binding?.generations[generation]?.resumeFrom ?? generation;
}

/** 会话名展示优先级：手动别名 > ChatPage 标题 > 首个任务摘要。 */
function sessionNameOf(entry: Generation | undefined): string | undefined {
  const name = (entry?.alias ?? entry?.title ?? entry?.preview)?.trim();
  return name || undefined;
}

const SESSION_NAME_MAX = 40;

function compactPreview(text: string): string | undefined {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  return compact.length <= SESSION_NAME_MAX ? compact : compact.slice(0, SESSION_NAME_MAX - 1) + '…';
}

export class ChatPageContinuations {
  private data: Record<string, Binding> = {};
  private readonly queuedGenerations = new Map<string, number>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {}

  async load(): Promise<void> {
    try {
      const record = JSON.parse(await readFile(this.path, 'utf8')) as { version?: number; bindings?: Record<string, Binding> };
      if (record.version !== 1 || !record.bindings || typeof record.bindings !== 'object' || Array.isArray(record.bindings)) {
        throw new Error('ChatPage 会话绑定文件版本无效，请检查本机配置。');
      }
      this.data = record.bindings;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  generation(scope: string): number {
    return this.data[scope]?.generation ?? 0;
  }

  browserInstance(scope: string, generation = this.generation(scope)): string | undefined {
    const binding = this.data[scope];
    const entry = binding?.generations[sourceGeneration(binding, generation)];
    return entry?.target?.browserInstanceId ?? entry?.browserInstanceId;
  }

  markQueued(scope: string, generation: number): void {
    this.queuedGenerations.set(scope, generation);
  }

  async switchSession(scope: string, messageId: string): Promise<boolean> {
    return this.mutate(scope, binding => {
      if (Object.hasOwn(binding.messages, messageId)) return { changed: false, result: false };
      if (!binding.newPending || this.queuedGenerations.get(scope) === binding.generation) {
        const browserInstanceId = this.browserInstance(scope);
        binding.generation++;
        if (browserInstanceId) binding.generations[binding.generation] = { browserInstanceId };
        binding.newPending = true;
      }
      remember(binding, [messageId]);
      return { changed: true, result: true };
    });
  }

  switchBrowserProfile(scope: string, messageId: string, instanceId: string, defaultId?: string): Promise<'switched' | 'current' | 'duplicate'> {
    return this.mutate<'switched' | 'current' | 'duplicate'>(scope, binding => {
      if (Object.hasOwn(binding.messages, messageId)) return { changed: false, result: 'duplicate' };
      const changedProfile = (this.browserInstance(scope) ?? defaultId) !== instanceId;
      if (changedProfile) {
        binding.generations[++binding.generation] = { browserInstanceId: instanceId };
        binding.newPending = true;
      }
      remember(binding, [messageId]);
      return { changed: true, result: changedProfile ? 'switched' : 'current' };
    });
  }

  selectedWorkspace(scope: string, generation: number): string | undefined {
    const binding = this.data[scope];
    return binding?.generations[sourceGeneration(binding, generation)]?.workspaceId;
  }

  async selectWorkspace(scope: string, workspaceId: string): Promise<void> {
    await this.mutate(scope, binding => {
      const generation = sourceGeneration(binding, binding.generation);
      (binding.generations[generation] ??= {}).workspaceId = workspaceId;
      return { changed: true, result: undefined };
    });
  }

  selectedTab(scope: string, instanceId?: string): ChatPageTabSelection | undefined {
    const binding = this.data[scope];
    if (instanceId === undefined) return binding?.tab;
    return binding?.tabs?.[instanceId] ??
      (binding?.tab?.browserInstanceId === instanceId ? binding.tab : undefined);
  }

  async selectTab(scope: string, tab?: ChatPageTabSelection, instanceId = tab?.browserInstanceId, forNextTask = false): Promise<void> {
    await this.mutate(scope, binding => {
      if (tab) {
        (binding.tabs ??= {})[tab.browserInstanceId] = tab;
        if (forNextTask) (binding.nextTaskTabs ??= {})[tab.browserInstanceId] = tab;
      } else if (instanceId) {
        if (binding.tabs) delete binding.tabs[instanceId];
        if (binding.nextTaskTabs) delete binding.nextTaskTabs[instanceId];
        if (binding.tab?.browserInstanceId === instanceId) delete binding.tab;
      } else {
        delete binding.tab;
      }
      return { changed: true, result: undefined };
    });
  }

  nextTaskTab(scope: string, instanceId?: string): ChatPageTabSelection | undefined {
    return instanceId ? this.data[scope]?.nextTaskTabs?.[instanceId] : undefined;
  }

  takeNextTaskTab(scope: string, instanceId?: string): Promise<ChatPageTabSelection | undefined> {
    if (!instanceId || !this.nextTaskTab(scope, instanceId)) return Promise.resolve(undefined);
    return this.mutate(scope, binding => {
      const tab = binding.nextTaskTabs?.[instanceId];
      if (!tab || !binding.nextTaskTabs) return { changed: false, result: undefined };
      delete binding.nextTaskTabs[instanceId];
      return { changed: true, result: tab };
    });
  }

  pinnedActions(scope: string, instanceId?: string): readonly string[] {
    const binding = this.data[scope];
    return (instanceId ? binding?.profileActions?.[instanceId] : binding?.pinnedActions) ?? [];
  }

  async pinAction(scope: string, name: string, pinned: boolean, instanceId?: string): Promise<void> {
    await this.mutate(scope, binding => {
      const actions = new Set(instanceId ? binding.profileActions?.[instanceId] : binding.pinnedActions);
      if (pinned) actions.add(name);
      else actions.delete(name);
      if (instanceId) (binding.profileActions ??= {})[instanceId] = [...actions];
      else binding.pinnedActions = [...actions];
      return { changed: true, result: undefined };
    });
  }

  sessionLabel(scope: string, generation: number): string {
    const binding = this.data[scope];
    const source = sourceGeneration(binding, generation);
    const name = sessionNameOf(binding?.generations[source]);
    return name ? `会话 ${source + 1} · ${name}` : `会话 ${source + 1}`;
  }

  /** /resume 编号对应的会话名（不含「会话 N」前缀）；编号无效时为 undefined。 */
  sessionDisplayName(scope: string, number: number): string | undefined {
    const binding = this.data[scope];
    const entry = binding?.generations[number - 1];
    return entry?.resumeFrom === undefined ? sessionNameOf(entry) : undefined;
  }

  /** 首个任务文本作为会话名兜底：每个会话只记录一次，多行压成一行。 */
  async stageSessionPreview(scope: string, generation: number, text: string): Promise<void> {
    const preview = compactPreview(text);
    if (!preview) return;
    await this.mutate(scope, binding => {
      const source = sourceGeneration(binding, generation);
      const entry = binding.generations[source] ??= {};
      if (entry.preview) return { changed: false, result: undefined };
      entry.preview = preview;
      return { changed: true, result: undefined };
    });
  }

  /** 缓存 /resume 列表查到的 ChatPage 会话标题；内容不变时不落盘。 */
  async rememberTitle(scope: string, generation: number, title: string): Promise<void> {
    await this.mutate(scope, binding => {
      const entry = binding.generations[generation];
      if (!entry || entry.resumeFrom !== undefined || !entry.conversationId) return { changed: false, result: undefined };
      if (entry.title === title) return { changed: false, result: undefined };
      entry.title = title;
      return { changed: true, result: undefined };
    });
  }

  /** 当前代际绑定的 ChatPage 会话 id；没有已确认的会话时为 undefined。 */
  currentConversationId(scope: string): string | undefined {
    const binding = this.data[scope];
    return binding?.generations[sourceGeneration(binding, binding.generation)]?.conversationId;
  }

  async renameSession(scope: string, number: number, alias: string): Promise<boolean> {
    return this.mutate(scope, binding => {
      const entry = binding.generations[number - 1];
      if (!entry?.conversationId || entry.resumeFrom !== undefined) return { changed: false, result: false };
      entry.alias = alias;
      return { changed: true, result: true };
    });
  }

  repliedGeneration(scope: string, messageId: string): number | undefined {
    const binding = this.data[scope];
    const source = binding?.replies?.[messageId];
    return source !== undefined && binding?.generations[source]?.conversationId ? source : undefined;
  }

  async saveReply(scope: string, generation: number, messageId: string): Promise<void> {
    await this.mutate(scope, binding => {
      rememberReply(binding, generation, messageId);
      return { changed: true, result: undefined };
    });
  }

  async stageDelivery(scope: string, generation: number, chunks: ChatPageNoticePart[]): Promise<void> {
    await this.mutate(scope, binding => {
      (binding.outbox ??= []).push(...chunks.map(chunk => ({ id: randomUUID(), generation, ...chunk })));
      return { changed: true, result: undefined };
    });
  }

  deliveryScopes(): string[] {
    return Object.entries(this.data).filter(([, value]) => value.outbox?.length).map(([scope]) => scope);
  }

  historyWatches(): { scope: string; watch: HistoryWatch }[] {
    return Object.entries(this.data).flatMap(([scope, binding]) =>
      (binding.historyWatches ?? []).filter(watch => watch.settledAt === undefined).map(watch => ({ scope, watch })));
  }

  historyWatch(scope: string, target: HistoryWatchTarget): HistoryWatch | undefined {
    return this.data[scope]?.historyWatches?.find(watch => matchesHistoryWatch(watch, target));
  }

  watchHistory(scope: string, target: HistoryWatchTarget): Promise<HistoryWatch> {
    return this.mutate(scope, binding => {
      const now = Date.now();
      const items = (binding.historyWatches ?? []).filter(watch => now - watch.createdAt < MESSAGE_RETENTION_MS);
      const previous = items.find(watch => matchesHistoryWatch(watch, target));
      if (previous) return { changed: false, result: previous };
      if (items.filter(watch => watch.settledAt === undefined).length >= 32) {
        throw new Error('关注的回合太多，请等待已有任务结束。');
      }
      const item = { ...target, id: randomUUID(), createdAt: now };
      binding.historyWatches = [...items, item];
      return { changed: true, result: item };
    });
  }

  updateHistoryWatch(
    scope: string, id: string,
    patch: Partial<Pick<HistoryWatch, 'observedAt' | 'status' | 'text' | 'firstAttemptAt' | 'settledAt' |
      'deliveryUnconfirmed' | 'noticeParts' | 'noticeIndex'>> | null,
  ): Promise<void> {
    return this.mutate(scope, binding => {
      const items = binding.historyWatches ?? [];
      const item = items.find(watch => watch.id === id);
      if (!item) return { changed: false, result: undefined };
      binding.historyWatches = patch
        ? items.map(watch => watch.id === id ? { ...watch, ...patch } : watch)
        : items.filter(watch => watch.id !== id);
      return { changed: true, result: undefined };
    });
  }

  pendingDelivery(scope: string): readonly Delivery[] {
    return this.data[scope]?.outbox ?? [];
  }

  beginDelivery(scope: string, id: string, now: number, force: boolean): Promise<Delivery | undefined> {
    return this.mutate(scope, binding => {
      const item = binding.outbox?.find(entry => entry.id === id);
      if (!item) return { changed: false, result: undefined };
      // Leave a margin inside Feishu's one-hour UUID deduplication window.
      if (item.firstAttemptAt !== undefined && now - item.firstAttemptAt >= FEISHU_RESULT_RETRY_MS) {
        if (!force) return { changed: false, result: undefined };
        item.id = randomUUID();
        item.firstAttemptAt = now;
      } else {
        item.firstAttemptAt ??= now;
      }
      return { changed: true, result: item };
    });
  }

  async switchDeliveryToPost(scope: string, id: string): Promise<void> {
    await this.mutate(scope, binding => {
      const item = binding.outbox?.find(entry => entry.id === id);
      if (!item?.card) return { changed: false, result: undefined };
      delete item.card;
      return { changed: true, result: undefined };
    });
  }

  async confirmDelivery(scope: string, id: string, messageId: string): Promise<void> {
    await this.mutate(scope, binding => {
      const item = binding.outbox?.find(entry => entry.id === id);
      if (!item) return { changed: false, result: undefined };
      binding.outbox = binding.outbox?.filter(entry => entry.id !== id);
      rememberReply(binding, item.generation, messageId);
      return { changed: true, result: undefined };
    });
  }

  async listSessions(
    scope: string,
    requestedPage: number,
    profileName?: (instanceId: string) => string,
    resolveTitle?: (generation: number, conversationId: string, instanceId: string) => Promise<string | undefined>,
  ): Promise<string> {
    const result = await this.listSessionPage(scope, requestedPage, profileName, resolveTitle);
    if (!result.sessions.length) return result.heading;
    const rows = result.sessions.map(session => `${session.label}${session.current ? '（当前）' : ''} · ${session.detail}`);
    const instructions = ['发送 /resume <编号> 切换会话，/rename <编号> <别名> 自定义会话名。'];
    if (result.pages > 1) instructions.push(`第 ${result.page}/${result.pages} 页，发送 /resume list <页码> 查看其他页。`);
    return [result.heading, ...rows, '', ...instructions].join('\n');
  }

  async listSessionPage(
    scope: string,
    requestedPage: number,
    profileName?: (instanceId: string) => string,
    resolveTitle?: (generation: number, conversationId: string, instanceId: string) => Promise<string | undefined>,
  ): Promise<ChatPageSessionPage> {
    const binding = this.data[scope];
    const sessions = Object.entries(binding?.generations ?? {})
      .flatMap(([key, entry]) => entry.resumeFrom === undefined && entry.conversationId && entry.target
        ? [{ number: Number(key) + 1, lastUsedAt: entry.lastUsedAt, instanceId: entry.target.browserInstanceId }]
        : [])
      .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || b.number - a.number);
    if (!binding || sessions.length === 0) return {
      heading: '还没有可恢复的 ChatPage 会话。先发送一条任务消息。', page: 1, pages: 0, sessions: [],
    };
    const current = sourceGeneration(binding, binding.generation) + 1;
    const pages = Math.ceil(sessions.length / SESSIONS_PER_PAGE);
    const page = Math.max(1, Math.min(requestedPage, pages));
    const start = (page - 1) * SESSIONS_PER_PAGE;
    const visible = sessions.slice(start, start + SESSIONS_PER_PAGE);
    if (resolveTitle) {
      for (const session of visible) {
        const entry = binding.generations[session.number - 1];
        if (!entry?.alias) {
          try {
            const title = (await resolveTitle(session.number - 1, entry!.conversationId!, session.instanceId))?.trim();
            if (title) await this.rememberTitle(scope, session.number - 1, title);
          } catch {
            // 标题查询失败（未授权历史 / 桌面离线）时沿用缓存标题或序号展示，不影响列表。
          }
        }
      }
    }
    const date = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const rows = visible.map(session => ({
      number: session.number,
      label: this.sessionLabel(scope, session.number - 1),
      detail: `${profileName ? `Profile ${profileName(session.instanceId)} · ` : ''}${session.lastUsedAt ? date.format(session.lastUsedAt) : '使用时间未记录'}`,
      current: session.number === current,
    }));
    let heading = 'ChatPage 会话 · 下一条消息将开启新会话';
    if (sessions.some(session => session.number === current)) {
      heading = `ChatPage 会话 · 当前为会话 ${current}`;
    } else if (binding.generations[binding.generation]?.attempt) {
      heading = 'ChatPage 会话 · 当前任务受理待核实';
    }
    return { heading, page, pages, sessions: rows };
  }

  async resumeSession(scope: string, messageId: string, number: number): Promise<'resumed' | 'duplicate' | 'missing'> {
    return this.mutate<'resumed' | 'duplicate' | 'missing'>(scope, binding => {
      if (Object.hasOwn(binding.messages, messageId)) return { changed: false, result: 'duplicate' };
      const source = number - 1;
      const entry = binding.generations[source];
      if (!entry?.conversationId || !entry.target || entry.resumeFrom !== undefined) return { changed: false, result: 'missing' };
      if (sourceGeneration(binding, binding.generation) !== source) {
        binding.generations[++binding.generation] = { resumeFrom: source };
        delete binding.newPending;
      }
      remember(binding, [messageId]);
      return { changed: true, result: 'resumed' };
    });
  }

  hasMessage(scope: string, messageId: string): boolean {
    return Object.hasOwn(this.data[scope]?.messages ?? {}, messageId);
  }

  /** Called only with durable proof that no submit marker was written. */
  async recoverPreparingInput(scope:string,generation:number,ids:string[],browserInstanceId?:string):Promise<boolean> {
    return this.mutate(scope,binding=>{
      const current=binding.generations[sourceGeneration(binding,generation)]??(binding.generations[generation]={browserInstanceId});
      if(current.attempt?.task||current.attempt&&current.attempt.id!==ids[0]||browserInstanceId&&current.target?.browserInstanceId&&current.target.browserInstanceId!==browserInstanceId)return {changed:false,result:false};
      if(!current.attempt&&ids.some(id=>Object.hasOwn(binding.messages,id)))return {changed:false,result:false};
      delete current.attempt;
      for(const id of ids)delete binding.messages[id];
      if(browserInstanceId&&!current.target)current.browserInstanceId=browserInstanceId;
      return {changed:true,result:true};
    });
  }

  summary(scope: string, profileName?: (instanceId: string) => string): string | undefined {
    const binding = this.data[scope];
    const current = binding?.generations[sourceGeneration(binding, binding.generation)];
    const attempt = current?.attempt;
    const pending = attempt && !attempt.task;
    const latest = pending ? undefined : binding?.latest;
    const previous = (current?.unconfirmedTasks ?? [])
      .filter(task => task.taskId !== latest?.task.taskId)
      .map(task => `任务 ${task.taskId} · 结果待核实`);
    if (pending) return ['最近一次任务的受理结果待核实', ...previous].join('\n');
    if (!latest) return previous.length ? previous.join('\n') : undefined;
    const labels: Record<string, string> = { completed: '已完成', aborted: '已中断', failed: '失败' };
    const label = latest.settled ? labels[latest.task.status] ?? '已结束' : '已受理，状态待核实';
    const profile = profileName && latest.browserInstanceId ? `Profile ${profileName(latest.browserInstanceId)} · ` : '';
    return [`${profile}任务 ${latest.task.taskId} · ${label}`, ...previous].join('\n');
  }

  turn(scope: string, generation: number, ids: string[], dispatch?: ChatPageDispatch): ChatPageTurnBinding {
    const attemptId = ids[0];
    if (!attemptId) throw new Error('ChatPage 消息缺少任务标识。');
    let selected: ChatPageTarget | undefined;
    return {
      dispatch,
      requestId: attemptId,
      browserInstanceId: this.browserInstance(scope, generation),
      prepare: async (target, full) => {
        await this.writes;
        const binding = this.data[scope];
        if (ids.some(id => Object.hasOwn(binding?.messages ?? {}, id))) return null;
        const current = binding?.generations[sourceGeneration(binding, generation)];
        const instanceId = current?.target?.browserInstanceId ?? current?.browserInstanceId;
        if ((instanceId && instanceId !== target.browserInstanceId) ||
            (current?.target && current.target.clientId !== target.clientId)) {
          throw new Error('当前会话绑定的 ChatPage 目标已变更。请恢复原目标，或使用 /resume 选择其他会话、/new 开启新会话。');
        }
        const pendingRequestId = current?.attempt && !current.attempt.task ? current.attempt.id : undefined;
        if (pendingRequestId && !full) {
          throw new Error('上一条消息的受理结果待核实。请在桌面核对，或使用 /resume 选择其他会话、/new 开启新会话。');
        }
        selected = target;
        return {
          conversationId: current?.conversationId, prior: current?.attempt?.task,
          ...(pendingRequestId ? { pendingRequestId } : {}),
        };
      },
      reconcile: (requestId, task) => this.mutate(scope, binding => {
        const current = binding.generations[sourceGeneration(binding, generation)];
        if (current?.attempt?.id !== requestId || current.attempt.task ||
            (current.conversationId && current.conversationId !== task.conversationId)) {
          return { changed: false, result: undefined };
        }
        current.conversationId = task.conversationId;
        current.lastUsedAt = Date.now();
        current.attempt.task = task;
        const settled = task.status !== 'running' && task.status !== 'needs-approval';
        if (settled) delete current.attempt;
        if (sourceGeneration(binding, binding.generation) === sourceGeneration(binding, generation)) {
          binding.latest = { task, settled, browserInstanceId: current.target?.browserInstanceId };
        }
        return { changed: true, result: undefined };
      }),
      reserve: unconfirmedPrior => this.mutate(scope, binding => {
        if (!selected) throw new Error('ChatPage 目标尚未校验。');
        const current = binding.generations[sourceGeneration(binding, generation)] ??= {};
        if (ids.some(id => Object.hasOwn(binding.messages, id))) return { changed: false, result: false };
        if (unconfirmedPrior && (current.conversationId !== unconfirmedPrior.conversationId ||
            current.target?.browserInstanceId !== selected.browserInstanceId || current.target?.clientId !== selected.clientId)) {
          throw new Error('当前 ChatPage 会话绑定已变化，请重新确认目标后再发。');
        }
        if (current.attempt) {
          const previous = current.attempt.task;
          if (!unconfirmedPrior || !previous || previous.taskId !== unconfirmedPrior.taskId ||
              previous.conversationId !== unconfirmedPrior.conversationId || previous.full !== unconfirmedPrior.full) {
            throw new Error('前一条 ChatPage 任务仍待核实。');
          }
          current.unconfirmedTasks = [
            ...(current.unconfirmedTasks ?? []), { ...previous, status: 'unconfirmed' },
          ].slice(-UNCONFIRMED_TASK_LIMIT);
        }
        current.target = selected;
        current.attempt = { id: attemptId };
        remember(binding, ids);
        if (binding.generation === generation) binding.newPending = false;
        return { changed: true, result: true };
      }),
      accepted: task => this.mutate(scope, binding => {
        const current = binding.generations[sourceGeneration(binding, generation)];
        if (current?.attempt?.id !== attemptId) throw new Error('ChatPage 委托受理记录已变化。');
        current.conversationId = task.conversationId;
        current.lastUsedAt = Date.now();
        current.attempt.task = task;
        if (sourceGeneration(binding, binding.generation) === sourceGeneration(binding, generation)) {
          binding.latest = { task, settled: false, browserInstanceId: current.target?.browserInstanceId };
        }
        return { changed: true, result: undefined };
      }),
      settled: task => this.mutate(scope, binding => {
        const current = binding.generations[sourceGeneration(binding, generation)];
        if (current?.attempt?.task?.taskId !== task.taskId) return { changed: false, result: undefined };
        delete current.attempt;
        if (sourceGeneration(binding, binding.generation) === sourceGeneration(binding, generation)) {
          binding.latest = { task, settled: true, browserInstanceId: current.target?.browserInstanceId };
        }
        return { changed: true, result: undefined };
      }),
      rejected: () => this.mutate(scope, binding => {
        const current = binding.generations[sourceGeneration(binding, generation)];
        if (current?.attempt?.id !== attemptId || current.attempt.task) return { changed: false, result: undefined };
        delete current.attempt;
        if (!current.conversationId) delete current.target;
        return { changed: true, result: undefined };
      }),
    };
  }

  private mutate<T>(scope: string, change: (binding: Binding) => { changed: boolean; result: T }): Promise<T> {
    const next = this.writes.then(async () => {
      const binding = structuredClone(this.data[scope] ?? { generation: 0, generations: {}, messages: {} });
      const { changed, result } = change(binding);
      if (changed) {
        const data = { ...this.data, [scope]: binding };
        await writeFileAtomic(this.path, JSON.stringify({ version: 1, bindings: data }) + '\n');
        this.data = data;
      }
      return result;
    });
    this.writes = next.catch(() => undefined);
    return next;
  }
}

function matchesHistoryWatch(watch: HistoryWatch, target: HistoryWatchTarget): boolean {
  return watch.browserInstanceId === target.browserInstanceId && watch.grantId === target.grantId &&
    watch.conversationId === target.conversationId && watch.runId === target.runId;
}

function rememberReply(binding: Binding, generation: number, messageId: string): void {
  const source = sourceGeneration(binding, generation);
  binding.replies = Object.fromEntries([
    ...Object.entries(binding.replies ?? {}).filter(([id]) => id !== messageId),
    [messageId, source] as const,
  ].slice(-MESSAGE_LIMIT));
}

function remember(binding: Binding, ids: string[]): void {
  const now = Date.now();
  const retained = Object.entries(binding.messages).filter(([, at]) => now - at < MESSAGE_RETENTION_MS);
  binding.messages = Object.fromEntries([...retained, ...ids.map(id => [id, now] as const)].slice(-MESSAGE_LIMIT));
}

type SessionCommand =
  | { type: 'new' }
  | { type: 'list'; page: number }
  | { type: 'resume'; number: number }
  | { type: 'usage' };

export function parseChatPageSessionCommand(message: {
  rawContentType: string;
  content: string;
  replyToMessageId?: string;
  resources: readonly unknown[];
}): SessionCommand | undefined {
  if (message.rawContentType !== 'text' || message.replyToMessageId || message.resources.length) return;
  const text = message.content.trim();
  if (text.toLowerCase() === '/new' || text === '开启新会话') return { type: 'new' };

  const match = /^\/resume(?:\s+(.+))?$/i.exec(text);
  if (!match) return;
  const arg = match[1];
  if (!arg) return { type: 'list', page: 1 };

  const list = /^list(?:\s+([1-9]\d*))?$/i.exec(arg);
  if (list) {
    const page = Number(list[1] ?? 1);
    if (Number.isSafeInteger(page)) return { type: 'list', page };
  }
  if (/^[1-9]\d*$/.test(arg)) {
    const number = Number(arg);
    if (Number.isSafeInteger(number)) return { type: 'resume', number };
  }
  return { type: 'usage' };
}
