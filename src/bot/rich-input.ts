import type { NormalizedMessage } from '@larksuite/channel';
import { createHash } from 'node:crypto';
import type { LocalAttachment } from '../media/cache';
import type { AgentTaskInput } from '../agent/types';

const taskTypes = new Set(['text', 'post', 'image', 'file', 'audio', 'media', 'video']);
const emotions: Record<string, string> = { SMILE: '🙂', LAUGH: '😄', THUMBSUP: '👍', OK: '👌', HEART: '❤️', DONE: '✅' };

export function isChatPageTask(message: Pick<NormalizedMessage, 'rawContentType' | 'resources'>): boolean {
  return taskTypes.has(message.rawContentType) &&
    (message.rawContentType === 'text' || message.rawContentType === 'post' || message.resources.length > 0);
}

export function isStandaloneCommand(message: Pick<NormalizedMessage, 'rawContentType' | 'resources' | 'replyToMessageId'>): boolean {
  return message.rawContentType === 'text' && !message.resources.length && !message.replyToMessageId;
}

export function richInputIssue(message:NormalizedMessage):string|undefined {
  if(message.rawContentType!=='post')return;
  const raw=message.raw as {message?:{content?:string}}|undefined;if(!raw?.message?.content)return;
  let body:unknown;try{body=JSON.parse(raw.message.content);}catch{return '富文本无法解析，请重新发送该消息。';}
  const keys=new Set(message.resources.map(resource=>resource.fileKey));let nodes=0,missing=false;
  const visit=(item:unknown)=>{if(++nodes>10000){missing=true;return;}if(Array.isArray(item)){for(const row of item)visit(row);}else if(item&&typeof item==='object'){
    const value=item as Record<string,unknown>;
    for(const field of ['image_key','file_key'])if(typeof value[field]==='string'&&!keys.has(value[field] as string))missing=true;
    for(const child of Object.values(value))if(child&&typeof child==='object')visit(child);
  }};
  visit(body);if(missing)return '富文本中的附件未能完整解析，请重新发送附件。';
}

/** The SDK handles ordinary post nodes. Recover native emotions and make unknown
 * nodes visible instead of silently dropping user input. Never parse task commands here. */
export function normalizeRichMessage(message: NormalizedMessage): NormalizedMessage {
  if (message.rawContentType !== 'post') return message;
  const raw = message.raw as { message?: { content?: string } } | undefined;
  if (!raw?.message?.content) return message;
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(raw.message.content); } catch { return { ...message, content: '[富文本无法解析，请重新发送该消息。]' }; }
  const body = Array.isArray(parsed.content) || Array.isArray(parsed.content_v2) ? parsed
    : Object.values(parsed).find(value => value && typeof value === 'object' &&
      (Array.isArray((value as Record<string, unknown>).content) || Array.isArray((value as Record<string, unknown>).content_v2))) as Record<string, unknown> | undefined;
  if (!body) return message;
  const rows = (body.content_v2 ?? body.content) as unknown[];
  let needsRecovery = false;
  const known = new Set(['text', 'a', 'at', 'img', 'media', 'code_block', 'hr', 'md']);
  const render = (value: unknown): string => {
    if (!value || typeof value !== 'object') { needsRecovery = true; return '[无法解析的富文本节点]'; }
    const node = value as Record<string, unknown>;
    const text = typeof node.text === 'string' ? node.text : '';
    const tag = String(node.tag ?? 'unknown');
    if (!known.has(tag)) needsRecovery = true;
    switch (tag) {
      case 'text': {
        let out = text;
        const style = Array.isArray(node.style) ? node.style : [];
        if (style.includes('code')) out = '`' + out + '`';
        if (style.includes('bold')) out = '**' + out + '**';
        if (style.includes('italic')) out = '*' + out + '*';
        if (style.includes('lineThrough')) out = '~~' + out + '~~';
        return out;
      }
      case 'md': return text;
      case 'a': return `[${text || String(node.href ?? '')}](${String(node.href ?? '')})`;
      case 'at': return '@' + String(node.user_name ?? node.user_id ?? '');
      case 'img': return `![image](${String(node.image_key ?? '')})`;
      case 'media': return `<file key="${String(node.file_key ?? '')}"/>`;
      case 'code_block': return '\n```' + String(node.language ?? '') + '\n' + text + '\n```\n';
      case 'hr': return '\n---\n';
      case 'emotion': {
        const type = String(node.emoji_type ?? node.type ?? 'unknown');
        return emotions[type.toUpperCase()] ?? `[表情:${type}]`;
      }
      default: return text + `[未识别的富文本节点:${tag}]`;
    }
  };
  const content = rows.map(row => Array.isArray(row) ? row.map(render).join('') : render(row)).join('\n');
  if (!needsRecovery) return message;
  // Top-level attachment zones are normalized by the SDK; keep their references.
  const suffix = message.resources.filter(resource => !content.includes(resource.fileKey))
    .map(resource => `<file key="${resource.fileKey}"/>`).join('\n');
  return { ...message, content: [typeof body.title === 'string' && body.title ? `**${body.title}**` : '', content, suffix].filter(Boolean).join('\n') };
}

