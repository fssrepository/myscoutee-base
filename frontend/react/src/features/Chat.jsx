import { listDayLabel } from '@shared/ui/converters/list-day-label';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppMenu, AppMenuTrigger, Popup, SmartList, SingleRow } from '@fssrepository/myscoutee-components';
import { Avatar } from '../Avatar.jsx';
import { AppUtils } from '@shared/core/base/app-utils';
import { ActivityChatSingleRowConverter } from '@shared/ui/converters/chat/activity-chat-single-row.converter';
import { ChatMessageMenuConverter, summarizeReactions } from '@shared/ui/converters/chat/chat-message-menu';
import { useSignal } from '../runtime/reactive.js';
import { useConversation } from './conversation';

const threadConfig = {
  pageSize: 10, initialPageSize: 15, preloadOffsetPx: 48, mobilePageSizeCap: null,
  showStickyHeader: false, showFirstGroupMarker: true,
  groupBy: message => listDayLabel(message.sentAtIso),
  listLayout: 'thread', listFlow: 'reverse', loadTriggerEdge: 'end', mergeStrategy: 'append',
  initialScrollAnchor: 'start', defaultDirection: 'desc',
  sortable: { sortKey: message => [-Date.parse(message.sentAtIso), message.id] },
  trackBy: (_index, message) => message.id, emptyLabel: 'chat.messages.empty',
  headerProgress: { enabled: true, tone: 'chat' }
};

const channelConfig = {
  pageSize: 10, initialPageSize: 20, defaultView: 'day', listLayout: 'card-grid',
  desktopColumns: 1, mobileColumns: 1, scrollPaddingTop: '2.6rem',
  trackBy: (_index, chat) => chat.id, groupBy: chat => listDayLabel(chat.dateIso),
  showGroupMarker: ({ groupIndex }) => groupIndex > 0, emptyLabel: 'chat.empty',
  headerProgress: { enabled: true }
};

const membersConfig = {
  pageSize: 20, showStickyHeader: false, headerProgress: { enabled: false }, trackBy: (_index, item) => item.id
};
const pinsConfig = { ...membersConfig, emptyLabel: 'chat.pins.empty' };

export function Chat(props) {
  return <Channels {...props} key={props.user.id} />;
}

function Channels({ services, t, user, params }) {
  const { chats, profiles } = services;
  const [selected, setSelected] = useState(null);
  const online = useSignal(services.runtime.isDataSourceAvailable);
  const [error, setError] = useState(false);
  const channels = useRef(null);
  const people = useSignal(profiles.userProfilesByUserId);
  const requested = params?.chatId?.trim();
  const [opening, setOpening] = useState(!!requested);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setSelected(null);
    setError(false);
    if (!requested) { setOpening(false); return; }
    let cancelled = false;
    setOpening(true);
    void chats.queryChatById(requested).then(chat => {
      if (cancelled) return;
      if (chat) setSelected(chat);
      else setError(true);
    }).catch(() => { if (!cancelled) setError(true); })
      .finally(() => { if (!cancelled) setOpening(false); });
    return () => { cancelled = true; };
  }, [chats, requested, attempt]);

  const loadPage = useCallback((query, context) =>
    chats.queryActivitiesChatPage(user.id, query, context?.signal), [chats, user.id]);
  const config = useMemo(() => ({
    ...channelConfig, pollIntervalMs: selected ? 0 : 30000,
    headerProgress: { ...channelConfig.headerProgress, state: online ? 'active' : 'inactive' }
  }), [selected, online]);
  return <>
    <div className="chat-channels" data-guide-surface="chat" inert={!!selected}>
      {error && <div className="row">
        <p className="error" role="alert">{t('chat.unavailable')}</p>
        <button onClick={() => setAttempt(count => count + 1)}>{t('try.again')}</button>
      </div>}
      {opening && <p role="status">{t('loading.chats')}</p>}
      <div className="chat-list" data-guide-field="chat-list" inert={opening}>
        <SmartList ref={channels} config={config} loadPage={loadPage} renderItem={chat =>
          <SingleRow card={ActivityChatSingleRowConverter.convert(chat, {
            activeUser: user, resolveUserById: id => people[id.trim()]
          })} onSelect={() => setSelected(chat)} />} />
      </div>
    </div>
    {selected && <Thread key={selected.id} chat={selected} userId={user.id} services={services} channels={channels}
      t={t} online={online} close={() => setSelected(null)} />}
  </>;
}

