import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import type { ChatPageTabSelection, ChatPageTarget, TaskReference } from './continuations';
import { setTimeout as sleep } from 'node:timers/promises';
import { CHATPAGE_PROFILE_INSTANCE, type ChatPageConfig } from '../../config/profile-schema';
import { spawnProcess } from '../../platform/spawn';
import { InputPreparationJournal } from './input-journal';
import { checkAgentAvailability, type AgentAvailability } from '../preflight';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from '../types';

type TaskStatus = 'running' | 'needs-approval' | 'completed' | 'failed' | 'aborted';

const CLI_OPERATIONS = ['lark-drive-search', 'lark-docs-fetch', 'git-status', 'npm-test'] as const;
type CliOperation = typeof CLI_OPERATIONS[number];

export interface ChatPageStepDetail {
  step: number;
  operation?: CliOperation;
  timeoutSeconds?: number;
  waitSeconds?: number;
  expectedSeconds?: number;
}

export interface ChatPageBrowserTarget {
  alias: string;
  instanceId: string;
  label?: string;
}

export interface ChatPageTask {
  taskId: string;
  conversationId?: string;
  status: TaskStatus;
  finalAnswer?: string;
  reason?: string;
  steps?: { tool: string; ok: boolean }[];
  supportsStepDetails?: true;
  stepDetails?: ChatPageStepDetail[];
}

export const CHATPAGE_HISTORY_STATUS = {
  idle: '空闲',
  preparing: '准备中',
  queued: '排队中',
  running: '运行中',
  waiting: '等待桌面处理',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  unconfirmed: '状态待核实',
} as const;
export type ChatPageHistoryStatus = keyof typeof CHATPAGE_HISTORY_STATUS;
export interface ChatPageHistoryRow { id: string; title: string; updatedAt: number; status: ChatPageHistoryStatus }
export interface ChatPageHistoryTurn {
  id: string;
  status: ChatPageHistoryStatus;
  followable: boolean;
  steps: number;
  summary?: string;
}
export type ChatPageHistoryRequest = { grantId?: string; cursor?: string } & (
  { action: 'list' } |
  { action: 'detail'; conversationId: string } |
  { action: 'turn'; conversationId: string; runId: string }
);
interface HistoryPage {
  grantId: string;
  nextCursor?: string;
  sessions?: ChatPageHistoryRow[];
  session?: ChatPageHistoryRow;
  turn?: ChatPageHistoryTurn | null;
  messages?: { role: 'user' | 'assistant'; text: string }[];
  imported?: boolean;
  sourceUnavailable?: boolean;
}

export interface BrowserInstance {
  id: string;
  label?: string;
  online?: boolean;
  draining?: boolean;
  idConflict?: boolean;
  connectionError?: string;
}

interface BrowserProfile {
  name: string;
  instanceId?: string;
  tabId?: number;
}

export const CHATPAGE_TASK_STATUS: Record<TaskStatus, string> = {
  running: '运行中',
  'needs-approval': '等待桌面审批',
  completed: '已完成',
  failed: '失败',
  aborted: '已中断',
};
export function isChatPageTaskActive(task: ChatPageTask): boolean {
  return task.status === 'running' || task.status === 'needs-approval';
}

const CLI_TIMEOUT_MS = 12_000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const RETRYABLE_STATUS_ERRORS = new Set([
  'DAEMON_UNREACHABLE', 'TOOL_TIMEOUT', 'EXTENSION_OFFLINE', 'CLIENT_BUSY', 'CLI_TIMEOUT',
]);
const EXPLICIT_REJECTIONS = new Set([
  'NO_CREDENTIAL', 'CLIENT_UNAUTHORIZED', 'CLIENT_REVOKED', 'CLIENT_BUSY', 'SCOPE_DENIED',
  'EXTENSION_OFFLINE', 'BROWSER_INSTANCE_REQUIRED', 'INVALID_ARGUMENTS', 'TAB_NOT_FOUND',
  'RESTRICTED_URL', 'HOST_DENIED', 'TAB_BUSY', 'DELEGATE_TOOL_DENIED', 'GATEWAY_DISABLED',
  'DAEMON_UNTRUSTED', 'TOOL_NOT_FOUND', 'CAPABILITY_UNAVAILABLE', 'CLI_UNAVAILABLE',
  'BROWSER_INSTANCE_CHECKING', 'BROWSER_INSTANCE_CONFLICT', 'BROWSER_INSTANCE_REBIND_REQUIRED',
  'BROWSER_UPDATING', 'GATEWAY_PROTOCOL_MISMATCH', 'GATEWAY_ROUTE_STATE_UNAVAILABLE',
  'DELEGATE_SESSION_FORBIDDEN', 'DELEGATE_SESSION_MISSING', 'DELEGATE_NOT_ACCEPTED', 'WORKSPACE_INVALID', 'REQUEST_CONFLICT',
  'INPUT_INVALID', 'INPUT_LIMIT', 'INPUT_UNAVAILABLE', 'INPUT_CAPABILITY_UNAVAILABLE',
  'INPUT_PARTIAL', 'INPUT_CORRUPT', 'INPUT_BUSY', 'INPUT_IO', 'INPUT_ABORTED',
]);

export class GatewayError extends Error {
  constructor(readonly code: string, readonly rawMessage?: string, readonly detail?: string) {
    super(code);
  }
}

export class ChatPageAdapter implements AgentAdapter {
  readonly id = 'chatpage';
  readonly displayName = 'ChatPage';
  private readonly binary: string;
  private readonly config: ChatPageConfig;
  private readonly pollIntervalMs: number;
  private latest: { runId: string; summary: string; profile: string } | undefined;

