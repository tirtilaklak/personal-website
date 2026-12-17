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


listenForAdminRoute();

const $ = id => document.getElementById(id);
const dateFields = {valid_from: 'Valid from', valid_until: 'Valid until', last_verified: 'Last verified'};
let board, edit, newestRequest = 0, saving = false, lastRefreshFailed = false;
let needsRepaint = false;
const repaintStatus = 'View couldn’t update';
let {view, project} = readRoute(location.hash);
let taskMode = 'board';
let routedTaskId;
let query = '', stateFilter = '';
const startCase = text => String(text || '').replace(/^./u, c => c.toUpperCase());
const count = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const has = (text, part) => String(text ?? '').toLowerCase().includes(part.toLowerCase());
const clip = (text, length) => text.length > length ? text.slice(0, length - 1).trimEnd() + '…' : text;

function el(tag, cls, value) {
  const item = document.createElement(tag);
  if (cls) item.className = cls;
  if (value !== undefined) item.textContent = value;
  return item;
}
function button(label, cls, handler) {
  const item = el('button', cls, label);
  item.type = 'button';
  item.addEventListener('click', handler);
  return item;
}
function option(label, value) {
  return new Option(label, value);
}
function sectionTitle(title, n) {
  const heading = el('div', 'section-title');
  heading.append(el('h2', '', title));
  if (n !== undefined) heading.append(el('span', 'number', n));
  return heading;
}
function note(value) { return el('p', 'quiet', value); }
function empty(value) { return el('p', 'empty', value); }

function routeLink(label, cls, destination, scope) {
  const a = el('a', cls, label);
  a.href = adminWorkspaceHref(routeHash(destination, scope));
  a.onclick = event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setView(destination, {project: scope});
  };
  return a;
}

