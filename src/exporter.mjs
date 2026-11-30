/*
 * Discord Chat Exporter
 *
 * Privacy model:
 * - Reads only message elements already rendered in the current Discord tab.
 * - Does not call Discord's private API and does not send data anywhere.
 * - Automatic collection scrolls the current channel, so avoid interacting with
 *   the message list until the run finishes or is cancelled.
 *
 * Shortcut: Alt/Option + Shift + D toggles the panel.
 */

import { createDomReader, findScroller, messageListChanged, MESSAGE_LIST_ATTRIBUTES } from './dom-reader.mjs';
import { createCollector } from './collection.mjs';
import { createDiscordLabelParser } from './discord-dom-labels.mjs';
import { createExportFormats } from './export-formats.mjs';
import { createI18n } from './i18n/runtime.mjs';
import { createMediaTools } from './media.mjs';
import { watchNavigation } from './navigation.mjs';
import { createPanel } from './panel.mjs';
import { createRecordStore } from './records.mjs';
import { clean } from './text.mjs';

const GLOBAL_KEY = '__discordChatExporter';
const STORAGE_KEY = 'discord-chat-exporter:settings:v1';
const SCAN_INTERVAL_MS = 150;

function todayString() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function loadSettings() {
  const defaults = {
    language: 'auto', startDate: todayString(), endDate: todayString(),
    format: 'txt', delay: 700, autoDownload: false
  };

  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return { ...defaults, ...parsed };
  } catch (_) {
    return defaults;
  }
}

function saveSettings(settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch (_) {
    // Discord may block storage in hardened browser configurations.
  }
}

function getRoute() {
  const match = location.pathname.match(/^\/channels\/(@me|\d{15,25})\/(\d{15,25})(?:\/|$)/);
  if (!match) return null;

  const title = clean(document.title)
    .replace(/^\(\d+\)\s*/, '')
    .replace(/\s*[–-]\s*Discord\s*$/i, '');
  const titleParts = title.split(/\s*[|｜]\s*/).map(clean).filter(Boolean);
  if (/^discord$/i.test(titleParts[0] || '')) titleParts.shift();

  return {
    guildId: match[1],
    channelId: match[2],
    key: `${match[1]}:${match[2]}`,
    url: `${location.origin}/channels/${match[1]}/${match[2]}`,
    label: titleParts.join(' · ') || title || match[2]
  };
}

function parseLocalDate(value, nextDay = false) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return NaN;

  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]) + (nextDay ? 1 : 0);
  const date = new Date(year, month, day, 0, 0, 0, 0);
  return date.getTime();
}

