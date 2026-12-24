import { describe, expect, it } from 'vitest';
import { SKIP_COLUMN, decodeCsv, suggestMapping, transferErrorText } from '../app/utils/importFile';

describe('import window helpers', () => {
  it('fill the columns the server does not know by the label on screen, each field once', () => {
    const fields = [{ name: 'x_name', label: 'ชื่อ' }, { name: 'x_price', label: 'ราคาขาย' }];
    expect(suggestMapping(['Item', ' ราคา ขาย* ', 'ชื่อ', 'อื่น'], { Item: 'x_name' }, fields))
      .toEqual({ Item: 'x_name', ' ราคา ขาย* ': 'x_price', 'ชื่อ': SKIP_COLUMN, 'อื่น': SKIP_COLUMN });
  });

  it('read CSV files saved as UTF-8 or by Excel on a Thai Windows', () => {
    expect(decodeCsv(new TextEncoder().encode('\uFEFFชื่อ,ราคา').buffer as ArrayBuffer)).toBe('ชื่อ,ราคา');
    expect(decodeCsv(new Uint8Array([0xAA, 0xD7, 0xE8, 0xCD, 0x2C, 0x41]).buffer)).toBe('ชื่อ,A');
  });

  it('say the common problems in Thai and keep unknown and English texts', () => {
    expect(transferErrorText("No 'x_uom' record named 'ลัง'", 'th')).toContain('ไม่พบ "ลัง"');
    expect(transferErrorText("Field 'Unit of Measure' is required", 'th')).toBe('ต้องมี "หน่วยนับ"');
    expect(transferErrorText("'1,200' is not a number", 'th')).toContain('"1,200" ไม่ใช่ตัวเลข');
    expect(transferErrorText('At most 10000 rows can be imported', 'th')).toContain('10,000 แถว');
    expect(transferErrorText('Something new', 'th')).toBe('Something new');
    expect(transferErrorText('ราคาติดลบ / Negative price', 'th')).toBe('ราคาติดลบ');
    expect(transferErrorText("'x' is not a number", 'en')).toBe("'x' is not a number");
  });
});
