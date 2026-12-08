import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuite/channel';
import {
  CHATPAGE_TASK_STATUS,
  browserInstanceLabel,
  describeBrowserTarget,
  describeChatPageError,
  isChatPageTaskActive,
  type BrowserInstance,
  type ChatPageAdapter,
  type ChatPageBrowserTarget,
  type ChatPageStepDetail,
  type ChatPageTask,
} from '../agent/chatpage/adapter';
import { parseChatPageSessionCommand, type ChatPageContinuations, type ChatPageTabSelection, type ChatPageDispatch } from '../agent/chatpage/continuations';
import type { AgentEvent } from '../agent/types';
import { planChatPageNotices } from '../card/chatpage-markdown';
import { forgetManagedCard, sendManagedCard, updateManagedCard } from '../card/managed';
import { CHATPAGE_PROFILE_INSTANCE } from '../config/profile-schema';
import { log } from '../core/logger';
import type { ActiveRuns } from './active-runs';
import { ChatPageHistory } from './chatpage-history';
import { sendChatPageNotice } from './chatpage-notice';

type Choice = { tab: ChatPageTabSelection } | { actionId: string; label: string } | { profile: { instanceId: string } };
type Enqueue = (message: NormalizedMessage, dispatch: ChatPageDispatch, generation?: number) => void;

interface Menu {
  scope: string;
  instanceId?: string;
  command: string;
  items: Choice[];
  expires: number;
  recoveryId?: string;
  pages?: number;
}

interface ProjectMenu {
  scope: string;
  instanceId?: string;
  generation: number;
  workspaceIds: string[];
  expires: number;
}

interface SessionMenu {
  scope: string;
  numbers: number[];
  pages: number;
  expires: number;
}

interface TabRecovery {
  scope: string;
  generation: number;
  instanceId?: string;
  workspaceId?: string;
  message: NormalizedMessage;
  expires: number;
}

const PAGE_SIZE = 8;
const MENU_TTL_MS = 10 * 60_000;
const TASK_STATUS_COLORS: Record<ChatPageTask['status'], string> = {
  running: 'blue',
  'needs-approval': 'orange',
  completed: 'green',
  failed: 'red',
  aborted: 'grey',
};

function browserGatewayStatus(queried: boolean, instance?: BrowserInstance): string {
  if (!queried) return '网关状态未知';
  if (instance?.idConflict || instance?.connectionError) return '网关连接异常';
  if (instance?.draining) return '网关更新中';
  return instance?.online ? '网关在线' : '网关离线';
}

export class ChatPageMobile {
  private readonly menus = new Map<string, Menu>();
  private readonly projectMenus = new Map<string, ProjectMenu>();
  private readonly sessionMenus = new Map<string, SessionMenu>();
  private readonly tabRecoveries = new Map<string, TabRecovery>();
  private readonly taskCards = new Map<string, { scope: string; runScope: string; runId: string }>();
  private readonly deliveries = new Map<string, Promise<number>>();
  private readonly history: ChatPageHistory;

  constructor(
    private readonly channel: LarkChannel,
    private readonly agent: ChatPageAdapter,
    private readonly sessions: ChatPageContinuations,
    private readonly activeRuns: ActiveRuns,
    private readonly authorizedChat: (scope: string) => string | undefined,
  ) {
    this.history = new ChatPageHistory(channel, agent, sessions, authorizedChat);
  }

  selectedBrowser(scope: string, generation?: number): string | undefined {
    return this.sessions.browserInstance(scope, generation) ?? this.agent.browserProfiles()[0]?.instanceId;
  }

  selectedTab(scope: string, generation?: number): ChatPageTabSelection | undefined {
    return this.sessions.selectedTab(scope, this.selectedBrowser(scope, generation));
  }

  async takeTaskTab(scope: string, generation?: number): Promise<ChatPageTabSelection | undefined> {
    return this.agent.fullDelegation
      ? this.sessions.takeNextTaskTab(scope, this.selectedBrowser(scope, generation))
      : this.selectedTab(scope, generation);
  }

  private async selectTaskTab(scope: string, tab: ChatPageTabSelection): Promise<string> {
    await this.sessions.selectTab(scope, tab, tab.browserInstanceId, this.agent.fullDelegation);
    return this.agent.fullDelegation ? `下一条文本任务将使用网页 ${tab.tabId}。` : `后续任务将使用网页 ${tab.tabId}。`;
  }

