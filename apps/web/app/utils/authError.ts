import { ApiError } from '~/composables/useApi';

/**
 * Text for a failed sign-in step: 401 has its own message; other server messages are shown only when they are in the
 * reader's language (the server writes many of them in English only).
 */
export function authErrorText(err: unknown, locale: 'th' | 'en', unauthorized: string, failed: string): string {
  if (!(err instanceof ApiError)) return failed;
  if (err.status === 401) return unauthorized;
  return locale === 'en' || /[\u0E00-\u0E7F]/.test(err.message) ? err.message : failed;
}
