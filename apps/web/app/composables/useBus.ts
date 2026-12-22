import { getCurrentInstance, onBeforeUnmount, ref, watch, type Ref } from 'vue';

export interface BusStreamEvent<T = unknown> {
  id: string | null;
  event: string;
  channel?: string;
  payload?: T;
  data: unknown;
}

export type BusEventListener = (event: BusStreamEvent) => void;

export interface UseBusOptions {
  /** Optional `model,id` record channels to subscribe to (`?channel=model,id`). */
  channels?: string[];
  /** Base reconnect delay in milliseconds (default: 1000). */
  baseDelayMs?: number;
  /** Maximum reconnect delay in milliseconds (default: 30000). */
  maxDelayMs?: number;
  /** When true, automatically show a Nuxt UI toast for non-system bus events. */
  autoToast?: boolean;
}

export interface ConnectBusOptions {
  channels?: string[];
}

interface ParsedSseFrame {
  id: string | null;
  event: string;
  data: string;
  hasData: boolean;
}

function parseSseFrame(rawFrame: string): ParsedSseFrame | null {
  let id: string | null = null;
  let event = 'message';
  const dataLines: string[] = [];

  for (const line of rawFrame.split('\n')) {
    if (!line || line.startsWith(':')) {
      continue;
    }

    const colonIndex = line.indexOf(':');
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? '' : line.slice(colonIndex + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    switch (field) {
      case 'id':
        if (!value.includes('\0')) {
          id = value;
        }
        break;
      case 'event':
        if (value) {
          event = value;
        }
        break;
      case 'data':
        dataLines.push(value);
        break;
      default:
        break;
    }
  }

  if (dataLines.length === 0 && id === null && event === 'message') {
    return null;
  }

  return {
    id,
    event,
    data: dataLines.join('\n'),
    hasData: dataLines.length > 0,
  };
}

function parseEventData(raw: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Authenticated Server-Sent Events client for `GET /api/bus`.
 * Uses `fetch` + `ReadableStream` + `TextDecoder` so Bearer auth and `Last-Event-ID`
 * headers are sent, with exponential-backoff reconnect on transient disconnects.
 */
export function useBus(options: UseBusOptions = {}) {
  const config = useRuntimeConfig();
  const auth = useAuthStore();
  const { tenant } = useTenantResolver();

  const connected: Ref<boolean> = ref(false);
  const lastEvent: Ref<BusStreamEvent | null> = ref(null);
  const lastEventId: Ref<string | null> = ref(null);
  const error: Ref<Error | null> = ref(null);

  const listeners = new Set<BusEventListener>();
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  const maxDelayMs = options.maxDelayMs ?? 30_000;

  let activeChannels = options.channels ? [...options.channels] : [];
  let controller: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let manuallyDisconnected = false;
  let connecting = false;

  function clearReconnectTimer(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function onEvent(cb: BusEventListener): () => void {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  }

  function dispatchFrame(frame: ParsedSseFrame): void {
    if (frame.id !== null) {
      lastEventId.value = frame.id;
    }

    const parsedData = frame.hasData ? parseEventData(frame.data) : null;
    const channel = isPlainObject(parsedData) && typeof parsedData.channel === 'string'
      ? parsedData.channel
      : undefined;
    const payload = isPlainObject(parsedData) && 'payload' in parsedData
      ? parsedData.payload
      : undefined;

    const busEvent: BusStreamEvent = {
      id: frame.id,
      event: frame.event,
      ...(channel !== undefined ? { channel } : {}),
      ...(payload !== undefined ? { payload } : {}),
      data: parsedData,
    };

    lastEvent.value = busEvent;

    if (options.autoToast && busEvent.event !== 'bus.ready') {
      try {
        const toast = useToast();
        toast.add({
          title: busEvent.event,
          description: busEvent.channel ?? undefined,
          color: 'info',
        });
      } catch {
        // Ignore toast errors if toast provider is unavailable
      }
    }

    for (const cb of [...listeners]) {
      try {
        cb(busEvent);
      } catch {
        // Isolate listener failures so the stream continues processing
      }
    }
  }

  function buildBusUrl(channels: string[]): string {
    const base = String(config.public.apiBase || '/api').replace(/\/$/, '');
    const params = new URLSearchParams();
    for (const channel of channels) {
      if (channel) {
        params.append('channel', channel);
      }
    }
    const qs = params.toString();
    return qs ? `${base}/bus?${qs}` : `${base}/bus`;
  }

  function scheduleReconnect(): void {
    if (manuallyDisconnected || !auth.token.value) {
      return;
    }

    clearReconnectTimer();
    const expDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** reconnectAttempt);
    const jitter = Math.floor(Math.random() * Math.min(500, expDelay * 0.2));
    reconnectAttempt += 1;

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void openStream();
    }, expDelay + jitter);
  }

  async function openStream(): Promise<void> {
    if (import.meta.server || typeof fetch !== 'function') {
      return;
    }
    if (manuallyDisconnected || connecting || !auth.token.value) {
      return;
    }

    clearReconnectTimer();
    controller?.abort();

    const currentController = new AbortController();
    controller = currentController;
    connecting = true;
    error.value = null;

    try {
      const headers: Record<string, string> = {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-store',
        Authorization: `Bearer ${auth.token.value}`,
      };

      if (tenant.value) {
        headers['x-samud-tenant'] = tenant.value;
      }
      if (lastEventId.value) {
        headers['Last-Event-ID'] = lastEventId.value;
      }

      const response = await fetch(buildBusUrl(activeChannels), {
        method: 'GET',
        headers,
        signal: currentController.signal,
      });

      if (response.status === 401 || response.status === 403) {
        connected.value = false;
        manuallyDisconnected = true;
        error.value = new Error(`Bus authentication failed (${response.status})`);
        return;
      }

      if (!response.ok || !response.body) {
        connected.value = false;
        error.value = new Error(`Bus connection failed (${response.status})`);
        scheduleReconnect();
        return;
      }

      connected.value = true;
      reconnectAttempt = 0;

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!manuallyDisconnected && !currentController.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        // Normalize CRLF / CR line endings to LF before splitting SSE frames
        buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const rawFrame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const frame = parseSseFrame(rawFrame);
          if (frame) {
            dispatchFrame(frame);
          }
          boundary = buffer.indexOf('\n\n');
        }
      }

      const trailing = decoder.decode();
      if (trailing) {
        buffer += trailing.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        for (const rawFrame of buffer.split('\n\n')) {
          const frame = parseSseFrame(rawFrame);
          if (frame) {
            dispatchFrame(frame);
          }
        }
      }

      connected.value = false;
      if (!manuallyDisconnected && !currentController.signal.aborted) {
        scheduleReconnect();
      }
    } catch (err: unknown) {
      connected.value = false;
      if (currentController.signal.aborted || manuallyDisconnected) {
        return;
      }
      error.value = err instanceof Error ? err : new Error(String(err));
      scheduleReconnect();
    } finally {
      connecting = false;
      if (controller === currentController) {
        controller = null;
      }
    }
  }

  function connect(connectOptions?: ConnectBusOptions): void {
    if (connectOptions?.channels !== undefined) {
      activeChannels = [...connectOptions.channels];
    }
    if (!auth.token.value) {
      disconnect();
      return;
    }

    manuallyDisconnected = false;
    reconnectAttempt = 0;
    void openStream();
  }

  function disconnect(): void {
    manuallyDisconnected = true;
    clearReconnectTimer();
    if (controller) {
      controller.abort();
      controller = null;
    }
    connected.value = false;
  }

  watch(
    () => auth.token.value,
    (nextToken) => {
      if (!nextToken) {
        disconnect();
      }
    },
  );

  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
      disconnect();
    });
  }

  return {
    connect,
    disconnect,
    connected,
    lastEvent,
    lastEventId,
    error,
    onEvent,
  };
}
