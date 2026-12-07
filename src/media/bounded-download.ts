import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { LarkChannel } from '@larksuite/channel';

/** The SDK convenience download only checks size after completion. Bound the real
 * messageResource response stream before it reaches disk instead. */
export async function downloadBounded(channel:LarkChannel,messageId:string,fileKey:string,type:'image'|'file',path:string,maxBytes:number,signal?:AbortSignal):Promise<string|undefined> {
  const deadline=AbortSignal.timeout(120_000);
  signal=signal?AbortSignal.any([signal,deadline]):deadline;
  signal.throwIfAborted();
  const incoming=channel.rawClient.im.v1.messageResource.get({path:{message_id:messageId,file_key:fileKey},params:{type}});
  const response=await new Promise<unknown>((resolve,reject)=>{
    const aborted=()=>reject(signal!.reason);
    signal!.addEventListener('abort',aborted,{once:true});
    incoming.then(value=>{
      if(signal!.aborted) {
        // The SDK cannot cancel the header request; discard a late stream without
        // writing bytes or delaying the user's stop acknowledgement.
        try{(value as unknown as {getReadableStream?:()=>Readable}).getReadableStream?.().destroy();}catch{}
      }else resolve(value);
    },reject).finally(()=>signal!.removeEventListener('abort',aborted));
  });
  const raw=response as {headers?:Record<string,string>;getReadableStream?:()=>Readable;data?:Buffer|Uint8Array};
  const stream=raw?.getReadableStream?.() ?? (Buffer.isBuffer(response)||response instanceof Uint8Array?Readable.from([response]):raw?.data?Readable.from([raw.data]):undefined);
  if(!stream)throw new Error('附件下载返回了无法读取的数据。');
  let count=0;
  const limiter=new Transform({transform(chunk:Buffer,_encoding,done){count+=chunk.length;done(count>maxBytes?new Error(`附件超过大小上限（${Math.floor(maxBytes/1024/1024)} MiB）。`):null,chunk);}});
  try {await pipeline(stream,limiter,createWriteStream(path,{flags:'wx',mode:0o600}),{signal});}
  catch(error){stream.destroy();await rm(path,{force:true}).catch(()=>{});throw error;}
  return (raw?.headers?.['content-type']??raw?.headers?.['Content-Type'])?.split(';')[0]?.trim().toLowerCase();
}
