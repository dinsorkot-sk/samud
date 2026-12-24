/** The language for somebody who has not chosen one: Thai when their browser lists Thai, otherwise English. */
export function visitorLocale(languages: string | readonly string[] | null | undefined): 'en' | 'th' {
  const list = typeof languages === 'string' ? languages.split(',') : languages ?? [];
  return list.some((entry) => /^\s*th(-|;|\s|$)/i.test(entry)) ? 'th' : 'en';
}
