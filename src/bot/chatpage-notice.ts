import type { LarkChannel } from '@larksuite/channel';
import type { ChatPageNoticePart } from '../card/chatpage-markdown';

export function isCardContentRejected(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const result = error as { code?: unknown; response?: { data?: { code?: unknown } }; cause?: unknown };
  return result.code === 230099 || result.response?.data?.code === 230099 ||
    (!!result.cause && result.cause !== error && isCardContentRejected(result.cause));
}

export async function sendChatPageNotice(
  channel: LarkChannel, chatId: string, id: string, part: ChatPageNoticePart, retainPost: () => Promise<void>,
): Promise<string> {
  const send = async (msgType: 'interactive' | 'post', content: string): Promise<string> => {
    const response = await channel.rawClient.im?.v1?.message?.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: msgType, content, uuid: id },
    });
    if (response?.code) throw Object.assign(new Error('飞书拒绝了结果消息。'), { code: response.code });
    const messageId = response?.data?.message_id;
    if (!messageId) throw new Error('飞书未返回结果消息的回执。');
    return messageId;
  };
  if (part.card) {
    try {
      return await send('interactive', part.card);
    } catch (error) {
      if (!isCardContentRejected(error)) throw error;
      // Persist the chosen format before sending again. A lost post receipt must
      // retry the same message, even after restarting the Bridge.
      await retainPost();
    }
  }
  return send('post', JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: part.markdown }]] } }));
}
