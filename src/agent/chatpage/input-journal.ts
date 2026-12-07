import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from '../../platform/atomic-write';
import type { AgentTaskInput } from '../types';

type Phase='queued'|'preparing'|'uploading'|'submitting'|'accepted'|'failed'|'cancelled';
export interface InputPreparationRecord {
  version:1;phase:Phase;updatedAt:number;requestId:string;
  source:NonNullable<AgentTaskInput['recovery']>;
  target?:{clientId:string;browserInstanceId:string};
  files?:Array<{attachmentId:string;sha256:string;size:number;name:string}>;
  taskId?:string;
}
const recordName=(id:string)=>'intake-'+createHash('sha256').update(id).digest('hex')+'.json';
/** Private recovery evidence, never a task replay log. Only pre-submit phases
 * can be recovered; the submitting marker is persisted before the gateway call. */
export class InputPreparationJournal {
  private writes:Promise<unknown>=Promise.resolve();
  constructor(private readonly root:string){}
  private serial<T>(work:()=>Promise<T>):Promise<T>{const next=this.writes.catch(()=>{}).then(work);this.writes=next;return next;}
  async load():Promise<InputPreparationRecord[]> {
    await mkdir(this.root,{recursive:true,mode:0o700});const out:InputPreparationRecord[]=[];
    for(const name of await readdir(this.root))if(/^intake-[a-f0-9]{64}\.json$/.test(name)) {
      const text=await readFile(join(this.root,name),'utf8');if(text.length>1024*1024)throw new Error('附件准备记录超出预算。');
      const record=JSON.parse(text) as InputPreparationRecord;
      if(record.version!==1||!Array.isArray(record.source?.messages))throw new Error('附件准备记录损坏，请核对本机状态。');
      if(Date.now()-record.updatedAt>86400000&&['accepted','failed','cancelled'].includes(record.phase))await rm(join(this.root,name),{force:true});else out.push(record);
    }
    return out;
  }
  queue(source:NonNullable<AgentTaskInput['recovery']>,target?:InputPreparationRecord['target']):Promise<void>{
    return this.serial(async()=>{
      const rows=await this.load();
      const requestId=source.messages[0]?.messageId;if(!requestId)throw new Error('附件缺少来源消息。');
      if(rows.some(row=>row.source.messages.some(message=>message.messageId===requestId)))return;
      // Terminal preparation records are diagnostic only; the continuation
      // receipt is authoritative after acceptance. Never evict unknown submits.
      while(rows.length>=128) {
        const index=rows.findIndex(row=>['accepted','failed','cancelled'].includes(row.phase));
        if(index<0)throw new Error('附件准备记录已满，请先核对未确认的任务。');
        const [old]=rows.splice(index,1);for(const message of old!.source.messages)await rm(join(this.root,recordName(message.messageId)),{force:true});
      }
      await this.write({version:1,phase:'queued',updatedAt:Date.now(),requestId,source,target});
    });
  }
  update(source:NonNullable<AgentTaskInput['recovery']>,phase:Phase,extra:Partial<InputPreparationRecord>={}):Promise<void>{
    return this.serial(async()=>{
      let prior:Partial<InputPreparationRecord>={};try{prior=JSON.parse(await readFile(join(this.root,recordName(source.messages[0]!.messageId)),'utf8'));}catch{}
      await this.write({...prior,version:1,phase,updatedAt:Date.now(),requestId:source.messages[0]!.messageId,source,...extra});
    });
  }
  private async write(record:InputPreparationRecord):Promise<void>{
    const content=JSON.stringify(record);if(content.length>1024*1024)throw new Error('附件准备记录超出预算。');
    for(const message of record.source.messages)await writeFileAtomic(join(this.root,recordName(message.messageId)),content);
  }
}