function normalize(model) {
  if (!model || !model.revision || !Array.isArray(model.projects) ||
      !Array.isArray(model.tasks) || !Array.isArray(model.facts)) throw Error('The workspace returned an incomplete board.');
  const extras = model.extras || {};
  const projects = [...new Set([...model.projects, ...(extras.projects || [])])];
  return {...model, projects, entities: model.entities || extras.entities || [], unassigned: model.unassigned || extras.unassigned || []};
}
async function api(path, opts) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 22_000);
  try {
    return await apiResponse(path, {...opts, signal: controller.signal});
  } catch (error) {
    if (controller.signal.aborted) throw Error('The workspace took too long to respond.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
async function apiResponse(path, opts) {
  const response = await requestFromAdmin(path, opts);
  if (response.redirected || (response.ok && !response.headers.get('content-type')?.includes('application/json')))
    throw Object.assign(Error('Sign in to open your workspace.'), {status:401});
  const data = await response.json().catch(error => {
    if (opts.signal.aborted) throw error;
    return {};
  });
  if (!response.ok) {
    const message = typeof data.error === 'string' ? data.error : data.error?.message || data.message;
    const err = Error(message || 'The workspace could not complete this request.');
    err.status = response.status;
    err.code = data.code;
    throw err;
  }
  return data;
}
function notify(message, error = false) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
  $('notice').classList.toggle('error', error);
  delete $('notice').dataset.repaint;
}
function syncStatus(label, ok = false) {
  if (ok && typeof navigator !== 'undefined' && navigator.onLine === false) {
    label = 'Offline';
    ok = false;
  }
  $('sync-label').textContent = label;
  $('sync-label').classList.toggle('online', ok);
}
function repaintWorkspace({confirmedSave = false} = {}) {
  try {
    render();
  } catch (error) {
    needsRepaint = true;
    console.error('The workspace view could not be updated.', error);
    syncStatus(repaintStatus);
    notify(confirmedSave ? 'Saved to the cloud. The view couldn’t update.' : 'The workspace view couldn’t update.', true);
    const banner = $('notice');
    banner.dataset.repaint = 'true';
    banner.append(document.createTextNode(' '), button('Refresh view', 'text-button', () =>
      !saving && refresh().catch(() => {})));
    requestAnimationFrame(() => {
      if (banner.dataset.repaint) banner.scrollIntoView({block:'center'});
    });
    return false;
  }
  if (needsRepaint) {
    needsRepaint = false;
    if ($('notice').dataset.repaint) notify('');
    if (lastRefreshFailed) syncStatus('Couldn’t refresh');
    else reflectCloudCheck();
  }
  return true;
}
async function refresh({quiet = false} = {}) {
  const request = ++newestRequest;
  if (!quiet) syncStatus(board ? 'Refreshing…' : 'Opening workspace…');
  try {
    const model = normalize(await api('/api/board'));
    if (request !== newestRequest) return board;
    const changed = model.revision !== board?.revision;
    board = model;
    if (lastRefreshFailed) notify('');
    lastRefreshFailed = false;
    loadSubmittedSave();
    if (changed || needsRepaint) repaintWorkspace();
    savedInCloud();
    await confirmAfterRead();
    return board;
  } catch (err) {
    if (request === newestRequest) {
      lastRefreshFailed = true;
      syncStatus('Couldn’t refresh');
      if (err.status === 401 || err.status === 403) {
        loseWorkspaceAccess(err);
      } else {
        notify((board ? 'Showing the last board you opened. ' : '') + err.message + ' Use Refresh to try again.', true);
      }
    }
    throw err;
  } finally {
    $('content').setAttribute('aria-busy', 'false');
  }
}
function setView(next, {project: scope = project, fromHistory = false, fact, node, task, search = ''} = {}) {
  if (!Object.hasOwn(views, next)) return;
  if (scope && board && !board.projects.includes(scope)) scope = '';
  if (scope !== project || (view === 'graph' && next !== 'graph')) {
    if (typeof resetGraph === 'function') resetGraph();
  }
  const changed = next !== view || scope !== project;
  view = next;
  project = scope;
  if (changed || (fromHistory && next === 'graph')) {
    stateFilter = '';
    query = $('search').value = search;
  }
  const detail = !changed && fact === undefined && node === undefined && task === undefined ?
    readRoute(location.hash) : {fact, node, task};
  const route = routeHash(view, project, detail);
  if (!fromHistory && location.hash !== route) pushFrameRoute(null, '', route);
  repaintWorkspace();
  if (changed) {
    if (!fromHistory) window.scrollTo(0, 0);
    $('heading').focus({preventScroll: true});
  }
}
function setProject(name) {
  setView(view, {project: name});
}
function scopedFacts() { return board.facts.filter(f => !project || f.projects.includes(project)); }
function projectMark(name) {
  const words = name.replace(/([a-z])([A-Z])/gu, '$1 $2').trim().split(/\s+/u);
  const initials = words.slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase();
  const mark = el('span', 'project-mark', initials);
  mark.setAttribute('aria-hidden', 'true');
  // Stable across refreshes and additions, independent of the project's list position.
  let tone = 0;
  for (const letter of name) tone = (tone * 31 + letter.codePointAt(0)) >>> 0;
  mark.dataset.tone = String(tone % 7);
  return mark;
}
function projectMenu() {
  const nav = $('projects');
  nav.replaceChildren();
  $('side-projects').hidden = !board.projects.length;
  $('mobile-filter').hidden = !board.projects.length || (view === 'board' && !project);
  $('mobile-project').replaceChildren(option('All projects', ''),
    ...board.projects.map(name => option(name, name)));
  $('mobile-project').value = project;
  for (const name of board.projects) {
    const link = routeLink(name, 'project-link', view, name);
    link.prepend(projectMark(name));
    link.dataset.focusKey = 'project:' + name;
    if (name === project) link.setAttribute('aria-current', 'page');
    nav.append(link);
  }
}
function render() {
  const active = document.activeElement;
  const focusKey = active?.dataset.focusKey;
  const available = !!board;
  if (available && project && !board.projects.includes(project)) {
    project = '';
    replaceFrameRoute(null, '', routeHash(view, project, readRoute(location.hash)));
  }
  $('primary').hidden = !available;
  $('quick-fact').hidden = !available || view !== 'board';
  $('secondary').hidden = !available || view !== 'board' || !board.projects.length;
  $('toolbar').hidden = !available;
  $('side-projects').hidden = true;
  $('mobile-filter').hidden = true;
  $('summary').hidden = !available;
  $('summary').textContent = '';
  document.body.classList.toggle('has-board', available);
  for (const v of Object.keys(views)) $('nav-' + v).setAttribute('aria-pressed', String(view === v));
  $('heading').textContent = available && view === 'board' && project ? project : views[view];
  $('breadcrumb').replaceChildren();
  if (available && project) {
    $('breadcrumb').append(routeLink(views[view], 'crumb-link', view, ''),
      el('span', 'crumb-divider', '/'), el('span', 'crumb-current', project));
  } else $('breadcrumb').append(el('span', 'crumb-current', 'Workspace'));
  document.title = 'HPMA · ' + $('heading').textContent;
  if (!board) {
    query = stateFilter = $('search').value = '';
    $('tools').replaceChildren();
    $('content').replaceChildren(); $('projects').replaceChildren(); $('mobile-project').replaceChildren();
    return;
  }
  projectMenu();
  const primary = view === 'graph' ? ['New fact', () => openFact()] :
    board.projects.length ? ['New task', () => openTask()] : ['New project', openProject];
  $('primary').textContent = primary[0];
  $('primary').onclick = primary[1];
  $('quick-fact').onclick = () => openFact();
  $('secondary').textContent = project ? 'Record decision' : 'New project';
  $('secondary').onclick = project ? () => openDecision(project) : openProject;
  const searchLabel = view === 'graph' ? 'Search names, facts and sources' :
    project ? 'Search tasks and facts' : 'Find projects, tasks and facts';
  $('search').placeholder = searchLabel;
  $('search').setAttribute('aria-label', searchLabel);
  $('tools').replaceChildren();
  $('content').replaceChildren();
  if (view === 'board') renderBoard(); else renderGraph();
  $('summary').hidden = !$('summary').textContent;
  applyTaskRoute();
  if (focusKey && !active.isConnected) {
    const replacement = [...document.querySelectorAll('[data-focus-key]')]
      .find(node => node.dataset.focusKey === focusKey);
    replacement?.focus({preventScroll: true});
  }
}

function boardPanel(title, cls = '', accessory) {
  const panel = el('section', 'board-panel ' + cls);
  const header = el('div', 'panel-title');
  header.append(el('h2', '', title));
  if (accessory) header.append(accessory);
  panel.append(header);
  return panel;
}
function arrow() {
  const node = el('span', 'row-arrow', '›');
  node.setAttribute('aria-hidden', 'true');
  return node;
}
function taskBadge(state) {
  return el('span', 'task-badge ' + (taskOrder.includes(state) ? state : ''), statuses[state] || startCase(state));
}
function taskRow(task, showProject, showStatus = true) {
  const row = privateGraphId.test(String(task.id)) ?
    boardDetailLink('', 'task-row', project, {task: String(task.id)}) :
    button('', 'task-row', () => openTask(task));
  row.dataset.focusKey = 'task:' + task.project + ':' + task.id;
  const copy = el('span', 'task-copy');
  copy.append(el('span', 'task-title', clip(task.brief, 200)));
  if (showProject) copy.append(el('span', 'card-meta', task.project || 'Unassigned'));
  row.append(copy);
  if (showStatus) row.append(taskBadge(task.state));
  row.append(arrow());
  return row;
}
function openTaskById(id, {project: scope = ''} = {}) {
  if (privateGraphId.test(String(id))) setView('board', {project: scope, task: String(id)});
}
function applyTaskRoute() {
  const route = readRoute(location.hash);
  const dialog = $('dialog');
  if (saving) return;
  if (view !== 'board' || !route.task) {
    if (routedTaskId && dialog.open) dialog.close();
    routedTaskId = undefined;
    return;
  }
  if (dialog.open && !routedTaskId) return;
  const task = resolveBoardTask(board, route.task, project);
  if (!task) {
    replaceFrameRoute(null, '', routeHash('board', project));
    if (routedTaskId && dialog.open) dialog.close();
    routedTaskId = undefined;
    notify('This task is unavailable in this view.', true);
    return;
  }
  const id = String(task.id);
  if (id !== route.task) replaceFrameRoute(null, '', routeHash('board', project, {task: id}));
  if (dialog.open && (routedTaskId === route.task || routedTaskId === id)) {
    routedTaskId = id;
    return;
  }
  routedTaskId = id;
  openTask(task);
}
function taskPanel(tasks, title) {
  const filter = stateFilter || (query ? 'all' : 'open');
  const options = [['open', 'Open tasks'], ['all', 'All tasks'], ...taskOrder.map(state => [state, statuses[state]])];
  if (!options.some(([value]) => value === filter)) options.push([filter, startCase(filter)]);
  const select = el('select', 'task-filter');
  select.id = 'task-filter';
  select.dataset.focusKey = 'task-filter';
  select.setAttribute('aria-label', 'Filter tasks by status');
  select.append(...options.map(([value, label]) => option(label, value)));
  select.value = filter;
  select.onchange = () => {
    stateFilter = select.value;
    repaintWorkspace();
    $('task-filter')?.focus({preventScroll: true});
  };
  const controls = el('div', 'task-controls');
  if (tasks.length) {
    const mode = el('div', 'task-mode');
    mode.setAttribute('role', 'group');
    mode.setAttribute('aria-label', 'Task layout');
    for (const [value, label] of [['board', 'Board'], ['list', 'List']]) {
      const toggle = button(label, '', () => {
        taskMode = value;
        repaintWorkspace();
      });
      toggle.dataset.focusKey = 'mode:' + value;
      toggle.setAttribute('aria-pressed', String(taskMode === value));
      mode.append(toggle);
    }
    controls.append(mode);
  }
  if (tasks.length || query) controls.append(select);
  const panel = boardPanel(title, 'task-panel', controls);
  const matching = visibleTasks(tasks, {filter, search: query});
  if (!matching.length) {
    const label = query ? 'No tasks match this search.' :
      filter === 'open' ? 'No open tasks.' : 'No tasks with this status.';
    panel.append(empty(label));
    return panel;
  }
  const states = [...new Set([...taskOrder, ...matching.map(task => task.state)])];
  const lanes = taskMode === 'board' ? el('div', 'kanban-lanes') : null;
  for (const state of states) {
    const rows = matching.filter(task => task.state === state);
    if (!rows.length) continue;
    if (lanes) {
      const lane = el('section', 'kanban-lane');
      const heading = el('h3', 'lane-heading');
      heading.append(taskBadge(state), el('span', 'lane-count', rows.length));
      lane.append(heading, ...rows.map(task => taskRow(task, !project, false)));
      lanes.append(lane);
    } else {
      const list = el('div', 'task-list');
      list.append(...rows.map(task => taskRow(task, !project)));
      panel.append(list);
    }
  }
  if (lanes) panel.append(lanes);
  return panel;
}
function briefControl(group, compact = false) {
  const {name, tasks, highlights, decisions} = group;
  const copy = button(compact ? 'Copy brief' : 'Copy project brief', 'text-button copy-brief',
    () => copyBrief(formatProjectBrief(name, tasks, highlights, decisions[0])));
  copy.title = 'Copy open tasks, the latest decision and outcome, and saved facts for ' + name;
  if (compact) {
    copy.setAttribute('aria-label', 'Copy brief for ' + name);
    copy.dataset.focusKey = 'brief:' + name;
  }
  return copy;
}
function projectDirectory(groups) {
  const list = el('div', 'directory-list');
  for (const group of groups) {
    const {name, open, facts} = group;
    const card = el('article', 'project-card');
    const row = routeLink('', 'project-row', 'board', name);
    row.dataset.focusKey = 'directory:' + name;
    const title = el('h2', 'project-name');
    title.append(projectMark(name), el('span', '', name));
    row.append(title);
    const preview = projectPreview(group);
    if (preview) {
      const caption = el('span', 'preview-label');
      if (open.length) {
        caption.append(taskBadge(open[0].state));
        if (open.length > 1) caption.append(el('span', 'card-meta', open.length + ' open'));
      } else caption.textContent = preview.label;
      row.append(caption, el('span', 'preview-text', clip(preview.text, 180)));
    } else row.append(note(facts.length ? 'No current notes or decisions.' : 'No facts saved yet.'));
    const actions = el('div', 'project-actions');
    const graph = routeLink(count(facts.length, 'fact'), 'text-button fact-count', 'graph', name);
    graph.title = 'Open the context graph for ' + name;
    graph.setAttribute('aria-label', graph.title + ' · ' + graph.textContent);
    graph.dataset.focusKey = 'map:' + name;
    graph.prepend($('nav-graph').querySelector('svg').cloneNode(true));
    actions.append(graph);
    if (preview) actions.append(briefControl(group, true));
    else {
      const add = button('Add fact', 'text-button', () => openFact(undefined, name));
      add.setAttribute('aria-label', 'Add fact to ' + name);
      actions.append(add);
    }
    card.append(row, actions);
    list.append(card);
  }
  return list;
}
async function copyBrief(text) {
  try {
    await navigator.clipboard.writeText(text);
    notify('Project brief copied.');
  } catch {
    if (!board) return;
    formStart('Copy project brief', 'viewTask');
    const input = field($('fields'), 'Copy the selected text.', 'project-brief', text, {type: 'textarea'});
    input.readOnly = true;
    input.rows = 12;
    $('submit').hidden = true;
    showForm();
    input.focus();
    input.select();
  }
}
function boardDetailLink(label, cls, name, {fact, task}) {
  const link = el('a', cls, label);
  const hash = routeHash(task ? 'board' : 'graph', name, {fact, task});
  link.href = typeof adminWorkspaceHref === 'function' ? adminWorkspaceHref(hash) : hash;
  link.target = '_top';
  link.onclick = event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (task) openTaskById(task, {project: name});
    else openGraph({project: name, fact});
  };
  return link;
}
function boardFactRow(fact, model) {
  const name = project || (fact.projects.length === 1 ? fact.projects[0] : '');
  const row = boardDetailLink('', 'project-fact', name, {fact: graphId(fact)});
  row.dataset.focusKey = 'fact:' + fact.id;
  const copy = el('span', 'task-copy');
  copy.append(el('span', 'claim', clip(model ? graphFactTitle(fact, model) : graphClaim(fact), 190)));
  const meta = [];
  if (model) {
    const status = graphStatus(fact, model.today);
    if (['expired','scheduled'].includes(status)) meta.push(graphDateStates[status]);
    if (model.decisionsById.has(graphId(fact))) meta.push('Decision');
    if (model.outcomesById.has(graphId(fact))) meta.push('Outcome');
    if (!project && fact.projects.length) meta.push(fact.projects.join(', '));
  }
  if (fact.source) meta.push(clip(fact.source, 90));
  if (meta.length) copy.append(el('span', 'card-meta', meta.join(' · ')));
  row.append(copy);
  return row;
}
function projectContext({highlights, decisions}) {
  const [latest, ...older] = decisions;
  if (!highlights.length && !latest) return null;
  const context = boardPanel('Project context', 'project-context');
  context.id = 'project-context';
  context.querySelector('h2').tabIndex = -1;
  if (latest) {
    const decision = el('div', 'decision-preview');
    decision.append(el('h3', 'minor-heading', 'Latest decision'));
    decision.append(el('p', 'decision-title', latest.title));
    if (latest.reason) decision.append(el('p', '', clip(latest.reason, 210)));
    if (latest.outcomes.length) {
      const outcome = latest.outcomes[0];
      const entry = el('p', 'outcome-preview');
      entry.append(el('strong', '', 'Outcome'), document.createTextNode(' ' + clip(outcome.object, 180)));
      decision.append(entry);
    }
    const links = el('div', 'decision-actions');
    links.append(boardDetailLink(latest.refs.length ? 'View evidence' : 'View decision',
      'text-button evidence-link', project, {fact: graphId(latest.fact)}));
    if (!latest.outcomes.length) {
      links.append(button('Record outcome', 'text-button', () => openOutcome(latest.fact)));
    }
    decision.append(links);
    context.append(decision);
    if (older.length) {
      const history = el('details', 'project-notes');
      history.append(el('summary', 'minor-heading', 'Earlier decisions (' + older.length + ')'));
      for (const entry of older) {
        history.append(boardDetailLink(entry.title, 'project-fact claim', project, {fact: graphId(entry.fact)}));
      }
      context.append(history);
    }
  }
  if (highlights.length) {
    const notes = el('div', 'project-notes');
    notes.append(el('h3', 'minor-heading', 'Saved facts'));
    for (const fact of highlights) notes.append(boardFactRow(fact));
    context.append(notes);
  }
  return context;
}
function renderBoardSearch(groups, tasks, today) {
  const content = $('content');
  const projects = project ? [] : groups.filter(group => has(group.name, query));
  const work = tasks.filter(task => taskSearch(task, query));
  const model = graphModel(board, {scope: project, query, today});
  if (projects.length) content.append(projectDirectory(projects));
  if (work.length) content.append(taskPanel(work, 'Matching tasks'));
  if (model.matches.length) {
    const more = button('See in graph', 'text-button', () => setView('graph', {search: query}));
    const panel = boardPanel(count(model.matches.length, 'matching fact'), 'matching-facts', more);
    for (const fact of [...model.matches].sort(model.newest).slice(0, 6)) panel.append(boardFactRow(fact, model));
    content.append(panel);
  }
  if (!projects.length && !work.length && !model.matches.length) {
    const reset = button('Clear search', 'text-button', () => {
      query = $('search').value = '';
      repaintWorkspace();
      $('search').focus();
    });
    const panel = boardPanel('No matches', '', reset);
    content.append(panel);
  }
}
function renderBoard() {
  const all = [...board.tasks, ...board.unassigned.map(task => ({...task, project: '', localOnly: true}))];
  const tasks = visibleTasks(all, {scope: project, filter: 'all'});
  const open = visibleTasks(tasks);
  const review = open.filter(task => task.state === 'review');
  const blocked = open.filter(task => task.state === 'blocked');
  const facts = scopedFacts();
  const today = graphToday();
  const groups = projectSummaries(project ? [project] : board.projects, tasks, facts, graphDecisionLedger(facts, project), today);
  $('summary').textContent = [
    project ? '' : count(board.projects.length, 'project'),
    count(facts.length, 'fact'),
    open.length ? count(open.length, 'open task') : '',
    review.length ? review.length + ' in review' : '',
    blocked.length ? blocked.length + ' blocked' : ''
  ].filter(Boolean).join(' · ');

  const content = $('content');
  if (project) {
    $('tools').append(briefControl(groups[0]), button('Open graph', 'text-button', () => openGraph({project})));
  }
  if (query) return renderBoardSearch(groups, tasks, today);
  if (project) {
    const context = projectContext(groups[0]);
    const split = context && tasks.length;
    const layout = el('div', 'board-layout' + (split ? ' split' : ''));
    if (tasks.length) layout.append(taskPanel(tasks, 'Tasks'));
    if (context) {
      if (split) $('tools').append(button('Project context', 'text-button jump-context', () => {
        context.scrollIntoView({block: 'start'});
        context.querySelector('h2').focus({preventScroll: true});
      }));
      layout.append(context);
    } else if (!tasks.length) {
      layout.append(empty(facts.length ? 'No current notes or decisions. Open the graph to see all facts.' :
        'Add a fact, decision or task to this project.'));
    }
    content.append(layout);
    return;
  }
  if (groups.length) content.append(projectDirectory(groups));
  else content.append(empty('Add a project to group its tasks and saved facts.'));
  if (all.length) {
    const panel = taskPanel(all, 'Tasks across projects');
    panel.id = 'workspace-tasks';
    content.append(panel);
  }
}

