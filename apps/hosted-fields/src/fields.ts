import type { CollectionSection, TokenizeRequest } from '@lockbox/types';
import { detectBrand, isValidCvv, isValidExpiry, luhnValid, normalize } from './card.js';

export type FieldsMode = 'collect' | 'cvv';

export interface FieldStatus {
  isValid: boolean;
  isEmpty: boolean;
  cardBrand?: string;
}

export interface FieldError {
  field: string;
  message: string;
}

export interface CollectResult {
  valid: boolean;
  errors: FieldError[];
  data?: TokenizeRequest;
}

interface InputDef {
  name: string;
  label: string;
  placeholder: string;
  inputMode?: string;
  autocomplete?: string;
}

const cvvDef: InputDef = {
  name: 'cvv',
  label: 'Security code',
  placeholder: 'CVC',
  inputMode: 'numeric',
  autocomplete: 'cc-csc',
};

const paymentDefs: InputDef[] = [
  {
    name: 'card_number',
    label: 'Card number',
    placeholder: '1234 5678 9012 3456',
    inputMode: 'numeric',
    autocomplete: 'cc-number',
  },
  {
    name: 'card_exp',
    label: 'Expiry',
    placeholder: 'MM/YY',
    inputMode: 'numeric',
    autocomplete: 'cc-exp',
  },
  cvvDef,
  { name: 'card_holder', label: 'Name on card', placeholder: 'Full name', autocomplete: 'cc-name' },
];

const contactDefs: InputDef[] = [
  { name: 'email', label: 'Email', placeholder: 'you@example.com', autocomplete: 'email' },
];

const billingDefs: InputDef[] = [
  {
    name: 'billing_zip',
    label: 'ZIP / Postal code',
    placeholder: '94105',
    autocomplete: 'postal-code',
  },
  {
    name: 'billing_line1',
    label: 'Address',
    placeholder: 'Street address',
    autocomplete: 'address-line1',
  },
  { name: 'billing_city', label: 'City', placeholder: 'City' },
  { name: 'billing_state', label: 'State', placeholder: 'State' },
];

function collectDefs(sections: CollectionSection[]): InputDef[] {
  const defs: InputDef[] = [];
  if (sections.includes('contact')) defs.push(...contactDefs);
  if (sections.includes('payment') || sections.length === 0) defs.push(...paymentDefs);
  if (sections.includes('billing')) defs.push(...billingDefs);
  return defs;
}

/** Renders and validates the secure inputs. Lives only on the isolated origin. */
export class Fields {
  private readonly inputs = new Map<string, HTMLInputElement>();
  private statusListener: ((status: FieldStatus) => void) | null = null;
  private mode: FieldsMode = 'collect';

  mount(
    root: HTMLElement,
    mode: FieldsMode,
    sections: CollectionSection[],
    placeholders?: Record<string, string>,
  ): void {
    this.mode = mode;
    this.inputs.clear();
    root.replaceChildren();

    const defs = mode === 'cvv' ? [cvvDef] : collectDefs(sections);
    for (const def of defs) {
      const wrapper = document.createElement('div');
      wrapper.className = 'lockbox-field';

      const label = document.createElement('label');
      label.textContent = def.label;
      label.htmlFor = `lockbox-${def.name}`;

      const input = document.createElement('input');
      input.id = `lockbox-${def.name}`;
      input.name = def.name;
      input.placeholder = placeholders?.[def.name] ?? def.placeholder;
      input.setAttribute('autocomplete', def.autocomplete ?? 'off');
      if (def.inputMode) input.inputMode = def.inputMode;
      input.addEventListener('input', () => {
        this.emitStatus();
      });

      this.inputs.set(def.name, input);
      wrapper.append(label, input);
      root.append(wrapper);
    }
    this.emitStatus();
  }

  onStatus(listener: (status: FieldStatus) => void): void {
    this.statusListener = listener;
  }

  clear(): void {
    for (const input of this.inputs.values()) input.value = '';
    this.emitStatus();
  }

  cvvValue(): string {
    return this.value('cvv');
  }

  collectCardData(): CollectResult {
    const errors: FieldError[] = [];
    const pan = normalize(this.value('card_number'));
    if (!luhnValid(pan))
      errors.push({ field: 'card_number', message: 'Enter a valid card number' });

    const exp = this.value('card_exp');
    if (!isValidExpiry(exp))
      errors.push({ field: 'card_exp', message: 'Enter a valid expiry (MM/YY)' });

    const cvv = this.value('cvv');
    if (cvv !== '' && !isValidCvv(cvv)) {
      errors.push({ field: 'cvv', message: 'Enter a valid security code' });
    }

    if (errors.length > 0) return { valid: false, errors };

    const billing = this.hasBilling()
      ? {
          zip_code: this.optional('billing_zip'),
          line1: this.optional('billing_line1'),
          city: this.optional('billing_city'),
          state: this.optional('billing_state'),
        }
      : undefined;

    const data: TokenizeRequest = {
      card_number: pan,
      card_exp: exp.replace(/\s/g, ''),
      cvv: cvv === '' ? undefined : cvv,
      card_holder: this.value('card_holder'),
      email: this.optional('email'),
      billing,
    };
    return { valid: true, errors: [], data };
  }

  private value(name: string): string {
    return this.inputs.get(name)?.value.trim() ?? '';
  }

  private optional(name: string): string | undefined {
    const value = this.value(name);
    return value === '' ? undefined : value;
  }

  private hasBilling(): boolean {
    return this.inputs.has('billing_zip') || this.inputs.has('billing_line1');
  }

  private emitStatus(): void {
    if (!this.statusListener) return;
    if (this.mode === 'cvv') {
      const cvv = this.value('cvv');
      this.statusListener({ isValid: isValidCvv(cvv), isEmpty: cvv === '' });
      return;
    }
    const pan = this.value('card_number');
    this.statusListener({
      isValid: this.collectCardData().valid,
      isEmpty: pan === '',
      cardBrand: pan === '' ? undefined : detectBrand(pan),
    });
  }
}
