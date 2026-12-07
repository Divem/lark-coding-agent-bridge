import { describe,it,expect } from 'vitest';
import { normalize, type NormalizedMessage } from '@larksuite/channel';
import { normalizeRichMessage,isStandaloneCommand,taskInput,taskText } from '../../../src/bot/rich-input.js';
import { fetchOwnerQuotedInput } from '../../../src/bot/quote.js';

describe('rich task input',()=>{
  it('loads quoted originals only from the same sender and direct chat',async()=>{
    const message={messageId:'reply',replyToMessageId:'original',senderId:'owner',chatId:'chat'} as NormalizedMessage;
    const original={message_id:'original',chat_id:'chat',sender:{id:'owner',sender_type:'user'},msg_type:'image',body:{content:JSON.stringify({image_key:'private-key'})}};
    const channel={botIdentity:{openId:'bot',name:'Bot'},fetchRawMessage:async()=>[original]} as never;
    expect((await fetchOwnerQuotedInput(channel,message))?.resources[0]?.fileKey).toBe('private-key');
    original.sender.id='another-user';await expect(fetchOwnerQuotedInput(channel,message)).rejects.toThrow('not owned');
    original.sender.id='owner';original.chat_id='another-chat';await expect(fetchOwnerQuotedInput(channel,message)).rejects.toThrow('not owned');
  });
  it('preserves native emotions at their original position',async()=>{
    const raw={sender:{sender_id:{open_id:'owner'},sender_type:'user'},message:{message_id:'om_rich',chat_id:'chat',chat_type:'p2p',message_type:'post',content:JSON.stringify({zh_cn:{title:'Title',content:[[{tag:'text',text:'before '},{tag:'emotion',emoji_type:'SMILE'},{tag:'text',text:' after 🧩'}]]}})}};
    const message=await normalize(raw as never,{botIdentity:{openId:'bot',name:'Bot'},includeRaw:true});
    expect(normalizeRichMessage(message).content).toBe('**Title**\nbefore 🙂 after 🧩');
    expect(isStandaloneCommand(message)).toBe(false);
  });
  it('retains image positions and removes private Feishu keys from the prompt',()=>{
    const message={messageId:'one',content:'first ![image](private_one) then ![image](private_two)',resources:[]} as unknown as NormalizedMessage;
    const files=['private_one','private_two'].map((key,index)=>({sourceMessageId:'one',sourceFileKey:key,absPath:'/media/'+index+'.png',path:'/media/'+index+'.png',kind:'image' as const,mime:'image/png',size:1,hash:String(index).repeat(64),decision:'accepted' as const,requiredness:'required' as const,source:'lark' as const}));
    const input=taskInput([message],files)!;
    expect(input.parts.map(part=>part.type)).toEqual(['text','attachment','text','attachment','text']);
    expect(taskText(input)).not.toContain('private_');expect(input.attachments).toHaveLength(2);
  });
});
