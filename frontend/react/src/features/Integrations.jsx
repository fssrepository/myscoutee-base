import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CopyLink, Dialog, Popup, Rate } from '@fssrepository/myscoutee-components';
import { useSignal } from '../runtime/reactive.js';

const accessModes = ['blocked', 'write', 'read', 'full'];
const formatDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
function dateLabel(value) {
  const date = new Date(value ?? '');
  return Number.isFinite(date.getTime()) ? formatDate.format(date) : '—';
}

const IntegrationGuide = createContext(null);

function SettingsPopup({ context, model, onClose, busy, children }) {
  const guide = useContext(IntegrationGuide);
  useEffect(() => guide?.registerContext(context), [guide, context]);
  return <Popup guideContext={context} onClose={onClose} model={{
    size: 'small', height: 'auto', backdropTone: 'dim', showClose: !busy, closeOnBackdrop: !busy, ...model
  }}>{children}</Popup>;
}

function Access({ store, t, client = null, mcp = false }) {
  const id = client?.id ?? null;
  const access = store.access(id);
  const [draft, setDraft] = useState(null);
  const close = () => setDraft(null);
  return <>
    <button type="button" disabled={store.busy()} aria-label={t('integration.access.' + access + '.open')}
      onClick={() => setDraft(access)}>{t('integration.access.' + access)}</button>
    {draft && <SettingsPopup context="profile.integration-access" onClose={close} model={{
      title: 'integration.access.title', subtitle: client?.name || 'mcp.url', translateSubtitle: !client?.name,
      mobilePresentation: 'compact'
    }}>
      <section className="stack" data-guide-field="integration-access-editor">
        <Rate config={{
          subjectKey: id ?? 'mcp', scale: [1, 2, 3, 4], value: accessModes.indexOf(draft) + 1,
          label: 'integration.access.level', valueLabel: 'integration.access.' + draft,
          showCommit: false, guideFields: { slider: 'integration-access-level' }
        }} onValueChange={value => setDraft(accessModes[Math.round(value) - 1])} />
        <p role="status" data-guide-field="integration-access-description">{t('integration.access.' + draft + '.description')}</p>
        {store.roleReadOnly() && <small>{t('integration.roles.summary')}</small>}
        {mcp && <small>{t('integration.access.mcp.limit')}</small>}
        <small>{t('integration.access.draft.hint')}</small>
        <div className="actions">
          <button type="button" onClick={close}>{t('cancel')}</button>
          <button type="button" className="primary" data-guide-field="integration-access-apply" disabled={access === draft}
            onClick={() => { store.changeAccess(id, draft); close(); }}>{t('integration.access.apply')}</button>
        </div>
      </section>
    </SettingsPopup>}
  </>;
}

function Help({ t, admin, close }) {
  return <SettingsPopup context="profile.integration-help" onClose={close}
    model={{ title: 'integration.help.title', subtitle: 'integration.title', mobilePresentation: 'compact' }}>
    {admin && <p>{t('admin.api.help')}</p>}
    <section data-guide-field="integration-help-setup">
      <h3>{t('mcp.connections')}</h3>
      <ol>{['mcp.setup.enable', 'mcp.setup', 'mcp.setup.approve', 'mcp.setup.return', 'mcp.setup.revoke']
        .map(key => <li key={key}>{t(key)}</li>)}</ol>
    </section>
    <section data-guide-field="integration-help-levels">
      <h3>{t('integration.access.level')}</h3>
      {accessModes.map(mode => <p key={mode}><strong>{t('integration.access.' + mode)}</strong>{' '}
        {t('integration.access.' + mode + '.description')}</p>)}
      <p>{t('integration.access.mcp.limit')}</p>
    </section>
    <section data-guide-field="integration-help-roles">
      <h3>{t('integration.roles.title')}</h3><p>{t('integration.roles.help')}</p>
    </section>
    <section data-guide-field="integration-help-manual">
      <h3>{t('mcp.advanced')}</h3>
      <p>{t('mcp.manual.help')}</p><p>{t('mcp.manual.help.badge')}</p><p>{t('mcp.local.only')}</p>
    </section>
  </SettingsPopup>;
}

