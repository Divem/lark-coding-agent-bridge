import { Lexer, type Token, type Tokens } from 'marked';

// Leave room for the card and IM request envelopes, including JSON escaping.
const MESSAGE_BYTES = 24_000;
const MAX_TABLES = 5;
const TABLE_SECTION_BYTES = 14_000;
const CELL_LIMIT = 1_200;
const MAX_ELEMENTS = 100;
const MAX_TEXT_LENGTH = 4_000;

export interface ChatPageNoticePart {
  markdown: string;
  card?: string;
}

export interface ChatPageCardSection {
  elements: object[];
  markdown?: string;
  table?: true;
  startPage?: true;
}

export function plainCardText(content: string) {
  return { tag: 'div', text: { tag: 'plain_text', content } };
}

export function escapeChatPageMentions(content: string): string {
  return content.replace(/<\/?at\b[^<>\r\n]*>/gi, tag => tag.replace('<', '&lt;').replace('>', '&gt;'));
}

function markdownSection(markdown: string): ChatPageCardSection {
  return { markdown, elements: markdown.trim() ? [{ tag: 'markdown', content: markdown }] : [] };
}

export function chatPageCard(elements: object[]) {
  const layout = elements.some(element => 'tag' in element && element.tag === 'table')
    ? { config: { width_mode: 'fill' } }
    : {};
  return { schema: '2.0', ...layout, body: { elements } };
}

export function packChatPageSections(sections: ChatPageCardSection[]): ChatPageCardSection[][] {
  const pages: ChatPageCardSection[][] = [];
  let page: ChatPageCardSection[] = [];
  let bytes = 0;
  let tables = 0;
  let elements = 0;
  for (const section of sections) {
    const count = countCardElements(section.elements);
    const size = Math.max(
      Buffer.byteLength(JSON.stringify(JSON.stringify(section.elements))),
      Buffer.byteLength(JSON.stringify(JSON.stringify(section.markdown ?? ''))),
    );
    if (page.length && (section.startPage || bytes + size > MESSAGE_BYTES || elements + count > MAX_ELEMENTS ||
        (section.table && tables === MAX_TABLES))) {
      pages.push(page);
      page = [];
      bytes = tables = elements = 0;
    }
    page.push(section);
    bytes += size;
    elements += count;
    if (section.table) tables++;
  }
  if (page.length) pages.push(page);
  return pages;
}

function countCardElements(elements: object[]): number {
  return elements.reduce((count, element) => {
    const children = 'elements' in element ? element.elements
      : 'tag' in element && element.tag === 'column_set' && 'columns' in element ? element.columns
      : undefined;
    return count + 1 + (Array.isArray(children) ? countCardElements(children) : 0);
  }, 0);
}

export function planChatPageNotices(markdown: string, label?: string): ChatPageNoticePart[] {
  const pages = packChatPageSections(renderChatPageMarkdown(markdown));
  return pages.map(page => {
    const prefix = label ? label + '\n\n' : '';
    const part: ChatPageNoticePart = { markdown: prefix + page.map(section => section.markdown).join('') };
    if (page.some(section => section.table)) {
      const leading = label ? [plainCardText(label)] : [];
      part.card = JSON.stringify(chatPageCard([...leading, ...page.flatMap(section => section.elements)]));
    }
    return part;
  });
}

export function renderChatPageMarkdown(input: string): ChatPageCardSection[] {
  const source = escapeChatPageMentions(input);
  if (!source.includes('|')) return splitProse(source);
  const sections: ChatPageCardSection[] = [];
  let prose = '';
  for (const token of Lexer.lex(source, { gfm: true })) {
    const tables = token.type === 'table' ? renderTable(token as Tokens.Table) : undefined;
    if (tables) {
      sections.push(...splitProse(prose), ...tables);
      prose = '';
    } else if (token.type === 'table' && Buffer.byteLength(token.raw) < 12_000) {
      sections.push(...splitProse(prose), markdownSection(token.raw));
      prose = '';
    } else {
      prose += token.raw;
    }
  }
  sections.push(...splitProse(prose));
  return sections;
}

function splitProse(markdown: string): ChatPageCardSection[] {
  if (!markdown) return [];
  const chars = Array.from(markdown);
  const sections: ChatPageCardSection[] = [];
  for (let start = 0; start < chars.length;) {
    let end = Math.min(chars.length, start + MAX_TEXT_LENGTH);
    if (end < chars.length) {
      const newline = chars.lastIndexOf('\n', end - 1);
      if (newline >= start + MAX_TEXT_LENGTH / 2) end = newline + 1;
    }
    sections.push(markdownSection(chars.slice(start, end).join('')));
    start = end;
  }
  return sections;
}

type Cell = Tokens.TableCell;
type Link = { href: string; domain: string; path: string };
type Row = Record<string, string>;