export function installExporter(catalog, version) {
  if (window[GLOBAL_KEY]?.destroy) window[GLOBAL_KEY].destroy();

  const i18n = createI18n(catalog);
  const discordLabels = createDiscordLabelParser(clean);
  const mediaTools = createMediaTools(() => location.href);
  const records = createRecordStore(mediaTools);
  const reader = createDomReader(discordLabels, mediaTools, records.knownMessageMatchesRoute);
  const formats = createExportFormats(version, discordLabels, mediaTools);
  const settings = loadSettings();
  let scanTimer = null;
  let activeRouteKey;
  let messageList = null;
  let messageListRoute = null;
  let lastTitle = '';
  let statusRevision = 0;
  let copyRevision = 0;
  let clipboardWrite = null;
  let destroyed = false;

  const collector = createCollector({
    getRoute, getDateBounds, readView, setStatus, complete,
    hasChannelBeginning: reader.hasChannelBeginning,
    getDelay: () => Number(settings.delay) || 700,
    setRunning(running) {
      panel.setRunning(running);
      if (!running) updateCount();
    }
  });

  const panel = createPanel({
    settings, i18n, resolveLanguage, t,
    actions: {
      scan: scanFromPanel, start: collector.start, cancel: collector.cancel,
      copy: copyExport, download: downloadExport, clear: clearCurrentChannel
    },
    updateSettings(changes) {
      Object.assign(settings, changes);
      saveSettings(settings);
    },
    refreshCount: updateCount
  });

  function resolveLanguage() {
    return i18n.resolveLanguage(settings.language, [...(navigator.languages || []), navigator.language]);
  }

  function t(key, values) {
    return i18n.translate(resolveLanguage(), key, values);
  }

  function translator(language) {
    return (key, values) => i18n.translate(language, key, values);
  }

  function setStatus(key, values, tone) {
    statusRevision++;
    panel.setStatus(key, values, tone);
  }

  function reserveExportStatus(route) {
    const revision = ++statusRevision;
    return (key, values, tone) => {
      // A completed export must not replace newer feedback, including after A → B → A.
      if (!destroyed && revision === statusRevision && getRoute()?.key === route.key) {
        setStatus(key, values, tone);
      }
    };
  }

  function getDateBounds(showError = false) {
    const startMs = parseLocalDate(settings.startDate, false);
    const endExclusiveMs = parseLocalDate(settings.endDate, true);
    const valid = Number.isFinite(startMs) && Number.isFinite(endExclusiveMs) && startMs < endExclusiveMs;

    if (!valid && showError) setStatus('badDates', {}, 'error');
    return valid ? { startMs, endExclusiveMs } : null;
  }

  function selectedRecords() {
    const bounds = getDateBounds();
    return bounds ? records.selectedRecords(getRoute(), bounds) : [];
  }

  function currentCount(route = getRoute()) {
    return records.count(route, getDateBounds());
  }

  function updateCount(route) {
    panel.setCount(currentCount(route));
  }

  function cancelQueuedScan() {
    clearTimeout(scanTimer);
    scanTimer = null;
  }

  function saveRemovedRows(mutations, route) {
    if (!messageList || !mutations.some(({ target, removedNodes }) =>
      removedNodes.length && (messageList.contains(target) || !messageList.isConnected ||
        Array.prototype.some.call(removedNodes, (node) => node.contains(messageList))))) return null;
    route ??= getRoute();
    if (!route || route.key !== activeRouteKey) return null;
    const saved = reader.saveRemovedRows(route, messageList, mutations,
      (observed, hasContent) => records.save(route, observed, hasContent, true));
    return saved ? route : null;
  }

  function scanVisible() {
    // The timer must be reusable even if the route no longer matches.
    cancelQueuedScan();
    const route = getRoute();
    if (destroyed || !route || route.key !== activeRouteKey) return reader.scan(null);

    // Read departing rows before consuming notifications or switching the watched root.
    saveRemovedRows(observer.takeRecords(), route);
    contentObserver.takeRecords();
    panel.ensureMounted();
    const scan = reader.scan(route, (observed, hasContent) => records.save(route, observed, hasContent));
    watchMessageList(scan.root);
    messageListRoute = scan.root ? route : null;
    lastTitle = document.title;
    updateCount(route);
    return scan;
  }

  function readView() {
    const scan = scanVisible();
    return { ...scan, scroller: scan.root && findScroller(scan.root) };
  }

  function scanFromPanel() {
    setStatus('scanning');
    scanVisible();
    setStatus('done', { count: currentCount().selected }, 'success');
  }

  function scheduleViewScan(mutations) {
    panel.ensureMounted();
    const route = saveRemovedRows(mutations);
    if (route) updateCount(route);
    if (scanTimer !== null) return;
    if (lastTitle !== document.title || messageListChanged(messageList, mutations)) queueScan();
  }

  function queueScan() {
    // Keep the first notification's deadline even while the virtual list keeps changing.
    if (scanTimer === null) scanTimer = setTimeout(scanVisible, SCAN_INTERVAL_MS);
  }

  function onMediaReady(event) {
    // Responsive images and media can change currentSrc without an attribute mutation.
    if (event.target.matches?.('img[srcset], video, audio')) queueScan();
  }

  function watchMessageList(root) {
    if (root === messageList) return;
    contentObserver.disconnect();
    messageList?.removeEventListener('load', onMediaReady, true);
    messageList?.removeEventListener('loadedmetadata', onMediaReady, true);
    messageList = root;
    if (root) {
      contentObserver.observe(root, { attributes: true, characterData: true, subtree: true });
      root.addEventListener('load', onMediaReady, true);
      root.addEventListener('loadedmetadata', onMediaReady, true);
    }
  }

  function complete(mayDownload) {
    const route = getRoute();
    const bounds = getDateBounds();
    const count = records.count(route, bounds).selected;
    setStatus('done', { count }, 'success');
    if (settings.autoDownload && count) return downloadMessages(route, bounds, mayDownload);
  }

  function captureExport(route, bounds) {
    const { format, startDate, endDate } = settings;
    const context = { route, dateRange: { startDate, endDate } };
    if (format === 'json' || format === 'html') {
      context.generatedAt = new Date();
      context.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
    }
    if (format !== 'json' && format !== 'csv') {
      context.language = resolveLanguage();
      context.tr = translator(context.language);
      if (format === 'html') context.direction = i18n.direction(context.language);
    }
    return { format, messages: records.selectedRecords(route, bounds), context };
  }

  function prepareManualExport() {
    if (destroyed) return null;
    // A manual action can arrive before Discord's next DOM notification.
    routeWatcher.sync();
    const { route } = scanVisible();
    if (!route) return null;
    const bounds = getDateBounds(true);
    if (!bounds) return null;

    if (records.count(route, bounds).selected) return { route, bounds };
    setStatus('noMessages', {}, 'warning');
    return null;
  }

  function exportFileStem({ route, dateRange }) {
    const channel = clean(route.label || route.channelId)
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/[^\p{L}\p{N}._#-]+/gu, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 70) || 'channel';
    return `discord-chat-${channel}-${dateRange.startDate}_${dateRange.endDate}`;
  }

  async function copyToClipboard(text, mayWrite) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      if (!mayWrite() || !document.body) return false;
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.cssText = 'position:fixed;left:-999999px;top:0;opacity:0';
      try {
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        return mayWrite() && document.execCommand('copy');
      } catch (_) {
        return false;
      } finally {
        textarea.remove();
      }
    }
  }

  async function copyExport() {
    const revision = ++copyRevision;
    const selection = prepareManualExport();
    if (!selection) return false;
    const { route, bounds } = selection;
    const finish = reserveExportStatus(route);
    const mayWrite = () => !destroyed && revision === copyRevision;
    let write;
    try {
      const { format, messages, context } = captureExport(route, bounds);
      const output = await formats.buildExport(format, messages, context);
      if (!mayWrite()) return false;
      // A browser write already in flight cannot be cancelled. Let it settle
      // before sending a newer value, and prevent stale requests from falling back.
      if (clipboardWrite) {
        await clipboardWrite.catch(() => {});
        if (!mayWrite()) return false;
      }
      write = copyToClipboard(output.content, mayWrite);
      clipboardWrite = write;
      const success = await write;
      finish(success ? 'copied' : 'copyFailed', { count: messages.length }, success ? 'success' : 'error');
      return success;
    } catch (_) {
      if (mayWrite()) finish('exportFailed', {}, 'error');
      return false;
    } finally {
      if (clipboardWrite === write) clipboardWrite = null;
    }
  }

  async function downloadExport() {
    const selection = prepareManualExport();
    return selection ? downloadMessages(selection.route, selection.bounds) : false;
  }

  async function downloadMessages(route, bounds, mayDownload) {
    const finish = reserveExportStatus(route);
    try {
      const { format, messages, context } = captureExport(route, bounds);
      const output = await formats.buildExport(format, messages, context);
      if (destroyed || (mayDownload && !mayDownload())) return false;

      const anchor = document.createElement('a');
      anchor.download = `${exportFileStem(context)}.${output.extension}`;
      const url = URL.createObjectURL(new Blob([output.content], { type: output.mime }));
      let accepted = false;
      try {
        anchor.href = url;
        document.body.appendChild(anchor);
        const click = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
        accepted = anchor.dispatchEvent(click);
      } finally {
        anchor.remove();
        if (!accepted) URL.revokeObjectURL(url);
      }
      if (!accepted) throw new Error('Download request cancelled by the page');
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      finish('downloaded', { count: messages.length }, 'success');
      return true;
    } catch (_) {
      if (!mayDownload || mayDownload()) finish('exportFailed', {}, 'error');
      return false;
    }
  }

  function clearCurrentChannel() {
    const route = getRoute();
    if (!route) {
      setStatus('noChannel', {}, 'error');
      return;
    }

    if (!confirm(t('clearConfirm'))) return;

    // Apply unread mutations before clearing so departed rows cannot reappear afterward.
    scheduleViewScan(observer.takeRecords());
    records.clear(route);

    updateCount();
    setStatus('cleared', {}, 'success');
  }

  const observer = new MutationObserver(scheduleViewScan);
  // Watch in-place edits and media/reaction attributes only in the selected list.
  const contentObserver = new MutationObserver(() => queueScan());

  function disconnectView() {
    observer.disconnect();
    watchMessageList(null);
    messageListRoute = null;
    cancelQueuedScan();
  }

  function syncRoute() {
    const nextKey = getRoute()?.key ?? null;
    if (nextKey === activeRouteKey) {
      panel.ensureMounted();
      return;
    }

    const firstRoute = activeRouteKey === undefined;
    if (messageListRoute) saveRemovedRows(observer.takeRecords(), messageListRoute);
    activeRouteKey = nextKey;
    const interrupted = collector.stop();
    disconnectView();
    if (!firstRoute) reader.invalidateViewIdentity();

    if (!nextKey) {
      panel.unmount();
      return;
    }

    setStatus(interrupted ? 'routeChanged' : 'idle', {}, interrupted ? 'warning' : 'normal');
    panel.mount();
    // The document outlives a replaced body. Watch only on chat routes.
    observer.observe(document, {
      childList: true, subtree: true, attributeOldValue: true,
      attributeFilter: MESSAGE_LIST_ATTRIBUTES
    });
    if (firstRoute) scanVisible();
    else {
      lastTitle = document.title;
      updateCount();
      queueScan();
    }
  }

  const routeWatcher = watchNavigation(syncRoute, MESSAGE_LIST_ATTRIBUTES);
  // A page restored from the back/forward cache must not resume old collection.
  window.addEventListener('pagehide', collector.cancel);
  routeWatcher.sync();

  window[GLOBAL_KEY] = {
    version,
    scan: scanVisible,
    start: collector.start,
    cancel: collector.cancel,
    count: () => currentCount().selected,
    messages: () => selectedRecords().map((record) => ({ ...record })),
    text: () => formats.textExport(selectedRecords(), translator(resolveLanguage())),
    download: downloadExport,
    show: panel.show,
    hide: panel.hide,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      routeWatcher.stop();
      window.removeEventListener('pagehide', collector.cancel);
      collector.stop();
      disconnectView();
      panel.unmount();
      delete window[GLOBAL_KEY];
    }
  };
}
