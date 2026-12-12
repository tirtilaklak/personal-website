import {env} from 'cloudflare:workers';
import {authorizeAdmin} from './firebase-auth';
import {proxyHpma} from './hpma-admin-proxy.mjs';

export function hpmaRoute(request:Request, operation:'board'|'edit'):Promise<Response>{
  return proxyHpma(request,operation,{authorizeAdmin,serviceToken:env.HPMA_SITE_SERVICE_TOKEN});
}