function McpConnections({ settings, store, t, confirm }) {
  const secret = useSignal(store.secret);
  const secretId = useSignal(store.secretClientId);
  const [advanced, setAdvanced] = useState(false);
  const [detailsId, setDetailsId] = useState(null);
  const details = settings.clients.find(client => client.token.id === detailsId);
  const manual = settings.clients.filter(client => client.manual !== false);
  const oauth = settings.clients.filter(client => client.manual === false);
  function credentials({ token, clientId, redirectUri }) {
    return <div className="stack">
      <div data-guide-field="mcp-client-id">
        <CopyLink value={clientId || token.id} label="mcp.client.id" copyLabel="mcp.copy.client" />
      </div>
      {redirectUri && <div data-guide-field="mcp-client-callback">
        <CopyLink value={redirectUri} label="mcp.callback" copyLabel="mcp.copy.callback" />
      </div>}
      {secret && secretId === token.id && <div data-guide-field="mcp-client-secret">
        <CopyLink value={secret} label="mcp.secret" copyLabel="mcp.copy.secret" />
        <small>{t('integration.token.copy.now')}</small>
      </div>}
    </div>;
  }
  function clientCard(client) {
    const { token, manual } = client;
    return <article className="card stack" key={token.id} data-guide-field="mcp-connection">
      <strong>{token.name}</strong>
      <small>{t('integration.token.expires')} {dateLabel(token.expiresAt)}</small>
      {token.lastUsedAt && <small>{t('mcp.last.used')} {dateLabel(token.lastUsedAt)}</small>}
      {manual !== false && credentials(client)}
      <div className="actions">
        <div data-guide-field="mcp-client-access"><Access store={store} t={t} client={token} mcp /></div>
        {manual === false && <button onClick={() => setDetailsId(token.id)}
          data-guide-field="mcp-connection-actions">{t('mcp.technical.details')}</button>}
        <button disabled={store.busy()} data-guide-field="mcp-client-revoke" onClick={() => confirm({
          title: 'mcp.revoke.question', message: 'mcp.revoke.message', confirmTone: 'danger',
          confirmLabel: 'integration.token.revoke', action: () => store.revoke(token.id)
        })}>{t('integration.token.revoke')}</button>
      </div>
    </article>;
  }
  async function create() {
    const name = t('integration.token.client.name', { index: manual.length + 1 });
    try { await store.create({ name }); }
    catch { /* The shared store publishes the translated mutation error. */ }
  }
  return <section className="stack">
    <h3 data-guide-field="mcp-purpose">{t('mcp.connections')}</h3>
    <div data-guide-field="mcp-url"><CopyLink value={settings.resource} label="mcp.url" copyLabel="mcp.copy.url" /></div>
    <div data-guide-field="mcp-main-access"><Access store={store} t={t} /></div>
    <h4>{t('mcp.oauth.permissions')}</h4>
    <div className="stack" data-guide-field="mcp-permissions">{oauth.length ? oauth.map(clientCard) : t('mcp.empty')}</div>
    <button data-guide-field="mcp-advanced" onClick={() => setAdvanced(true)}>{t('mcp.advanced')} ({manual.length})</button>
    {advanced && <SettingsPopup context="profile.mcp-advanced" busy={store.busy()} onClose={() => setAdvanced(false)}
      model={{ title: 'mcp.advanced', mobilePresentation: 'fullscreen', errorMessage: store.error() }}>
      <div className="stack" data-guide-field="mcp-manual-keys">
        <div className="actions">
          <small>{settings.clients.length} / {settings.maxClients} {t('integration.token.active')}</small>
          <button data-guide-field="mcp-generate" onClick={create}
            disabled={store.busy() || settings.clients.length >= settings.maxClients}>{t('integration.token.generate')}</button>
        </div>
        {manual.length ? manual.map(clientCard) : t('integration.token.empty')}
      </div>
    </SettingsPopup>}
    {details && <SettingsPopup context="profile.mcp-details" onClose={() => setDetailsId(null)}
      model={{ title: 'mcp.technical.details', subtitle: details.token.name, translateSubtitle: false }}>
      {credentials(details)}
      <Access store={store} t={t} client={details.token} mcp />
    </SettingsPopup>}
  </section>;
}

