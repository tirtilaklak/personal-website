import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile, readdir} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {adminWorkspaceHash, adminWorkspaceHref, bindAdminWorkspace, hpmaPendingSaveKey, watchAdminOwner}
  from '../scripts/hpma-frame-transport.js';
import {proxyHpma} from '../lib/hpma-admin-proxy.mjs';
const origin='https://musaeminozdem.com';
const request=(path, data={}, headers={})=>new Request(origin+'/api/admin/'+path,{method:'POST',headers:{
 Origin:origin,'Content-Type':'application/json',Authorization:'Bearer synthetic-owner-id',...headers},body:JSON.stringify(data)});
const deps={serviceToken:'private-test-token',authorizeAdmin:async()=>true};
test('cross-origin requests and unauthorized or signed-out visitors stop before the upstream',async()=>{
 const noUpstream=()=>{throw Error('unexpected outbound request');};
 for (const req of [request('board',{}, {Origin:'https://elsewhere.test'}),request('board',{}, {Authorization:''})])
   assert.equal((await proxyHpma(req,'board',{...deps,fetchUpstream:noUpstream})).status,403);
 assert.equal((await proxyHpma(request('board'),'board',{...deps,authorizeAdmin:async()=>false,fetchUpstream:noUpstream})).status,403);
 assert.equal((await proxyHpma(request('board'),'board',{...deps,serviceToken:undefined,fetchUpstream:noUpstream})).status,503);
});
test('only the verified tokens and supported command go to the fixed HPMA site',async()=>{
 const edit={revision:'8',operationId:'11111111-1111-4111-8111-111111111111',action:{type:'addTask',brief:'Synthetic',project:'Example'}};
 const req=request('edit',edit,{Cookie:'sensitive-fixture','X-HPMA-Bridge':'spoofed', 'X-HPMA-Firebase-Token':'spoofed','OAI-Sites-Authorization':'spoofed'});
 let called=false;
 const result=await proxyHpma(req,'edit',{...deps,fetchUpstream:async(url,options)=>{
    called=true;assert.equal(url,'https://musa-hpma.milkytangerine64.chatgpt.site/api/admin/edit');
    assert.equal(options.method,'POST');assert.equal(options.redirect,'manual');
    assert.deepEqual(options.headers,{'Content-Type':'application/json','OAI-Sites-Authorization':'Bearer private-test-token','X-HPMA-Firebase-Token':'synthetic-owner-id'});
    assert.deepEqual(JSON.parse(options.body),edit);
    return Response.json({error:'Workspace changed.'},{status:409,headers:{'Set-Cookie':'do-not-forward','X-Secret':'fixture'}});
 }});
 assert.equal(called,true);assert.equal(result.status,409);assert.deepEqual(await result.json(),{error:'Workspace changed.'});
 assert.equal(result.headers.get('cache-control'),'private, no-store');assert.equal(result.headers.get('set-cookie'),null);assert.equal(result.headers.get('x-secret'),null);
});
test('board can be read, while arbitrary large bodies, destinations and actions are rejected',async()=>{
 const response=await proxyHpma(request('board'),'board',{...deps,fetchUpstream:async(url,opts)=>{
   assert.ok(url.endsWith('/api/admin/board'));assert.equal(opts.body,'{}');return Response.json({revision:'1',facts:[]});}});
 assert.equal(response.status,200);assert.equal((await response.json()).revision,'1');
 assert.equal((await proxyHpma(request('board',{url:'https://untrusted.test'}),'board',deps)).status,400);
 assert.equal((await proxyHpma(request('board',{x:'a'.repeat(260)}),'board',deps)).status,413);
 assert.equal((await proxyHpma(request('edit',{revision:'1',action:{type:'deleteDatabase'}}),'edit',deps)).status,400);
});
test('a redirected response stays on the private HPMA host and never reaches the browser',async()=>{
  for (const status of [301,302,303,307,308]) {
    let calls=0;
    const result=await proxyHpma(request('board'),'board',{...deps,fetchUpstream:async(url,opts)=>{
      calls++;
      assert.equal(new URL(url).origin,'https://musa-hpma.milkytangerine64.chatgpt.site');
      assert.equal(opts.redirect,'manual');
      return Response.json({private:'synthetic'},{status,headers:{Location:'https://example.invalid/redirect'}});
    }});
    assert.equal(result.status,502);assert.equal(calls,1);
    assert.equal(result.headers.get('Location'),null);
    assert.deepEqual(await result.json(),{error:'The private HPMA connection was redirected.'});
  }
});
test('private service denials stay distinct from a rejected website login', async () => {
  const website = await proxyHpma(request('board'), 'board', {...deps, authorizeAdmin:async()=>false});
  assert.equal(website.status, 403);
  assert.equal((await website.json()).error, 'Sign in with the verified website owner account.');
  for (const status of [401,403]) {
    const privateService = await proxyHpma(request('board'), 'board', {...deps,
      fetchUpstream:async()=>new Response('private service detail', {status})});
    assert.equal(privateService.status, 403);
    const denial = await privateService.json();
    assert.equal(denial.code, 'hpma_service_access');
    assert.match(denial.error, /private HPMA service denied this website/);
    assert.doesNotMatch(denial.error, /private service detail/);
  }
});

