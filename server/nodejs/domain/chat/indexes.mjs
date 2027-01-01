export async function ensureMediaIndexes(db) {
  await db.collection('chatMessages').createIndexes(
    ['url', 'previewUrl'].map(field => ({
      key: { ['attachments.' + field]: 1 },
      name: 'media_attachments_' + field,
      sparse: true,
    }))
  );
}
