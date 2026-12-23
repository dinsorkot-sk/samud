import type { FieldPosition } from '~/utils/field';

/**
 * Sends the phone's position while `trip` names a trip. A new name starts it again after the server ended the last one. The browser gives positions only while the page is open and in
 * front, so the screen is kept on where the phone allows it.
 */
export function useLivePosition(options: { trip: () => string | null; seconds: () => number; send: (position: FieldPosition) => Promise<boolean> }) {
  const status = ref<'off' | 'starting' | 'on' | 'denied' | 'unavailable' | 'offline'>('off');
  const sentAt = ref<string | null>(null);
  let watching: number | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let latest: FieldPosition | null = null;
  let lastSent = 0;
  let sending = false;
  let lock: { release(): Promise<void> } | null = null;
  let run = 0;

  async function flush(): Promise<void> {
    if (!latest || sending || Date.now() - lastSent < options.seconds() * 1000) return;
    const position = latest;
    const trip = options.trip();
    const mine = run;
    sending = true;
    try {
      const wanted = await options.send(position);
      if (mine !== run) return;
      lastSent = Date.now();
      if (latest === position) latest = null;
      sentAt.value = new Date().toISOString();
      status.value = 'on';
      // a late answer about an earlier trip must not end the current one
      if (!wanted && trip === options.trip()) stop();
    } catch {
      // kept in `latest`: the next round tries again
      if (mine === run) status.value = 'offline';
    } finally {
      sending = false;
    }
  }

  async function keepScreenOn(): Promise<void> {
    const wake = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
    if (!wake || document.visibilityState !== 'visible' || watching === null) return;
    const mine = run;
    try {
      const next = await wake.request('screen');
      if (mine === run) lock = next;
      else void next.release();
    } catch { /* low battery or not allowed */ }
  }

  function start(): void {
    if (watching !== null) return;
    if (!navigator.geolocation) { status.value = 'unavailable'; return; }
    status.value = 'starting';
    watching = navigator.geolocation.watchPosition(
      ({ coords }) => {
        latest = { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy };
        void flush();
      },
      (error) => { status.value = error.code === error.PERMISSION_DENIED ? 'denied' : 'unavailable'; },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 30_000 },
    );
    timer = setInterval(() => void flush(), 5000);
    void keepScreenOn();
  }

  function stop(): void {
    run += 1;
    if (watching !== null) navigator.geolocation.clearWatch(watching);
    if (timer) clearInterval(timer);
    void lock?.release().catch(() => undefined);
    watching = null;
    timer = null;
    lock = null;
    latest = null;
    status.value = 'off';
  }

  // the phone drops the screen lock whenever the page is hidden
  const onVisible = () => { if (document.visibilityState === 'visible') void keepScreenOn(); };
  onMounted(() => {
    document.addEventListener('visibilitychange', onVisible);
    watch(options.trip, (trip) => (trip ? start() : stop()), { immediate: true });
  });
  onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', onVisible);
    stop();
  });

  return { status, sentAt };
}
