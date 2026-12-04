import {demo,DemoError} from './state';
import type {EntryInput,Session} from '../../web/src/api';
export type {Member,Session,Balance,Entry,Statement,Revision,DeviceSession,MonthSummary,EntryInput} from '../../web/src/api';
export {uuid,money,amountToPaisa,editableAmount,dateLabel,monthLabel} from '../../web/src/format';
export {DemoError as ApiError};
export function setSession(_session:Session|null){}
// In-memory dispatch only: no fetch, storage, auth SDK or service client.
export async function api<T>(path:string,options:{method?:string;body?:unknown;key?:string;signal?:AbortSignal}={}):Promise<T>{
 if(options.signal?.aborted)throw new DOMException('Cancelled','AbortError');
 const body=options.body as EntryInput & {entryId?:string;expectedVersion?:number};let result:unknown;
 if(path==='/auth/me')result={member:demo.actor,sessionId:demo.actor.id,expiresAt:new Date(Date.now()+86400000).toISOString(),csrfToken:''};
 else if(path==='/overview')result=demo.overview();
 else if(path.startsWith('/statements/'))result=demo.statement(path.slice('/statements/'.length));
 else if(path==='/entries/preview')result=demo.preview(body,body.entryId,body.expectedVersion);
 else if(path==='/entries'&&options.method==='POST')result=demo.write(body,options.key??'');
 else if(/^\/entries\/[^/]+\/history$/.test(path))result={revisions:demo.history(path.split('/')[2]!)};
 else if(/^\/entries\/[^/]+$/.test(path)&&options.method==='PUT')result=demo.write(body,options.key??'',path.split('/')[2],body.expectedVersion);
 else throw new DemoError('DEMO_ONLY','This feature belongs to the full application.',404);
 return structuredClone(result) as T;
}
