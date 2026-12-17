'use strict';

const adminPath = '/admin';
const adminRouteId = /^(?:[1-9][0-9]{0,17}|pending-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
let hpmaFrameRevoked = false;

function adminWorkspaceHash(hash) {
  if (hash === '') return '';
  if (typeof hash !== 'string' || hash.length > 4096) return null;
  const match = /^#(board|graph)(?:\?([^#?]*))?$/.exec(hash);
  if (!match) return null;
  const [, view, search] = match;
  const input = new URLSearchParams(search);
  const output = new URLSearchParams();
  const expected = view === 'board' ? ['project', 'task'] : ['project', 'fact', 'node'];
  if ([...input.keys()].some(key => !expected.includes(key) || input.getAll(key).length !== 1)) return null;
  for (const key of expected) {
    if (!input.has(key)) continue;
    const value = input.get(key);
    if (!value || /[\u0000-\u001f\u007f]/u.test(value)) return null;
    if ((key === 'fact' || key === 'task') && !adminRouteId.test(value)) return null;
    if (key === 'project' && value.length > 400 || key === 'node' && value.length > 160) return null;
    output.set(key, value);
  }
  return '#' + view + (output.size ? '?' + output : '');
}

function adminWorkspaceHref(hash) {
  return adminPath + (adminWorkspaceHash(hash) ?? '');
}

function workspaceParent() {
  if (hpmaFrameRevoked) return null;
  try {
    return window.parent !== window && window.parent.location.origin === location.origin ? window.parent : null;
  } catch {
    return null;
  }
}

function revokeHpmaFrame() {
  hpmaFrameRevoked = true;
  window.loseWorkspaceAccess?.();
}

function setFrameRoute(mode, state, title, hash) {
  if (hpmaFrameRevoked) return;
  const route = adminWorkspaceHash(hash);
  if (route === null || route === location.hash) return;
  const parent = workspaceParent();
  if (!parent) {
    history[mode + 'State'](state, title, route || location.pathname);
    return;
  }
  // A child history entry also occupies the tab's Back stack. Use the parent
  // for navigation and keep the frame URL in step without adding an entry.
  const from = adminWorkspaceHash(location.hash) ?? '';
  history.replaceState(state, title, route || location.pathname);
  parent.postMessage({type: 'hpma.workspace.route', mode, from, hash: route}, location.origin);
}

function pushFrameRoute(state, title, hash) { setFrameRoute('push', state, title, hash); }
function replaceFrameRoute(state, title, hash) { setFrameRoute('replace', state, title, hash); }

function frameRouteBack() {
  if (hpmaFrameRevoked) return;
  const parent = workspaceParent();
  if (!parent) { history.back(); return; }
  parent.postMessage({type: 'hpma.workspace.route', mode: 'back', from: adminWorkspaceHash(location.hash) ?? ''}, location.origin);
}

function listenForAdminRoute() {
  window.addEventListener('message', event => {
    const parent = workspaceParent();
    if (!parent || event.source !== parent || event.origin !== location.origin ||
        event.data?.type !== 'hpma.workspace.route-sync' || event.ports.length !== 0) return;
    const route = adminWorkspaceHash(event.data.hash);
    if (route === null || route === location.hash) return;
    const oldURL = location.href;
    history.replaceState(history.state, '', route || location.pathname);
    window.dispatchEvent(new HashChangeEvent('hashchange', {oldURL, newURL: location.href}));
  });
}

function requestFromAdmin(path, opts = {}) {
  const {signal} = opts;
  if (signal?.aborted) return Promise.reject(signal.reason);
  const receipt = /^\/api\/board\?history=([0-9a-f]{16})$/.exec(path);
  const parent = workspaceParent();
  if (!parent || (!receipt && !['/api/board', '/api/edit'].includes(path))) {
    return Promise.resolve(Response.json({error: 'Open HPMA from your website admin.'}, {status: 403}));
  }
  const operation = path === '/api/edit' ? 'edit' : 'board';
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const close = () => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      channel.port1.onmessage = null;
      channel.port1.close();
    };
    const abort = () => {
      // The owner relay may have committed this edit. A retry keeps the original operation ID.
      close();
      reject(signal.reason);
    };
    const timeout = setTimeout(() => {
      close();
      reject(Error('The admin session did not respond. Refresh before saving again.'));
    }, 35_000);
    signal?.addEventListener('abort', abort, {once: true});
    channel.port1.onmessage = event => {
      close();
      const {status, data} = event.data || {};
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        reject(Error('The workspace returned an invalid response.'));
        return;
      }
      try { resolve(Response.json(data, {status})); }
      catch { reject(Error('The workspace returned an invalid response.')); }
    };
    try {
      const body = receipt ? JSON.stringify({history: receipt[1]}) : opts.body || '{}';
      parent.postMessage({type: 'hpma.workspace.request', operation, body}, location.origin, [channel.port2]);
    } catch (error) {
      close();
      channel.port2.close();
      reject(error);
    }
  });
}

// Parent-only module. The sync script stops the public iframe source here.

