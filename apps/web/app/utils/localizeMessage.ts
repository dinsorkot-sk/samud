/**
 * Server messages are often written in both languages: "ข้อความไทย / English message". Show only the half in the
 * user's language. A message is split only when it has exactly one " / " separator with Thai on one side and none
 * on the other, so slashes inside ordinary text (dates, "ภ.ง.ด.3/53", "Bank/Cash") are left alone.
 */
const THAI = /[\u0E00-\u0E7F]/;

export function localizeMessage(message: string, locale: 'th' | 'en'): string {
  if (!message) return message;
  const parts = message.split(' / ');
  if (parts.length !== 2) return message;
  // a leading error code ("[CN-POSTED-LOCKED] English / ไทย") belongs to both halves: keep it
  const code = /^\s*(\[[A-Z0-9][A-Z0-9_.-]*\])\s*/.exec(parts[0]!);
  const [a, b] = [code ? parts[0]!.slice(code[0].length) : parts[0]!, parts[1]!];
  const aThai = THAI.test(a);
  const bThai = THAI.test(b);
  if (aThai === bThai) return message;
  const thai = aThai ? a : b;
  const english = aThai ? b : a;
  const chosen = (locale === 'th' ? thai : english).trim();
  return code ? `${code[1]} ${chosen}` : chosen;
}