  async command(msg: NormalizedMessage, scope: string, enqueue: Enqueue): Promise<boolean> {
    if (msg.rawContentType !== 'text' || msg.replyToMessageId || msg.resources.length) return false;
    if (await this.history.command(msg, scope, this.selectedBrowser(scope))) return true;
    const sessionCommand = parseChatPageSessionCommand(msg);
    if (sessionCommand?.type === 'list') {
      try {
        await this.showSessions(msg, scope, sessionCommand.page);
      } catch (error) {
        log.fail('chatpage-session-menu', error);
        await this.channel.send(msg.chatId, { text: '暂时无法读取会话，请稍后重试。' }, { replyTo: msg.messageId });
      }
      return true;
    }
    const match = /^\/(profiles|profile|tabs|tab|shot|projects|project|actions|action|pin-action|unpin-action|rename|resend|task)(?:\s+(.+))?$/i.exec(msg.content.trim());
    if (!match) return false;
    const name = match[1]!.toLowerCase();
    const arg = match[2] ?? '';
    const reply = (text: string) => this.channel.send(msg.chatId, { text }, { replyTo: msg.messageId });
    const instanceId = this.selectedBrowser(scope);
    try {
      switch (name) {
        case 'profiles':
        case 'profile': {
          if (name === 'profiles' || !arg) {
            await this.showProfiles(msg, scope, instanceId, name === 'profiles' ? parsePage(arg) : 1);
            break;
          }
          const profile = this.agent.browserProfiles().find(entry => entry.name === arg.toLowerCase());
          if (!profile?.instanceId) {
            await reply('找不到这个浏览器 Profile。发送 /profiles 查看已配置的目标。');
            break;
          }
          const selected = await this.switchBrowserProfile(scope, msg.messageId, profile.instanceId);
          if (selected) await reply(selected);
          break;
        }
        case 'tabs':
          await this.showTabs(msg, scope, instanceId, parsePage(arg));
          break;
        case 'tab':
          if (arg === 'default') {
            await this.sessions.selectTab(scope, undefined, instanceId);
            await reply(this.agent.fullDelegation ? '已清除网页选择，下一条任务将沿用项目。' : '已恢复 Bridge 配置里的默认标签页。');
            break;
          }
          if (!/^[1-9]\d*$/.test(arg)) {
            await reply('发送 /tabs 查看标签页，或使用 /tab <标签页 ID>。');
            break;
          }
          {
            const { identity, tabs } = await this.agent.listTabs(instanceId);
            const tab = tabs.find(t => t.id === Number(arg));
            if (!tab) {
              await reply('该标签页已不可用，请重新发送 /tabs。');
              break;
            }
            await reply(await this.selectTaskTab(scope, { ...identity, tabId: tab.id }));
          }
          break;
        case 'projects':
        case 'project': {
          if (name === 'projects' || !arg) {
            await this.showProjects(msg, scope, instanceId);
            break;
          }
          const projects = await this.agent.listWorkspaces(instanceId);
          const matchingNames = projects.filter(project => project.name === arg);
          const chosen = projects.find(project => project.id === arg) ?? (matchingNames.length === 1 ? matchingNames[0] : undefined);
          if (!chosen) {
            await reply(matchingNames.length > 1
              ? '有多个同名项目，请发送 /projects 查看并使用项目 ID。'
              : '找不到该项目，请发送 /projects 查看。');
            break;
          }
          await this.sessions.selectWorkspace(scope, chosen.id);
          await reply(`当前会话的后续任务将使用 ${chosen.name}。`);
          break;
        }
        case 'shot': {
          const image = await this.agent.screenshot(this.selectedTab(scope), instanceId);
          await this.channel.send(msg.chatId, { image: { source: image } }, { replyTo: msg.messageId });
          break;
        }
        case 'actions':
          await this.showActions(msg, scope, instanceId, parsePage(arg));
          break;
        case 'action': {
          if (!arg || arg.length > 100) {
            await reply('发送 /actions 查看动作，或使用 /action <ChatPage 动作名称或 ID>。');
            break;
          }
          enqueue({ ...msg, content: arg }, { tab: this.selectedTab(scope), actionId: arg });
          break;
        }
        case 'pin-action':
        case 'unpin-action': {
          if (!arg || arg.length > 100) {
            await reply(`发送 /${name} <ChatPage 动作名称或 ID>。`);
            break;
          }
          const pinned = name === 'pin-action';
          await this.sessions.pinAction(scope, arg, pinned, this.actionPreferences(instanceId));
          await reply(pinned ? '已添加到 /actions 菜单。' : '已从 /actions 菜单移除。');
          break;
        }
        case 'rename': {
          const args = /^([1-9]\d*)\s+(.{1,40})$/u.exec(arg);
          if (!args) {
            await reply('发送 /rename <会话编号> <别名>，别名最多 40 个字符。');
            break;
          }
          const renamed = await this.sessions.renameSession(scope, Number(args[1]), args[2]!);
          await reply(renamed ? `已为会话 ${args[1]} 设置别名。` : '找不到该会话，请发送 /resume 查看。');
          break;
        }
        case 'task': {
          const current = this.sessions.summary(scope, id => this.agent.browserProfileName(id)) ?? '还没有已确认的任务。';
          const profile = this.agent.browserProfileName(instanceId);
          const conversationId = this.sessions.currentConversationId(scope);
          const turn = conversationId && instanceId
            ? await this.agent.conversationTurnSummary(instanceId, conversationId).catch(() => undefined)
            : undefined;
          const lines = [`当前浏览器 Profile：${profile}`, current, ...(turn ? [turn] : [])];
          await this.channel.send(msg.chatId, { card: card('ChatPage 任务', lines.map(line => plain(line))) }, { replyTo: msg.messageId });
          break;
        }
        case 'resend': {
          if (arg && arg !== 'force') {
            await reply('发送 /resend 补发待发送结果。');
            break;
          }
          const remaining = await this.flush(scope, arg === 'force');
          await reply(remaining
            ? `仍有 ${remaining} 条待确认。若上次发送已超过飞书去重时限，请先核对聊天；确认缺失后可发送 /resend force。`
            : '当前没有待发送的结果。');
          break;
        }
      }
    } catch (error) {
      log.fail('chatpage-mobile-command', error, { command: name });
      await reply(describeChatPageError(error));
    }
    return true;
  }

