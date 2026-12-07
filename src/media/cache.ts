import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { LarkChannel, ResourceDescriptor } from '@larksuite/channel';
import { paths } from '../config/paths';
import { log } from '../core/logger';
import { downloadBounded } from './bounded-download';
import { writeFileAtomic } from '../platform/atomic-write';
import {
  normalizeAttachments,
  safeExtensionForMime,
  type AttachmentCandidate,
  type AttachmentKind,
  type AttachmentPolicyOptions,
  type NormalizedAttachment,
} from './attachment';

export type LocalAttachment = NormalizedAttachment;

export interface MediaResolveOptions extends Partial<AttachmentPolicyOptions> {
  cacheMaxBytes?: number;
  signal?: AbortSignal;
}

export interface ResourceRequest {
  messageId: string;
  resource: ResourceDescriptor;
}

export class MediaCache {
  private readonly channel: LarkChannel;
  private readonly rootDir: string;

  constructor(channel: LarkChannel, rootDir: string = paths.mediaDir) {
    this.channel = channel;
    this.rootDir = rootDir;
  }
  get directory():string{return this.rootDir;}

  async resolve(
    items: ResourceRequest[],
    options: MediaResolveOptions = {},
  ): Promise<LocalAttachment[]> {
    if (items.length === 0) return [];
    await mkdir(this.rootDir, { recursive: true });

    const candidates: AttachmentCandidate[] = [];
    let bytes=0;
    for (const item of items) {
      try {
        options.signal?.throwIfAborted();
        if(candidates.length >= (options.maxCount??10))throw new Error('附件数量超过上限。');
        const file = await this.resolveOne(item,Math.min(options.maxFileBytes??25*1024*1024,(options.maxBytes??100*1024*1024)-bytes,item.resource.type==='image'?(options.imageMaxBytes??25*1024*1024):Infinity),options.signal);
        if (file) {candidates.push(file);bytes+=file.size;}
      } catch (err) {
        if(options.signal?.aborted)throw err;
        log.warn('media','download-failed',{messageId:item.messageId});
        candidates.push({absPath:'',kind:item.resource.type,size:0,mime:'application/octet-stream',hash:'',source:'lark',sourceMessageId:item.messageId,sourceFileKey:item.resource.fileKey,originalName:item.resource.fileName,failure:err instanceof Error?err.message:'附件下载失败。'});
      }
    }
    const normalized = normalizeAttachments(candidates, options);
    await removeRejectedResolvedFiles(normalized,await pinnedFiles(this.rootDir));
    if (typeof options.cacheMaxBytes === 'number') {
      try {await enforceCacheMaxBytes(
        this.rootDir,
        options.cacheMaxBytes,
        new Set(
          normalized
            .filter((attachment) => attachment.decision === 'accepted')
            .map((attachment) => attachment.absPath),
        ),
      );} catch(error) {
        const pins=await pinnedFiles(this.rootDir);
        await Promise.all(normalized.filter(item=>item.absPath&&!pins.has(item.absPath)).map(item=>rm(item.absPath,{force:true})));
        throw error;
      }
    }
    if(options.required)for(const file of normalized)if(file.decision==='accepted')await this.retain(file);
    return normalized;
  }

