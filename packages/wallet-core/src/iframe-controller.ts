import type {
  CapturedPaymentMethod,
  CollectionSection,
  HostToIframeMessage,
  IframeToHostMessage,
} from '@lockbox/types';

/** Kept local so the SDK bundle never imports zod from @lockbox/types. */
export const SOURCE = 'lockbox';

export interface FieldStatus {
  isValid: boolean;
  isEmpty: boolean;
  cardBrand?: string;
}

export interface IframeControllerOptions {
  /** Origin serving the hosted fields (e.g. https://fields.example). */
  fieldsUrl: string;
  /** Returns a current server-minted session token, handed to the iframe at init. */
  getToken: () => Promise<string>;
  mode: 'collect' | 'cvv';
  sections?: CollectionSection[];
  placeholders?: Record<string, string>;
}

export interface SubmitResult {
  paymentMethod?: CapturedPaymentMethod;
}

function isIframeMessage(value: unknown): value is IframeToHostMessage {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.source === SOURCE &&
    typeof record.type === 'string' &&
    typeof record.channelId === 'string'
  );
}

function newChannelId(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * Owns the hosted-fields iframe lifecycle and the postMessage handshake. The host page
 * never sees card data — it only drives the iframe (init/start/clear) and receives
 * non-sensitive results.
 */
export class IframeController {
  private iframe: HTMLIFrameElement | null = null;
  private readonly fieldsOrigin: string;
  private readonly channelId: string;
  private statusListener: ((status: FieldStatus) => void) | null = null;
  private pending: {
    resolve: (result: SubmitResult) => void;
    reject: (error: Error) => void;
  } | null = null;
  private readonly onMessage = (event: MessageEvent) => {
    this.handleMessage(event);
  };

  constructor(private readonly options: IframeControllerOptions) {
    this.fieldsOrigin = new URL(options.fieldsUrl).origin;
    this.channelId = newChannelId();
  }

  mount(container: HTMLElement): void {
    const iframe = document.createElement('iframe');
    iframe.src = this.options.fieldsUrl;
    iframe.title = 'Secure card fields';
    iframe.style.border = 'none';
    iframe.style.width = '100%';
    iframe.style.colorScheme = 'normal';
    this.iframe = iframe;
    window.addEventListener('message', this.onMessage);
    container.replaceChildren(iframe);
  }

  onStatus(listener: (status: FieldStatus) => void): void {
    this.statusListener = listener;
  }

  submit(operationData?: Record<string, unknown>): Promise<SubmitResult> {
    return new Promise<SubmitResult>((resolve, reject) => {
      if (!this.iframe?.contentWindow) {
        reject(new Error('Secure fields are not ready'));
        return;
      }
      this.pending = { resolve, reject };
      this.send({
        source: SOURCE,
        type: 'lockbox_start',
        channelId: this.channelId,
        payload: { operation: this.options.mode === 'cvv' ? 'cvv' : 'add', operationData },
      });
    });
  }

  clear(): void {
    this.send({ source: SOURCE, type: 'lockbox_clear', channelId: this.channelId, payload: {} });
  }

  destroy(): void {
    window.removeEventListener('message', this.onMessage);
    this.iframe?.remove();
    this.iframe = null;
    this.pending = null;
  }

  private send(message: HostToIframeMessage): void {
    this.iframe?.contentWindow?.postMessage(message, this.fieldsOrigin);
  }

  private async sendInit(): Promise<void> {
    const clientToken = await this.options.getToken();
    this.send({
      source: SOURCE,
      type: 'lockbox_init',
      channelId: this.channelId,
      payload: {
        clientToken,
        mode: this.options.mode,
        sections: this.options.sections ?? [],
        placeholders: this.options.placeholders,
      },
    });
  }

  private handleMessage(event: MessageEvent): void {
    if (event.origin !== this.fieldsOrigin) return;
    if (!this.iframe || event.source !== this.iframe.contentWindow) return;
    const message: unknown = event.data;
    if (!isIframeMessage(message)) return;
    if (message.type !== 'lockbox_iframe_ready' && message.channelId !== this.channelId) return;

    switch (message.type) {
      case 'lockbox_iframe_ready':
        void this.sendInit();
        break;
      case 'lockbox_iframe_resize':
        if (this.iframe) this.iframe.style.height = `${message.payload.height}px`;
        break;
      case 'lockbox_iframe_status':
        this.statusListener?.(message.payload);
        break;
      case 'lockbox_result':
        if (message.payload.success) {
          this.pending?.resolve({ paymentMethod: message.payload.result });
        } else {
          this.pending?.reject(new Error(message.payload.error?.message ?? 'Request failed'));
        }
        this.pending = null;
        break;
      case 'lockbox_validation_error':
        this.pending?.reject(
          new Error(message.payload.errors[0]?.message ?? 'Please check the form'),
        );
        this.pending = null;
        break;
    }
  }
}