  async callback(
    evt: CardActionEvent,
    scope: string,
    enqueue: Enqueue,
  ): Promise<void> {
    const value = evt.action.value as { chatpage?: string; index?: number } | undefined;
    if (!value) return;
    if (value.chatpage === 'history') {
      await this.history.callback(evt, scope, value.index);
      return;
    }
    const reply = (text: string) => this.channel.send(evt.chatId, { text }, { replyTo: evt.messageId });
    if (value.chatpage === 'resume' || value.chatpage === 'resume-page') {
      const menu = this.sessionMenus.get(evt.messageId);
      if (!menu || menu.scope !== scope || menu.expires < Date.now()) {
        await reply('会话菜单已过期，请重新发送 /resume。');
        return;
      }
      try {
        if (value.chatpage === 'resume-page') {
          if (Number.isSafeInteger(value.index) && value.index! >= 1 && value.index! <= menu.pages) {
            await this.showSessions(evt, scope, value.index!);
          }
          return;
        }
        const option = evt.action.option;
        if (!option || !/^[1-9]\d*$/.test(option)) return;
        const number = Number(option);
        if (!menu.numbers.includes(number)) return;
        const token = (evt.raw as { token?: string } | undefined)?.token;
        const selectionId = `resume:${evt.messageId}:${token ?? `${this.sessions.generation(scope)}:${number}`}`;
        const result = await this.sessions.resumeSession(scope, selectionId, number);
        if (result === 'missing') {
          await reply('该会话已不可用，请重新发送 /resume。');
        } else if (result === 'resumed') {
          const name = this.sessions.sessionDisplayName(scope, number);
          const profile = this.agent.browserProfileName(this.selectedBrowser(scope));
          await reply(`下一条消息将继续会话 ${number}${name ? `「${name}」` : ''}（${profile}）。已收到的任务仍在原会话中处理。`);
        }
      } catch (error) {
        log.fail('chatpage-session-select', error);
        await reply('暂时无法读取或保存会话，请稍后重试。');
      }
      return;
    }
    if (value.chatpage === 'project') {
      const menu = this.projectMenus.get(evt.messageId);
      if (!menu || menu.scope !== scope || menu.expires < Date.now()) {
        await reply('项目菜单已过期，请重新发送 /projects。');
        return;
      }
      const isCurrent = () => menu.instanceId === this.selectedBrowser(scope) &&
        menu.generation === this.sessions.generation(scope);
      if (!isCurrent()) {
        await reply('浏览器 Profile 或会话已切换，请重新发送 /projects。');
        return;
      }
      const workspaceId = evt.action.option;
      if (!workspaceId || !menu.workspaceIds.includes(workspaceId)) return;
      try {
        const projects = await this.agent.listWorkspaces(menu.instanceId);
        if (!isCurrent()) {
          await reply('浏览器 Profile 或会话已切换，请重新发送 /projects。');
          return;
        }
        const chosen = projects.find(project => project.id === workspaceId);
        if (!chosen) {
          await reply('该项目已不可用，请重新发送 /projects。');
          return;
        }
        await this.sessions.selectWorkspace(scope, chosen.id);
        await reply(`已切换到项目「${chosen.name}」，当前会话的后续任务将使用该项目。`);
      } catch (error) {
        log.fail('chatpage-project-select', error);
        await reply(describeChatPageError(error));
      }
      return;
    }
    if (value.chatpage === 'stop') {
      const task = this.taskCards.get(evt.messageId);
      if (!task || task.scope !== scope || this.activeRuns.get(task.runScope)?.run.runId !== task.runId) {
        await reply('该卡片对应的任务已结束或状态暂不可确认。');
      } else {
        this.activeRuns.interrupt(task.runScope);
        await reply('已请求停止，等待 ChatPage 确认。');
      }
      return;
    }
    if (value.chatpage === 'follow') {
      const generation = this.sessions.repliedGeneration(scope, evt.messageId);
      if (generation === undefined) return;
      // A button starts no run, and repeat clicks on the same card are safe.
      const token = (evt.raw as { token?: string } | undefined)?.token;
      const outcome = await this.sessions.resumeSession(scope, `follow:${evt.messageId}:${token ?? ''}`, generation + 1);
      if (outcome === 'resumed') {
        await reply(`接下来发送的消息将继续${this.sessions.sessionLabel(scope, generation)}（${this.agent.browserProfileName(this.selectedBrowser(scope, generation))}）。`);
      }
      return;
    }
    if (value.chatpage === 'recovery-project' || value.chatpage === 'recovery-tabs') {
      const recoveryId = this.menus.get(evt.messageId)?.recoveryId ?? evt.messageId;
      const recovery = this.getTabRecovery(recoveryId, scope);
      if (!recovery) {
        await reply('这次重试已使用或已过期。你可以重新发送原消息。');
        return;
      }
      if (value.chatpage === 'recovery-project') {
        this.retryTask(recoveryId, recovery, enqueue);
      } else {
        const page = Number.isSafeInteger(value.index) && value.index! > 0 ? value.index! : 1;
        await this.showTabs({ ...recovery.message, messageId: evt.messageId }, scope, recovery.instanceId, page, recoveryId)
          .catch(error => reply(describeChatPageError(error)));
      }
      return;
    }
    if (value.chatpage === 'menu-page') {
      const menu = this.menus.get(evt.messageId);
      if (!menu || menu.scope !== scope || menu.expires < Date.now()) {
        await reply(`菜单已过期，请重新发送 ${menu?.command ?? '对应命令'}。`);
        return;
      }
      if (!Number.isSafeInteger(value.index) || value.index! < 1 || value.index! > (menu.pages ?? 0)) return;
      const page = value.index!;
      const rerender = menu.command === '/profiles'
        ? this.showProfiles(evt, scope, menu.instanceId, page)
        : menu.command === '/actions'
          ? this.showActions(evt, scope, menu.instanceId, page)
          : Promise.resolve();
      await rerender.catch(error => reply(describeChatPageError(error)));
      return;
    }
    if (value.chatpage !== 'choose' && value.chatpage !== 'tab-select' && value.chatpage !== 'tab-page') return;
    const menu = this.menus.get(evt.messageId);
    if (!menu || menu.scope !== scope || menu.expires < Date.now()) {
      await reply(`菜单已过期，请重新发送 ${menu?.command ?? '对应命令'}。`);
      return;
    }
    const recovery = menu.recoveryId ? this.getTabRecovery(menu.recoveryId, scope) : undefined;
    if (menu.recoveryId && !recovery) {
      await reply('这次重试已使用或已过期。你可以重新发送原消息。');
      return;
    }
    if (value.chatpage === 'tab-page') {
      if (menu.command !== '/tabs' || !Number.isSafeInteger(value.index) || value.index! < 1 || value.index! > (menu.pages ?? 0)) return;
      if (menu.instanceId !== this.selectedBrowser(scope, recovery?.generation)) {
        await reply('浏览器 Profile 已切换，请重新发送 /tabs。');
        return;
      }
      await this.showTabs(evt, scope, menu.instanceId, value.index!, menu.recoveryId)
        .catch(error => reply(describeChatPageError(error)));
      return;
    }
    const index = value.chatpage === 'tab-select'
      ? menu.items.findIndex(item => 'tab' in item && String(item.tab.tabId) === evt.action.option)
      : value.chatpage === 'choose' ? optionIndex(evt.action.option) : value.index;
    if (!Number.isSafeInteger(index)) return;
    const selected = menu.items[index!];
    if (!selected) return;
    if ('profile' in selected) {
      const result = await this.switchBrowserProfile(scope, evt.messageId, selected.profile.instanceId);
      if (result) await reply(result);
      return;
    }
    if (menu.instanceId !== this.selectedBrowser(scope, recovery?.generation)) {
      await reply(`浏览器 Profile 已切换，请重新发送 ${menu.command}。`);
      return;
    }
    if ('tab' in selected) {
      // Recheck the pinned browser and the tab against the current gateway.
      const listing = await this.agent.listTabs(menu.instanceId).catch(async error => {
        await reply(describeChatPageError(error));
        return undefined;
      });
      if (!listing) return;
      const { identity, tabs } = listing;
      if (selected.tab.clientId !== identity.clientId || selected.tab.browserInstanceId !== identity.browserInstanceId ||
          !tabs.some(tab => tab.id === selected.tab.tabId)) {
        await reply('该标签页已不可用，请重新发送 /tabs。');
        return;
      }
      if (menu.recoveryId && recovery) {
        this.retryTask(menu.recoveryId, recovery, enqueue, selected.tab);
      } else {
        await reply(await this.selectTaskTab(scope, selected.tab));
      }
      return;
    }
    enqueue({
      messageId: `action:${evt.messageId}:${index}`,
      chatId: evt.chatId,
      chatType: 'p2p',
      senderId: evt.operator.openId,
      senderName: evt.operator.name ?? '',
      content: selected.label,
      rawContentType: 'text',
      resources: [],
      mentionedBot: false,
      mentions: [],
      mentionAll: false,
      createTime: Date.now(),
    }, { tab: this.selectedTab(scope), actionId: selected.actionId, replyTo: evt.messageId });
  }

