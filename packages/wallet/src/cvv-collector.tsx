'use client';

import type { CvvCollectorProps } from '@lockbox/types';
import { IframeController } from '@lockbox/wallet-core';
import { useEffect, useRef, useState } from 'react';
import { useLockboxContext } from './provider.js';

/** Re-collects the CVV for a saved card (60-minute window). CVV is entered in the iframe. */
export function CvvCollector(props: CvvCollectorProps) {
  const ctx = useLockboxContext();
  const containerRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<IframeController | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [valid, setValid] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const controller = new IframeController({
      fieldsUrl: ctx.fieldsUrl,
      publicKey: ctx.publicKey,
      userId: ctx.userId,
      mode: 'cvv',
    });
    controller.onStatus((status) => {
      setValid(status.isValid);
    });
    controller.mount(container);
    controllerRef.current = controller;
    return () => {
      controller.destroy();
      controllerRef.current = null;
    };
  }, [ctx.fieldsUrl, ctx.publicKey, ctx.userId]);

  const handleSubmit = () => {
    const controller = controllerRef.current;
    if (!controller) return;
    setSubmitting(true);
    void controller
      .submit({ cardId: props.cardId })
      .then(() => {
        ctx.refresh();
        props.onSuccess?.();
      })
      .catch((e: unknown) => {
        props.onError?.(e instanceof Error ? e : new Error('Failed to verify security code'));
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  return (
    <div className="lockbox-cvv-collector">
      <div ref={containerRef} className="lockbox-fields-host" />
      <button
        type="button"
        className="lockbox-submit"
        disabled={submitting || !valid}
        onClick={handleSubmit}
      >
        {submitting ? 'Verifying…' : 'Save security code'}
      </button>
    </div>
  );
}
