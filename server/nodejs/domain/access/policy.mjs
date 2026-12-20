import { fail, text } from '../../common/bootstrap.mjs';
export const chatActions = {
  send: 'chat.message.create',
  edit: 'chat.message.edit',
  delete: 'chat.message.delete',
  pin: 'chat.message.pin',
  reaction: 'chat.reaction.manage',
  attachments: 'chat.attachment.add',
};
export async function authorize(db, key, actor, subject, resource, facts = {}) {
  if (!key || !subject || !resource) fail(403);
  const policy = await db
    .collection('accessPolicyDefinitions')
    .aggregate([
      { $match: { policyKey: key } },
      { $limit: 1 },
      {
        $lookup: {
          from: 'accessGrants',
          let: { permission: '$permission', type: '$resourceType' },
          as: 'grants',
          pipeline: [
            {
              $match: {
                resourceId: resource,
                subjectUserId: subject,
                $expr: { $and: [{ $eq: ['$permission', '$$permission'] }, { $eq: ['$resourceType', '$$type'] }] },
              },
            },
            { $project: { effect: 1, expiresAtIso: 1 } },
          ],
        },
      },
    ])
    .next();
  if (
    !policy?.permission ||
    !policy.resourceType ||
    ['inactive', 'disabled', 'd'].includes(text(policy, 'status').toLowerCase())
  )
    fail(403);
  const now = Date.now();
  const effects = new Set(
    policy.grants
      .filter((g) => !g.expiresAtIso || Date.parse(g.expiresAtIso) >= now)
      .map((g) => text(g, 'effect').toLowerCase()),
  );
  const checks = {
    ...facts,
    actorMatchesSubject: actor === subject,
    actorDiffersFromSubject: !!actor && actor !== subject,
    noExplicitDeny: !effects.has('deny'),
    explicitAllow: effects.has('allow') && !effects.has('deny'),
  };
  const choices = policy.anyOf || [];
  if (
    (policy.required || []).some((k) => checks[k] !== true) ||
    choices.some((k) => !Object.hasOwn(checks, k)) ||
    (choices.length && !choices.some((k) => checks[k] === true))
  )
    fail(403);
}