  private getTabRecovery(id: string, scope: string): TabRecovery | undefined {
    const recovery = this.tabRecoveries.get(id);
    if (recovery?.scope === scope && recovery.expires >= Date.now() &&
        recovery.instanceId === this.selectedBrowser(scope, recovery.generation)) return recovery;
  }

  private retryTask(id: string, recovery: TabRecovery, enqueue: Enqueue, tab?: ChatPageTabSelection): void {
    if (!this.tabRecoveries.delete(id)) return;
    enqueue({
      ...recovery.message,
      messageId: `retry:${id}`,
      replyToMessageId: undefined,
    }, { tab, workspaceId: recovery.workspaceId, replyTo: id }, recovery.generation);
  }

  private async offerTabRecovery(replyTo: string, recovery: TabRecovery): Promise<boolean> {
    const { messageId } = await this.channel.send(recovery.message.chatId, {
      card: card('所选网页已不可用', [
        plain('原消息尚未开始执行。请选择其他网页，或沿用原项目重试。'),
        button('重新选网页', { chatpage: 'recovery-tabs' }),
        button('仅使用项目继续', { chatpage: 'recovery-project' }),
      ]),
    }, { replyTo });
    if (!messageId) return false;
    this.tabRecoveries.set(messageId, recovery);
    for (const [id, item] of this.tabRecoveries) {
      if (item.expires < Date.now() || this.tabRecoveries.size > 64) this.tabRecoveries.delete(id);
    }
    return true;
  }

