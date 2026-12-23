/** The calendar day (YYYY-MM-DD) on the user's own clock; `toISOString()` would give the UTC day, yesterday before 07:00 in Thailand. */
export function localDay(at = new Date()): string {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}