  constructor(config: ChatPageConfig & { binary?: string; pollIntervalMs?: number } = {}) {
    const { binary, pollIntervalMs, ...gatewayConfig } = config;
    this.binary = binary ?? process.env.LARK_CHANNEL_CHATPAGE_BIN ?? 'ms-chatpage';
    this.config = gatewayConfig;
    this.pollIntervalMs = pollIntervalMs ?? 2000;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    return checkAgentAvailability({
      agentId: this.id,
      agentName: this.displayName,
      command: this.binary,
      binaryPath: this.binary,
    });
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  latestTaskSummary(runId?: string, showProfile = false): string | undefined {
    if (runId !== undefined && this.latest?.runId !== runId) return;
    if (!this.latest) return;
    return showProfile ? `Profile ${this.latest.profile} · ${this.latest.summary}` : this.latest.summary;
  }

  browserProfiles(): BrowserProfile[] {
    const rawTab = process.env.LARK_CHANNEL_CHATPAGE_TAB_ID;
    return [{
      name: 'default',
      instanceId: (this.config.browserInstanceId ?? process.env.LARK_CHANNEL_CHATPAGE_INSTANCE_ID)?.toLowerCase(),
      tabId: this.config.tabId ?? (rawTab && /^\d+$/.test(rawTab) ? Number(rawTab) : undefined),
    }, ...Object.entries(this.config.browserProfiles ?? {}).map(([name, profile]) => ({
      name, instanceId: profile.browserInstanceId, tabId: profile.tabId,
    }))];
  }

  browserProfileName(instanceId?: string): string {
    if (instanceId === undefined) return 'default';
    return this.browserProfiles().find(profile => profile.instanceId === instanceId)?.name ?? `已移除（${instanceId}）`;
  }

  get gatewayClientId(): string | undefined {
    const clientId = this.config.clientId ?? process.env.MS_CHATPAGE_CLIENT;
    return clientId && /^[a-z0-9._-]{1,64}$/i.test(clientId) ? clientId : undefined;
  }

  async browserInstances(): Promise<BrowserInstance[]> {
    const { connection } = this.gatewayConnection();
    return this.readBrowserInstances(connection);
  }

  async checkBrowserDelegation(instanceId: string): Promise<void> {
    const { connection } = this.gatewayConnection();
    const tool = this.fullDelegation ? 'chatpage_delegate' : 'browser_delegate';
    const grant = await this.call(['help', tool], [...connection, '--instance', instanceId]).catch(error => {
      if (error instanceof GatewayError && error.code === 'TOOL_NOT_FOUND') return undefined;
      throw error;
    });
    if (grant?.name !== tool || grant.available !== true) {
      const permission = this.fullDelegation ? '完整 ChatPage 委托' : '浏览器委托';
      throw new Error(`请在目标浏览器的网关设置中为 ${this.gatewayClientId} 授予「${permission}」。`);
    }
  }

  run(opts: AgentRunOptions): AgentRun {
    const stop = new AbortController();
    let started = false;
    let finish!: () => void;
    const exited = new Promise<void>((resolve) => { finish = resolve; });
    const profile = this.browserProfileName(opts.chatpageBinding?.browserInstanceId);
    this.latest = { runId: opts.runId, profile, summary: '正在检查 ChatPage 网关。' };

    const update = (summary: string): void => {
      if (this.latest?.runId === opts.runId) this.latest = { runId: opts.runId, profile, summary };
    };
    const adapter = this;
    return {
      runId: opts.runId,
      stopRequiresConfirmation: true,
      events: (async function* () {
        started = true;
        try {
          yield* adapter.execute(opts, stop.signal, update);
        } finally {
          finish();
        }
      })(),
      async stop() {
        stop.abort();
        if (!started) finish();
        await exited;
      },
      async waitForExit(timeoutMs) {
        const timer = new AbortController();
        try {
          return await Promise.race([
            exited.then(() => true),
            sleep(timeoutMs, false, { signal: timer.signal }),
          ]);
        } finally {
          timer.abort();
        }
      },
    };
  }

  get fullDelegation(): boolean {
    return this.config.mode === 'full';
  }

  private async *execute(opts: AgentRunOptions, stop: AbortSignal, update: (summary: string) => void): AsyncGenerator<AgentEvent> {
    let submitting = false;
    let terminalFailure = false;
    let taskId: string | undefined;
    const binding = opts.chatpageBinding;
    let reserved = false;
    let inputJournal:InputPreparationJournal|undefined;
    const recovery=opts.input?.recovery;
    try {
      if (stop.aborted) {
        update('已在派发前停止。');
        yield { type: 'done', terminationReason: 'interrupted' };
        return;
      }
      if (opts.images?.length || opts.sessionId || opts.threadId) {
        throw new Error('请使用 ChatPage 会话绑定续接任务，并通过结构化输入提交附件。');
      }

      const { identity, connection: target, profile, instance } = await this.resolveTarget(binding?.browserInstanceId);
      const browser = describeBrowserTarget(profile.name, instance.id, instance.label);
      const browserTarget = { alias: profile.name, instanceId: instance.id, label: browserInstanceLabel(instance.label) };
      const taskEvent = { type: 'chatpage_task' as const, browser, browserTarget };
      const selection = binding?.dispatch?.tab;
      const full = this.fullDelegation;
      if(opts.input?.attachments.length&&!full)throw new Error('附件需要完整 ChatPage 委托授权。');
      const wantStepDetails = full && !!binding?.dispatch;
      const statusTool = full ? 'chatpage_task_status' : 'browser_task_status';
      const cancelTool = full ? 'chatpage_task_cancel' : 'browser_task_cancel';
      const tabId = full && !selection ? undefined : this.resolveTab(identity, profile, selection);
      if (stop.aborted) {
        update('已在派发前停止。');
        yield { type: 'done', terminationReason: 'interrupted' };
        return;
      }

      let prepared = await binding?.prepare(identity, full);
      if (binding && !prepared) {
        yield { type: 'done', terminationReason: 'normal' };
        return;
      }
      if (prepared?.pendingRequestId) {
        const requestId = prepared.pendingRequestId;
        const previous = readTask(await this.call(['call', 'chatpage_task_status', '--args-json', JSON.stringify({ requestId })], target));
        if (!previous.conversationId) throw new GatewayError('INVALID_RESPONSE');
        await binding?.reconcile?.(requestId, { taskId: previous.taskId, status: previous.status, conversationId: previous.conversationId, full: true });
        prepared = await binding?.prepare(identity, full);
      }
      let unconfirmedPrior: TaskReference | undefined;
      if (prepared?.prior) {
        const prior = prepared.prior;
        const tool = prior.full ? 'chatpage_task_status' : 'browser_task_status';
        const response = await this.call(['call', tool, '--task-id', prior.taskId], target).catch(error => {
          if (!prior.full && error instanceof GatewayError && error.code === 'TOOL_ABORTED') return undefined;
          throw error;
        });
        if (!response || (prior.full && response.status === 'unconfirmed')) {
          if (!prepared.conversationId || prepared.conversationId !== prior.conversationId ||
              (response?.taskId !== undefined && response.taskId !== prior.taskId) ||
              (response?.conversationId !== undefined && response.conversationId !== prior.conversationId)) {
            throw new GatewayError('INVALID_RESPONSE');
          }
          // The extension owns admission for the new input on this same conversation.
          unconfirmedPrior = prior;
        } else {
          const previous = readTask(response, prior.taskId);
          if (previous.status === 'running' || previous.status === 'needs-approval') {
            throw new Error('上一轮 ChatPage 任务仍在运行，请稍后再发。');
          }
          await binding?.settled({ ...prior, status: previous.status });
        }
      }
      const actionId = binding?.dispatch?.actionId;
      if (actionId && !full) {
        const tool = await this.call(['help', 'browser_delegate'], target);
        const schema = tool.inputSchema as { properties?: Record<string, unknown> } | undefined;
        if (!schema?.properties || !Object.hasOwn(schema.properties, 'continuationVersion')) {
          throw new GatewayError('GATEWAY_PROTOCOL_MISMATCH');
        }
      }
      if(recovery&&opts.input?.attachments[0]) {
        inputJournal=new InputPreparationJournal(join(dirname(opts.input.attachments[0].path),'input-preparations'));
        await inputJournal.update(recovery,'uploading',{target:identity,files:opts.input.attachments.map(({attachmentId,sha256,size,name})=>({attachmentId,sha256,size,name}))});
      }
      if (binding) {
        reserved = await binding.reserve(unconfirmedPrior);
        if (!reserved || stop.aborted) {
          if (reserved) await binding.rejected();
          if(recovery)await inputJournal?.update(recovery,stop.aborted?'cancelled':'failed');
          yield { type: 'done', terminationReason: stop.aborted ? 'interrupted' : 'normal' };
          return;
        }
      }

      let input:Record<string,unknown>|undefined;
      if(opts.input?.attachments.length) {
        const attachments:Record<string,unknown>[]=[];
        for(const ref of opts.input.attachments) {
          stop.throwIfAborted();
          const {path,...metadata}=ref;
          const uploaded=await this.call(['upload-input','--file',path,'--args-json',JSON.stringify({...metadata,requestId:binding?.requestId??opts.runId})],target,undefined,{signal:stop,timeoutMs:120_000});
          if(typeof uploaded.assetId!=='string'||uploaded.sha256!==ref.sha256||uploaded.size!==ref.size)throw new GatewayError('INVALID_RESPONSE');
          attachments.push({...metadata,assetId:uploaded.assetId});
          update(`已上传 ${attachments.length}/${opts.input.attachments.length} 个附件，正在准备任务。`);
          yield {type:'text',delta:`已上传 ${attachments.length}/${opts.input.attachments.length} 个附件。\n`};
        }
        input={parts:opts.input.parts,attachments};
      }
      stop.throwIfAborted();
      const args = full
        ? ['call', 'chatpage_delegate', '--stdin', '--stdin-arg', 'task', '--args-json', JSON.stringify({
          requestId: binding?.requestId ?? opts.runId,
          ...(input?{input}:{}),
          conversationId: prepared?.conversationId,
          workspaceId: binding?.dispatch?.workspaceId ??
            (!prepared?.conversationId && profile.name === 'default' ? this.config.workspaceId : undefined),
          runtimeId: profile.name === 'default' ? this.config.runtimeId : undefined, tabId, actionId,
        })]
        : actionId
          ? ['call', 'browser_run_quick_action', '--args-json', JSON.stringify({ actionId, tabId, conversationId: prepared?.conversationId })]
          : ['call', 'browser_delegate', '--tab', String(tabId), '--stdin', '--stdin-arg', 'task'];
      if (binding && !full && !actionId) args.push('--args-json', JSON.stringify({ continuationVersion: 1, conversationId: prepared?.conversationId }));
      if(recovery)await inputJournal?.update(recovery,'submitting');
      submitting = true;
      let task: ChatPageTask;
      try {
        task = readTask(await this.call(args, target, actionId && !full ? undefined : opts.prompt));
      } catch (error) {
        if (full && error instanceof GatewayError && (error.code === 'TOOL_NOT_FOUND' || error.code === 'CAPABILITY_UNAVAILABLE')) {
          throw new GatewayError('GATEWAY_PROTOCOL_MISMATCH');
        }
        if (binding && !full && !actionId && error instanceof GatewayError && error.code === 'INVALID_ARGUMENTS') {
          const tool = await this.call(['help', 'browser_delegate'], target).catch(() => undefined);
          const schema = tool?.inputSchema as { properties?: Record<string, unknown> } | undefined;
          if (schema?.properties && !Object.hasOwn(schema.properties, 'continuationVersion')) {
            throw new GatewayError('GATEWAY_PROTOCOL_MISMATCH');
          }
        }
        throw error;
      }
      if (binding) {
        if (!task.conversationId || (prepared?.conversationId && task.conversationId !== prepared.conversationId)) {
          throw new GatewayError('INVALID_RESPONSE');
        }
        await binding.accepted({ taskId: task.taskId, conversationId: task.conversationId, status: task.status, ...(full ? { full: true } : {}) });
      }
      submitting = false;
      taskId = task.taskId;
      if(recovery)await inputJournal?.update(recovery,'accepted',{taskId}).catch(()=>{});
      const conversationId = task.conversationId;
      update(taskSummary(task));
      if (binding?.dispatch && isChatPageTaskActive(task)) yield { ...taskEvent, task };
      yield { type: 'text', delta: `ChatPage 已受理任务 \`${taskId}\`。\n\n` };

      if (wantStepDetails && !isChatPageTaskActive(task)) task = await this.completeStepDetails(task, target);
      let displayed = '';
      while (isChatPageTaskActive(task)) {
        if (stop.aborted) {
          // A successful cancel response is an acknowledgement of the stop request.
          await this.call(['call', cancelTool, '--task-id', taskId], target);
          task = await this.requestTaskStatus(statusTool, task, target, wantStepDetails);
          if (isChatPageTaskActive(task)) {
            throw new Error('ChatPage 尚未确认任务停止，请到桌面核对。');
          }
          break;
        }
        const summary = taskSummary(task);
        const hasProgress = task.status === 'needs-approval' || Boolean(task.steps?.length);
        if (summary !== displayed && hasProgress) {
          if (binding?.dispatch) yield { ...taskEvent, task };
          displayed = summary;
          yield { type: 'text', delta: `${summary}\n\n` };
        }
        await waitForPoll(this.pollIntervalMs, stop);
        if (stop.aborted) continue;
        task = await this.readStatus(statusTool, target, stop, task, wantStepDetails);
        update(taskSummary(task));
      }
      if (binding && conversationId) {
        await binding.settled({ taskId, conversationId, status: task.status });
      }
      update(taskSummary(task));
      if (binding?.dispatch) yield { ...taskEvent, task };
      if (task.status === 'aborted') {
        yield { type: 'done', terminationReason: 'interrupted' };
      } else if (task.status === 'failed' || !task.finalAnswer?.trim()) {
        terminalFailure = true;
        update(`任务 ${taskId} · 失败`);
        throw new Error(task.reason || 'ChatPage 未返回最终结果。');
      } else {
        yield { type: 'text', delta: task.finalAnswer };
        yield { type: 'final_text', content: task.finalAnswer };
        yield { type: 'done', terminationReason: 'normal' };
      }
    } catch (error) {
      const unknown = submitting && !(error instanceof GatewayError && EXPLICIT_REJECTIONS.has(error.code));
      let released = false;
      if (reserved && !taskId && !unknown && binding) {
        released = await binding.rejected().then(() => true, () => false);
      }
      if(recovery&&!taskId&&!unknown)await inputJournal?.update(recovery,stop.aborted?'cancelled':'failed').catch(()=>{});
      const message = describeChatPageError(error);
      const prefix = unknown ? '任务是否已受理暂无法确认，请到 ChatPage 核对。' : '';
      const failure = prefix ? `${prefix}\n${message}` : message;
      if (taskId && !terminalFailure) {
        update(`任务 ${taskId} · 状态待核对\n${message}`);
      } else if (!taskId) {
        update(failure);
      }
      const canRetryWithoutTab = released && !stop.aborted && this.fullDelegation &&
        binding?.dispatch?.tab && !binding.dispatch.actionId &&
        error instanceof GatewayError && error.code === 'TAB_NOT_FOUND';
      yield {
        type: 'error', message: failure, terminationReason: stop.aborted?'interrupted':'failed',
        ...(canRetryWithoutTab ? { chatpageRecovery: 'tab-unavailable' } : {}),
      };
    }
  }

  async listWorkspaces(instanceId?: string): Promise<Array<{ id: string; name: string; isDefault: boolean }>> {
    if (this.config.mode !== 'full') throw new Error('当前机器人使用浏览器委托。请在本机启用完整委托后选择项目。');
    const { connection } = await this.resolveTarget(instanceId);
    const result = await this.call(['call', 'chatpage_workspace_list'], connection);
    if (!Array.isArray(result.workspaces)) throw new GatewayError('INVALID_RESPONSE');
    return result.workspaces.filter((entry): entry is { id: string; name: string; isDefault: boolean } =>
      entry && typeof entry.id === 'string' && typeof entry.name === 'string');
  }

  async listTabs(instanceId?: string): Promise<{ identity: ChatPageTarget; tabs: { id: number; host: string; title: string }[] }> {
    const { identity, connection } = await this.resolveTarget(instanceId);
    const result = await this.call(['tabs'], connection);
    const text = typeof result.text === 'string' ? result.text : '';
    const tabs = text.split('\n').flatMap(line => {
      const match = /^- id=(\d+)(?:（当前）)? (.*?) — (https?:\/\/\S+)$/.exec(line);
      if (!match) return [];
      const id = Number(match[1]);
      if (!Number.isSafeInteger(id)) return [];
      try {
        return [{ id, title: match[2]!.slice(0, 100), host: new URL(match[3]!).host }];
      } catch { return []; }
    });
    return { identity, tabs };
  }

  async sessionHistory(instanceId: string, request: ChatPageHistoryRequest): Promise<HistoryPage> {
    if (!this.browserProfiles().some(profile => profile.instanceId === instanceId)) throw new GatewayError('SESSION_HISTORY_TARGET_REMOVED');
    const { connection } = await this.resolveTarget(instanceId);
    const result = await this.call(['call', 'chatpage_session_history', '--args-json', JSON.stringify(request)], connection);
    return readHistoryPage(result, request);
  }

  /**
   * 会话当前轮次的一句话状态（含桌面端发起的轮次）。取自真实会话运行态，
   * 委托记录看不到的「桌面占用」从这里暴露。查询失败返回 undefined，调用方按无此行处理。
   */
  async conversationTurnSummary(instanceId: string, conversationId: string): Promise<string | undefined> {
    const page = await this.sessionHistory(instanceId, { action: 'detail', conversationId });
    const turn = page.turn;
    if (!turn) return undefined;
    const label = CHATPAGE_HISTORY_STATUS[turn.status] ?? turn.status;
    const steps = turn.steps > 0 ? `，已记录 ${turn.steps} 个工具步骤` : '';
    return `会话当前轮次：${label}${steps}`;
  }

  /**
   * 一次 list 查询取回最近会话的 conversationId → 标题映射，供 /resume 列表展示会话名。
   * 未授权历史或目标离线时抛错，由调用方兜底为缓存标题或会话序号。
   */
  async sessionTitles(instanceId: string): Promise<Record<string, string>> {
    const page = await this.sessionHistory(instanceId, { action: 'list' });
    return Object.fromEntries((page.sessions ?? []).map(row => [row.id, row.title]));
  }

  async listQuickActions(instanceId?: string): Promise<{ id: string; label: string }[]> {
    const { connection } = await this.resolveTarget(instanceId);
    const result = await this.call(['call', 'browser_list_quick_actions', '--args-json', '{}'], connection);
    if (!Array.isArray(result.actions)) throw new GatewayError('INVALID_RESPONSE');
    return result.actions.filter((action): action is { id: string; label: string } =>
      action && typeof action.id === 'string' && action.id.length > 0 && typeof action.label === 'string');
  }

  async screenshot(selection?: ChatPageTabSelection, instanceId?: string): Promise<Buffer> {
    const { identity, connection, profile } = await this.resolveTarget(instanceId);
    const tab = this.resolveTab(identity, profile, selection);
    const dir = await mkdtemp(join(tmpdir(), 'chatpage-shot-'));
    try {
      const output = join(dir, 'page.image');
      await this.call(['call', 'browser_screenshot', '--tab', String(tab), '--out', output], connection);
      if ((await stat(output)).size > 5 * 1024 * 1024) throw new GatewayError('INVALID_RESPONSE');
      const image = await readFile(output);
      const png = image.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
      const jpeg = image.length >= 4
        && image.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
        && image.subarray(-2).equals(Buffer.from('ffd9', 'hex'));
      if (!png && !jpeg) throw new GatewayError('INVALID_RESPONSE');
      return image;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private gatewayConnection(): { clientId: string; connection: string[] } {
    const clientId = this.gatewayClientId;
    if (!clientId) {
      throw new Error('请在 Bridge profile 中配置 chatpage.clientId，或设置 MS_CHATPAGE_CLIENT。');
    }
    return { clientId, connection: ['--client', clientId, ...(this.config.port ? ['--port', String(this.config.port)] : [])] };
  }

  private async readBrowserInstances(connection: string[]): Promise<BrowserInstance[]> {
    const overview = await this.call(['status'], connection);
    if (overview.gatewayApiVersion !== 2) throw new GatewayError('GATEWAY_PROTOCOL_MISMATCH');
    if (!Array.isArray(overview.instances)) throw new GatewayError('INVALID_RESPONSE');
    return overview.instances as BrowserInstance[];
  }

  private async resolveTarget(instanceId?: string): Promise<{ identity: ChatPageTarget; connection: string[]; profile: BrowserProfile; instance: BrowserInstance }> {
    const { clientId, connection } = this.gatewayConnection();
    const profiles = this.browserProfiles();
    const profile = instanceId === undefined ? profiles[0] : profiles.find(candidate => candidate.instanceId === instanceId);
    if (!profile) throw new Error('原浏览器 Profile 已从 Bridge 配置移除。请恢复配置，或使用 /profiles 选择其他 Profile。');
    const requested = profile.instanceId;
    if (!requested) throw new GatewayError('BROWSER_INSTANCE_REQUIRED');
    if (!CHATPAGE_PROFILE_INSTANCE.test(requested)) {
      throw new GatewayError('BROWSER_INSTANCE_REBIND_REQUIRED');
    }
    const instance = selectInstance(await this.readBrowserInstances(connection), requested);
    return { identity: { clientId, browserInstanceId: requested }, connection: [...connection, '--instance', requested], profile, instance };
  }

  private resolveTab(identity: ChatPageTarget, profile: BrowserProfile, selection?: ChatPageTabSelection): number {
    if (selection) {
      if (selection.clientId !== identity.clientId || selection.browserInstanceId !== identity.browserInstanceId) {
        throw new Error('标签页所属 Profile 或网关客户端已变更，请发送 /tabs 重新选择。');
      }
      return selection.tabId;
    }
    const tabId = profile.tabId;
    if (tabId === undefined || !Number.isSafeInteger(tabId) || tabId < 0) {
      throw new Error('请发送 /tabs 选择目标标签页，或在 Bridge 配置此 Profile 的默认标签页。');
    }
    return tabId;
  }

  private async requestTaskStatus(
    statusTool: string, last: ChatPageTask, target: string[], wantStepDetails: boolean,
  ): Promise<ChatPageTask> {
    if (wantStepDetails && last.supportsStepDetails) {
      try {
        return await this.requestStepDetails(last.taskId, target);
      } catch (error) {
        if (!(error instanceof GatewayError) || error.code !== 'INVALID_ARGUMENTS') throw error;
        // The target can downgrade during a run. Retry only the read with its original arguments.
        return readTask(await this.call(['call', statusTool, '--task-id', last.taskId], target), last.taskId);
      }
    }
    const task = readTask(await this.call(['call', statusTool, '--task-id', last.taskId], target), last.taskId);
    return wantStepDetails ? this.completeStepDetails(task, target) : task;
  }

  private async requestStepDetails(taskId: string, target: string[]): Promise<ChatPageTask> {
    const args = JSON.stringify({ taskId, includeStepDetails: true });
    return readTask(await this.call(['call', 'chatpage_task_status', '--args-json', args], target), taskId, true);
  }

  private async completeStepDetails(task: ChatPageTask, target: string[]): Promise<ChatPageTask> {
    if (isChatPageTaskActive(task) || !task.supportsStepDetails || !task.steps?.length) return task;
    const detailed = await this.requestStepDetails(task.taskId, target).catch(() => undefined);
    if (detailed?.status === task.status && detailed.conversationId === task.conversationId && detailed.stepDetails?.length) {
      return { ...task, steps: detailed.steps, stepDetails: detailed.stepDetails };
    }
    return task;
  }

  private async readStatus(
    statusTool: string, target: string[], stop: AbortSignal, last: ChatPageTask, wantStepDetails: boolean,
  ): Promise<ChatPageTask> {
    for (let attempt = 0; ; attempt++) {
      if (stop.aborted) return last;
      try {
        return await this.requestTaskStatus(statusTool, last, target, wantStepDetails);
      } catch (error) {
        if (!(error instanceof GatewayError) || !RETRYABLE_STATUS_ERRORS.has(error.code) || attempt >= 2) {
          throw error;
        }
        await waitForPoll(this.pollIntervalMs, stop);
      }
    }
  }

  private call(args: string[], connection: string[], input?: string,options:{signal?:AbortSignal;timeoutMs?:number}={}): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      options.signal?.throwIfAborted();
      const child = spawnProcess(
        this.binary,
        ['browser', ...args, ...connection, '--timeout', '8000', '--json'],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );
      const abort=()=>{child.kill();reject(new GatewayError('INPUT_ABORTED'));};
      options.signal?.addEventListener('abort',abort,{once:true});
      const timeout = setTimeout(() => {
        child.kill();
        reject(new GatewayError('CLI_TIMEOUT'));
      }, options.timeoutMs??CLI_TIMEOUT_MS);
      let size = 0;
      const chunks: Buffer[] = [];
      child.stdout?.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) {
          child.kill();
          reject(new GatewayError('INVALID_RESPONSE'));
          return;
        }
        chunks.push(chunk);
      });
      child.on('error', () => {
        options.signal?.removeEventListener('abort',abort);
        clearTimeout(timeout);
        reject(new GatewayError('CLI_UNAVAILABLE'));
      });
      child.on('close', (code) => {
        options.signal?.removeEventListener('abort',abort);
        clearTimeout(timeout);
        try {
          const response = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> | null;
          if (!response || typeof response !== 'object' || Array.isArray(response)) throw new GatewayError('INVALID_RESPONSE');
          if (response.ok === false || code !== 0) {
            const rawMessage = typeof response.message === 'string' && response.message.trim() ? response.message.trim() : undefined;
            const detail = typeof response.detail === 'string' && response.detail.trim() ? response.detail.trim() : undefined;
            throw new GatewayError(typeof response.code === 'string' ? response.code : 'CALL_FAILED', rawMessage, detail);
          }
          resolve(response);
        } catch (error) {
          reject(error instanceof GatewayError ? error : new GatewayError('INVALID_RESPONSE'));
        }
      });
      child.stdin?.on('error', () => {
        // The command may reject before reading; its exit and result are authoritative.
      });
      child.stdin?.end(input, 'utf8');
    });
  }
}

