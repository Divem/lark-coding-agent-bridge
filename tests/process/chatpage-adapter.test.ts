import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CardActionEvent, LarkChannel, NormalizedMessage } from '@larksuite/channel';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatPageAdapter } from '../../src/agent/chatpage/adapter';
import { ChatPageContinuations, parseChatPageSessionCommand } from '../../src/agent/chatpage/continuations';
import { ChatPageMobile } from '../../src/bot/chatpage-mobile';
import { PendingQueue } from '../../src/bot/pending-queue';
import type { AgentEvent } from '../../src/agent/types';
import { ActiveRuns } from '../../src/bot/active-runs';
import { createDefaultProfileConfig, normalizeProfileConfig } from '../../src/config/profile-schema';
import { createRootConfig, formatRootConfig } from '../../src/config/profile-store';
import { canUseDm } from '../../src/policy/access';
import { createRuntimeAgent } from '../../src/runtime/agent-runtime';

const ready = { gatewayApiVersion: 2, instances: [{ id: 'inst-2-00000000-0000-4000-8000-000000000001', online: true }] };
const alternateId = 'inst-2-00000000-0000-4000-8000-000000000002';
const active = { taskId: 'task-sample', status: 'running' };
const done = { taskId: 'task-sample', status: 'completed', finalAnswer: '任务结果' };

