import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createClient } from '@supabase/supabase-js';
import '../index.css';
import { installNativePrint } from '../counter/native/systemPrint';
import { createSupabaseGateway } from './data/supabaseGateway';
import { realBoDeps } from './deps';
import { photoObjectPath, photoUploadPath } from './services/catalog';
import { recoveryFromUrl, signedInByLink } from './services/password';
import { App } from './ui/App';
import { BoDepsProvider } from './ui/BoDepsContext';

const url = (import.meta.env.VITE_SUPABASE_URL as string | undefined) ?? '';
const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) ?? '';
installNativePrint();
const root = createRoot(document.getElementById('root')!);

if (import.meta.env.MODE === 'demo') {
  // Demo build only (`npm run backoffice:demo`): in-browser PGlite, no server. Dead code in production.
  void import('./demo/boot').then((m) => m.mountDemo(root));
} else if (!url || !anonKey) {
  root.render(
    <p role="alert" className="p-6 text-xl font-bold text-danger">
      Back office is not configured
    </p>,
  );
} else {
  // The landing page uses the same key, so a sign-up session carries over. (A tablet client on this origin must use another.)
  // Read before the client is made: it takes the tokens out of the address.
  const recovery = recoveryFromUrl(window.location.search, window.location.hash);
  const fromLink = signedInByLink(window.location.hash);
  const client = createClient(url, anonKey, {
    auth: { persistSession: true, storageKey: 'tenzpos-auth', autoRefreshToken: true },
  });
  root.render(
    <StrictMode>
      <BoDepsProvider
        deps={{
          ...realBoDeps(createSupabaseGateway(client)),
          billingMode: import.meta.env.VITE_BILLING_MODE === 'selfhost' ? 'selfhost' : 'hosted',
          recovery,
          fromLink,
          confirmReport: new URLSearchParams(window.location.search).get('confirm') ?? undefined,
          async uploadPhoto(file, ext, shopId, prefix = '') {
            if (!shopId) throw new Error('Image upload failed: no shop selected');
            const path = photoUploadPath(shopId, prefix + crypto.randomUUID(), ext);
            const { error } = await client.storage.from('product-photos').upload(path, file, {
              contentType: file.type || undefined,
              cacheControl: '31536000',
            });
            if (error) throw new Error(`Image upload failed: ${error.message}`);
            return client.storage.from('product-photos').getPublicUrl(path).data.publicUrl;
          },
          async uploadLogo(png, shopId) {
            const path = `${shopId}/logo-${crypto.randomUUID()}.png`;
            const { error } = await client.storage.from('product-photos').upload(path, png, { contentType: 'image/png', cacheControl: '31536000' });
            if (error) throw new Error(`Image upload failed: ${error.message}`);
            return path;
          },
          logoPublicUrl: (path) => client.storage.from('product-photos').getPublicUrl(path).data.publicUrl,
          async deletePhoto(url) {
            const path = photoObjectPath(url);
            if (path === null) return;
            const { error } = await client.storage.from('product-photos').remove([path]);
            if (error) throw new Error(error.message);
          },
        }}
      >
        <App />
      </BoDepsProvider>
    </StrictMode>,
  );
}
