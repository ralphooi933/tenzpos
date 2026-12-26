import { Badge, BrandLogo } from '../../../ui';
import { APP_VERSION } from '../../../shared/appVersion';
import type { Staff } from '../../db/schema';
import { unlockStaff } from '../../services/pin';
import { PinPad } from '../components/PinPad';
import { useDeps } from '../DepsContext';
import { useUpdateStatus } from '../UpdateContext';
import { useShopName } from '../useShopName';
import { nativeNeededText } from './updateText';

export function Unlock({ onUnlock }: { onUnlock: (staff: Staff) => void }) {
  const deps = useDeps();
  const update = useUpdateStatus();
  const shopName = useShopName();
  return (
    <main className="flex min-h-dvh bg-canvas">
      <section
        className="hidden flex-1 items-end bg-surface p-12 md:sticky md:top-0 md:flex md:h-dvh"
      >
        <div className="text-ink">
          <p className="text-5xl font-extrabold tracking-tight">{shopName}</p>
          <p className="mt-3 text-xl text-ink-2">Good morning. Open the day when you are ready.</p>
        </div>
      </section>
      <section className="flex flex-1 flex-col items-center justify-center bg-canvas p-6 [@media(max-height:500px)]:p-3">
        <div className="mb-6 flex flex-col items-center gap-1 [@media(max-height:500px)]:hidden">
          <BrandLogo />
          <p className="text-lg text-ink-2">{shopName}</p>
        </div>
        <h1 className="mb-6 text-3xl font-bold text-ink [@media(max-height:500px)]:mb-2 [@media(max-height:500px)]:text-2xl">Enter your PIN</h1>
        <PinPad
          onSubmit={async (pin) => {
            onUnlock(await unlockStaff(deps, pin));
          }}
        />
        {update.state === 'native-needed' && (
          <p className="mt-4 max-w-sm text-center">
            <Badge tone="warn">{nativeNeededText(update.version)}</Badge>
          </p>
        )}
        <p className="mt-6 text-sm tabular-nums text-ink-3 [@media(max-height:500px)]:mt-2">{`TenzPOS ${APP_VERSION}`}</p>
      </section>
    </main>
  );
}