describe('ChatPage Bridge', () => {
  const cleanup: string[] = [];
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  });

  async function gateway(responses: Record<string, unknown[]>, config?: ConstructorParameters<typeof ChatPageAdapter>[0]) {
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-bridge-test-'));
    cleanup.push(dir);
    const script = join(dir, 'mock-chatpage.mjs');
    const callsFile = join(dir, 'calls.jsonl');
    await writeFile(script, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const callsPath = ${JSON.stringify(callsFile)};
const responses = ${JSON.stringify(responses)};
const args = process.argv.slice(2);
const key = args[1] === 'call' ? args[2] : args[1];
const calls = existsSync(callsPath) ? readFileSync(callsPath, 'utf8').trim().split('\\n').map(JSON.parse) : [];
const previous = calls.filter((call) => call.key === key).length;
const input = readFileSync(0, 'utf8');
appendFileSync(callsPath, JSON.stringify({ key, args, input }) + '\\n');
const response = responses[key]?.[previous];
if (!response) {
  console.error('Unexpected call: ' + key);
  process.exitCode = 1;
} else {
  if (typeof response.fixtureImage === 'string') writeFileSync(args[args.indexOf('--out') + 1], Buffer.from(response.fixtureImage, 'hex'));
  console.log(JSON.stringify(response));
  if (response.ok === false) process.exitCode = 1;
}
`);
    await chmod(script, 0o755);
    let binary = script;
    if (process.platform === 'win32') {
      binary = join(dir, 'mock-chatpage.cmd');
      await writeFile(binary, `@"${process.execPath}" "%~dp0mock-chatpage.mjs" %*\r\n`);
    }
    return {
      adapter: new ChatPageAdapter({ binary, clientId: 'lark-chatpage', tabId: 42, browserInstanceId: "inst-2-00000000-0000-4000-8000-000000000001", pollIntervalMs: 1, ...config }),
      async calls(): Promise<Array<{ key: string; args: string[]; input: string }>> {
        const log = await readFile(callsFile, 'utf8');
        return log.trim().split('\n').map((line) => JSON.parse(line));
      },
    };
  }

  it('persists the profile target and selects the ChatPage runtime', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'chatpage',
      mode: 'team',
      accounts: { app: { id: 'cli_fixture', secret: 'fixture', tenant: 'feishu' } },
      chatpage: {
        clientId: 'lark-chatpage', tabId: 42, browserInstanceId: ready.instances[0]!.id, port: 37831,
        browserProfiles: { edge: { browserInstanceId: alternateId, tabId: 84 } },
      },
    });
    const stored = JSON.parse(formatRootConfig(createRootConfig('chatpage', profile)));
    expect(normalizeProfileConfig(stored.profiles.chatpage)).toMatchObject({
      agentKind: 'chatpage',
      mode: 'personal',
      chatpage: profile.chatpage,
    });
    expect(createRuntimeAgent(profile, { profileDir: tmpdir() })).toBeInstanceOf(ChatPageAdapter);
    for (const browserProfiles of [
      { default: { browserInstanceId: alternateId } },
      { edge: { browserInstanceId: ready.instances[0]!.id } },
      { edge: { browserInstanceId: alternateId, tabId: -1 } },
      { edge: { browserInstanceId: 'inst-legacy' } },
    ]) {
      expect(() => normalizeProfileConfig({ ...profile, chatpage: { ...profile.chatpage, browserProfiles } }))
        .toThrow('chatpage.browserProfiles');
    }
  });

  it('reads desktop history through the selected gateway without dispatching a task', async () => {
    const session = { id: 'conv-desktop', title: 'Desktop task', updatedAt: 12, status: 'running' };
    const { adapter, calls } = await gateway({
      status: [ready, ready],
      chatpage_session_history: [
        { grantId: 'current', sessions: [session] },
        { ok: false, code: 'SCOPE_DENIED' },
      ],
    });
    const id = ready.instances[0]!.id;
    expect(await adapter.sessionHistory(id, { action: 'list' })).toEqual({ grantId: 'current', sessions: [session] });
    await expect(adapter.sessionHistory(id, { action: 'detail', grantId: 'current', conversationId: session.id }))
      .rejects.toMatchObject({ code: 'SCOPE_DENIED' });
    expect((await calls()).map(call => call.key)).toEqual(['status', 'chatpage_session_history', 'status', 'chatpage_session_history']);
  });

  it('submits text once via stdin, reports progress and delivers the final answer', async () => {
    const { adapter, calls } = await gateway({
      status: [ready],
      browser_delegate: [active],
      browser_task_status: [
        { ...active, steps: [{ tool: 'list_tabs', ok: true }] },
        done,
      ],
    });
    const prompt = '读取状态\n<&> $() 多行文本';
    const run = adapter.run({ runId: 'complete', prompt });
    const events = await collect(run.events);
    expect(events).toContainEqual({ type: 'final_text', content: '任务结果' });
    expect(events).toContainEqual({ type: 'done', terminationReason: 'normal' });
    expect(events.some((event) => event.type === 'text' && event.delta.includes('1 个工具步骤'))).toBe(true);
    expect(adapter.latestTaskSummary()).toBe('任务 task-sample · 已完成');
    expect(adapter.latestTaskSummary('complete')).toBe('任务 task-sample · 已完成');
    expect(adapter.latestTaskSummary('another-run')).toBeUndefined();
    expect(await run.waitForExit(10)).toBe(true);

    const observed = await calls();
    expect(observed.map(({ key }) => key)).toEqual([
      'status', 'browser_delegate', 'browser_task_status', 'browser_task_status',
    ]);
    expect(observed[1]).toMatchObject({
      args: [
        'browser', 'call', 'browser_delegate', '--tab', '42', '--stdin', '--stdin-arg', 'task',
        '--client', 'lark-chatpage', '--instance', 'inst-2-00000000-0000-4000-8000-000000000001', '--timeout', '8000', '--json',
      ],
      input: prompt,
    });
    expect(observed[2]?.args).toContain('task-sample');
  });

  it('uploads original inputs before dispatch and never sends local paths in the task', async () => {
    const sha256='a'.repeat(64),metadata={attachmentId:'file-one',name:'input.md',mimeType:'text/markdown',kind:'file' as const,sha256,size:7};
    const {adapter,calls}=await gateway({status:[ready],'upload-input':[{...metadata,assetId:'input-ready'}],
      chatpage_delegate:[{...done,conversationId:'external-full-input'}]}, {mode:'full'});
    const run=adapter.run({runId:'upload',prompt:'Read the attached file',input:{parts:[{type:'text',text:'Read '},{type:'attachment',attachmentId:'file-one'}],attachments:[{...metadata,path:'/private/input.md'}]}});
    expect(await collect(run.events)).toContainEqual({type:'done',terminationReason:'normal'});
    const observed=await calls();expect(observed.map(row=>row.key)).toEqual(['status','upload-input','chatpage_delegate']);
    const task=JSON.parse(observed[2]!.args[observed[2]!.args.indexOf('--args-json')+1]!);
    expect(task.input.attachments).toEqual([{...metadata,assetId:'input-ready'}]);
    expect(JSON.stringify(task)).not.toContain('/private/');
    expect(observed[2]!.input).toBe('Read the attached file');
  });

  it('failed required uploads do not submit a task', async () => {
    const {adapter,calls}=await gateway({status:[ready],'upload-input':[{ok:false,code:'INPUT_LIMIT'}]}, {mode:'full'});
    const run=adapter.run({runId:'failed-upload',prompt:'Read file',input:{parts:[{type:'attachment',attachmentId:'one'}],attachments:[{attachmentId:'one',path:'/private/file',name:'input.txt',mimeType:'text/plain',kind:'file',sha256:'a'.repeat(64),size:1}]}});
    const events=await collect(run.events);expect(events.some(event=>event.type==='error')).toBe(true);
    expect((await calls()).map(row=>row.key)).toEqual(['status','upload-input']);
  });

  it('continues after restart and opens an independent conversation at an explicit boundary', async () => {
    const oldId = 'external-task-original';
    const newId = 'external-task-replacement';
    const { adapter, calls } = await gateway({
      status: [ready, ready, ready, ready],
      browser_delegate: [
        { ...done, conversationId: oldId },
        { ...done, taskId: 'task-follow-up', conversationId: oldId },
        { ...done, taskId: 'task-replacement', conversationId: newId },
        { ...done, taskId: 'task-resumed', conversationId: oldId },
      ],
    });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-binding-'));
    cleanup.push(dir);
    const path = join(dir, 'continuations.json');
    let store = new ChatPageContinuations(path);
    await store.load();
    const runTurn = (message: string) => collect(adapter.run({
      runId: message, prompt: message, chatpageBinding: store.turn('chat', store.generation('chat'), [message]),
    }).events);
    expect(await runTurn('first')).toContainEqual({ type: 'final_text', content: '任务结果' });
    store = new ChatPageContinuations(path);
    await store.load();
    expect(await runTurn('second')).toContainEqual({ type: 'final_text', content: '任务结果' });
    expect(await store.switchSession('chat', 'reset')).toBe(true);
    expect(await runTurn('third')).toContainEqual({ type: 'final_text', content: '任务结果' });
    expect((await store.listSessions('chat', 1))).toContain('会话 2（当前）');
    expect(await store.listSessions('chat', 1)).toContain('会话 1');
    expect(await store.resumeSession('chat', 'resume-first', 1)).toBe('resumed');
    expect(await store.listSessions('chat', 1)).toContain('会话 1（当前）');
    expect(await store.resumeSession('chat', 'resume-first', 2)).toBe('duplicate');
    expect(await store.resumeSession('another-chat', 'resume-foreign', 1)).toBe('missing');
    store = new ChatPageContinuations(path);
    await store.load();
    expect(await runTurn('resumed')).toContainEqual({ type: 'final_text', content: '任务结果' });
    const delegated = (await calls()).filter(call => call.key === 'browser_delegate');
    expect(delegated.map(call => JSON.parse(call.args[call.args.indexOf('--args-json') + 1]!))).toEqual([
      { continuationVersion: 1 },
      { continuationVersion: 1, conversationId: oldId },
      { continuationVersion: 1 },
      { continuationVersion: 1, conversationId: oldId },
    ]);
  });

  it.each([
    { full: false, submit: 'browser_delegate', status: 'browser_task_status', missing: { ok: false, code: 'TOOL_ABORTED' } },
    { full: true, submit: 'chatpage_delegate', status: 'chatpage_task_status', missing: { status: 'unconfirmed' } },
  ])('continues a confirmed conversation after the prior $status becomes unavailable', async ({ full, submit, status, missing }) => {
    const conversationId = 'external-task-restart';
    const prior = { ...active, taskId: 'task-previous', conversationId };
    const { adapter, calls } = await gateway({
      status: [ready, ready, ready],
      [submit]: [prior, { ...done, taskId: 'task-next', conversationId }],
      [status]: [missing, missing],
    }, full ? { mode: 'full' } : undefined);
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-unconfirmed-prior-'));
    cleanup.push(dir);
    const file = join(dir, 'bindings.json');
    let store = new ChatPageContinuations(file);
    const run = (id: string) => collect(adapter.run({
      runId: id, prompt: id, chatpageBinding: store.turn('dm', 0, [id]),
    }).events);
    expect((await run('previous-message')).at(-1)).toMatchObject({ type: 'error' });
    store = new ChatPageContinuations(file);
    await store.load();
    expect(await run('new-message')).toContainEqual({ type: 'final_text', content: '任务结果' });
    store = new ChatPageContinuations(file);
    await store.load();
    expect(store.summary('dm')).toBe('任务 task-next · 已完成\n任务 task-previous · 结果待核实');
    expect(await run('previous-message')).toEqual([{ type: 'done', terminationReason: 'normal' }]);
    const gatewayCalls = (await calls()).filter(call => call.key !== 'status');
    expect(gatewayCalls.map(call => call.key)).toEqual([submit, status, status, submit]);
    expect(gatewayCalls.filter(call => call.key === submit).map(call => call.input)).toEqual(['previous-message', 'new-message']);
    const next = gatewayCalls.at(-1)!;
    expect(JSON.parse(next.args[next.args.indexOf('--args-json') + 1]!)).toEqual(full
      ? { requestId: 'new-message', conversationId }
      : { continuationVersion: 1, conversationId });
  });

  it.each([
    { previousStatus: { status: 'needs-approval' }, error: '仍在运行' },
    { previousStatus: { ok: false, code: 'CLIENT_UNAUTHORIZED' }, error: '配对' },
    { previousStatus: { status: 'unconfirmed', taskId: 'task-other' }, error: 'INVALID_RESPONSE' },
  ])('keeps the old attempt when its status cannot authorize a follow-up ($error)', async ({ previousStatus, error }) => {
    const conversationId = 'external-task-protected';
    const { adapter, calls } = await gateway({
      status: [ready],
      chatpage_task_status: [{ taskId: 'task-previous', conversationId, ...previousStatus }],
    }, { mode: 'full' });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-protected-prior-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'bindings.json'));
    const older = store.turn('dm', 0, ['previous-message']);
    const target = { clientId: 'lark-chatpage', browserInstanceId: ready.instances[0]!.id };
    await older.prepare(target, true);
    await older.reserve();
    await older.accepted({ taskId: 'task-previous', conversationId, status: 'running', full: true });
    const run = adapter.run({ runId: 'new', prompt: 'new-message', chatpageBinding: store.turn('dm', 0, ['new-message']) });
    expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining(error) });
    expect((await calls()).map(call => call.key)).toEqual(['status', 'chatpage_task_status']);
    expect(store.hasMessage('dm', 'new-message')).toBe(false);
    expect(store.summary('dm')).toContain('task-previous');
  });

  it.each([
    { code: 'DELEGATE_NOT_ACCEPTED', reason: '未能受理本轮' },
    { code: 'DELEGATE_SESSION_MISSING', reason: '会话已不可续接' },
  ])('keeps the binding and old unknown result when ChatPage rejects the follow-up ($code)', async ({ code, reason }) => {
    const conversationId = 'external-task-admission';
    const { adapter, calls } = await gateway({
      status: [ready, ready],
      browser_delegate: [
        { ok: false, code },
        { ...done, taskId: 'task-follow-up', conversationId },
      ],
      browser_task_status: [{ ok: false, code: 'TOOL_ABORTED' }],
    });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-admission-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'bindings.json'));
    const previous = store.turn('dm', 0, ['old-attempt']);
    await previous.prepare({ clientId: 'lark-chatpage', browserInstanceId: ready.instances[0]!.id });
    await previous.reserve();
    await previous.accepted({ taskId: 'task-previous', conversationId, status: 'running' });
    const run = (id: string) => collect(adapter.run({ runId: id, prompt: id, chatpageBinding: store.turn('dm', 0, [id]) }).events);
    expect((await run('rejected')).at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining(reason) });
    expect(store.summary('dm')).toBe('任务 task-previous · 已受理，状态待核实');
    expect(await run('later')).toContainEqual({ type: 'final_text', content: '任务结果' });
    expect(store.summary('dm')).toContain('任务 task-previous · 结果待核实');
    const dispatched = (await calls()).filter(call => call.key === 'browser_delegate');
    expect(dispatched.map(call => call.input)).toEqual(['rejected', 'later']);
    expect(dispatched.map(call => JSON.parse(call.args[call.args.indexOf('--args-json') + 1]!))).toEqual([
      { continuationVersion: 1, conversationId }, { continuationVersion: 1, conversationId },
    ]);
  });

  it('preserves old queue routes and unresolved attempts when switching back to a recorded session', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-resume-queue-'));
    cleanup.push(dir);
    const path = join(dir, 'continuations.json');
    const target = { clientId: 'client', browserInstanceId: 'profile' };
    await writeFile(path, JSON.stringify({ version: 1, bindings: { chat: {
      generation: 1, messages: {},
      generations: { 0: { target, conversationId: 'older' }, 1: { target, conversationId: 'active' } },
    } } }));
    const store = new ChatPageContinuations(path);
    await store.load();
    expect(await store.listSessions('chat', 1)).toContain('会话 2（当前）');
    const queued = store.turn('chat', 1, ['before-switch']);
    const original = store.turn('chat', 0, ['unconfirmed']);
    await original.prepare(target);
    await original.reserve();
    expect(await store.resumeSession('chat', 'go-back', 1)).toBe('resumed');
    expect(store.generation('chat')).toBe(2);
    expect((await queued.prepare(target))?.conversationId).toBe('active');
    const resumed = store.turn('chat', 2, ['after-switch']);
    await expect(resumed.prepare(target)).rejects.toThrow('待核实');
    await original.rejected();
    expect((await resumed.prepare(target))?.conversationId).toBe('older');
    expect(await store.resumeSession('chat', 'switch-again', 1)).toBe('resumed');
    expect(store.generation('chat')).toBe(2);
  });

  it('keeps an uncertain first submission paused until an explicit switch', async () => {
    const { adapter, calls } = await gateway({
      status: [ready, ready, ready],
      browser_delegate: [
        { ok: false, code: 'TOOL_TIMEOUT' },
        { ...done, conversationId: 'external-task-new' },
      ],
    });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-uncertain-'));
    cleanup.push(dir);
    const file = join(dir, 'bindings.json');
    let store = new ChatPageContinuations(file);
    await store.load();
    const run = (id: string) => collect(adapter.run({
      runId: id, prompt: id, chatpageBinding: store.turn('chat', store.generation('chat'), [id]),
    }).events);
    expect((await run('first')).at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('暂无法确认') });
    store = new ChatPageContinuations(file);
    await store.load();
    expect((await run('second')).at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('待核实') });
    await store.switchSession('chat', 'reset');
    expect(await run('third')).toContainEqual({ type: 'final_text', content: '任务结果' });
    expect((await calls()).filter(call => call.key === 'browser_delegate').map(call => call.input)).toEqual(['first', 'third']);
  });

  it('keeps new bindings isolated from duplicates, target changes and old task results', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-scope-'));
    cleanup.push(dir);
    const path = join(dir, 'continuations.json');
    const store = new ChatPageContinuations(path);
    const target = { clientId: 'client', browserInstanceId: 'instance-a' };
    const initial = store.turn('owner-a', 0, ['m1']);
    await initial.prepare(target);
    expect(await initial.reserve()).toBe(true);
    expect(store.summary('owner-a')).toContain('待核实');
    await initial.accepted({ taskId: 'old', conversationId: 'conversation-a', status: 'running' });
    expect(await store.switchSession('owner-a', 'new')).toBe(true);
    expect(await store.switchSession('owner-a', 'new')).toBe(false);
    expect(await store.turn('owner-a', 1, ['m1']).prepare(target)).toBeNull();
    expect(await store.turn('owner-b', 0, ['m1']).prepare(target)).toEqual({});
    await expect(store.turn('owner-a', 0, ['m2']).prepare({ ...target, browserInstanceId: 'instance-b' }))
      .rejects.toThrow('目标已变更');
    expect(await store.switchBrowserProfile('owner-a', 'switch-browser', 'instance-b')).toBe('switched');
    const replacement = store.turn('owner-a', 2, ['m2']);
    await replacement.prepare({ ...target, browserInstanceId: 'instance-b' });
    await replacement.reserve();
    await replacement.accepted({ taskId: 'new-task', conversationId: 'conversation-b', status: 'running' });
    await initial.settled({ taskId: 'old', conversationId: 'conversation-a', status: 'completed' });
    expect(store.summary('owner-a')).toContain('new-task');
    const broken = join(dir, 'directory-target');
    await mkdir(broken);
    const unwritable = new ChatPageContinuations(broken);
    const failedTurn = unwritable.turn('owner-a', 0, ['blocked']);
    await failedTurn.prepare(target);
    await expect(failedTurn.reserve()).rejects.toThrow();
    expect(unwritable.hasMessage('owner-a', 'blocked')).toBe(false);
  });

  it('rejects an older extension without a fallback submission', async () => {
    const { adapter, calls } = await gateway({
      status: [ready],
      browser_delegate: [{ ok: false, code: 'INVALID_ARGUMENTS' }],
      help: [{ inputSchema: { properties: { task: {} } } }],
    });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-old-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'bindings.json'));
    const run = adapter.run({ runId: 'old', prompt: 'test', chatpageBinding: store.turn('chat', 0, ['message']) });
    expect((await collect(run.events)).at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('升级') });
    expect((await calls()).map(call => call.key)).toEqual(['status', 'browser_delegate', 'help']);
  });

  it('isolates queue batches and recognizes only unquoted complete commands', async () => {
    const raw = { rawContentType: 'text', content: ' /New ', resources: [] };
    expect(parseChatPageSessionCommand(raw)).toEqual({ type: 'new' });
    expect(parseChatPageSessionCommand({ ...raw, content: '开启新会话' })).toEqual({ type: 'new' });
    expect(parseChatPageSessionCommand({ ...raw, content: '/new later' })).toBeUndefined();
    expect(parseChatPageSessionCommand({ ...raw, replyToMessageId: 'quoted' })).toBeUndefined();
    expect(parseChatPageSessionCommand({ ...raw, rawContentType: 'merge_forward' })).toBeUndefined();
    expect(parseChatPageSessionCommand({ ...raw, content: '/Resume' })).toEqual({ type: 'list', page: 1 });
    expect(parseChatPageSessionCommand({ ...raw, content: '/resume list 2' })).toEqual({ type: 'list', page: 2 });
    expect(parseChatPageSessionCommand({ ...raw, content: '/resume 2' })).toEqual({ type: 'resume', number: 2 });
    expect(parseChatPageSessionCommand({ ...raw, content: '/resume 0' })).toEqual({ type: 'usage' });
    expect(parseChatPageSessionCommand({ ...raw, content: '/resume 2', replyToMessageId: 'quoted' })).toBeUndefined();
    const seen: unknown[] = [];
    let flushed!: () => void;
    const ready = new Promise<void>(resolve => { flushed = resolve; });
    const queue = new PendingQueue(1, (_scope, batch, generation) => {
      seen.push([generation, batch.map(message => message.content)]);
      if (seen.length === 2) flushed();
    });
    queue.block('dm');
    const msg = (content: string): Parameters<PendingQueue['push']>[1] => ({
      ...raw, content, messageId: content, chatType: 'p2p', chatId: 'dm',
      senderId: 'owner', senderName: 'Owner', mentionedBot: false, mentions: [], mentionAll: false,
      createTime: Date.now(),
    });
    queue.push('dm', msg('old a'), 0);
    queue.push('dm', msg('old b'), 0);
    queue.push('dm', msg('new a'), 1);
    queue.unblock('dm');
    await ready;
    expect(seen).toEqual([[0, ['old a', 'old b']], [1, ['new a']]]);

    const routed: unknown[] = [];
    let routesFlushed!: () => void;
    const routesReady = new Promise<void>(resolve => { routesFlushed = resolve; });
    const routes = new PendingQueue(1, (_scope, batch, generation, dispatch) => {
      routed.push([generation, batch.map(message => message.content), dispatch]);
      if (routed.length === 2) routesFlushed();
    });
    const firstTab = { clientId: 'client', browserInstanceId: 'profile', tabId: 42 };
    const secondTab = { ...firstTab, tabId: 84 };
    routes.block('dm');
    routes.push('dm', msg('first tab'), 0, { tab: firstTab });
    routes.push('dm', msg('second tab'), 0, { tab: secondTab });
    routes.unblock('dm');
    await routesReady;
    expect(routed).toEqual([
      [0, ['first tab'], { tab: firstTab }],
      [0, ['second tab'], { tab: secondTab }],
    ]);
  });

  it('uses the selected pinned tab for screenshots and protected quick actions', async () => {
    const { adapter, calls } = await gateway({
      status: [ready, ready, ready, ready],
      tabs: [{ text: 'Tabs\n- id=84（当前） Target — https://example.org/path?secret=local\n- id=89 Settings — chrome://settings/' }],
      browser_screenshot: [{ ok: true, fixtureImage: '89504e470d0a1a0a' }],
      browser_list_quick_actions: [{ actions: [{ id: 'summary', label: '总结网页' }] }],
      help: [{ inputSchema: { properties: { continuationVersion: {} } } }],
      browser_run_quick_action: [{ ...done, conversationId: 'external-task-action' }],
    });
    const listing = await adapter.listTabs();
    expect(listing.tabs).toEqual([{ id: 84, title: 'Target', host: 'example.org' }]);
    const tab = { ...listing.identity, tabId: 84 };
    expect((await adapter.screenshot(tab)).toString('hex')).toBe('89504e470d0a1a0a');
    expect(await adapter.listQuickActions()).toEqual([{ id: 'summary', label: '总结网页' }]);
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-action-binding-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'binding.json'));
    const run = adapter.run({
      runId: 'action', prompt: 'mobile action', chatpageBinding: store.turn('dm', 0, ['message'], { tab, actionId: 'summary' }),
    });
    const events = await collect(run.events);
    expect(events).toContainEqual({ type: 'final_text', content: '任务结果' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'chatpage_task', browser: expect.stringContaining('标识末尾 00000001') }));
    const inspect = await calls();
    expect(inspect.find(call => call.key === 'browser_screenshot')?.args).toContain('84');
    const listed = inspect.find(call => call.key === 'browser_list_quick_actions')!;
    expect(listed.args[listed.args.indexOf('--args-json') + 1]).toBe('{}');
    const delegated = inspect.find(call => call.key === 'browser_run_quick_action')!;
    expect(JSON.parse(delegated.args[delegated.args.indexOf('--args-json') + 1]!)).toEqual({ actionId: 'summary', tabId: 84 });
    expect(delegated.input).toBe('');
    expect(inspect.findIndex(call => call.key === 'help')).toBeLessThan(inspect.indexOf(delegated));
  });

  it('keeps old tasks on their Profile, persists the selection and declines an offline target', async () => {
    const defaultId = ready.instances[0]!.id;
    const bothOnline = { ...ready, instances: [...ready.instances, { id: alternateId, online: true }] };
    const { adapter, calls } = await gateway({
      status: [bothOnline, bothOnline, bothOnline, { ...ready, instances: [...ready.instances, { id: alternateId, online: false }] }],
      browser_delegate: [
        { ...done, conversationId: 'external-task-chrome' },
        { ...done, conversationId: 'external-task-edge' },
        { ...done, conversationId: 'external-task-chrome' },
      ],
    }, { browserProfiles: { edge: { browserInstanceId: alternateId, tabId: 84 } } });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-profile-switch-'));
    cleanup.push(dir);
    const file = join(dir, 'bindings.json');
    const store = new ChatPageContinuations(file);
    const run = (sessions: ChatPageContinuations, generation: number, id: string) => collect(adapter.run({
      runId: id, prompt: id, chatpageBinding: sessions.turn('dm', generation, [id]),
    }).events);

    store.markQueued('dm', 0);
    expect(await store.switchBrowserProfile('dm', 'switch-edge', alternateId, defaultId)).toBe('switched');
    expect(await run(store, 0, 'queued-before-switch')).toContainEqual({ type: 'final_text', content: '任务结果' });
    await store.saveReply('dm', 0, 'old-reply');
    expect(await run(store, 1, 'first-edge-task')).toContainEqual({ type: 'final_text', content: '任务结果' });
    expect(await store.switchBrowserProfile('dm', 'same-target', alternateId, defaultId)).toBe('current');

    const restored = new ChatPageContinuations(file);
    await restored.load();
    expect(restored.generation('dm')).toBe(1);
    expect(restored.browserInstance('dm')).toBe(alternateId);
    const quoted = restored.repliedGeneration('dm', 'old-reply');
    expect(quoted).toBe(0);
    expect(await run(restored, quoted!, 'follow-chrome')).toContainEqual({ type: 'final_text', content: '任务结果' });
    expect(restored.browserInstance('dm')).toBe(alternateId);
    expect(await restored.switchSession('dm', 'new-edge')).toBe(true);
    expect(restored.browserInstance('dm')).toBe(alternateId);
    expect((await run(restored, restored.generation('dm'), 'edge-offline')).at(-1))
      .toMatchObject({ type: 'error', message: expect.stringContaining('离线') });
    expect(await restored.resumeSession('dm', 'back-to-chrome', 1)).toBe('resumed');
    expect(restored.browserInstance('dm')).toBe(defaultId);

    const dispatched = (await calls()).filter(call => call.key === 'browser_delegate');
    expect(dispatched.map(call => [
      call.args[call.args.indexOf('--instance') + 1],
      call.args[call.args.indexOf('--tab') + 1],
      JSON.parse(call.args[call.args.indexOf('--args-json') + 1]!).conversationId,
    ])).toEqual([
      [defaultId, '42', undefined],
      [alternateId, '84', undefined],
      [defaultId, '42', 'external-task-chrome'],
    ]);
  });

  it('routes card menus to the selected tab and persists pinned actions', async () => {
    const { adapter, calls } = await gateway({
      status: [ready, ready, ready, {
        ...ready,
        instances: [
          { ...ready.instances[0], label: 'chrome-dawin' },
          { id: alternateId, label: 'edge-work', online: false },
          { id: 'inst-2-00000000-0000-4000-8000-000000000003', label: 'unconfigured', online: true },
        ],
      }, { ...ready, instances: [{ id: alternateId, label: 'edge-work', online: false }] },
      { ok: false, code: 'DAEMON_UNREACHABLE' }, ready],
      tabs: [
        { text: 'Tabs\n- id=42（当前） First — https://example.com/\n- id=84 Second — https://example.org/' },
        { text: 'Tabs\n- id=42（当前） First — https://example.com/\n- id=84 Second — https://example.org/' },
      ],
      browser_list_quick_actions: [{ actions: [{ id: 'summary', label: '总结网页' }] }],
    }, { browserProfiles: { edge: { browserInstanceId: alternateId } } });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-mobile-menu-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'binding.json'));
    let sent = 0;
    const send = vi.fn(async (_chatId: string, _content: { text?: string; card?: object }) => ({ messageId: `om_${++sent}` }));
    const channel = {
      send,
      getConnectionStatus: () => ({ state: 'connected' }),
      rawClient: { im: { v1: { message: {} } } },
    } as unknown as LarkChannel;
    const mobile = new ChatPageMobile(channel, adapter, store, new ActiveRuns(), () => 'oc_fixture');
    const command = (content: string): NormalizedMessage => ({
      messageId: `message-${content}`, chatId: 'oc_fixture', chatType: 'p2p', senderId: 'owner', senderName: 'Owner',
      content, rawContentType: 'text', resources: [], mentionedBot: false, mentions: [], mentionAll: false, createTime: Date.now(),
    });
    const enqueue = vi.fn();

    expect(await mobile.command(command('/tabs'), 'dm', enqueue)).toBe(true);
    expect(send.mock.lastCall?.[1].card).toEqual(expect.objectContaining({ body: { elements: expect.arrayContaining([
      expect.objectContaining({
        tag: 'select_static',
        options: [
          { text: { tag: 'plain_text', content: '42 · First' }, value: '42' },
          { text: { tag: 'plain_text', content: '84 · Second' }, value: '84' },
        ],
        behaviors: [{ type: 'callback', value: { chatpage: 'tab-select' } }],
      }),
    ]) } }));
    const chooseSecond: CardActionEvent = {
      messageId: 'om_1', chatId: 'oc_fixture', operator: { openId: 'owner' },
      action: { tag: 'select_static', value: { chatpage: 'tab-select' }, option: '84' },
    };
    await mobile.callback(chooseSecond, 'other-dm', enqueue);
    expect(mobile.selectedTab('dm')).toBeUndefined();
    await mobile.callback(chooseSecond, 'dm', enqueue);
    expect(mobile.selectedTab('dm')).toEqual({ clientId: 'lark-chatpage', browserInstanceId: ready.instances[0]!.id, tabId: 84 });
    expect(await mobile.takeTaskTab('dm')).toEqual(mobile.selectedTab('dm'));
    expect(await mobile.takeTaskTab('dm')).toEqual(mobile.selectedTab('dm'));

    expect(await mobile.command(command('/actions'), 'dm', enqueue)).toBe(true);
    const actionMenuId = `om_${sent}`;
    await mobile.callback({
      messageId: actionMenuId, chatId: 'oc_fixture', operator: { openId: 'owner' },
      action: { tag: 'select_static', value: { chatpage: 'choose' }, option: '0' },
    }, 'dm', enqueue);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ content: '总结网页' }), {
      tab: mobile.selectedTab('dm'), actionId: 'summary', replyTo: actionMenuId,
    });

    await mobile.command(command('/pin-action 总结网页'), 'dm', enqueue);
    expect(store.pinnedActions('dm')).toEqual(['总结网页']);
    const reopened = new ChatPageContinuations(join(dir, 'binding.json'));
    await reopened.load();
    expect(reopened.pinnedActions('dm')).toEqual(['总结网页']);
    await mobile.command(command('/unpin-action 总结网页'), 'dm', enqueue);
    expect(store.pinnedActions('dm')).toEqual([]);

    await mobile.command(command('/profiles'), 'dm', enqueue);
    const profilesCard = send.mock.lastCall?.[1].card;
    expect(profilesCard).toEqual(expect.objectContaining({
      header: expect.objectContaining({ title: expect.objectContaining({ content: '选择浏览器 Profile' }) }),
      body: expect.objectContaining({ elements: expect.arrayContaining([
        expect.objectContaining({
          tag: 'select_static',
          initial_option: '0',
          options: [
            expect.objectContaining({ text: expect.objectContaining({ content: '当前 · chrome-dawin · 网关在线 · 00000001' }) }),
            expect.objectContaining({ text: expect.objectContaining({ content: 'edge-work · 网关离线 · 00000002' }) }),
          ],
          behaviors: [{ type: 'callback', value: { chatpage: 'choose' } }],
        }),
      ]) }),
    }));
    expect(JSON.stringify(profilesCard)).not.toContain('unconfigured');
    const profileMenuId = `om_${sent}`;
    await mobile.callback({
      ...chooseSecond, messageId: profileMenuId, action: { tag: 'select_static', value: { chatpage: 'choose' }, option: '1' },
    }, 'dm', enqueue);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', {
      text: '已选中 edge-work · 标识末尾 00000002（飞书别名 edge） · 网关离线。',
    }, expect.anything());
    expect(mobile.selectedBrowser('dm')).toBe(alternateId);
    expect(mobile.selectedTab('dm')).toBeUndefined();
    await mobile.command(command('/profiles'), 'dm', enqueue);
    expect(send.mock.lastCall?.[1].card).toEqual(expect.objectContaining({
      body: expect.objectContaining({ elements: expect.arrayContaining([
        expect.objectContaining({
          tag: 'select_static',
          initial_option: '1',
          options: expect.arrayContaining([
            expect.objectContaining({ text: expect.objectContaining({ content: '当前 · edge · 网关状态未知 · 00000002' }) }),
          ]),
        }),
      ]) }),
    }));
    const edgeProfileMenuId = `om_${sent}`;
    await mobile.callback(chooseSecond, 'dm', enqueue);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', { text: expect.stringContaining('Profile 已切换') }, expect.anything());
    await mobile.callback({
      ...chooseSecond, messageId: edgeProfileMenuId,
      action: { tag: 'select_static', value: { chatpage: 'choose' }, option: '0' },
    }, 'dm', enqueue);
    expect(mobile.selectedBrowser('dm')).toBe(ready.instances[0]!.id);
    expect(mobile.selectedTab('dm')?.tabId).toBe(84);
    expect((await calls()).filter(call => call.key === 'status')).toHaveLength(7);
  });

  it('paginates tab dropdowns and rechecks availability before selecting a single-use task tab', async () => {
    const { adapter } = await gateway({}, { mode: 'full', browserProfiles: { edge: { browserInstanceId: alternateId } } });
    const identity = { clientId: 'client', browserInstanceId: ready.instances[0]!.id };
    const tabs = Array.from({ length: 10 }, (_, index) => ({ id: index + 1, title: `网页 ${index + 1}`, host: 'example.com' }));
    const listing = vi.spyOn(adapter, 'listTabs').mockResolvedValue({ identity, tabs });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-tabs-dropdown-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'bindings.json'));
    let sent = 0;
    const send = vi.fn(async (..._args: Parameters<LarkChannel['send']>) => ({ messageId: `om_tabs_${++sent}` }));
    const mobile = new ChatPageMobile({ send } as unknown as LarkChannel, adapter, store, new ActiveRuns(), () => 'oc_fixture');
    const enqueue = vi.fn();
    const select = (messageId: string, option: string): CardActionEvent => ({
      messageId, chatId: 'oc_fixture', operator: { openId: 'owner' },
      action: { tag: 'select_static', value: { chatpage: 'tab-select' }, option },
    });
    await mobile.command(textMessage('tabs-command', '/tabs'), 'dm', enqueue);
    const firstPage = `om_tabs_${sent}`;
    expect(JSON.stringify(send.mock.lastCall?.[1])).toContain('下一页');
    await mobile.callback(select(firstPage, '1'), 'other-dm', enqueue);
    expect(store.nextTaskTab('other-dm', identity.browserInstanceId)).toBeUndefined();
    await mobile.callback({
      messageId: firstPage, chatId: 'oc_fixture', operator: { openId: 'owner' },
      action: { tag: 'button', value: { chatpage: 'tab-page', index: 2 } },
    }, 'dm', enqueue);
    const secondPage = `om_tabs_${sent}`;
    expect(send.mock.lastCall?.[1]).toEqual({ card: expect.objectContaining({ body: { elements: expect.arrayContaining([
      expect.objectContaining({ tag: 'select_static', options: [
        { text: { tag: 'plain_text', content: '9 · 网页 9' }, value: '9' },
        { text: { tag: 'plain_text', content: '10 · 网页 10' }, value: '10' },
      ] }),
    ]) } }) });
    await mobile.callback(select(secondPage, '1'), 'dm', enqueue);
    expect(store.nextTaskTab('dm', identity.browserInstanceId)).toBeUndefined();
    await mobile.callback(select(secondPage, '10'), 'dm', enqueue);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', { text: '下一条文本任务将使用网页 10。' }, expect.anything());
    expect(await mobile.takeTaskTab('dm')).toEqual({ ...identity, tabId: 10 });
    expect(await mobile.takeTaskTab('dm')).toBeUndefined();
    listing.mockResolvedValue({ identity, tabs: tabs.filter(tab => tab.id !== 9) });
    await mobile.callback(select(secondPage, '9'), 'dm', enqueue);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', { text: '该标签页已不可用，请重新发送 /tabs。' }, expect.anything());
    expect(store.nextTaskTab('dm', identity.browserInstanceId)).toBeUndefined();
    await store.switchBrowserProfile('dm', 'switch-edge', alternateId, identity.browserInstanceId);
    await mobile.callback(select(secondPage, '10'), 'dm', enqueue);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', { text: '浏览器 Profile 已切换，请重新发送 /tabs。' }, expect.anything());
    expect(enqueue).not.toHaveBeenCalled();
    listing.mockResolvedValue({ identity, tabs: [] });
    await mobile.command(textMessage('empty-tabs', '/tabs'), 'dm', enqueue);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', { text: '当前窗口没有可选网页标签。' }, expect.anything());
  });

  it('selects a project from a dropdown and rejects stale or unavailable choices', async () => {
    const { adapter } = await gateway({}, { mode: 'full' });
    const projects = [
      { id: 'workspace-000000000000000000000001', name: 'Docs', isDefault: true },
      { id: 'workspace-000000000000000000000002', name: 'Repository', isDefault: false },
      { id: 'workspace-000000000000000000000003', name: 'Repository', isDefault: false },
    ];
    const listing = vi.spyOn(adapter, 'listWorkspaces').mockResolvedValue(projects);
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-project-menu-'));
    cleanup.push(dir);
    const path = join(dir, 'binding.json');
    const store = new ChatPageContinuations(path);
    await store.selectWorkspace('dm', projects[0]!.id);
    let sent = 0;
    const send = vi.fn(async (..._args: Parameters<LarkChannel['send']>) => ({ messageId: `om_project_${++sent}` }));
    const mobile = new ChatPageMobile({ send } as unknown as LarkChannel, adapter, store, new ActiveRuns(), () => 'oc_fixture');
    const enqueue = vi.fn();
    const command = (content: string) => textMessage(`command_${sent}`, content);
    const choose = (messageId: string, option: string): CardActionEvent => ({
      messageId, chatId: 'oc_fixture', operator: { openId: 'owner' },
      action: { tag: 'select_static', value: { chatpage: 'project' }, option },
    });

    expect(await mobile.command(command('/projects'), 'dm', enqueue)).toBe(true);
    const menuId = `om_project_${sent}`;
    expect(send.mock.lastCall?.[1]).toEqual({ card: expect.objectContaining({
      body: { elements: expect.arrayContaining([
        expect.objectContaining({
          tag: 'select_static', initial_option: projects[0]!.id,
          options: [
            { text: { tag: 'plain_text', content: 'Docs（默认）' }, value: projects[0]!.id },
            { text: { tag: 'plain_text', content: `Repository · ${projects[1]!.id}` }, value: projects[1]!.id },
            { text: { tag: 'plain_text', content: `Repository · ${projects[2]!.id}` }, value: projects[2]!.id },
          ],
          behaviors: [{ type: 'callback', value: { chatpage: 'project' } }],
        }),
      ]) },
    }) });
    await mobile.callback(choose(menuId, projects[2]!.id), 'other-dm', enqueue);
    expect(store.selectedWorkspace('other-dm', 0)).toBeUndefined();
    await mobile.callback(choose(menuId, 'workspace-not-in-menu'), 'dm', enqueue);
    expect(store.selectedWorkspace('dm', 0)).toBe(projects[0]!.id);
    await mobile.callback(choose(menuId, projects[2]!.id), 'dm', enqueue);
    expect(store.selectedWorkspace('dm', 0)).toBe(projects[2]!.id);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', {
      text: '已切换到项目「Repository」，当前会话的后续任务将使用该项目。',
    }, { replyTo: menuId });
    const restored = new ChatPageContinuations(path);
    await restored.load();
    expect(restored.selectedWorkspace('dm', 0)).toBe(projects[2]!.id);
    expect(enqueue).not.toHaveBeenCalled();

    await mobile.command(command('/project'), 'dm', enqueue);
    const nextMenuId = `om_project_${sent}`;
    expect(JSON.stringify(send.mock.lastCall?.[1])).toContain(`"initial_option":"${projects[2]!.id}"`);
    listing.mockResolvedValue([projects[0]!]);
    await mobile.callback(choose(nextMenuId, projects[1]!.id), 'dm', enqueue);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', { text: '该项目已不可用，请重新发送 /projects。' }, expect.anything());
    expect(store.selectedWorkspace('dm', 0)).toBe(projects[2]!.id);

    await store.switchSession('dm', 'new-session');
    await mobile.callback(choose(nextMenuId, projects[0]!.id), 'dm', enqueue);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', {
      text: '浏览器 Profile 或会话已切换，请重新发送 /projects。',
    }, expect.anything());
    expect(store.selectedWorkspace('dm', 1)).toBeUndefined();
    listing.mockResolvedValue([]);
    await mobile.command(command('/projects'), 'dm', enqueue);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', { text: '请先在 ChatPage 注册工作目录。' }, expect.anything());
  });

  it('paginates resume choices and resumes the selected conversation and Profile without dispatching a task', async () => {
    const { adapter } = await gateway({}, { browserProfiles: { edge: { browserInstanceId: alternateId } } });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-resume-menu-'));
    cleanup.push(dir);
    const path = join(dir, 'binding.json');
    const store = new ChatPageContinuations(path);
    const defaultId = ready.instances[0]!.id;
    for (let index = 0; index < 12; index++) {
      if (index === 11) await store.switchBrowserProfile('dm', 'edge-session', alternateId, defaultId);
      else if (index) await store.switchSession('dm', `new-session-${index}`);
      const turn = store.turn('dm', store.generation('dm'), [`task-${index}`]);
      await turn.prepare({ clientId: 'client', browserInstanceId: index === 11 ? alternateId : defaultId });
      await turn.reserve();
      const task = { taskId: `task-${index}`, conversationId: `conversation-${index}`, status: 'completed' };
      await turn.accepted(task);
      await turn.settled(task);
    }
    await store.renameSession('dm', 1, '历史项目');
    const titleLookup = vi.spyOn(adapter, 'sessionTitles').mockResolvedValue(Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`conversation-${index}`, `桌面任务 ${index + 1}`]),
    ));
    let sent = 0;
    const send = vi.fn(async (..._args: Parameters<LarkChannel['send']>) => ({ messageId: `om_resume_${++sent}` }));
    const mobile = new ChatPageMobile({ send } as unknown as LarkChannel, adapter, store, new ActiveRuns(), () => 'oc_fixture');
    const enqueue = vi.fn();
    const select = (messageId: string, option: string, token: string): CardActionEvent => ({
      messageId, chatId: 'oc_fixture', operator: { openId: 'owner' }, raw: { token },
      action: { tag: 'select_static', value: { chatpage: 'resume' }, option },
    });

    expect(await mobile.command(textMessage('resume-command', '/resume'), 'dm', enqueue)).toBe(true);
    const firstPage = `om_resume_${sent}`;
    expect(send.mock.lastCall?.[1]).toEqual({ card: expect.objectContaining({
      body: { elements: expect.arrayContaining([
        expect.objectContaining({
          tag: 'select_static', initial_option: '12',
          options: expect.arrayContaining([
            { text: { tag: 'plain_text', content: expect.stringContaining('会话 12 · 桌面任务 12 · Profile edge') }, value: '12' },
          ]),
          behaviors: [{ type: 'callback', value: { chatpage: 'resume' } }],
        }),
      ]) },
    }) });
    expect(JSON.stringify(send.mock.lastCall?.[1])).toContain('下一页');
    expect(titleLookup).toHaveBeenCalledTimes(2);
    await mobile.callback(select(firstPage, '12', 'foreign'), 'other-dm', enqueue);
    expect(store.currentConversationId('other-dm')).toBeUndefined();
    await mobile.callback(select(firstPage, '1', 'not-on-page'), 'dm', enqueue);
    expect(store.currentConversationId('dm')).toBe('conversation-11');

    await mobile.callback({
      messageId: firstPage, chatId: 'oc_fixture', operator: { openId: 'owner' },
      action: { tag: 'button', value: { chatpage: 'resume-page', index: 2 } },
    }, 'dm', enqueue);
    const secondPage = `om_resume_${sent}`;
    expect(JSON.stringify(send.mock.lastCall?.[1])).toContain('历史项目');
    expect(JSON.stringify(send.mock.lastCall?.[1])).toContain('上一页');
    const queuedGeneration = store.generation('dm');
    store.markQueued('dm', queuedGeneration);
    const firstSelection = select(secondPage, '1', 'select-first');
    await mobile.callback(firstSelection, 'dm', enqueue);
    expect(store.currentConversationId('dm')).toBe('conversation-0');
    expect(mobile.selectedBrowser('dm')).toBe(defaultId);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', {
      text: '下一条消息将继续会话 1「历史项目」（default）。已收到的任务仍在原会话中处理。',
    }, { replyTo: secondPage });
    const generation = store.generation('dm');
    await mobile.callback(firstSelection, 'dm', enqueue);
    expect(store.generation('dm')).toBe(generation);
    const queued = store.turn('dm', queuedGeneration, ['queued-task']);
    expect(await queued.prepare({ clientId: 'client', browserInstanceId: alternateId })).toMatchObject({ conversationId: 'conversation-11' });

    await mobile.callback(select(secondPage, '2', 'select-second'), 'dm', enqueue);
    expect(store.currentConversationId('dm')).toBe('conversation-1');
    await mobile.callback(select(secondPage, '1', 'select-first-again'), 'dm', enqueue);
    expect(store.currentConversationId('dm')).toBe('conversation-0');
    const restored = new ChatPageContinuations(path);
    await restored.load();
    expect(restored.currentConversationId('dm')).toBe('conversation-0');
    expect(enqueue).not.toHaveBeenCalled();
    expect(await mobile.command(textMessage('numeric-resume', '/resume 2'), 'dm', enqueue)).toBe(false);
    await mobile.command(textMessage('empty-resume', '/resume'), 'empty-dm', enqueue);
    expect(send).toHaveBeenLastCalledWith('oc_fixture', {
      text: '还没有可恢复的 ChatPage 会话。先发送一条任务消息。',
    }, expect.anything());
  });

  it('accepts JPEG screenshots from ChatPage', async () => {
    const { adapter } = await gateway({
      status: [ready],
      browser_screenshot: [{ ok: true, fixtureImage: 'ffd8ff00ffd9' }],
    });
    const image = await adapter.screenshot({
      clientId: 'lark-chatpage',
      browserInstanceId: 'inst-2-00000000-0000-4000-8000-000000000001',
      tabId: 84,
    });
    expect(image.toString('hex')).toBe('ffd8ff00ffd9');
  });

  it('renders a task card, stops its own run and maps the confirmed result to its original conversation', async () => {
    const { adapter } = await gateway({});
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-mobile-card-'));
    cleanup.push(dir);
    const path = join(dir, 'binding.json');
    const store = new ChatPageContinuations(path);
    const binding = store.turn('dm', 0, ['source']);
    await binding.prepare({ clientId: 'client', browserInstanceId: 'profile' });
    await binding.reserve();
    await binding.accepted({ taskId: 'task-sample', conversationId: 'external-task-action', status: 'running' });

    const run = adapter.run({ runId: 'card-run', prompt: 'not dispatched' });
    const stop = vi.spyOn(run, 'stop');
    const runs = new ActiveRuns();
    runs.register('oc_fixture', run);
    let connected = false;
    const send = vi.fn(async () => ({ messageId: 'om_task' }));
    const create = vi.fn()
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValue({ data: { message_id: 'om_result' } });
    const fake = {
      send, createCard: vi.fn(async () => ({ cardId: 'ca_fixture' })), updateCardById: vi.fn(async () => {}),
      getConnectionStatus: () => ({ state: connected ? 'connected' : 'disconnected' }),
      rawClient: { im: { v1: { message: { create } } } },
    } as unknown as LarkChannel;
    const mobile = new ChatPageMobile(fake, adapter, store, runs, scope => scope === 'dm' ? 'oc_fixture' : undefined);
    const publisher = mobile.task({
      scope: 'dm', generation: 0, runScope: 'oc_fixture', runId: run.runId, chatId: 'oc_fixture',
      replyTo: 'om_prompt', showCard: true, message: textMessage('om_prompt', '示例任务'),
    });
    const progressEvent = {
      type: 'chatpage_task' as const,
      browser: 'ego-work · 标识末尾 0903cac3',
      browserTarget: { alias: 'default', instanceId: 'inst-2-c1230000-0000-4000-8000-00000903cac3', label: 'ego-work' },
    };
    const runningTask = { ...active, status: 'running' as const, conversationId: 'external-task-action' };
    publisher.observe({ ...progressEvent, task: runningTask });
    await vi.waitFor(() => expect(store.repliedGeneration('dm', 'om_task')).toBe(0));
    expect(fake.createCard).toHaveBeenCalledWith(expect.objectContaining({ body: expect.objectContaining({
      elements: expect.arrayContaining([
        expect.objectContaining({ text: expect.objectContaining({ content: expect.stringMatching(/^运行中 · 耗时 \d+ 秒$/), text_color: 'blue' }) }),
        expect.objectContaining({ text: expect.objectContaining({ content: expect.stringContaining('ego-work · 标识 c123****0903cac3（飞书别名 default）') }) }),
        expect.objectContaining({
          tag: 'column_set', flex_mode: 'none',
          columns: [
            expect.objectContaining({ elements: [expect.objectContaining({ tag: 'button', text: expect.objectContaining({ content: '停止' }) })] }),
            expect.objectContaining({ elements: [expect.objectContaining({ tag: 'button', text: expect.objectContaining({ content: '继续追问' }) })] }),
          ],
        }),
      ]),
    }) }));
    expect(JSON.stringify(vi.mocked(fake.createCard).mock.calls[0])).not.toContain('已执行');
    publisher.observe({ ...progressEvent, task: { ...runningTask, steps: [{ tool: 'read_page', ok: true }] } });
    await vi.waitFor(() => expect(fake.updateCardById).toHaveBeenCalledOnce());
    expect(JSON.stringify(vi.mocked(fake.updateCardById).mock.calls.at(-1))).toContain('已执行 1 步');
    expect(JSON.stringify(vi.mocked(fake.updateCardById).mock.calls.at(-1))).not.toContain('collapsible_panel');
    const event: CardActionEvent = { messageId: 'om_task', chatId: 'oc_fixture', operator: { openId: 'owner' }, action: { tag: 'button', value: { chatpage: 'stop' } } };
    await mobile.callback(event, 'other-dm', vi.fn());
    expect(stop).not.toHaveBeenCalled();
    await mobile.callback(event, 'dm', vi.fn());
    expect(stop).toHaveBeenCalledOnce();

    const steps = Array.from({ length: 33 }, (_, index) => ({
      tool: index < 27 ? 'older_step' : index % 2 ? 'cli_run' : 'cli_command', ok: index !== 29,
    }));
    publisher.observe({ ...progressEvent, task: { ...runningTask, status: 'completed', steps, stepDetails: [
      { step: 28, operation: 'lark-drive-search', waitSeconds: 5 },
      { step: 30, expectedSeconds: 45 },
      { step: 33, timeoutSeconds: 20 },
    ] } });
    await vi.waitFor(() => expect(fake.updateCardById).toHaveBeenCalledTimes(2));
    const completed = vi.mocked(fake.updateCardById).mock.calls.at(-1);
    expect(completed).toContainEqual(expect.objectContaining({ body: { elements: expect.arrayContaining([
      expect.objectContaining({ text: { tag: 'plain_text', content: expect.stringMatching(/^已完成 · 耗时 \d+ 秒$/), text_color: 'green' } }),
      expect.objectContaining({
        tag: 'collapsible_panel',
        expanded: false,
        header: expect.objectContaining({ title: { tag: 'plain_text', content: '已执行 33 步' } }),
        elements: [{ tag: 'div', text: { tag: 'plain_text', content: [
          '最近 6 步', '✓ cli_run · 云空间搜索 · 等待 5 秒', '✓ cli_command', '× cli_run · 预计 45 秒',
          '✓ cli_command', '✓ cli_run', '✓ cli_command · 超时 20 秒',
        ].join('\n') } }],
      }),
      expect.objectContaining({ tag: 'button', text: { tag: 'plain_text', content: '继续追问' } }),
    ]) } }));
    expect(JSON.stringify(completed)).not.toContain('"content":"停止"');

    await publisher.deliver('durable result');
    expect(create).not.toHaveBeenCalled();
    expect(store.pendingDelivery('dm')).toHaveLength(1);
    const reopened = new ChatPageContinuations(path);
    await reopened.load();
    const restored = new ChatPageMobile(fake, adapter, reopened, runs, scope => scope === 'dm' ? 'oc_fixture' : undefined);
    connected = true;
    const resend = { content: '/resend', messageId: 'om_command', chatId: 'oc_fixture', rawContentType: 'text', resources: [] } as unknown as NormalizedMessage;
    await restored.command(resend, 'dm', vi.fn());
    expect(reopened.pendingDelivery('dm')).toHaveLength(1);
    await restored.command(resend, 'dm', vi.fn());
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0]![0].data.uuid).toBe(create.mock.calls[1]![0].data.uuid);
    expect(reopened.pendingDelivery('dm')).toHaveLength(0);
    expect(reopened.repliedGeneration('dm', 'om_result')).toBe(0);
    expect(reopened.repliedGeneration('other-dm', 'om_result')).toBeUndefined();
    await reopened.switchSession('dm', 'om_new');
    expect(reopened.generation('dm')).toBe(1);
    const follow: CardActionEvent = {
      messageId: 'om_task', chatId: 'oc_fixture', operator: { openId: 'owner' },
      action: { tag: 'button', value: { chatpage: 'follow' } }, raw: { token: 'follow-token' },
    };
    await restored.callback(follow, 'dm', vi.fn());
    expect(reopened.generation('dm')).toBe(2);
    await restored.callback(follow, 'dm', vi.fn());
    expect(reopened.generation('dm')).toBe(2);
    const quoted = reopened.turn('dm', reopened.repliedGeneration('dm', 'om_result')!, ['om_quoted']);
    await expect(quoted.prepare({ clientId: 'client', browserInstanceId: 'profile' })).resolves.toMatchObject({
      conversationId: 'external-task-action',
    });
    const task = { content: '/task', messageId: 'om_task_command', chatId: 'oc_fixture', rawContentType: 'text', resources: [] } as unknown as NormalizedMessage;
    await restored.command(task, 'other-dm', vi.fn());
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('还没有已确认的任务');
    expect(JSON.stringify(send.mock.calls.at(-1))).not.toContain('task-sample');
    expect(await reopened.renameSession('dm', 1, '网页研究')).toBe(true);
    expect(await reopened.listSessions('dm', 1)).toContain('网页研究');
  });

  it('names /resume sessions after the desktop title, alias or first task preview', async () => {
    const { adapter } = await gateway({
      status: [ready, ready, ready],
      browser_delegate: [
        { ...done, conversationId: 'external-task-alpha' },
        { ...done, taskId: 'task-beta', conversationId: 'external-task-beta' },
      ],
    });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-session-name-'));
    cleanup.push(dir);
    const path = join(dir, 'continuations.json');
    const store = new ChatPageContinuations(path);
    await store.load();
    const runTurn = (message: string) => collect(adapter.run({
      runId: message, prompt: message, chatpageBinding: store.turn('chat', store.generation('chat'), [message]),
    }).events);
    expect(await runTurn('第一项任务：整理季度数据')).toContainEqual({ type: 'final_text', content: '任务结果' });
    await store.stageSessionPreview('chat', 0, '第一项任务：整理季度数据');
    expect(await store.switchSession('chat', 'reset')).toBe(true);
    expect(await runTurn('第二项任务')).toContainEqual({ type: 'final_text', content: '任务结果' });
    // 标题查询失败时回退到首个任务摘要。
    expect(await store.listSessions('chat', 1, undefined, async () => {
      throw new Error('SCOPE_DENIED');
    })).toContain('会话 1 · 第一项任务：整理季度数据');
    const catalog: Record<string, string> = { 'external-task-alpha': '整理季度数据', 'external-task-beta': '第二轮会话' };
    const listed = await store.listSessions('chat', 1, instanceId => instanceId, async (_generation, conversationId) => catalog[conversationId]);
    expect(listed).toContain('会话 2 · 第二轮会话（当前）');
    expect(listed).toContain('会话 1 · 整理季度数据');
    // 别名优先于桌面标题。
    expect(await store.renameSession('chat', 1, '季度盘点')).toBe(true);
    expect(await store.listSessions('chat', 1, undefined, async () => undefined)).toContain('会话 1 · 季度盘点');
    expect(store.sessionDisplayName('chat', 1)).toBe('季度盘点');
    // 标题缓存随绑定文件持久化，重启后无需重新查询。
    const reloaded = new ChatPageContinuations(path);
    await reloaded.load();
    expect(reloaded.sessionDisplayName('chat', 2)).toBe('第二轮会话');
    expect(await reloaded.listSessions('chat', 1)).toContain('会话 2 · 第二轮会话（当前）');
  });

  it.each([
    { status: 'failed' as const, statusLabel: '失败', reason: 'example failure' },
    { status: 'aborted' as const, statusLabel: '已中断', reason: undefined },
  ])('renders expandable basic steps for $status', async ({ status, statusLabel, reason }) => {
    const { adapter } = await gateway({});
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-terminal-card-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'binding.json'));
    const createCard = vi.fn(async (_card: object) => ({ cardId: 'ca_terminal' }));
    const fake = { createCard, send: vi.fn(async () => ({ messageId: 'om_terminal' })) } as unknown as LarkChannel;
    const mobile = new ChatPageMobile(fake, adapter, store, new ActiveRuns(), () => 'oc_fixture');
    const publisher = mobile.task({
      scope: 'dm', generation: 0, runScope: 'dm', runId: 'terminal', chatId: 'oc_fixture',
      replyTo: 'om_prompt', showCard: true, message: textMessage('om_prompt', 'test'),
    });
    publisher.observe({ type: 'chatpage_task', task: { taskId: 'task-sample', status, reason, steps: [
      { tool: 'read_page', ok: true }, { tool: 'cli_command', ok: false }, { tool: 'cli_run', ok: true },
    ] } });
    await vi.waitFor(() => expect(createCard).toHaveBeenCalledOnce());
    const output = createCard.mock.calls[0]![0] as { body: { elements: object[] } };
    expect(output.body.elements[2]).toEqual({ tag: 'div', text: {
      tag: 'plain_text', content: expect.stringContaining(`${statusLabel} · 耗时`), text_color: status === 'failed' ? 'red' : 'grey',
    } });
    if (reason) expect(output.body.elements[3]).toEqual({ tag: 'div', text: { tag: 'plain_text', content: reason } });
    expect(output.body.elements).toContainEqual(expect.objectContaining({
      tag: 'collapsible_panel', expanded: false,
      header: expect.objectContaining({ title: { tag: 'plain_text', content: '已执行 3 步' } }),
      elements: [{ tag: 'div', text: { tag: 'plain_text', content: '✓ read_page\n× cli_command\n✓ cli_run' } }],
    }));
    await publisher.deliver('');
  });

  it('dispatches and resumes full tasks without a browser tab or a new default directory on follow-up', async () => {
    const workspaceId = 'workspace-000000000000000000000001';
    const conversationId = 'external-task-full-test';
    const { adapter, calls } = await gateway({
      status: [ready, ready, ready, { ...ready, instances: [...ready.instances, { id: alternateId, online: true }] }],
      chatpage_workspace_list: [{ workspaces: [{ id: workspaceId, name: 'Repository', isDefault: true }] }],
      chatpage_delegate: [
        { status: 'running', taskId: 'task-full-first', conversationId },
        { ...done, taskId: 'task-full-followup', conversationId },
        { ...done, taskId: 'task-full-alternate', conversationId: 'external-task-full-alternate' },
      ],
      chatpage_task_status: [{ ...done, taskId: 'task-full-first', conversationId }],
    }, { mode: 'full', workspaceId, tabId: 900, runtimeId: 'codex-runtime',
      browserProfiles: { edge: { browserInstanceId: alternateId } } });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-full-binding-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'bindings.json'));
    const mobile = new ChatPageMobile({} as LarkChannel, adapter, store, new ActiveRuns(), () => 'oc_fixture');
    await store.selectTab('dm', { clientId: 'lark-chatpage', browserInstanceId: ready.instances[0]!.id, tabId: 999 });
    expect(await adapter.listWorkspaces()).toEqual([{ id: workspaceId, name: 'Repository', isDefault: true }]);
    for (const requestId of ['first', 'followup']) {
      const tab = await mobile.takeTaskTab('dm', 0);
      const run = adapter.run({ runId: requestId, prompt: 'run in project', chatpageBinding: store.turn('dm', 0, [requestId], { tab }) });
      expect(await collect(run.events)).toContainEqual({ type: 'final_text', content: '任务结果' });
    }
    await store.switchBrowserProfile('dm', 'switch-edge', alternateId);
    const other = adapter.run({
      runId: 'alternate', prompt: 'run in edge project', chatpageBinding: store.turn('dm', 1, ['alternate']),
    });
    expect(await collect(other.events)).toContainEqual({ type: 'final_text', content: '任务结果' });
    const events = await calls();
    const dispatches = events.filter(event => event.key === 'chatpage_delegate');
    expect(dispatches.map(call => JSON.parse(call.args[call.args.indexOf('--args-json') + 1]!))).toEqual([
      { requestId: 'first', workspaceId, runtimeId: 'codex-runtime' },
      { requestId: 'followup', conversationId, runtimeId: 'codex-runtime' },
      { requestId: 'alternate' },
    ]);
    expect(dispatches.at(-1)?.args).toContain(alternateId);
    expect(events.some(event => event.key === 'browser_delegate' || event.key === 'browser_task_status')).toBe(false);
  });

  it.each([
    { scenario: 'current', initial: 'running', advertise: true, rejection: undefined, detail: true },
    { scenario: 'old extension', initial: 'running', advertise: false, rejection: undefined, detail: false },
    { scenario: 'downgrade while polling', initial: 'running', advertise: true, rejection: 'INVALID_ARGUMENTS', detail: false },
    { scenario: 'already completed', initial: 'completed', advertise: true, rejection: undefined, detail: true },
    { scenario: 'optional lookup failure', initial: 'completed', advertise: true, rejection: 'TOOL_TIMEOUT', detail: false },
  ])('observes the same full task with $scenario', async ({ initial, advertise, rejection, detail }) => {
    const conversationId = 'external-task-details';
    const steps = [
      { tool: 'cli_run', ok: true }, { tool: 'cli_run', ok: false }, { tool: 'read_page', ok: true },
    ];
    const terminal = { ...done, conversationId, steps };
    const responseWithDetails = {
      ...terminal, supportsStepDetails: true, stepDetails: [
        { step: 1, operation: 'lark-drive-search', waitSeconds: 5, command: 'mock-secret' },
        { step: 2, operation: 'mock-secret', waitSeconds: 15, expectedSeconds: -1, timeoutSeconds: 200 },
        { step: 3, operation: 'npm-test' }, { step: 4, waitSeconds: 80 },
      ],
    };
    const { adapter, calls } = await gateway({
      status: [ready],
      chatpage_delegate: [{
        ...(initial === 'completed' ? terminal : { ...active, conversationId }),
        ...(advertise && { supportsStepDetails: true }),
      }],
      chatpage_task_status: [
        ...(rejection ? [{ ok: false, code: rejection }] : [advertise ? responseWithDetails : terminal]),
        ...(rejection === 'INVALID_ARGUMENTS' ? [terminal] : []),
      ],
    }, { mode: 'full' });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-step-details-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'binding.json'));
    const events = await collect(adapter.run({
      runId: 'details', prompt: 'task', chatpageBinding: store.turn('dm', 0, ['source'], {}),
    }).events);
    expect(events).toContainEqual({ type: 'final_text', content: '任务结果' });
    const cards = events.filter(event => event.type === 'chatpage_task');
    const task = cards.at(-1)?.task;
    expect(task?.status).toBe('completed');
    expect(cards.filter(event => event.task.status === 'completed')).toHaveLength(1);
    expect(cards.at(-1)?.browserTarget?.instanceId).toBe(ready.instances[0]!.id);
    expect(task?.stepDetails).toEqual(detail ? [
      { step: 1, operation: 'lark-drive-search', waitSeconds: 5 }, { step: 2, waitSeconds: 15 },
    ] : undefined);
    const observed = await calls();
    expect(observed.filter(call => call.key === 'chatpage_delegate')).toHaveLength(1);
    const reads = observed.filter(call => call.key === 'chatpage_task_status');
    expect(reads).toHaveLength(rejection === 'INVALID_ARGUMENTS' ? 2 : 1);
    expect(reads.every(call => call.args.includes(ready.instances[0]!.id))).toBe(true);
    if (advertise) {
      expect(JSON.parse(reads[0]!.args[reads[0]!.args.indexOf('--args-json') + 1]!))
        .toEqual({ taskId: 'task-sample', includeStepDetails: true });
    }
    if (!advertise || rejection === 'INVALID_ARGUMENTS') expect(reads.at(-1)?.args).toContain('--task-id');
  });

  it('requests details after a confirmed full-task cancellation', async () => {
    const conversationId = 'external-task-details-stop';
    const { adapter, calls } = await gateway({
      status: [ready],
      chatpage_delegate: [{ ...active, conversationId, supportsStepDetails: true }],
      chatpage_task_cancel: [{ cancelled: true }],
      chatpage_task_status: [{
        ...active, status: 'aborted', conversationId, steps: [{ tool: 'cli_command', ok: true }],
        stepDetails: [{ step: 1, operation: 'git-status' }],
      }],
    }, { mode: 'full' });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-step-details-stop-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'binding.json'));
    const run = adapter.run({ runId: 'stop', prompt: 'task', chatpageBinding: store.turn('dm', 0, ['source'], {}) });
    const events: AgentEvent[] = [];
    for await (const event of run.events) {
      events.push(event);
      if (event.type === 'chatpage_task' && event.task.status === 'running') run.stop();
    }
    expect(events).toContainEqual(expect.objectContaining({
      type: 'chatpage_task', task: expect.objectContaining({ status: 'aborted', stepDetails: [{ step: 1, operation: 'git-status' }] }),
    }));
    expect(events.at(-1)).toEqual({ type: 'done', terminationReason: 'interrupted' });
    expect((await calls()).map(call => call.key)).toEqual(['status', 'chatpage_delegate', 'chatpage_task_cancel', 'chatpage_task_status']);
  });

  it.each(['recovery-project', 'recovery-tabs'])('retries a rejected page task once with %s in its original conversation', async (action) => {
    const conversationId = 'external-task-original';
    const workspaceId = 'workspace-000000000000000000000001';
    const browserInstanceId = ready.instances[0]!.id;
    const originalTab = { clientId: 'lark-chatpage', browserInstanceId, tabId: 42 };
    const newTab = { ...originalTab, tabId: 84 };
    const firstTabs = { text: 'Tabs\n- id=42（当前） First — https://example.com/' };
    const otherTabs = { text: 'Tabs\n- id=84（当前） Second — https://example.org/' };
    const { adapter, calls } = await gateway({
      status: Array(5).fill(ready),
      tabs: [firstTabs, otherTabs, otherTabs],
      chatpage_delegate: [{ ok: false, code: 'TAB_NOT_FOUND' }, { ...done, conversationId }],
    }, { mode: 'full', browserProfiles: { edge: { browserInstanceId: alternateId } } });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-tab-recovery-'));
    cleanup.push(dir);
    const path = join(dir, 'binding.json');
    const store = new ChatPageContinuations(path);
    const previous = store.turn('dm', 0, ['prior']);
    await previous.prepare(originalTab, true);
    await previous.reserve();
    await previous.accepted({ taskId: 'prior-task', status: 'completed', conversationId, full: true });
    await previous.settled({ taskId: 'prior-task', status: 'completed', conversationId, full: true });
    await store.selectWorkspace('dm', workspaceId);

    let sent = 0;
    const send = vi.fn(async () => ({ messageId: `om_${++sent}` }));
    const channel = { send } as unknown as LarkChannel;
    const mobile = new ChatPageMobile(channel, adapter, store, new ActiveRuns(), () => 'oc_fixture');
    const enqueued = vi.fn();
    await mobile.command(textMessage('om_command', '/tab 42'), 'dm', enqueued);
    const reopened = new ChatPageContinuations(path);
    await reopened.load();
    expect(reopened.nextTaskTab('dm', browserInstanceId)).toEqual(originalTab);
    const tabs = await Promise.all([mobile.takeTaskTab('dm'), mobile.takeTaskTab('dm')]);
    expect(tabs).toEqual([originalTab, undefined]);

    const message = textMessage('om_original', '介绍一下当前项目');
    const run = adapter.run({
      runId: 'original', prompt: message.content,
      chatpageBinding: store.turn('dm', 0, [message.messageId], { tab: tabs[0], workspaceId }),
    });
    const events = await collect(run.events);
    expect(events.at(-1)).toMatchObject({ type: 'error', chatpageRecovery: 'tab-unavailable' });
    const publisher = mobile.task({
      scope: 'dm', generation: 0, runScope: 'oc_fixture', runId: run.runId, chatId: message.chatId, replyTo: message.messageId,
      showCard: false, message, workspaceId,
    });
    events.forEach(event => publisher.observe(event));
    await publisher.deliver('error');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('仅使用项目继续');
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('重新选网页');
    expect((await calls()).filter(call => call.key === 'chatpage_delegate')).toHaveLength(1);

    await store.switchBrowserProfile('dm', 'switch-to-edge', alternateId, browserInstanceId);
    const recoveryId = `om_${sent}`;
    const click = (messageId: string, chatpage: string, index?: number): CardActionEvent => ({
      messageId, chatId: 'oc_fixture', operator: { openId: 'owner' },
      action: { tag: 'button', value: { chatpage, index } },
    });
    await mobile.callback(click(recoveryId, action), 'other-dm', enqueued);
    expect(enqueued).not.toHaveBeenCalled();
    await mobile.callback(click(recoveryId, action), 'dm', enqueued);
    if (action === 'recovery-tabs') {
      expect(enqueued).not.toHaveBeenCalled();
      await mobile.callback({
        ...click(`om_${sent}`, 'tab-select'),
        action: { tag: 'select_static', value: { chatpage: 'tab-select' }, option: String(newTab.tabId) },
      }, 'dm', enqueued);
    }
    const tab = action === 'recovery-tabs' ? newTab : undefined;
    const dispatch = { tab, workspaceId, replyTo: recoveryId };
    const retryId = `retry:${recoveryId}`;
    expect(enqueued).toHaveBeenCalledWith(expect.objectContaining({ messageId: retryId, content: message.content }), dispatch, 0);
    await mobile.callback(click(recoveryId, 'recovery-project'), 'dm', enqueued);
    expect(enqueued).toHaveBeenCalledOnce();
    expect(store.generation('dm')).toBe(1);
    expect(await mobile.takeTaskTab('dm', 0)).toBeUndefined();

    const retry = adapter.run({ runId: 'retry', prompt: message.content, chatpageBinding: store.turn('dm', 0, [retryId], dispatch) });
    expect(await collect(retry.events)).toContainEqual({ type: 'final_text', content: '任务结果' });
    const [first, second] = (await calls()).filter(call => call.key === 'chatpage_delegate');
    expect(first?.input).toBe(message.content);
    expect(second?.input).toBe(message.content);
    expect(second?.args).toContain(browserInstanceId);
    expect(JSON.parse(second!.args[second!.args.indexOf('--args-json') + 1]!)).toEqual({
      requestId: retryId, conversationId, workspaceId, ...(tab ? { tabId: tab.tabId } : {}),
    });
  });

  it('allows only the locally configured Feishu operator for a full profile', () => {
    const profile = createDefaultProfileConfig({ agentKind: 'chatpage', mode: 'team', accounts: { app: { id: 'cli_test', secret: 'fixture', tenant: 'feishu' } } });
    profile.chatpage = { mode: 'full', operatorOpenId: 'ou_operator', clientId: 'lark-chatpage' };
    const controls = { botOwnerId: 'ou_owner', ownerRefreshState: 'ok' as const };
    expect(canUseDm(profile, controls, 'ou_operator').ok).toBe(true);
    expect(canUseDm(profile, controls, 'ou_owner').ok).toBe(false);
    expect(canUseDm(profile, controls, 'ou_stranger').ok).toBe(false);
    expect(canUseDm({ ...profile, chatpage: { mode: 'full' } }, controls, 'ou_owner').ok).toBe(false);
  });

  it('reconciles a full submission by its original request ID before sending a follow-up', async () => {
    const conversationId = 'external-task-full-reconcile';
    const { adapter, calls } = await gateway({
      status: [ready, ready],
      chatpage_delegate: [{ ok: false, code: 'TOOL_TIMEOUT' }, { ...done, taskId: 'task-followup', conversationId }],
      chatpage_task_status: [{ ...done, taskId: 'task-first', conversationId }],
    }, { mode: 'full', tabId: undefined });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-reconcile-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'bindings.json'));
    const firstTab = { clientId: 'lark-chatpage', browserInstanceId: ready.instances[0]!.id, tabId: 42 };
    const run = (id: string, tab?: typeof firstTab) => adapter.run({ runId: id, prompt: 'test', chatpageBinding: store.turn('dm', 0, [id], { tab }) });
    expect((await collect(run('first-message', firstTab).events)).at(-1)).toEqual({
      type: 'error', terminationReason: 'failed', message: expect.stringContaining('暂无法确认'),
    });
    expect(await collect(run('second-message').events)).toContainEqual({ type: 'final_text', content: '任务结果' });
    const invokes = (await calls()).filter(event => event.key !== 'status');
    expect(invokes.map(event => event.key)).toEqual(['chatpage_delegate', 'chatpage_task_status', 'chatpage_delegate']);
    const parameters = invokes.map(event => JSON.parse(event.args[event.args.indexOf('--args-json') + 1]!));
    expect(parameters).toEqual([{ requestId: 'first-message', tabId: 42 }, { requestId: 'first-message' }, { requestId: 'second-message', conversationId }]);
  });

  it('does not advance a full submission when neither acceptance nor a conversation was confirmed', async () => {
    const { adapter, calls } = await gateway({
      status: [ready, ready],
      chatpage_delegate: [{ ok: false, code: 'TOOL_TIMEOUT' }],
      chatpage_task_status: [{ status: 'unconfirmed' }],
    }, { mode: 'full' });
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-unconfirmed-acceptance-'));
    cleanup.push(dir);
    const store = new ChatPageContinuations(join(dir, 'bindings.json'));
    const run = (id: string) => collect(adapter.run({ runId: id, prompt: id, chatpageBinding: store.turn('dm', 0, [id]) }).events);
    expect((await run('first')).at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('暂无法确认') });
    expect((await run('second')).at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('结果待核实') });
    expect(store.hasMessage('dm', 'second')).toBe(false);
    const observed = (await calls()).filter(call => call.key !== 'status');
    expect(observed.map(call => call.key)).toEqual(['chatpage_delegate', 'chatpage_task_status']);
    const lookup = observed.at(-1)!;
    expect(JSON.parse(lookup.args[lookup.args.indexOf('--args-json') + 1]!)).toEqual({ requestId: 'first' });
  });

  it('retries an interrupted status read without resubmitting the task', async () => {
    const { adapter, calls } = await gateway({
      status: [ready],
      browser_delegate: [active],
      browser_task_status: [{ ok: false, code: 'EXTENSION_OFFLINE' }, done],
    });
    expect(await collect(adapter.run({ runId: 'retry', prompt: '检查状态' }).events))
      .toContainEqual({ type: 'done', terminationReason: 'normal' });
    expect((await calls()).map(({ key }) => key)).toEqual([
      'status', 'browser_delegate', 'browser_task_status', 'browser_task_status',
    ]);
  });

  it('does not retry a submission whose acceptance is unknown', async () => {
    const { adapter, calls } = await gateway({
      status: [ready],
      browser_delegate: [{ ok: false, code: 'TOOL_TIMEOUT' }],
    });
    const events = await collect(adapter.run({ runId: 'unknown', prompt: '发起任务' }).events);
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('暂无法确认') });
    expect((await calls()).map(({ key }) => key)).toEqual(['status', 'browser_delegate']);
  });

  it('keeps another online Profile from receiving a task when the selected Profile is offline', async () => {
    const { adapter, calls } = await gateway({
      status: [{
        gatewayApiVersion: 2,
        instances: [{ id: 'inst-2-00000000-0000-4000-8000-000000000002', online: true }],
      }],
    });
    const events = await collect(adapter.run({ runId: 'offline', prompt: '不应发送' }).events);
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('Profile 离线') });
    expect((await calls()).map(({ key }) => key)).toEqual(['status']);
  });

  it('refuses an ambiguous instance before submission', async () => {
    const { adapter, calls } = await gateway({
      status: [{ gatewayApiVersion: 2, instances: [{ id: 'inst-2-00000000-0000-4000-8000-000000000001', online: true, idConflict: true }] }],
    });
    const events = await collect(adapter.run({ runId: 'conflict', prompt: '不应发送' }).events);
    expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('实例 ID 冲突') });
    expect((await calls()).map(({ key }) => key)).toEqual(['status']);
  });

  it.each([
    { remoteStatus: 'aborted', expected: { type: 'done', terminationReason: 'interrupted' } },
    { remoteStatus: 'running', expected: { type: 'error', message: expect.stringContaining('尚未确认') } },
  ])('waits for actual stop status $remoteStatus', async ({ remoteStatus, expected }) => {
    const { adapter, calls } = await gateway({
      status: [ready],
      browser_delegate: [active],
      browser_task_cancel: [{ cancelled: remoteStatus === 'aborted' }],
      browser_task_status: [{ ...active, status: remoteStatus }],
    });
    const run = adapter.run({ runId: 'stop', prompt: '等待中' });
    const runs = new ActiveRuns();
    const handle = runs.register('dm', run);
    const stream = run.events[Symbol.asyncIterator]();
    expect((await stream.next()).value).toMatchObject({ type: 'text', delta: expect.stringContaining('task-sample') });
    expect(runs.interrupt('dm')).toBe(true);
    expect(handle.interrupted).toBe(false);
    expect(runs.get('dm')).toBe(handle);
    expect((await stream.next()).value).toMatchObject(expected);
    await stream.next();
    expect(await run.waitForExit(10)).toBe(true);
    expect((await calls()).map(({ key }) => key)).toEqual([
      'status', 'browser_delegate', 'browser_task_cancel', 'browser_task_status',
    ]);
  });
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const result: AgentEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

function textMessage(messageId: string, content: string): NormalizedMessage {
  return {
    messageId, content, chatId: 'oc_fixture', chatType: 'p2p', senderId: 'owner', senderName: 'Owner',
    rawContentType: 'text', resources: [], mentionedBot: false, mentions: [], mentionAll: false, createTime: Date.now(),
  };
}
