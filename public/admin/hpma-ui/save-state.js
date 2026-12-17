'use strict';

// Keep the single submitted edit in this tab until its receipt arrives. Never cache the board.
let pendingSave, pendingLoaded = false, checkedAt;
// A fresh signed-in read may replay a dropped submission once. This lease stays
// in memory so a reload or a new sign-in cannot silently submit an old draft.
let retryAfterRead;
const saveStorageKey = 'hpma.submitted.v1:' + location.pathname;
const saveTypes = ['addTask','editTask','approveTask','addProject','addFact','editFact','recordDecision','recordOutcome'];

function retainSave(pending) {
  if (hpmaFrameRevoked) { pendingSave = null; paintPendingSave(); return; }
  retryAfterRead = undefined;
  pendingSave = pending || null;
  try {
    if (pending) sessionStorage.setItem(saveStorageKey, JSON.stringify(pending));
    else sessionStorage.removeItem(saveStorageKey);
  } catch { /* Private browsers may allow in-memory recovery only. */ }
  paintPendingSave();
}

function loadSubmittedSave() {
  if (hpmaFrameRevoked || pendingLoaded) return;
  pendingLoaded = true;
  try {
    const stored = JSON.parse(sessionStorage.getItem(saveStorageKey) || 'null');
    if (stored) {
      const request = JSON.parse(stored.body);
      if (request.operationId !== stored.id || !referenceId.test('pending-' + stored.id) ||
          !saveTypes.includes(request.action?.type) || typeof request.revision !== 'string') throw Error();
      pendingSave = stored;
    }
  } catch { retainSave(null); }
  paintPendingSave();
}

function paintPendingSave() {
  let banner = $('pending-save');
  if (!banner) {
    banner = el('div','notice recover-save'); banner.id = 'pending-save';
    banner.setAttribute('role','status');
    $('notice').after(banner);
  }
  banner.replaceChildren();
  banner.hidden = !board || !pendingSave || saving;
  if (banner.hidden) return;
  const check = button('Confirm save','button', () => sendSave(pendingSave));
  banner.append(el('span','','One edit is waiting for confirmation.'), check);
}

function savedInCloud() {
  checkedAt = new Date();
  reflectCloudCheck();
}
function reflectCloudCheck() {
  if (!board || !checkedAt || lastRefreshFailed) return;
  $('sync-history').disabled = false;
  const time = new Intl.DateTimeFormat(undefined, {hour:'numeric',minute:'2-digit'}).format(checkedAt);
  syncStatus(needsRepaint ? repaintStatus : pendingSave ? 'Save unconfirmed' : 'Cloud connected',
    !needsRepaint && !pendingSave);
  $('sync-label').title = 'Private web workspace last checked at ' + time;
}

function loseWorkspaceAccess(err) {
  ++newestRequest;
  $('sync-history').disabled = true;
  $('history-dialog')?.remove();
  board = undefined;
  edit = undefined;
  needsRepaint = false;
  if ($('dialog').open) $('dialog').close();
  $('fields').replaceChildren(); $('form-alert').replaceChildren();
  retainSave(null);
  if (typeof resetGraph === 'function') resetGraph();
  render();
  const serviceDenied = err?.code === 'hpma_service_access';
  syncStatus(serviceDenied ? 'HPMA connection denied' : 'Sign-in required');
  notify(serviceDenied ? err.message : 'Sign in to your website admin and reload.', true);
}

function setFormBusy(busy) {
  $('cancel').disabled = busy; $('close').disabled = busy;
  $('fields').inert = busy;
  $('submit').disabled = busy;
}

function restoreSaveForm(pending) {
  const {action,revision} = JSON.parse(pending.body);
  switch (action.type) {
    case 'addProject': openProject(); break;
    case 'addTask': openTask(); break;
    case 'editTask': case 'approveTask': openTask(pending.original); break;
    case 'addFact': openFact(); break;
    case 'editFact': openFact(pending.original); break;
    case 'recordDecision': openDecision(action.project); break;
    case 'recordOutcome': openOutcome(pending.decision); break;
    default: return false;
  }
  if (!edit || edit.type !== action.type) return false;
  if (edit.recorded && typeof action.object === 'string') draftValue('object',action.object);
  for (const control of $('fields').querySelectorAll('[name]')) {
    if (!Object.hasOwn(action,control.name)) continue;
    if (control.name === 'projects') control.checked = action.projects.includes(control.value);
    else if (control.name === 'evidence') control.checked = action.evidence.some(item => item.id === control.value);
    else control.value = action[control.name];
  }
  if (action.type === 'approveTask') edit.reviewVersion = action.reviewVersion;
  if (action.type === 'recordDecision') edit.expectedEvidence = new Map(action.evidence.map(pin => [pin.id,pin.version]));
  edit.revision = revision;
  return true;
}

