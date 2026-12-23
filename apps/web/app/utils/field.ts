export type FieldState = 'waiting' | 'on_way' | 'done' | 'failed' | 'cancelled';
export type FieldProblem = 'failed' | 'late' | 'out_long' | 'far' | 'document_closed' | 'document';
export interface FieldPosition { lat: number; lng: number; accuracy?: number | null }
export interface FieldPoint { lat: number; lng: number; accuracy: number | null; at: string; kind: 'live' | 'depart' | 'done' | 'fail' }

export interface FieldJob {
  id: number;
  name: string;
  title: string;
  address: string | null;
  phone: string | null;
  locationUrl: string | null;
  destination: { lat: number; lng: number } | null;
  date: string;
  dueAt: string | null;
  round: string | null;
  sequence: number;
  driverId: number | null;
  driverName?: string | null;
  vehicle: string | null;
  state: FieldState;
  departedAt: string | null;
  finishedAt: string | null;
  failReason: string | null;
  receiver: string | null;
  note: string | null;
  document: string | null;
  problems: FieldProblem[];
  distance?: number | null;
  locationNote?: string | null;
  noLocationReason?: string | null;
}

export interface FieldSettings {
  labels: Record<'job' | 'waiting' | 'on_way' | 'done' | 'failed', string | null>;
  proof: 'none' | 'photo' | 'signature' | 'both';
  locationPolicy: 'off' | 'optional' | 'reason';
  liveEnabled: boolean;
  liveSeconds: number;
  today: string;
  can: { drive: boolean; watch: boolean; map: boolean; dispatch: boolean; manage: boolean };
  tileUrl?: string;
  tileAttribution?: string;
  linkHours?: number;
  publicMap?: 'off' | 'next' | 'on_way';
}

export interface FieldDriver { id: number; name: string; active: boolean; total: number; finished: number; moving: boolean; last?: FieldPoint | null; silent?: boolean; sharing?: boolean }

export interface FieldBoard {
  date: string;
  today: string;
  now: string;
  limited: boolean;
  counts: { total: number; waiting: number; onWay: number; done: number; failed: number; late: number };
  jobs: FieldJob[];
  drivers: FieldDriver[];
}

export interface MapPin { id: string; lat: number; lng: number; kind: 'vehicle' | 'stop' | 'place'; text: string; tone: 'primary' | 'success' | 'warning' | 'error' | 'neutral' }

export const FIELD_TONES: Record<FieldState, 'neutral' | 'info' | 'success' | 'error'> = {
  waiting: 'neutral', on_way: 'info', done: 'success', failed: 'error', cancelled: 'neutral',
};

const SEVERITY: Record<FieldProblem, number> = { failed: 60, late: 50, out_long: 40, far: 30, document_closed: 20, document: 10 };
const STATE_ORDER: Record<FieldState, number> = { on_way: 0, waiting: 1, failed: 2, done: 3, cancelled: 4 };

/** Problems first (the worst on top), then what is still moving, then the trip order. */
export function sortForBoard(jobs: readonly FieldJob[]): FieldJob[] {
  const weight = (job: FieldJob) => Math.max(0, ...job.problems.map((problem) => SEVERITY[problem] ?? 0));
  return [...jobs].sort((a, b) =>
    weight(b) - weight(a)
    || STATE_ORDER[a.state] - STATE_ORDER[b.state]
    || (a.round ?? '').localeCompare(b.round ?? '', 'th')
    || a.sequence - b.sequence
    || a.id - b.id);
}

export function clockTime(iso: string | null | undefined, locale: 'th' | 'en'): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(locale === 'th' ? 'th-TH' : 'en-GB', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

/** The phone's own map app opens this link. An exact pin wins over the shop's link, and that wins over the address. */
export function navigationUrl(job: Pick<FieldJob, 'destination' | 'locationUrl' | 'address' | 'title'>): string | null {
  if (job.destination) return `https://www.google.com/maps/dir/?api=1&destination=${job.destination.lat},${job.destination.lng}`;
  if (job.locationUrl && /^https?:\/\//i.test(job.locationUrl)) return job.locationUrl;
  return job.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${job.title} ${job.address}`)}` : null;
}

export function formatDistance(meters: number, locale: 'th' | 'en'): string {
  const [near, away] = locale === 'th' ? ['ม.', 'กม.'] : ['m', 'km'];
  return meters < 1000 ? `${Math.round(meters)} ${near}` : `${(meters / 1000).toFixed(1)} ${away}`;
}

/** "13.7563, 100.5018" typed or pasted from a map. */
export function parseLatLng(text: string): { lat: number; lng: number } | null {
  const match = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(text);
  if (!match) return null;
  const at = { lat: Number(match[1]), lng: Number(match[2]) };
  return Math.abs(at.lat) <= 90 && Math.abs(at.lng) <= 180 && !(at.lat === 0 && at.lng === 0) ? at : null;
}

/** Shrinks a camera picture so that it also goes through on a slow phone network. Returns base64 without the prefix. */
export async function shrinkPhoto(file: Blob, maxSide = 1600): Promise<string> {
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  try {
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.8).split(',')[1]!;
  } finally {
    bitmap.close();
  }
}

/** The phone's position, or null when it has none or the person said no. Never rejects. */
export function currentPosition(timeoutMs = 12_000): Promise<FieldPosition | null> {
  return new Promise((resolve) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return resolve(null);
    // some browsers never answer while their own question is open
    const guard = setTimeout(() => resolve(null), timeoutMs + 1000);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => { clearTimeout(guard); resolve({ lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy }); },
      () => { clearTimeout(guard); resolve(null); },
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 15_000 },
    );
  });
}
