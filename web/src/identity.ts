// Stable two-account handles; names are explicit build-time presentation configuration.
const labels: Record<string,string> = {
  MemberOne: import.meta.env.VITE_MEMBER_ONE_NAME || 'MemberOne',
  MemberTwo: import.meta.env.VITE_MEMBER_TWO_NAME || 'MemberTwo',
};
export const memberLabel = (handle: string) => labels[handle] ?? handle;
export const workspaceName = labels.MemberOne + ' & ' + labels.MemberTwo;
export function positionLabel(paisa: string) {
  const value = BigInt(paisa);
  return value === 0n ? 'Settled up' : value > 0n
    ? labels.MemberTwo + ' owes ' + labels.MemberOne : labels.MemberOne + ' owes ' + labels.MemberTwo;
}
