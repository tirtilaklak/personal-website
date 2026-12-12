'use strict';

const referenceId = /^(?:[1-9]\d{0,17}|pending-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

function personalSource() {
  return 'Personal entry in HPMA · ' + new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Los_Angeles'}).format(new Date());
}
function addPersonalSource(parent, input) {
  parent.append(button('Use my entry as the source','text-button own-source', () => {
    input.value = personalSource();
    input.dispatchEvent(new Event('input',{bubbles:true}));
    input.focus();
  }));
}

function decisionEvidenceChoices(model, name) {
  return model.facts.filter(fact => fact.projects.includes(name) && referenceId.test(String(fact.id)) &&
    fact.source.trim() && fact.relation !== 'recorded a decision' && !fact.relation.startsWith('recorded an outcome for decision #'));
}

// The Mac pins exactly these four claim fields. Keep project links and dates editable separately.
async function versionForDecision(fact) {
  const values = [fact.subject, fact.relation, fact.object, fact.source];
  const bytes = new TextEncoder().encode('[' + values.map(value => JSON.stringify(value)).join(', ') + ']');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash.subarray(0, 8), n => n.toString(16).padStart(2, '0')).join('');
}

function openDecision(name) {
  if (!board?.projects.includes(name)) return;
  formStart('Record decision', 'recordDecision');
  edit.project = name;
  const fields = $('fields');
  fields.append(el('p', 'task-detail-state', name));
  field(fields, 'What did you decide?', 'decision', '', {required:true});
  field(fields, 'Why? (optional)', 'reason');
  addPersonalSource(fields,field(fields,'Source','source','',{required:true}));
  const choices = decisionEvidenceChoices(board, name);
  edit.evidenceChoices = new Map(choices.map(fact => [String(fact.id), fact]));
  const group = el('fieldset','decision-evidence');
  group.append(el('legend','','Supporting facts'));
  if (choices.length) {
    const filter = el('input', 'evidence-search');
    filter.type = 'search';
    filter.placeholder = 'Find a fact or source';
    filter.setAttribute('aria-label', filter.placeholder);
    const list = el('div','evidence-options');
    const rows = [];
    const countSelected = el('span','card-meta');
    const summary = () => {
      countSelected.textContent = count(list.querySelectorAll(':checked').length, 'fact') + ' selected';
    };
    for (const fact of choices) {
      const row = el('label','evidence-option');
      const check = el('input'); check.type = 'checkbox'; check.name = 'evidence'; check.value = String(fact.id);
      check.addEventListener('change', summary);
      const label = el('span');
      const claim = [fact.subject, fact.relation, fact.object].join(' ');
      label.append(el('span', 'claim', claim), el('small', '', fact.source));
      if (fact.valid_from || fact.valid_until)
        label.append(el('small','', [fact.valid_from && 'From ' + fact.valid_from,
          fact.valid_until && 'Through ' + fact.valid_until].filter(Boolean).join(' · ')));
      row.append(check, label); list.append(row);
      rows.push({row, text:(claim + ' ' + fact.source).toLowerCase()});
    }
    const noMatch = empty('No matching facts.');
    noMatch.hidden = true;
    filter.oninput = () => {
      const term = filter.value.trim().toLowerCase();
      for (const {row,text} of rows) row.hidden = !text.includes(term);
      noMatch.hidden = rows.some(({row}) => !row.hidden);
    };
    summary(); group.append(filter, list, noMatch, countSelected);
  } else {
    group.append(note('Add a fact with a source to this project first.'),
      button('Add supporting fact','button', () => openFact()));
    $('submit').disabled = true;
  }
  fields.append(group);
  $('submit').textContent = 'Record decision';
  showForm();
}

function openOutcome(decision) {
  if (!decision || decision.relation !== 'recorded a decision' ||
      !referenceId.test(String(decision.id)) || !decision.projects.includes(decision.subject)) return;
  formStart('Record outcome', 'recordOutcome');
  edit.project = decision.subject;
  edit.decision = decision;
  const fields = $('fields');
  const title = decision.object.split(/\n(?:Reason|Evidence) · /u)[0];
  fields.append(el('p','task-detail-state',decision.subject), el('p','task-full',title));
  field(fields, 'What happened?', 'result', '', {required:true});
  addPersonalSource(fields,field(fields,'Source','source','',{required:true}));
  $('submit').textContent = 'Record outcome';
  showForm();
}

async function decisionAction(draft, data) {
  const raw = Object.fromEntries(data);
  const common = {type:draft.type, project:draft.project, source:raw.source};
  if (draft.type === 'recordOutcome')
    return {...common, decisionId:String(draft.decision.id), result:raw.result};
  const selected = data.getAll('evidence').map(id => draft.evidenceChoices.get(id));
  if (!selected.length || selected.some(fact => !fact)) throw Error('Choose at least one supporting fact.');
  const evidence = await Promise.all(selected.map(async fact => ({id:String(fact.id),version:await versionForDecision(fact)})));
  return {...common, decision:raw.decision, reason:raw.reason, evidence};
}

async function loadEvidenceVersion(signature) {
  if (!board || !/^[0-9a-f]{16}$/.test(signature)) return null;
  if (board.evidenceVersions?.[signature]) return board.evidenceVersions[signature];
  const opened = board.revision;
  const result = await api('/api/board?history=' + signature);
  if (opened !== board?.revision || opened !== result.revision)
    throw Error('The workspace changed. Refresh to review this evidence.');
  const fact = result.evidenceVersions?.[signature];
  if (!fact) return null;
  (board.evidenceVersions ||= {})[signature] = fact;
  return fact;
}

function splitDecision(object) {
  const index = object.indexOf('\nEvidence · ');
  const evidence = index < 0 ? '' : object.slice(index);
  const head = index < 0 ? object : object.slice(0,index);
  const reasonAt = head.indexOf('\nReason · ');
  return {title:reasonAt < 0 ? head : head.slice(0,reasonAt),
    reason:reasonAt < 0 ? '' : head.slice(reasonAt+'\nReason · '.length), evidence};
}
function openRecordedFact(fact) {
  const isDecision = fact.relation === 'recorded a decision';
  formStart(isDecision ? 'Edit decision' : 'Edit outcome','editFact',fact);
  edit.recorded = isDecision ? 'decision' : 'outcome';
  const fields = $('fields');
  fields.append(el('p','task-detail-state',fact.subject));
  const record = isDecision ? splitDecision(fact.object) : {title:fact.object};
  field(fields,isDecision ? 'What did you decide?' : 'What happened?','recordText',record.title,{required:true});
  if (isDecision) field(fields,'Why? (optional)','recordReason',record.reason);
  field(fields,'Source','source',fact.source,{required:true});
  showForm();
}
function recordedObject(draft, raw) {
  if (draft.recorded === 'outcome') return raw.recordText.trim();
  const reason = raw.recordReason.trim();
  return raw.recordText.trim() + (reason ? '\nReason · '+reason : '') + splitDecision(draft.original.object).evidence;
}
