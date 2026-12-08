import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuite/channel';
import {
  CHATPAGE_HISTORY_STATUS, GatewayError, describeChatPageError, type ChatPageAdapter,
} from '../agent/chatpage/adapter';
import {
  FEISHU_RESULT_RETRY_MS, type ChatPageContinuations, type HistoryWatch, type HistoryWatchTarget,
} from '../agent/chatpage/continuations';
import {
  chatPageCard, escapeChatPageMentions, packChatPageSections, planChatPageNotices, renderChatPageMarkdown, type ChatPageCardSection,
} from '../card/chatpage-markdown';
import { log } from '../core/logger';
import { isCardContentRejected, sendChatPageNotice } from './chatpage-notice';

const CARD_TTL = 20 * 60_000;
const WATCH_TTL = 7 * 24 * 60 * 60_000;
const POLL_MS = 10_000;
const OFFLINE_POLL_MS = 45_000;

type Action =
  | { type: 'list'; grantId: string; cursor: string }
  | { type: 'detail'; grantId: string; conversationId: string; cursor?: string }
  | { type: 'follow'; grantId: string; conversationId: string; runId: string };

const REVOKED_CODES = new Set([
  'SCOPE_DENIED', 'CLIENT_REVOKED', 'CLIENT_UNAUTHORIZED', 'NO_CREDENTIAL',
  'SESSION_HISTORY_MISSING', 'SESSION_HISTORY_TARGET_REMOVED', 'BROWSER_INSTANCE_REBIND_REQUIRED',
]);

export class ChatPageHistory {
  private readonly cards = new Map<string, { scope: string; instanceId: string; actions: Action[]; expiresAt: number }>();
  private readonly retryAt = new Map<string, number>();
  private timer?: ReturnType<typeof setTimeout>;
  private activePoll?: Promise<void>;
  private polling = false;
  private stopped = false;

  constructor(
    private readonly channel: LarkChannel,
    private readonly agent: ChatPageAdapter,
    private readonly sessions: ChatPageContinuations,
    private readonly authorizedChat: (scope: string) => string | undefined,
  ) {}

  async command(message: NormalizedMessage, scope: string, instanceId?: string): Promise<boolean> {
    if (message.rawContentType !== 'text' || message.replyToMessageId || message.resources.length ||
      !/^\/sessions(?:\s|$)/i.test(message.content.trim())) return false;
    if (message.chatType !== 'p2p' || this.authorizedChat(scope) !== message.chatId) return true;
    try {
      if (!instanceId) throw new GatewayError('BROWSER_INSTANCE_REQUIRED');
      await this.show(scope, instanceId, message.messageId);
    } catch (error) {
      await this.reply(scope, message.messageId, describeHistoryError(error));
    }
    return true;
  }

  async callback(event: CardActionEvent, scope: string, index?: number): Promise<void> {
    if (this.authorizedChat(scope) !== event.chatId) return;
    const card = this.cards.get(event.messageId);
    // Buttons carry the action index in the behavior value; a select_static
    // dropdown reports the picked option value instead.
    const option = Number(event.action.option);
    const action = Number.isSafeInteger(index) && index! >= 0 ? card?.actions[index!]
      : Number.isSafeInteger(option) && option >= 0 ? card?.actions[option] : undefined;
    if (!card || card.scope !== scope || card.expiresAt <= Date.now() || !action) {
      await this.reply(scope, event.messageId, '这张会话卡片已失效。请重新发送 /sessions。');
      return;
    }
    try {
      if (action.type === 'follow') {
        await this.follow(scope, event.messageId, { ...action, browserInstanceId: card.instanceId });
      } else {
        await this.show(scope, card.instanceId, event.messageId, action);
      }
    } catch (error) {
      await this.reply(scope, event.messageId, describeHistoryError(error));
    }
  }

  recover(): void {
    this.retryAt.clear();
    this.schedule(0);
  }

  async close(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.cards.clear();
    await this.activePoll;
  }

