import { text, strings } from '../../common/bootstrap.mjs';

const languages = { en: 'English', hu: 'Magyar' };
const icons = { terms: 'rule', privacy: 'policy', help: 'help_outline', explanation: 'tips_and_updates' };
const wide = new Set(
  'affinity-network activity-event-entry activity-event-actions activity-event-hosting activity-chat-message-window contacts-list contacts-card contacts-private-methods assets-entry assets-card assets-editor assets-requests assets-scope event-editor-main event-editor-subevents'.split(
    ' ',
  ),
);
const title = (kind) => kind[0].toUpperCase() + kind.slice(1);
export function language(req) {
  for (const value of [text(req.query, 'lang'), ...text(req.headers, 'accept-language').split(',')]) {
    const lang = value.trim().toLowerCase().split(/[;-]/, 1)[0];
    if (Object.hasOwn(languages, lang)) return lang;
  }
  return 'en';
}

function span(s) {
  switch (text(s, 'panelSpan').toLowerCase()) {
    case 'span-1':
    case 'compact':
    case 'single':
    case 'one':
    case '1':
      return 'span-1';
    case 'span-2':
    case 'wide':
    case 'double':
    case 'two':
    case '2':
      return 'span-2';
    case 'span-3':
    case 'full':
    case 'row':
    case 'all':
    case '3':
      return 'span-3';
    default:
      return wide.has(text(s, 'id')) ? 'span-2' : 'span-1';
  }
}
function section(s, kind) {
  return {
    ...strings(s, 'id blurb contentHtml'),
    icon: text(s, 'icon') || icons[kind],
    title: text(s, 'title') || title(kind) + ' section',
    panelSpan: span(s),
    imageUrls: [...new Set((s.imageUrls || []).map((v) => v?.trim()).filter(Boolean))].slice(0, 8),
    optional: kind === 'privacy' && s.optional === true,
    guideStepId: kind === 'explanation' ? text(s, 'guideStepId') : null,
  };
}

export function revision(doc, kind, lang, key) {
  const color = text(doc, 'headerColor'),
    version = doc.version || 0;
  return {
    id: String(doc._id),
    documentKind: kind,
    lang,
    languageLabel: languages[lang],
    contextKey: key,
    version,
    title: text(doc, 'title') || title(kind) + ' revision v' + version,
    ...strings(doc, 'summary description'),
    headerColor: ['blue', 'green', 'rose', 'violet', 'slate'].includes(color) ? color : 'amber',
    presentation: kind === 'explanation' && doc.presentation === 'tour' ? 'tour' : 'document',
    sections: (doc.sections || []).map((s) => section(s, kind)),
    active: doc.active === true,
    isSystem: doc.isSystem === true,
    createdAtIso: text(doc, 'createdDate'),
    createdByUserId: text(doc, 'createdUser'),
    updatedAtIso: text(doc, 'updatedDate'),
    updatedByUserId: text(doc, 'updatedUser'),
  };
}

export function documents(app) {
  for (const kind of Object.keys(icons))
    app.get('/' + kind + '/active', async (req) => {
      const lang = language(req),
        result = { activeRevision: null, revisions: [], auditTrail: [], availableLanguages: [], guideFields: [] };
      const query = { baseGroupId: null, documentType: kind, lang, active: true };
      let key = '';
      if (kind === 'explanation') {
        key = text(req.query, 'contextKey');
        if (!key) return result;
        query.contextKey = key;
        result.guideFields = await req.db
          .collection('helpCenterGuideFields')
          .find(
            { screenKey: key },
            { projection: { _id: 0, id: 1, screenKey: 1, group: 1, i18nKey: 1, order: 1 }, sort: { order: 1 } },
          )
          .toArray();
      }
      const doc = await req.db.collection('helpCenterRevisions').findOne(query, { sort: { version: -1 } });
      if (doc) {
        result.activeRevision = revision(doc, kind, lang, key);
        result.revisions.push(result.activeRevision);
      }
      return result;
    });
}
