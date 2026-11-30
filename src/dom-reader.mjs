import { clean, uniqueStrings } from './text.mjs';

const CHANNEL_WELCOME_SELECTOR = 'div:has(> [class*="emptyChannelIcon_"])';
const CHANNEL_BEGINNING_SELECTOR = `:scope > :is(${CHANNEL_WELCOME_SELECTOR}, [class*="channelBeginning"], [class*="channelStart"])`;
const DISCORD_EPOCH = 1420070400000n;
const MESSAGE_LIST_SELECTOR = '[data-list-id^="chat-messages"]';
const LEGACY_LIST_SELECTOR = 'main [role="list"]';
const CHAT_LIST_SELECTOR = `${MESSAGE_LIST_SELECTOR}, ${LEGACY_LIST_SELECTOR}`;
const MESSAGE_ROW_SELECTOR = '[id^="chat-messages-"]';
const MESSAGE_ROW_ID = /^chat-messages-(\d{15,25})-(\d{15,25})$/;
const HIDDEN_SELECTOR = '[hidden], [aria-hidden="true"]';
const ROW_OWNERSHIP_ATTRIBUTES = new Set(['id', 'data-list-id', 'role', 'hidden', 'aria-hidden']);
export const MESSAGE_LIST_ATTRIBUTES = [...ROW_OWNERSHIP_ATTRIBUTES, 'aria-labelledby'];
const ATTACHMENT_SELECTOR = [
  'a[href*="cdn.discordapp.com/attachments/"]',
  'a[href*="media.discordapp.net/attachments/"]',
  'a[href*="cdn.discordapp.com/ephemeral-attachments/"]',
  'a[href*="media.discordapp.net/ephemeral-attachments/"]',
  'a[download][href]',
  'img[src*="/attachments/"]',
  'video[src*="/attachments/"]',
  'audio[src]'
].join(',');

function affectsMessageList(root, modern, { target, attributeName, oldValue, addedNodes, removedNodes }) {
  if (root?.contains(target)) return true;
  const selector = modern ? MESSAGE_LIST_SELECTOR : CHAT_LIST_SELECTOR;
  const list = target.closest?.(selector);
  // The reader prefers modern lists, and a later list cannot replace a valid
  // earlier one through row changes alone. Still detect candidate root changes.
  if (list && (!modern || !(root.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING))) return true;
  if (attributeName) {
    if (attributeName === 'data-list-id') {
      return target.matches(MESSAGE_LIST_SELECTOR) || oldValue?.startsWith('chat-messages');
    }
    if (attributeName === 'role') return !modern && oldValue === 'list' && target.closest('main');
    return (attributeName === 'hidden' || attributeName === 'aria-hidden') &&
      (target.matches(selector) || target.querySelector(selector));
  }
  for (const nodes of [addedNodes, removedNodes]) {
    for (const node of nodes) {
      if (node.matches?.(selector) || node.querySelector?.(selector)) return true;
    }
  }
  return false;
}

export function messageListChanged(root, mutations) {
  const modern = root?.matches(MESSAGE_LIST_SELECTOR);
  const rootUnavailable = root &&
    (!root.isConnected || (!modern && !root.matches(LEGACY_LIST_SELECTOR)) || root.closest(HIDDEN_SELECTOR));
  return mutations.some((mutation) => rootUnavailable || affectsMessageList(root, modern, mutation));
}

export function findScroller(root) {
  if (!root) return null;

  let node = root;
  let overflowCandidate = null;

  while (node && node !== document.body) {
    const style = getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(style.overflowY)) {
      overflowCandidate = overflowCandidate || node;
      if (node.scrollHeight > node.clientHeight + 4) return node;
    }
    node = node.parentElement;
  }

  return overflowCandidate;
}

