import type { NormalizedMessage } from '@larksuite/channel';
import type { ChatPageDispatch } from '../agent/chatpage/continuations';
import { log } from '../core/logger';

interface PendingEntry {
  messages: Array<{ msg: NormalizedMessage; generation?: number; dispatch?: ChatPageDispatch; route?: string }>;
  timer?: NodeJS.Timeout;
}

export type FlushHandler = (scope: string, batch: NormalizedMessage[], generation?: number, dispatch?: ChatPageDispatch) => void;

/**
 * Per-scope debounce queue. `scope` is the session scope string (typically
 * `chatId` for p2p / regular group, `chatId:threadId` for topic groups).
 * Accumulates messages within the same scope inside a quiet window, then
 * flushes as a single batch.
 *
 * `block(scope)` pauses the debounce timer while an agent run is active on
 * that scope — pushed messages still accumulate but no flush fires until
 * `unblock(scope)`, which arms a fresh quiet window.
 *
 * Commands should bypass this queue — they're cheap and should be responsive.
 */
export class PendingQueue {
  private readonly map = new Map<string, PendingEntry>();
  private readonly blocked = new Set<string>();
  private readonly delayMs: number;
  private readonly onFlush: FlushHandler;

  constructor(delayMs: number, onFlush: FlushHandler) {
    this.delayMs = delayMs;
    this.onFlush = onFlush;
  }

  push(scope: string, msg: NormalizedMessage, generation?: number, dispatch?: ChatPageDispatch): number {
    const route = dispatch?.actionId || dispatch?.replyTo ? msg.messageId
      : dispatch?.tab || dispatch?.workspaceId ? JSON.stringify([dispatch.tab, dispatch.workspaceId]) : undefined;
    const item = { msg, generation, dispatch, route };
    const existing = this.map.get(scope);
    if (existing) {
      if (existing.timer) clearTimeout(existing.timer);
      existing.messages.push(item);
      existing.timer = this.blocked.has(scope) ? undefined : this.armTimer(scope);
      return existing.messages.length;
    }
    this.map.set(scope, {
      messages: [item],
      timer: this.blocked.has(scope) ? undefined : this.armTimer(scope),
    });
    return 1;
  }

  cancel(scope: string): NormalizedMessage[] {
    const entry = this.map.get(scope);
    if (!entry) return [];
    if (entry.timer) clearTimeout(entry.timer);
    this.map.delete(scope);
    return entry.messages.map(item => item.msg);
  }

  cancelAll(): void {
    for (const entry of this.map.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.map.clear();
    this.blocked.clear();
  }

  /** Pause the debounce timer; pushed messages keep accumulating. */
  block(scope: string): void {
    if (this.blocked.has(scope)) return;
    this.blocked.add(scope);
    const entry = this.map.get(scope);
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    log.info('queue', 'blocked', { scope, queued: entry?.messages.length ?? 0 });
  }

  /** Resume the debounce timer; arms a fresh quiet window if anything queued. */
  unblock(scope: string): void {
    if (!this.blocked.has(scope)) return;
    this.blocked.delete(scope);
    const entry = this.map.get(scope);
    log.info('queue', 'unblocked', { scope, queued: entry?.messages.length ?? 0 });
    if (!entry || entry.messages.length === 0) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = this.armTimer(scope);
  }

  private armTimer(scope: string): NodeJS.Timeout {
    return setTimeout(() => this.flush(scope), this.delayMs);
  }

  private flush(scope: string): void {
    const entry = this.map.get(scope);
    if (!entry) return;
    const first = entry.messages[0];
    const generation = first?.generation;
    const boundary = entry.messages.findIndex(item => item.generation !== generation || item.route !== first?.route);
    const batch = entry.messages.splice(0, boundary === -1 ? entry.messages.length : boundary);
    entry.timer = undefined;
    if (entry.messages.length === 0) this.map.delete(scope);
    try {
      this.onFlush(scope, batch.map(item => item.msg), generation, first?.dispatch);
    } catch (err) {
      log.fail('queue', err, { scope, batchSize: batch.length });
    } finally {
      if (this.map.get(scope) === entry && entry.messages.length > 0 && !entry.timer && !this.blocked.has(scope)) {
        entry.timer = this.armTimer(scope);
      }
    }
  }
}