  task(input: {
    scope: string; generation: number; runScope: string; runId: string; chatId: string; replyTo: string;
    showCard: boolean; message: NormalizedMessage; workspaceId?: string;
  }) {
    const startedAt = Date.now();
    let cardId: string | undefined;
    let lastTask: ChatPageTask | undefined;
    let tabUnavailable = false;
    let lastRendered = '';
    let writes = Promise.resolve();
    const instanceId = this.selectedBrowser(input.scope, input.generation);
    const selected = instanceId ? { alias: this.agent.browserProfileName(instanceId), instanceId } : undefined;
    let profile = selected ? describeBrowserTarget(selected.alias, selected.instanceId, undefined) : '浏览器目标未确认';
    let cardProfile = selected ? describeTaskTarget(selected) : profile;
    const label = () => `${this.sessions.sessionLabel(input.scope, input.generation)} · Profile ${profile}`;
    const update = (task: ChatPageTask, problem?: string) => {
      if (!input.showCard) return;
      const status = problem ? '状态待核实' : CHATPAGE_TASK_STATUS[task.status];
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      const elements = [
        plain(`${this.sessions.sessionLabel(input.scope, input.generation)} · Profile ${cardProfile}`),
        plain(task.taskId),
        {
          tag: 'div',
          text: {
            tag: 'plain_text',
            content: `${status} · 耗时 ${elapsed} 秒`,
            text_color: problem ? 'purple' : TASK_STATUS_COLORS[task.status],
          },
        },
      ];
      const reason = problem ?? task.reason;
      if (reason) elements.push(plain(reason.slice(0, 350)));
      const active = !problem && isChatPageTaskActive(task);
      const steps = validSteps(task);
      if (steps.length > 0) {
        const count = `已执行 ${steps.length} 步`;
        elements.push(active || problem ? plain(count) : stepPanel(count, steps, task.stepDetails));
      }
      const follow = button('继续追问', { chatpage: 'follow' });
      elements.push(active ? {
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        columns: [button('停止', { chatpage: 'stop' }), follow].map(action => ({
          tag: 'column',
          width: 'auto',
          elements: [action],
        })),
      } : follow);
      const next = card('ChatPage 任务', elements);
      const fingerprint = JSON.stringify(next);
      if (lastRendered === fingerprint) return;
      lastRendered = fingerprint;
      writes = writes.then(async () => {
        if (cardId) {
          await updateManagedCard(this.channel, cardId, next);
          return;
        }
        const sent = await sendManagedCard(this.channel, input.chatId, next, { replyTo: input.replyTo });
        if (!sent.messageId) return;
        cardId = sent.messageId;
        this.taskCards.set(cardId, { scope: input.scope, runScope: input.runScope, runId: input.runId });
        await this.sessions.saveReply(input.scope, input.generation, cardId);
      }).catch(error => log.fail('chatpage-task-card', error));
    };
    return {
      observe: (event: AgentEvent) => {
        if (event.type === 'chatpage_task') {
          lastTask = event.task;
          profile = event.browser ?? profile;
          cardProfile = event.browserTarget ? describeTaskTarget(event.browserTarget) : event.browser ?? cardProfile;
          update(event.task);
        } else if (event.type === 'error') {
          tabUnavailable = !lastTask && event.chatpageRecovery === 'tab-unavailable';
          if (lastTask && isChatPageTaskActive(lastTask)) update(lastTask, event.message);
        }
      },
      deliver: async (body: string) => {
        const offeredRecovery = tabUnavailable && await this.offerTabRecovery(input.replyTo, {
          scope: input.scope, generation: input.generation, instanceId, workspaceId: input.workspaceId,
          message: input.message, expires: Date.now() + MENU_TTL_MS,
        }).catch(error => {
          log.fail('chatpage-tab-recovery', error);
          return false;
        });
        if (!offeredRecovery && body.trim()) {
          const chunks = planChatPageNotices(body, lastTask ? label() + ' · ' + lastTask.taskId : label());
          await this.sessions.stageDelivery(input.scope, input.generation, chunks);
          void this.flush(input.scope);
        }
        void writes.finally(() => {
          if (cardId) {
            this.taskCards.delete(cardId);
            forgetManagedCard(cardId);
          }
        });
      },
    };
  }

  recover(): void {
    for (const scope of this.sessions.deliveryScopes()) void this.flush(scope);
    this.history.recover();
  }

  close(): Promise<void> {
    return this.history.close();
  }

  private flush(scope: string, force = false): Promise<number> {
    const existing = this.deliveries.get(scope);
    if (existing) return force ? existing.then(() => this.flush(scope, true)) : existing;
    const run = this.sendPending(scope, force)
      .catch(error => {
        log.fail('chatpage-result-delivery', error);
        return this.sessions.pendingDelivery(scope).length;
      })
      .finally(() => { this.deliveries.delete(scope); });
    this.deliveries.set(scope, run);
    return run;
  }

  private async sendPending(scope: string, force: boolean): Promise<number> {
    const skipped = new Set<string>();
    for (;;) {
      const item = this.sessions.pendingDelivery(scope).find(candidate => !skipped.has(candidate.id));
      if (!item) break;
      const chatId = this.authorizedChat(scope);
      const api = this.channel.rawClient.im?.v1?.message;
      if (!chatId || !api || this.channel.getConnectionStatus()?.state !== 'connected') break;
      const delivery = await this.sessions.beginDelivery(scope, item.id, Date.now(), force);
      if (!delivery) {
        skipped.add(item.id);
        continue;
      }
      const messageId = await sendChatPageNotice(this.channel, chatId, delivery.id, delivery,
        () => this.sessions.switchDeliveryToPost(scope, delivery.id));
      await this.sessions.confirmDelivery(scope, delivery.id, messageId);
    }
    return this.sessions.pendingDelivery(scope).length;
  }

