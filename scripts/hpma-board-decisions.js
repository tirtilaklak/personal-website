// The portfolio hosts the graph under /admin, including links opened in a new tab.
function appendAdminDecisionLinks(preview, projectName, latest, earlier) {
  function recordLink(label, cls, record) {
    const fact = String(record.fact.id);
    const link = el('a', cls, label);
    link.href = adminWorkspaceHref(routeHash('graph', projectName, {fact}));
    link.target = '_top';
    link.onclick = event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      openGraph({project:projectName, fact});
    };
    return link;
  }

  preview.append(recordLink('View decision and evidence', 'text-button evidence-link', latest));
  if (!earlier.length) return;
  const history = el('details', 'latest');
  history.append(el('summary', '', 'Earlier decisions (' + earlier.length + ')'));
  for (const record of earlier) {
    history.append(recordLink(record.title, 'project-fact claim', record));
  }
  preview.append(history);
}