export function taskInput(batch:NormalizedMessage[],files:LocalAttachment[]):AgentTaskInput|undefined {
  const accepted=files.filter(file=>file.decision==='accepted'&&file.kind!=='sticker');
  if(!accepted.length)return undefined;
  const attachments=accepted.map((file,index)=>({attachmentId:'a-'+createHash('sha256').update(JSON.stringify([file.sourceMessageId,file.sourceFileKey])).digest('hex').slice(0,32),
    path:file.absPath,name:file.originalName??`attachment-${index+1}.${file.absPath.split('.').at(-1)??'bin'}`,mimeType:file.mime,kind:file.kind as 'image'|'file'|'audio'|'video',sha256:file.hash,size:file.size,sourceMessageId:file.sourceMessageId}));
  const parts:AgentTaskInput['parts']=[];
  for(const message of batch) {
    let text=message.content;const used=new Set<string>();
    for(const file of accepted) {
      const ref=attachments[accepted.indexOf(file)]!;
      const key=file.sourceFileKey.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
      const replace=()=>{used.add(ref.attachmentId);return `\u0001${ref.attachmentId}\u0002`;};
      text=text.replace(new RegExp(`!?\\[[^\\]]*\\]\\(${key}\\)`,'g'),replace);
      text=text.replace(new RegExp(`<\\s*(?:file|image|img|audio|video|media)\\b[^>]*\\bkey\\s*=\\s*["']${key}["'][^>]*>`,'gi'),replace);
    }
    for(const segment of text.split(/(\u0001a-[a-f0-9]+\u0002)/g))if(segment) {
      if(segment.startsWith('\u0001'))parts.push({type:'attachment',attachmentId:segment.slice(1,-1)});
      else parts.push({type:'text',text:segment});
    }
    for(const file of accepted)if(file.sourceMessageId===message.messageId) {
      const ref=attachments[accepted.indexOf(file)]!;if(!used.has(ref.attachmentId))parts.push({type:'attachment',attachmentId:ref.attachmentId});
    }
    parts.push({type:'text',text:'\n\n'});
  }
  for(const ref of attachments)if(!parts.some(part=>part.type==='attachment'&&part.attachmentId===ref.attachmentId))parts.push({type:'attachment',attachmentId:ref.attachmentId});
  return {parts,attachments:[...new Map(attachments.map(ref=>[ref.attachmentId,ref])).values()]};
}

export function taskText(input:AgentTaskInput):string {
  return input.parts.map(part=>part.type==='text'?part.text:`[附件 ${part.attachmentId}: ${input.attachments.find(ref=>ref.attachmentId===part.attachmentId)?.name??''}]`).join('').trim()||'请处理所附文件。';
}