export function Integrations({ services, t, close, nested = false }) {
  const { integrationSettings: store, profiles } = services;
  const admin = useSignal(profiles.activeUserIsAdmin);
  const operator = useSignal(profiles.activeUserIsOperator);
  const busy = useSignal(store.busy);
  const settings = useSignal(store.settings);
  const loading = useSignal(store.loading);
  const error = useSignal(store.error);
  const generation = useSignal(store.contextVersion);
  useEffect(() => {
    void store.open(admin, admin || operator);
    return () => store.close();
  }, [store, admin, operator]);

  const content = <section className="stack" data-guide-field="integration-settings">
    {error && <p role="alert" className="error">{t(error)}</p>}
    {loading && <p role="status">{t('integration.loading')}</p>}
    {settings ? <Keys key={generation} settings={settings} store={store} admin={admin} t={t}
      baseUrl={services.integrations.absoluteBaseUrl(settings.baseUrl)} close={close} />
      : error && <button onClick={() => store.reload()}>{t('try.again')}</button>}
  </section>;
  return <IntegrationGuide.Provider value={services.guide}>
    {nested ? <SettingsPopup context="profile.integrations" onClose={close} busy={busy}
      model={{ title: 'integration.title', height: 'full', mobilePresentation: 'fullscreen' }}>
      {content}
    </SettingsPopup> : content}
  </IntegrationGuide.Provider>;
}

// Keying this subtree to the settings generation drops local credentials and
// in-progress confirmations on account changes, including in-place switches.
function Keys({ store, settings, admin, baseUrl, t, close }) {
  const [revealed, setRevealed] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [help, setHelp] = useState(false);
  const error = useSignal(store.error);
  const busy = useSignal(store.busy);
  const dirty = useSignal(store.dirty);
  useSignal(store.draft);
  function requestGenerate() {
    const name = t('integration.token.client.name', { index: settings.tokens.length + 1 });
    const days = 90;
    setConfirmation({
      title: 'integration.token.generate.confirm.title',
      message: t('integration.token.generate.confirm.message', { name, days }),
      confirmLabel: 'integration.token.generate.confirm', busyConfirmLabel: 'integration.token.generating',
      action: async () => {
        const created = await store.createApi(name, days);
        if (created) setRevealed({ id: created.token.id, value: created.value });
      }
    });
  }
  function requestRevoke({ id, name }) {
    setConfirmation({
      title: 'integration.token.revoke.confirm.title',
      message: t('integration.token.revoke.confirm.message', { name }),
      warningMessage: 'integration.token.revoke.warning', confirmTone: 'danger',
      confirmLabel: 'integration.token.revoke', busyConfirmLabel: 'integration.token.revoking',
      action: async () => {
        await store.revokeApi(id);
        if (revealed?.id === id) setRevealed(null);
      }
    });
  }
  async function confirm() {
    try { await confirmation.action(); setConfirmation(null); }
    catch { /* Failure and retry remain visible in the existing store. */ }
  }
  return <>
    {confirmation && <Dialog dialog={{
      ...confirmation, busy, errorMessage: error, onCancel: () => setConfirmation(null), onConfirm: confirm
    }} />}
    <div className="stack" inert={!!confirmation}>
      {store.roleReadOnly() && <small>{t('integration.roles.summary')}</small>}
      {dirty && <button className="primary" data-guide-field="integration-access-save" disabled={busy}
        onClick={async () => { if (await store.save()) close(); }}>{t('save')}</button>}
      <button data-guide-control="integration-help" onClick={() => setHelp(true)}>{t('integration.help.title')}</button>
      {help && <Help admin={admin} t={t} close={() => setHelp(false)} />}
      <section data-guide-field="integration-base-url">
        <CopyLink value={baseUrl} label="integration.base.url" copyLabel="integration.base.url.copy.aria" />
        {!admin && <small>{t('integration.batch.maximum')} {settings.maxBatchSize}</small>}
      </section>
      <section className="stack" data-guide-field="integration-tokens">
        <h3>{t('integration.client.keys')}</h3>
        <div className="actions">
          <small>{settings.tokens.length} / {settings.maxActiveTokens} {t('integration.token.active')}</small>
          <button data-guide-field="generate-integration-token" data-guide-control="integration-generate" disabled={busy || settings.tokens.length >= settings.maxActiveTokens}
            onClick={requestGenerate}>{t('integration.token.generate')}</button>
        </div>
        {!settings.tokens.length && <p>{t('integration.token.empty')}</p>}
        {settings.tokens.map(token => <article key={token.id} data-guide-field="integration-token-row" className="card stack">
          <strong>{token.name} · {t(token.claimedAt ? 'connected' : 'unconnected')}</strong>
          <small>{t('integration.token.expires')} {dateLabel(token.expiresAt)}</small>
          {token.claimedAddress && <small>{t('integration.token.ip')} {token.claimedAddress}</small>}
          {revealed?.id === token.id ? <>
            <CopyLink value={revealed.value} label="integration.client.keys" copyLabel="integration.token.copy.aria" />
            <small>{t('integration.token.copy.now')}</small>
          </> : <code>{token.prefix}…</code>}
          <div className="actions">
            <div data-guide-field="integration-token-access"><Access store={store} t={t} client={token} /></div>
            <button data-guide-field="integration-token-actions" disabled={busy} aria-label={t('integration.token.revoke.aria', { name: token.name })}
              onClick={() => requestRevoke(token)}>{t('integration.token.revoke')}</button>
          </div>
        </article>)}
      </section>
      {settings.mcp && <McpConnections settings={settings.mcp} store={store} t={t} confirm={setConfirmation} />}
    </div>
  </>;
}