// A definitive revision conflict proves the old operation could not commit. A lost reply does not.
async function unchangedTarget(pending, current) {
  const {action} = JSON.parse(pending.body);
  const projectExists = !action.project || current.projects.includes(action.project);
  if (!projectExists) return null;
  if (action.type === 'addProject' || action.type === 'addTask' || action.type === 'addFact') return action;
  if (action.type === 'recordDecision') {
    const evidence = [];
    for (const pin of action.evidence) {
      const id = current.rowAliases?.graph?.[pin.id] || pin.id;
      const row = current.facts.find(f => f.id === id && f.projects.includes(action.project));
      if (!row || await versionForDecision(row) !== pin.version) return null;
      evidence.push({...pin,id});
    }
    return {...action,evidence};
  }
  const original = pending.original || pending.decision;
  if (!original) return null;
  const kind = action.type === 'editFact' || action.type === 'recordOutcome' ? 'graph' : 'work';
  const id = current.rowAliases?.[kind]?.[original.id] || original.id;
  const latest = (kind === 'graph' ? current.facts : current.tasks).find(row => String(row.id) === String(id));
  if (!latest || !referenceId.test(String(original.id))) return null;
  const keys = kind === 'graph' ? ['subject','relation','object','projects','source',...Object.keys(dateFields)]
    : ['brief','state','answer','project'];
  if (!keys.every(key => plainValue(original[key]) === plainValue(latest[key]))) return null;
  if (action.type === 'approveTask' && current.extras?.reviewVersions?.[id] !== action.reviewVersion) return null;
  return action.type === 'recordOutcome' ? {...action,decisionId:id} : {...action,id};
}

async function confirmAfterRead() {
  if (!board || saving || !retryAfterRead || retryAfterRead !== pendingSave) return;
  if (edit && edit.pendingId !== pendingSave.id) return;
  await sendSave(pendingSave, {confirmOnly:true});
}

async function sendSave(pending, {confirmOnly = false} = {}) {
  if (!pending || saving || !board) return;
  retryAfterRead = undefined;
  const ownDraft = !!edit && edit.pendingId === pending.id;
  const needsRestore = !edit || edit.type === 'recoverSave';
  saving = true;
  ++newestRequest;
  setFormBusy(true);
  $('form-alert').hidden = true;
  paintPendingSave();
  syncStatus('Saving…');
  try {
    const post = () => api('/api/edit', {method:'POST',headers:{'Content-Type':'application/json'},body:pending.body});
    let result;
    try { result = await post(); }
    catch (err) {
      // An automatic confirmation only sends the original operation. A user
      // can resolve a stale revision explicitly without losing the form.
      if (confirmOnly || err.code !== 'stale_revision') throw err;
      const latest = await refresh({quiet:true});
      const action = latest && await unchangedTarget(pending,latest);
      if (!action) throw err;
      const id = crypto.randomUUID();
      pending = {...pending,id,body:JSON.stringify({revision:latest.revision,action,operationId:id})};
      if (ownDraft) edit.pendingId = id;
      retainSave(pending);
      result = await post();
    }
    const model = normalize(result.board || result);
    if (result.receipt?.operationId !== pending.id || !/^\d+$/.test(result.receipt.revision))
      throw Error('The workspace did not return a save receipt.');
    board = model;
    retainSave(null);
    lastRefreshFailed = false;
    const painted = repaintWorkspace({confirmedSave:true});
    savedInCloud();
    if (ownDraft && $('dialog').open) $('dialog').close();
    if (painted) notify('Saved to the cloud.');
  } catch (err) {
    if ([401,403].includes(err.status)) { loseWorkspaceAccess(err); return; }
    if (confirmOnly && [409,412].includes(err.status)) {
      syncStatus('Save unconfirmed');
      const message = 'The board changed. Confirm your save to check for a conflict.';
      if (ownDraft) formError(message);
      else notify(message, true);
      return;
    }
    if (!err.status || err.status >= 500 || [408,425,429].includes(err.status)) {
      if (!confirmOnly && err.status !== 429 && pendingSave === pending) retryAfterRead = pending;
      syncStatus('Save unconfirmed');
      if (ownDraft) {
        formError(retryAfterRead ? 'Save unconfirmed. HPMA will retry once when it reconnects.' :
          'The server has not confirmed this edit. You can safely retry the same save.');
        $('submit').textContent = 'Confirm save';
      } else notify('The server has not confirmed your edit yet.', true);
      return;
    }
    retainSave(null);
    setFormBusy(false);
    if (needsRestore) restoreSaveForm(pending);
    if (ownDraft && edit && !needsRestore) { edit.pendingId = null; $('submit').textContent = edit.submitLabel; }
    if (edit && (ownDraft || needsRestore)) {
      if (err.status === 409 || err.status === 412) await conflict(err.message);
      else formError(err.message);
    } else notify(err.message, true);
    reflectCloudCheck();
  } finally {
    saving = false;
    $('cancel').disabled = false; $('close').disabled = false;
    $('fields').inert = !!(pendingSave && edit?.pendingId === pendingSave.id);
    if (pendingSave || !edit) $('submit').disabled = false;
    paintPendingSave();
  }
}

