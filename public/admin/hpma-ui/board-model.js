'use strict';

const views = {board: 'Projects', graph: 'Context graph'};
const statuses = {queued: 'Queued', running: 'Running', review: 'In review', done: 'Done', blocked: 'Blocked'};
const taskOrder = ['review', 'blocked', 'running', 'queued', 'done'];
const privateGraphId = /^(?:[1-9][0-9]{0,17}|pending-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;

function readRoute(hash) {
  const [route, params] = hash.slice(1).split('?');
  const values = new URLSearchParams(params);
  const parsed = {
    view: Object.hasOwn(views, route) ? route : 'board',
    project: values.get('project') || ''
  };
  if (parsed.view === 'graph') {
    const fact = values.get('fact');
    const node = values.get('node');
    if (fact && privateGraphId.test(fact)) parsed.fact = fact;
    if (node && node.length <= 160) parsed.node = node;
  } else if (route === 'board') {
    const task = values.get('task');
    if (task && privateGraphId.test(task)) parsed.task = task;
  }
  return parsed;
}

function routeHash(destination, scope, {fact, node, task} = {}) {
  const params = new URLSearchParams();
  if (scope) params.set('project', scope);
  if (destination === 'graph') {
    if (fact && privateGraphId.test(String(fact))) params.set('fact', fact);
    if (node && node.length <= 160) params.set('node', node);
  } else if (destination === 'board' && task && privateGraphId.test(String(task))) {
    params.set('task', task);
  }
  const encoded = params.toString();
  return '#' + destination + (encoded ? '?' + encoded : '');
}

function taskSearch(task, search) {
  if (!search) return true;
  const needle = search.toLowerCase();
  return [task.project || 'Unassigned', task.brief, task.state, statuses[task.state], task.answer]
    .some(value => String(value ?? '').toLowerCase().includes(needle));
}

function visibleTasks(tasks, {search = '', scope = '', filter = 'open'} = {}) {
  return tasks.filter(task => (!scope || task.project === scope) && taskSearch(task, search) &&
    (filter === 'all' || (filter === 'open' ? task.state !== 'done' : task.state === filter)));
}

function usefulProjectFacts(facts, name, today) {
  const rows = facts.filter(fact => {
    const relation = fact.relation.trim().toLowerCase();
    return fact.projects.includes(name) && (!fact.valid_from || fact.valid_from <= today) &&
      (!fact.valid_until || fact.valid_until >= today) &&
      relation !== 'recorded a decision' && !relation.startsWith('recorded an outcome for decision #') &&
      relation !== 'entity type' &&
      !(relation === 'works on' && fact.object.toLowerCase() === name.toLowerCase());
  });
  // Prefer notes specific to this project. IDs order saved records without assigning dates.
  const byLatest = (left, right) => String(right.id).length - String(left.id).length ||
    String(right.id).localeCompare(String(left.id));
  rows.sort((left, right) => left.projects.length - right.projects.length || byLatest(left, right));
  const goal = rows.find(fact => fact.projects.length === 1 && /\b(goal|priority|milestone)\b/i.test(fact.relation));
  return goal ? [goal, ...rows.filter(fact => fact !== goal)].slice(0, 3) : rows.slice(0, 3);
}

function formatProjectBrief(name, tasks, highlights, latest) {
  const compact = (value, limit) => {
    const line = value.trim().replace(/\s+/gu, ' ');
    return line.length > limit ? line.slice(0, limit - 1).trimEnd() + '…' : line;
  };
  const lines = [name, '', 'Open tasks'];
  const open = visibleTasks(tasks, {scope: name});
  const rank = task => {
    const index = taskOrder.indexOf(task.state);
    return index < 0 ? taskOrder.length : index;
  };
  const ordered = open.sort((left, right) => rank(left) - rank(right));
  for (const task of ordered.slice(0, 8)) {
    const label = /^[1-9]\d{0,17}$/.test(String(task.id)) ? '#' + task.id + ' · ' : '';
    lines.push('- ' + label + (statuses[task.state] || task.state) + ' · ' + compact(task.brief, 240));
  }
  if (!open.length) lines.push('No open tasks.');
  if (open.length > 8) lines.push(String(open.length - 8) + ' more on the project board.');

  if (latest) {
    lines.push('', 'Latest decision', compact(latest.title, 300));
    if (latest.reason) lines.push('Reason · ' + compact(latest.reason, 280));
    if (latest.fact.source) lines.push('Source · ' + compact(latest.fact.source, 170));
    if (latest.outcomes.length) {
      const outcome = latest.outcomes[0];
      lines.push('Outcome · ' + compact(outcome.object, 280));
      if (outcome.source) lines.push('Outcome source · ' + compact(outcome.source, 170));
    }
  }
  if (highlights.length) {
    lines.push('', 'Saved facts');
    for (const fact of highlights) {
      const shared = fact.projects.length > 1 ? ' (linked to other projects too)' : '';
      const claim = compact([fact.subject, fact.relation, fact.object].join(' '), 220);
      lines.push('- ' + claim + shared);
      if (fact.source) lines.push('  Source · ' + compact(fact.source, 170));
    }
  }
  return lines.join('\n');
}

function resolveBoardTask(model, id, scope = '') {
  if (!privateGraphId.test(String(id))) return undefined;
  const aliases = model.rowAliases?.work;
  const current = aliases && Object.hasOwn(aliases, id) ? String(aliases[id]) : String(id);
  const assigned = model.tasks.find(task => String(task.id) === current && (!scope || task.project === scope));
  if (assigned || scope) return assigned;
  const local = model.unassigned?.find(task => String(task.id) === current);
  return local && {...local, project: '', localOnly: true};
}
