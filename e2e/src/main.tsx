import { CollectForm, CollectionSection, LockboxProvider } from '@idan-rubin/lockbox-wallet';
import '@idan-rubin/lockbox-wallet/dist/index.css';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';

const PUBLIC_KEY = (import.meta.env.VITE_PK as string | undefined) ?? 'pk_e2e';
const SECRET_KEY = (import.meta.env.VITE_SK as string | undefined) ?? 'sk_e2e';
const FIELDS_URL =
  (import.meta.env.VITE_FIELDS_URL as string | undefined) ?? 'http://localhost:5173';
const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:8080';
const USER_ID = 'e2e-user';

// Test-only: a real host mints the session in its backend with the secret key, never the browser.
let tokenPromise: Promise<string> | null = null;
function getClientToken(): Promise<string> {
  tokenPromise ??= (async () => {
    const res = await fetch(`${API_URL}/api/v2/session`, {
      method: 'POST',
      headers: { 'x-api-key': SECRET_KEY, 'x-user-id': USER_ID },
    });
    const data: unknown = await res.json();
    return (data as { client_token: string }).client_token;
  })();
  return tokenPromise;
}

function App() {
  const [result, setResult] = useState<string | null>(null);
  return (
    <LockboxProvider
      userId={USER_ID}
      publicKey={PUBLIC_KEY}
      getClientToken={getClientToken}
      fieldsUrl={FIELDS_URL}
      apiUrl={API_URL}
    >
      <h1>Lockbox e2e host</h1>
      <CollectForm
        visibleSections={[CollectionSection.Contact, CollectionSection.Payment]}
        onSuccess={(data) => setResult(`saved:${data.paymentMethod?.lastFourDigits ?? '?'}`)}
        onError={(error) => setResult(`error:${error.message}`)}
      />
      {result !== null && <div data-testid="result">{result}</div>}
    </LockboxProvider>
  );
}

const container = document.getElementById('root');
if (container) createRoot(container).render(<App />);