const saveTitles = {
  addProject:'Project added', addTask:'Task queued', editTask:'Task edited', approveTask:'Task approved',
  addFact:'Fact added', editFact:'Fact edited', recordDecision:'Decision recorded', recordOutcome:'Outcome recorded',
  cloudSync:'Drive changes received', macSync:'Mac changes received'
};

function activityRecord(model, kind, id, type) {
  if (!model || !privateGraphId.test(String(id)) || !['graph','work'].includes(kind)) return null;
  const factId = kind === 'graph' ? graphResolvedFactId(model, String(id)) : '';
  const record = kind === 'work' ? resolveBoardTask(model, id) :
    model.facts.find(row => graphId(row) === factId);
  if (!record || !privateGraphId.test(String(record.id))) return null;
  const label = kind === 'work' ? record.brief : type === 'addProject' ? record.object :
    record.relation === graphDecisionRelation || graphOutcomeRelation.test(record.relation) ? record.object.split('\n')[0] :
    graphClaim(record);
  return {record,kind,label};
}

function activityDetails(model, event) {
  const changes = ['macSync','cloudSync'].includes(event.type) ? event.changes : null;
  const summary = [changes?.facts, changes?.tasks].map((amount, index) =>
    Number.isSafeInteger(amount) && amount > 0 ? count(amount, index === 0 ? 'fact' : 'task') : ''
  ).filter(Boolean).join(' and ');
  const kind = ['addTask','editTask','approveTask'].includes(event.type) ? 'work' : 'graph';
  const items = ['macSync','cloudSync'].includes(event.type) ?
    (Array.isArray(changes?.items) ? changes.items : []) : [{kind,id:event.id}];
  const records = new Map();
  for (const item of items) {
    const match = activityRecord(model, item?.kind, item?.id, event.type);
    if (match) records.set(match.kind + ':' + match.record.id, match);
  }
  return {summary, records:[...records.values()]};
}

function openSaveHistory() {
  if (!board) return;
  const panel = $('history-dialog') || el('dialog','save-history-dialog');
  panel.id = 'history-dialog'; panel.setAttribute('aria-labelledby','history-heading');
  panel.replaceChildren();
  const head = el('header','dialog-head');
  const heading = el('h2','','Recent saves'); heading.id = 'history-heading';
  head.append(heading, button('Close','button', () => panel.close()));
  panel.append(head);
  const checked = $('sync-label').title;
  if (checked) panel.append(note(checked + '.'));
  if (pendingSave) panel.append(note('One edit from this tab is waiting for confirmation.'));
  const events = Array.isArray(board.activity) ? board.activity : [];
  if (!events.length) panel.append(empty('Your next save will appear here.'));
  const list = el('ol','save-history-list');
  const format = new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});
  for (const event of events) {
    const row = el('li','save-history-row');
    const point = el('div','save-header');
    const time = el('time','card-meta',format.format(new Date(event.at))); time.dateTime = event.at;
    point.append(el('strong','',saveTitles[event.type] || 'Workspace updated'),time);
    row.append(point);
    const {summary,records} = activityDetails(board, event);
    if (summary) row.append(el('p','card-meta',summary));
    for (const match of records) {
      const label = clip(match.label,165);
      const target = button(label,'history-link', () => {
        const current = activityRecord(board, match.kind, match.record.id, event.type);
        if (!current) {
          const unavailable = el('p','card-meta','Record unavailable.');
          unavailable.tabIndex = -1;
          target.replaceWith(unavailable);
          unavailable.focus();
          return;
        }
        panel.close();
        const {record} = current;
        if (current.kind === 'work') openTaskById(record.id, {project:record.project});
        else openGraph({project:record.projects.length===1 ? record.projects[0] : '',fact:record.id});
      });
      target.setAttribute('aria-label', 'Open ' + (match.kind === 'work' ? 'task ' : 'fact ') + label);
      row.append(target);
    }
    if (event.via === 'admin') row.append(el('small','card-meta','Website admin'));
    list.append(row);
  }
  panel.append(list);
  if (events.length===40) panel.append(note('Showing the last 40 saves.'));
  if (!panel.isConnected) document.body.append(panel);
  if (!panel.open) panel.showModal();
}

