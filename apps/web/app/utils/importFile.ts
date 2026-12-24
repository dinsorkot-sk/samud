import { localizeLabel, type UiLocale } from './metaLabel';
import { localizeMessage } from './localizeMessage';

export const SKIP_COLUMN = '__skip__';

/** Column titles are compared without case, spaces or a "required" star, like the server does. */
const titleKey = (text: string): string => text.toLowerCase().replace(/[\s*_.:]+/g, '');

/**
 * The field of each file column: the server's suggestion, then a field whose label on screen is the column title.
 * The server only knows the labels in English. A field is never suggested twice.
 */
export function suggestMapping(
  headers: readonly string[],
  suggested: Readonly<Record<string, string>>,
  fields: ReadonlyArray<{ name: string; label: string }>,
): Record<string, string> {
  const mapping: Record<string, string> = Object.fromEntries(headers.map((header) => [header, suggested[header] || SKIP_COLUMN]));
  const used = new Set(Object.values(mapping));
  for (const header of headers) {
    if (mapping[header] !== SKIP_COLUMN) continue;
    const key = titleKey(header);
    const field = key && fields.find((f) => titleKey(f.label) === key);
    if (!field || used.has(field.name)) continue;
    mapping[header] = field.name;
    used.add(field.name);
  }
  return mapping;
}

/** Text of a CSV file. Excel on a Thai Windows saves CSV in the Thai code page, not in UTF-8. */
export function decodeCsv(bytes: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-874').decode(bytes);
  }
}

type Rule = readonly [RegExp, (part: string[]) => string];
const labelTh = (text: string): string => localizeLabel(text, 'th');
const RULES: readonly Rule[] = [
  [/^No '.+?' record named '([\s\S]*)'$/, ([name]) => `ไม่พบ "${name}" ในระบบ เพิ่มข้อมูลนี้ก่อน หรือแก้คำในไฟล์`],
  [/^Several '.+?' records are named '([\s\S]*)'$/, ([name]) => `มี "${name}" มากกว่าหนึ่งรายการในระบบ จึงไม่รู้ว่าหมายถึงรายการไหน`],
  [/^No record found for external id '([\s\S]*)'$/, ([id]) => `ไม่พบรายการที่มีรหัสอ้างอิง "${id}"`],
  [/^No '.+?' record with id (.+)$/, ([id]) => `ไม่พบรายการหมายเลข ${id}`],
  [/^Record '?(.+?)'? (?:is not accessible|does not exist or is not accessible)$/, ([id]) => `ไม่พบรายการ "${id}" หรือคุณไม่มีสิทธิ์`],
  [/^External id '([\s\S]*)' does not exist/, ([id]) => `ไม่พบรายการที่มีรหัสอ้างอิง "${id}"`],
  [/^Field '(.+)' is required$/, ([field]) => `ต้องมี "${labelTh(field!)}"`],
  [/^'([\s\S]*)' is not a whole number$/, ([value]) => `"${value}" ไม่ใช่จำนวนเต็ม`],
  [/^'([\s\S]*)' is not a number$/, ([value]) => `"${value}" ไม่ใช่ตัวเลข (ใส่เฉพาะตัวเลข ไม่ต้องมีลูกน้ำหรือหน่วย)`],
  [/^'([\s\S]*)' is out of range$/, ([value]) => `"${value}" มากหรือน้อยเกินไป`],
  [/^'([\s\S]*)' is not a boolean/, ([value]) => `"${value}" ใช้ไม่ได้ ให้ใส่ true หรือ false`],
  [/^'([\s\S]*)' is not a date \(/, ([value]) => `"${value}" ไม่ใช่วันที่ที่ใช้ได้ ให้ใส่แบบ 2026-01-31 (ปี ค.ศ.)`],
  [/^'([\s\S]*)' is not a datetime/, ([value]) => `"${value}" ไม่ใช่วันเวลาที่ใช้ได้ ให้ใส่แบบ 2026-01-31 09:30:00 (ปี ค.ศ. เวลา UTC)`],
  [/^'([\s\S]*)' is not a valid choice \(/, ([value]) => `"${value}" ไม่ตรงกับตัวเลือกที่มี`],
  [/^Column '([\s\S]*)' appears twice$/, ([column]) => `มีคอลัมน์ "${column}" ซ้ำกัน`],
  [/^At most (\d+) rows can be imported$/, ([count]) => `นำเข้าได้ครั้งละไม่เกิน ${Number(count).toLocaleString('en-US')} แถว แบ่งไฟล์แล้วนำเข้าทีละส่วน`],
  [/^Too many errors; import stopped$/, () => 'ข้อผิดพลาดเยอะเกินไป จึงหยุดตรวจ แก้ส่วนนี้แล้วตรวจอีกครั้ง'],
  [/^XLSX exceeds/, () => 'ไฟล์ใหญ่เกิน 5 MB แบ่งไฟล์แล้วนำเข้าทีละส่วน'],
  [/^(?:CSV|The import) is too large$/, () => 'ไฟล์ใหญ่เกินไป แบ่งไฟล์แล้วนำเข้าทีละส่วน'],
  [/^CSV has no header$/, () => 'ไฟล์นี้ว่างเปล่า ไม่มีชื่อคอลัมน์'],
  [/^The record could not be saved$/, () => 'บันทึกรายการนี้ไม่ได้'],
  [/^You are not allowed to unlink /, () => 'คุณไม่มีสิทธิ์ลบข้อมูลนี้ จึงย้อนกลับไม่ได้ ให้ผู้ดูแลระบบช่วยย้อนกลับ'],
  [/^You are not allowed to (?:create|write) /, () => 'คุณไม่มีสิทธิ์เพิ่มหรือแก้ไขข้อมูลนี้'],
  [/^This import is unavailable$/, () => 'ไม่พบการนำเข้านี้แล้ว'],
  [/^This import was already undone$/, () => 'การนำเข้านี้ถูกย้อนกลับไปแล้ว'],
];

/** A message of the import or export service in the user's language; unknown messages stay as they are. */
export function transferErrorText(message: string, locale: UiLocale): string {
  if (locale === 'th') {
    for (const [pattern, text] of RULES) {
      const found = pattern.exec(message);
      if (found) return text(found.slice(1));
    }
  }
  return localizeMessage(message, locale);
}
