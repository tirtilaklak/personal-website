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
const graphFactSearch = new RegExp('^(?:fact\\s*)?#(' + graphIdentifier + ')$');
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
const graphFactLabel = fact => /^pending-/.test(graphId(fact)) ? 'Saved in cloud' : 'Fact #' + graphId(fact);
const graphClaim = fact => [fact.subject, fact.relation, fact.object].join(' ');
function graphResolvedFactId(board, id) {
  const aliases = board.rowAliases?.graph;
  const assigned = aliases && Object.hasOwn(aliases, id) ? String(aliases[id]) : '';
  return /^[1-9][0-9]{0,17}$/.test(assigned) ? assigned : id;
}

function graphNewestFirst(facts) {
  const order = new Map(facts.map((fact, index) => [graphId(fact), index]));
  return (a, b) => {
    const left = graphId(a), right = graphId(b);
    const leftPending = left.startsWith('pending-'), rightPending = right.startsWith('pending-');
    if (leftPending !== rightPending) return Number(rightPending) - Number(leftPending);
    if (!leftPending) return graphCompareIds(b, a);
    return order.get(right) - order.get(left);
  };
}

function graphDecisionLedger(facts, project = '', newest = graphNewestFirst(facts)) {
  const decisions = new Map();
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
  // Keep search text separate from the claims. Indexed aliases help find a
  // record, but a hit on an alias cannot create a relationship.
  const keywords = new Map(), aliases = new Map();
  for (const [key, entity] of index) {
    const terms = [entity.name, ...(entity.aliases || [])].map(graphKey).join('\0');
    aliases.set(key, terms);
    for (const rawId of entity.fact_ids || []) {
      const id = String(rawId);
      if (!keywords.has(id)) keywords.set(id, []);
      keywords.get(id).push(terms);
    }
  }
  const factsById = new Map(), byProject = new Map();
  const facts = board.facts.map(fact => {
    const row = {fact, id: graphId(fact), subject: keyFor(fact.subject), object: keyFor(fact.object),
      relation: graphKey(fact.relation), text: [graphFactLabel(fact), fact.subject, fact.relation, fact.object, fact.source,
        ...fact.projects].map(graphKey).join('\0')};
    const extra = new Set(keywords.get(row.id));
    for (const key of [row.subject, row.object]) if (aliases.has(key)) extra.add(aliases.get(key));
    if (extra.size) row.text += '\0' + [...extra].join('\0');
    factsById.set(row.id, fact);
    for (const name of new Set(fact.projects)) {
      if (!byProject.has(name)) byProject.set(name, []);
      byProject.get(name).push(row);
    }
    return row;
  });
  const newest = graphNewestFirst(board.facts);
  const decisions = graphDecisionLedger(board.facts, '', newest);
  const catalog = {index, names, projectNames, factsById, byProject, facts, decisions, newest};
  graphCatalogs.set(board, catalog);
  return catalog;
}

function graphModel(board, {scope = '', query = '', dates = 'all', today = graphToday()} = {}) {
  const {index, names, projectNames, factsById, byProject, facts, decisions: ledger, newest} = graphCatalog(board);
  const nodes = new Map();
  const decisions = scope ? ledger.filter(decision => decision.fact.subject === scope) : ledger;
  const decisionsById = new Map(decisions.map(d => [graphId(d.fact), d]));
  const outcomesById = new Map(decisions.flatMap(d => d.outcomes.map(f => [graphId(f), d])));
  const match = graphKey(query);
  const idMatch = graphFactSearch.exec(match);
  const exactId = idMatch && graphResolvedFactId(board, idMatch[1]);
  const terms = [...new Set(match.split(' '))];
  const scoped = scope ? byProject.get(scope) || [] : facts;
  const dateMatches = scoped.filter(({fact}) => {
    const status = graphStatus(fact, today);
    return dates === 'active' ? !['scheduled', 'expired'].includes(status) : dates === 'all' || dates === status;
  });
  // Combine project, name and source terms in any order. Keep pasted fact
  // numbers exact so #12 never selects #123 or a decision referencing #12.
  const matches = !match ? dateMatches : dateMatches.filter(row =>
    exactId ? row.id === exactId : terms.every(term => row.text.includes(term)));
  const matchIds = new Set(matches.map(row => row.id));
  const dateIds = new Set(dateMatches.map(row => row.id));
  const subjects = new Set(scoped.map(row => row.subject));
  const claims = new Map(), edgeMap = new Map(), projectCounts = new Map();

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
    for (const name of new Set(fact.projects)) {
      if (scope && scope !== name) continue;
      projectCounts.set(name, (projectCounts.get(name) || 0) + 1);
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
    claims, factsById, decisions, decisionsById, outcomesById, today, projectCounts, newest};
}


