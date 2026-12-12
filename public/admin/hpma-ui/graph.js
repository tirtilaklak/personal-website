'use strict';

const graphKinds = {
  project: {label: 'Project', group: 'Projects', mark: 'folder'},
  person: {label: 'Person', group: 'People', mark: 'person'},
  organization: {label: 'Organization', group: 'Organizations', mark: 'building'},
  tool: {label: 'Tool', group: 'Tools', mark: 'tool'},
  work: {label: 'Work', group: 'Works', mark: 'document'},
  decision: {label: 'Decision', group: 'Decisions', mark: 'decision'},
  outcome: {label: 'Outcome', group: 'Outcomes', mark: 'flag'},
  place: {label: 'Place', group: 'Places', mark: 'pin'},
  topic: {label: 'Topic', group: 'Topics', mark: 'topic'},
  evidence: {label: 'Evidence', group: 'Evidence', mark: 'document'},
  record: {label: 'Record', group: 'Other records', mark: 'record'},
  value: {label: 'Recorded value', group: 'Recorded values', mark: 'record'}
};
const graphDecisionRelation = 'recorded a decision';
const graphIdentifier = '(?:[1-9][0-9]{0,17}|pending-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})';
const graphOutcomeRelation = new RegExp('^recorded an outcome for decision #(' + graphIdentifier + ')$');
const graphEvidenceReference = new RegExp('#(' + graphIdentifier + ')(?:@([0-9a-f]{16}))?(?=[,\\s]|$)', 'g');
const graphDateFields = {valid_from: 'Valid from', valid_until: 'Valid until', last_verified: 'Last verified'};
const graphTimeFilters = {all: 'All dates', active: 'Current and undated', expired: 'Expired', scheduled: 'Scheduled'};
const graphDateStates = {current: 'Within date range', verified: 'Verification date recorded', unspecified: 'Undated',
  expired: 'Expired', scheduled: 'Scheduled'};
const graphNumber = new Intl.NumberFormat();
const graphCount = (n, noun) => graphNumber.format(n) + ' ' + noun + (n === 1 ? '' : 's');
const graphKey = value => String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const graphId = fact => String(fact.id);
const graphToday = () => new Intl.DateTimeFormat('sv-SE', {timeZone: 'America/Los_Angeles'}).format(new Date());
const graphStatus = (fact, today) => {
  if (fact.valid_from && today < fact.valid_from) return 'scheduled';
  if (fact.valid_until && today > fact.valid_until) return 'expired';
  if (fact.valid_from || fact.valid_until) return 'current';
  return fact.last_verified ? 'verified' : 'unspecified';
};
const graphCompareIds = (a, b) => {
  const left = graphId(a), right = graphId(b);
  return left.length - right.length || left.localeCompare(right);
};
const graphFactLabel = fact => /^pending-/.test(graphId(fact)) ? 'Pending fact' : 'Fact #' + graphId(fact);
const graphClaim = fact => [fact.subject, fact.relation, fact.object].join(' ');
function graphResolvedFactId(board, id) {
  const aliases = board.rowAliases?.graph;
  const assigned = aliases && Object.hasOwn(aliases, id) ? String(aliases[id]) : '';
  return /^[1-9][0-9]{0,17}$/.test(assigned) ? assigned : id;
}

function graphDecisionLedger(facts, project = '') {
  const decisions = new Map();
  const order = new Map(facts.map((fact, index) => [graphId(fact), index]));
  const newest = (a, b) => {
    const left = graphId(a), right = graphId(b);
    const leftPending = left.startsWith('pending-'), rightPending = right.startsWith('pending-');
    if (leftPending !== rightPending) return Number(rightPending) - Number(leftPending);
    if (!leftPending) return graphCompareIds(b, a);
    return order.get(right) - order.get(left);
  };
  for (const fact of facts) {
    if (fact.relation !== graphDecisionRelation || (project && project !== fact.subject) ||
        !fact.projects.includes(fact.subject)) continue;
    const [titleAndReason, references = ''] = fact.object.split('\nEvidence · ', 2);
    const [title, reason = ''] = titleAndReason.split('\nReason · ', 2);
    const refs = [...references.matchAll(graphEvidenceReference)]
      .map(([, id, signature]) => ({id, signature}));
    decisions.set(graphId(fact), {fact, title, reason, refs, outcomes: []});
  }
  for (const fact of facts) {
    const id = graphOutcomeRelation.exec(fact.relation)?.[1];
    const decision = decisions.get(id);
    if (decision && fact.subject === decision.fact.subject && fact.projects.includes(fact.subject)) {
      decision.outcomes.push(fact);
    }
  }
  const result = [...decisions.values()].sort((a, b) => newest(a.fact, b.fact));
  for (const decision of result) decision.outcomes.sort(newest);
  return result;
}

