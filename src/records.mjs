import { uniqueStrings } from './text.mjs';

function mergeArrays(next, old) {
  return next.length ? uniqueStrings([...(old || []), ...next]) : (old || []);
}

function inRange(timestampMs, bounds) {
  return timestampMs >= bounds.startMs && timestampMs < bounds.endExclusiveMs;
}

function compareSnowflakes(a, b) {
  if (a.id.length === b.id.length) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  const left = BigInt(a.id);
  const right = BigInt(b.id);
  return left < right ? -1 : left > right ? 1 : 0;
}

export function createRecordStore({ mergeAttachments, mergeMedia }) {
  const channels = new Map();
  const clearedIds = new Map();
  let countCache = null;

  function save(route, observed, hasContent, departed = false) {
    const { id, author, avatar, authorGroupId, timestampMs, text, contentParts, reply,
      forwarded, embeds, attachments, media, stickers, reactions, edited } = observed;
    let records = channels.get(route.key);
    if (!records) {
      records = new Map();
      channels.set(route.key, records);
    }
    const previous = records.get(id);
    const old = previous || {};
    // Detached DOM can lose rendered text or be partly torn down. Keep the
    // cached fields and still merge newly discovered previews and media.
    const keepText = departed && (old.text || old.contentParts?.length);
    const useText = hasContent && !keepText;
    const storedForwarded = departed && old.forwarded?.length ? old.forwarded : forwarded;
    records.set(id, {
      id,
      guildId: route.guildId,
      channelId: route.channelId,
      channelLabel: route.label || old.channelLabel || route.channelId,
      author: (departed && old.author) || author || old.author || '',
      avatar: (departed && old.avatar) || avatar || old.avatar || '',
      authorGroupId: (departed && old.authorGroupId) || authorGroupId || old.authorGroupId,
      timestamp: old.timestamp || new Date(timestampMs).toISOString(),
      timestampMs,
      text: useText ? text : (old.text || ''),
      contentParts: useText ? contentParts : (old.contentParts || []),
      reply: (departed && old.reply) || reply || old.reply || '',
      ...(storedForwarded.length || old.forwarded ? { forwarded: storedForwarded.length ? storedForwarded : old.forwarded } : {}),
      embeds: mergeArrays(embeds, old.embeds),
      attachments: mergeAttachments(attachments, old.attachments),
      media: mergeMedia(media, old.media),
      stickers: mergeArrays(stickers, old.stickers),
      reactions: (departed && old.reactions) || reactions,
      edited: edited || Boolean(old.edited),
      url: `${route.url}/${id}`
    });
    // Rescans can change message data. The timestamp is fixed by its ID.
    if (!previous) {
      const remembered = clearedIds.get(route.key);
      if (remembered?.delete(id) && !remembered.size) clearedIds.delete(route.key);
      if (countCache?.records === records && inRange(timestampMs, countCache.bounds)) countCache.selected++;
    }
  }

  function selectedRecords(route, bounds) {
    const records = channels.get(route?.key);
    if (!records || !bounds) return [];
    const selected = [];
    for (const record of records.values()) {
      if (inRange(record.timestampMs, bounds)) selected.push(record);
    }
    return selected.sort(compareSnowflakes).map(({ authorGroupId, ...record }) => {
      const group = authorGroupId && records.get(authorGroupId);
      return { ...record, author: record.author || group?.author || '', avatar: record.avatar || group?.avatar || '' };
    });
  }

  function count(route, bounds) {
    const records = channels.get(route?.key);
    if (!records || !bounds) return { selected: 0, total: records?.size || 0 };

    if (countCache?.records !== records || countCache.bounds.startMs !== bounds.startMs ||
        countCache.bounds.endExclusiveMs !== bounds.endExclusiveMs) {
      let selected = 0;
      for (const record of records.values()) {
        if (inRange(record.timestampMs, bounds)) selected++;
      }
      countCache = { records, bounds, selected };
    }
    return { selected: countCache.selected, total: records.size };
  }

  function clear(route) {
    const records = channels.get(route.key);
    if (!records) return;
    // Keep only attribution evidence so a stale list cannot refill another channel.
    const remembered = clearedIds.get(route.key) || new Set();
    for (const id of records.keys()) remembered.add(id);
    clearedIds.set(route.key, remembered);
    if (countCache?.records === records) countCache = null;
    channels.delete(route.key);
  }

  function knownMessageMatchesRoute(route, id) {
    if (channels.get(route.key)?.has(id) || clearedIds.get(route.key)?.has(id)) return true;
    for (const records of channels.values()) {
      if (records.has(id)) return false;
    }
    for (const ids of clearedIds.values()) {
      if (ids.has(id)) return false;
    }
    return null;
  }

  return { save, selectedRecords, count, clear, knownMessageMatchesRoute };
}
