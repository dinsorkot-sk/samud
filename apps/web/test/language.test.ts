import { describe, expect, it } from 'vitest';
import { visitorLocale } from '../app/utils/language';

describe('visitorLocale', () => {
  it('uses Thai when the browser lists Thai', () => {
    expect(visitorLocale('th-TH,th;q=0.9,en;q=0.8')).toBe('th');
    expect(visitorLocale('en-US, th;q=0.5')).toBe('th');
    expect(visitorLocale(['en-GB', 'TH'])).toBe('th');
  });
  it('uses English for everybody else', () => {
    expect(visitorLocale('en-US,en;q=0.9')).toBe('en');
    expect(visitorLocale('thx,de')).toBe('en');
    expect(visitorLocale('')).toBe('en');
    expect(visitorLocale(undefined)).toBe('en');
  });
});
