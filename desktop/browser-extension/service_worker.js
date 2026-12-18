// WorkSync Chromium Companion Extension (Manifest V3)
//
// Uses chrome.windows, chrome.tabs, and chrome.idle to attribute active
// browser time to exact visited domains (hostnames only — paths, query params,
// and fragments are stripped locally before leaving the browser).
//
// Communicates solely with the local WorkSync Desktop Agent over loopback:
//   POST http://127.0.0.1:49152/v1/browser-event

const AGENT_ENDPOINT = 'http://127.0.0.1:49152/v1/browser-event';
const IDLE_DETECTION_SECONDS = 60;
const KEEPALIVE_ALARM_NAME = 'worksync-domain-keepalive';

const IGNORED_SCHEMES = new Set([
  'chrome:',
  'edge:',
  'brave:',
  'opera:',
  'vivaldi:',
  'about:',
  'chrome-extension:',
  'extension:',
  'devtools:',
  'view-source:',
  'data:',
  'blob:',
  'javascript:',
]);

let lastState = {
  browser: detectBrowserBrand(),
  windowFocused: true,
  windowId: null,
  tabId: null,
  idleState: 'active',
  domain: null,
  lastSentAt: 0,
  agentReachable: false,
};

function detectBrowserBrand() {
  const ua = (self.navigator && self.navigator.userAgent) || '';
  if (ua.includes('Edg/')) return 'Edge';
  if (ua.includes('OPR/') || ua.includes('Opera')) return 'Opera';
  if (ua.includes('Vivaldi')) return 'Vivaldi';
  if (ua.includes('Brave')) return 'Brave';
  return 'Chrome';
}

/**
 * Extracts normalized hostname (strips protocol, credentials, port, path,
 * query string, fragment, and leading "www."). Returns null for internal
 * browser pages or invalid URLs.
 */
function extractSafeDomain(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    const parsed = new URL(rawUrl);
    if (IGNORED_SCHEMES.has(parsed.protocol.toLowerCase())) {
      return null;
    }
    if (parsed.protocol === 'file:') {
      return 'local-file';
    }
    let host = (parsed.hostname || '').trim().toLowerCase().replace(/\.+$/, '');
    if (!host) return null;
    if (host.startsWith('www.') && host.length > 4) {
      host = host.slice(4);
    }
    return host;
  } catch {
    return null;
  }
}

/**
 * Queries chrome.idle, chrome.windows, and chrome.tabs to determine the
 * exact currently focused active tab domain, then posts to the local agent.
 */
async function evaluateAndReport(trigger = 'poll') {
  try {
    const idleState = await new Promise((resolve) => {
      try {
        chrome.idle.queryState(IDLE_DETECTION_SECONDS, (state) => resolve(state || 'active'));
      } catch {
        resolve('active');
      }
    });

    const lastFocusedWin = await new Promise((resolve) => {
      try {
        chrome.windows.getLastFocused({ populate: false, windowTypes: ['normal'] }, (win) => {
          if (chrome.runtime.lastError || !win) return resolve(null);
          resolve(win);
        });
      } catch {
        resolve(null);
      }
    });

    const windowFocused = Boolean(lastFocusedWin && lastFocusedWin.focused && lastFocusedWin.state !== 'minimized');
    let domain = null;
    let tabId = null;
    const windowId = lastFocusedWin ? lastFocusedWin.id : null;

    if (windowFocused && windowId != null) {
      const activeTabs = await new Promise((resolve) => {
        try {
          chrome.tabs.query({ active: true, windowId }, (tabs) => {
            if (chrome.runtime.lastError || !Array.isArray(tabs)) return resolve([]);
            resolve(tabs);
          });
        } catch {
          resolve([]);
        }
      });

      if (activeTabs.length > 0) {
        const tab = activeTabs[0];
        tabId = tab.id ?? null;
        const candidateUrl = tab.url || tab.pendingUrl || '';
        domain = extractSafeDomain(candidateUrl);
      }
    }

    const now = Date.now();
    lastState = {
      ...lastState,
      windowFocused,
      windowId,
      tabId,
      idleState,
      domain,
      lastSentAt: now,
    };

    const payload = {
      browser: lastState.browser,
      windowFocused,
      idleState,
      domain,
      trigger,
      timestamp: now,
    };

    let ok = false;
    try {
      const res = await fetch(AGENT_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(1500),
      });
      ok = res.ok;
    } catch {
      ok = false;
    }

    lastState.agentReachable = ok;
    try {
      await chrome.storage.local.set({ worksyncStatus: lastState });
    } catch {}
  } catch {
    // Never throw out of background service worker listeners
  }
}

function setupLifecycle() {
  try {
    chrome.idle.setDetectionInterval(IDLE_DETECTION_SECONDS);
  } catch {}

  chrome.alarms.create(KEEPALIVE_ALARM_NAME, {
    periodInMinutes: 0.25, // Every 15 seconds (supported in unpacked / enterprise policy MV3)
  });
}

chrome.runtime.onInstalled.addListener(() => {
  setupLifecycle();
  evaluateAndReport('installed');
});

chrome.runtime.onStartup.addListener(() => {
  setupLifecycle();
  evaluateAndReport('startup');
});

// 1. chrome.windows — detect browser focus changes immediately
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    lastState.windowFocused = false;
    lastState.domain = null;
  }
  evaluateAndReport('window_focus');
});

// 2. chrome.tabs — detect tab switches & URL navigations immediately
chrome.tabs.onActivated.addListener(() => {
  evaluateAndReport('tab_activated');
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (tab && tab.active && (changeInfo.url || changeInfo.status === 'complete')) {
    evaluateAndReport('tab_updated');
  }
});

// 3. chrome.idle — detect active / idle / locked transitions immediately
chrome.idle.onStateChanged.addListener((newState) => {
  lastState.idleState = newState;
  evaluateAndReport('idle_changed');
});

// 4. Periodic keepalive alarm so long reading sessions on one tab remain fresh
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === KEEPALIVE_ALARM_NAME) {
    evaluateAndReport('keepalive');
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === 'GET_STATUS') {
    evaluateAndReport('popup').then(() => sendResponse(lastState));
    return true;
  }
  return false;
});

setupLifecycle();
evaluateAndReport('boot');