  private actionPreferences(instanceId?: string): string | undefined {
    return instanceId === this.agent.browserProfiles()[0]?.instanceId ? undefined : instanceId;
  }

  private async showProjects(msg: NormalizedMessage, scope: string, instanceId?: string): Promise<void> {
    const generation = this.sessions.generation(scope);
    const projects = await this.agent.listWorkspaces(instanceId);
    if (!projects.length) {
      await this.channel.send(msg.chatId, { text: '请先在 ChatPage 注册工作目录。' }, { replyTo: msg.messageId });
      return;
    }
    const selectedId = this.sessions.selectedWorkspace(scope, generation);
    const selected = projects.find(project => project.id === selectedId);
    const names = projects.map(project => project.name);
    const { messageId } = await this.channel.send(msg.chatId, {
      card: card('选择 ChatPage 项目', [
        plain('选中项目后自动切换并发送确认，当前会话的后续任务将使用该项目。'),
        {
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: '选择项目，立即切换' },
          width: 'fill',
          ...(selected ? { initial_option: selected.id } : {}),
          options: projects.map(project => ({
            text: { tag: 'plain_text', content: [
              project.name,
              project.isDefault ? '（默认）' : '',
              names.indexOf(project.name) !== names.lastIndexOf(project.name) ? ` · ${project.id}` : '',
            ].join('') },
            value: project.id,
          })),
          behaviors: [{ type: 'callback', value: { chatpage: 'project' } }],
        },
        plain('也可使用 /project <项目名称或 ID>。'),
      ]),
    }, { replyTo: msg.messageId });
    if (messageId) this.projectMenus.set(messageId, {
      scope, instanceId, generation, workspaceIds: projects.map(project => project.id), expires: Date.now() + MENU_TTL_MS,
    });
    for (const [id, menu] of this.projectMenus) {
      if (menu.expires < Date.now() || this.projectMenus.size > 64) this.projectMenus.delete(id);
    }
  }

  private async showSessions(msg: Pick<NormalizedMessage, 'chatId' | 'messageId'>, scope: string, page: number): Promise<void> {
    const titles = new Map<string, Record<string, string>>();
    const result = await this.sessions.listSessionPage(scope, page, instanceId => this.agent.browserProfileName(instanceId),
      async (_generation, conversationId, instanceId) => {
        let map = titles.get(instanceId);
        if (!map) {
          map = await this.agent.sessionTitles(instanceId).catch(() => ({}));
          titles.set(instanceId, map);
        }
        return map[conversationId];
      });
    if (!result.sessions.length) {
      await this.channel.send(msg.chatId, { text: result.heading }, { replyTo: msg.messageId });
      return;
    }
    const current = result.sessions.find(session => session.current);
    const navigation = [
      ...(result.page > 1 ? [button('上一页', { chatpage: 'resume-page', index: result.page - 1 })] : []),
      ...(result.page < result.pages ? [button('下一页', { chatpage: 'resume-page', index: result.page + 1 })] : []),
    ];
    const { messageId } = await this.channel.send(msg.chatId, {
      card: card('选择 ChatPage 会话', [
        plain('选中后切换到对应会话和浏览器 Profile，并发送确认。'),
        {
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: '选择会话，立即切换' },
          width: 'fill',
          ...(current ? { initial_option: String(current.number) } : {}),
          options: result.sessions.map(session => ({
            text: { tag: 'plain_text', content: `${session.label} · ${session.detail}` },
            value: String(session.number),
          })),
          behaviors: [{ type: 'callback', value: { chatpage: 'resume' } }],
        },
        ...(navigation.length ? [{
          tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
          columns: navigation.map(action => ({ tag: 'column', width: 'auto', elements: [action] })),
        }] : []),
        plain(`第 ${result.page}/${result.pages} 页。也可发送 /resume <编号> 切换，/rename <编号> <别名> 自定义会话名。`),
      ]),
    }, { replyTo: msg.messageId });
    if (messageId) this.sessionMenus.set(messageId, {
      scope, numbers: result.sessions.map(session => session.number),
      pages: result.pages, expires: Date.now() + MENU_TTL_MS,
    });
    for (const [id, menu] of this.sessionMenus) {
      if (menu.expires < Date.now() || this.sessionMenus.size > 64) this.sessionMenus.delete(id);
    }
  }

  private async showProfiles(msg: Pick<NormalizedMessage, 'chatId' | 'messageId'>, scope: string, instanceId: string | undefined, page: number): Promise<void> {
    const profiles = this.agent.browserProfiles().flatMap(profile =>
      profile.instanceId ? [{ name: profile.name, id: profile.instanceId }] : []);
    if (!profiles.length) {
      await this.channel.send(msg.chatId, { text: '当前没有配置浏览器 Profile。' }, { replyTo: msg.messageId });
      return;
    }
    const instances = await this.agent.browserInstances().catch(() => undefined);
    const rows = profiles.map(profile => {
      const instance = instances?.find(entry => entry?.id === profile.id);
      const label = browserInstanceLabel(instance?.label) || profile.name;
      const status = browserGatewayStatus(instances !== undefined, instance);
      return {
        label: `${profile.id === instanceId ? '当前 · ' : ''}${label} · ${status} · ${profile.id.slice(-8)}`,
        value: { profile: { instanceId: profile.id } } as Choice,
        current: profile.id === instanceId,
      };
    });
    const pageRows = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const current = pageRows.findIndex(row => row.current);
    await this.showMenu(msg, scope, '选择浏览器 Profile',
      pageRows.map(row => ({ label: row.label, value: row.value })),
      page, rows.length, '/profiles', undefined, undefined,
      current >= 0 ? String((page - 1) * PAGE_SIZE + current) : undefined);
  }

  private async switchBrowserProfile(scope: string, messageId: string, instanceId: string): Promise<string | undefined> {
    const profiles = this.agent.browserProfiles();
    const profile = profiles.find(entry => entry.instanceId === instanceId);
    if (!profile?.instanceId) return '这个浏览器 Profile 已从配置移除。请重新发送 /profiles。';
    const result = await this.sessions.switchBrowserProfile(scope, messageId, instanceId, profiles[0]?.instanceId);
    if (result === 'duplicate') return undefined;
    const instances = await this.agent.browserInstances().catch(() => undefined);
    const target = instances?.find(entry => entry?.id === instanceId);
    const status = browserGatewayStatus(instances !== undefined, target);
    const actual = describeBrowserTarget(profile.name, instanceId, target?.label);
    const selected = result === 'switched' ? '已选中' : '当前目标';
    const next = result === 'switched' && status === '网关在线' ? '\n下一条消息会在此浏览器开启新会话。' : '';
    return `${selected} ${actual} · ${status}。${next}`;
  }

  private async showTabs(msg: Pick<NormalizedMessage, 'chatId' | 'messageId'>, scope: string, instanceId: string | undefined, page: number, recoveryId?: string): Promise<void> {
    const { identity, tabs } = await this.agent.listTabs(instanceId);
    if (!tabs.length) {
      await this.channel.send(msg.chatId, { text: '当前窗口没有可选网页标签。' }, { replyTo: msg.messageId });
      return;
    }
    const selected = this.agent.fullDelegation ? this.sessions.nextTaskTab(scope, instanceId) : this.sessions.selectedTab(scope, instanceId);
    const rows = tabs.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const pages = Math.ceil(tabs.length / PAGE_SIZE);
    const current = rows.find(tab => tab.id === selected?.tabId);
    const navigation = [
      ...(page > 1 ? [button('上一页', { chatpage: 'tab-page', index: page - 1 })] : []),
      ...(page < pages ? [button('下一页', { chatpage: 'tab-page', index: page + 1 })] : []),
    ];
    const description = recoveryId ? '选择网页后，将在原会话中重试原消息。'
      : this.agent.fullDelegation ? '选中的网页仅用于下一条文本任务。' : '选择后，后续任务将使用该网页。';
    const { messageId } = await this.channel.send(msg.chatId, {
      card: card(`选择目标标签页 · ${this.agent.browserProfileName(instanceId)}`, [
        plain(description),
        ...(rows.length ? [{
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: '选择网页标签页' },
          width: 'fill',
          ...(current ? { initial_option: String(current.id) } : {}),
          options: rows.map(tab => ({
            text: { tag: 'plain_text', content: `${tab.id} · ${tab.title || tab.host}` },
            value: String(tab.id),
          })),
          behaviors: [{ type: 'callback', value: { chatpage: 'tab-select' } }],
        }] : [plain(`没有这一页。请输入 1–${pages} 之间的页码。`)]),
        ...(navigation.length ? [{
          tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
          columns: navigation.map(action => ({ tag: 'column', width: 'auto', elements: [action] })),
        }] : []),
        plain(recoveryId ? `第 ${page}/${pages} 页` : `第 ${page}/${pages} 页。也可发送 /tabs <页码> 或 /tab <标签页 ID>。`),
      ]),
    }, { replyTo: msg.messageId });
    if (messageId) this.menus.set(messageId, {
      scope, instanceId, command: '/tabs', items: rows.map(tab => ({ tab: { ...identity, tabId: tab.id } })),
      expires: Date.now() + MENU_TTL_MS, recoveryId, pages,
    });
    for (const [id, menu] of this.menus) {
      if (menu.expires < Date.now() || this.menus.size > 64) this.menus.delete(id);
    }
  }

  private async showActions(msg: Pick<NormalizedMessage, 'chatId' | 'messageId'>, scope: string, instanceId: string | undefined, page: number): Promise<void> {
    const pinned = this.sessions.pinnedActions(scope, this.actionPreferences(instanceId));
    let listing: { id: string; label: string }[] = [];
    let problem: string | undefined;
    try {
      listing = await this.agent.listQuickActions(instanceId);
    } catch (error) {
      problem = describeChatPageError(error);
    }
    const actions = new Map(listing.map(action => [action.id, action.label]));
    for (const name of pinned) {
      if (!listing.some(action => action.label === name)) actions.set(name, actions.get(name) ?? name);
    }
    if (!actions.size) {
      const text = problem
        ? '当前无法从 ChatPage 读取动作列表。发送 /pin-action <ChatPage 动作名称> 添加到飞书菜单，或用 /action <名称> 直接运行。'
        : 'ChatPage 没有可通过网关运行的快捷动作。';
      await this.channel.send(msg.chatId, { text }, { replyTo: msg.messageId });
      return;
    }
    const rows = Array.from(actions, ([id, label]) => ({ id, label })).slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    await this.showMenu(msg, scope, `运行 ChatPage 快捷动作 · ${this.agent.browserProfileName(instanceId)}`, rows.map(action => ({
      label: action.label,
      value: { actionId: action.id, label: action.label },
    })), page, actions.size, '/actions');
  }

  private async showMenu(
    msg: Pick<NormalizedMessage, 'chatId' | 'messageId'>, scope: string, title: string, rows: { label: string; value: Choice }[],
    page: number, size: number, command: string, recoveryId?: string, instanceId = this.selectedBrowser(scope),
    initial?: string,
  ): Promise<void> {
    const pages = Math.ceil(size / PAGE_SIZE);
    const navigation = [
      ...(page > 1 ? [button('上一页', { chatpage: 'menu-page', index: page - 1 })] : []),
      ...(page < pages ? [button('下一页', { chatpage: 'menu-page', index: page + 1 })] : []),
    ];
    const { messageId } = await this.channel.send(msg.chatId, {
      card: card(title, [
        ...(rows.length ? [{
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: '选择一项，立即生效' },
          width: 'fill',
          ...(initial ? { initial_option: initial } : {}),
          options: rows.map((row, index) => ({
            text: { tag: 'plain_text', content: row.label },
            value: String(index),
          })),
          behaviors: [{ type: 'callback', value: { chatpage: 'choose' } }],
        }] : [plain(`没有这一页。请输入 1–${pages} 之间的页码。`)]),
        ...(recoveryId && page > 1 ? [button('上一页', { chatpage: 'recovery-tabs', index: page - 1 })] : []),
        ...(recoveryId && page < pages ? [button('下一页', { chatpage: 'recovery-tabs', index: page + 1 })] : []),
        ...(navigation.length ? [{
          tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px',
          columns: navigation.map(action => ({ tag: 'column', width: 'auto', elements: [action] })),
        }] : []),
        plain(`第 ${page}/${pages} 页${recoveryId ? '' : `。发送 ${command} <页码> 查看其他页。`}`),
      ]),
    }, { replyTo: msg.messageId });
    if (messageId) this.menus.set(messageId, {
      scope, instanceId, command, items: rows.map(row => row.value), expires: Date.now() + MENU_TTL_MS, recoveryId, pages,
    });
    for (const [id, menu] of this.menus) {
      if (menu.expires < Date.now() || this.menus.size > 64) this.menus.delete(id);
    }
  }
}