export function createDomReader(discordLabels, mediaTools, knownMessageMatchesRoute) {
  const { normalizeAssetUrl, normalizeEmojiAssetUrl, mediaTypeFromUrl, mergeMedia, mergeReactions } = mediaTools;
  const unkeyedListRoutes = new WeakMap();

  function invalidateViewIdentity() {
    // Discord can leave the previous channel's DOM mounted after changing the URL.
    // Read existing lists again only when their rows can be assigned to the route.
    for (const root of document.querySelectorAll(CHAT_LIST_SELECTOR)) unkeyedListRoutes.set(root, null);
  }

  function hasChannelBeginning(root, channelId) {
    // A reused list can establish the boundary only with a channel-specific marker.
    const mayUseUnkeyedMarker = Boolean(unkeyedListRoutes.get(root));
    for (const marker of root.querySelectorAll(CHANNEL_BEGINNING_SELECTOR)) {
      const match = marker.id.match(MESSAGE_ROW_ID);
      if (match ? match[1] === channelId : mayUseUnkeyedMarker) return true;
    }
    return false;
  }

  function snowflakeToMilliseconds(id) {
    try {
      return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
    } catch (_) {
      return NaN;
    }
  }

  function getCanonicalRow(row, directChild) {
    const match = row.id.match(MESSAGE_ROW_ID);
    if (!match) return null;
    const [, channelId, id] = match;
    const article = row.querySelector('[role="article"]');
    // The welcome card uses the channel ID as a synthetic message ID.
    const isWelcome = id === channelId && directChild && !article && row.matches(CHANNEL_WELCOME_SELECTOR);
    return { channelId, id, item: article || row, isWelcome };
  }

  function getMessageRows(root) {
    const rows = [];
    const listSelector = root.matches(MESSAGE_LIST_SELECTOR) ? MESSAGE_LIST_SELECTOR : CHAT_LIST_SELECTOR;
    for (const row of root.querySelectorAll(MESSAGE_ROW_SELECTOR)) {
      if (row.parentElement.closest(MESSAGE_ROW_SELECTOR) || row.closest(listSelector) !== root) continue;
      const candidate = getCanonicalRow(row, row.parentElement === root);
      if (candidate) rows.push(candidate);
    }
    return rows;
  }

  function getLegacyRows(root) {
    return [...root.querySelectorAll('[role="article"]')].flatMap((item) => {
      if (item.parentElement.closest('[role="article"]') || item.closest(CHAT_LIST_SELECTOR) !== root) return [];
      const content = [...item.querySelectorAll('[id^="message-content-"]')]
        .find((node) => !node.closest('[id^="message-reply-context-"], [id^="message-accessories-"]'));
      const id = item.getAttribute('aria-labelledby')?.match(/\bmessage-timestamp-(\d{15,25})\b/)?.[1] ||
        content?.id.match(/^message-content-(\d{15,25})$/)?.[1];
      return id ? [{ id, item }] : [];
    });
  }

  function getAuthor(item, id, avatar) {
    if (!item) return '';

    const header = item.querySelector(`[id="message-username-${id}"]`);
    const username = header?.querySelector('[class*="username"]') || header ||
      item.querySelector('h3 [class*="username"]');

    if (username) {
      const clone = username.cloneNode(true);
      clone.querySelectorAll(
        '[class*="clanTag"], [class*="guildTag"], [class*="chiplet"], [class*="roleIcon"], [class*="botTag"]'
      ).forEach((node) => node.remove());
      clone.querySelectorAll('[aria-label]').forEach((node) => {
        if (discordLabels.isServerTag(node.getAttribute('aria-label'))) node.remove();
      });

      const directText = [...clone.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent)
        .join(' ');
      const author = discordLabels.author(directText || clone.textContent);
      if (author) return author;
    }

    return avatar ? discordLabels.avatarAuthor(avatar.alt) : '';
  }

  function findAvatar(item) {
    return [...item.querySelectorAll('img[class*="avatar"], img[src*="cdn.discordapp.com/avatars/"], img[src*="cdn.discordapp.com/embed/avatars/"]')]
      .find((image) => !image.closest('[id^="message-reply-context-"], [class*="repliedMessage"], [id^="message-accessories-"]'));
  }

  function getContentParts(content) {
    if (!content?.querySelector('img')) return [];
    const parts = [];
    let foundEmoji = false;

    const appendText = (value) => {
      if (!value) return;
      if (typeof parts[parts.length - 1] === 'string') parts[parts.length - 1] += value;
      else parts.push(value);
    };

    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        appendText(node.textContent || '');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;

      if (node.tagName === 'BR') {
        appendText('\n');
        return;
      }

      if (node.tagName === 'IMG' && (
        /emoji/i.test(node.className || '') ||
        /\/emojis\//i.test(node.currentSrc || node.src || '')
      )) {
        const name = clean(node.alt || node.getAttribute('aria-label') || '');
        const url = normalizeEmojiAssetUrl(node.currentSrc || node.src || '');
        foundEmoji = true;

        if (url) parts.push({ type: 'emoji', name: name || ':emoji:', url });
        else appendText(name);
        return;
      }

      node.childNodes.forEach(walk);
    };

    content.childNodes.forEach(walk);
    if (!foundEmoji) return [];

    while (typeof parts[0] === 'string' && !parts[0]) parts.shift();
    while (typeof parts[parts.length - 1] === 'string' && !parts[parts.length - 1]) parts.pop();
    return parts;
  }

  function getReply(item, id) {
    if (!item) return '';
    const reply = item.querySelector(`[id="message-reply-context-${id}"]`) ||
      item.querySelector('[class*="repliedMessage"]') ||
      item.querySelector('[class*="replying"]');
    return clean(readableText(reply));
  }

  function readableText(node) {
    if (!node) return '';
    if (node.isConnected) return node.innerText || node.textContent;
    // Detached rows have no rendered innerText, so preserve explicit line breaks.
    if (!node.querySelector('br')) return node.textContent;
    const copy = node.cloneNode(true);
    copy.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    return copy.textContent;
  }

  function getMessageText(content, parts = getContentParts(content)) {
    return clean(parts.length
      ? parts.map((part) => typeof part === 'string' ? part : part.name).join('')
      : readableText(content));
  }

  function getForwarded(accessories) {
    if (!accessories) return [];
    // Discord can reuse the forwarding row's ID for the nested snapshot.
    // Its position inside a card under the accessories distinguishes it.
    const cards = [...accessories.querySelectorAll('[class*="headerContainer_"]')]
      .map((header) => header.parentElement);
    return uniqueStrings(cards.flatMap((card) => [...card.querySelectorAll('[id^="message-content-"]')])
      .filter((node) => !node.closest('[id^="message-reply-context-"]'))
      .map((node) => getMessageText(node)));
  }

  function getEmbeds(item) {
    if (!item) return [];

    let nodes = [...item.querySelectorAll('[class*="embedWrapper"]')];
    if (!nodes.length) nodes = [...item.querySelectorAll('[class*="embedFull"]')];

    return uniqueStrings(nodes.map(readableText));
  }

  function getAttachments(item) {
    if (!item) return [];

    const urls = [];
    item.querySelectorAll(ATTACHMENT_SELECTOR).forEach((node) => {
      if (node.closest('[id^="message-reply-context-"], [class*="repliedMessage"]')) return;
      const url = node.href || node.currentSrc || node.src || '';
      if (/^https?:\/\//i.test(url)) urls.push(url);
    });

    return uniqueStrings(urls);
  }

  function getMedia(item, attachments = []) {
    if (!item) return [];

    const media = [];
    const add = (url, type, alt = '', poster = '') => {
      if (!/^https?:\/\//i.test(url || '')) return;
      media.push({ url, type: mediaTypeFromUrl(url, type), alt: clean(alt), poster });
    };

    item.querySelectorAll('img[src], video, audio').forEach((node) => {
      if (node.closest('[id^="message-reply-context-"], [class*="repliedMessage"]')) return;
      const tag = node.tagName.toLowerCase();
      const url = node.currentSrc || node.src || node.querySelector?.('source[src]')?.src || '';

      if (tag === 'img') {
        if (node.closest('[class*="avatar"], [class*="emoji"], [class*="reaction"], [class*="imagePlaceholder"]')) return;
        if (node.closest('[class*="embedAuthorIcon"], [class*="embedProvider"], [class*="authorIcon"]')) return;
        if (/\/icon-default\.[^/?]+\.png(?:[?#]|$)/i.test(url)) return;

        const isMessageMedia = node.closest(
          '[class*="attachment"], [class*="embed"], [class*="imageWrapper"], [class*="media"], [class*="sticker"]'
        ) || /\/attachments\/|\/ephemeral-attachments\/|\/external\//i.test(url);

        if (!isMessageMedia) return;
        add(url, 'image', node.alt || node.getAttribute('aria-label') || '');
        return;
      }

      if (tag === 'video') {
        add(url, 'video', node.getAttribute('aria-label') || '', node.poster || '');
      } else if (tag === 'audio') {
        add(url, 'audio', node.getAttribute('aria-label') || '');
      }
    });

    attachments.forEach((url) => add(url, mediaTypeFromUrl(url, 'file')));
    return mergeMedia(media, []);
  }

  function getStickers(item) {
    if (!item) return [];
    const stickers = [...item.querySelectorAll('[class*="sticker"] img[alt], img[data-type="sticker"][alt]')];
    return uniqueStrings(stickers.map((image) => image.alt));
  }

  function getReactions(item, id) {
    const container = item.querySelector(`[id="message-reactions-${id}"]`) ||
      item.querySelector('[class^="reactions_"]');
    if (!container) return [];

    const roots = container.querySelectorAll('[class*="reactionInner"], [class^="reaction_"], [class*="reaction"][aria-pressed], [class*="reaction"][aria-checked]');
    const reactions = [];

    for (const root of roots) {
      if (root.querySelector('[class*="reactionInner"]')) continue;
      const label = clean(root.getAttribute('aria-label') || '').replace(/\s+/g, ' ');
      const image = root.querySelector('img[class*="emoji"], img[alt]');
      const countNode = root.querySelector('[class*="reactionCount"], [class*="count"]');
      const directCount = clean(countNode?.textContent || '').replace(/[,\s]/g, '').match(/\d+/);
      const labelledCount = label.match(/[,，]\s*([\d,.]+)\s*(?:reactions?|个反应|個反應|件のリアクション|개의 반응|reacciones?|réactions?|reaktionen?|reações?|реакц|تفاعل)/i);
      if (!directCount && !labelledCount) continue;
      const count = Number((directCount?.[0] || labelledCount[1]).replace(/[,\s]/g, '')) || 1;
      const emoji = clean(image?.alt || label.split(/[,，]\s*\d/)[0] || root.textContent)
        .replace(/^:+|:+$/g, '')
        .replace(/\s+/g, ' ');
      // Discord renders standard Unicode emoji through hashed web-client SVG
      // assets. Those build URLs are not stable archive resources, so only
      // keep an image URL when it is a real custom emoji CDN endpoint.
      const url = normalizeEmojiAssetUrl(image?.currentSrc || image?.src || '');

      if (!emoji && !url) continue;
      const me = root.closest('[aria-pressed="true"], [aria-checked="true"]');
      reactions.push({ emoji: emoji || 'reaction', count: Number.isFinite(count) ? count : 1, url, me: Boolean(me && container.contains(me)) });
    }

    return mergeReactions(reactions, []);
  }

  function findMessageList(route) {
    if (!route) return null;
    const chatLists = [...document.querySelectorAll(MESSAGE_LIST_SELECTOR)];
    const lists = (chatLists.length ? chatLists : [...document.querySelectorAll(LEGACY_LIST_SELECTOR)]
      .filter((list) => list.querySelector('[id^="chat-messages-"], [id^="message-content-"]')))
      .filter((list) => !list.closest(HIDDEN_SELECTOR));
    for (const root of lists) {
      const rows = getMessageRows(root);
      if (rows.length) {
        // Scrolling and history boundaries belong to the list as a whole.
        if (rows.every((row) => row.channelId === route.channelId)) {
          if (!unkeyedListRoutes.has(root)) unkeyedListRoutes.set(root, route.key);
          return { root, candidates: rows.filter((row) => !row.isWelcome) };
        }
        unkeyedListRoutes.set(root, null);
        continue;
      }
      if (lists.length !== 1) continue;

      // A reused list can refresh known messages, but it cannot establish the
      // channel of unknown rows. A newly mounted list can still contain old rows.
      const mayReadUnknown = !unkeyedListRoutes.has(root) || unkeyedListRoutes.get(root) === route.key;
      const candidates = getLegacyRows(root);
      if (!mayReadUnknown && !candidates.length) continue;
      if (!candidates.every(({ id }) => knownMessageMatchesRoute(route, id) ?? mayReadUnknown)) {
        unkeyedListRoutes.set(root, null);
        continue;
      }
      if (mayReadUnknown) unkeyedListRoutes.set(root, route.key);
      return { root, candidates };
    }
    return null;
  }

  function saveMessage(id, item, saveRecord) {
    const timestampMs = snowflakeToMilliseconds(id);
    if (!Number.isFinite(timestampMs) || timestampMs > 8.64e15) return;
    const content = [...item.querySelectorAll(`[id="message-content-${id}"]`)]
      .find((node) => !node.closest('[id^="message-accessories-"], [id^="message-reply-context-"], [class*="repliedMessage"]'));
    const accessories = item.querySelector(`[id="message-accessories-${id}"]`);

    const avatarImage = findAvatar(item);
    const author = getAuthor(item, id, avatarImage);
    const avatar = normalizeAssetUrl(avatarImage?.currentSrc || avatarImage?.src || '');
    const authorGroupId = item.getAttribute('aria-labelledby')?.match(/\bmessage-username-(\d{15,25})\b/)?.[1];

    const contentParts = getContentParts(content);
    const text = getMessageText(content, contentParts);
    const reply = getReply(item, id);
    const forwarded = getForwarded(accessories);
    const embeds = getEmbeds(accessories || item);
    const attachments = getAttachments(accessories || item);
    const media = getMedia(accessories || item, attachments);
    const stickers = getStickers(accessories || item);
    const reactions = getReactions(item, id);

    saveRecord({
      id, author, avatar, authorGroupId, timestampMs, text, contentParts, reply,
      forwarded, embeds, attachments, media, stickers, reactions,
      edited: Boolean(item.querySelector('[class*="edited"]'))
    }, Boolean(content));
    return timestampMs;
  }

  function saveRemovedRows(route, root, mutations, saveRecord) {
    if (!mutations.length || !root) return false;
    // Observer records keep the old parent and attribute values even if the
    // same batch later moves a wrapper between lists or changes its visibility.
    const parents = new Map();
    const childChanges = new Map();
    const attributes = new Map();
    const parentAt = (node) => parents.has(node) ? parents.get(node) : node.parentNode;
    const attributeAt = (node, name) => {
      const previous = attributes.get(node);
      return previous?.has(name) ? previous.get(name) : node.getAttribute(name);
    };
    const isModernList = (node) => attributeAt(node, 'data-list-id')?.startsWith('chat-messages');
    const isHidden = (node) => attributeAt(node, 'hidden') !== null || attributeAt(node, 'aria-hidden') === 'true';
    const hasAncestor = (node, ancestor) => {
      for (; node; node = parentAt(node)) if (node === ancestor) return true;
      return false;
    };
    function wasOwnedAndVisible(row) {
      let foundRoot = false;
      let inMain = false;
      const modern = isModernList(root);
      if (!modern && attributeAt(root, 'role') !== 'list') return false;
      for (let node = row; node; node = parentAt(node)) {
        if (node === document) return foundRoot && (modern || inMain);
        if (node.nodeType !== Node.ELEMENT_NODE) return false;
        if (isHidden(node)) return false;
        if (node === root) foundRoot = true;
        else if (foundRoot) inMain ||= node.localName === 'main';
        else if (isModernList(node) || (!modern && attributeAt(node, 'role') === 'list') ||
          (node !== row && attributeAt(node, 'id')?.startsWith('chat-messages-'))) return false;
      }
      return false;
    }

    function childrenAt(node) {
      const changes = childChanges.get(node);
      if (!changes) return node.children;
      let children = [...node.childNodes];
      for (const { addedNodes, removedNodes, previousSibling, nextSibling } of changes) {
        if (addedNodes.length) {
          const added = new Set(addedNodes);
          children = children.filter((child) => !added.has(child));
        }
        if (!removedNodes.length) continue;
        // Restore children at their recorded position, including if the page
        // tore down an earlier duplicate row after removing its container.
        const next = children.indexOf(nextSibling);
        const previous = children.indexOf(previousSibling);
        const index = next >= 0 ? next : previous >= 0 ? previous + 1 : children.length;
        children = [...children.slice(0, index), ...removedNodes, ...children.slice(index)];
      }
      return children;
    }

    function* rowsFrom(subtree) {
      const pending = [subtree];
      while (pending.length) {
        const node = pending.pop();
        if (node.matches(MESSAGE_ROW_SELECTOR)) {
          yield node;
          continue;
        }
        const children = childrenAt(node);
        for (let index = children.length - 1; index >= 0; index--) {
          if (children[index].nodeType === Node.ELEMENT_NODE) pending.push(children[index]);
        }
      }
    }

    const departures = [];
    for (let index = mutations.length - 1; index >= 0; index--) {
      const change = mutations[index];
      const { target, attributeName, oldValue, addedNodes, removedNodes } = change;
      if (attributeName) {
        if (!ROW_OWNERSHIP_ATTRIBUTES.has(attributeName)) continue;
        if (!attributes.has(target)) attributes.set(target, new Map());
        attributes.get(target).set(attributeName, oldValue);
        continue;
      }
      if (!childChanges.has(target)) childChanges.set(target, []);
      childChanges.get(target).push(change);
      for (const node of addedNodes) if (node.nodeType === Node.ELEMENT_NODE) parents.set(node, null);
      for (const node of removedNodes) if (node.nodeType === Node.ELEMENT_NODE) parents.set(node, target);

      const removedFromRoot = removedNodes.length && hasAncestor(target, root);
      const candidates = [];
      for (const node of removedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const subtree = removedFromRoot ? node : hasAncestor(root, node) ? root : null;
        if (!subtree) continue;
        for (const row of rowsFrom(subtree)) {
          if (row.isConnected || row.id !== attributeAt(row, 'id') ||
              !hasAncestor(row, subtree) || !wasOwnedAndVisible(row)) continue;
          const candidate = getCanonicalRow(row, parentAt(row) === root);
          if (candidate?.channelId === route.channelId && !candidate.isWelcome) candidates.push(candidate);
        }
      }
      if (candidates.length) departures.push(candidates);
    }

    let saved = false;
    const seenItems = new Set();
    for (const candidates of departures.reverse()) {
      const seenIds = new Set();
      for (const { id, item } of candidates) {
        // The first row for an ID wins within a departing view, as in scan().
        if (seenIds.has(id) || seenItems.has(item)) continue;
        if (saveMessage(id, item, saveRecord) !== undefined) {
          seenIds.add(id);
          seenItems.add(item);
          saved = true;
        }
      }
    }
    return saved;
  }

  function scan(route, saveRecord) {
    const list = findMessageList(route);
    if (!list) return { ids: [], minMs: NaN, maxMs: NaN, route, root: null };
    const { root, candidates } = list;
    const ids = [];
    const seen = new Set();
    let minMs = Infinity;
    let maxMs = -Infinity;

    for (const { id, item } of candidates) {
      if (seen.has(id)) continue;
      const timestampMs = saveMessage(id, item, saveRecord);
      if (timestampMs === undefined) continue;

      ids.push(id);
      seen.add(id);
      minMs = Math.min(minMs, timestampMs);
      maxMs = Math.max(maxMs, timestampMs);
    }

    return {
      ids,
      minMs: ids.length ? minMs : NaN,
      maxMs: ids.length ? maxMs : NaN,
      route,
      root
    };
  }

  return { scan, saveRemovedRows, invalidateViewIdentity, hasChannelBeginning };
}