async function graphClaimSignature(fact) {
  // Match the UTF-8 form of context_validity.signature, including Python's separators.
  const claim = ['subject', 'relation', 'object', 'source'].map(key => JSON.stringify(fact[key])).join(', ');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('[' + claim + ']'));
  return [...new Uint8Array(digest).slice(0, 8)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

const graphCatalogs = new WeakMap();
function graphCatalog(board) {
  if (graphCatalogs.has(board)) return graphCatalogs.get(board);
  const index = new Map(), names = new Map();
  for (const entity of board.entities) {
    if (entity.name && !index.has(graphKey(entity.name))) index.set(graphKey(entity.name), entity);
  }
  for (const key of index.keys()) names.set(key, key);
  for (const [key, entity] of index) {
    for (const alias of entity.aliases || []) {
      const aliasKey = graphKey(alias);
      if (!aliasKey || index.has(aliasKey)) continue;
      names.set(aliasKey, names.has(aliasKey) && names.get(aliasKey) !== key ? null : key);
    }
  }
  // An exact project name stays available even when a registered entity uses it as an alias.
  for (const name of board.projects) names.set(graphKey(name), graphKey(name));
  const projectNames = new Map(board.projects.map(name => [graphKey(name), name]));
  function keyFor(value) {
    const key = graphKey(value);
    return names.get(key) || key;
  }
  const factsById = new Map(), byProject = new Map();
  const facts = board.facts.map(fact => {
    const row = {fact, id: graphId(fact), subject: keyFor(fact.subject), object: keyFor(fact.object),
      relation: graphKey(fact.relation), text: [graphFactLabel(fact), fact.subject, fact.relation, fact.object, fact.source,
        ...fact.projects].map(graphKey).join('\0')};
    factsById.set(row.id, fact);
    for (const name of new Set(fact.projects)) {
      if (!byProject.has(name)) byProject.set(name, []);
      byProject.get(name).push(row);
    }
    return row;
  });
  const decisions = graphDecisionLedger(board.facts);
  const catalog = {index, names, projectNames, factsById, byProject, facts, decisions};
  graphCatalogs.set(board, catalog);
  return catalog;
}

function graphModel(board, {scope = '', query = '', dates = 'all', today = graphToday()} = {}) {
  const {index, names, projectNames, factsById, byProject, facts, decisions: ledger} = graphCatalog(board);
  const nodes = new Map();
  const decisions = scope ? ledger.filter(decision => decision.fact.subject === scope) : ledger;
  const decisionsById = new Map(decisions.map(d => [graphId(d.fact), d]));
  const outcomesById = new Map(decisions.flatMap(d => d.outcomes.map(f => [graphId(f), d])));
  const match = graphKey(query);
  const hit = value => graphKey(value).includes(match);
  const matchedIds = new Set();
  if (match) {
    for (const entity of index.values()) {
      if ([entity.name, ...(entity.aliases || [])].some(hit)) {
        for (const id of entity.fact_ids || []) matchedIds.add(String(id));
      }
    }
  }
  const scoped = scope ? byProject.get(scope) || [] : facts;
  const dateMatches = scoped.filter(({fact}) => {
    const status = graphStatus(fact, today);
    return dates === 'active' ? !['scheduled', 'expired'].includes(status) : dates === 'all' || dates === status;
  });
  const matches = dateMatches.filter(row => !match || matchedIds.has(row.id) || row.text.includes(match));
  const matchIds = new Set(matches.map(row => row.id));
  const dateIds = new Set(dateMatches.map(row => row.id));
  const subjects = new Set(scoped.map(row => row.subject));
  const claims = new Map(), edgeMap = new Map();

  function createNode(key, name, kind, meta = {}) {
    if (!nodes.has(key)) nodes.set(key, {key, name, kind, relations: [], mentions: [], linked: [], ...meta});
    return nodes.get(key);
  }
  function entityNode(label, key) {
    if (nodes.has(key)) return nodes.get(key);
    const entity = index.get(key), pname = projectNames.get(key);
    const kind = graphKey(entity?.kind);
    return createNode(key, pname || entity?.name || label.trim(), pname ? 'project' : Object.hasOwn(graphKinds, kind) ? kind : 'record',
      {entity, project: pname});
  }
  function recordNode(fact, title, kind) {
    return createNode('!' + kind + ':' + graphId(fact), title, kind, {fact});
  }
  function addEdge(from, to, relation, fact) {
    const key = JSON.stringify([from.key, to.key, relation]);
    if (!edgeMap.has(key)) {
      const link = {key, from, to, relation, facts: []};
      edgeMap.set(key, link);
      from.relations.push(link);
      if (from !== to) to.relations.push(link);
    }
    edgeMap.get(key).facts.push(fact);
  }
  for (const row of matches) {
    const {fact, id} = row;
    const subject = entityNode(fact.subject, row.subject);
    let from = subject, to = null, relation = fact.relation;
    if (decisionsById.has(id)) {
      to = recordNode(fact, decisionsById.get(id).title, 'decision');
    } else if (outcomesById.has(id)) {
      const decision = outcomesById.get(id);
      if (matchIds.has(graphId(decision.fact))) {
        from = recordNode(decision.fact, decision.title, 'decision');
        to = recordNode(fact, fact.object, 'outcome');
        relation = 'recorded outcome';
      } else {
        // Keep the outcome with its scoped project if the decision is outside this view's filter.
        to = recordNode(fact, fact.object, 'outcome');
      }
    } else if (row.relation !== 'entity type') {
      const objectKey = row.object;
      // Each literal belongs to its own fact. Identical values don't imply a shared entity.
      if (subjects.has(objectKey) || projectNames.has(objectKey) || index.has(objectKey)) to = entityNode(fact.object, objectKey);
      else if (fact.object.length <= 74 && !fact.object.includes('\n')) to = recordNode(fact, fact.object, 'value');
    }
    if (to) addEdge(from, to, relation, fact);
    else subject.linked.push(fact);
    claims.set(id, [from, to].filter(Boolean).map(node => node.key));
    for (const name of fact.projects) {
      if (scope && scope !== name) continue;
      const normalized = graphKey(name);
      const node = entityNode(name, names.get(normalized) || normalized);
      if (node !== to && node !== from && node !== subject) node.linked.push(fact);
    }
  }
  for (const [name, entity] of index) {
    for (const id of entity.fact_ids || []) {
      const key = String(id), fact = factsById.get(key);
      if (!matchIds.has(key)) continue;
      const node = entityNode(entity.name, name);
      if (!claims.get(key)?.includes(node.key) && !node.linked.includes(fact)) node.mentions.push(fact);
    }
  }
  for (const decision of decisions) {
    const id = graphId(decision.fact);
    const decisionNode = nodes.get('!decision:' + id);
    if (!decisionNode) continue;
    const linked = new Set();
    for (const ref of decision.refs) {
      const fact = factsById.get(ref.id);
      if (!fact || linked.has(ref.id) || !dateIds.has(ref.id) || ref.id === id ||
          !fact.projects.includes(decision.fact.subject)) continue;
      const evidence = recordNode(fact, graphFactLabel(fact), 'evidence');
      addEdge(evidence, decisionNode, 'cited in', fact);
      linked.add(ref.id);
    }
  }
  const sorted = [...nodes.values()].sort((a, b) => b.relations.length - a.relations.length ||
    b.linked.length - a.linked.length || b.mentions.length - a.mentions.length || a.name.localeCompare(b.name));
  return {sorted, nodes, edges: [...edgeMap.values()], matches: matches.map(row => row.fact), scopeCount: scoped.length,
    claims, factsById, decisions, decisionsById, outcomesById, today};
}

function graphClusterOrder(nodes) {
  const groups = new Map(Object.keys(graphKinds).map(kind => [kind, []]));
  for (const node of nodes) groups.get(node.kind).push(node);
  return [...groups].filter(([, members]) => members.length).map(([kind, members]) => ({kind, members}));
}

function graphClusterSample(groups, limit) {
  const size = groups.reduce((sum, group) => sum + group.members.length, 0);
  const sample = [];
  for (let depth = 0; sample.length < Math.min(limit, size); depth++) {
    for (const {members} of groups) {
      if (members[depth]) sample.push(members[depth]);
      if (sample.length === limit) break;
    }
  }
  return sample;
}

function graphOverviewNodes(model, {limit, scopedProject, query, maxGroups}) {
  const contextual = model.sorted.filter(node => node.kind !== 'evidence');
  const groups = graphClusterOrder(contextual).slice(0, maxGroups);
  // Round robin preserves a place for each type before adding highly connected names.
  const sorted = graphClusterSample(groups, limit);
  const pinned = new Set(sorted.map(node => node.key));
  const important = [model.sorted.find(node => scopedProject && node.project === scopedProject),
    model.sorted.find(node => query && graphKey(node.name) === graphKey(query))].filter(Boolean);
  for (const node of new Set(important)) {
    if (!pinned.has(node.key) && sorted.length) {
      pinned.delete(sorted.pop().key);
      sorted.unshift(node);
      pinned.add(node.key);
    }
  }
  return sorted;
}

function graphOverviewLayout(model, {width, height, query = '', scope = ''}) {
  const compact = width < 508;
  const total = compact ? 10 : width < 720 ? 14 : 18;
  const maxGroups = compact ? 8 : height < 425 ? 9 : undefined;
  const chosen = graphOverviewNodes(model, {limit: total, scopedProject: scope, query, maxGroups});
  const drawn = new Set(chosen.map(node => node.key));
  const candidates = new Map(graphClusterOrder(model.sorted).map(({kind, members}) => [kind, members.slice(0, 22)]));
  function linksInView(node) {
    let links = 0;
    for (const edge of node.relations) {
      const other = edge.from === node ? edge.to : edge.from;
      if (other !== node && drawn.has(other.key)) links++;
    }
    return links;
  }
  // Within each type, prefer a representative with more recorded links to this overview.
  for (let i = 1; i < chosen.length; i++) {
    const original = chosen[i];
    if ((scope && original.project === scope) || (query && graphKey(original.name) === graphKey(query))) continue;
    drawn.delete(original.key);
    let best = original, bestCount = linksInView(original);
    for (const node of candidates.get(original.kind)) {
      if (drawn.has(node.key)) continue;
      const links = linksInView(node);
      if (links > bestCount) { best = node; bestCount = links; }
    }
    chosen[i] = best;
    drawn.add(best.key);
  }
  const groups = graphClusterOrder(chosen);
  const columns = Math.min(groups.length, compact ? 2 : 3);
  const rows = Math.ceil(groups.length / columns);
  const positions = new Map(), bounds = [];
  const padding = compact ? 12 : 22, columnGap = compact ? 11 : 19, rowGap = compact ? 17 : 20;
  const cellW = (width - 2 * padding - (columns - 1) * columnGap) / columns;
  const cellH = (height - 2 * padding - (rows - 1) * rowGap) / rows;
  groups.forEach(({kind, members}, groupIndex) => {
    const x = padding + (groupIndex % columns) * (cellW + columnGap);
    const y = padding + Math.floor(groupIndex / columns) * (cellH + rowGap);
    const slots = Math.min(members.length, compact ? 2 : cellW > 201 ? 3 : 2);
    const maxRows = Math.max(1, Math.floor((cellH - 14) / 62));
    const visible = members.slice(0, maxRows * slots);
    const nodeRows = Math.ceil(visible.length / slots);
    const minX = x + 9, usableW = cellW - 18;
    const minY = y + (compact ? 25 : 29), usableH = Math.max(compact ? 33 : 36, cellH - (compact ? 42 : 45));
    bounds.push({kind, x, y, width: cellW, height: cellH});
    visible.forEach((node, index) => {
      const row = Math.floor(index / slots);
      const rowLength = Math.min(slots, visible.length - row * slots);
      const deltaX = usableW / rowLength;
      positions.set(node.key, {node, x: minX + deltaX * ((index % slots) + .5),
        y: minY + usableH * (row + .5) / nodeRows - 6,
        labelWidth: Math.min(132, deltaX - 3), align: 'below'});
    });
  });
  return {positions, bounds, total: model.sorted.filter(node => node.kind !== 'evidence').length,
    edges: model.edges.filter(edge => positions.has(edge.from.key) && positions.has(edge.to.key))};
}

function graphFocusLayout(node, {width, height}, limit) {
  const compact = width < 508;
  const neighbors = new Map(), primary = {node, x: width / 2, y: compact ? height * .44 : height * .49,
    labelWidth: compact ? 111 : 156, align: 'below', primary: true};
  for (const edge of node.relations) {
    const other = edge.from === node ? edge.to : edge.from;
    if (other !== node) neighbors.set(other.key, other);
  }
  const chosen = graphClusterSample(graphClusterOrder([...neighbors.values()]), limit || (compact ? 6 : 8));
  const positions = new Map([[node.key, primary]]);
  const count = chosen.length;
  const radiusX = Math.max(62, width / 2 - (compact ? 51 : 95));
  const radiusY = Math.max(75, Math.min(height * .33, height / 2 - 61));
  chosen.forEach((other, index) => {
    const a = -Math.PI / 2 + Math.PI * 2 * index / count;
    positions.set(other.key, {node: other, x: primary.x + radiusX * Math.cos(a), y: primary.y + radiusY * Math.sin(a),
      labelWidth: compact ? 98 : 144, align: Math.sin(a) < -.5 ? 'above' : 'below'});
  });
  return {positions, bounds: [], edges: node.relations.filter(edge => positions.has(edge.from.key) && positions.has(edge.to.key)),
    total: neighbors.size + 1};
}

function graphEdgeGeometry(from, to, spread = 0) {
  if (from === to) {
    const x = from.x, y = from.y;
    return {path: 'M ' + (x - 15) + ' ' + (y - 13) + ' C ' + (x - 59) + ' ' + (y - 65) + ' ' +
      (x + 59) + ' ' + (y - 65) + ' ' + (x + 15) + ' ' + (y - 13), x, y: y - 50};
  }
  const dx = to.x - from.x, dy = to.y - from.y;
  const distance = Math.hypot(dx, dy) || 1;
  const x1 = from.x + dx / distance * (from.primary ? 27 : 19);
  const y1 = from.y + dy / distance * (from.primary ? 27 : 19);
  const x2 = to.x - dx / distance * (to.primary ? 31 : 22);
  const y2 = to.y - dy / distance * (to.primary ? 31 : 22);
  const bend = Math.min(distance * .09, 20) + spread;
  const cx = (x1 + x2) / 2 - dy / distance * bend;
  const cy = (y1 + y2) / 2 + dx / distance * bend;
  return {path: 'M ' + x1 + ' ' + y1 + ' Q ' + cx + ' ' + cy + ' ' + x2 + ' ' + y2,
    x: (x1 + x2 + 2 * cx) / 4, y: (y1 + y2 + 2 * cy) / 4};
}

const graphNS = 'http://www.w3.org/2000/svg';
const graphMarks = {
  folder: 'M2.5 6.5h5l1.6 1.8h6.3v6H2.5z',
  person: 'M11 6.3a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0ZM4.2 14v-.9a4.6 4.6 0 0 1 9.2 0v.9',
  building: 'M4 15V4h9.7v11M2.4 15h13.2M6.5 7h.1m4.4 0h.1M6.5 10h.1m4.4 0h.1',
  pin: 'M13.6 7.6c0 3.2-4.6 7.3-4.6 7.3S4.4 10.8 4.4 7.6a4.6 4.6 0 1 1 9.2 0ZM9 7.6h.1',
  tool: 'M6.7 5.6 3 9l3.7 3.4m4.6-6.8L15 9l-3.7 3.4M10.4 3.3 7.6 14.7',
  document: 'M4.4 2.8h6l3.2 3.3v9.1H4.4zM10.3 2.9v3.4h3.1M7 9.2h4.1M7 12h4.1',
  topic: 'M9 2.8 15.2 9 9 15.2 2.8 9ZM9 9h.1',
  decision: 'm3.3 9.2 3.4 3.5 8-8',
  flag: 'M4.8 15V3.3m0 1.3c3.1-3.3 5.7 1.5 9-.8v6c-3.3 2.3-5.9-2.5-9 .8',
  record: 'M14 9a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM9 9h.1'
};

function graphSvg(tag, attributes = {}) {
  const item = document.createElementNS(graphNS, tag);
  for (const [key, value] of Object.entries(attributes)) item.setAttribute(key, String(value));
  return item;
}

function graphIcon(kind) {
  const svg = graphSvg('svg', {viewBox: '0 0 18 18', width: 18, height: 18, fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.45, 'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'aria-hidden': 'true'});
  svg.append(graphSvg('path', {d: graphMarks[graphKinds[kind].mark]}));
  return svg;
}

function graphMap(model, selected, edgeKey, callbacks, {scope, query, camera}) {
  const surface = el('section', 'atlas-mapping');
  const heading = el('div', 'atlas-map-heading');
  const top = el('div', 'atlas-map-titles');
  const title = el('h2', '', 'Relationship map');
  title.id = 'atlas-map-heading';
  title.tabIndex = -1;
  const description = el('p', 'atlas-map-status');
  description.id = 'atlas-map-status';
  surface.setAttribute('aria-labelledby', title.id);
  top.append(title, description);
  heading.append(top);
  if (selected) {
    const overview = button('Overview', 'atlas-control', callbacks.overview);
    overview.dataset.graphControl = 'overview';
    const inspect = button('Details', 'atlas-control atlas-map-details', callbacks.details);
    const actions = el('div', 'atlas-map-actions');
    actions.append(overview, inspect);
    heading.append(actions);
  }
  surface.append(heading);

  const viewport = el('div', 'atlas-viewport');
  viewport.tabIndex = 0;
  viewport.setAttribute('role', 'region');
  viewport.setAttribute('aria-label', 'Interactive relationship map');
  viewport.setAttribute('aria-describedby', 'atlas-map-status atlas-map-help');
  viewport.dataset.graphControl = 'viewport';
  const help = el('p', 'atlas-sr', 'Select a name to focus its connections. Drag the map to pan, or use the arrow keys. Use plus and minus to zoom.');
  help.id = 'atlas-map-help';
  const plane = el('div', 'atlas-map-plane');
  viewport.append(plane);
  surface.append(help, viewport);

  const foot = el('div', 'atlas-map-footer');
  const picker = el('label', 'atlas-map-picker');
  const chooser = el('select');
  chooser.dataset.graphControl = 'chooser';
  picker.append(el('span', '', 'Focus on'), chooser);
  chooser.append(option('Choose a record', ''));
  const titles = new Map();
  for (const node of model.sorted) {
    if (node.fact) titles.set(node.name, (titles.get(node.name) || 0) + 1);
  }
  const qualifier = node => {
    if (!node.fact || titles.get(node.name) < 2) return '';
    const id = graphId(node.fact);
    return id.startsWith('pending-') ? 'Pending ' + id.slice(8, 16) : graphFactLabel(node.fact);
  };
  const listed = model.sorted.slice(0, 180);
  if (selected && !listed.includes(selected)) listed.push(selected);
  for (const {kind, members} of graphClusterOrder(listed)) {
    const group = el('optgroup');
    group.label = graphKinds[kind].group;
    for (const node of members) {
      const context = qualifier(node);
      group.append(option(clip(node.name, context ? 100 : 124) + (context ? ' · ' + context : ''), node.key));
    }
    chooser.append(group);
  }
  if (listed.length < model.sorted.length) {
    const hint = option('Search graph for more records', '');
    hint.disabled = true;
    chooser.append(hint);
  }
  chooser.value = selected?.key || '';
  chooser.onchange = () => chooser.value ? callbacks.focus(chooser.value, 'chooser') : callbacks.overview();
  foot.append(picker);
  const tools = el('div', 'atlas-map-zoom');
  const minus = button('−', 'atlas-control atlas-zoom', () => changeZoom(-.25));
  const plus = button('+', 'atlas-control atlas-zoom', () => changeZoom(.25));
  const fit = button('Fit', 'atlas-control atlas-fit', () => {
    Object.assign(camera, {scale: 1, x: 0, y: 0});
    updateCamera();
  });
  minus.setAttribute('aria-label', 'Zoom out');
  plus.setAttribute('aria-label', 'Zoom in');
  fit.setAttribute('aria-label', 'Fit map');
  tools.append(minus, fit, plus);
  foot.append(tools);
  surface.append(foot);

  let width = 0, height = 0, down = null, panAfterTap = false;
  const clamp = (value, low, high) => Math.min(high, Math.max(value, low));
  function updateCamera() {
    camera.x = clamp(camera.x, -width * camera.scale * .62, width * camera.scale * .62);
    camera.y = clamp(camera.y, -height * camera.scale * .62, height * camera.scale * .62);
    plane.style.transform = 'translate(' + camera.x + 'px,' + camera.y + 'px) scale(' + camera.scale + ')';
    viewport.classList.toggle('is-zoomed', camera.scale > 1);
    minus.disabled = camera.scale <= .75;
    plus.disabled = camera.scale >= 2.25;
  }
  function changeZoom(delta) {
    camera.scale = clamp(camera.scale + delta, .75, 2.25);
    updateCamera();
  }
  viewport.onpointerdown = event => {
    panAfterTap = false;
    if (event.button !== 0 || event.target.closest('button, .atlas-edge-hit')) return;
    down = {id: event.pointerId, x: event.clientX, y: event.clientY, left: camera.x, top: camera.y};
  };
  viewport.onpointermove = event => {
    if (down?.id !== event.pointerId) return;
    const x = event.clientX - down.x, y = event.clientY - down.y;
    if (!panAfterTap && Math.hypot(x, y) < 5) return;
    if (!panAfterTap) {
      panAfterTap = true;
      viewport.setPointerCapture(event.pointerId);
      viewport.classList.add('is-panning');
    }
    camera.x = down.left + x;
    camera.y = down.top + y;
    updateCamera();
  };
  const cancelDrag = () => { down = null; viewport.classList.remove('is-panning'); };
  viewport.onpointerup = cancelDrag;
  viewport.onpointercancel = cancelDrag;
  viewport.onlostpointercapture = cancelDrag;
  viewport.onkeydown = event => {
    if (event.target !== viewport || event.metaKey || event.ctrlKey || event.altKey) return;
    const step = 35;
    const keys = {ArrowRight: ['x', -step], ArrowLeft: ['x', step], ArrowUp: ['y', step], ArrowDown: ['y', -step]};
    if (Object.hasOwn(keys, event.key)) {
      const [axis, delta] = keys[event.key];
      camera[axis] += delta;
      updateCamera();
    } else if (['+', '=', '-'].includes(event.key)) {
      changeZoom(event.key === '-' ? -.25 : .25);
    } else return;
    event.preventDefault();
  };

  function paint() {
    const rect = viewport.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nextWidth = Math.round(rect.width), nextHeight = Math.round(rect.height);
    if (nextWidth === width && nextHeight === height) return;
    width = nextWidth;
    height = nextHeight;
    const size = {width, height};
    const layout = selected ? graphFocusLayout(selected, size) : graphOverviewLayout(model, {...size, scope, query});
    const possible = layout.total;
    const visible = layout.positions.size;
    const shown = graphNumber.format(visible) + ' of ' + graphCount(possible, 'record') + ' on map';
    description.textContent = selected ? 'Focused on ' + selected.name + (visible < possible ? ' · ' + shown : '') :
      visible < possible ? shown : graphCount(visible, 'record') + ' on map';
    plane.replaceChildren();
    plane.style.width = width + 'px';
    plane.style.height = height + 'px';
    for (const bounds of layout.bounds) {
      const cluster = el('div', 'atlas-cluster');
      cluster.dataset.kind = bounds.kind;
      cluster.style.left = bounds.x + 'px';
      cluster.style.top = bounds.y + 'px';
      cluster.style.width = bounds.width + 'px';
      cluster.style.height = bounds.height + 'px';
      cluster.append(el('span', '', graphKinds[bounds.kind].group));
      cluster.setAttribute('aria-hidden', 'true');
      plane.append(cluster);
    }
    const svg = graphSvg('svg', {class: 'atlas-map-links', width, height, viewBox: '0 0 ' + width + ' ' + height,
      'aria-hidden': 'true'});
    const defs = graphSvg('defs');
    for (const [name, cls] of [['atlas-arrow', 'atlas-arrow'], ['atlas-arrow-active', 'atlas-arrow-active']]) {
      const marker = graphSvg('marker', {id: name, markerWidth: 6, markerHeight: 6, orient: 'auto', refX: 4.6, refY: 2.5});
      marker.append(graphSvg('path', {class: cls, d: 'M 0 0 L 5 2.5 L 0 5 Z'}));
      defs.append(marker);
    }
    svg.append(defs);
    plane.append(svg);
    const labels = [], pathCount = new Map();
    const edges = [...layout.edges].sort((a, b) => Number(b.key === edgeKey) - Number(a.key === edgeKey) ||
      b.facts.length - a.facts.length || a.relation.localeCompare(b.relation));
    const cap = selected ? 24 : width < 508 ? 15 : 22;
    for (const edge of edges.slice(0, cap)) {
      const from = layout.positions.get(edge.from.key), to = layout.positions.get(edge.to.key);
      const pair = [edge.from.key, edge.to.key].sort().join('\n');
      const offset = pathCount.get(pair) || 0;
      pathCount.set(pair, offset + 1);
      const active = edge.key === edgeKey;
      const points = graphEdgeGeometry(from, to, offset * (offset % 2 ? 15 : -10));
      const group = graphSvg('g', {class: 'atlas-edge' + (active ? ' is-selected' : '')});
      const stroke = graphSvg('path', {class: 'atlas-edge-line', d: points.path,
        'marker-end': 'url(#' + (active ? 'atlas-arrow-active' : 'atlas-arrow') + ')'});
      const select = graphSvg('path', {class: 'atlas-edge-hit', d: points.path});
      const phrase = edge.from.name + ' ' + edge.relation + ' ' + edge.to.name;
      group.append(stroke, select, graphSvg('title'));
      group.lastChild.textContent = phrase;
      select.addEventListener('click', () => { if (!panAfterTap) callbacks.inspectEdge(edge); });
      svg.append(group);
      labels.push({edge, points, active, phrase});
    }
    const labelBoxes = [];
    for (const {edge, points, active, phrase} of labels) {
      if (labelBoxes.length >= (selected ? 10 : width < 508 ? 4 : 6) && !active) continue;
      const relation = clip(edge.relation, width < 508 ? 21 : 29);
      const half = Math.max(26, relation.length * (width < 508 ? 2.65 : 2.85) + 8);
      const offsets = [[0, 0], [0, -16], [0, 16], [12, -16], [-12, 16], [18, 0], [-18, 0]];
      const box = offsets.map(([dx, dy]) => ({
        x: clamp(points.x + dx, half + 4, width - half - 4), y: clamp(points.y + dy, 15, height - 15), half
      })).find(candidate => {
        if (active) return true;
        const blocked = [...layout.positions.values()].some(position => {
          const xDistance = Math.abs(position.x - candidate.x);
          const icon = Math.abs(position.y - candidate.y) < 27 && xDistance < candidate.half + 17;
          const captionY = position.y + (position.align === 'above' ? -32 : 32);
          const captionWidth = Math.min(position.labelWidth, position.node.name.length * (width < 508 ? 5.45 : 6));
          const caption = Math.abs(captionY - candidate.y) < 18 && xDistance < candidate.half + captionWidth / 2;
          return icon || caption;
        });
        return !blocked && !labelBoxes.some(other => Math.abs(other.y - candidate.y) < 22 &&
          Math.abs(other.x - candidate.x) < other.half + candidate.half + 4);
      });
      if (!box) continue;
      if (Math.hypot(points.x - box.x, points.y - box.y) > 7) {
        svg.append(graphSvg('line', {class: 'atlas-label-leader', x1: points.x, y1: points.y, x2: box.x, y2: box.y}));
      }
      labelBoxes.push(box);
      const b = button(relation, 'atlas-edge-label' + (active ? ' is-selected' : ''), () => callbacks.inspectEdge(edge));
      b.title = phrase;
      b.dataset.graphControl = 'edge:' + edge.key;
      b.setAttribute('aria-label', 'Inspect ' + phrase);
      b.style.left = box.x + 'px';
      b.style.top = box.y + 'px';
      plane.append(b);
    }
    for (const location of layout.positions.values()) {
      const node = location.node;
      const b = button('', 'atlas-node ' + location.align, () => callbacks.focus(node.key, 'node:' + node.key));
      b.dataset.graphControl = 'node:' + node.key;
      b.dataset.kind = node.kind;
      const context = qualifier(node);
      b.title = node.name + (context ? ' · ' + context : '');
      b.setAttribute('aria-label', node.name + ', ' + graphKinds[node.kind].label + (context ? ', ' + context : ''));
      if (location.primary) b.setAttribute('aria-current', 'true');
      b.style.left = location.x + 'px';
      b.style.top = location.y + 'px';
      b.style.setProperty('--node-label-width', location.labelWidth + 'px');
      const symbol = el('span', 'atlas-node-symbol');
      symbol.append(graphIcon(node.kind));
      const caption = context ? clip(node.name, 25) + ' · ' + context.replace('Fact ', '') : node.name;
      b.append(symbol, el('span', 'atlas-node-caption', caption));
      plane.append(b);
    }
    updateCamera();
  }
  const observer = new ResizeObserver(paint);
  observer.observe(viewport);
  return {surface, paint, unmount: () => observer.disconnect()};
}