export function browserInstanceLabel(label: unknown): string {
  return typeof label === 'string'
    ? label.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 80)
    : '';
}

export function describeBrowserTarget(alias: string, instanceId: string, label: unknown, id = `标识末尾 ${instanceId.slice(-8)}`): string {
  const actual = browserInstanceLabel(label);
  if (!actual) return `${alias} · ${id}（网关名称未核实）`;
  return `${actual} · ${id}${actual === alias ? '' : `（飞书别名 ${alias}）`}`;
}

function selectInstance(instances: BrowserInstance[], requested: string): BrowserInstance {
  const instance = instances.find(candidate => candidate?.id === requested);
  if (instance?.connectionError) throw new GatewayError(instance.connectionError);
  if (instance?.idConflict) throw new GatewayError('BROWSER_INSTANCE_CONFLICT');
  if (!instance?.online) throw new GatewayError('EXTENSION_OFFLINE');
  if (instance.draining) throw new GatewayError('BROWSER_UPDATING');
  return instance;
}

function readHistoryPage(raw: Record<string, unknown>, request: ChatPageHistoryRequest): HistoryPage {
  const isStatus = (value: unknown): value is ChatPageHistoryStatus =>
    typeof value === 'string' && Object.hasOwn(CHATPAGE_HISTORY_STATUS, value);
  const isRow = (row: unknown): row is ChatPageHistoryRow => {
    const item = row as Partial<ChatPageHistoryRow> | undefined;
    return !!item && typeof item.id === 'string' && typeof item.title === 'string' &&
      Number.isFinite(item.updatedAt) && isStatus(item.status);
  };
  const page = raw as unknown as HistoryPage;
  if (typeof page.grantId !== 'string' || (request.grantId && page.grantId !== request.grantId) ||
      (page.nextCursor !== undefined && typeof page.nextCursor !== 'string')) throw new GatewayError('INVALID_RESPONSE');
  if (request.action === 'list') {
    if (!Array.isArray(page.sessions) || !page.sessions.every(isRow)) throw new GatewayError('INVALID_RESPONSE');
    return page;
  }
  if (!isRow(page.session) || page.session.id !== request.conversationId ||
      (page.turn !== null && (!page.turn || typeof page.turn.id !== 'string' || !isStatus(page.turn.status) ||
        typeof page.turn.followable !== 'boolean' || !Number.isFinite(page.turn.steps) ||
        (page.turn.summary !== undefined && typeof page.turn.summary !== 'string') ||
        (request.action === 'turn' && page.turn.id !== request.runId)))) throw new GatewayError('INVALID_RESPONSE');
  if (request.action === 'detail' && (!Array.isArray(page.messages) || !page.messages.every(message =>
    message && (message.role === 'user' || message.role === 'assistant') && typeof message.text === 'string'))) {
    throw new GatewayError('INVALID_RESPONSE');
  }
  return page;
}

