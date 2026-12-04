const names:Record<string,string>={MemberOne:'Alex',MemberTwo:'Sam'};
export const memberLabel=(handle:string)=>names[handle]??handle;
export const workspaceName='Alex & Sam';
export function positionLabel(paisa:string){const n=BigInt(paisa);return n===0n?'Settled up':n>0n?'Sam owes Alex':'Alex owes Sam';}
