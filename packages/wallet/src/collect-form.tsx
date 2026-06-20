'use client';

import type { CollectFormProps } from '@lockbox/types';
import { IframeController } from '@lockbox/wallet-core';
import { useEffect, useRef, useState } from 'react';
import { useLockboxContext } from './provider.js';
import { resolveSections } from './sections.js';

/** PCI-safe card capture. Sensitive inputs render in the isolated hosted-fields iframe. */
export function CollectForm(props: CollectFormProps) {
  const ctx = useLockboxContext();
  const containerRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<IframeController | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [valid, setValid] = useState(false);

  const email = props.defaultValues?.email;
  const sectionsKey = (props.visibleSections ?? []).join(',');

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const controller = new IframeController({
      fieldsUrl: ctx.fieldsUrl,
      publicKey: ctx.publicKey,
      userId: ctx.userId,
      mode: 'collect',
      sections: resolveSections(props.visibleSections),
      placeholders: email !== undefined && email !== '' ? { email } : undefined,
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
  }, [ctx.fieldsUrl, ctx.publicKey, ctx.userId, email, sectionsKey]);

  const handleSubmit = () => {
    const controller = controllerRef.current;
    if (!controller) return;
    setSubmitting(true);
    void controller
      .submit()
      .then((result) => {
        ctx.refresh();
        props.onSuccess?.({ paymentMethod: result.paymentMethod });
        ctx.onSuccess?.({ message: 'Card saved' });
      })
      .catch((e: unknown) => {
        const err = e instanceof Error ? e : new Error('Failed to save card');
        props.onError?.(err);
        ctx.onError?.({ apiError: { userMessage: err.message } });
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  return (
    <div className="lockbox-collect-form">
      <div ref={containerRef} className="lockbox-fields-host" />
      <button
        type="button"
        className="lockbox-submit"
        disabled={submitting || !valid}
        onClick={handleSubmit}
      >
        {submitting
          ? (props.labels?.submitButtonProcessing ?? 'Saving…')
          : (props.labels?.submitButton ?? 'Save card')}
      </button>
    </div>
  );
}
