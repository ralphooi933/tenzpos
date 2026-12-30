// The words for a cash drawer two tablets share (only one of them can have a shift open).
const OWN = 'or give this tablet its own drawer in the back office under Devices';

/** Before the cash is counted, when the last sync showed the other tablet's shift open. */
export const drawerBusy = (tablet: string): string =>
  `This tablet shares its cash drawer with ${tablet}, whose shift is open. Close the shift on ${tablet} first, ${OWN}.`;

/** In the sync problems, for a shift the server refused. */
export function shiftRefused(sharedWith: string[] | undefined): string {
  const other = sharedWith?.join(' or ') || 'the other tablet';
  return `The shift was not accepted: this tablet shares its cash drawer with ${other}, whose shift was open. Close the shift on ${other} first, ${OWN}. Then tap Retry problems.`;
}