let graphUI;
let graphUnmount;
function resetGraph() {
  graphUnmount?.();
  graphUnmount = undefined;
  graphUI = undefined;
}
function graphState() {
  if (!graphUI || graphUI.scope !== project) {
    graphUnmount?.();
    graphUI = {scope: project, query, dates: 'all', focus: '', autoFocus: true, inspector: null, tab: 'facts', limit: 10,
      relatedLimit: 8, camera: {x: 0, y: 0, scale: 1}};
  } else if (graphUI.query !== query) {
    Object.assign(graphUI, {query, focus: '', autoFocus: true, inspector: null, limit: 10, relatedLimit: 8,
      projection: undefined, camera: {x: 0, y: 0, scale: 1}});
  }
  return graphUI;
}
function graphRouteState(state) {
  const route = readRoute(location.hash);
  const entering = state.route !== location.hash;
  if (entering) {
    state.route = location.hash;
    state.focus = route.node || '';
    state.inspector = route.fact ? {kind: 'fact', key: route.fact} : null;
    if (route.fact || route.node) state.dates = 'all';
    state.relatedLimit = 8;
    state.camera = {x: 0, y: 0, scale: 1};
  }
  const factKey = state.inspector?.kind === 'fact' && state.inspector.key;
  if (factKey) {
    const id = graphResolvedFactId(board, factKey);
    state.inspector.key = id;
    if (board.facts.some(fact => graphId(fact) === id && fact.relation === graphDecisionRelation)) {
      state.focus = '!decision:' + id;
      if (entering) state.tab = 'decisions';
    }
  }
  return entering && Boolean(route.fact);
}
function graphWriteRoute(state, detail) {
  const hash = routeHash('graph', project, detail);
  if (hash !== location.hash) pushFrameRoute(null, '', hash);
  state.route = hash;
}
function graphReveal(panel) {
  if (!panel) return;
  panel.focus({preventScroll: true});
  const top = panel.getBoundingClientRect().top;
  const margin = parseFloat(getComputedStyle(panel).scrollMarginTop) || 0;
  if (top < margin || top > window.innerHeight - 110) panel.scrollIntoView({block: 'start'});
}
function openGraph({project: name = project, fact, node} = {}) {
  setView('graph', {project: name, fact: fact ? String(fact) : '', node: node ? graphKey(node) : ''});
  if (!board || (!fact && !node)) return;
  const state = graphState();
  if (fact) {
    const id = graphResolvedFactId(board, String(fact));
    if (board.facts.some(f => graphId(f) === id && f.relation === graphDecisionRelation)) {
      state.tab = 'decisions';
      graphUpdate('inspector', {reveal: true});
    } else graphReveal($('atlas-inspector'));
  } else graphUpdate('node:' + graphKey(node));
}
function graphUpdate(control, {reveal = false, scroll = false} = {}) {
  renderGraph();
  if (control) {
    const item = [...$('content').querySelectorAll('[data-graph-control]'), ...$('tools').querySelectorAll('[data-graph-control]')]
      .find(candidate => candidate.dataset.graphControl === control && !candidate.disabled);
    (item || $('atlas-inspector') || $('atlas-map-heading'))?.focus({preventScroll: !scroll});
  }
  if (reveal) graphReveal($('atlas-inspector'));
}
function graphInspect(kind, key, {reveal = true, control = 'inspector', backTo} = {}) {
  const state = graphState();
  const previous = backTo && graphResolvedFactId(board, readRoute(location.hash).fact) === backTo;
  if (kind === 'fact') graphWriteRoute(state, {fact: key, node: state.focus.startsWith('!') ? '' : state.focus});
  else if (state.inspector?.kind === 'fact') graphWriteRoute(state, {node: state.focus.startsWith('!') ? '' : state.focus});
  if (kind === 'fact' && board.facts.some(fact => graphId(fact) === key && fact.relation === graphDecisionRelation)) {
    state.focus = '!decision:' + key;
    state.camera = {x: 0, y: 0, scale: 1};
  }
  state.inspector = {kind, key, backTo, previous};
  state.relatedLimit = 8;
  graphUpdate(control, {reveal});
}
function graphFocus(key, control) {
  const state = graphState();
  state.focus = key;
  state.inspector = null;
  state.relatedLimit = 8;
  state.camera = {x: 0, y: 0, scale: 1};
  const special = /^!(?:decision|outcome|evidence|value):(.+)$/.exec(key);
  graphWriteRoute(state, special ? {fact: special[1]} : {node: key});
  graphUpdate(control || ('node:' + key));
}
function graphOverview() {
  const state = graphState();
  state.focus = '';
  state.autoFocus = false;
  state.inspector = null;
  state.relatedLimit = 8;
  state.camera = {x: 0, y: 0, scale: 1};
  graphWriteRoute(state, {});
  graphUpdate('chooser');
}
function graphReturnToMap(control) {
  graphUpdate(control);
  const title = $('atlas-map-heading');
  if (title && title.getBoundingClientRect().top < 70) title.scrollIntoView({block: 'start'});
}
function graphBadge(kind, label) {
  const badge = el('span', 'atlas-kind', label || graphKinds[kind].label);
  badge.dataset.kind = kind;
  badge.prepend(graphIcon(kind));
  return badge;
}
function graphDateBadge(fact, model) {
  const status = graphStatus(fact, model.today);
  const badge = el('span', 'atlas-date', status === 'verified' ? 'Last verified ' + fact.last_verified : graphDateStates[status]);
  badge.dataset.status = status;
  return badge;
}
function graphSource(value) {
  const source = el('p', 'atlas-source');
  if (!value) {
    source.textContent = 'No source saved';
    return source;
  }
  let last = 0;
  for (const match of value.matchAll(/https?:\/\/[^\s<>"']+/gu)) {
    let raw = match[0].replace(/[.,;]+$/, '');
    while (raw.endsWith(')') && raw.split(')').length > raw.split('(').length) raw = raw.slice(0, -1);
    let url;
    try { url = new URL(raw); } catch { continue; }
    if (!['https:', 'http:'].includes(url.protocol)) continue;
    const link = el('a', '', raw);
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    source.append(document.createTextNode(value.slice(last, match.index)), link);
    last = match.index + raw.length;
  }
  source.append(document.createTextNode(value.slice(last)));
  return source;
}
function graphFactTitle(fact, model) {
  return model.decisionsById.get(graphId(fact))?.title ||
    (model.outcomesById.has(graphId(fact)) ? fact.object : graphClaim(fact));
}
function graphSection(name, ...items) {
  const part = el('section', 'atlas-inspector-section');
  part.append(el('h3', '', name), ...items);
  return part;
}
function graphNodeTitle(node) {
  const heading = el('div', 'atlas-inspector-name');
  const text = el('h3', '', node.name);
  heading.append(graphBadge(node.kind), text);
  return heading;
}
function graphProjectLinks(fact) {
  const group = el('div', 'atlas-project-links');
  if (!fact.projects.length) return group;
  for (const name of fact.projects) {
    const disabled = project === name;
    const item = disabled ? el('span', 'atlas-project-chip', name) :
      button(name, 'atlas-project-chip', () => openGraph({project: name, fact: fact.id}));
    group.append(item);
  }
  return group;
}
function graphCopyLink(detail) {
  const group = el('div', 'atlas-copy-link');
  const status = el('p', 'atlas-evidence-version');
  status.setAttribute('role', 'status');
  const copy = button('Copy link', 'button', async () => {
    const canonical = new URL(adminPath, location.origin);
    canonical.hash = routeHash('graph', project, detail);
    const url = canonical.href;
    try {
      await navigator.clipboard.writeText(url);
      status.textContent = 'Private link copied. Owner sign-in required.';
    } catch {
      let input = group.querySelector('input');
      if (!input) {
        input = el('input');
        input.type = 'url';
        input.readOnly = true;
        input.setAttribute('aria-label', 'Private record link');
        group.append(input);
      }
      input.value = url;
      status.textContent = 'Copy this address. Owner sign-in required.';
      input.focus();
      input.select();
    }
  });
  copy.title = 'Owner sign-in required';
  group.append(copy, status);
  return group;
}
function graphRecordButton(fact, model, caption, label, backTo) {
  const id = graphId(fact);
  const item = button('', 'atlas-record-button', () => graphInspect('fact', id, {backTo}));
  const copy = el('span', 'atlas-record-copy');
  if (caption) copy.append(el('span', 'atlas-record-caption', caption));
  copy.append(el('span', 'atlas-record-title', label || graphFactTitle(fact, model)));
  item.append(copy, el('span', 'atlas-record-arrow', '↗'));
  item.lastChild.setAttribute('aria-hidden', 'true');
  return item;
}
function graphInspectFact(fact, model, panel, returnLink) {
  const id = graphId(fact), decision = model.decisionsById.get(id), parent = model.outcomesById.get(id);
  const kind = decision ? 'decision' : parent ? 'outcome' : 'record';
  const heading = el('div', 'atlas-inspector-name');
  const badge = graphBadge(kind, decision ? 'Decision' : parent ? 'Outcome' : graphFactLabel(fact));
  const longClaim = !decision && !parent && fact.object.length > 160;
  const title = el('h3', '', longClaim ? fact.subject + ' ' + fact.relation : graphFactTitle(fact, model));
  heading.append(badge, title);
  if (longClaim) heading.append(el('p', 'atlas-fact-copy', fact.object));
  panel.append(heading);
  if (returnLink?.backTo && model.decisionsById.has(returnLink.backTo)) {
    panel.append(button('Back to decision', 'text-button', () => {
      if (returnLink.previous) frameRouteBack();
      else graphInspect('fact', returnLink.backTo);
    }));
  }
  if (decision?.reason) panel.append(graphSection('Stated reason', el('p', 'atlas-fact-copy', decision.reason)));
  if (!decision && !parent) {
    const endpoints = model.claims.get(id) || [];
    const names = endpoints.map(key => model.nodes.get(key)).filter(node => node && node.kind !== 'value');
    if (names.length) {
      const group = el('div', 'atlas-project-links');
      for (const node of new Set(names)) group.append(button('Focus ' + node.name, 'atlas-project-chip', () => graphFocus(node.key)));
      panel.append(group);
    }
  }
  if (parent) panel.append(graphSection('Decision', graphRecordButton(parent.fact, model, graphFactLabel(parent.fact), parent.title)));
  panel.append(graphSection('Source', graphSource(fact.source)));
  if (fact.projects.length) panel.append(graphSection('Projects', graphProjectLinks(fact)));
  const dates = el('dl', 'atlas-date-details');
  for (const [key, label] of Object.entries(graphDateFields)) {
    if (!fact[key]) continue;
    if (key === 'last_verified' && graphStatus(fact, model.today) === 'verified') continue;
    const time = el('time', '', fact[key]);
    time.dateTime = fact[key];
    const value = el('dd');
    value.append(time);
    dates.append(el('dt', '', label), value);
  }
  const dateSection = graphSection('Validity', graphDateBadge(fact, model));
  if (dates.childElementCount) dateSection.append(dates);
  panel.append(dateSection);
  if (decision) panel.append(graphInspectDecision(decision, model));
  const actions = el('div', 'atlas-inspector-actions');
  const edit = button('Edit fact', 'button', () => openFact(fact));
  edit.dataset.graphControl = 'edit:' + id;
  actions.append(edit);
  if (decision && typeof openOutcome === 'function') actions.append(button('Record outcome', 'button primary', () => openOutcome(fact)));
  if (privateGraphId.test(id)) actions.append(graphCopyLink({fact: id}));
  panel.append(actions);
}
function graphInspectDecision(decision, model) {
  const ledger = el('div', 'atlas-decision-trace');
  const evidence = graphSection('Evidence');
  if (!decision.refs.length) evidence.append(el('p', 'atlas-fact-copy', 'No evidence IDs recorded'));
  for (const ref of decision.refs) {
    const fact = model.factsById.get(ref.id);
    if (!fact || graphId(decision.fact) === ref.id || !fact.projects.includes(decision.fact.subject)) {
      const missing = el('div', 'atlas-evidence-issue');
      missing.append(el('span', '', 'Fact #' + ref.id), el('span', '', 'Unavailable in this project'));
      evidence.append(missing);
      continue;
    }
    const row = el('div', 'atlas-evidence-row');
    row.append(graphRecordButton(fact, model, graphFactLabel(fact), undefined, graphId(decision.fact)));
    const tags = el('div', 'atlas-evidence-tags');
    const status = graphStatus(fact, model.today);
    if (status !== 'unspecified') tags.append(graphDateBadge(fact, model));
    if (!fact.source) tags.append(el('span', 'atlas-evidence-warning', 'No source saved'));
    if (ref.signature) {
      const version = el('span', 'atlas-evidence-version');
      version.setAttribute('role', 'status');
      tags.append(version);
      graphClaimSignature(fact).then(signature => {
        if (!version.isConnected) return;
        const changed = signature !== ref.signature;
        version.textContent = changed ? 'Changed since decision' : 'Matches cited version';
        if (changed) version.classList.add('atlas-evidence-warning');
        const previous = changed && board.evidenceVersions?.[ref.signature];
        if (previous) row.append(graphPreviousEvidence(previous));
        else if (changed && board.historyAfter && typeof loadEvidenceVersion === 'function') {
          const status = el('p', 'atlas-evidence-version');
          status.setAttribute('role', 'status');
          const load = button('Load cited version', 'text-button', async () => {
            load.disabled = true;
            status.textContent = 'Loading cited version…';
            try {
              const earlier = await loadEvidenceVersion(ref.signature);
              if (!row.isConnected) return;
              if (earlier) {
                const detail = graphPreviousEvidence(earlier);
                detail.open = true;
                load.replaceWith(detail);
                status.textContent = '';
                detail.querySelector('summary').focus();
              } else {
                status.textContent = 'Cited version unavailable.';
              }
            } catch {
              if (row.isConnected) status.textContent = 'Couldn’t load the cited version. Try again.';
            } finally {
              load.disabled = false;
            }
          });
          const supplement = el('div', 'atlas-cited-version');
          supplement.append(load, status);
          row.append(supplement);
        }
      }).catch(() => { if (version.isConnected) version.textContent = 'Version could not be checked'; });
    } else tags.append(el('span', 'atlas-evidence-version', 'Version not recorded'));
    if (tags.childElementCount) row.append(tags);
    evidence.append(row);
  }
  ledger.append(evidence);
  const outcomes = graphSection('Outcomes');
  if (!decision.outcomes.length) outcomes.append(el('p', 'atlas-fact-copy', 'No outcome recorded'));
  for (const outcome of decision.outcomes) outcomes.append(graphRecordButton(outcome, model, graphFactLabel(outcome), outcome.object));
  ledger.append(outcomes);
  const peers = model.decisions.filter(entry => entry.fact.subject === decision.fact.subject);
  const index = peers.indexOf(decision);
  if (peers.length > 1) {
    const navigation = el('div', 'atlas-decision-navigation');
    if (index > 0) navigation.append(button('← Newer decision', 'text-button', () => graphInspect('fact', graphId(peers[index - 1].fact))));
    if (index < peers.length - 1) navigation.append(button('Older decision →', 'text-button', () => graphInspect('fact', graphId(peers[index + 1].fact))));
    ledger.append(navigation);
  }
  return ledger;
}
function graphPreviousEvidence(fact) {
  const historic = el('details', 'atlas-cited-version');
  historic.append(el('summary', '', 'Cited version'), el('p', 'atlas-fact-copy', graphClaim(fact)), graphSource(fact.source));
  return historic;
}
function graphEdgeButton(edge, node) {
  const incoming = edge.to === node && edge.from !== node;
  const other = incoming ? edge.from : edge.to;
  const item = button('', 'atlas-record-button', () => graphInspect('edge', edge.key));
  const kind = graphKinds[other.kind];
  const icon = el('span', 'atlas-small-symbol');
  icon.dataset.kind = other.kind;
  icon.append(graphIcon(other.kind));
  const text = el('span', 'atlas-record-copy');
  text.append(el('span', 'atlas-record-caption', (incoming ? '← ' : '→ ') + edge.relation),
    el('span', 'atlas-record-title', other.name));
  item.append(icon, text, el('span', 'atlas-record-arrow', '↗'));
  item.lastChild.setAttribute('aria-hidden', 'true');
  item.title = kind.label + ' · ' + other.name;
  return item;
}
function graphInspectNode(node, model, panel, state) {
  panel.append(graphNodeTitle(node));
  if (node.project) panel.append(routeLink('Open project board', 'atlas-control', 'board', node.project));
  if (node.project && node.project !== project) {
    const scope = button('Show project only', 'atlas-control atlas-project-focus', () => openGraph({project: node.project, node: node.name}));
    panel.append(scope);
  }
  if (node.entity?.aliases.length) {
    panel.append(graphSection('Also saved as', el('p', 'atlas-fact-copy', node.entity.aliases.join(' · '))));
  }
  const groups = [
    ['Relationships', node.relations.map(edge => () => graphEdgeButton(edge, node))],
    [node.kind === 'project' ? 'Linked facts' : 'Records', node.linked.map(fact => () => graphRecordButton(fact, model, graphFactLabel(fact)))],
    ['Mentions', node.mentions.map(fact => () => graphRecordButton(fact, model, graphFactLabel(fact)))]
  ];
  let rest = state.relatedLimit, row = 0;
  for (const [heading, items] of groups) {
    if (!items.length || !rest) continue;
    const visible = items.slice(0, rest);
    panel.append(graphSection(heading, ...visible.map(make => {
      const item = make();
      item.dataset.graphControl = 'connection-item:' + row++;
      return item;
    })));
    rest -= visible.length;
  }
  if (groups.reduce((sum, [, items]) => sum + items.length, 0) > state.relatedLimit) {
    const more = button('Show more connections', 'text-button', () => {
      const next = state.relatedLimit;
      state.relatedLimit += 12;
      graphUpdate('connection-item:' + next, {scroll: true});
    });
    panel.append(more);
  }
  if (node.key.length <= 160) panel.append(graphCopyLink({node: node.key}));
}
function graphInspectEdge(edge, model, panel) {
  const heading = el('div', 'atlas-inspector-name');
  heading.append(el('span', 'atlas-record-caption', 'Relationship'), el('h3', '', edge.relation));
  panel.append(heading);
  const endpoints = el('div', 'atlas-inspector-endpoints');
  const fromName = edge.from.kind === 'evidence' ? 'Evidence' : edge.from.kind === 'decision' ? 'Decision' : 'Subject';
  const toName = edge.to.kind === 'decision' ? 'Decision' : edge.to.kind === 'outcome' ? 'Outcome' : 'Object';
  for (const [direction, node] of [[fromName, edge.from], [toName, edge.to]]) {
    endpoints.append(el('span', 'atlas-record-caption', direction));
    endpoints.append(button(node.name, 'atlas-control', () => graphFocus(node.key)));
  }
  panel.append(endpoints);
  const evidence = graphSection('Supporting facts');
  for (const fact of edge.facts) {
    const item = el('div', 'atlas-evidence-row');
    item.append(graphRecordButton(fact, model, graphFactLabel(fact)));
    item.append(graphSource(fact.source));
    if (graphStatus(fact, model.today) !== 'unspecified') item.append(graphDateBadge(fact, model));
    evidence.append(item);
  }
  panel.append(evidence);
  if (edge.facts.length === 1 && privateGraphId.test(graphId(edge.facts[0]))) {
    panel.append(graphCopyLink({fact: graphId(edge.facts[0])}));
  }
}
function graphInspector(model, focused, state) {
  const panel = el('aside', 'atlas-inspector');
  panel.id = 'atlas-inspector';
  panel.tabIndex = -1;
  panel.dataset.graphControl = 'inspector';
  panel.setAttribute('aria-labelledby', 'atlas-inspector-heading');
  const header = el('div', 'atlas-inspector-header');
  const heading = el('h2', '', state.inspector || focused ? 'Inspector' : 'Explore');
  heading.id = 'atlas-inspector-heading';
  header.append(heading);
  if (state.inspector) {
    const close = button('×', 'atlas-control atlas-close', () => {
      state.inspector = null;
      if (state.focus.startsWith('!')) state.focus = '';
      graphWriteRoute(state, {node: state.focus});
      graphReturnToMap(state.focus ? 'node:' + state.focus : 'chooser');
    });
    close.setAttribute('aria-label', 'Close record');
    header.append(close);
  }
  panel.append(header);
  if (state.inspector?.kind === 'fact') {
    const fact = model.factsById.get(state.inspector.key);
    if (fact && (!project || fact.projects.includes(project))) graphInspectFact(fact, model, panel, state.inspector);
    else panel.append(el('p', 'atlas-fact-copy', 'This fact is unavailable in the current project.'));
  } else if (state.inspector?.kind === 'edge') {
    const edge = model.edges.find(item => item.key === state.inspector.key);
    if (edge) graphInspectEdge(edge, model, panel);
    else panel.append(el('p', 'atlas-fact-copy', 'This relationship is outside the current filters.'));
  } else if (focused?.fact) graphInspectFact(focused.fact, model, panel);
  else if (focused) graphInspectNode(focused, model, panel, state);
  else {
    const names = graphOverviewNodes(model, {limit: 10, scopedProject: project, query})
      .filter(node => node.kind !== 'project').slice(0, 4);
    if (names.length) {
      const list = graphSection('Suggested records', ...names.map(node => {
        const item = button('', 'atlas-record-button', () => graphFocus(node.key));
        const symbol = el('span', 'atlas-small-symbol');
        symbol.dataset.kind = node.kind;
        symbol.append(graphIcon(node.kind));
        const copy = el('span', 'atlas-record-copy');
        copy.append(el('span', 'atlas-record-title', node.name), el('span', 'atlas-record-caption', graphKinds[node.kind].label));
        item.append(symbol, copy);
        return item;
      }));
      panel.append(list);
    }
    const recent = model.decisions.find(item => model.matches.includes(item.fact));
    if (recent) panel.append(graphSection('Latest recorded decision', graphRecordButton(recent.fact, model, recent.fact.subject, recent.title)));
  }
  return panel;
}
function graphLedger(model, state) {
  const list = el('section', 'atlas-ledger');
  list.setAttribute('aria-labelledby', 'atlas-ledger-heading');
  const header = el('div', 'atlas-ledger-header');
  const heading = el('h2', '', 'Records');
  heading.id = 'atlas-ledger-heading';
  header.append(heading);
  const tabs = el('div', 'atlas-ledger-tabs');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'Record type');
  const matched = new Set(model.matches.map(graphId));
  const decisions = model.decisions.filter(decision => matched.has(graphId(decision.fact)) ||
    decision.outcomes.some(outcome => matched.has(graphId(outcome))));
  for (const [key, label, total] of [['facts', 'Facts', model.matches.length], ['decisions', 'Decisions', decisions.length]]) {
    const tab = button(label + ' · ' + total, 'atlas-control', () => {
      state.tab = key;
      state.limit = 10;
      graphUpdate('tab:' + key);
    });
    tab.dataset.graphControl = 'tab:' + key;
    tab.setAttribute('aria-pressed', String(state.tab === key));
    tabs.append(tab);
  }
  header.append(tabs);
  list.append(header);
  const records = state.tab === 'decisions' ? decisions.map(d => d.fact) : [...model.matches].sort(model.newest);
  for (const fact of records.slice(0, state.limit)) {
    const decision = model.decisionsById.get(graphId(fact));
    const outcome = model.outcomesById.has(graphId(fact));
    const row = button('', 'atlas-ledger-row', () => graphInspect('fact', graphId(fact)));
    row.dataset.graphControl = 'ledger-item:' + graphId(fact);
    const kind = decision ? 'decision' : outcome ? 'outcome' : 'record';
    const glyph = el('span', 'atlas-small-symbol');
    glyph.dataset.kind = kind;
    glyph.append(graphIcon(kind));
    const copy = el('span', 'atlas-record-copy');
    const title = el('span', 'atlas-ledger-title', graphFactTitle(fact, model));
    const meta = [graphFactLabel(fact), ...fact.projects];
    if (decision) meta.push(graphCount(decision.refs.length, 'evidence reference'), graphCount(decision.outcomes.length, 'outcome'));
    copy.append(title, el('span', 'atlas-ledger-meta', meta.join(' · ')));
    row.append(glyph, copy);
    if (graphStatus(fact, model.today) !== 'unspecified') row.append(graphDateBadge(fact, model));
    const arrow = el('span', 'atlas-ledger-arrow', '↗');
    arrow.setAttribute('aria-hidden', 'true');
    row.append(arrow);
    list.append(row);
  }
  if (!records.length) list.append(el('p', 'atlas-ledger-empty', 'No decisions match this view.'));
  if (records.length > state.limit) {
    const more = button('Show more ' + state.tab, 'button atlas-ledger-more', () => {
      const next = graphId(records[state.limit]);
      state.limit += 18;
      graphUpdate('ledger-item:' + next, {scroll: true});
    });
    list.append(more);
  }
  return list;
}
function renderGraph() {
  graphUnmount?.();
  graphUnmount = undefined;
  const state = graphState();
  const entered = graphRouteState(state);
  const today = graphToday();
  if (state.projection?.board !== board || state.projection.dates !== state.dates || state.projection.today !== today) {
    state.projection = {board, dates: state.dates, today, model: graphModel(board, {scope: project, query, dates: state.dates, today})};
  }
  const {model} = state.projection;
  $('search').placeholder = 'Search graph';
  const totals = graphCount(model.scopeCount, 'saved fact');
  $('summary').setAttribute('aria-live', 'polite');
  $('summary').textContent = (model.matches.length === model.scopeCount ? totals :
    graphNumber.format(model.matches.length) + ' of ' + totals) + ' · ' + (project || graphCount(board.projects.length, 'project'));
  $('tools').replaceChildren();
  const dates = el('select', 'atlas-date-select');
  dates.setAttribute('aria-label', 'Filter facts by date');
  dates.dataset.graphControl = 'dates';
  for (const [value, label] of Object.entries(graphTimeFilters)) dates.append(option(label, value));
  dates.value = state.dates;
  dates.onchange = () => {
    state.dates = dates.value;
    state.focus = '';
    state.inspector = null;
    state.limit = 10;
    state.camera = {x: 0, y: 0, scale: 1};
    graphWriteRoute(state, {});
    graphUpdate('dates');
  };
  $('tools').append(dates);
  const content = $('content');
  content.replaceChildren();
  const focusMatch = state.autoFocus && model.sorted.find(node =>
    query && [node.name, ...(node.entity?.aliases || [])].some(name => graphKey(name) === graphKey(query)));
  const starting = state.focus ? model.nodes.get(state.focus) : focusMatch;
  const focused = starting || null;
  if (!model.matches.length) {
    const message = query ? 'No facts match this search.' : state.dates !== 'all' ? 'No facts match this date filter.' : 'No facts saved here yet.';
    content.append(empty(message));
    if (state.inspector) content.append(graphInspector(model, focused, state));
    return;
  }
  const atlas = el('div', 'context-atlas');
  const map = graphMap(model, focused, state.inspector?.kind === 'edge' ? state.inspector.key : '', {
    focus: graphFocus,
    overview: graphOverview,
    details: () => {
      $('atlas-inspector').focus({preventScroll: true});
      $('atlas-inspector').scrollIntoView({block: 'start'});
    },
    inspectFact: fact => {
      const id = graphId(fact);
      const decision = focused?.fact && model.decisionsById.get(graphId(focused.fact));
      const linked = decision && (model.outcomesById.get(id) === decision || decision.refs.some(ref => ref.id === id));
      graphInspect('fact', id, {backTo: linked ? graphId(decision.fact) : undefined});
    },
    inspectEdge: edge => graphInspect('edge', edge.key)
  }, {scope: project, query, camera: state.camera, factId: state.inspector?.kind === 'fact' ? state.inspector.key : ''});
  atlas.append(map.surface, graphInspector(model, focused, state));
  content.append(atlas, graphLedger(model, state));
  graphUnmount = map.unmount;
  map.paint();
  if (entered) requestAnimationFrame(() => {
    if (atlas.isConnected && (!document.activeElement || document.activeElement === document.body || document.activeElement === $('heading'))) {
      graphReveal($('atlas-inspector'));
    }
  });
}

function field(parent, label, key, value = '', {type='text', required=false, choices, disabled=false}={}) {
  const wrap = el('label','field');
  wrap.append(el('span','',label));
  const input = el(choices ? 'select' : type === 'textarea' ? 'textarea' : 'input');
  if (choices) for (const s of choices) input.append(option(s,s));
  else if (type !== 'textarea') input.type = type;
  input.name = key; input.value = value || ''; input.required = required; input.disabled = disabled;
  wrap.append(input); parent.append(wrap);
  return input;
}
function formStart(title, type, row) {
  if (!lastRefreshFailed) notify('');
  edit = {type, original: row, revision: board.revision};
  if (type === 'approveTask') edit.reviewVersion = board.extras?.reviewVersions?.[row.id];
  $('fields').inert = false;
  $('dialog-title').textContent = title;
  $('fields').replaceChildren(); $('form-alert').replaceChildren(); $('form-alert').hidden = true;
  $('submit').textContent = 'Save'; $('submit').hidden = false; $('submit').disabled = false;
  $('cancel').disabled = false; $('close').disabled = false;
}
function showForm() {
  if (pendingSave && edit && edit.type !== 'viewTask' && edit.pendingId !== pendingSave.id) {
    edit = {type:'recoverSave',pendingId:pendingSave.id};
    $('dialog-title').textContent = 'Confirm your earlier save';
    $('fields').replaceChildren(note('The server did not confirm the last edit from this tab.'));
    $('submit').hidden = false; $('submit').disabled = false; $('submit').textContent = 'Confirm save';
  }
  if (!$('dialog').open) $('dialog').showModal();
}
function openFact(f, scope = project) {
  if (f && (f.relation === 'recorded a decision' || f.relation.startsWith('recorded an outcome for decision #'))) {
    openRecordedFact(f); return;
  }
  formStart(f ? 'Edit fact' : 'Add fact', f ? 'editFact' : 'addFact', f);
  const fields = $('fields');
  const pair = el('div','fact-pair');
  fields.append(pair);
  const subject = field(pair,'Who or what?','subject',f?.subject,{required:true});
  subject.placeholder = 'Person, project or team';
  const relation = field(pair,'Relationship','relation',f?.relation,{required:true});
  relation.placeholder = 'For example, works on';
  const object = field(fields,'Connected name or detail','object',f?.object,{type:'textarea',required:true});
  object.placeholder = 'Name or detail';
  const source = field(fields,'Source','source',f?.source,{required:!f});
  source.placeholder = 'Document, link or chat';
  if (!f) addPersonalSource(fields, source);
  const group = el('fieldset','project-checks');
  group.append(el('legend','','Linked projects'));
  const selected = f ? f.projects : (scope ? [scope] : []);
  for (const name of board.projects) {
    const label = el('label');
    const input = el('input'); input.type = 'checkbox'; input.name='projects'; input.value = name;
    input.checked = selected.includes(name);
    label.append(input, document.createTextNode(name));
    group.append(label);
  }
  fields.append(group);
  const dates = el('details','dates');
  dates.append(el('summary','','Dates'));
  for (const [key,label] of Object.entries(dateFields)) field(dates,label,key,f?.[key],{type:'date'});
  fields.append(dates);
  if (f) {
    const reminder = note('The previous dates apply to the original wording. Enter dates for this version if needed.');
    reminder.hidden = true; dates.append(reminder);
    let wordingChanged = false;
    const dateInputs = [...dates.querySelectorAll('input')];
    for (const input of dateInputs) input.addEventListener('input',() => { input.dataset.edited = 'true'; });
    for (const input of [subject,relation,object,source]) input.addEventListener('input',() => {
      const changed = [subject,relation,object,source].some(control => control.value !== f[control.name]);
      if (changed === wordingChanged) return;
      wordingChanged = changed; reminder.hidden = !changed;
      for (const date of dateInputs) if (!date.dataset.edited) date.value = changed ? '' : (f[date.name] || '');
    });
  }
  showForm();
}
function openProject() {
  formStart('Add project','addProject');
  field($('fields'),'Project name','name','',{required:true});
  field($('fields'),'Source','source',personalSource(),{required:true});
  showForm();
}
function openTask(task) {
  if (!task && !board.projects.length) { openProject(); return; }
  const editable = task && !task.localOnly && task.state === 'queued' && (String(task.id).startsWith('pending-') || (board.extras?.editableTaskIds || board.editableTaskIds || []).some(id => String(id) === String(task.id)));
  const needsReview = task && !task.localOnly && task.state === 'review';
  const approvable = needsReview && !!board.extras?.reviewVersions?.[task.id];
  formStart(task ? (editable ? 'Edit task' : approvable ? 'Review answer' : 'Task details') : 'New task',
    !task ? 'addTask' : editable ? 'editTask' : approvable ? 'approveTask' : 'viewTask',task);
  const fields = $('fields');
  if (!task) {
    const chosen = project || (board.projects.length === 1 ? board.projects[0] : '');
    const picker = field(fields,'Project','project',chosen,{choices:board.projects,required:true});
    if (!chosen) { picker.prepend(option('Choose a project','')); picker.value = ''; }
  }
  else {
    const details = el('div', 'task-detail-state');
    details.append(taskBadge(task.state), el('span', '', task.project || 'Unassigned'));
    if (/^[1-9]\d{0,17}$/.test(String(task.id))) details.append(el('span', 'card-meta', 'Task #' + task.id));
    if (task.project) details.append(button('Project context', 'text-button', () => {
      $('dialog').close();
      openGraph({project: task.project});
    }));
    fields.append(details);
  }
  if (!task || editable) field(fields,'Task brief','brief',task?.brief,{type:'textarea',required:true});
  else fields.append(el('h3', '', 'Task brief'), el('p','task-full',task.brief));
  if (needsReview && !approvable) fields.append(note('This answer needs its first version check from the Mac before you can approve it here.'));
  const alert = task && board.extras?.reviewAlerts?.[task.id];
  if (alert && task.state !== 'done') {
    const reason = alert === 'superseded' ? 'The Mac received your approval for an earlier answer. The current attempt needs its own review.'
      : 'The Mac could not match the earlier approval to this attempt. Review the current answer before approving.';
    fields.append(el('p','notice',reason));
  }
  if (task?.answer) fields.append(el('h3','','Answer'), el('div','answer',task.answer));
  if (approvable) $('submit').textContent = 'Approve task';
  else if (task && !editable) $('submit').hidden = true;
  showForm();
}
function formAction() {
  const data = new FormData($('editor'));
  const raw = Object.fromEntries(data);
  const original = edit.original;
  const action = {type:edit.type};
  if (original) action.id = original.id;
  if (edit.type === 'approveTask' && edit.reviewVersion) action.reviewVersion = edit.reviewVersion;
  if (edit.recorded) {
    const object = recordedObject(edit, raw);
    if (object !== original.object) action.object = object;
    if (raw.source !== original.source) action.source = raw.source;
  } else if (edit.type === 'addFact' || edit.type === 'editFact') {
    raw.projects = data.getAll('projects');
    for (const [key,value] of Object.entries(raw)) {
      const changed = key === 'projects' ? JSON.stringify([...value].sort()) !== JSON.stringify([...(original?.projects || [])].sort()) :
        value !== (original?.[key] || '');
      if (changed || !original || (Object.hasOwn(dateFields,key) && $('editor').elements.namedItem(key)?.dataset.edited)) action[key] = value;
    }
    if (!original) for (const key of Object.keys(dateFields)) { if (!action[key]) delete action[key]; }
  } else Object.assign(action,raw);
  return action;
}
function formError(message) {
  $('form-alert').hidden = false;
  $('form-alert').replaceChildren(note(message));
}
async function conflict(reason) {
  const draft = edit;
  let current;
  try { current = await refresh({quiet:true}); }
  catch {
    if (edit === draft) formError('Your draft is still here. Refresh to load the current version.');
    return;
  }
  if (edit !== draft || !current) return;
  if (current.revision === edit.revision) { formError(reason || 'Review this edit before saving.'); return; }
  formError('Another edit was saved while this form was open. Your draft is still here.');
  $('submit').disabled = true;
  if (edit.type === 'recordDecision') { await refreshDecisionDraft(current); return; }
  const original = edit.original || edit.decision;
  const kind = edit.type === 'editFact' || edit.type === 'recordOutcome' ? 'graph' : 'work';
  const rows = kind === 'graph' ? current.facts : current.tasks;
  const newId = current.rowAliases?.[kind]?.[original?.id] || original?.id;
  const latest = original && rows.find(row => String(row.id) === String(newId));
  if (original && (!latest || (/^pending-(graph|work)-/.test(original.id) &&
      JSON.stringify(original) !== JSON.stringify(latest)))) {
    $('form-alert').append(note('This record moved or was removed. Open the current record before saving.'));
    return;
  }
  if (edit.type === 'approveTask' && (latest.state !== 'review' || latest.answer !== original.answer || current.extras?.reviewVersions?.[latest.id] !== edit.reviewVersion)) {
    $('form-alert').append(note('Open the latest task to review its current answer.'));
    return;
  }
  if (edit.type === 'editTask' && (latest.state !== 'queued' || !(String(latest.id).startsWith('pending-') ||
      current.extras?.editableTaskIds?.some(id => String(id) === String(latest.id))))) {
    $('form-alert').append(note('This task has started. Its brief is now read-only.'));
    return;
  }
  if (edit.type === 'recordOutcome') {
    if (latest.object !== original.object || latest.subject !== original.subject || latest.relation !== original.relation) {
      $('form-alert').append(note('The decision changed. Read the current decision before recording its outcome.'));
      return;
    }
    edit.decision = latest;
  }
  if (latest && ['editTask','editFact'].includes(edit.type)) { resolveRecordDraft(current,latest); return; }
  $('form-alert').append(button('Continue with latest version','button', () => {
    edit.revision = current.revision;
    if (edit.original) edit.original = latest;
    $('form-alert').replaceChildren(); $('form-alert').hidden = true; $('submit').disabled = false;
  }));
}
async function submit(event) {
  event.preventDefault();
  if (!edit || saving || edit.type === 'viewTask' || $('submit').disabled) return;
  if (pendingSave) {
    if (edit.pendingId === pendingSave.id) { await sendSave(pendingSave); return; }
    formError('An earlier edit is waiting for confirmation.');
    $('form-alert').append(button('Confirm earlier save','button', () => sendSave(pendingSave)));
    return;
  }
  const draft = edit;
  let action;
  try {
    action = draft.type === 'recordDecision' || draft.type === 'recordOutcome'
      ? await decisionAction(draft,new FormData($('editor'))) : formAction();
    if (edit !== draft || saving || pendingSave) return;
    if (draft.type === 'editFact' && Object.keys(action).length === 2) { $('dialog').close(); return; }
    const id = crypto.randomUUID();
    draft.pendingId = id;
    draft.submitLabel = $('submit').textContent;
    retainSave({id,body:JSON.stringify({revision:draft.revision,action,operationId:id}),
      original:draft.original,decision:draft.decision});
    await sendSave(pendingSave);
  } catch (err) { if (edit === draft) formError(err.message); }
}
function startWorkspace() {
  $('sync-history').onclick = openSaveHistory;
  $('nav-board').onclick = () => setView('board', {project: view === 'graph' ? project : ''});
  $('nav-graph').onclick = () => setView('graph');
  document.querySelector('.brand').onclick = event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    setView('board', {project: ''});
  };
  document.querySelector('.skip').onclick = event => {
    event.preventDefault();
    $('main').focus();
  };
  window.addEventListener('hashchange', () => {
    const route = readRoute(location.hash);
    setView(route.view, {project: route.project, fromHistory: true});
  });
  $('mobile-project').onchange = e => setProject(e.target.value);
  document.addEventListener('keydown', event => {
    if (event.key !== '/' || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey ||
        event.altKey || !board || document.querySelector('dialog[open]') ||
        event.target.isContentEditable || event.target.closest?.('input, textarea, select')) return;
    event.preventDefault();
    $('search').focus();
    $('search').select();
  });
  $('search').oninput = e => {
    query = e.target.value.trim();
    if (view === 'graph') {
      const route = routeHash(view, project);
      if (location.hash !== route) replaceFrameRoute(null, '', route);
    }
    repaintWorkspace();
  };
  $('editor').onsubmit = submit;
  $('close').onclick = $('cancel').onclick = () => { if (!saving) $('dialog').close(); };
  $('dialog').addEventListener('cancel', e => { if (saving) e.preventDefault(); });
  $('dialog').addEventListener('close', () => {
    if ($('dialog').open) return;
    edit = undefined;
    if (routedTaskId && board && view === 'board' && readRoute(location.hash).task) {
      replaceFrameRoute(null, '', routeHash('board', project));
      const task = resolveBoardTask(board, routedTaskId, project);
      const row = task && [...$('content').querySelectorAll('.task-row')]
        .find(item => item.dataset.focusKey === 'task:' + task.project + ':' + task.id);
      (row || $('heading')).focus({preventScroll: true});
    }
    routedTaskId = undefined;
  });
  $('refresh').onclick = () => { if (!saving) refresh().catch(() => {}); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !saving) refresh({quiet:true}).catch(() => {}); });
  window.addEventListener('online', () => { if (!saving) refresh().catch(() => {}); });
  window.addEventListener('offline', () => syncStatus('Offline'));
  window.setInterval(() => { if (!document.hidden && navigator.onLine && !saving) refresh({quiet:true}).catch(() => {}); }, 30000);
  repaintWorkspace();
  refresh().catch(() => {});
}
if (typeof document !== 'undefined') startWorkspace();
