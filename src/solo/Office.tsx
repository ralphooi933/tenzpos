// The back-office screens inside the counter. Loaded only when first opened (they carry the spreadsheet and PDF makers).
import { App } from '../backoffice/ui/App';
import { BoDepsProvider } from '../backoffice/ui/BoDepsContext';
import type { BoDeps } from '../backoffice/deps';

export default function Office({ deps }: { deps: BoDeps }) {
  return (
    <div className="solo-office">
      <BoDepsProvider deps={deps}>
        <App />
      </BoDepsProvider>
    </div>
  );
}