const quickReactions = ['❤️', '😆', '😮', '😢', '😡', '👍'];

const emojiMenu = ChatMessageMenuConverter.emojiMenu(emoji => ({ context: { emoji } }));
const emojiTrigger = {
  icon: 'add', closeIcon: 'close', hideLabel: true, layout: 'icon', palette: 'blue', ariaLabel: 'chat.emoji.search'
};
const actionTrigger = { ...emojiTrigger, icon: 'more_vert', ariaLabel: 'chat.message.actions.aria' };

function Reactions({ choose, disabled }) {
  return <div className="message-reactions">
    {quickReactions.map(emoji => <button key={emoji} disabled={disabled} onClick={() => choose(emoji)}>{emoji}</button>)}
    <AppMenu kind="select" trigger={emojiTrigger} model={emojiMenu} disabled={disabled} filterable
      onItemSelect={({ context }) => choose(context.emoji)} />
  </div>;
}

function Message({ message, t, selected, toggle, choose, jump, busy, showDetails }) {
  const [reactions, setReactions] = useState(false);
  const deleted = !!message.deletedAtIso;
  const avatar = message.senderAvatar;
  return <article className={'message' + (message.mine ? ' mine' : '')} data-chat-message-id={message.id}
    data-delivery-state={message.deliveryState} data-guide-field="chat-message-actions">
    {!deleted && message.replyTo && <button className="message-reply" aria-label={t('chat.reply.open.aria')}
      onClick={() => jump(message.replyTo.id)}>{message.replyTo.sender === 'yourself' ? t('yourself') : message.replyTo.sender} · {message.replyTo.text}</button>}
    <button className="message-bubble" aria-expanded={selected} disabled={deleted} aria-label={t('chat.message.actions.aria')}
      onClick={() => { toggle(); setReactions(false); }}>
      {deleted ? t('chat.message.deleted') : <>
        <span className="row">
          <Avatar avatar={avatar} />
          <strong>{message.sender}</strong>
          <time dateTime={message.sentAtIso}>{message.time}</time>
          {message.pinnedAtIso && <span aria-label={t('chat.pin.message.aria')}>📌</span>}
        </span>
        <span className="message-text">{message.text}</span>
        {message.editedAtIso && <small>{t('chat.edited')}</small>}
      </>}
    </button>
    {!deleted && !!message.readBy.length && <small className="message-readers" aria-label={t('chat.read')}>
      {message.readBy.map(reader => <Avatar key={reader.id} avatar={reader} />)}
    </small>}
    {!deleted && !!message.reactions?.length &&
      <button aria-label={t('chat.reactions.title')} onClick={showDetails}>{summarizeReactions(message.reactions)
        .map(row => <span key={row.emoji}>{row.emoji} {row.count} </span>)}</button>}
    {!deleted && selected && <>
      <div className="row">
        <button disabled={busy} onClick={() => choose('reply')}>{t('chat.reply.action')}</button>
        <button aria-pressed={reactions} disabled={busy} onClick={() => setReactions(!reactions)}>{t('chat.reaction.action')}</button>
        <AppMenuTrigger id={'chat-message-action:' + message.id} trigger={actionTrigger} disabled={busy}
          items={ChatMessageMenuConverter.items(message).map(item =>
            item.context.action === 'resend' ? { ...item, label: 'try.again' } : item)}
          onItemSelect={({ context }) => choose(context.action)} />
      </div>
      {reactions && <Reactions disabled={busy} choose={emoji => choose('react', emoji)} />}
    </>}
  </article>;
}