  private async show(scope: string, instanceId: string, replyTo: string, action?: Exclude<Action, { type: 'follow' }>) {
    const detail = action?.type === 'detail';
    const page = await this.agent.sessionHistory(instanceId, detail
      ? { action: 'detail', conversationId: action.conversationId, grantId: action.grantId, cursor: action.cursor }
      : { action: 'list', grantId: action?.grantId, cursor: action?.cursor });
    const actions: Action[] = [];
    const sections: ChatPageCardSection[] = [];
    const buttons: object[] = [];
    let picker: object | undefined;
    const push = (...elements: object[]) => sections.push({ elements });
    const add = (label: string, value: Action) => buttons.push({
      tag: 'button',
      text: { tag: 'plain_text', content: Array.from(label).slice(0, 64).join('') },
      type: 'default',
      behaviors: [{ type: 'callback', value: { chatpage: 'history', index: actions.push(value) - 1 } }],
    });
    const title = detail ? page.session!.title || 'ChatPage 会话' : `ChatPage 会话 · ${this.agent.browserProfileName(instanceId)}`;
    if (detail) {
      const { session, turn, messages, imported, sourceUnavailable, nextCursor, grantId } = page;
      const current = session!.status;
      const watch = turn && this.sessions.historyWatch(scope, { grantId, browserInstanceId: instanceId, conversationId: session!.id, runId: turn.id });
      push(plain([CHATPAGE_HISTORY_STATUS[current], turn?.status === current && turn.steps ? `已记录 ${turn.steps} 个工具步骤` : '',
        current === 'unconfirmed' && watch?.observedAt ? `最后确认 ${formatDate(watch.observedAt)}` : '',
      ].filter(Boolean).join(' · ')));
      for (const message of messages ?? []) {
        if (message.role === 'user') {
          push({
            tag: 'column_set',
            flex_mode: 'none',
            margin: '6px 0px 10px 32px',
            columns: [{
              tag: 'column',
              width: 'weighted',
              weight: 1,
              background_style: 'blue-50',
              padding: '8px 12px',
              vertical_spacing: '4px',
              elements: [
                { tag: 'div', text: { tag: 'plain_text', content: '你', text_size: 'notation', text_align: 'right', text_color: 'blue' } },
                plain(message.text),
              ],
            }],
          });
        } else {
          push({
            tag: 'div',
            margin: '4px 0px 0px 0px',
            text: { tag: 'plain_text', content: 'ChatPage', text_size: 'notation', text_color: 'grey' },
            icon: { tag: 'standard_icon', token: 'reply-cn_filled', color: 'blue' },
          });
          sections.push(...renderChatPageMarkdown(message.text));
        }
      }
      if (!messages?.length) push(plain(sourceUnavailable ? '历史来源暂不可用。' : '本页暂无可显示的文本。'));
      if (turn?.followable && !watch) add('关注本轮', { type: 'follow', grantId, conversationId: session!.id, runId: turn.id });
      if (watch?.deliveryUnconfirmed) push(plain('完成通知送达待核实。'));
      else if (watch && watch.settledAt === undefined) push(plain('已关注本轮'));
      add('刷新状态', { type: 'detail', grantId, conversationId: session!.id });
      if (nextCursor) {
        const label = imported ? '下一页导入记录' : nextCursor === 'origin' ? '查看导入记录' : '更早的消息';
        add(label, { type: 'detail', grantId, conversationId: session!.id, cursor: nextCursor });
      }
    } else {
      const sessions = page.sessions ?? [];
      if (!sessions.length) push(plain('当前 Profile 没有可显示的会话。'));
      else {
        picker = {
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: '选择会话，查看记录' },
          width: 'fill',
          options: sessions.map(session => ({
            text: { tag: 'plain_text', content: `${CHATPAGE_HISTORY_STATUS[session.status]} · ${formatDate(session.updatedAt)} · ${session.title || '未命名会话'}` },
            value: String(actions.push({ type: 'detail', grantId: page.grantId, conversationId: session.id }) - 1),
          })),
          behaviors: [{ type: 'callback', value: { chatpage: 'history' } }],
        };
      }
      if (page.nextCursor) add('更多会话', { type: 'list', grantId: page.grantId, cursor: page.nextCursor });
    }
    const chatId = this.authorizedChat(scope);
    if (!chatId) return;
    if (picker) push(picker);
    if (buttons.length) push(...buttons);
    const pages = packChatPageSections(sections);
    for (const [index, slice] of pages.entries()) {
      if (this.stopped || this.authorizedChat(scope) !== chatId) return;
      const caption = pages.length > 1 ? title + ' · ' + (index + 1) + '/' + pages.length : title;
      const send = (fallback: boolean) => this.channel.send(chatId, {
        card: {
          ...chatPageCard(slice.flatMap(section => fallback && section.table
            ? [{ tag: 'markdown', content: section.markdown }]
            : section.elements)),
          header: { title: { tag: 'plain_text', content: caption }, template: 'blue' },
        },
      }, { replyTo });
      const { messageId } = await send(false).catch(error => {
        if (!slice.some(section => section.table) || !isCardContentRejected(error)) throw error;
        return send(true);
      });
      if (messageId && index === pages.length - 1) {
        this.cards.set(messageId, { scope, instanceId, actions, expiresAt: Date.now() + CARD_TTL });
      }
    }
    for (const [id, card] of this.cards) {
      if (card.expiresAt <= Date.now() || this.cards.size > 96) this.cards.delete(id);
    }
  }

  private async follow(scope: string, replyTo: string, target: HistoryWatchTarget): Promise<void> {
    const { browserInstanceId, grantId, conversationId, runId } = target;
    const { turn } = await this.agent.sessionHistory(browserInstanceId, { action: 'turn', grantId, conversationId, runId });
    if (!turn?.followable) {
      await this.reply(scope, replyTo, turn ? `该回合${CHATPAGE_HISTORY_STATUS[turn.status]}。请在 /sessions 查看。` : '原回合状态待核实。');
      return;
    }
    if (this.stopped || !this.authorizedChat(scope)) return;
    const watch = await this.sessions.watchHistory(scope, { browserInstanceId, grantId, conversationId, runId });
    this.schedule(0);
    await this.reply(scope, replyTo, watch.settledAt
      ? '该回合的订阅已经结束。请在 /sessions 查看。' : '已关注本轮。完成或失败后，我会在这里发送摘要。');
  }

  private schedule(delay: number): void {
    if (this.stopped || this.polling || !this.sessions.historyWatches().length) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.activePoll = this.poll();
    }, delay);
    this.timer.unref();
  }

  private async poll(): Promise<void> {
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      for (const { scope, watch } of this.sessions.historyWatches()) {
        if (this.stopped) break;
        if ((this.retryAt.get(watch.id) ?? 0) > Date.now()) continue;
        try {
          const settled = await this.observe(scope, watch);
          if (settled) this.retryAt.delete(watch.id);
          else this.retryAt.set(watch.id, Date.now() + POLL_MS);
        } catch (error) {
          this.retryAt.set(watch.id, Date.now() + OFFLINE_POLL_MS);
          log.warn('chatpage-history', 'watch-retry', { code: error instanceof GatewayError ? error.code : 'WATCH_FAILED' });
        }
      }
    } finally {
      this.polling = false;
      this.schedule(POLL_MS);
    }
  }

  private async observe(scope: string, watch: HistoryWatch): Promise<boolean> {
    const now = Date.now();
    const chatId = this.authorizedChat(scope);
    if (!chatId || now - watch.createdAt >= WATCH_TTL) {
      await this.sessions.updateHistoryWatch(scope, watch.id, null);
      return true;
    }
    const request = { action: 'turn' as const, grantId: watch.grantId, conversationId: watch.conversationId, runId: watch.runId };
    try {
      const { turn, session } = await this.agent.sessionHistory(watch.browserInstanceId, request);
      if (this.stopped) return false;
      if (!turn || turn.status === 'unconfirmed') return false;
      if (turn.status === 'cancelled') {
        await this.sessions.updateHistoryWatch(scope, watch.id, { status: turn.status, observedAt: now, settledAt: now });
        return true;
      }
      if (turn.status !== 'completed' && turn.status !== 'failed') {
        if (watch.status !== turn.status || now - (watch.observedAt ?? 0) >= 60_000) {
          await this.sessions.updateHistoryWatch(scope, watch.id, { status: turn.status, observedAt: now });
        }
        return false;
      }
      const text = watch.text ?? `${session!.title || 'ChatPage 会话'} · ${CHATPAGE_HISTORY_STATUS[turn.status]}\n${turn.summary || (turn.status === 'failed'
        ? '本轮执行失败。发送 /sessions 打开会话查看记录。' : '发送 /sessions 查看会话。')}`;
      const exhausted = watch.firstAttemptAt !== undefined && now - watch.firstAttemptAt >= FEISHU_RESULT_RETRY_MS;
      if (exhausted) {
        await this.sessions.updateHistoryWatch(scope, watch.id, {
          status: turn.status, observedAt: now, text: undefined, noticeParts: undefined, noticeIndex: undefined,
          settledAt: now, deliveryUnconfirmed: true,
        });
        return true;
      }
      if (!watch.text) {
        await this.sessions.updateHistoryWatch(scope, watch.id, { status: turn.status, observedAt: now, text });
      }
      if (this.channel.getConnectionStatus()?.state !== 'connected') return false;
      const confirmed = await this.agent.sessionHistory(watch.browserInstanceId, request);
      if (confirmed.turn?.status !== turn.status) return false;
      if (this.stopped || this.authorizedChat(scope) !== chatId) return false;
      const parts = [...(watch.noticeParts ?? (watch.firstAttemptAt === undefined
        ? planChatPageNotices(text)
        : [{ markdown: escapeChatPageMentions(text) }]))];
      if (watch.firstAttemptAt === undefined || !watch.noticeParts) {
        await this.sessions.updateHistoryWatch(scope, watch.id, {
          firstAttemptAt: watch.firstAttemptAt ?? Date.now(), noticeParts: parts,
        });
      }
      for (let index = watch.noticeIndex ?? 0; index < parts.length; index++) {
        if (this.stopped || this.authorizedChat(scope) !== chatId) return false;
        const id = index ? watch.id + '-' + index : watch.id;
        const part = parts[index]!;
        await sendChatPageNotice(this.channel, chatId, id, part, async () => {
          parts[index] = { markdown: part.markdown };
          await this.sessions.updateHistoryWatch(scope, watch.id, { noticeParts: parts });
        });
        if (index + 1 < parts.length) await this.sessions.updateHistoryWatch(scope, watch.id, { noticeIndex: index + 1 });
      }
      await this.sessions.updateHistoryWatch(scope, watch.id, {
        text: undefined, noticeParts: undefined, noticeIndex: undefined, settledAt: Date.now(),
      });
      return true;
    } catch (error) {
      if (!(error instanceof GatewayError) || !REVOKED_CODES.has(error.code)) throw error;
      await this.sessions.updateHistoryWatch(scope, watch.id, null);
      return true;
    }
  }

  private async reply(scope: string, replyTo: string, text: string): Promise<void> {
    const chatId = this.authorizedChat(scope);
    if (!this.stopped && chatId) await this.channel.send(chatId, { text }, { replyTo });
  }
}

function plain(content: string) {
  return { tag: 'div', text: { tag: 'plain_text', content } };
}

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(timestamp);
}

function describeHistoryError(error: unknown): string {
  if (error instanceof GatewayError) {
    if (error.code === 'SCOPE_DENIED') return '请在目标 Profile 的 ChatPage 网关设置中，为本 Bridge 开启「读取会话历史」。';
    if (error.code === 'TOOL_NOT_FOUND' || error.code === 'CAPABILITY_UNAVAILABLE') return '请更新并重载目标 Profile 的 ChatPage 扩展，再发送 /sessions。';
    if (error.code === 'SESSION_HISTORY_MISSING' || error.code === 'INVALID_ARGUMENTS') return '会话或分页已失效。请重新发送 /sessions。';
    if (error.code === 'SESSION_HISTORY_TARGET_REMOVED') return '原 Profile 已移除。请用 /profiles 查看可用配置。';
  }
  return describeChatPageError(error);
}