function parsePage(arg: string): number {
  if (!arg) return 1;
  const page = Number(arg);
  if (!Number.isInteger(page) || page < 1 || page > 10_000) throw new Error('请输入有效的页码。');
  return page;
}

/** A select_static dropdown reports the picked option value; menu options
 * encode their item index as the value. */
function optionIndex(option: string | undefined): number | undefined {
  if (!option || !/^\d+$/.test(option)) return undefined;
  const index = Number(option);
  return Number.isSafeInteger(index) ? index : undefined;
}

function card(title: string, elements: object[]): object {
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: title }, template: 'blue' },
    body: { elements },
  };
}

function plain(content: string): object {
  return { tag: 'div', text: { tag: 'plain_text', content } };
}

function button(content: string, value: Record<string, unknown>): object {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: Array.from(content).slice(0, 64).join('') },
    type: 'default',
    behaviors: [{ type: 'callback', value }],
  };
}

function describeTaskTarget({ alias, instanceId, label }: ChatPageBrowserTarget): string {
  const mask = CHATPAGE_PROFILE_INSTANCE.test(instanceId)
    ? `标识 ${instanceId.slice('inst-2-'.length, 'inst-2-'.length + 4)}****${instanceId.slice(-8)}`
    : undefined;
  return describeBrowserTarget(alias, instanceId, label, mask);
}