function Thread({ services, userId, chat, channels, t, close, online }) {
  const thread = useRef(null);
  const container = useRef(null);
  const composer = useRef(null);
  const { calls } = services;
  const available = useSignal(calls.available);
  const [section, setSection] = useState('');
  const [selected, setSelected] = useState(null);
  const [reply, setReply] = useState(null);
  const [edit, setEdit] = useState(null);
  const [draft, setDraft] = useState('');
  const { query, loadPage, visibleMessages, busy, error, typing, connected, sendTyping, send, mutate } =
    useConversation({ services, userId, chat, channels, thread });
  const suggestions = useMemo(() =>
    AppUtils.asciiEmojiSuggestionsForToken(AppUtils.trailingAsciiEmojiToken(draft), 6), [draft]);
  const config = useMemo(() => ({
    ...threadConfig, headerProgress: { ...threadConfig.headerProgress, state: online ? 'active' : 'inactive' }
  }), [online]);
  const [items, setItems] = useState([]);
  const [detailsId, setDetailsId] = useState(null);
  const details = items.find(item => item.id === detailsId && !item.deletedAtIso);
  const pins = useMemo(() => items.filter(item => item.pinnedAtIso && !item.deletedAtIso)
    .sort((a, b) => Date.parse(b.pinnedAtIso) - Date.parse(a.pinnedAtIso)), [items]);

  function jump(id) {
    setSection('');
    const element = container.current.querySelector('[data-chat-message-id="' + CSS.escape(id) + '"]');
    element?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    element?.querySelector('.message-bubble')?.focus();
  }

  function choose(messageId, action, emoji) {
    // A live edit or deletion may already be in the list before React repaints its menu.
    const message = thread.current.itemsSnapshot().find(item => item.id === messageId);
    if (!message || message.deletedAtIso) return;
    setSelected(null);
    if (action === 'reply') {
      setEdit(null);
      setReply({ id: message.id, sender: message.mine ? 'yourself' : message.sender, text: message.text });
      composer.current?.focus();
    } else if (action === 'edit' && message.mine) {
      setReply(null);
      setEdit(message);
      setDraft(message.text);
      composer.current?.focus();
    } else void mutate(message, action, emoji);
  }

  function change(text) { setDraft(text); sendTyping(text); }

  async function submit(event) {
    event.preventDefault();
    if (await send(draft, edit, reply)) {
      setReply(null);
      setEdit(null);
      setDraft('');
    }
  }

  const model = {
    title: chat.title, translateTitle: false, size: 'wide', height: 'full', bodyLayout: 'fill',
    headerTone: 'accent', closeAriaLabel: 'chat.popup.close.aria', backdropTone: 'dim',
    toolbarControls: [
      { id: 'chat-call', align: 'end', icon: available ? 'call' : 'phone_disabled', palette: available ? 'green' : 'danger',
        ariaLabel: 'chat.call.open', disabled: !available || !calls.supported() },
      { kind: 'menu', id: 'chat-header-actions', align: 'end', menuKind: 'inline', items: [
        { id: 'members', guideId: 'chat-header-members', layout: 'image-stack', palette: 'blue', ariaLabel: 'members', imageStackMaxVisible: 4,
          imageStack: chat.members?.map(member => ({
            id: member.id, imageUrl: member.imageUrl, imageAlt: member.name ?? member.initials, imageFallback: member.initials
          })), icon: 'groups' },
        { id: 'pins', guideId: 'chat-header-pins', icon: 'push_pin', ariaLabel: 'chat.pins.open.aria' }
      ] }
    ]
  };
  return <>
    <Popup guideContext="chat" model={model} onClose={close} onAction={() => calls.show()}
      onMenuSelect={({ itemSelect }) => setSection(itemSelect.id)}>
      <section className="conversation" ref={container} data-chat-id={chat.id}>
        <div className="chat-list" data-guide-field="chat-list">
          <SmartList ref={thread} query={query} loadPage={loadPage} config={config}
            onViewportItemsChange={visibleMessages} onStateChange={({ items }) => setItems(items)}
            renderItem={message => <Message message={message} t={t} busy={busy} selected={selected === message.id}
              showDetails={() => setDetailsId(message.id)}
              toggle={() => setSelected(selected === message.id ? null : message.id)}
              choose={(action, emoji) => choose(message.id, action, emoji)} jump={jump} />} />
        </div>
        {!!typing.length && <p role="status">{typing.map(item => item.userName || item.userInitials).join(', ')} {t('is typing')}</p>}
        {!connected && <p role="status">{t('chat.reconnecting')}</p>}
        {error && <p role="alert" className="error">{t(error)}</p>}
        <form className="chat-composer stack" data-guide-field="chat-compose" onSubmit={submit}>
          {reply && <div className="row"><small>{t('chat.reply.action')} · {reply.sender === 'yourself' ? t('yourself') : reply.sender} · {reply.text}</small>
            <button type="button" aria-label={t('chat.reply.cancel.aria')} onClick={() => setReply(null)}>×</button></div>}
          {edit && <div className="row"><strong>{t('chat.editing')}</strong>
            <button type="button" aria-label={t('chat.message.edit.cancel.aria')} onClick={() => { setEdit(null); change(''); }}>×</button></div>}
          {suggestions.length > 0 && <div className="actions" role="group" aria-label={t('chat.emoji.suggestions.aria')}>
            {suggestions.map(({ emoji, token }) => <button key={token} type="button" onMouseDown={event => event.preventDefault()} onClick={() => {
              change(AppUtils.replaceTrailingAsciiEmojiToken(draft, emoji));
              composer.current?.focus();
            }}>{emoji} {token}</button>)}
          </div>}
          <div className="row">
            <textarea name="message" rows={1} ref={composer} value={draft} aria-label={t('chat.message')}
              placeholder={t('chat.message.compose.placeholder')} maxLength={10000} disabled={busy}
              onChange={event => change(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing &&
                    !window.matchMedia?.('(pointer: coarse)').matches) void submit(event);
              }} />
            <button type="submit" className="primary" data-guide-field="chat-send" disabled={busy || !draft.trim()}>
              {t(edit ? 'save' : 'chat.message.send.aria')}</button>
          </div>
        </form>
      </section>
    </Popup>
    {section === 'members' && <Popup onClose={() => setSection('')} model={{ title: 'members', size: 'small' }}>
      <div className="chat-supplement">
        <SmartList items={chat.members ?? []} config={membersConfig} renderItem={member => <SingleRow card={{
          id: member.id, title: member.name ?? member.initials, avatarUrl: member.imageUrl,
          avatarInitials: member.initials, avatarToneClass: 'user-color-' + member.gender
        }} />} />
      </div>
    </Popup>}
    {section === 'pins' && <Popup onClose={() => setSection('')}
      model={{ title: 'chat.pins.title', closeAriaLabel: 'chat.pins.close.aria', size: 'small' }}>
      <div className="chat-supplement">
        <SmartList items={pins} config={pinsConfig} renderItem={message =>
          <button type="button" className="row" onClick={() => jump(message.id)}>
            <Avatar avatar={message.senderAvatar} />
            <strong>{message.sender}</strong> {message.time} · {message.text}
          </button>} />
      </div>
    </Popup>}
    {details && <Popup onClose={() => setDetailsId(null)}
      model={{ title: 'chat.reactions.title', closeAriaLabel: 'chat.reactions.close.aria', size: 'small' }}>
      {details.reactions?.map(reaction => <div className="row" key={reaction.userId}>
        <span className="avatar">{reaction.userInitials}</span><strong>{reaction.userName}</strong> {reaction.emoji}
      </div>)}
    </Popup>}
  </>;
}