function readTask(raw: Record<string, unknown>, expectedId?: string, includeStepDetails = false): ChatPageTask {
  if (raw.status === 'unconfirmed') throw new GatewayError('RESULT_UNCONFIRMED');
  if (typeof raw.taskId !== 'string' || !/^task-[a-z0-9-]+$/i.test(raw.taskId) ||
      (expectedId && raw.taskId !== expectedId) || typeof raw.status !== 'string' ||
      !Object.hasOwn(CHATPAGE_TASK_STATUS, raw.status)) {
    throw new GatewayError('INVALID_RESPONSE');
  }
  const task: ChatPageTask = {
    taskId: raw.taskId,
    conversationId: typeof raw.conversationId === 'string' && /^external-task-[a-z0-9-]+$/i.test(raw.conversationId)
      ? raw.conversationId : undefined,
    status: raw.status as TaskStatus,
    finalAnswer: typeof raw.finalAnswer === 'string' ? raw.finalAnswer : undefined,
    reason: typeof raw.reason === 'string' ? raw.reason : undefined,
    steps: Array.isArray(raw.steps) ? raw.steps : undefined,
    ...(raw.supportsStepDetails === true && { supportsStepDetails: true }),
  };
  if (includeStepDetails && !isChatPageTaskActive(task)) {
    task.stepDetails = readStepDetails(raw.stepDetails, task.steps ?? []);
  }
  return task;
}