  private async resolveOne(item: ResourceRequest,maxBytes:number,signal?:AbortSignal): Promise<AttachmentCandidate | null> {
    const { messageId, resource: r } = item;
    if (r.type === 'sticker') {
      log.info('media', 'skip', { reason: 'sticker', fileKey: r.fileKey });
      return null;
    }
    let kind: AttachmentKind = r.type;
    const tmpPath = join(
      this.rootDir,
      `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );

    // Enforce the byte limit while streaming the authenticated message resource.
    const contentType = await downloadBounded(this.channel,
      messageId,
      r.fileKey,
      r.type === 'image' ? 'image' : 'file',
      tmpPath,
      maxBytes,
      signal,
    );

    const tmpStat = await stat(tmpPath);
    const hash = await hashFile(tmpPath);
    const inferred=inferMime(r.fileName);
    const mime = !contentType||contentType==='application/octet-stream' ? inferred??defaultMime(kind) : contentType;
    if(kind==='file'&&mime.startsWith('video/'))kind='video';
    if(kind==='file'&&mime.startsWith('audio/'))kind='audio';
    if(kind==='file'&&mime.startsWith('image/'))kind='image';
    const ext = safeExtensionForMime(mime);
    const absPath = join(this.rootDir, `${hash}.${ext}`);
    try {
      await stat(absPath);
      await rm(tmpPath, { force: true });
      log.info('media', 'cache-hit', { path: absPath });
    } catch {
      await rename(tmpPath, absPath);
    }
    const candidate: AttachmentCandidate = {
      absPath,
      kind,
      size: tmpStat.size,
      mime,
      hash,
      source: 'lark',
      sourceMessageId: messageId,
      sourceFileKey: r.fileKey,
      ...(r.fileName ? { originalName: r.fileName } : {}),
    };
    log.info('media', 'downloaded', {
      path: candidate.absPath,
      size: candidate.size,
    });
    return candidate;
  }

  private async retain(attachment:AttachmentCandidate):Promise<void> {
    const file=join(this.rootDir,`pin-${createHash('sha256').update(attachment.sourceMessageId).digest('hex')}.json`);
    let paths:string[]=[];try{paths=JSON.parse(await readFile(file,'utf8'));}catch{}
    await writeFileAtomic(file,JSON.stringify([...new Set([...paths,attachment.absPath])]));
  }

  async releaseMessages(messageIds:string[]):Promise<void> {
    for(const id of messageIds)await rm(join(this.rootDir,`pin-${createHash('sha256').update(id).digest('hex')}.json`),{force:true});
  }
}

/** Delete files under the media cache whose mtime is older than maxAgeMs. */
export async function gcMediaCache(
  maxAgeMs: number,
  root: string = paths.mediaDir,
): Promise<void> {
  try {
    await stat(root);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  const pins=await pinnedFiles(root);
  let removed = 0;
  const files = await listFiles(root);
  for (const p of files) {
    try {
      const st = await stat(p);
      if (st.isFile() && st.mtimeMs < cutoff && !pins.has(p) && !p.endsWith('.json')) {
        await rm(p);
        removed++;
      }
    } catch {
      /* skip */
    }
  }
  if (removed > 0) log.info('media', 'gc', { removed });
}

function defaultMime(kind: AttachmentKind): string {
  switch (kind) {
    case 'image':
      return 'image/png';
    case 'audio':
      return 'audio/ogg';
    case 'video':
      return 'video/mp4';
    default:
      return 'application/octet-stream';
  }
}

async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...await listFiles(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

async function enforceCacheMaxBytes(
  root: string,
  maxBytes: number,
  protectedPaths: ReadonlySet<string>,
): Promise<void> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return;
  const pins=await pinnedFiles(root);
  const files = await Promise.all(
    (await listFiles(root)).map(async (path) => {
      const fileStat = await stat(path);
      return { path, size: fileStat.size, mtimeMs: fileStat.mtimeMs };
    }),
  );
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files
    .filter((item) => !protectedPaths.has(item.path)&&!pins.has(item.path)&&!item.path.endsWith('.json'))
    .sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= maxBytes) break;
    await rm(file.path, { force: true });
    total -= file.size;
  }
  if(total>maxBytes)throw new Error('附件缓存空间不足；在途文件已保留，请稍后重试。');
}

async function removeRejectedResolvedFiles(attachments: readonly NormalizedAttachment[],pins:ReadonlySet<string>): Promise<void> {
  await Promise.all(
    attachments
      .filter((attachment) => attachment.absPath && !pins.has(attachment.absPath) && attachment.decision !== 'accepted')
      .map((attachment) => rm(attachment.absPath, { force: true })),
  );
}

function inferMime(name?:string):string|undefined {
  const types:Record<string,string>={'.mp4':'video/mp4','.mov':'video/quicktime','.webm':'video/webm','.mp3':'audio/mpeg','.m4a':'audio/mp4','.wav':'audio/wav','.ogg':'audio/ogg','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.pdf':'application/pdf','.txt':'text/plain','.md':'text/markdown','.csv':'text/csv','.json':'application/json','.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document','.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','.pptx':'application/vnd.openxmlformats-officedocument.presentationml.presentation'};
  return name?types[extname(name).toLowerCase()]:undefined;
}

async function pinnedFiles(root:string):Promise<Set<string>> {
  const pins=new Set<string>();
  for(const name of await readdir(root))if(/^pin-[a-f0-9]{64}\.json$/.test(name)) {
    const paths:unknown=JSON.parse(await readFile(join(root,name),'utf8'));
    if(!Array.isArray(paths)||paths.some(path=>typeof path!=='string'))throw new Error('附件缓存引用记录损坏，暂不清理。');
    for(const path of paths)pins.add(path);
  }
  return pins;
}