function graphClusterOrder(nodes) {
  const groups = new Map(Object.keys(graphKinds).map(kind => [kind, []]));
  for (const node of nodes) groups.get(node.kind).push(node);
  return [...groups].filter(([, members]) => members.length).map(([kind, members]) => ({kind, members}));
}

function graphClusterSample(groups, limit = Infinity) {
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

// A map has one anchor and a page of neighbors. Only real model edges are
// relationships. Project tags, mentions and search results are navigation.
function graphDatedCaption(caption, fact, model) {
  if (!model || !fact) return caption;
  const status = graphStatus(fact, model.today);
  return status === 'scheduled' || status === 'expired' ? graphDateStates[status] + ' · ' + caption : caption;
}

function graphSuggestionLabel(node) {
  // Identical values may describe different people. Preserve the claim behind each.
  if (node.kind === 'value' && node.fact) return node.fact.subject + ' · ' + node.fact.relation;
  return graphKinds[node.kind].label;
}

function graphRecordBranch(fact, model, role) {
  const id = graphId(fact);
  const decision = model?.decisionsById.get(id);
  const outcome = model?.outcomesById.get(id);
  const kind = decision ? 'decision' : outcome ? 'outcome' : 'record';
  const name = decision?.title || (outcome ? fact.object : graphClaim(fact));
  const node = {key: '!record:' + id, kind, fact, name};
  let caption = decision ? 'Decision' : outcome ? 'Outcome' : role === 'mention' ? 'Mention' : graphFactLabel(fact);
  if (role === 'result' && fact.projects.length) caption += ' · ' + fact.projects.join(', ');
  return {node, role, caption: graphDatedCaption(caption, fact, model), fact};
}

function graphRelationBranch(edge, anchor, model) {
  const node = edge.from === anchor ? edge.to : edge.from;
  let caption = edge.relation;
  if (node.kind === 'project') {
    const count = model?.projectCounts.get(node.project);
    if (count != null) caption = graphCount(count, 'fact');
  } else if (node.kind === 'decision' && node.fact) {
    const decision = model?.decisionsById.get(graphId(node.fact));
    caption = decision ? 'Decision · ' + graphCount(decision.refs.length, 'citation') : 'Decision';
  } else if (node.kind === 'outcome') {
    caption = 'Outcome';
  } else if (node.kind === 'evidence' && node.fact) {
    caption = 'Evidence · ' + graphFactLabel(node.fact);
  } else if (node === edge.from) {
    caption = edge.relation + ' ' + anchor.name;
  }
  const name = node.kind === 'evidence' && node.fact ? graphClaim(node.fact) : node.name;
  const fact = node.fact || edge.facts[0];
  if (edge.facts.length === 1) caption = graphDatedCaption(caption, fact, model);
  return {node, name, role: 'relationship', caption, edge, fact};
}

function graphConnections(node, model) {
  const direct = new Set(), seen = new Set();
  const decisions = [], people = [], records = [], outcomes = [], evidence = [], other = [];
  // Use one line per neighbor, including the case of several relations to
  // the same person. The inspector keeps every individual relationship.
  for (const edge of node.relations) {
    const item = graphRelationBranch(edge, node, model);
    if (item.node === node || direct.has(item.node.key)) continue;
    direct.add(item.node.key);
    for (const fact of edge.facts) seen.add(graphId(fact));
    const target = item.node.kind === 'decision' ? decisions :
      item.node.kind === 'outcome' ? outcomes : item.node.kind === 'evidence' ? evidence :
      ['person','organization','project'].includes(item.node.kind) ? people : other;
    target.push(item);
  }
  for (const [facts, role] of [[node.linked, 'linked'], [node.mentions, 'mention']]) {
    for (const fact of facts) {
      const id = graphId(fact);
      if (seen.has(id)) continue;
      seen.add(id);
      records.push(graphRecordBranch(fact, model, role));
    }
  }
  const newest = model?.newest || ((a, b) => graphCompareIds(b, a));
  for (const group of [decisions, outcomes, records, other]) group.sort((a, b) => newest(a.fact, b.fact));
  if (node.kind === 'decision') return [...evidence, ...outcomes, ...people, ...other, ...records];
  // Give recent decisions, names and long-form facts a place on the first
  // screen. Retain the complete set and page it in a stable order.
  const groups = [decisions, people, records, other, outcomes, evidence];
  return graphClusterSample(groups.map(members => ({members})));
}

function graphOverviewData(model, scope, query) {
  if (query) {
    return {anchor: null, mode: 'results', branches: model.matches.slice().sort(model.newest)
      .map(fact => graphRecordBranch(fact, model, 'result'))};
  }
  const projects = model.sorted.filter(node => node.project && model.projectCounts.has(node.project));
  const project = projects.find(node => node.project === scope);
  if (!project && projects.length > 1) {
    // An owner's name is shown only when that same subject has an explicit
    // works-on claim for every project in the view.
    const byOwner = new Map();
    for (const edge of model.edges) {
      if (!edge.to.project || graphKey(edge.relation) !== 'works on' || edge.to === edge.from ||
          !edge.facts.some(f => f.projects.includes(edge.to.project) &&
            !['expired','scheduled'].includes(graphStatus(f, model.today)))) continue;
      if (!byOwner.has(edge.from)) byOwner.set(edge.from, new Map());
      byOwner.get(edge.from).set(edge.to, edge);
    }
    const owners = [...byOwner].filter(([, links]) => projects.every(project => links.has(project)));
    const [anchor, links] = owners.length === 1 ? owners[0] : [null, null];
    projects.sort((a,b) => model.projectCounts.get(b.project) - model.projectCounts.get(a.project) ||
      a.name.localeCompare(b.name));
    return {anchor, mode: 'projects', branches: projects.map(node => anchor ?
      graphRelationBranch(links.get(node), anchor, model) :
      {node, role: 'project', caption: graphCount(model.projectCounts.get(node.project), 'fact')})};
  }
  const anchor = project || projects[0] || model.sorted.find(node => !node.fact) || model.sorted[0] || null;
  return {anchor, mode: 'connections', branches: anchor ? graphConnections(anchor, model) : []};
}

function graphBranchLayout({anchor, mode, branches}, {width, height, page = 0, reveal = ''}, limit) {
  const stack = width < 535;
  const maxRows = stack ? Math.floor((height - 72) / 55) : Math.floor((height - 12) / 85) * 2;
  const capacity = Math.max(1, Math.min(6, maxRows, limit || Infinity));
  const pageCount = Math.max(1, Math.ceil(branches.length / capacity));
  const active = reveal ? branches.findIndex(b => b.node.key === reveal) : -1;
  page = active < 0 ? Math.max(0, Math.min(page, pageCount - 1)) : Math.floor(active / capacity);
  const offset = page * capacity;
  const items = branches.slice(offset, offset + capacity);
  const count = items.length;
  const padding = stack ? 12 : Math.min(26, width * .027);
  const indent = Math.min(30, width * .08);
  const rootW = stack ? width - padding * 2 : Math.min(190, Math.max(142, width * .22));
  const rootH = stack ? 54 : 108;
  const root = {node: anchor, primary: true, width: rootW, height: rootH,
    x: !stack && count === 1 ? width * .27 : width / 2,
    y: stack && count ? padding + rootH / 2 : height / 2};
  const positions = new Map();
  if (anchor) positions.set(anchor.key, root);
  const perSide = Math.ceil(count / 2);
  const top = padding + rootH + 4;
  const rowH = Math.min(90, (height - top - padding + 4) / (count || 1));
  const leaves = items.map((branch, index) => {
    const right = count === 1 || index % 2 === 1;
    const sideCount = right ? Math.max(1, count - perSide) : perSide;
    const step = Math.min(height / sideCount, 148);
    const w = stack ? width - padding * 2 - indent : Math.min(250, width * .295);
    const x = stack ? width / 2 + indent / 2 : right ? width - padding - w / 2 : padding + w / 2;
    const y = stack ? top + rowH * (index + .5) : height / 2 + step * (Math.floor(index / 2) - (sideCount - 1) / 2);
    const item = {node: branch.node, branch, x, y, width: w, height: stack ? Math.min(64, rowH - 6) : Math.min(88, step - 16)};
    positions.set(branch.node.key, item);
    return item;
  });
  return {root, mode, stack, leaves, positions, bounds: [], page, pageCount, offset, capacity,
    edges: items.flatMap(branch => branch.edge ? [branch.edge] : []), total: branches.length + Number(!!anchor)};
}

function graphOverviewLayout(model, options) {
  return graphBranchLayout(graphOverviewData(model, options.scope, options.query), options);
}

function graphFocusLayout(node, options, limit) {
  return graphBranchLayout({anchor: node, mode: 'connections', branches: graphConnections(node, options.model)}, options, limit);
}

function graphBranchPath(root, leaf, stack) {
  if (stack) {
    const x = root.x - root.width / 2 + 9;
    const y = root.y + root.height / 2;
    return 'M ' + x + ' ' + y + ' V ' + (leaf.y - 10) + ' q 0 10 10 10 H ' + (leaf.x - leaf.width / 2);
  }
  const direction = Math.sign(leaf.x - root.x);
  const x1 = root.x + direction * root.width / 2;
  const x2 = leaf.x - direction * leaf.width / 2;
  const middle = (x1 + x2) / 2;
  return 'M ' + x1 + ' ' + root.y + ' C ' + middle + ' ' + root.y + ' ' + middle + ' ' + leaf.y + ' ' + x2 + ' ' + leaf.y;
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

function graphMap(model, selected, edgeKey, callbacks, {scope, query, camera, factId = ''}) {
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
  const help = el('p', 'atlas-sr', 'Choose a name for its connections or a fact for its source. Use plus and minus to zoom. When zoomed in, drag or use arrow keys to pan.');
  help.id = 'atlas-map-help';
  const plane = el('div', 'atlas-map-plane');
  viewport.append(plane);
  surface.append(help, viewport);

  const foot = el('div', 'atlas-map-footer');
  const picker = el('label', 'atlas-map-picker');
  const chooser = el('select');
  chooser.dataset.graphControl = 'chooser';
  picker.append(el('span', 'atlas-sr', 'Focus on a record'), chooser);
  chooser.append(option('Find a connection', ''));
  const titles = new Map();
  for (const node of model.sorted) {
    if (node.fact) titles.set(node.name, (titles.get(node.name) || 0) + 1);
  }
  const qualifier = node => {
    if (!node.fact || !(titles.get(node.name) > 1)) return '';
    const id = graphId(node.fact);
    return id.startsWith('pending-') ? 'ID ' + id.slice(8, 16) : graphFactLabel(node.fact);
  };
  // Keep every named project and all result types within keyboard reach.
  const listed = model.sorted.filter((node, i) => i < 240 || !['value','record','evidence'].includes(node.kind));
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
  const pager = el('div', 'atlas-pager');
  const previous = button('Previous', 'atlas-control', () => turnPage(-1));
  const next = button('Next', 'atlas-control', () => turnPage(1));
  previous.dataset.graphControl = 'previous-page';
  next.dataset.graphControl = 'next-page';
  const pageText = el('span', 'atlas-page-count');
  pageText.setAttribute('aria-live', 'polite');
  pager.append(previous, pageText, next);
  foot.append(picker, pager);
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
    const extra = Math.max(0, (camera.scale - 1) / 2);
    camera.x = clamp(camera.x, -width * extra, width * extra);
    camera.y = clamp(camera.y, -height * extra, height * extra);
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
    if (camera.scale <= 1 || event.button !== 0) return;
    down = {id: event.pointerId, x: event.clientX, y: event.clientY, left: camera.x, top: camera.y};
  };
  // A magnified card can fill the whole phone. Let a drag start on it,
  // without treating release as a request to open that record.
  viewport.addEventListener('click', event => {
    if (!panAfterTap || !event.detail) return;
    event.preventDefault();
    event.stopPropagation();
    panAfterTap = false;
  }, true);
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
  viewport.addEventListener('focusin', event => {
    if (event.target === viewport || camera.scale <= 1) return;
    const bounds = viewport.getBoundingClientRect(), rect = event.target.getBoundingClientRect();
    const offset = (min, max) => min < 0 ? -min : max > 0 ? -max : 0;
    camera.x += offset(rect.left - bounds.left - 6, rect.right - bounds.right + 6);
    camera.y += offset(rect.top - bounds.top - 6, rect.bottom - bounds.bottom + 6);
    updateCamera();
  });
  viewport.onkeydown = event => {
    if (event.target !== viewport || event.metaKey || event.ctrlKey || event.altKey) return;
    const step = 35;
    const keys = {ArrowRight: ['x', -step], ArrowLeft: ['x', step], ArrowUp: ['y', step], ArrowDown: ['y', -step]};
    if (camera.scale > 1 && Object.hasOwn(keys, event.key)) {
      const [axis, delta] = keys[event.key];
      camera[axis] += delta;
      updateCamera();
    } else if (['+', '=', '-'].includes(event.key)) {
      changeZoom(event.key === '-' ? -.25 : .25);
    } else return;
    event.preventDefault();
  };

  const data = selected ? {anchor: selected, mode: 'connections', branches: graphConnections(selected, model)}
    : graphOverviewData(model, scope, query);
  const {anchor, mode, branches} = data;
  viewport.style.setProperty('--map-rows', String(Math.min(6, Math.max(1, branches.length))));
  const matchesSelection = branch => !!(
    (edgeKey && branch.edge?.key === edgeKey) ||
    (factId && (branch.fact && graphId(branch.fact) === factId || branch.edge?.facts.some(f => graphId(f) === factId)))
  );
  const active = branches.find(matchesSelection);
  let reveal = active?.node.key || '';
  let layout;

  function turnPage(step) {
    if (!layout) return;
    Object.assign(camera, {scale: 1, x: 0, y: 0, page: layout.page + step});
    reveal = '';
    paint(true);
    if (document.activeElement === document.body || document.activeElement?.disabled) {
      (step < 0 ? next : previous).focus({preventScroll: true});
    }
  }
  const openNode = node => callbacks.focus(node.key, 'node:' + node.key);
  function openBranch(branch) {
    const {node, role, fact} = branch;
    if (fact && (role !== 'relationship' || ['evidence', 'value', 'outcome'].includes(node.kind))) {
      if (callbacks.inspectFact) return callbacks.inspectFact(fact);
      if (typeof graphInspect === 'function') return graphInspect('fact', graphId(fact));
    }
    openNode(node);
  }
  function describe() {
    const count = branches.length;
    const label = mode === 'projects' ? 'project' : mode === 'results' ? 'result' : 'connection';
    const range = layout.pageCount > 1 ?
      (layout.offset + 1) + '–' + (layout.offset + layout.leaves.length) + ' of ' : '';
    const rootName = anchor?.name || (mode === 'results' ? query : 'Projects');
    const summary = graphCount(count, label);
    title.textContent = mode === 'projects' ? 'Project map' : mode === 'results' ? 'Matching facts' :
      anchor ? graphKinds[anchor.kind].label : rootName;
    title.title = title.textContent;
    description.textContent = mode === 'projects' ? 'Choose a project to see its connections.' :
      count ? range + summary : 'No other connections in this view.';
    pager.hidden = layout.pageCount <= 1;
    previous.disabled = !layout.page;
    next.disabled = layout.page === layout.pageCount - 1;
    pageText.textContent = (layout.page + 1) + ' / ' + layout.pageCount;
    pageText.setAttribute('aria-label', 'Page ' + (layout.page + 1) + ' of ' + layout.pageCount);
    let caption = summary;
    if (mode === 'projects' && anchor) caption = 'Works on ' + summary;
    else if (anchor?.fact) caption = graphFactLabel(anchor.fact);
    else if (model.projectCounts.has(anchor?.project)) caption = graphCount(model.projectCounts.get(anchor.project), 'fact');
    else if (anchor) {
      const facts = [...anchor.linked, ...anchor.mentions, ...anchor.relations.flatMap(edge => edge.facts)];
      caption = graphCount(new Set(facts.map(graphId)).size, 'fact');
    }
    return {name: rootName, caption};
  }
  function drawLink(svg, leaf) {
    const {root, stack} = layout;
    const {edge} = leaf.branch;
    const highlighted = matchesSelection(leaf.branch);
    const group = graphSvg('g', {class: 'atlas-edge' + (highlighted ? ' is-selected' : '')});
    const path = graphBranchPath(root, leaf, stack);
    const x = leaf.x + leaf.width * .5 * (stack || leaf.x > root.x ? -1 : 1);
    const y = leaf.y;
    group.append(graphSvg('path', {class: 'atlas-edge-line', d: path}),
      graphSvg('circle', {class: 'atlas-edge-dot', cx: x, cy: y, r: 3.2}));
    if (edge) {
      const phrase = edge.from.name + ' ' + edge.relation + ' ' + edge.to.name;
      const label = graphSvg('title');
      label.textContent = phrase;
      // In the compact tree only the final turn is unique. Ignore the shared
      // trunk so tapping it cannot select an unrelated branch.
      const hit = graphSvg('path', {class: 'atlas-edge-hit', d: stack ? 'M ' + (x - 16) + ' ' + y + ' H ' + x : path,
        role: 'button', tabindex: 0, 'aria-label': 'Inspect ' + phrase});
      hit.dataset.graphControl = 'edge:' + edge.key;
      hit.addEventListener('click', () => callbacks.inspectEdge(edge));
      hit.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); callbacks.inspectEdge(edge); }
      });
      group.append(label, hit);
    } else {
      group.classList.add('is-context');
      group.setAttribute('aria-hidden', 'true');
    }
    svg.append(group);
    return group;
  }
  function drawNode(location, rootInfo, link) {
    const {node, branch, primary} = location;
    const info = primary ? rootInfo : branch;
    const context = node ? qualifier(node) : '';
    const name = info.name || node.name;
    const kind = node?.kind || (mode === 'projects' ? 'project' : 'record');
    const caption = context && !info.caption.includes(context) ? info.caption + ' · ' + context : info.caption;
    const item = !node ? el('div', 'atlas-node') : button('', 'atlas-node', () => {
      if (!primary) openBranch(branch);
      else if (selected) callbacks.details();
      else openNode(node);
    });
    if (node) item.dataset.graphControl = 'node:' + node.key;
    item.dataset.kind = kind;
    item.title = name + ' · ' + caption;
    if (node) item.setAttribute('aria-label', name + ', ' + graphKinds[kind].label + ', ' + caption);
    if (primary) {
      item.classList.add('atlas-hub');
      if (selected) item.setAttribute('aria-current', 'true');
    } else {
      if (matchesSelection(branch)) item.classList.add('is-selected');
      item.onmouseenter = item.onfocus = () => link.classList.add('is-active');
      item.onmouseleave = item.onblur = () => link.classList.remove('is-active');
    }
    Object.assign(item.style, {left: location.x + 'px', top: location.y + 'px',
      width: location.width + 'px', height: location.height + 'px'});
    const symbol = el('span', 'atlas-node-symbol');
    symbol.append(graphIcon(kind));
    const copy = el('span', 'atlas-node-copy');
    copy.append(el('span', 'atlas-node-name', name), el('span', 'atlas-node-caption', caption));
    item.append(symbol, copy);
    plane.append(item);
  }

  function paint(force = false) {
    const w = viewport.clientWidth, h = viewport.clientHeight;
    if (!w || !h || (force !== true && w === width && h === height)) return;
    const previousFocus = plane.contains(document.activeElement) ? document.activeElement.dataset.graphControl : '';
    if (!reveal && previousFocus?.startsWith('node:')) reveal = previousFocus.slice(5);
    width = w;
    height = h;
    layout = graphBranchLayout(data, {width, height, page: camera.page, reveal});
    camera.page = layout.page;
    reveal = '';
    const rootInfo = describe();
    plane.replaceChildren();
    plane.classList.toggle('is-stacked', layout.stack);
    plane.style.width = width + 'px';
    plane.style.height = height + 'px';
    const svg = graphSvg('svg', {class: 'atlas-map-links', width, height, viewBox: '0 0 ' + width + ' ' + height});
    plane.append(svg);
    drawNode(layout.root, rootInfo);
    for (const leaf of layout.leaves) drawNode(leaf, rootInfo, drawLink(svg, leaf));
    updateCamera();
    if (previousFocus) [...plane.querySelectorAll('[data-graph-control]')].find(
      item => item.dataset.graphControl === previousFocus)?.focus({preventScroll: true});
  }
  const observer = new ResizeObserver(paint);
  observer.observe(viewport);
  return {surface, paint, unmount: () => observer.disconnect()};
}
