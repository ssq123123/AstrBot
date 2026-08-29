declare module "event-source-polyfill" {
  interface EventSourcePolyfillOptions {
    headers?: Record<string, string>;
    heartbeatTimeout?: number;
    withCredentials?: boolean;
  }

  export class EventSourcePolyfill {
    constructor(url: string, options?: EventSourcePolyfillOptions);
    onopen: ((event: Event) => void) | null;
    onerror: ((event: Event) => void) | null;
    onmessage: ((event: MessageEvent<string>) => void) | null;
    close(): void;
  }
}