function positiveInteger(value: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max ? value : undefined;
}

function readStepDetails(raw: unknown, steps: NonNullable<ChatPageTask['steps']>): ChatPageStepDetail[] | undefined {
  if (!Array.isArray(raw) || raw.length > 6) return;
  const details = new Map<number, ChatPageStepDetail>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const step = positiveInteger(entry.step, steps.length);
    if (!step || step <= steps.length - 6 || details.has(step)) continue;
    const tool = steps[step - 1]?.tool;
    if (tool !== 'cli_command' && tool !== 'cli_run') continue;
    const operation = CLI_OPERATIONS.find(operation => operation === entry.operation);
    const timeoutSeconds = tool === 'cli_command' ? positiveInteger(entry.timeoutSeconds, 3600) : undefined;
    const waitSeconds = tool === 'cli_run' ? positiveInteger(entry.waitSeconds, 3600) : undefined;
    const expectedSeconds = tool === 'cli_run' ? positiveInteger(entry.expectedSeconds) : undefined;
    if (operation || timeoutSeconds || waitSeconds || expectedSeconds) {
      details.set(step, { step, operation, timeoutSeconds, waitSeconds, expectedSeconds });
    }
  }
  if (details.size) return Array.from(details.values());
}

function taskSummary(task: ChatPageTask): string {
  const steps = task.status === 'running' && task.steps?.length ? `，已记录 ${task.steps.length} 个工具步骤` : '';
  return `任务 ${task.taskId} · ${CHATPAGE_TASK_STATUS[task.status]}${steps}`;
}

