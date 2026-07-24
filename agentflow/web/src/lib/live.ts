/**
 * An event stream that survives a phone. A browser freezes a page it cannot
 * see, and the connection it wakes up with is often dead without having said
 * so, which left the page showing whatever was true when the screen locked. The
 * daemon pings every 15 seconds, so silence means the stream is gone.
 */
const SILENT_MS = 40_000;
const RETRY_MS = [500, 1000, 2000, 5000, 10_000];

export interface LiveOptions {
  /** asked for on every connection, so a reconnect can say what it already has */
  url: () => string;
  on: Record<string, (data: never) => void>;
  onState?: (up: boolean) => void;
  /** every connection after the first: whatever was missed in between has to be caught up on */
  onReopen?: () => void;
}

export function openLive({ url, on, onState, onReopen }: LiveOptions): () => void {
  let source: EventSource | undefined;
  let heard = 0, fails = 0, opened = 0, closed = false;
  let retry: number | undefined;

  const connect = () => {
    clearTimeout(retry);
    source?.close();
    if (closed) return;
    heard = Date.now();
    const mine = source = new EventSource(url());
    mine.onopen = () => {
      heard = Date.now();
      fails = 0;
      onState?.(true);
      if (opened++) onReopen?.();
    };
    // the browser would retry by itself, but with the first url and not at all after some errors
    mine.onerror = () => {
      if (source !== mine) return;
      mine.close();
      onState?.(false);
      retry = window.setTimeout(connect, RETRY_MS[Math.min(fails++, RETRY_MS.length - 1)]);
    };
    mine.addEventListener("ping", () => (heard = Date.now()));
    for (const [event, fn] of Object.entries(on)) {
      mine.addEventListener(event, (e) => {
        if (source !== mine) return;
        heard = Date.now();
        fn(JSON.parse((e as MessageEvent).data) as never);
      });
    }
  };

  // hidden pages are left alone: there is nobody to be fresh for
  const check = () => {
    if (document.visibilityState !== "visible") return;
    if (source?.readyState === EventSource.CLOSED || Date.now() - heard > SILENT_MS) connect();
  };
  /** back from the background, where timers stood still: 20s without a ping is already too long */
  const wake = () => {
    if (document.visibilityState === "visible" && Date.now() - heard > SILENT_MS / 2) connect();
  };
  const timer = window.setInterval(check, 5000);
  document.addEventListener("visibilitychange", wake);
  addEventListener("pageshow", wake);
  addEventListener("online", connect);
  connect();
  return () => {
    closed = true;
    clearInterval(timer);
    clearTimeout(retry);
    source?.close();
    document.removeEventListener("visibilitychange", wake);
    removeEventListener("pageshow", wake);
    removeEventListener("online", connect);
  };
}