function safeCell(tokens: Token[]): boolean {
  return tokens.every(token => {
    if (token.type === 'image' || token.type === 'html') return false;
    if (token.type === 'link') {
      const link = token as Tokens.Link;
      // Reference definitions may be on another page. Preserve their original table.
      if (!/^(?:https?:\/\/|<https?:\/\/|\[.*\]\(<?https?:\/\/)/i.test(link.raw) ||
          !/^https?:\/\//i.test(link.href)) return false;
    }
    return !('tokens' in token) || !Array.isArray(token.tokens) || safeCell(token.tokens);
  });
}

function cellText(tokens: Token[]): string {
  return tokens.map(token => {
    if ('tokens' in token && Array.isArray(token.tokens)) return cellText(token.tokens);
    return 'text' in token ? String(token.text) : token.raw;
  }).join('');
}

function rawLink(cell: Cell): Link | undefined {
  const token = cell.tokens[0] as Tokens.Link | undefined;
  if (cell.tokens.length !== 1 || token?.type !== 'link' || !/^https?:\/\//i.test(token.text)) return;
  try {
    const url = new URL(token.href);
    if (url.username || url.password || /[\s<>\\]/.test(token.href)) return;
    return { href: token.href, domain: url.host, path: url.pathname + url.search + url.hash };
  } catch {
    return;
  }
}

function units(text: string): number {
  return Array.from(text, char => char.charCodeAt(0) >= 0x2e80 ? 2 : 1).reduce((total, value) => total + value, 0);
}

function compact(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text;
}

function markdownLinkLabel(text: string): string {
  return text.replace(/[\\\[\]*_`~<>]/g, '\\$&');
}

function measureColumns(headers: string[], rows: string[][], links: Array<Array<Link | undefined>>) {
  const stats = headers.map((header, index) => {
    const values = rows.map(row => row[index]!).filter(Boolean);
    const numeric = values.length > 0 && values.every(value => /^\d{1,4}$/.test(value)) && units(header) <= 8;
    const lengths = values.map(units).sort((a, b) => a - b);
    const typical = lengths[Math.floor((lengths.length - 1) * 0.8)] ?? 0;
    const compact = numeric || (typical <= 8 && units(header) <= 8);
    const demand = Math.min(60, Math.max(units(header) + 4, typical));
    const linkColumn = /^(?:网址|链接|url|link|website)$/i.test(header) ||
      (values.length > 0 && links.filter(row => row[index]).length > values.length / 2);
    const mainText = /^(?:标题|说明|描述|内容|备注|摘要|title|description|notes?)$/i.test(header);
    return { numeric, compact, demand, weight: linkColumn ? Math.min(24, demand) * 0.55 : demand * (mainText ? 1.45 : 1) };
  });
  if (stats.length > 4) return stats.map(stat => ({
    ...stat, width: Math.max(80, Math.min(270, 30 + stat.demand * 5)) + 'px',
  }));
  const minimum = stats.map(stat => stat.numeric ? 10 : stat.compact ? 14 : 19);
  const rest = 100 - minimum.reduce((sum, value) => sum + value, 0);
  const allCompact = stats.every(stat => stat.compact);
  const weight = stats.map(stat => stat.compact && !allCompact ? 0 : stat.weight);
  const sum = weight.reduce((total, value) => total + value, 0);
  let allocated = 0;
  return stats.map((stat, index) => {
    const width = index === stats.length - 1 ? 100 - allocated : minimum[index]! + Math.floor(rest * weight[index]! / sum);
    allocated += width;
    return { ...stat, width: width + '%' };
  });
}

function tableCells(line: string): string[] {
  // Unescaped pipes are separators. Keep any excess cells that a GFM lexer would ignore out of native conversion.
  const cells = line.trim().split(/(?<!\\)(?:\\\\)*\|/);
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells;
}

function fullContentPanel(details: string[]): object {
  return {
    tag: 'collapsible_panel', expanded: false,
    header: {
      title: { tag: 'plain_text', content: '查看完整内容' },
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'follow_text', icon_expanded_angle: -180,
    },
    elements: details.flatMap(detail => splitProse(detail).map(section => plainCardText(section.markdown!))),
  };
}

function renderTable(token: Tokens.Table): ChatPageCardSection[] | undefined {
  const headers = token.header.map(cell => cellText(cell.tokens));
  const lines = token.raw.trimEnd().split('\n');
  const rowLines = lines.slice(2);
  if (!headers.length || headers.length > 50 || !token.rows.length || token.rows.length !== rowLines.length ||
      token.header.some((cell, index) => !safeCell(cell.tokens) || !headers[index]!.trim() || units(headers[index]!) > 72) ||
      rowLines.some(line => !line.includes('|') || tableCells(line).length > headers.length) ||
      token.rows.some(row => row.some(cell => !safeCell(cell.tokens)))) return;

  const links = token.rows.map(row => row.map(rawLink));
  const domains = new Map<string, Set<string>>();
  const paths = new Map<string, Set<string>>();
  for (const link of links.flat()) {
    if (!link) continue;
    const addresses = domains.get(link.domain) ?? new Set<string>();
    addresses.add(link.href);
    domains.set(link.domain, addresses);
    const shortPath = shortenPath(link.path);
    const key = link.domain + shortPath;
    const matches = paths.get(key) ?? new Set<string>();
    matches.add(link.href);
    paths.set(key, matches);
  }
  const labels = token.rows.map((row, y) => row.map((cell, x) => {
    const link = links[y]?.[x];
    if (!link) return cellText(cell.tokens);
    if (domains.get(link.domain)!.size === 1) return link.domain;
    const path = shortenPath(link.path);
    return link.domain + ' ' + (paths.get(link.domain + path)!.size > 1 ? link.path : path);
  }));
  const stats = measureColumns(headers, labels, links);
  const rich = headers.map((_, x) => token.rows.some((row, y) => links[y]?.[x] || row[x]!.tokens.some(t => !['text', 'escape'].includes(t.type))));
  const columns = headers.map((header, index) => ({
    name: 'c' + index, display_name: header, data_type: rich[index] ? 'lark_md' : 'text',
    width: stats[index]!.width, horizontal_align: token.align[index] ?? (stats[index]!.numeric ? 'right' : 'left'),
    vertical_align: 'top',
  }));
  const sections: ChatPageCardSection[] = [];
  let rows: Row[] = [];
  let details: string[] = [];
  let sourceRows: string[] = [];
  let bytes = Buffer.byteLength(JSON.stringify(columns));
  const baseBytes = bytes;
  const draftHeader = lines.slice(0, 2).join('\n') + '\n';
  const flush = () => {
    if (!rows.length) return;
    const table = {
      tag: 'table', columns, rows, page_size: Math.min(10, rows.length), row_height: 'auto', row_max_height: '124px',
      freeze_first_column: columns.length > 4 && stats[0]?.numeric === true,
    };
    sections.push({
      table: true, markdown: draftHeader + sourceRows.join('\n') + '\n\n',
      elements: details.length ? [table, fullContentPanel(details)] : [table],
    });
    rows = [];
    details = [];
    sourceRows = [];
    bytes = baseBytes;
  };
  for (const [y, row] of token.rows.entries()) {
    const rowData: Row = {};
    const rowDetails: string[] = [];
    const oversize = Buffer.byteLength(rowLines[y]!) > 8_000 || row.some(cell => Array.from(cell.text).length > CELL_LIMIT);
    for (const [x, cell] of row.entries()) {
      const label = labels[y]![x]!;
      const link = links[y]?.[x];
      let display = rich[x] ? cell.text : label;
      if (link && Buffer.byteLength(link.href) <= CELL_LIMIT) {
        display = '[' + markdownLinkLabel(label) + '](' + link.href.replace(/[()]/g, '\\$&') + ')';
      } else if (oversize) {
        display = rich[x] ? markdownLinkLabel(compact(label, 72)) : compact(label, 72);
      }
      rowData[columns[x]!.name] = display;
      const width = stats[x]!.width;
      const phoneWidth = Number.parseInt(width, 10) * (width.endsWith('%') ? 3 : 1);
      const needsDetail = units(label) > Math.max(4, Math.floor((phoneWidth - 20) / 8)) * 2;
      if (needsDetail || (oversize && cell.text !== display) || (link && units(label) > 35)) {
        const value = link ? link.href : cellText(cell.tokens) + (rich[x] && cell.text !== label ? '\n' + cell.text : '');
        rowDetails.push('第 ' + (y + 1) + ' 行 · ' + headers[x] + '\n' + value);
      }
    }
    const sourceRow = oversize
      ? '| ' + labels[y]!.map(value => compact(value, 72).replace(/\|/g, '\\|')).join(' | ') + ' |'
      : rowLines[y]!;
    const rowBytes = Buffer.byteLength(JSON.stringify(rowData)) + Buffer.byteLength(JSON.stringify(rowDetails)) +
      Buffer.byteLength(JSON.stringify(sourceRow));
    if (rows.length && (oversize || bytes + rowBytes > TABLE_SECTION_BYTES || rows.length === 100 || details.length + rowDetails.length > 30)) flush();
    rows.push(rowData);
    sourceRows.push(sourceRow);
    if (!oversize) details.push(...rowDetails);
    bytes += rowBytes;
    if (oversize) {
      flush();
      const overflow = splitProse('第 ' + (y + 1) + ' 行完整内容\n\n' + rowDetails.join('\n\n') + '\n\n');
      overflow[0]!.startPage = true;
      sections.push(...overflow);
    }
  }
  flush();
  return sections;
}

function shortenPath(path: string): string {
  return path.length > 25 ? path.slice(0, 10) + '…' + path.slice(-14) : path;
}
