// ---- CONFIG ----
const WORKER_URL = 'https://calendar-auth.cru.org';
let _refreshPromise = null;
let _ghRetrievePromise = null;

// Auth tabs currently handled by an active startOAuthFlow() listener, so the
// top-level fallback listener below doesn't double-handle the same completion.
const activeAuthTabs = new Set();

// ---- SIDE PANEL SETUP ----
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete') {
    try {
      await chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html', enabled: true });
    } catch (e) {}
  }

  // Catch OAuth completion if the service worker restarted during the auth flow
  // (activeAuthTabs is empty after a restart, so this takes over). Only trust
  // the worker's own /auth/complete URL — session tokens from any other origin
  // must be ignored.
  if (
    changeInfo.url &&
    changeInfo.url.startsWith(`${WORKER_URL}/auth/complete`) &&
    !activeAuthTabs.has(tabId)
  ) {
    try {
      const resultUrl = new URL(changeInfo.url);
      const sessionToken = resultUrl.searchParams.get('session_token');
      const provider = resultUrl.searchParams.get('provider');
      const error = resultUrl.searchParams.get('error');

      if (error || !sessionToken || !provider) {
        try { chrome.tabs.remove(tabId); } catch (e) {}
        return;
      }

      if (provider === 'google') {
        await chrome.storage.local.set({ googleSessionToken: sessionToken });
        await refreshGoogleToken();
      } else if (provider === 'github') {
        await chrome.storage.local.set({ githubSessionToken: sessionToken });
      }

      try { chrome.tabs.remove(tabId); } catch (e) {}
    } catch (e) {
      console.error('[Auth] Error processing auth completion:', e);
    }
  }
});

// ---- HELPERS ----
function isSafeUrl(url) {
  try { return new URL(url).protocol === 'https:'; } catch { return false; }
}

async function refreshGoogleToken() {
  if (_refreshPromise) return _refreshPromise;
  _refreshPromise = _doRefreshGoogleToken();
  try {
    return await _refreshPromise;
  } finally {
    _refreshPromise = null;
  }
}

async function _doRefreshGoogleToken() {
  const data = await chrome.storage.local.get(['googleSessionToken']);
  if (!data.googleSessionToken) {
    return null;
  }
  try {
    const response = await fetch(`${WORKER_URL}/google/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_token: data.googleSessionToken }),
    });
    if (response.status === 401 || response.status === 404) {
      console.log('[Auth] Session expired on worker, clearing local session');
      await chrome.storage.local.remove(['googleSessionToken', 'googleAccessToken', 'googleTokenTime']);
      return null;
    }
    if (!response.ok) {
      console.log('[Auth] Token refresh failed with status:', response.status);
      return null;
    }
    const result = await response.json();
    if (result.access_token) {
      await chrome.storage.local.set({
        googleAccessToken: result.access_token,
        googleTokenTime: Date.now(),
      });
      chrome.alarms.create('tokenRefresh', { delayInMinutes: 55 });
      return result.access_token;
    }
    return null;
  } catch (e) {
    console.error('[Auth] Token refresh error:', e);
    return null;
  }
}

// Concurrent callers (the getGitHubToken message and the checkPRs alarm can
// both fire close together) must share one in-flight request — the backend
// rotates GitHub refresh tokens on use, so racing two refreshes can brick the
// session. Single service-worker instance, so this dedup fully closes the race.
async function retrieveGitHubToken() {
  if (_ghRetrievePromise) return _ghRetrievePromise;
  _ghRetrievePromise = _doRetrieveGitHubToken();
  try {
    return await _ghRetrievePromise;
  } finally {
    _ghRetrievePromise = null;
  }
}

async function _doRetrieveGitHubToken() {
  const data = await chrome.storage.local.get(['githubSessionToken']);
  if (!data.githubSessionToken) {
    return null;
  }
  try {
    const response = await fetch(`${WORKER_URL}/github/retrieve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_token: data.githubSessionToken }),
    });
    if (response.status === 401 || response.status === 404) {
      console.log('[GitHub] Session expired on worker, clearing local session');
      await chrome.storage.local.remove(['githubSessionToken', 'githubUsername']);
      return null;
    }
    if (!response.ok) {
      console.log('[GitHub] Token retrieval failed with status:', response.status);
      return null;
    }
    const result = await response.json();
    return result.access_token || null;
  } catch (e) {
    console.error('[GitHub] Token retrieval error:', e);
    return null;
  }
}

