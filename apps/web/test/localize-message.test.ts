import { describe, expect, it } from 'vitest';
import { localizeMessage } from '../app/utils/localizeMessage';

describe('localizeMessage', () => {
  const both = 'ต้องติดตั้ง pack ที่จำเป็นก่อน / Starter pack requires th_sales first';
  it('keeps the half in the user language', () => {
    expect(localizeMessage(both, 'th')).toBe('ต้องติดตั้ง pack ที่จำเป็นก่อน');
    expect(localizeMessage(both, 'en')).toBe('Starter pack requires th_sales first');
    expect(localizeMessage('Credit limit exceeded. / เกินวงเงินเครดิต', 'th')).toBe('เกินวงเงินเครดิต');
  });
  it('keeps a leading error code on both languages', () => {
    const coded = '[CN-POSTED-LOCKED] A posted credit note cannot be cancelled. / ใบลดหนี้ที่ผ่านรายการแล้วไม่สามารถยกเลิกได้';
    expect(localizeMessage(coded, 'th')).toBe('[CN-POSTED-LOCKED] ใบลดหนี้ที่ผ่านรายการแล้วไม่สามารถยกเลิกได้');
    expect(localizeMessage(coded, 'en')).toBe('[CN-POSTED-LOCKED] A posted credit note cannot be cancelled.');
  });
  it('leaves single-language and slash-heavy text alone', () => {
    expect(localizeMessage('Record not found', 'th')).toBe('Record not found');
    expect(localizeMessage('รายงาน ภ.ง.ด.3/53', 'en')).toBe('รายงาน ภ.ง.ด.3/53');
    expect(localizeMessage('Bank / Cash journal', 'th')).toBe('Bank / Cash journal');
    expect(localizeMessage('a / b / c', 'en')).toBe('a / b / c');
  });
});
