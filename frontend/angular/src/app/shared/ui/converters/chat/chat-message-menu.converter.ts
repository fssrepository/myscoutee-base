import { Pipe, type PipeTransform } from '@angular/core';
import type { ChatMessageDto } from '@common/app/shared/core/contracts/chat/chat.interface';
import { summarizeReactions } from '@common/app/shared/ui/converters/chat/chat-message-menu';

export { ChatMessageMenuConverter, type ChatMessageMenuContext } from '@common/app/shared/ui/converters/chat/chat-message-menu';

@Pipe({ name: 'chatReactionSummary', standalone: true })
export class ChatReactionSummaryPipe implements PipeTransform {
  transform(reactions: ChatMessageDto['reactions']) {
    return summarizeReactions(reactions);
  }
}