async function revokeSession(provider) {
  const storageKey = provider === 'google' ? 'googleSessionToken' : 'githubSessionToken';
  const data = await chrome.storage.local.get([storageKey]);
  const sessionToken = data[storageKey];
  if (sessionToken) {
    try {
      await fetch(`${WORKER_URL}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_token: sessionToken, provider }),
      });
    } catch (e) {
      console.log(`[Auth] Revoke ${provider} error (best-effort):`, e.message);
    }
  }
  if (provider === 'google') {
    await chrome.storage.local.remove(['googleSessionToken', 'googleAccessToken', 'googleTokenTime']);
  } else {
    await chrome.storage.local.remove(['githubSessionToken', 'githubUsername']);
  }
}

// ---- ALARMS SETUP ----
// Create alarms on install/update to avoid resetting timers on every worker wake
chrome.runtime.onInstalled.addListener((details) => {
  chrome.alarms.create('refreshEvents', { periodInMinutes: 5 });
  chrome.alarms.create('checkToken', { periodInMinutes: 1 });
  chrome.alarms.create('updateBadge', { periodInMinutes: 1 });
  chrome.alarms.create('checkNotifications', { periodInMinutes: 1 });
  chrome.alarms.create('checkPRs', { periodInMinutes: 10 });

  // Clean up old storage keys from pre-v8 auth architecture
  if (details.reason === 'update') {
    chrome.storage.local.remove(['accessToken', 'tokenTime', 'githubToken', 'githubTokenTime']);
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'refreshEvents') {
    // Placeholder for event refresh logic — triggered every 5 minutes
    console.log('[Alarms] refreshEvents fired');
  }

  if (alarm.name === 'checkToken' || alarm.name === 'tokenRefresh') {
    try {
      const data = await chrome.storage.local.get(['googleSessionToken', 'googleTokenTime']);
      if (data.googleSessionToken && data.googleTokenTime) {
        const age = Date.now() - data.googleTokenTime;
        // 55 minutes is a safe threshold to refresh before the typical 1-hour expiry, allowing some buffer for delays
        if (age > 3300000) {
          console.log('[Alarms] Token older than 55 min, refreshing via worker');
          const accessToken = await refreshGoogleToken();
          if (accessToken) {
            console.log('[Alarms] Token refresh succeeded');
            chrome.runtime.sendMessage({ type: 'tokenRefreshed', accessToken }).catch(() => {});
          } else {
            console.log('[Alarms] Token refresh failed');
          }
        }
      }
    } catch (e) {
      console.error('[Alarms] checkToken error:', e);
    }
  }

  if (alarm.name === 'checkNotifications') {
    try {
      const data = await chrome.storage.local.get(['cachedEvents', 'notifPrefs', 'notifiedEventKeys']);
      const prefs = data.notifPrefs || { enabled: true, minutesBefore: 5 };
      if (!prefs.enabled) return;

      // Load persisted notification tracking (survives service worker termination)
      const notifiedKeys = new Set(data.notifiedEventKeys || []);

      if (data.cachedEvents && Array.isArray(data.cachedEvents)) {
        const now = Date.now();
        const minutesBefore = prefs.minutesBefore || 5;
        const windowMs = minutesBefore * 60 * 1000;
        let changed = false;

        const upcoming = [];
        for (const event of data.cachedEvents) {
          if (!event.start || !event.start.dateTime || !event.end || !event.end.dateTime) continue;
          const startMs = new Date(event.start.dateTime).getTime();
          const timeUntil = startMs - now;
          if (timeUntil > 0 && timeUntil <= windowMs) {
            upcoming.push({ event, startMs });
          }
        }

        for (const { event, startMs } of upcoming) {
          const notifKey = `${event.id}::${startMs}`;
          if (notifiedKeys.has(notifKey)) continue;
          notifiedKeys.add(notifKey);
          changed = true;

          const minutesUntil = Math.round((startMs - now) / 60000);
          const timeText = minutesUntil <= 1 ? 'Starting now' : `In ${minutesUntil} minutes`;
          const startTime = new Date(event.start.dateTime).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
          const endTime = new Date(event.end.dateTime).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

          const notifOptions = {
            type: 'basic',
            iconUrl: 'icons/icon128.png',
            title: event.summary || '(No title)',
            message: `${timeText} — ${startTime} to ${endTime}`,
            priority: 2,
            requireInteraction: minutesUntil <= 2
          };

          if (event.hangoutLink) {
            notifOptions.buttons = [{ title: 'Join Meeting' }, { title: 'Dismiss' }];
          }

          chrome.notifications.create(notifKey, notifOptions);
        }

        // Auto-dismiss notifications for events that started 10+ minutes ago
        chrome.notifications.getAll((active) => {
          for (const id of Object.keys(active)) {
            if (id.startsWith('pr::')) continue; // Skip PR notifications
            const parts = id.split('::');
            const ts = parseInt(parts[parts.length - 1]);
            if (ts && now - ts > 10 * 60 * 1000) {
              chrome.notifications.clear(id);
            }
          }
        });

        // Clean up old notified keys (older than 1 hour)
        for (const key of notifiedKeys) {
          const parts = key.split('::');
          const ts = parseInt(parts[parts.length - 1]);
          if (ts && now - ts > 3600000) {
            notifiedKeys.delete(key);
            changed = true;
          }
        }

        // Persist tracking to survive service worker termination
        if (changed) {
          await chrome.storage.local.set({ notifiedEventKeys: [...notifiedKeys] });
        }
      }
    } catch (e) {
      console.error('[Alarms] checkNotifications error:', e);
    }
  }

  if (alarm.name === 'updateBadge') {
    try {
      const data = await chrome.storage.local.get(['cachedEvents', 'cachedPRs', 'enabledPRRepos']);

      // Helper: get filtered PR count
      function getPRCount() {
        if (!data.cachedPRs || !Array.isArray(data.cachedPRs)) return 0;
        const enabledRepos = data.enabledPRRepos ? new Set(data.enabledPRRepos) : null;
        return data.cachedPRs.filter(pr => !enabledRepos || enabledRepos.has(pr.repo)).length;
      }

      if (data.cachedEvents && Array.isArray(data.cachedEvents)) {
        const now = Date.now();
        const upcoming = data.cachedEvents
          .filter(event => event.start && event.start.dateTime)
          .map(event => ({ ...event, startMs: new Date(event.start.dateTime).getTime() }))
          .filter(event => event.startMs > now)
          .sort((a, b) => a.startMs - b.startMs);

        if (upcoming.length > 0) {
          const next = upcoming[0];
          const minutesUntil = Math.round((next.startMs - now) / 60000);

          if (minutesUntil <= 2) {
            chrome.action.setBadgeText({ text: 'NOW' });
            chrome.action.setBadgeBackgroundColor({ color: '#FF0000' });
          } else if (minutesUntil <= 30) {
            chrome.action.setBadgeText({ text: `${minutesUntil}m` });
            chrome.action.setBadgeBackgroundColor({ color: '#0000FF' });
          } else {
            const prCount = getPRCount();
            if (prCount > 0) {
              chrome.action.setBadgeText({ text: `${prCount}` });
              chrome.action.setBadgeBackgroundColor({ color: '#8e24aa' });
            } else {
              chrome.action.setBadgeText({ text: '' });
            }
          }
        } else {
          const prCount = getPRCount();
          if (prCount > 0) {
            chrome.action.setBadgeText({ text: `${prCount}` });
            chrome.action.setBadgeBackgroundColor({ color: '#8e24aa' });
          } else {
            chrome.action.setBadgeText({ text: '' });
          }
        }
      } else {
        const prCount = getPRCount();
        if (prCount > 0) {
          chrome.action.setBadgeText({ text: `${prCount}` });
          chrome.action.setBadgeBackgroundColor({ color: '#8e24aa' });
        } else {
          chrome.action.setBadgeText({ text: '' });
        }
      }
    } catch (e) {
      console.error('[Alarms] updateBadge error:', e);
    }
  }

  if (alarm.name === 'checkPRs') {
    try {
      const data = await chrome.storage.local.get(['githubSessionToken', 'githubUsername', 'cachedPRs', 'prCacheTime', 'notifiedPRKeys', 'enabledPRRepos', 'seenPRIds']);
      if (!data.githubSessionToken || !data.githubUsername) {
        return;
      }

      // Deduplication: skip if cache was updated less than 90 seconds ago
      if (data.prCacheTime && Date.now() - data.prCacheTime < 90000) {
        return;
      }

      // Retrieve GitHub token from worker for this poll cycle
      const ghToken = await retrieveGitHubToken();
      if (!ghToken) {
        return;
      }

      // Lightweight search-only fetch (no enrichment)
      const searchUrl = `https://api.github.com/search/issues?q=type:pr+review-requested:${encodeURIComponent(data.githubUsername)}+is:open&per_page=100`;
      const response = await fetch(searchUrl, {
        headers: {
          'Authorization': `Bearer ${ghToken}`,
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });

      if (response.status === 401) {
        await revokeSession('github');
        await chrome.storage.local.remove(['cachedPRs', 'prCacheTime', 'notifiedPRKeys', 'seenPRIds']);
        return;
      }

      if (response.status === 403) {
        console.warn('[checkPRs] Rate limited, skipping this cycle');
        return;
      }

      if (!response.ok) {
        return;
      }

      const searchData = await response.json();
      const newPRs = (searchData.items || []).map(item => {
        const repoFullName = (item.repository_url || '').replace('https://api.github.com/repos/', '');
        return {
          id: item.id,
          repo: repoFullName,
          title: item.title,
          number: item.number,
          htmlUrl: item.html_url,
          author: { login: item.user?.login, avatarUrl: item.user?.avatar_url },
        };
      });

      // Detect new review requests
      const oldIds = new Set((data.cachedPRs || []).map(pr => pr.id));
      const notifiedKeys = new Set(data.notifiedPRKeys || []);
      // PRs that previously requested review and then left the list (the user
      // reviewed them) — if one reappears, it's a re-review request.
      const seenPRIds = new Set(data.seenPRIds || []);
      const enabledRepos = data.enabledPRRepos ? new Set(data.enabledPRRepos) : null;
      let notifiedChanged = false;
      let seenChanged = false;

      for (const pr of newPRs) {
        // Respect repo filter
        if (enabledRepos && !enabledRepos.has(pr.repo)) {
          continue;
        }

        if (!oldIds.has(pr.id) && !notifiedKeys.has(`pr::${pr.id}`)) {
          const isReReview = seenPRIds.has(pr.id);

          const notifOptions = {
            type: 'basic',
            iconUrl: 'icons/icon128.png',
            title: `${pr.repo} #${pr.number}`,
            message: `${isReReview ? 'Re-review' : 'Review'} requested: ${pr.title}`,
            priority: isReReview ? 2 : 1,
            requireInteraction: isReReview,
          };

          chrome.notifications.create(`pr::${pr.id}`, notifOptions);
          notifiedKeys.add(`pr::${pr.id}`);
          notifiedChanged = true;
        }
      }

      // Cleanup: remove notified keys for PRs no longer requesting review,
      // remembering them so a reappearance is flagged as a re-review
      const currentIds = new Set(newPRs.map(pr => pr.id));
      for (const key of notifiedKeys) {
        if (key.startsWith('pr::')) {
          const prId = parseInt(key.substring(4));
          if (!currentIds.has(prId)) {
            notifiedKeys.delete(key);
            notifiedChanged = true;
            seenPRIds.add(prId);
            seenChanged = true;
          }
        }
      }

      // Cap seenPRIds growth (Sets iterate in insertion order — drop oldest)
      while (seenPRIds.size > 500) {
        seenPRIds.delete(seenPRIds.values().next().value);
        seenChanged = true;
      }

      // Merge new lightweight data with existing enriched cache
      const mergedPRs = newPRs.map(newPR => {
        const existing = (data.cachedPRs || []).find(p => p.id === newPR.id);
        return existing ? { ...existing, ...newPR } : newPR;
      });

      const updates = { cachedPRs: mergedPRs, prCacheTime: Date.now() };
      if (notifiedChanged) updates.notifiedPRKeys = [...notifiedKeys];
      if (seenChanged) updates.seenPRIds = [...seenPRIds];
      await chrome.storage.local.set(updates);

    } catch (e) {
      console.error('[Alarms] checkPRs error:', e);
    }
  }
});

// ---- NOTIFICATION HANDLERS ----
function findEventFromNotification(notificationId, callback) {
  chrome.storage.local.get(['cachedEvents'], (data) => {
    if (!data.cachedEvents) { 
      callback(null);
      return;
    }
    const delimIdx = notificationId.lastIndexOf('::');
    const eventId = delimIdx !== -1 ? notificationId.substring(0, delimIdx) : notificationId;
    const event = data.cachedEvents.find(e => e.id === eventId);
    callback(event || null);
  });
}

function openEventUrl(event) {
  const url = event.hangoutLink || event.htmlLink;
  if (url && isSafeUrl(url)) {
    chrome.tabs.create({ url });
  }
}

chrome.notifications.onClicked.addListener((notificationId) => {
  if (notificationId.startsWith('pr::')) {
    // PR notification — look up the htmlUrl from cached PRs
    chrome.storage.local.get(['cachedPRs'], (data) => {
      const prId = parseInt(notificationId.substring(4));
      const pr = (data.cachedPRs || []).find(p => p.id === prId);
      if (pr && pr.htmlUrl && isSafeUrl(pr.htmlUrl)) {
        chrome.tabs.create({ url: pr.htmlUrl });
      }
    });
  } else {
    // Calendar event notification
    findEventFromNotification(notificationId, (event) => {
      if (event) {
        openEventUrl(event);
      }
    });
  }
  chrome.notifications.clear(notificationId);
});

chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
  if (notificationId.startsWith('pr::')) {
    // PR notification button — open in GitHub
    if (buttonIndex === 0) {
      chrome.storage.local.get(['cachedPRs'], (data) => {
        const prId = parseInt(notificationId.substring(4));
        const pr = (data.cachedPRs || []).find(p => p.id === prId);
        if (pr && pr.htmlUrl) {
          chrome.tabs.create({ url: pr.htmlUrl });
        }
      });
    }
  } else if (buttonIndex === 0) {
    // Calendar event button
    findEventFromNotification(notificationId, (event) => {
      if (event && event.hangoutLink && isSafeUrl(event.hangoutLink)) {
        chrome.tabs.create({ url: event.hangoutLink });
      }
    });
  }
  chrome.notifications.clear(notificationId);
});

