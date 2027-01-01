import { text } from '../../common/bootstrap.mjs';

// Polls are JSON inside an attachment. Keep legacy and unchanged descriptions byte-for-byte.
function options(item, visit) {
  if (text(item, 'type').toLowerCase() !== 'poll') return item;
  let poll;
  try {
    poll = JSON.parse(item.description);
  } catch {
    return item;
  }
  if (!Array.isArray(poll?.options)) return item;
  let changed = false;
  for (const option of poll.options) {
    if (!option || typeof option !== 'object' || Array.isArray(option)) continue;
    const votes = Array.isArray(option.votes) ? option.votes : [];
    const next = visit(votes, text(option, 'id'));
    if (next) {
      option.votes = next;
      changed = true;
    }
  }
  return changed ? { ...item, description: JSON.stringify(poll) } : item;
}

export function voters(items, { forIndex = false } = {}) {
  const ids = new Set();
  for (const item of items) options(item, votes => {
    for (const vote of votes) {
      const id = forIndex && Number.isSafeInteger(vote?.userId) ? String(vote.userId) : text(vote, 'userId');
      if (id) ids.add(id);
    }
  });
  return [...ids];
}

export function mapVotes(item, hidden, profile) {
  return options(item, votes => {
    const visible = [];
    let changed = false;
    for (const vote of votes) {
      const id = text(vote, 'userId');
      if (hidden?.(id)) continue;
      const fields = id && profile?.(id);
      if (fields) {
        Object.assign(vote, fields);
        changed = true;
      }
      visible.push(vote);
    }
    return changed || visible.length !== votes.length ? visible : null;
  });
}

export function removeVotes(item, hidden) {
  return mapVotes(item, hidden);
}

function updateVote(stored, submitted, actor) {
  let choice, selected;
  options(submitted, (votes, id) => {
    for (const vote of votes) {
      if (text(vote, 'userId') === actor) {
        choice = id;
        selected = vote;
      }
    }
  });
  return options(stored, (votes, id) => {
    const others = votes.filter(v => text(v, 'userId') !== actor);
    if (choice && choice === id) return [...others, selected];
    return others.length !== votes.length ? others : null;
  });
}

export function mergeVotes(stored, submitted, actor) {
  const items = stored.slice();
  let matched = false;
  for (const poll of submitted) {
    if (poll?.type !== 'poll') continue;
    const index = items.findIndex(a => a?.type === 'poll' && a.id === poll.id);
    if (index < 0) continue;
    items[index] = updateVote(items[index], poll, actor);
    matched = true;
  }
  return matched ? items : submitted;
}