export function authorizationRequest(search) {
  const query = new URLSearchParams(search);
  for (const key of query.keys()) if (query.getAll(key).length !== 1) return null;
  return {
    clientId: query.get('client_id') ?? '', redirectUri: query.get('redirect_uri') ?? '',
    resource: query.get('resource') ?? '', scope: query.get('scope') ?? '',
    responseType: query.get('response_type') ?? '', codeChallenge: query.get('code_challenge') ?? '',
    codeChallengeMethod: query.get('code_challenge_method') ?? '', state: query.get('state')
  };
}

export function McpAuthorization({ services, t, identity, close }) {
  const api = services.integrations;
  const search = globalThis.location.search;
  const request = useMemo(() => authorizationRequest(search), [search]);
  const [context, setContext] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const account = identity();
  useEffect(() => {
    const current = ++generation.current;
    setBusy(false);
    setContext(null);
    setError(request ? '' : 'mcp.authorization.failed');
    if (request) api.mcpAuthorization(request).then(value => {
      if (current === generation.current) setContext(value);
    }).catch(() => {
      if (current === generation.current) setError('mcp.authorization.failed');
    });
    return () => { generation.current++; };
  }, [api, request, account]);

  async function decide(approve) {
    const current = generation.current;
    setBusy(true);
    setError('');
    try {
      const result = await api.mcpConsent(request, approve, context.profileId);
      if (current === generation.current && identity() === account) globalThis.location.assign(result.url);
    } catch {
      if (current === generation.current) { setError('mcp.failed'); setBusy(false); }
    }
  }

  const canDecide = !!context && !busy;
  const decline = canDecide ? () => decide(false) : undefined;
  const approve = canDecide && context.accessMode !== 'blocked' ? () => decide(true) : undefined;
  return <Popup guideContext="profile.mcp-authorization" history={false} onClose={context ? decline : () => close()}
    model={{ title: 'mcp.authorize', size: 'small', height: 'auto', backdropTone: 'dim', showClose: !busy, closeOnBackdrop: !busy }}>
    <section className="stack">
      {context ? <>
        <strong data-guide-field="mcp-authorize-client">{context.clientName}</strong>
        <p data-guide-field="mcp-authorize-profile">{t('mcp.profile')} · {context.profileName} · {context.groupName || t('mcp.base.profile')}</p>
        <p>{t('mcp.consent.message')}</p>
        <p data-guide-field="mcp-authorize-access"><strong>{t('integration.access.' + context.accessMode)}</strong>{' '}
          {t('integration.access.' + context.accessMode + '.description')}</p>
        <div className="actions" data-guide-field="mcp-authorize-actions">
          <button disabled={!decline} onClick={decline}>{t('cancel')}</button>
          <button className="primary" disabled={!approve} onClick={approve}>{t('mcp.approve')}</button>
        </div>
      </> : !error && <p role="status">{t('integration.loading')}</p>}
      {error && <p role="alert" className="error">{t(error)}</p>}
    </section>
  </Popup>;
}
