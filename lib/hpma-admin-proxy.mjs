const upstreamOrigin = 'https://musa-hpma.milkytangerine64.chatgpt.site';
const maxEditBytes = 128_000;
const noStore = {'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',Vary:'Authorization'};
const reply = (value, status) => Response.json(value, {status, headers:noStore});

async function payload(request, operation) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json') return reply({error:'Use a JSON request.'},415);
  const limit = operation==='board'?256:maxEditBytes;
  if (Number(request.headers.get('Content-Length'))>limit || !request.body) return reply({error:'Invalid request size.'},413);
  const reader=request.body.getReader();
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let bytes=0,text='';
  try {
    while (true) {
      const {done,value}=await reader.read();
      if (done) break;
      bytes+=value.byteLength;
      if (bytes>limit) {await reader.cancel();return reply({error:'The edit is too large.'},413);}
      text+=decoder.decode(value,{stream:true});
    }
    const body=JSON.parse(text+decoder.decode());
    if (!body || Array.isArray(body) || typeof body!=='object') return reply({error:'Invalid request.'},400);
    if (operation==='board' && Object.keys(body).length && (Object.keys(body).length!==1 || typeof body.history!=='string' || !/^[0-9a-f]{16}$/.test(body.history))) return reply({error:'Invalid board request.'},400);
    if (operation==='edit' && (typeof body.revision!=='string' || !body.action || typeof body.action!=='object' ||
        !['addFact','editFact','addProject','addTask','editTask','approveTask','recordDecision','recordOutcome'].includes(body.action.type))) {
      return reply({error:'Invalid edit.'},400);
    }
    return operation==='board'?JSON.stringify(body):JSON.stringify({revision:body.revision,action:body.action,operationId:body.operationId});
  } catch {return reply({error:'Invalid JSON.'},400);}
}

export async function proxyHpma(request, operation, {authorizeAdmin,serviceToken,fetchUpstream=fetch}) {
  if (request.method!=='POST' || (operation!=='edit' && operation!=='board')) return reply({error:'Unsupported request.'},405);
  if (request.headers.get('Origin')!==new URL(request.url).origin) return reply({error:'Open your website admin to use HPMA.'},403);
  const bearer=request.headers.get('Authorization');
  if (!bearer?.startsWith('Bearer ') || !await authorizeAdmin(request)) return reply({error:'Sign in with the verified website owner account.'},403);
  if (!serviceToken) return reply({error:'The HPMA connection is unavailable.'},503);
  const body=await payload(request,operation);
  if (body instanceof Response) return body;
  let upstream;
  try {
    upstream=await fetchUpstream(upstreamOrigin+'/api/admin/'+operation,{
      method:'POST',headers:{'Content-Type':'application/json','OAI-Sites-Authorization':'Bearer '+serviceToken,
        'X-HPMA-Firebase-Token':bearer.slice(7)},body,redirect:'manual',signal:AbortSignal.timeout(20_000)
    });
  } catch {return reply({error:operation==='edit'?'Could not confirm the save. Refresh before trying again.':'Could not reach HPMA.'},502);}
  // This request carries credentials for one fixed host. Never follow or relay redirects.
  if (upstream.status >= 300 && upstream.status < 400) return reply({error:'The private HPMA connection was redirected.'},502);
  if (upstream.status === 401 || upstream.status === 403) {
    return reply({code:'hpma_service_access',error:'The private HPMA service denied this website’s connection. Check the HPMA deployment and its access settings.'},403);
  }
  if (upstream.headers.get('Content-Type')?.split(';')[0]!=='application/json') return reply({error:'The private HPMA connection is unavailable.'},502);
  return new Response(upstream.body,{status:upstream.status,headers:{...noStore,'Content-Type':'application/json; charset=utf-8'}});
}
