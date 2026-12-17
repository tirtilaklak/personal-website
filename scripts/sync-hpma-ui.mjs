// Copy the hosted UI without a workspace snapshot or the website owner's relay.
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import {resolve, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const source = process.argv[2];
if (!source) throw Error('Pass the directory containing the HPMA web UI.');
const target = fileURLToPath(new URL('../public/admin/hpma-ui/', import.meta.url));
const read = file => readFile(join(resolve(source), file), 'utf8');

function change(text, from, to) {
  if (text.split(from).length !== 2) throw Error('The HPMA UI changed. Check the embed before copying.');
  return text.replace(from, to);
}

function changeCalls(text, from, to) {
  if (!text.includes(from)) throw Error('The HPMA navigation changed. Check the embed before copying.');
  return text.replaceAll(from, to);
}

const transport = await readFile(new URL('./hpma-frame-transport.js', import.meta.url), 'utf8');
const [client, parent, ...extra] = transport.split('// Parent-only module.');
if (!parent || extra.length || !client.includes('function requestFromAdmin(')) throw Error('The HPMA relay boundary changed.');

let html = change(await read('index.html'), '<head>',
  '<head>\n  <meta name="robots" content="noindex,nofollow">\n  <meta name="referrer" content="no-referrer">');
html = change(html, '<a class="brand" href="#board"', '<a class="brand" href="/admin#board"');
const files = new Set();
html = html.replace(/(href|src)="\/([a-z][a-z0-9-]*\.(?:css|js))"/g, (_, attribute, file) => {
  files.add(file);
  return attribute + '="./' + file + '"';
});
if (!files.has('app.js') || !files.has('style.css')) throw Error('Missing workspace assets.');

const assets = await Promise.all([...files].map(async file => {
  let content = await read(file);
  if (file === 'graph.js' && !content.includes('function graphModel(')) {
    const parts = (await read('graph-model.mjs')).split('\nexport {');
    if (parts.length !== 2 || !parts[0].includes('function graphModel(')) {
      throw Error('Check the graph model before copying the UI.');
    }
    content = parts[0] + '\n' + content;
  }
  if (file === 'app.js') {
    content = change(content, "'use strict';\n", '');
    if (!content.includes('Earlier decisions')) {
      // Older HPMA clients discarded every ledger entry after the first.
      const decisionLinks = await readFile(new URL('./hpma-board-decisions.js', import.meta.url), 'utf8');
      content = change(content, 'const latest = graphDecisionLedger(facts, project)[0];',
        'const [latest, ...earlier] = graphDecisionLedger(facts, project);');
      content = change(content, 'projectContext(highlights, latest);', 'projectContext(highlights, latest, earlier);');
      content = change(content, 'function projectContext(highlights, latest) {', 'function projectContext(highlights, latest, earlier) {');
      content = change(content, "decision.append(button('View decision and evidence', 'text-button evidence-link',\n      () => openGraph({project, fact: latest.fact.id})));",
        'appendAdminDecisionLinks(decision, project, latest, earlier);');
      content = decisionLinks + '\n' + content;
    }
    content = change(content, "fetch(path, {cache: 'no-store', credentials: 'same-origin', ...opts})",
      'requestFromAdmin(path, opts)');
    content = change(content, 'loseWorkspaceAccess();', 'loseWorkspaceAccess(err);');
    content = change(content, 'new URL(location.pathname, location.origin)', 'new URL(adminPath, location.origin)');
    content = change(content, 'a.href = routeHash(destination, scope);',
      'a.href = adminWorkspaceHref(routeHash(destination, scope));');
    content = changeCalls(content, 'history.pushState(', 'pushFrameRoute(');
    content = changeCalls(content, 'history.replaceState(', 'replaceFrameRoute(');
    content = changeCalls(content, 'history.back()', 'frameRouteBack()');
    content = client + '\nlistenForAdminRoute();\n' + content;
  } else if (file === 'save-state.js') {
    content = change(content, 'function loseWorkspaceAccess() {', 'function loseWorkspaceAccess(err) {');
    content = change(content, 'loseWorkspaceAccess(); return;', 'loseWorkspaceAccess(err); return;');
    content = change(content, "  syncStatus('Sign-in required');\n  notify('Sign in with your HPMA owner account and reload.', true);",
      "  const serviceDenied = err?.code === 'hpma_service_access';\n" +
      "  syncStatus(serviceDenied ? 'HPMA connection denied' : 'Sign-in required');\n" +
      "  notify(serviceDenied ? err.message : 'Sign in to your website admin and reload.', true);");
    content = change(content, 'function retainSave(pending) {',
      'function retainSave(pending) {\n  if (hpmaFrameRevoked) { pendingSave = null; paintPendingSave(); return; }');
    content = change(content, 'if (pendingLoaded) return;', 'if (hpmaFrameRevoked || pendingLoaded) return;');
  }
  return [file, content];
}));

await mkdir(target, {recursive: true});
await Promise.all(assets.map(([file, content]) => writeFile(join(target, file), content)));
await writeFile(join(target, 'index.html'), html);
