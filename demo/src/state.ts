import {validatePaisa} from '../../src/money.ts';
import type {Entry,EntryInput,Member,Revision,Statement} from '../../web/src/api';
import {positionLabel} from './identity.ts';
export class DemoError extends Error {code:string;status:number;constructor(code:string,message:string,status=400){super(message);this.code=code;this.status=status;}}
export const members:Array<Member & {enabled:boolean}>=[
 {id:'11111111-1111-4111-8111-111111111111',handle:'MemberOne',display_name:'Alex',enabled:true},
 {id:'22222222-2222-4222-8222-222222222222',handle:'MemberTwo',display_name:'Sam',enabled:true},
];
export const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Karachi',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const clone=<T,>(value:T):T=>structuredClone(value);
const movement=(entry:Entry)=>BigInt(entry.amount_paisa)*(entry.payer_id===members[0]!.id?1n:-1n);
export function createDemo(){
 let actor=members[0]!;let sequence=0;let entries:Entry[]=[];let revisions=new Map<string,Revision[]>();let requests=new Map<string,{payload:string;result:Entry}>();
 const ordered=()=>[...entries].sort((a,b)=>a.effective_date.localeCompare(b.effective_date)||(BigInt(a.sequence)<BigInt(b.sequence)?-1:1));
 const total=()=>entries.reduce((n,e)=>n+movement(e),0n);
 function validate(input:EntryInput){
   if(!input||typeof input.effectiveDate!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveDate)||input.effectiveDate<'0001-01-01')throw new DemoError('INVALID_INPUT','Choose a valid date.');
   const date=new Date(input.effectiveDate+'T12:00:00Z');
   if(Number.isNaN(date.valueOf())||date.toISOString().slice(0,10)!==input.effectiveDate||input.effectiveDate>today())throw new DemoError('INVALID_INPUT','Choose a valid date through today in Asia/Karachi.');
   if(!members.some(m=>m.id===input.payerId))throw new DemoError('INVALID_INPUT','Choose Alex or Sam as payer.');
   validatePaisa(input.amountPaisa);
   if(typeof input.description!=='string'||![...input.description.trim()].length||[...input.description.trim()].length>1000)throw new DemoError('INVALID_INPUT','Use a description of 1-1000 characters.');
   return {...input,description:input.description.trim()};
 }
 function find(id:string){const entry=entries.find(e=>e.id===id);if(!entry)throw new DemoError('NOT_FOUND','Entry not found.',404);return entry;}
 function checkVersion(entry:Entry,version:unknown){if(version!==entry.version)throw new DemoError('STALE_EDIT','Entry changed; review the latest version.',409);}
 function write(input:EntryInput,key:string,id?:string,version?:number):Entry{
   if(!key)throw new DemoError('INVALID_INPUT','A request key is required.');
   const payload=JSON.stringify([actor.id,id??null,version??null,input]);const previous=requests.get(key);
   if(previous){if(previous.payload!==payload)throw new DemoError('IDEMPOTENCY_CONFLICT','This request key was already used.',409);return clone(previous.result);}
   const value=validate(input);const current=id?find(id):undefined;if(current)checkVersion(current,version);
   const stamp=new Date().toISOString();
   const entry:Entry={id:current?.id??crypto.randomUUID(),sequence:current?.sequence??String(++sequence),effective_date:value.effectiveDate,payer_id:value.payerId,amount_paisa:value.amountPaisa,description:value.description,reporter_id:current?.reporter_id??actor.id,created_at:current?.created_at??stamp,updated_at:stamp,version:(current?.version??0)+1};
   const fields=['effective_date','payer_id','amount_paisa','description'] as const;
   const revision:Revision={revision:entry.version,editor_id:actor.id,edited_at:stamp,changed_fields:current?fields.filter(f=>current[f]!==entry[f]):[...fields],before_values:current?clone(current):null,after_values:clone(entry)};
   if(current)entries=entries.map(e=>e.id===id?entry:e);else entries.push(entry);
   revisions.set(entry.id,[...(revisions.get(entry.id)??[]),revision]);requests.set(key,{payload,result:clone(entry)});return clone(entry);
 }
 function statement(month:string):Statement{
   if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||month<'0001-01')throw new DemoError('INVALID_INPUT','Choose a valid month.');
   let running=0n;let opening=0n;const lines:Entry[]=[];
   for(const e of ordered()){
     if(e.effective_date.slice(0,7)<month){running+=movement(e);opening=running;}
     else if(e.effective_date.startsWith(month)){running+=movement(e);lines.push({...e,payer:members.find(m=>m.id===e.payer_id)!.handle,reporter:members.find(m=>m.id===e.reporter_id)!.handle,movement_paisa:movement(e).toString(),running_balance_paisa:running.toString()});}
   }
   return {month,openingPaisa:opening.toString(),closingPaisa:running.toString(),entries:clone(lines)};
 }
 function overview(){const asOfDate=today();const balancePaisa=total().toString();const sorted=ordered();return {
   balance:{balancePaisa,effectiveDate:sorted.at(-1)?.effective_date??null,asOfDate,currency:'PKR',verdict:positionLabel(balancePaisa)},members:clone(members),current:statement(asOfDate.slice(0,7)),
   summaries:[...new Set(entries.map(e=>e.effective_date.slice(0,7)))].sort().reverse().map(month=>{const row=statement(month);return {month,entryCount:String(row.entries.length),openingPaisa:row.openingPaisa,closingPaisa:row.closingPaisa};}),
   recent:sorted.reverse().slice(0,6).map(e=>({...e,payer:members.find(m=>m.id===e.payer_id)!.handle,reporter:members.find(m=>m.id===e.reporter_id)!.handle}))};}
 function reset(){actor=members[0]!;sequence=0;entries=[];revisions=new Map();requests=new Map();
   write({effectiveDate:'2025-12-20',payerId:members[0]!.id,amountPaisa:'180000',description:'Shared supplies'},'seed-supplies');
   actor=members[1]!;write({effectiveDate:'2025-12-28',payerId:actor.id,amountPaisa:'50000',description:'Repayment for shared supplies'},'seed-repayment');
   actor=members[0]!;const utilities=write({effectiveDate:'2026-01-08',payerId:actor.id,amountPaisa:'320000',description:'January utilities share'},'seed-utilities');
   actor=members[1]!;write({effectiveDate:'2026-01-08',payerId:members[0]!.id,amountPaisa:'330000',description:'January utilities share - corrected receipt'},'seed-correction',utilities.id,1);actor=members[0]!;
 }
 reset();return {
   reset,overview,statement,write,
   get actor(){return clone(actor);},
   switchActor(handle:string){const next=members.find(m=>m.handle===handle);if(!next)throw new DemoError('INVALID_INPUT','Choose Alex or Sam.');actor=next;},
   history(id:string){find(id);return clone(revisions.get(id)!);},
   preview(input:EntryInput,id?:string,version?:number){const value=validate(input);const old=id?find(id):undefined;if(old)checkVersion(old,version);const before=total();return {beforePaisa:before.toString(),afterPaisa:(before-(old?movement(old):0n)+BigInt(value.amountPaisa)*(value.payerId===members[0]!.id?1n:-1n)).toString()};}
 };
}
export const demo=createDemo();
