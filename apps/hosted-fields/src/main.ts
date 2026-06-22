import './styles.css';
import type { HostToIframeMessage, IframeToHostMessage } from '@lockbox/types';
import { type Auth, submitCvv, tokenize } from './api.js';
import { ALLOWED_ORIGINS } from './config.js';
import { Fields } from './fields.js';
import { acceptsCommand, isHostMessage, SOURCE } from './protocol.js';

interface Session {
  auth: Auth;
  channelId: string;
  hostOrigin: string;
}

const ELEMENT_ID = 'lockbox-fields';
const root = document.getElementById(ELEMENT_ID);
const fields = new Fields();
let session: Session | null = null;

function post(message: IframeToHostMessage): void {
  if (!session) return;
  window.parent.postMessage(message, session.hostOrigin);
}

type StartMessage = Extract<HostToIframeMessage, { type: 'lockbox_start' }>;

async function handleStart(message: StartMessage): Promise<void> {
  const active = session;
  if (!active) return;
  const { operation, operationData } = message.payload;

  try {
    if (operation === 'add') {
      const result = fields.collectCardData();
      if (!result.valid || !result.data) {
        post({
          source: SOURCE,
          type: 'lockbox_validation_error',
          channelId: message.channelId,
          payload: { errors: result.errors },
        });
        return;
      }
      const { paymentMethod } = await tokenize(active.auth, result.data);
      post({
        source: SOURCE,
        type: 'lockbox_result',
        channelId: message.channelId,
        payload: { success: true, result: paymentMethod },
      });
      return;
    }

    const rawCardId = operationData?.cardId;
    const cardId = typeof rawCardId === 'string' ? rawCardId : '';
    const cvv = fields.cvvValue();
    if (cardId === '' || !/^\d{3,4}$/.test(cvv)) {
      post({
        source: SOURCE,
        type: 'lockbox_validation_error',
        channelId: message.channelId,
        payload: { errors: [{ field: 'cvv', message: 'Enter a valid security code' }] },
      });
      return;
    }
    await submitCvv(active.auth, cardId, cvv);
    post({
      source: SOURCE,
      type: 'lockbox_result',
      channelId: message.channelId,
      payload: { success: true },
    });
  } catch (err) {
    post({
      source: SOURCE,
      type: 'lockbox_result',
      channelId: message.channelId,
      payload: {
        success: false,
        error: {
          code: 'request_failed',
          message: err instanceof Error ? err.message : 'Request failed',
        },
      },
    });
  }
}

function handleInit(
  message: Extract<HostToIframeMessage, { type: 'lockbox_init' }>,
  origin: string,
) {
  if (!root || session) return;
  session = {
    auth: { clientToken: message.payload.clientToken },
    channelId: message.channelId,
    hostOrigin: origin,
  };
  fields.mount(root, message.payload.mode, message.payload.sections, message.payload.placeholders);
  fields.onStatus((status) => {
    post({
      source: SOURCE,
      type: 'lockbox_iframe_status',
      channelId: message.channelId,
      payload: status,
    });
  });

  // The host renders the iframe with no fixed height, so report content height and keep it in
  // sync (fields added, validation errors expanding) — otherwise the form is clipped.
  const postHeight = () => {
    post({
      source: SOURCE,
      type: 'lockbox_iframe_resize',
      channelId: message.channelId,
      payload: { height: Math.ceil(document.documentElement.scrollHeight) },
    });
  };
  new ResizeObserver(postHeight).observe(document.documentElement);
  postHeight();
}

function handle(message: HostToIframeMessage, origin: string): void {
  if (message.type === 'lockbox_init') {
    handleInit(message, origin);
    return;
  }
  if (!acceptsCommand(session, message, origin)) return;
  switch (message.type) {
    case 'lockbox_start':
      void handleStart(message);
      return;
    case 'lockbox_clear':
      fields.clear();
      return;
    case 'lockbox_update_styles':
      return;
  }
}

window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window.parent) return;
  if (!ALLOWED_ORIGINS.includes(event.origin)) return;
  if (!isHostMessage(event.data)) return;
  handle(event.data, event.origin);
});

for (const origin of ALLOWED_ORIGINS) {
  try {
    window.parent.postMessage(
      {
        source: SOURCE,
        type: 'lockbox_iframe_ready',
        channelId: '',
        payload: { elementId: ELEMENT_ID },
      },
      origin,
    );
  } catch {
    // A malformed allowlist entry must not abort readiness for the valid embedders.
  }
}