async function waitForPoll(ms: number, stop: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, { signal: stop });
  } catch (error) {
    if (!stop.aborted) throw error;
  }
}

/** ChatPage 委托拒绝原因键（DELEGATE_NOT_ACCEPTED 的 error.detail）→ 面向用户的处置提示。 */
const DELEGATE_DETAIL_HINTS: Record<string, string> = {
  'turn-running': '该会话正在执行任务（可能是桌面端发起的轮次），等它结束后再发。',
  'turn-waiting': '该会话有等待处理的审批或追问，请先在 ChatPage 处理。',
  'turn-stopping': '该会话正在停止上一轮任务，稍后再发。',
  'queued-input': '该会话有排队中的输入，等队列消化后再发。',
  'compaction': '该会话正在压缩上下文，结束后再发。',
  'title': '该会话正在生成标题，稍后再发。',
  'preparation': '该会话正在准备发送或读取网页资源，稍后再发。',
  'recovery': '该会话正在恢复或排空中，稍后再发。',
  'cli-work': '该会话的原生 Agent 会话还有未收口的工作，稍后再发。',
  'lease': '该会话刚被其他操作占用，稍后再发。',
  'conversation-busy': '该会话正被占用（执行、排队或写回结果），稍后再发；可到 ChatPage 桌面核对该会话状态。',
  'concurrency-limit': 'ChatPage 并发会话已达上限（10，含等审批的会话），结束或停止部分任务后再发。',
  'native-not-accepted': '原生 Agent 未受理本轮，请检查该机的 CLI/daemon 状态或会话是否空闲。',
  'native-resources-not-ready': '原生 Agent 资源未就绪（12 秒超时），请稍后重试或检查该机 daemon。',
  'checkpoint-not-accepted': '任务在输入检查点未被受理，请稍后重试。',
  'identity-changed': '会话身份在提交过程中发生变化，请稍后重试。',
  'already-exists': '目标会话已存在，不能按新会话重新创建。',
  'storage': '受理记录写入失败：为避免重复执行，本轮未受理，请稍后重试。',
};

