import { describe, expect, it } from 'vitest';
import { describeChatPageError, GatewayError } from '../../../src/agent/chatpage/adapter';

describe('describeChatPageError 拒绝原因', () => {
  it('DELEGATE_NOT_ACCEPTED 的已知 detail 键映射为精确处置提示', () => {
    expect(describeChatPageError(new GatewayError('DELEGATE_NOT_ACCEPTED', undefined, 'concurrency-limit')))
      .toContain('并发会话已达上限');
    expect(describeChatPageError(new GatewayError('DELEGATE_NOT_ACCEPTED', undefined, 'turn-running')))
      .toContain('桌面端发起的轮次');
    expect(describeChatPageError(new GatewayError('DELEGATE_NOT_ACCEPTED', undefined, 'turn-waiting')))
      .toContain('审批或追问');
    expect(describeChatPageError(new GatewayError('DELEGATE_NOT_ACCEPTED', undefined, 'native-not-accepted')))
      .toContain('原生 Agent 未受理');
  });

  it('未知 detail 回落扩展原始 message，再回落固定提示', () => {
    expect(describeChatPageError(new GatewayError('DELEGATE_NOT_ACCEPTED', '原 Profile 仍在执行')))
      .toBe('ChatPage 未能受理本轮：原 Profile 仍在执行');
    expect(describeChatPageError(new GatewayError('DELEGATE_NOT_ACCEPTED', 'x', 'mystery-detail')))
      .toBe('ChatPage 未能受理本轮：x');
    expect(describeChatPageError(new GatewayError('DELEGATE_NOT_ACCEPTED')))
      .toBe('ChatPage 未能受理本轮，请确认会话没有其他正在执行的任务后再试。');
  });

  it('未映射错误码在默认文案后附带原始原因，便于诊断', () => {
    expect(describeChatPageError(new GatewayError('SOMETHING_NEW', 'boom')))
      .toBe('ChatPage 网关调用失败（SOMETHING_NEW）。原因：boom');
    expect(describeChatPageError(new GatewayError('SOMETHING_NEW')))
      .toBe('ChatPage 网关调用失败（SOMETHING_NEW）。');
  });
});