test('the embedded app clears the private view and explains which connection failed', async () => {
  const source = await readFile(new URL('../public/admin/hpma-ui/save-state.js', import.meta.url), 'utf8');
  const element = {replaceChildren() {}, remove() {}};
  const ui = {location:new URL(origin + '/admin'), board:{}, edit:{}, needsRepaint:false, newestRequest:0, hpmaFrameRevoked:false,
    $:()=>element, render() {}, syncStatus(text) {ui.status=text;}, notify(text) {ui.message=text;}};
  const lose = runInNewContext(source + '\nloseWorkspaceAccess', ui);
  const message = 'The private HPMA service denied this website’s connection.';
  lose({code:'hpma_service_access', message});
  assert.equal(ui.board, undefined);
  assert.equal(ui.status, 'HPMA connection denied');
  assert.equal(ui.message, message);
  ui.board={};
  lose();
  assert.equal(ui.board, undefined);
  assert.equal(ui.status, 'Sign-in required');
  assert.equal(ui.message, 'Sign in to your website admin and reload.');
});

test('the iframe bundle contains only UI and never ships the owner relay', async () => {
 const directory = new URL('../public/admin/hpma-ui/', import.meta.url);
 const names = await readdir(directory);
 assert.deepEqual(names.sort(), ['app.js','board-model.js','decisions.js','graph.css','graph.js','index.html','save-state.js','style.css']);
 const assets = Object.fromEntries(await Promise.all(names.map(async name => [name, await readFile(new URL(name, directory), 'utf8')])));
 const bundle = Object.values(assets).join('\n');
 assert.match(assets['app.js'], /parent\.postMessage\(\{type: 'hpma\.workspace\.request'/);
 assert.match(assets['app.js'], /location\.origin, \[channel\.port2\]/);
 assert.doesNotMatch(bundle, /HPMA_SITE_SERVICE_TOKEN|X-HPMA-Bridge|hpma-snapshot|OAI-Sites-Authorization|X-HPMA-Firebase-Token|Bearer |getIdToken|bindAdminWorkspace|synthetic-firebase-id/);
 assert.doesNotMatch(assets['app.js'], /await fetch\(path,/);
 assert.match(assets['app.js'], /new URL\(adminPath, location\.origin\)/);
 assert.match(assets['index.html'], /href="\/admin#board"/);
 assert.match(assets['index.html'], /src="\.\/app.js"/);
});

test('the project board links the latest and each earlier decision to its own graph record', async () => {
  const assets = await Promise.all(['board-model.js','graph.js','app.js'].map(name =>
    readFile(new URL('../public/admin/hpma-ui/' + name, import.meta.url), 'utf8')));
  const descendants = node => [node, ...node.children.flatMap(descendants)];
  const create = tag => ({
    tag, children:[], textContent:'',
    append(...items) {this.children.push(...items);}, addEventListener() {},
    querySelector(name) {return descendants(this).find(node=>node.tag===name);}
  });
  const elements = new Map(['content','summary','tools'].map(id=>[id,create('div')]));
  const visited = [];
  const page = {
    window:{addEventListener() {}}, URLSearchParams,
    followGraph:({project,fact})=>visited.push([project,fact]),
    location:new URL(origin + '/admin#board?project=AI+Fund')
  };
  const show = runInNewContext(assets.join('\n') + `
    (doc, facts) => {
      globalThis.document=doc;
      openGraph=followGraph;
      taskPanel=()=>el('section', 'task-panel');
      board={tasks:[],unassigned:[],facts,projects:['AI Fund','Other']};
      renderBoard();
    }`, page);
  const doc = {createElement:create,getElementById:id=>elements.get(id)};
  const decision = (id,subject,object) => ({id,subject,object,relation:'recorded a decision',source:'Test',projects:[subject]});
  const older = decision('3','AI Fund','First choice');
  const latest = decision('11','AI Fund','Second choice');
  show(doc,[older,latest,decision('12','Other','Another project')]);
  const rows = descendants(elements.get('content'));
  assert.deepEqual(rows.filter(n=>n.tag==='a').map(n=>n.href), [
    '/admin#graph?project=AI+Fund&fact=11','/admin#graph?project=AI+Fund&fact=3'
  ]);
  const history = rows.find(n=>n.tag==='details');
  assert.equal(history.querySelector('summary').textContent,'Earlier decisions (1)');
  assert.deepEqual(descendants(history).filter(n=>n.tag==='a').map(n=>n.textContent),['First choice']);
  for (const link of rows.filter(n=>n.tag==='a')) {
    link.onclick({button:0, metaKey:true, preventDefault:()=>assert.fail('keep native modified clicks')});
    link.onclick({button:0, preventDefault() {}});
  }
  assert.deepEqual(visited,[['AI Fund','11'],['AI Fund','3']]);
  assert.equal(rows.filter(n=>n.textContent==='Second choice').length,1);
  elements.get('content').children=[];
  show(doc,[latest]);
  assert.equal(elements.get('content').querySelector('details'),undefined);
});

function relayFixture(hash = '') {
  const frameMessages = [];
  const historyUpdates = [];
  const requests = [];
  const listeners = new Map();
  const frameListeners = new Map();
  const location = new URL(origin + '/admin' + hash);
  let backCount = 0;
  const history = {state: null, back: () => backCount++};
  for (const mode of ['pushState', 'replaceState']) {
    history[mode] = (state, _, url) => {
      history.state = state;
      location.href = new URL(url, location.href).href;
      historyUpdates.push({mode, url});
    };
  }
  const frame = {
    addEventListener: (name, fn) => frameListeners.set(name, fn),
    removeEventListener: name => frameListeners.delete(name),
    getAttribute: name => name === 'src' ? frame.src : null,
    contentWindow: {postMessage: (data, destination) => frameMessages.push({data, destination})}
  };
  const browser = {
    location, history,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: name => listeners.delete(name),
    fetch: async (url, options) => {
      requests.push({url, options});
      return Response.json({revision: '3'});
    }
  };
  const send = (data, event = {}) => listeners.get('message')({
    data, origin, source: frame.contentWindow, ports: [], ...event
  });
  return {frame, browser, listeners, frameListeners, send, historyUpdates, frameMessages, requests, backs: () => backCount};
}

test('admin links keep the scope and exact row ID on the portfolio host', () => {
  const fact = 'pending-7deadbee-0000-4000-8000-acde00000001';
  const graph = '#graph?project=Field+%26+Lab&fact=' + fact;
  assert.equal(adminWorkspaceHref(graph), '/admin' + graph);
  assert.equal(adminWorkspaceHref('#board?project=Field+%26+Lab&task=18'), '/admin#board?project=Field+%26+Lab&task=18');
  assert.equal(adminWorkspaceHash('#graph?fact=private-token'), null);
  assert.equal(adminWorkspaceHash('#board?task=18&task=19'), null);
  assert.equal(adminWorkspaceHash('#graph?iframe=https%3A%2F%2Felsewhere.test'), null);
  assert.equal(adminWorkspaceHash('#/not-an-hpma-view'), null);
  assert.equal(adminWorkspaceHref('https://elsewhere.test/'), '/admin');
});

test('only the owned frame can change parent history and back sync does not add history', async () => {
  const initial = '#graph?project=Field+Lab&fact=12';
  const next = '#board?project=Field+Lab&task=18';
  const fixture = relayFixture(initial);
  const stop = bindAdminWorkspace(fixture.frame, () => 'synthetic-id', fixture.browser);
  assert.equal(fixture.frame.src, '/admin/hpma-ui/index.html' + initial);
  const route = {type:'hpma.workspace.route', mode:'push', from:initial, hash:next};
  await fixture.send(route, {origin:'https://elsewhere.test'});
  await fixture.send(route, {source:{}});
  await fixture.send({...route, hash:'#graph?token=fixture'});
  assert.equal(fixture.historyUpdates.length, 0);
  await fixture.send(route);
  await fixture.send(route);
  assert.deepEqual(fixture.historyUpdates, [{mode:'pushState', url:'/admin' + next}]);
  assert.equal(fixture.frameMessages.length, 0);
  await fixture.send({type:'hpma.workspace.route', mode:'back', from:next});
  assert.equal(fixture.backs(), 1);
  fixture.browser.location.hash = initial;
  fixture.listeners.get('popstate')();
  assert.deepEqual(fixture.frameMessages, [{data:{type:'hpma.workspace.route-sync', hash:initial}, destination:origin}]);
  await fixture.send({...route, from:next, hash:'#graph?project=Stale'});
  assert.deepEqual(fixture.frameMessages.at(-1), {data:{type:'hpma.workspace.route-sync', hash:initial}, destination:origin});
  assert.equal(fixture.historyUpdates.length, 1);
  stop();
  assert.equal(fixture.listeners.size, 0);
  assert.equal(fixture.frameListeners.size, 0);
});

test('the verified parent relay keeps the ID token in the authenticated same-origin request', async () => {
  const fixture = relayFixture();
  const received = [];
  let closeCount = 0;
  const port = {postMessage: data => received.push(data), close: () => closeCount++};
  const stop = bindAdminWorkspace(fixture.frame, async () => 'synthetic-firebase-id', fixture.browser);
  const command = {type:'hpma.workspace.request', operation:'board', body:'{}'};
  await fixture.send(command, {origin:'https://elsewhere.test', ports:[port]});
  await fixture.send(command, {source:{}, ports:[port]});
  await fixture.send(command, {ports:[]});
  assert.equal(fixture.requests.length, 0);
  await fixture.send({...command, operation:'https://elsewhere.test'}, {ports:[port]});
  await fixture.send({...command, body:'é'.repeat(129)}, {ports:[port]});
  assert.deepEqual(received.map(item => item.status), [400, 400]);
  await fixture.send(command, {ports:[port]});
  assert.equal(fixture.requests.length, 1);
  const [{url, options}] = fixture.requests;
  assert.equal(url, '/api/admin/board');
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'same-origin');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.Authorization, 'Bearer synthetic-firebase-id');
  assert.deepEqual(received.at(-1), {status:200, data:{revision:'3'}});
  assert.equal(closeCount, 3);
  assert.equal(fixture.frameMessages.length, 0);
  stop();
});

test('unmounting the workspace cancels a relay waiting for its owner token', async () => {
  const fixture = relayFixture();
  const port = {postMessage: () => assert.fail('the old frame received data'), close: () => closed++};
  let closed = 0;
  let tokenReady;
  const stop = bindAdminWorkspace(fixture.frame, () => new Promise(resolve => { tokenReady = resolve; }), fixture.browser);
  const pending = fixture.send({type:'hpma.workspace.request', operation:'board', body:'{}'}, {ports:[port]});
  stop();
  tokenReady('synthetic-stale-id');
  await pending;
  assert.equal(fixture.requests.length, 0);
  assert.equal(closed, 1);
});

function ownerWatcher() {
  const owner = {uid:'owner', email:'owner@fixture.test', emailVerified:true};
  const client = {currentUser:owner};
  const persisted = new Map([[hpmaPendingSaveKey, 'private fixture draft'], ['unrelated', 'retain']]);
  const browser = {sessionStorage:{removeItem:key => persisted.delete(key)}};
  const changes = [];
  let emit;
  const start = () => watchAdminOwner(client, (_, listener) => { emit = listener; return () => {}; },
    user => user?.uid === owner.uid && user.emailVerified, current => changes.push(current), browser);
  return {owner, client, persisted, changes, start, callback:() => emit};
}

test('same-owner token refresh, workspace switch, and a fresh observer preserve the pending edit', () => {
  const fixture = ownerWatcher();
  const unsubscribe = fixture.start();
  fixture.callback()(fixture.owner);
  const [{ownerSignal}] = fixture.changes;
  fixture.callback()(fixture.owner);
  assert.equal(fixture.changes.length, 1);
  const frame = relayFixture();
  const leaveWorkspace = bindAdminWorkspace(frame.frame, async () => 'synthetic-id', frame.browser, ownerSignal);
  leaveWorkspace();
  assert.equal(ownerSignal.aborted, false);
  assert.equal(fixture.persisted.get(hpmaPendingSaveKey), 'private fixture draft');
  const staleCallback = fixture.callback();
  unsubscribe();
  fixture.start();
  fixture.callback()(fixture.owner);
  staleCallback(null);
  assert.equal(fixture.changes.length, 2);
  assert.equal(fixture.changes.at(-1).ownerSignal.aborted, false);
  assert.equal(fixture.persisted.get(hpmaPendingSaveKey), 'private fixture draft');
});

test('sign-out in the website editor clears only the pending edit, even with no iframe mounted', () => {
  const fixture = ownerWatcher();
  fixture.start();
  fixture.callback()(fixture.owner);
  const [{ownerSignal}] = fixture.changes;
  fixture.client.currentUser = null;
  fixture.callback()(null);
  assert.equal(ownerSignal.aborted, true);
  assert.deepEqual(fixture.changes.at(-1), {user:null, ownerSignal:null});
  assert.deepEqual([...fixture.persisted], [['unrelated','retain']]);
  fixture.callback()(fixture.owner);
  assert.equal(fixture.changes.length, 2);
});

test('a different account or lost email verification cannot restore the prior owner draft', () => {
  for (const changedUser of [{uid:'other', email:'other@fixture.test', emailVerified:true},
    {uid:'owner', email:'owner@fixture.test', emailVerified:false}]) {
    const fixture = ownerWatcher();
    fixture.start();
    fixture.callback()(fixture.owner);
    const [{ownerSignal}] = fixture.changes;
    fixture.client.currentUser = changedUser;
    fixture.callback()(changedUser);
    fixture.callback()(fixture.owner);
    assert.equal(ownerSignal.aborted, true);
    assert.equal(fixture.changes.at(-1).ownerSignal, null);
    assert.equal(fixture.persisted.has(hpmaPendingSaveKey), false);
  }
});

test('sign-out revokes an old frame before a late owner token can load its draft', async () => {
  const fixture = ownerWatcher();
  fixture.start();
  fixture.callback()(fixture.owner);
  const [{ownerSignal}] = fixture.changes;
  const frame = relayFixture();
  let tokenReady, revoked = 0, closed = 0;
  frame.frame.contentWindow.revokeHpmaFrame = () => revoked++;
  bindAdminWorkspace(frame.frame, () => new Promise(resolve => { tokenReady = resolve; }), frame.browser, ownerSignal);
  const port = {postMessage: () => assert.fail('the revoked frame received data'), close: () => closed++};
  const pending = frame.send({type:'hpma.workspace.request', operation:'board', body:'{}'}, {ports:[port]});
  fixture.client.currentUser = null;
  fixture.callback()(null);
  tokenReady('synthetic-stale-id');
  await pending;
  assert.equal(revoked, 1);
  assert.equal(frame.frame.hidden, true);
  assert.equal(frame.requests.length, 0);
  assert.equal(closed, 1);
});

test('a reply is withheld as soon as Firebase changes users, before its observer runs', async () => {
  const frame = relayFixture();
  const owner = {uid:'owner'};
  const client = {currentUser:owner};
  const signal = new AbortController().signal;
  let replyReady, requestStarted, closed = false;
  const started = new Promise(resolve => { requestStarted = resolve; });
  frame.browser.fetch = () => new Promise(resolve => { replyReady = resolve; requestStarted(); });
  const stop = bindAdminWorkspace(frame.frame, async () => 'synthetic-owner-id', frame.browser,
    signal, () => client.currentUser === owner);
  const port = {postMessage: () => assert.fail('a signed-out frame received its old board'), close: () => { closed = true; }};
  const pending = frame.send({type:'hpma.workspace.request', operation:'board', body:'{}'}, {ports:[port]});
  await started;
  client.currentUser = null;
  replyReady(Response.json({revision:'1', facts:['private fixture']}));
  await pending;
  assert.equal(signal.aborted, false);
  assert.equal(closed, true);
  stop();
});

test('the embedded save code cannot read or rewrite a pending edit after its auth lease ends', async () => {
  const source = await readFile(new URL('../public/admin/hpma-ui/save-state.js', import.meta.url), 'utf8');
  const child = {location:{pathname:'/admin/hpma-ui/index.html'}, board:undefined, hpmaFrameRevoked:true,
    $:() => ({replaceChildren() {}}),
    sessionStorage:{
      getItem:() => assert.fail('revoked embed read the draft'),
      setItem:() => assert.fail('revoked embed saved the draft'),
      removeItem:() => assert.fail('revoked embed erased a newer session draft')
    }};
  const result = runInNewContext(source + '\nretainSave({body:"late draft"}); loadSubmittedSave(); pendingSave;', child);
  assert.equal(result, null);
});

test('the frame cancels a timed-out request without consuming a late answer', async () => {
  const source = (await readFile(new URL('../public/admin/hpma-ui/app.js', import.meta.url),'utf8'))
    .split('listenForAdminRoute();')[0];
  let sent = 0, closed = 0, reply;
  class Channel {
    constructor() {
      this.port1 = {close(){closed++;}};
      this.port2 = {receive:this.port1};
    }
  }
  const location = new URL(origin + '/admin/hpma-ui/index.html');
  const parent = {location,postMessage(message, destination, [transport]) {
    assert.equal(destination, origin);
    assert.equal(message.operation, 'edit');
    assert.equal(message.body, '{"revision":"8"}');
    sent++;
    reply = transport.receive;
  }};
  const relay = runInNewContext(source+'\nrequestFromAdmin;', {
    location, window:{parent},MessageChannel:Channel,Response,setTimeout,clearTimeout
  });
  const controller = new AbortController();
  const relayEdit = () => relay('/api/edit',{body:'{"revision":"8"}',signal:controller.signal});
  const request = relayEdit();
  assert.equal(sent,1);
  controller.abort();
  await assert.rejects(request, {name:'AbortError'});
  assert.equal(reply.onmessage,null);
  assert.equal(closed,1);
  await assert.rejects(relayEdit(), {name:'AbortError'});
  assert.equal(sent,1);
});

test('the embedded graph has the full model and distinguishes Drive updates from local saves', async () => {
  const read = file => readFile(new URL('../public/admin/hpma-ui/'+file,import.meta.url),'utf8');
  const graph = await read('graph.js');
  assert.equal((graph.match(/function graphModel\(/g)||[]).length,1);
  const code = [graph,await read('board-model.js'),await read('save-state.js')].join('\n');
  const describe = runInNewContext(code+'\n(event => [saveTitles[event.type], activityDetails({facts:[],tasks:[]},event).summary]);', {
    location:new URL(origin+'/admin/hpma-ui/index.html'),count:(n,kind)=>n+' '+kind
  });
  for (const [type,title] of [['cloudSync','Drive changes received'],['macSync','Mac changes received']]) {
    assert.deepEqual(Array.from(describe({type,changes:{facts:1}})),[title,'1 fact']);
  }
});

test('a signed-out owner leaves no HPMA draft under the redirected frame address', async () => {
  const code = await readFile(new URL('../public/admin/hpma-ui/save-state.js', import.meta.url),'utf8');
  for (const pathname of ['/admin/hpma-ui/', '/admin/hpma-ui/index.html']) {
    const key = runInNewContext(code + '\nsaveStorageKey;', {location:{pathname}});
    const fixture = ownerWatcher();
    fixture.persisted.set(key,'fixture submitted while signed in');
    fixture.start();
    fixture.callback()(fixture.owner);
    assert.equal(fixture.persisted.get(key),'fixture submitted while signed in');
    fixture.client.currentUser = null;
    fixture.callback()(null);
    assert.deepEqual([...fixture.persisted],[['unrelated','retain']]);
  }
});