// ---- AUTH FUNCTIONS ----
// Shared helper: opens an auth tab and watches for the worker's /auth/complete redirect.
// The worker redirects to /auth/complete?session_token=...&provider=... after OAuth.
// We intercept this via chrome.tabs.onUpdated (works in Brave, Chrome, Edge).
function startOAuthFlow(provider) {
  return new Promise((resolve) => {
    const authUrl = `${WORKER_URL}/${provider}/auth?ext_id=${chrome.runtime.id}`;
    const completePrefix = `${WORKER_URL}/auth/complete`;
    console.log(`[${provider} Auth] Opening auth tab:`, authUrl);

    chrome.tabs.create({ url: authUrl }, (tab) => {
      if (chrome.runtime.lastError) {
        resolve({ error: 'Failed to open auth tab: ' + chrome.runtime.lastError.message });
        return;
      }

      activeAuthTabs.add(tab.id);

      function cleanup() {
        activeAuthTabs.delete(tab.id);
        chrome.tabs.onUpdated.removeListener(urlListener);
        chrome.tabs.onRemoved.removeListener(tabCloseListener);
        clearTimeout(timer);
      }

      // Watch the tab URL for the /auth/complete redirect
      const urlListener = (tabId, changeInfo) => {
        if (tabId !== tab.id || !changeInfo.url) return;
        if (!changeInfo.url.startsWith(completePrefix)) return;

        cleanup();

        const resultUrl = new URL(changeInfo.url);
        const error = resultUrl.searchParams.get('error');
        const sessionToken = resultUrl.searchParams.get('session_token');
        const resultProvider = resultUrl.searchParams.get('provider');

        // Close the auth tab
        try { chrome.tabs.remove(tab.id); } catch (e) {}

        if (error) {
          resolve({ error });
          return;
        }

        if (sessionToken && resultProvider) {
          resolve({ sessionToken, provider: resultProvider });
        } else {
          resolve({ error: 'No session token received' });
        }
      };

      chrome.tabs.onUpdated.addListener(urlListener);

      const timer = setTimeout(() => {
        cleanup();
        resolve({ error: 'Sign-in timed out. Please try again.' });
      }, 300000);

      const tabCloseListener = (tabId) => {
        if (tabId === tab.id) {
          cleanup();
          setTimeout(() => resolve({ error: 'Sign-in was cancelled.' }), 500);
        }
      };
      chrome.tabs.onRemoved.addListener(tabCloseListener);
    });
  });
}