export function describeChatPageError(error: unknown): string {
  if (!(error instanceof GatewayError)) return error instanceof Error ? error.message : 'ChatPage 网关调用失败。';
  switch (error.code) {
    case 'NO_CREDENTIAL':
    case 'CLIENT_UNAUTHORIZED':
    case 'CLIENT_REVOKED':
      return 'ChatPage 网关客户端尚未正确配对或已失效。';
    case 'DAEMON_UNREACHABLE':
      return 'ChatPage daemon 暂不可达，请检查本机服务和端口。';
    case 'EXTENSION_OFFLINE':
    case 'GATEWAY_DISABLED':
      return '已绑定的 ChatPage Profile 离线或网关未开启，请检查该浏览器。';
    case 'BROWSER_INSTANCE_REQUIRED':
      return '请先配置 chatpage.browserInstanceId，固定飞书任务的目标 Profile。';
    case 'BROWSER_INSTANCE_REBIND_REQUIRED':
      return '请从目标 Profile 的 ChatPage 网关设置复制新版实例 ID，并核对标签页绑定。';
    case 'BROWSER_INSTANCE_CHECKING':
      return 'ChatPage 正在核对绑定的实例归属，请稍后查看桌面状态。';
    case 'GATEWAY_ROUTE_STATE_UNAVAILABLE':
      return 'ChatPage daemon 无法确认实例隔离状态，请检查桌面网关。';
    case 'GATEWAY_PROTOCOL_MISMATCH':
      return '请将 ChatPage daemon 和扩展升级到配套的网关版本。';
    case 'BROWSER_INSTANCE_CONFLICT':
      return 'ChatPage 报告实例 ID 冲突，请在桌面解决实例冲突后再提交。';
    case 'BROWSER_UPDATING':
      return 'ChatPage 扩展暂不可接单，可能正在更新。';
    case 'SCOPE_DENIED':
    case 'DELEGATE_TOOL_DENIED':
      return '网关客户端缺少委托或任务工具权限，请在 ChatPage 设置中检查授权。';
    case 'HOST_DENIED':
      return '网关客户端没有访问该网页域名的权限，请在 ChatPage 设置里检查授权。';
    case 'TAB_NOT_FOUND':
      return '所选网页已不可用。发送 /tabs 可以重新选择网页。';
    case 'RESTRICTED_URL':
      return '当前网页不支持委托，请用 /tabs 选择其他网页。';
    case 'INVALID_ARGUMENTS':
      return 'ChatPage 网关拒绝了本次请求的参数。';
    case 'WORKSPACE_INVALID':
      return '项目目录已不可用，请用 /projects 重新选择。';
    case 'RESULT_UNCONFIRMED':
      return '任务结果待核实。请在桌面核对或发送 /new 开启新会话。';
    case 'DELEGATE_SESSION_FORBIDDEN':
    case 'DELEGATE_SESSION_MISSING':
      return '原 ChatPage 会话已不可续接。发送 /resume 选择其他会话，或使用 /new 开启新会话。';
    case 'DELEGATE_NOT_ACCEPTED': {
      const hint = error.detail ? DELEGATE_DETAIL_HINTS[error.detail] : undefined;
      if (hint) return `ChatPage 未能受理本轮：${hint}`;
      const reason = error.rawMessage?.trim();
      return reason ? `ChatPage 未能受理本轮：${reason}` : 'ChatPage 未能受理本轮，请确认会话没有其他正在执行的任务后再试。';
    }
    case 'APPROVAL_REQUIRED':
      return '请在 ChatPage 桌面处理审批，并核对任务状态。';
    case 'TOOL_ABORTED':
      return 'ChatPage 无法查询此任务，任务可能已过期或扩展已重启。';
    default: {
      const reason = error.rawMessage?.trim();
      return `ChatPage 网关调用失败（${error.code}）。${reason ? `原因：${reason}` : ''}`;
    }
  }
}