function validSteps(task: ChatPageTask): { step: number; tool: string; ok: boolean }[] {
  return (task.steps ?? []).flatMap((step, index) =>
    step && typeof step.tool === 'string' && typeof step.ok === 'boolean' ? [{ step: index + 1, tool: step.tool, ok: step.ok }] : []);
}

const OPERATION_LABELS: Record<NonNullable<ChatPageStepDetail['operation']>, string> = {
  'lark-drive-search': '云空间搜索',
  'lark-docs-fetch': '读取飞书文档',
  'git-status': '查看 Git 状态',
  'npm-test': '运行 npm 测试',
};

function stepPanel(count: string, steps: ReturnType<typeof validSteps>, details: ChatPageTask['stepDetails']): object {
  const byStep = new Map(details?.map(entry => [entry.step, entry]));
  const lines = steps.slice(-6).map(({ step, tool, ok }) => {
    const detail = byStep.get(step);
    return [
      `${ok ? '✓' : '×'} ${tool}`,
      detail?.operation && OPERATION_LABELS[detail.operation],
      detail?.timeoutSeconds && `超时 ${detail.timeoutSeconds} 秒`,
      detail?.waitSeconds && `等待 ${detail.waitSeconds} 秒`,
      detail?.expectedSeconds && `预计 ${detail.expectedSeconds} 秒`,
    ].filter(Boolean).join(' · ');
  });
  if (steps.length > 6) lines.unshift('最近 6 步');
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: { tag: 'plain_text', content: count },
      icon: { tag: 'standard_icon', token: 'right-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'follow_text',
      icon_expanded_angle: 90,
    },
    elements: [plain(lines.join('\n'))],
  };
}

