import type { LarkChannel } from '@larksuite/channel';
import { describe, expect, it, vi } from 'vitest';
import { sendChatPageNotice } from '../../src/bot/chatpage-notice';
import { planChatPageNotices } from '../../src/card/chatpage-markdown';

const intro = '当前窗口共打开 12 个页签。\n\n';
const table = '| # | 标题 | 网址 |\n| --- | --- | --- |\n' +
  Array.from({ length: 12 }, (_, i) =>
    '| ' + (i + 1) + ' | ' + (i === 2 ? '这是一个需要在手机上展开查看完整内容的很长很长很长的示例标题' : '示例页面与说明') +
      ' | https://example.com/' + (i % 2 ? 'settings' : 'usage') + ' |',
  ).join('\n');

function getElements(card?: string) {
  return card && JSON.parse(card).body.elements;
}

describe('ChatPage table messages', () => {
  it('lays out compact columns, preserves links and offers complete long text', () => {
    const [part] = planChatPageNotices(intro + table + '\n\n请告诉我编号。');
    const elements = getElements(part?.card);
    const grid = elements.find((element: { tag: string }) => element.tag === 'table');
    expect(grid.page_size).toBe(10);
    expect(grid.rows).toHaveLength(12);
    expect(grid.columns[0]).toMatchObject({ display_name: '#', width: '10%' });
    expect(parseInt(grid.columns[1].width, 10)).toBeGreaterThan(parseInt(grid.columns[2].width, 10));
    expect(grid.columns.map((col: { width: string }) => parseInt(col.width, 10)).reduce((sum: number, n: number) => sum + n, 0)).toBe(100);
    expect(grid.rows[0].c2).toBe('[example.com /usage](https://example.com/usage)');
    expect(grid.rows[1].c2).toBe('[example.com /settings](https://example.com/settings)');
    expect(JSON.stringify(elements)).toContain('查看完整内容');
    expect(elements.at(-1)).toMatchObject({ tag: 'markdown', content: expect.stringContaining('请告诉我编号。') });
    expect(part?.markdown).toContain(table);
  });

  it('sets readable pixel widths for wide tables and never turns fenced code into a table', () => {
    const wide = '| 数字 | 产品 | 状态 | 优先级 | 链接 | 说明 |\n|---|---|---|---|---|---|\n|1|产品一|完成|高|https://example.com|全部通过|';
    const fenced = ['~~~md', table, '~~~'].join('\n');
    const [part] = planChatPageNotices(fenced + '\n\n' + wide);
    const tables = getElements(part?.card).filter((element: { tag: string }) => element.tag === 'table');
    expect(tables).toHaveLength(1);
    expect(tables[0].freeze_first_column).toBe(true);
    expect(tables[0].columns.every((column: { width: string }) => column.width.endsWith('px'))).toBe(true);
    expect(part?.markdown).toContain(fenced);
  });

  it('keeps malformed or unsupported tables as Markdown beside valid ones', () => {
    const unsupported = '| A | B |\n|---|---|\n| one | two | three |';
    const [part] = planChatPageNotices(unsupported + '\n\n' + table);
    const elements = getElements(part?.card);
    expect(elements[0]).toMatchObject({ tag: 'markdown', content: expect.stringContaining(unsupported) });
    expect(elements[1]).toMatchObject({ tag: 'table', rows: expect.any(Array) });
  });

  it('continues at whole rows and preserves an oversized row in a separately labeled message', () => {
    const huge = '全文测试'.repeat(520) + '唯一结尾';
    const [summary, detail] = planChatPageNotices('| # | 正文 |\n|---|---|\n|1|' + huge + '|');
    expect(getElements(summary?.card)[0].rows[0].c1).toMatch(/…$/);
    expect(detail?.markdown).toContain('第 1 行 · 正文');
    expect(detail?.markdown).toContain(huge);
    const rows = Array.from({ length: 60 }, (_, i) => '| ' + (i + 1) + ' | ' + '产品说明'.repeat(30) + ' END' + i + ' |');
    const parts = planChatPageNotices('| # | 正文 |\n|---|---|\n' + rows.join('\n'));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(part => part.markdown.startsWith('| # | 正文 |'))).toBe(true);
    const seen = parts.flatMap(part => getElements(part.card).filter((element: { tag: string }) => element.tag === 'table')
      .flatMap((element: { rows: Array<{ c0: string }> }) => element.rows.map(row => row.c0)));
    expect(seen).toEqual(rows.map((_, index) => String(index + 1)));
  });

  it('uses the same delivery ID for definitive card rejection and never falls back on a lost receipt', async () => {
    const create = vi.fn();
    const channel = { rawClient: { im: { v1: { message: { create } } } } } as unknown as LarkChannel;
    const part = planChatPageNotices(table)[0]!;
    const retainPost = vi.fn().mockResolvedValue(undefined);
    create.mockRejectedValueOnce(new Error('receipt lost'));
    await expect(sendChatPageNotice(channel, 'chat', 'same-id', part, retainPost)).rejects.toThrow('receipt lost');
    expect(create).toHaveBeenCalledOnce();
    expect(retainPost).not.toHaveBeenCalled();
    create.mockRejectedValueOnce({ response: { data: { code: 230099 } } }).mockResolvedValueOnce({ data: { message_id: 'receipt' } });
    await expect(sendChatPageNotice(channel, 'chat', 'same-id', part, retainPost)).resolves.toBe('receipt');
    expect(retainPost).toHaveBeenCalledOnce();
    expect(create.mock.calls.map(([request]) => [request.data.uuid, request.data.msg_type])).toEqual([
      ['same-id', 'interactive'], ['same-id', 'interactive'], ['same-id', 'post'],
    ]);
  });
});
