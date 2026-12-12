import {hpmaRoute} from '../../../../lib/hpma-admin-route';
export const dynamic='force-dynamic';
export async function POST(request:Request){return hpmaRoute(request,'board');}
