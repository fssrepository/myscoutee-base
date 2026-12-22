import { Pipe } from '@angular/core';
import type { AppMenuItem, AppMenuModel, AppMenuPalette } from '@fssrepository/myscoutee-components';
import type { ChatMessageDto } from '../../../core/contracts/chat/chat.interface';

export interface ChatMessageMenuContext {
  menu: 'message-action';
  message: ChatMessageDto;
  action: 'reply' | 'edit' | 'unsend' | 'pin' | 'resend';
}

/** Conversation actions; product-specific actions are appended by their owning screen. */
export class ChatMessageMenuConverter {
  static readonly emojiCategories = [
    {
      key: 'smileys',
      label: "ui.smileys.people",
      icon: 'sentiment_satisfied',
      emojis: [
        '😀', '😃', '😄', '😁', '😆', '🥹', '😂', '🤣', '🥲', '😊', '☺️', '😉',
        '😍', '🥰', '😘', '😗', '😋', '😛', '😝', '🤪', '🤨', '🧐', '😎', '🥳',
        '😟', '😢', '😭', '😤', '😡', '🤯', '👍', '👎', '👏', '🙌', '🙏', '💪'
      ]
    },
    { key: 'animals', label: "ui.animals.nature", icon: 'pets', emojis: ['🐶', '🐱', '🐭', '🐹', '🐰', '🦊', '🐻', '🐼', '🐨', '🐯', '🦁', '🐮', '🐸', '🐵', '🌲', '🌵', '🌻', '🌙'] },
    { key: 'food', label: "ui.food.drink", icon: 'restaurant', emojis: ['🍏', '🍎', '🍌', '🍓', '🍇', '🍉', '🍕', '🍔', '🍟', '🌮', '🍜', '🍣', '🍰', '☕', '🍺', '🍷', '🥂', '🍽️'] },
    { key: 'activity', label: "activities", icon: 'sports_soccer', emojis: ['⚽', '🏀', '🏈', '🎾', '🏐', '🎱', '🏓', '🎯', '🎮', '🎲', '🎸', '🎤', '🎬', '🎨', '🏆', '🎉', '✨', '🔥'] },
    { key: 'travel', label: "ui.travel.places", icon: 'directions_car', emojis: ['🚗', '🚕', '🚌', '🚎', '🏎️', '🚓', '🚑', '🚲', '✈️', '🚆', '🚢', '🏠', '🏙️', '⛰️', '🏖️', '🌍', '🧭', '📍'] },
    { key: 'objects', label: 'Objects', icon: 'lightbulb', emojis: ['💡', '📱', '💻', '⌚', '📷', '🎁', '🔑', '🔒', '📌', '📎', '✏️', '📅', '💬', '🔔', '❤️', '🧡', '💙', '💜'] },
    { key: 'symbols', label: 'Symbols', icon: 'shuffle', emojis: ['✅', '☑️', '❌', '⚠️', '❗', '❓', '➕', '➖', '➡️', '⬅️', '🔄', '🔁', '💯', '🔴', '🟢', '🔵', '⭐', '📌'] },
    { key: 'flags', label: 'Flags', icon: 'flag', emojis: ['🏳️', '🏴', '🏁', '🚩', '🇺🇸', '🇨🇦', '🇬🇧', '🇮🇪', '🇩🇪', '🇫🇷', '🇪🇸', '🇮🇹', '🇭🇺', '🇸🇰', '🇨🇿', '🇵🇱', '🇺🇦', '🇪🇺'] }
  ];

  static emojiMenu<C extends { emoji: string }>(
    action: (emoji: string) => Pick<AppMenuItem<string, C>, 'context' | 'ariaLabel' | 'closeOnSelect'>,
    presentation: Readonly<Record<string, { label?: string; palette?: AppMenuPalette }>> = {}
  ): AppMenuModel<`emoji:${string}`, C> {
    return {
      layout: 'tabs',
      density: 'compact',
      groups: this.emojiCategories.map(category => {
        const { label = category.label, palette } = presentation[category.key] ?? {};
        return {
          id: category.key, label, icon: category.icon, palette,
          items: category.emojis.map(emoji => ({
            id: `emoji:${emoji}` as const, label: emoji, detail: label, icon: emoji,
            iconKind: 'text' as const, layout: 'icon' as const, value: emoji, ...action(emoji)
          }))
        };
      })
    };
  }

  static items(message: ChatMessageDto): AppMenuItem<string, ChatMessageMenuContext>[] {
    const items: AppMenuItem<string, ChatMessageMenuContext>[] = [];
    items.push({
      id: `chat-message-reply-${message.id}`,
      label: "chat.reply.action",
      icon: 'reply',
      context: { menu: 'message-action', message, action: 'reply' }
    });
    if (message.mine && !message.deletedAtIso) {
      items.push({
        id: `chat-message-edit-${message.id}`,
        label: "edit",
        icon: 'edit',
        palette: 'blue',
        surface: 'tinted',
        context: { menu: 'message-action', message, action: 'edit' }
      });
      items.push({
        id: `chat-message-unsend-${message.id}`,
        label: 'Unsend',
        icon: 'delete',
        palette: 'danger',
        surface: 'tinted',
        context: { menu: 'message-action', message, action: 'unsend' }
      });
    }
    items.push({
      id: `chat-message-pin-${message.id}`,
      label: message.pinnedAtIso ? 'Unpin' : 'Pin',
      icon: 'push_pin',
      palette: message.pinnedAtIso ? 'muted' : 'amber',
      surface: 'tinted',
      context: { menu: 'message-action', message, action: 'pin' }
    });
    if (message.mine && message.deliveryState === 'timed-out') {
      items.push({
        id: `chat-message-resend-${message.id}`,
        label: 'Resend',
        icon: 'send',
        palette: 'blue',
        surface: 'tinted',
        context: { menu: 'message-action', message, action: 'resend' }
      });
    }
    return items;
  }
}

@Pipe({ name: 'chatReactionSummary', standalone: true })
export class ChatReactionSummaryPipe {
  transform(reactions: ChatMessageDto['reactions']): Array<{ emoji: string; count: number }> {
    const counts = new Map<string, number>();
    for (const { emoji } of reactions ?? []) {
      counts.set(emoji, (counts.get(emoji) ?? 0) + 1);
    }
    return Array.from(counts, ([emoji, count]) => ({ emoji, count }));
  }
}