async function startGoogleAuth() {
  const result = await startOAuthFlow('google');
  if (result.error) return result;

  // Store session token first so refreshGoogleToken() can read it
  await chrome.storage.local.set({ googleSessionToken: result.sessionToken });

  // Fetch access token via /google/refresh using the session token
  const accessToken = await refreshGoogleToken();
  if (accessToken) {
    return { token: accessToken };
  }
  return { error: 'Failed to retrieve access token' };
}

async function startGitHubAuth() {
  const result = await startOAuthFlow('github');
  if (result.error) return result;

  await chrome.storage.local.set({ githubSessionToken: result.sessionToken });
  return { sessionToken: result.sessionToken };
}

// ---- MESSAGE HANDLING ----
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {

  // Silent token refresh — via worker
  if (message.type === 'silentRefresh') {
    (async () => {
      const token = await refreshGoogleToken();
      sendResponse({ token: token || null });
    })();
    return true;
  }

  if (message.type === 'startAuth') {
    (async () => {
      console.log('[Auth] Starting Google authentication via worker...');
      const result = await startGoogleAuth();
      sendResponse(result);
    })();
    return true;
  }

  if (message.type === 'getStoredToken') {
    (async () => {
      const data = await chrome.storage.local.get(['googleSessionToken', 'googleAccessToken', 'googleTokenTime']);
      if (!data.googleSessionToken) {
        sendResponse({ token: null });
        return;
      }
      // Return cached token if fresh (under 55 minutes old)
      if (data.googleAccessToken && data.googleTokenTime) {
        const age = Date.now() - data.googleTokenTime;
         // 55 minutes is a safe threshold to refresh before the typical 1-hour expiry, allowing some buffer for delays
        if (age < 3300000) {
          sendResponse({ token: data.googleAccessToken });
          return;
        }
      }
      // Token is stale or missing — refresh via worker
      const token = await refreshGoogleToken();
      sendResponse({ token: token || null });
    })();
    return true;
  }

  if (message.type === 'signOut') {
    (async () => {
      await revokeSession('google');
      sendResponse({ success: true });
    })();
    return true;
  }

  // ---- EVENT CACHING MESSAGE HANDLERS ----
  if (message.type === 'cacheEvents') {
    chrome.storage.local.set({
      cachedEvents: message.events,
      cacheTime: Date.now()
    }, () => {
      sendResponse({ success: true });
    });
    return true;
  }

  if (message.type === 'getCachedEvents') {
    chrome.storage.local.get(['cachedEvents', 'cacheTime'], (data) => {
      sendResponse({
        events: data.cachedEvents || null,
        cacheTime: data.cacheTime || null
      });
    });
    return true;
  }

  // ---- GITHUB AUTH MESSAGE HANDLERS ----
  if (message.type === 'startGitHubAuth') {
    (async () => {
      const result = await startGitHubAuth();
      if (result.sessionToken) {
        const token = await retrieveGitHubToken();
        sendResponse({ token, sessionToken: result.sessionToken });
      } else {
        sendResponse({ error: result.error });
      }
    })();
    return true;
  }

  if (message.type === 'getGitHubToken') {
    (async () => {
      const token = await retrieveGitHubToken();
      sendResponse({ token: token || null });
    })();
    return true;
  }

  if (message.type === 'disconnectGitHub') {
    (async () => {
      await revokeSession('github');
      await chrome.storage.local.remove(['cachedPRs', 'prCacheTime', 'notifiedPRKeys', 'seenPRIds']);
      sendResponse({ success: true });
    })();
    return true;
  }

  // ---- PR CACHING MESSAGE HANDLERS ----
  if (message.type === 'cachePRs') {
    chrome.storage.local.set({
      cachedPRs: message.prs,
      prCacheTime: Date.now(),
    }, () => {
      sendResponse({ success: true });
    });
    return true;
  }

  if (message.type === 'getCachedPRs') {
    chrome.storage.local.get(['cachedPRs', 'prCacheTime'], (data) => {
      sendResponse({
        prs: data.cachedPRs || null,
        cacheTime: data.prCacheTime || null,
      });
    });
    return true;
  }
});
