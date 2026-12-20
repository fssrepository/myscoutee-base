import { authorize } from '../access/policy.mjs';
import { ObjectId } from 'mongodb';
import { fail, text, integer } from '../../common/bootstrap.mjs';
import { identify } from '../accounts/session.mjs';
async function consent(req, reply) {
  const user = await identify(req),
    save = req.method === 'POST',
    data = save ? req.body : req.query;
  const userId = text(data, 'userId'),
    revisionId = text(data, 'revisionId');
  if (!userId || !revisionId) fail(400);
  if (userId !== user.userId) fail(403);
  if (!save && data.revisionVersion) integer(data.revisionVersion, null);
  if (save && !req.demo) await authorize(req.db, 'privacy.consent.submit', userId, userId, userId);
  const match = { userId, revisionId },
    rows = req.db.collection('privacyConsents');
  let row = await rows.findOne(match);
  if (save) {
    const revision = await req.db
      .collection('helpCenterRevisions')
      .findOne(
        { _id: revisionId, documentType: 'privacy' },
        { projection: { version: 1, 'sections.id': 1, 'sections.optional': 1 } },
      );
    if (!revision) fail(404);
    const allowed = new Set((revision.sections || []).filter((s) => s.optional === true).map((s) => s.id));
    const ids = data.approvedOptionalSectionIds ?? [];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) fail(400);
    const ts = new Date().toISOString(),
      version = Math.max(1, revision.version || 0);
    row = {
      ...match,
      _id: row?._id ?? new ObjectId(),
      revisionVersion: version,
      approvedOptionalSectionIds: ids.map((id) => id.trim()).filter((id) => allowed.has(id)),
      acceptedAtIso: (row?.revisionVersion >= version && row.acceptedAtIso) || ts,
      updatedAtIso: ts,
      source: text(data, 'source') === 'entry' ? 'entry' : 'settings',
    };
    row.approvedOptionalSectionIds = [...new Set(row.approvedOptionalSectionIds)].sort();
    await rows.replaceOne({ _id: row._id }, row, { upsert: true });
  } else if (!row) row = await rows.findOne({ userId }, { sort: { updatedAtIso: -1 } });
  if (!row) return reply.send();
  const { _id, ...value } = row;
  return {
    ...value,
    id: String(_id),
    approvedOptionalSectionIds: [...new Set(value.approvedOptionalSectionIds || [])].sort(),
    revisionVersion: Math.max(1, value.revisionVersion || 0),
    source: value.source === 'entry' ? 'entry' : 'settings',
  };
}
export function consents(app) {
  app.get('/privacy/consents', consent);
  app.post('/privacy/consents', consent);
}
