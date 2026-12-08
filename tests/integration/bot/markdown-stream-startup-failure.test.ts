import type { NormalizedMessage } from '@larksuite/channel';
import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatPageAdapter } from '../../../src/agent/chatpage/adapter.js';
import type { AgentAdapter, AgentEvent } from '../../../src/agent/types.js';
import type { FakeAgentEvents } from '../../helpers/fake-agent.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { log } from '../../../src/core/logger.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createTmpProfile, type TmpProfile } from '../../helpers/tmp-profile.js';

const sdkMock = vi.hoisted(() => ({
  channel: undefined as FakeLarkChannel | undefined,
  createLarkChannel: vi.fn(() => {
    if (!sdkMock.channel) throw new Error('fake channel not configured');
    return sdkMock.channel;
  }),
}));

vi.mock('@larksuite/channel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@larksuite/channel')>();
  return {
    ...actual,
    createLarkChannel: sdkMock.createLarkChannel,
  };
});

import { startChannel } from '../../../src/bot/channel.js';

interface MessageHandlerMap {
  message?: (msg: NormalizedMessage) => Promise<void> | void;
}

interface FakeLarkChannel {
  botIdentity: { openId: string; name: string };
  handlers: MessageHandlerMap;
  sent: Array<{ chatId: string; content: unknown; options?: unknown }>;
  rawClient: {
    request: ReturnType<typeof vi.fn>;
    application: {
      v6: {
        application: {
          get: ReturnType<typeof vi.fn>;
        };
      };
    };
    im: {
      v1: {
        message: {
          get: ReturnType<typeof vi.fn>;
        };
        messageResource: {get:ReturnType<typeof vi.fn>};
        messageReaction: {
          create: ReturnType<typeof vi.fn>;
          delete: ReturnType<typeof vi.fn>;
        };
      };
    };
  };
  on(handlers: MessageHandlerMap): void;
  getAppInfo(): Promise<{ ownerId: string }>;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getChatMode(chatId: string): Promise<'group' | 'topic'>;
  getConnectionStatus(): { state: 'connected'; reconnectAttempts: number };
  send(chatId: string, content: unknown, options?: unknown): Promise<{ messageId: string }>;
  stream(chatId: string, input: unknown, options?: unknown): Promise<void>;
  addReaction(messageId: string, emojiType: string): Promise<string>;
  removeReaction(messageId: string, reactionId: string): Promise<void>;
}