const plainValue = value => Array.isArray(value) ? [...value].sort().join('\n') : String(value ?? '');
function draftValue(key,value) {
  if (key === 'object' && edit?.recorded) {
    if (edit.recorded === 'outcome') $('editor').elements.namedItem('recordText').value = value;
    else {
      const record = splitDecision(value);
      $('editor').elements.namedItem('recordText').value = record.title;
      $('editor').elements.namedItem('recordReason').value = record.reason;
    }
    return;
  }
  if (key === 'projects') {
    for (const box of $('fields').querySelectorAll('input[name="projects"]'))
      box.checked = value.includes(box.value);
  } else {
    const input = $('editor').elements.namedItem(key);
    if (input) input.value = value || '';
  }
}

function resolveRecordDraft(current, latest) {
  const original = edit.original;
  const pending = formAction();
  const labels = {subject:'Subject',relation:'Relationship',object:'Fact',source:'Source',brief:'Task brief',
    projects:'Project links',valid_from:'Valid from',valid_until:'Valid until',last_verified:'Last verified'};
  const choices = [];
  const remote = [];
  for (const [key,label] of Object.entries(labels)) {
    if (!Object.hasOwn(latest,key) || plainValue(latest[key]) === plainValue(original[key])) continue;
    if (!Object.hasOwn(pending,key) || plainValue(latest[key]) === plainValue(pending[key])) {
      remote.push([key,latest[key]]);
      continue;
    }
    const group = el('fieldset','draft-conflict');
    group.append(el('legend','',label));
    const radios = [];
    for (const [caption,value] of [['Your draft',pending[key]],['Saved version',latest[key]]]) {
      const row = el('label');
      const radio = el('input');
      radio.type = 'radio'; radio.name = 'resolve-' + key;
      row.append(radio,document.createTextNode(caption + ' · ' + (plainValue(value) || '(empty)')));
      group.append(row); radios.push({radio,value});
    }
    $('form-alert').append(group);
    choices.push({key,radios});
  }
  if (choices.length) $('form-alert').prepend(note('Choose the wording to keep for each field.'));
  const apply = button(choices.length ? 'Apply choices' : 'Continue with latest version','button', () => {
    for (const [key,value] of remote) draftValue(key,value);
    for (const {key,radios} of choices) draftValue(key,radios.find(item => item.radio.checked).value);
    edit.original = latest;
    edit.revision = current.revision;
    $('form-alert').replaceChildren(); $('form-alert').hidden = true; $('submit').disabled = false;
  });
  apply.disabled = !!choices.length;
  for (const {radios} of choices) for (const {radio} of radios)
    radio.onchange = () => { apply.disabled = !choices.every(item => item.radios.some(choice => choice.radio.checked)); };
  $('form-alert').append(apply);
}

async function refreshDecisionDraft(current) {
  const draft = edit;
  const fields = new FormData($('editor'));
  const next = new Map(decisionEvidenceChoices(current,edit.project).map(f => [String(f.id),f]));
  const kept = [];
  let changed = 0;
  for (const id of fields.getAll('evidence')) {
    const before = edit.evidenceChoices.get(id);
    const after = next.get(current.rowAliases?.graph?.[id] || id);
    const expected = draft.expectedEvidence?.get(id);
    if (expected && after && await versionForDecision(after) !== expected) { changed++; continue; }
    if (before && after && ['subject','relation','object','source',...Object.keys(dateFields)]
        .every(key => plainValue(before[key]) === plainValue(after[key]))) kept.push(after.id);
    else changed++;
  }
  if (edit !== draft) return;
  if (changed) $('form-alert').append(note(count(changed,'selected fact') + ' changed. Review the current evidence before saving.'));
  $('form-alert').append(button(changed ? 'Review updated facts' : 'Continue with latest version','button', () => {
    openDecision(edit.project);
    for (const key of ['decision','reason','source']) draftValue(key,fields.get(key));
    for (const box of $('fields').querySelectorAll('input[name="evidence"]')) {
      box.checked = kept.includes(box.value);
      box.dispatchEvent(new Event('change'));
    }
    if (changed) formError('The changed facts are unchecked. Select any that still support this decision.');
  }));
}
