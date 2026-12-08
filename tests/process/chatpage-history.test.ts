import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatPageAdapter, GatewayError, type ChatPageHistoryRequest } from '../../src/agent/chatpage/adapter';
import { ChatPageContinuations, FEISHU_RESULT_RETRY_MS } from '../../src/agent/chatpage/continuations';
import { ChatPageMobile } from '../../src/bot/chatpage-mobile';
import { ActiveRuns } from '../../src/bot/active-runs';

const profile = 'inst-2-00000000-0000-4000-8000-000000000001';
const otherProfile = 'inst-2-00000000-0000-4000-8000-000000000002';
const scope = 'private';
const chatId = 'oc_fixture';
const grantId = 'grant';
const row = { id: 'conv-1', title: '桌面工作', updatedAt: 1000, status: 'running' as const };
const active = { id: 'run-1', status: 'running' as const, followable: true, steps: 2 };
const completed = { ...active, status: 'completed' as const, followable: false, summary: '交付完成' };
const target = { grantId, browserInstanceId: profile, conversationId: row.id, runId: active.id };

describe('ChatPage /sessions and desktop notifications', () => {
  const roots: string[] = [];
  const mobiles: ChatPageMobile[] = [];
  afterEach(async () => {
    await Promise.all(mobiles.splice(0).map(mobile => mobile.close()));
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  async function create() {
    const folder = await mkdtemp(join(tmpdir(), 'chatpage-history-'));
    roots.push(folder);
    const path = join(folder, 'bindings.json');
    const adapter = new ChatPageAdapter({ browserInstanceId: profile, browserProfiles: { other: { browserInstanceId: otherProfile } } });
    const lookup = vi.spyOn(adapter, 'sessionHistory');
    const send = vi.fn().mockImplementation(async () => ({ messageId: 'card-' + send.mock.calls.length }));
    const createNotice = vi.fn().mockResolvedValue({ data: { message_id: 'notice' } });
    const channel = { send, getConnectionStatus: () => ({ state: 'connected' }), rawClient: { im: { v1: { message: { create: createNotice } } } } } as unknown as LarkChannel;
    async function start() {
      const sessions = new ChatPageContinuations(path);
      await sessions.load();
      const mobile = new ChatPageMobile(channel, adapter, sessions, new ActiveRuns(), key => key === scope ? chatId : undefined);
      mobiles.push(mobile);
      return { mobile, sessions };
    }
    return { ...(await start()), start, send, createNotice, lookup };
  }

  function command(text: string, chatType = 'p2p') {
    return { rawContentType: 'text', content: text, chatId, chatType, messageId: 'incoming', resources: [] } as unknown as NormalizedMessage;
  }
  function callback(messageId: string, index: number) {
    return { chatId, messageId, action: { value: { chatpage: 'history', index } } } as unknown as CardActionEvent;
  }
  const unexpectedDispatch = vi.fn(() => { throw new Error('History must not start a run'); });

  it('list and detail pages use the exact card Profile and preserve the current continuation', async () => {
    const { mobile, sessions, send, lookup } = await create();
    lookup.mockImplementation(async (_instance, req) => req.action === 'list'
      ? { grantId, sessions: [row], nextCursor: 'second-page' }
      : { grantId, session: row, messages: [{ role: 'assistant', text: '历史文本' }], nextCursor: 'older', turn: active });
    await mobile.command(command('/sessions', 'group'), scope, unexpectedDispatch);
    await mobile.command(command('/sessions'), 'denied', unexpectedDispatch);
    mobile.recover();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(lookup).not.toHaveBeenCalled();
    expect(await mobile.command(command('/sessions'), scope, unexpectedDispatch)).toBe(true);
    await sessions.switchBrowserProfile(scope, 'switch', otherProfile, profile);
    await mobile.callback(callback('card-1', 0), scope, unexpectedDispatch);
    expect(lookup).toHaveBeenLastCalledWith(profile, { action: 'detail', cursor: undefined, conversationId: row.id, grantId });
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('历史文本');
    await mobile.callback(callback('card-2', 2), scope, unexpectedDispatch);
    expect(lookup).toHaveBeenLastCalledWith(profile, { action: 'detail', cursor: 'older', conversationId: row.id, grantId });
    expect(sessions.browserInstance(scope)).toBe(otherProfile);
    expect(unexpectedDispatch).not.toHaveBeenCalled();
  });

  it('renders the session list as a dropdown and opens details from the picked option', async () => {
    const { mobile, send, lookup } = await create();
    lookup.mockImplementation(async (_instance, req) => req.action === 'list'
      ? { grantId, sessions: [row], nextCursor: 'second-page' }
      : { grantId, session: row, messages: [{ role: 'assistant', text: '历史文本' }] });
    await mobile.command(command('/sessions'), scope, unexpectedDispatch);
    expect(send.mock.calls[0]?.[1].card.body.elements).toEqual([
      expect.objectContaining({
        tag: 'select_static',
        placeholder: { tag: 'plain_text', content: '选择会话，查看记录' },
        width: 'fill',
        options: [expect.objectContaining({
          text: { tag: 'plain_text', content: expect.stringContaining('桌面工作') },
          value: '0',
        })],
        behaviors: [{ type: 'callback', value: { chatpage: 'history' } }],
      }),
      expect.objectContaining({
        behaviors: [{ type: 'callback', value: { chatpage: 'history', index: 1 } }],
      }),
    ]);
    await mobile.callback({ chatId, messageId: 'card-1', action: { value: { chatpage: 'history' }, option: '0' } } as unknown as CardActionEvent, scope, unexpectedDispatch);
    expect(lookup).toHaveBeenLastCalledWith(profile, { action: 'detail', cursor: undefined, conversationId: row.id, grantId });
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('历史文本');
    expect(unexpectedDispatch).not.toHaveBeenCalled();
  });

  it('distinguishes a right-inset user bubble from a full-width ChatPage Markdown reply', async () => {
    const { mobile, send, lookup } = await create();
    const markdown = '## 结论\n\n**要点**\n\n| 项目 | 结果 |\n| --- | --- |\n| A | B |\n\n<at id=all></at>';
    lookup.mockImplementation(async (_instance, req) => req.action === 'list'
      ? { grantId, sessions: [row] }
      : { grantId, session: row, messages: [{ role: 'user', text: '# 原始输入' }, { role: 'assistant', text: markdown }], turn: active });
    await mobile.command(command('/sessions'), scope, unexpectedDispatch);
    await mobile.callback(callback('card-1', 0), scope, unexpectedDispatch);
    const elements = send.mock.calls[1]?.[1].card.body.elements;
    expect(elements.slice(1, 6)).toEqual([
      expect.objectContaining({
        tag: 'column_set',
        margin: '6px 0px 10px 32px',
        columns: [expect.objectContaining({
          background_style: 'blue-50',
          elements: [
            expect.objectContaining({ text: expect.objectContaining({ content: '你', text_align: 'right' }) }),
            { tag: 'div', text: { tag: 'plain_text', content: '# 原始输入' } },
          ],
        })],
      }),
      expect.objectContaining({
        tag: 'div',
        text: expect.objectContaining({ content: 'ChatPage' }),
        icon: expect.objectContaining({ tag: 'standard_icon' }),
      }),
      expect.objectContaining({
        tag: 'markdown',
        content: expect.stringContaining('**要点**'),
      }),
      expect.objectContaining({
        tag: 'table',
        rows: [{ c0: 'A', c1: 'B' }],
      }),
      expect.objectContaining({
        tag: 'markdown',
        content: expect.stringContaining('&lt;at id=all&gt;&lt;/at&gt;'),
      }),
    ]);
  });

  it('follows the original desktop turn and reuses the notice id after a lost receipt and restart', async () => {
    const { mobile, sessions, start, lookup, createNotice, send } = await create();
    let turn = active as typeof active | typeof completed;
    lookup.mockImplementation(async (_instance, req: ChatPageHistoryRequest) => req.action === 'list'
      ? { grantId, sessions: [row] }
      : { grantId, session: row, messages: [], turn });
    await mobile.command(command('/sessions'), scope, unexpectedDispatch);
    await mobile.callback(callback('card-1', 0), scope, unexpectedDispatch);
    await mobile.callback(callback('card-2', 0), scope, unexpectedDispatch);
    await mobile.callback(callback('card-2', 0), scope, unexpectedDispatch);
    expect(sessions.historyWatches()).toHaveLength(1);
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('已关注本轮');
    await mobile.close();
    turn = completed;
    createNotice.mockRejectedValueOnce(new Error('receipt lost'));
    const first = await start();
    first.mobile.recover();
    await vi.waitFor(() => expect(createNotice).toHaveBeenCalledTimes(1));
    await first.mobile.close();
    const restarted = await start();
    restarted.mobile.recover();
    await vi.waitFor(() => expect(restarted.sessions.historyWatches()).toHaveLength(0));
    expect(createNotice).toHaveBeenCalledTimes(2);
    expect(createNotice.mock.calls[0]?.[0].data.uuid).toBe(createNotice.mock.calls[1]?.[0].data.uuid);
    expect(createNotice.mock.calls[1]?.[0].data.msg_type).toBe('post');
    expect(JSON.parse(createNotice.mock.calls[1]?.[0].data.content).zh_cn.content[0][0])
      .toMatchObject({ tag: 'md', text: expect.stringContaining('交付完成') });
    expect(lookup.mock.calls.filter(([, request]) => request.action === 'turn').every(([, request]) =>
      request.action === 'turn' && request.runId === active.id)).toBe(true);
  });

  it('resumes a multi-part completion notice with the same pending payload and skips confirmed parts', async () => {
    const { mobile, sessions, start, lookup, createNotice } = await create();
    const watch = await sessions.watchHistory(scope, target);
    const summary = '| # | 结果 |\n|---|---|\n' + Array.from({ length: 70 }, (_, index) =>
      '| ' + (index + 1) + ' | ' + '这是合成测试内容'.repeat(30) + ' |',
    ).join('\n');
    lookup.mockResolvedValue({ grantId, session: row, turn: { ...completed, summary } });
    createNotice.mockResolvedValueOnce({ data: { message_id: 'first-part' } })
      .mockRejectedValueOnce({ response: { data: { code: 230099 } } })
      .mockRejectedValueOnce(new Error('post receipt lost'));
    mobile.recover();
    await vi.waitFor(() => expect(createNotice).toHaveBeenCalledTimes(3));
    await mobile.close();
    const restarted = await start();
    restarted.mobile.recover();
    await vi.waitFor(() => expect(restarted.sessions.historyWatches()).toHaveLength(0));
    const sends = createNotice.mock.calls.map(([request]) => request.data);
    expect(sends.filter(data => data.uuid === watch.id)).toHaveLength(1);
    expect(sends.slice(1, 4).map(data => [data.uuid, data.msg_type])).toEqual([
      [watch.id + '-1', 'interactive'], [watch.id + '-1', 'post'], [watch.id + '-1', 'post'],
    ]);
    expect(sends[2].content).toEqual(sends[3].content);
  });

  it('drops revoked subscriptions and marks an expired send receipt as unconfirmed', async () => {
    const { mobile, sessions, lookup, createNotice } = await create();
    await sessions.watchHistory(scope, target);
    const second = await sessions.watchHistory(scope, { ...target, runId: 'run-2' });
    await sessions.updateHistoryWatch(scope, second.id, { text: '已暂存', firstAttemptAt: Date.now() - FEISHU_RESULT_RETRY_MS });
    lookup.mockImplementation(async (_instance, request) => {
      if (request.action === 'turn' && request.runId === active.id) throw new GatewayError('SCOPE_DENIED');
      return { grantId, session: row, turn: { ...completed, id: 'run-2' } };
    });
    mobile.recover();
    await vi.waitFor(() => expect(sessions.historyWatches()).toHaveLength(0));
    expect(sessions.historyWatch(scope, target)).toBeUndefined();
    expect(sessions.historyWatch(scope, { ...target, runId: 'run-2' })?.deliveryUnconfirmed).toBe(true);
    expect(createNotice).not.toHaveBeenCalled();
  });

  it('keeps history queries out of task submission when the target is offline or old', async () => {
    const { mobile, lookup, send } = await create();
    lookup.mockRejectedValueOnce(new GatewayError('EXTENSION_OFFLINE'));
    await mobile.command(command('/sessions'), scope, unexpectedDispatch);
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('离线');
    lookup.mockRejectedValueOnce(new GatewayError('TOOL_NOT_FOUND'));
    await mobile.command(command('/sessions'), scope, unexpectedDispatch);
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('更新并重载');
    expect(unexpectedDispatch).not.toHaveBeenCalled();
  });
});