const framePath = '/admin/hpma-ui/index.html';
const hpmaPendingSaveKey = 'hpma.submitted.v1:' + framePath;

function watchAdminOwner(client, subscribe, isOwner, onChange, browser = window) {
  let listening = true;
  let owner, identity, previous;
  const unsubscribe = subscribe(client, user => {
    if (!listening || user !== client.currentUser) return;
    const nextIdentity = isOwner(user) ? user.uid + '\n' + user.email : '';
    if (!nextIdentity || (identity && nextIdentity !== identity)) {
      owner?.abort();
      owner = undefined;
      // The host redirects index.html to its containing directory. Older tabs
      // can retain either pathname, even after the workspace frame unmounts.
      for (const key of [hpmaPendingSaveKey, hpmaPendingSaveKey.replace(/index\.html$/, '')]) {
        try { browser.sessionStorage.removeItem(key); }
        catch { /* Session storage can be disabled. */ }
      }
    }
    identity = nextIdentity;
    if (identity && !owner) owner = new AbortController();
    const ownerSignal = owner?.signal ?? null;
    if (previous?.user === user && previous?.ownerSignal === ownerSignal) return;
    previous = {user, ownerSignal};
    onChange(previous);
  });
  return () => {
    listening = false;
    unsubscribe();
  };
}

function bindAdminWorkspace(frame, getToken, browser = window, ownerSignal, isCurrentOwner = () => true) {
  if (ownerSignal?.aborted) return () => {};
  const {location, history} = browser;
  const controller = new AbortController();
  const signal = controller.signal;
  const active = () => !signal.aborted && isCurrentOwner();
  const parentHash = () => adminWorkspaceHash(location.hash) ?? '';
  const sync = () => {
    if (!active()) return;
    frame.contentWindow?.postMessage({type: 'hpma.workspace.route-sync', hash: parentHash()}, location.origin);
  };
  const receive = async event => {
    const frameWindow = frame.contentWindow;
    if (!active() || !frameWindow || event.origin !== location.origin || event.source !== frameWindow) return;
    const message = event.data;
    if (message?.type === 'hpma.workspace.route' && event.ports.length === 0) {
      const {mode} = message;
      if (!['push', 'replace', 'back'].includes(mode)) return;
      const hash = mode === 'back' ? '' : adminWorkspaceHash(message.hash);
      const from = adminWorkspaceHash(message.from);
      if (hash === null || from === null || (mode !== 'back' && hash === parentHash())) return;
      if (from !== parentHash()) { sync(); return; }
      if (mode === 'back') {
        if (history.state?.hpmaWorkspaceEntry) history.back();
        return;
      }
      const state = mode === 'push' ? {...history.state, hpmaWorkspaceEntry: true} : history.state;
      history[mode + 'State'](state, '', adminWorkspaceHref(hash));
      return;
    }
    if (message?.type !== 'hpma.workspace.request' || event.ports.length !== 1) return;
    const {operation, body} = message;
    const port = event.ports[0];
    try {
      const limit = operation === 'board' ? 256 : 128_000;
      if (!['board', 'edit'].includes(operation) || typeof body !== 'string' ||
          body.length > limit || new TextEncoder().encode(body).length > limit) {
        port.postMessage({status: 400, data: {error: 'Invalid workspace request.'}});
        return;
      }
      const token = await getToken();
      if (!active()) return;
      if (!token) {
        port.postMessage({status: 403, data: {error: 'Sign in as the website owner.'}});
        return;
      }
      const response = await browser.fetch('/api/admin/' + operation, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
        headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token}, body
      });
      const data = await response.json();
      if (active()) port.postMessage({status: response.status, data});
    } catch {
      if (active()) port.postMessage({status: 502, data: {error: operation === 'edit' ?
        'Could not confirm the save. Refresh before trying again.' : 'Could not load the workspace.'}});
    } finally {
      port.close();
    }
  };

  browser.addEventListener('message', receive);
  browser.addEventListener('popstate', sync);
  browser.addEventListener('hashchange', sync);
  frame.addEventListener('load', sync);
  const source = framePath + parentHash();
  if (frame.getAttribute('src') === source) sync();
  else frame.src = source;
  const stop = () => {
    controller.abort();
    browser.removeEventListener('message', receive);
    browser.removeEventListener('popstate', sync);
    browser.removeEventListener('hashchange', sync);
    frame.removeEventListener('load', sync);
    ownerSignal?.removeEventListener('abort', revoke);
  };
  const revoke = () => {
    stop();
    frame.hidden = true;
    try { frame.contentWindow?.revokeHpmaFrame?.(); }
    catch { /* A destination outside this origin cannot be the HPMA workspace. */ }
  };
  ownerSignal?.addEventListener('abort', revoke, {once:true});
  return stop;
}

export {adminWorkspaceHash, adminWorkspaceHref, bindAdminWorkspace, hpmaPendingSaveKey, watchAdminOwner,
  pushFrameRoute, replaceFrameRoute, frameRouteBack, listenForAdminRoute, requestFromAdmin, revokeHpmaFrame};