type StreamFn = FakeLarkChannel['stream'];
type SendFn = FakeLarkChannel['send'];

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  sdkMock.channel = undefined;
  sdkMock.createLarkChannel.mockClear();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('markdown stream startup failures', () => {
  it('does not leave the IM queue blocked when the agent exits before stream producer starts', async () => {
    const h = await createHarness();
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2);

    expect(h.channel.rawClient.im.v1.messageReaction.delete).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { message_id: 'om_first', reaction_id: 'reaction_1' },
      }),
    );
    expect(lastMarkdown(h.channel)).toContain('agent 失败');
    expect(lastMarkdown(h.channel)).toContain('codex exited with code 1');
  });

  it('does not wait for the working reaction before draining a failed agent run', async () => {
    const reaction = deferred<{ data: { reaction_id: string } }>();
    const h = await createHarness({
      reactionCreate: () => reaction.promise,
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => h.agent.runOptions.length === 1);

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2, 1000);

    expect(lastMarkdown(h.channel)).toContain('agent 失败');

    reaction.resolve({ data: { reaction_id: 'reaction_1' } });
    await waitFor(() => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0);
  });

  it('logs stream failures that arrive after terminal grace expires', async () => {
    const streamFailure = deferred<void>();
    let streamProducerStarted = false;
    const h = await createHarness({
      // The first run has to stream something, or no progress stream is opened
      // at all and there is no late failure to log.
      events: [
        [
          { type: 'text', delta: 'progress update' },
          {
            type: 'error',
            message: 'codex exited with code 1: Error loading config.toml',
            terminationReason: 'failed',
          },
        ],
        [{ type: 'done', terminationReason: 'normal' }],
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        if (producer) {
          streamProducerStarted = true;
          void producer({ setContent: vi.fn(async () => {}) });
        }
        await streamFailure.promise;
      },
    });
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_first', 'first'));
    await waitFor(() => streamProducerStarted);
    await waitFor(
      () => h.channel.rawClient.im.v1.messageReaction.delete.mock.calls.length > 0,
      4500,
    );

    await h.channel.handlers.message?.(message('om_second', 'second'));
    await waitFor(() => h.agent.runOptions.length === 2);

    streamFailure.reject(new Error('late stream failed'));

    await waitFor(() =>
      fail.mock.calls.some((call) =>
        call[0] === 'stream' &&
        call[1] instanceof Error &&
        call[1].message === 'late stream failed' &&
        (call[2] as { step?: string } | undefined)?.step === 'stream-terminal-late',
      ),
    );
  }, 10_000);

  it('sends one dedicated non-streaming final reply after progress completes', async () => {
    const visibleProgress: string[] = [];
    const h = await createHarness({
      events: [
        { type: 'text', delta: 'progress update' },
        { type: 'final_text', content: 'FINAL_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visibleProgress.push(markdown);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_final', 'run'));
    await waitFor(() => h.channel.sent.length === 1);

    expect(visibleProgress.some((markdown) => markdown.includes('progress update'))).toBe(true);
    expect(h.channel.sent).toHaveLength(1);
    expect(lastMarkdown(h.channel)).toContain('FINAL_SENTINEL');
    expect(h.channel.sent[0]?.options).toMatchObject({ replyTo: 'om_final' });
  });

  it('opens no progress stream for a final-only round', async () => {
    // The regression this guards: Codex answering without any commentary. The
    // SDK sends its streaming card as soon as `stream()` is called and finishes
    // an empty one with "(no content)", so the user saw that placeholder for a
    // few seconds, watched it get recalled, and only then got the answer.
    const streamCalls: unknown[] = [];
    const h = await createHarness({
      events: [
        { type: 'final_text', content: 'FINAL_ONLY_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        streamCalls.push(input);
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_final_only', 'run'));
    await waitFor(() => h.channel.sent.length === 1);
    // give a stray stream / recall a chance to fire before asserting
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(streamCalls).toHaveLength(0);
    expect(h.channel.sent).toHaveLength(1);
    expect(lastMarkdown(h.channel)).toContain('FINAL_ONLY_SENTINEL');
  });

  it('does not repeat streamed text as the final reply when Codex held nothing back', async () => {
    // Codex only reserves its *last* message as `final_text`; an abnormal turn
    // end (turn.failed, or the process dying before turn.completed) flushes it
    // as a text block instead. Those blocks are already on screen, so the
    // dedicated final reply must not post the same words a second time.
    const visibleProgress: string[] = [];
    const h = await createHarness({
      events: [
        { type: 'text', delta: '这是答案' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visibleProgress.push(markdown);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_no_final', 'run'));
    await waitFor(() => visibleProgress.some((markdown) => markdown.includes('这是答案')));
    // give a (duplicate) final reply a chance to fire before asserting
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.channel.sent).toHaveLength(0);
  });

  it('waits for a slow-opening progress stream instead of replying alongside it', async () => {
    // Opening a streaming card costs two API round trips. When the run finishes
    // first, replying right away duplicates the answer verbatim — once as text,
    // once as the card that lands a moment later.
    const visibleProgress: string[] = [];
    const h = await createHarness({
      agentKind: 'claude',
      events: [
        { type: 'text', delta: 'ANSWER_ONCE' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await new Promise((resolve) => setTimeout(resolve, 200));
        await producer?.({
          setContent: vi.fn(async (markdown: string) => {
            visibleProgress.push(markdown);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_slow_stream', 'run'));
    await waitFor(() => visibleProgress.some((markdown) => markdown.includes('ANSWER_ONCE')));
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(h.channel.sent).toHaveLength(0);
  });

  it('renders nothing in a progress stream it already gave up on', async () => {
    // If the stream is still not producing after the grace window we do reply
    // without it — but the stream must then stay empty, or the answer shows up
    // twice as soon as it catches up.
    const gate = deferred<void>();
    const setContent = vi.fn(async () => {});
    const h = await createHarness({
      agentKind: 'claude',
      events: [
        { type: 'text', delta: 'ANSWER_ONCE' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await gate.promise;
        await producer?.({ setContent });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_stuck_stream', 'run'));
    await waitFor(() => h.channel.sent.length === 1, 6000);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(lastMarkdown(h.channel)).toContain('ANSWER_ONCE');
    expect(h.channel.sent).toHaveLength(1);
    expect(setContent).not.toHaveBeenCalled();
  }, 15_000);

  it('still sends the final reply when the progress stream fails at completion', async () => {
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    const h = await createHarness({
      events: [
        { type: 'text', delta: 'progress update' },
        { type: 'final_text', content: 'FINAL_AFTER_STREAM_FAILURE' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({ setContent: vi.fn(async () => {}) });
        throw new Error('progress stream failed');
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_stream_fail', 'run'));
    await waitFor(() => h.channel.sent.length === 1);

    expect(lastMarkdown(h.channel)).toContain('FINAL_AFTER_STREAM_FAILURE');
    expect(
      fail.mock.calls.some(
        (call) =>
          call[0] === 'stream' &&
          call[1] instanceof Error &&
          call[1].message === 'progress stream failed' &&
          (call[2] as { step?: string } | undefined)?.step === 'progress-stream',
      ),
    ).toBe(true);
  });

  it('does not record delivery when the final send has no message receipt', async () => {
    const fail = vi.spyOn(log, 'fail').mockImplementation(() => {});
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    const h = await createHarness({
      events: [
        { type: 'final_text', content: 'FINAL_WITHOUT_RECEIPT' },
        { type: 'done', terminationReason: 'normal' },
      ],
      send: async () => ({ messageId: '' }),
      stream: async (_chatId, input) => {
        const producer = (input as {
          markdown?: (ctrl: { setContent(markdown: string): Promise<void> }) => Promise<void>;
        }).markdown;
        await producer?.({ setContent: vi.fn(async () => {}) });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_no_receipt', 'run'));
    await waitFor(() =>
      fail.mock.calls.some(
        (call) => call[1] instanceof Error && call[1].message.includes('missing message receipt'),
      ),
    );

    expect(
      info.mock.calls.some((call) => call[0] === 'outbound' && call[1] === 'sent'),
    ).toBe(false);
  });

  it('sends one dedicated final reply card after progress completes in card mode', async () => {
    const progressCards: unknown[] = [];
    const h = await createHarness({
      messageReply: 'card',
      events: [
        { type: 'text', delta: 'progress update' },
        { type: 'final_text', content: 'FINAL_SENTINEL' },
        { type: 'done', terminationReason: 'normal' },
      ],
      stream: async (_chatId, input) => {
        const producer = (input as {
          card?: { producer?: (ctrl: { update(next: unknown): Promise<void> }) => Promise<void> };
        }).card?.producer;
        await producer?.({
          update: vi.fn(async (next: unknown) => {
            progressCards.push(next);
          }),
        });
      },
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_card_final', 'run'));
    await waitFor(() => h.channel.sent.length === 1);

    // Intermediate agent messages stream as progress; the final answer never
    // leaks into the progress card (it is held back for the dedicated reply).
    const progressJson = JSON.stringify(progressCards);
    expect(progressJson).toContain('progress update');
    expect(progressJson).not.toContain('FINAL_SENTINEL');

    // The terminal answer arrives as exactly one non-streaming card send.
    expect(h.channel.sent).toHaveLength(1);
    const finalJson = JSON.stringify(h.channel.sent[0]?.content);
    expect(finalJson).toContain('FINAL_SENTINEL');
    expect(finalJson).not.toContain('progress update');
    expect(h.channel.sent[0]?.options).toMatchObject({ replyTo: 'om_card_final' });
  });
});

describe('ChatPage IM intake', () => {
  it('switches only from the owner’s direct message and retains the browser for queued and quoted turns', async () => {
    const h = await createHarness({ agentKind: 'chatpage', messageReply: 'text', events: [{ type: 'done', terminationReason: 'normal' }] });
    const browserInstanceId = 'inst-2-00000000-0000-4000-8000-000000000001';
    const edgeId = 'inst-2-00000000-0000-4000-8000-000000000002';
    const oldTarget = { clientId: 'client', browserInstanceId };
    const chatpage = { ...oldTarget, browserProfiles: { edge: { browserInstanceId: edgeId } } };
    h.profileConfig.chatpage = chatpage;
    const scope = JSON.stringify([h.controls.profile, 'feishu', 'cli_test', 'oc_dm', 'ou_owner']);
    await writeFile(join(h.tmp.profile, 'chatpage-continuations.json'), JSON.stringify({ version: 1, bindings: {
      [scope]: {
        generation: 0, messages: {}, replies: { om_old_reply: 0 }, tab: { ...oldTarget, tabId: 42 },
        generations: { 0: { target: oldTarget, conversationId: 'external-task-chrome' } },
      },
    } }));
    const adapter = new ChatPageAdapter(chatpage);
    vi.spyOn(adapter, 'browserInstances').mockResolvedValue([{ id: edgeId, label: 'Edge Work', online: true }]);
    vi.spyOn(adapter, 'run').mockImplementation(opts => h.agent.run(opts));
    await startTestBridge({ ...h, agent: adapter });
    const receive = (messageId: string, text: string, props: Partial<NormalizedMessage> = {}) =>
      h.channel.handlers.message?.({ ...message(messageId, text), senderId: 'ou_owner', ...props });
    await receive('om_non_owner_switch', '/profile edge', { senderId: 'ou_user' });
    await receive('om_group_switch', '/profile edge', { chatType: 'group', chatId: 'oc_group' });
    await receive('om_chrome', '发往 Chrome');
    await receive('om_switch', '/profile edge');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ text: expect.stringContaining('已选中 Edge Work · 标识末尾 00000002（飞书别名 edge） · 网关在线。') });
    await receive('om_edge', '发往 Edge');
    await receive('om_chrome_quote', '追问 Chrome', { replyToMessageId: 'om_old_reply' });

    await waitFor(() => h.agent.runOptions.length === 3);
    expect(h.agent.runOptions.map(run => [run.prompt, run.chatpageBinding?.browserInstanceId, run.chatpageBinding?.dispatch?.tab?.tabId])).toEqual([
      ['发往 Chrome', browserInstanceId, 42],
      ['发往 Edge', edgeId, undefined],
      ['追问 Chrome', browserInstanceId, 42],
    ]);
    await receive('om_check', '/profiles');
    expect(h.channel.sent.at(-1)?.content).toEqual(expect.objectContaining({ card: expect.objectContaining({
      header: expect.objectContaining({ title: expect.objectContaining({ content: '选择浏览器 Profile' }) }),
      body: expect.objectContaining({ elements: expect.arrayContaining([
        expect.objectContaining({
          tag: 'select_static',
          options: expect.arrayContaining([
            expect.objectContaining({ text: expect.objectContaining({ content: '当前 · Edge Work · 网关在线 · 00000002' }) }),
          ]),
        }),
      ]) }),
    }) }));
  });

  it('gives the configured operator this app’s direct message and conversation history', async () => {
    const h = await createHarness({ agentKind: 'chatpage', messageReply: 'text', events: [{ type: 'done', terminationReason: 'normal' }] });
    h.profileConfig.chatpage = { mode: 'full', operatorOpenId: 'ou_operator', clientId: 'workspace-client', browserInstanceId: 'workspace-profile' };
    const target = { clientId: 'workspace-client', browserInstanceId: 'workspace-profile' };
    const scope = (app: string, user: string) => JSON.stringify([h.controls.profile, 'feishu', app, 'oc_dm', user]);
    const entry = (conversationId: string) => ({ generation: 0, messages: {}, generations: { 0: { target, conversationId } } });
    await writeFile(join(h.tmp.profile, 'chatpage-continuations.json'), JSON.stringify({ version: 1, bindings: {
      [scope('cli_test', 'ou_owner')]: entry('owner-history'),
      [scope('cli_other', 'ou_operator')]: entry('other-app-history'),
      [scope('cli_test', 'ou_operator')]: entry('operator-history'),
    } }));
    await startTestBridge(h);
    const receive = (messageId: string, senderId: string, chatType: 'p2p' | 'group' = 'p2p') =>
      h.channel.handlers.message?.({ ...message(messageId, '检查当前项目'), senderId, chatType });
    await receive('om_owner', 'ou_owner');
    await receive('om_other', 'ou_user');
    await receive('om_group', 'ou_operator', 'group');
    expect(h.agent.runOptions).toHaveLength(0);
    await receive('om_operator', 'ou_operator');
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(await h.agent.runOptions[0]?.chatpageBinding?.prepare(target, true)).toEqual({ conversationId: 'operator-history' });
  });

  it('passes original attachments and ordered parts to full ChatPage delegation',async()=>{
    const h=await createHarness({agentKind:'chatpage',messageReply:'text',events:[{type:'final_text',content:'done'},{type:'done',terminationReason:'normal'}]});
    h.profileConfig.chatpage={mode:'full',operatorOpenId:'ou_owner'};
    await startTestBridge(h);
    await h.channel.handlers.message?.({...message('om_full_image','请参考 ![image](private_image_key) 改页面 🧩'),senderId:'ou_owner',rawContentType:'post',resources:[{type:'image',fileKey:'private_image_key'}]});
    await waitFor(()=>h.agent.runOptions.length===1);
    const run=h.agent.runOptions[0]!;
    expect(run.prompt).not.toContain('private_image_key');
    expect(run.input?.attachments).toEqual([expect.objectContaining({kind:'image',size:13,sourceMessageId:'om_full_image'})]);
    expect(run.input?.parts.map(part=>part.type)).toContain('attachment');
  });
  it('does not execute when a necessary attachment fails to download',async()=>{
    const h=await createHarness({agentKind:'chatpage',messageReply:'text',events:[{type:'done',terminationReason:'normal'}]});
    h.profileConfig.chatpage={mode:'full',operatorOpenId:'ou_owner'};
    h.channel.rawClient.im.v1.messageResource.get.mockRejectedValue(new Error('download denied'));
    await startTestBridge(h);
    await h.channel.handlers.message?.({...message('om_bad_image','看这张图'),senderId:'ou_owner',rawContentType:'post',resources:[{type:'image',fileKey:'bad'}]});
    await waitFor(()=>h.channel.sent.some(item=>JSON.stringify(item.content).includes('附件未准备完成')));
    expect(h.agent.runOptions).toHaveLength(0);
  });

  it('accepts owner rich text and does not execute embedded control commands', async () => {
    const h=await createHarness({agentKind:'chatpage',messageReply:'text',events:[{type:'final_text',content:'done'},{type:'done',terminationReason:'normal'}]});
    await startTestBridge(h);
    await h.channel.handlers.message?.({...message('om_post','**需求** 🧩\n- 保留列表'),senderId:'ou_owner',rawContentType:'post'});
    await waitFor(()=>h.agent.runOptions.length===1);
    expect(h.agent.runOptions[0]?.prompt).toBe('**需求** 🧩\n- 保留列表');
    await h.channel.handlers.message?.({...message('om_post_command','/new'),senderId:'ou_owner',rawContentType:'post'});
    await waitFor(()=>h.agent.runOptions.length===2);
    expect(h.agent.runOptions[1]?.prompt).toBe('/new');
  });

  it('accepts raw text from the owner in a direct message and blocks groups, other users and attachments', async () => {
    const h = await createHarness({
      agentKind: 'chatpage',
      messageReply: 'text',
      events: [
        { type: 'text', delta: 'ChatPage 结果' },
        { type: 'final_text', content: 'ChatPage 结果' },
        { type: 'done', terminationReason: 'normal' },
      ],
    });
    await startTestBridge(h);

    await h.channel.handlers.message?.(message('om_non_owner', '拒绝其他用户'));
    await h.channel.handlers.message?.({
      ...message('om_group', '拒绝群聊'), senderId: 'ou_owner', chatId: 'oc_group', chatType: 'group',
    });
    await h.channel.handlers.message?.({
      ...message('om_image', '拒绝图片'), senderId: 'ou_owner', rawContentType: 'image',
    });
    await waitFor(() => h.channel.sent.length > 0);
    expect(lastMarkdown(h.channel)).toContain('受支持单聊任务');
    expect(h.agent.runOptions).toHaveLength(0);

    await h.channel.handlers.message?.({
      ...message('om_owner', '只传这条原始消息'), senderId: 'ou_owner',
    });
    await waitFor(() => h.channel.sent.length > 1);
    expect(h.agent.runOptions).toHaveLength(1);
    expect(h.agent.runOptions[0]?.prompt).toBe('只传这条原始消息');
    expect(JSON.stringify(h.channel.sent)).toContain('ChatPage 结果');
  });
  it('lists and selects the owner’s history without dispatching a turn', async () => {
    const h = await createHarness({
      agentKind: 'chatpage',
      messageReply: 'text',
      events: [{ type: 'done', terminationReason: 'normal' }],
    });
    const target = { clientId: 'client', browserInstanceId: 'profile' };
    const scope = JSON.stringify([h.controls.profile, 'feishu', 'cli_test', 'oc_dm', 'ou_owner']);
    await writeFile(join(h.tmp.profile, 'chatpage-continuations.json'), JSON.stringify({
      version: 1,
      bindings: { [scope]: { generation: 1, messages: {}, generations: {
        0: { target, conversationId: 'older' },
        1: { target, conversationId: 'active' },
      } } },
    }));
    await startTestBridge(h);
    const receive = (messageId: string, content: string, senderId = 'ou_owner') =>
      h.channel.handlers.message?.({ ...message(messageId, content), senderId });

    await receive('om_other', '/resume', 'ou_user');
    expect(h.channel.sent).toHaveLength(0);
    await receive('om_list', '/resume');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ text: expect.stringContaining('会话 2（当前）') });
    await receive('om_switch', '/resume 1');
    expect(h.channel.sent.at(-1)?.content).toMatchObject({ text: expect.stringContaining('继续会话 1') });
    expect(h.agent.runOptions).toHaveLength(0);

    await receive('om_followup', '继续之前的问题');
    await waitFor(() => h.agent.runOptions.length === 1);
    expect(await h.agent.runOptions[0]?.chatpageBinding?.prepare(target)).toEqual({ conversationId: 'older' });
  });
});

async function createHarness(options: {
  reactionCreate?: () => Promise<{ data: { reaction_id: string } }>;
  stream?: StreamFn;
  send?: SendFn;
  /** One run's events, or one array per run. */
  events?: FakeAgentEvents;
  messageReply?: 'card' | 'markdown' | 'text';
  /** Codex holds its answer back for a dedicated final reply; Claude streams it. */
  agentKind?: 'claude' | 'codex' | 'chatpage';
} = {}): Promise<{
  tmp: TmpProfile;
  channel: FakeLarkChannel;
  agent: FakeAgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  controls: ReturnType<typeof createControls>;
}> {
  const tmp = await createTmpProfile('markdown-stream-startup-failure-');
  const workspace = await realpath(tmp.workspace);
  const baseProfileConfig = createDefaultProfileConfig({
    agentKind: options.agentKind ?? 'codex',
    accounts: {
      app: {
        id: 'cli_test',
        secret: 'secret',
        tenant: 'feishu',
      },
    },
    access: {
      allowedUsers: ['ou_user'],
    },
    codex: {
      binaryPath: '/usr/local/bin/codex',
    },
    ...(options.messageReply ? { preferences: {
      messageReply: options.messageReply,
      ...(options.agentKind === 'chatpage' ? { messageReplyMigrated: true } : {}),
    } } : {}),
  });
  const profileConfig = {
    ...baseProfileConfig,
    workspaces: {
      ...baseProfileConfig.workspaces,
      default: workspace,
    },
  };
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const agent = new FakeAgentAdapter({
    id: options.agentKind === 'chatpage' ? 'chatpage' : 'codex',
    displayName: options.agentKind === 'chatpage' ? 'ChatPage' : 'Codex',
    events: options.events ?? [
      [
        {
          type: 'error',
          message: 'codex exited with code 1: Error loading config.toml',
          terminationReason: 'failed',
        },
      ],
      [{ type: 'done', terminationReason: 'normal' }],
    ],
  });
  const channel = createFakeLarkChannel(options);
  sdkMock.channel = channel;
  const controls = createControls(profileConfig);
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return {
    tmp,
    channel,
    agent,
    sessions,
    workspaces,
    profileConfig,
    controls,
  };
}

async function startTestBridge(h: {
  tmp?: TmpProfile;
  profileConfig: ReturnType<typeof createDefaultProfileConfig>;
  agent: AgentAdapter;
  sessions: SessionStore;
  workspaces: WorkspaceStore;
  controls: ReturnType<typeof createControls>;
}): Promise<void> {
  const bridge = await startChannel({
    cfg: h.profileConfig,
    agent: h.agent,
    sessions: h.sessions,
    workspaces: h.workspaces,
    controls: h.controls,
    ...(h.tmp && h.profileConfig.agentKind === 'chatpage' ? {
      appPaths: {
        mediaDir: join(h.tmp.profile, 'media'),
        secretsFile: join(h.tmp.profile, 'secrets.json'),
        keystoreSaltFile: join(h.tmp.profile, 'keystore-salt'),
      },
    } : {}),
  });
  cleanups.push(() => bridge.disconnect());
}

function createFakeLarkChannel(harnessOptions: {
  reactionCreate?: () => Promise<{ data: { reaction_id: string } }>;
  stream?: StreamFn;
  send?: SendFn;
} = {}): FakeLarkChannel {
  const handlers: MessageHandlerMap = {};
  const sent: FakeLarkChannel['sent'] = [];
  const channel: FakeLarkChannel = {
    handlers,
    sent,
    botIdentity: { openId: 'ou_bot', name: 'Bridge' },
    rawClient: {
      request: vi.fn(async () => ({ data: { items: [] } })),
      application: {
        v6: {
          application: {
            get: vi.fn(async () => ({
              data: { app: { owner: { owner_id: 'ou_owner' } } },
            })),
          },
        },
      },
      im: {
        v1: {
          message: {
            get: vi.fn(async () => ({ data: { items: [] } })),
          },
          messageResource: {get:vi.fn(async()=>({headers:{'content-type':'image/png'},getReadableStream:()=>Readable.from([Buffer.from('image fixture')])}))},
          messageReaction: {
            create: vi.fn(harnessOptions.reactionCreate ?? (async () => ({ data: { reaction_id: 'reaction_1' } }))),
            delete: vi.fn(async () => ({})),
          },
        },
      },
    },
    on(nextHandlers) {
      Object.assign(handlers, nextHandlers);
    },
    async getAppInfo() { return { ownerId: 'ou_owner' }; },
    async connect() {},
    async disconnect() {},
    async getChatMode() {
      return 'group';
    },
    getConnectionStatus() {
      return { state: 'connected', reconnectAttempts: 0 };
    },
    async send(chatId, content, options) {
      sent.push({ chatId, content, options });
      if (harnessOptions.send) return harnessOptions.send(chatId, content, options);
      return { messageId: `sent_${sent.length}` };
    },
    stream: harnessOptions.stream ?? (async () => {
      await new Promise<void>(() => {});
    }),
    async addReaction(messageId, emojiType) {
      const r = await channel.rawClient.im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      return (r as { data?: { reaction_id?: string } })?.data?.reaction_id ?? '';
    },
    async removeReaction(messageId, reactionId) {
      await channel.rawClient.im.v1.messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      });
    },
  };
  return channel;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createControls(profileConfig: ReturnType<typeof createDefaultProfileConfig>) {
  return {
    profile: 'codex',
    profileConfig,
    ownerRefreshState: 'unknown' as const,
    async refreshOwner() {},
    async restart() {},
    async exit() {},
    configPath: '/tmp/config.json',
    cfg: profileConfig,
    processId: 'proc_test',
  };
}

function message(messageId: string, content: string): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_dm',
    chatType: 'p2p',
    senderId: 'ou_user',
    senderName: 'User',
    content,
    rawContentType: 'text',
    resources: [],
    mentionedBot: false,
    createTime: 1760000001000,
  } as unknown as NormalizedMessage;
}

function lastMarkdown(channel: FakeLarkChannel): string {
  const content = channel.sent.at(-1)?.content as { markdown?: string } | undefined;
  expect(content?.markdown).toBeTypeOf('string');
  return content?.markdown ?? '';
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for async work');
}
