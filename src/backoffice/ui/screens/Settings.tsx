import { has, onDevice } from '../../../shared/mode';
import { SoloSettings } from '../components/SoloSettings';
import { EditionSetting } from '../components/EditionSetting';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { qrMatrix, QR_MAX_BYTES, type PaymentType } from '../../../domain';
import { formatBp } from '../../format';
import { photoProblem } from '../../services/catalog';
import { loadPaymentTypes } from '../../services/paymentTypes';
import { loadSettings, receiptWarnings, sampleReceipt, saveBusiness, type BusinessSettings } from '../../services/settings';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { Field, inputClass } from '../components/Field';
import { Button, errorBoxClass } from '../../../ui';
import { toPngBlob } from '../components/imageResize';
import { reasonOf } from '../errors';
import { OperatingDaysForm, OrderTypesForm } from './OrderSettingsForms';
import { parseRate } from './parseRate';
import { asSaved, ReportSettings, type SavedReport } from './ReportSettings';
import { Section } from './SettingsSection';

/** The footer QR as the printer will draw it (dark modules on white, with the quiet zone). */
function QrPreview({ text }: { text: string }) {
  const m = text.trim() === '' ? null : qrMatrix(text.trim());
  if (!m) return null;
  const n = m.length;
  return (
    <svg role="img" aria-label="QR code preview" viewBox={`-2 -2 ${n + 4} ${n + 4}`} className="mx-auto mt-2 size-32" style={{ background: 'white' }} shapeRendering="crispEdges">
      {m.flatMap((row, y) => row.map((on, x) => (on ? <rect key={`${x}-${y}`} x={x} y={y} width="1" height="1" fill="#000" /> : null)))}
    </svg>
  );
}

export function Settings() {
  const deps = useBoDeps();
  const shop = useShop();
  const [business, setBusiness] = useState<BusinessSettings | null>(null);
  const [rateText, setRateText] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [savedReport, setSavedReport] = useState<SavedReport | null>(null);
  // One clock reading for the preview, so the printed time does not flicker while typing.
  const previewNow = useMemo(() => deps.now(), [deps]);
  const [paymentTypes, setPaymentTypes] = useState<PaymentType[]>([]);
  const [logoError, setLogoError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    loadSettings(deps)
      .then((s) => {
        if (!live) return;
        // A shop with no receipt header yet starts from its own name.
        setBusiness(s.business.businessName.trim() === '' && shop.shopName ? { ...s.business, businessName: shop.shopName } : s.business);
        setRateText(formatBp(s.business.sst.rateBp));
        setSavedReport(asSaved(s.report));
      })
      .catch((e: unknown) => {
        if (live) setLoadError(reasonOf(e));
      });
    return () => {
      live = false;
    };
  }, [deps]);

  useEffect(() => {
    loadPaymentTypes(deps).then(setPaymentTypes, () => undefined);
  }, [deps]);

  if (!business) {
    return (
      <section>
        <h1 className="text-[26px] font-[750] tracking-tight">Settings</h1>
        {loadError ? (
          <p role="alert" className={`mt-2 ${errorBoxClass}`}>
            {loadError}
          </p>
        ) : (
          <p className="mt-2 text-ink-2">Loading...</p>
        )}
      </section>
    );
  }

  const parsedRate = parseRate(rateText);
  const rateError = parsedRate === null ? 'Enter the SST rate as a percentage from 0 to 100, for example 8' : null;
  // While the rate text is invalid the preview keeps the last good rate.
  const current: BusinessSettings = { ...business, sst: { ...business.sst, rateBp: parsedRate ?? business.sst.rateBp } };
  const lines = sampleReceipt(current, previewNow, paymentTypes);
  const warnings = receiptWarnings(current);

  const edit = (patch: Partial<BusinessSettings>) => {
    setSaved(false);
    setSaveError(null);
    setBusiness({ ...business, ...patch });
  };
  const editSst = (patch: Partial<BusinessSettings['sst']>) => edit({ sst: { ...business.sst, ...patch } });
  async function pickLogo(file: File | undefined) {
    if (!file) return;
    setLogoError(null);
    const problem = photoProblem(file);
    if (problem) return setLogoError(problem);
    if (!deps.uploadLogo || !shop.shopId) return setLogoError('Image upload is not available here');
    try {
      // Always PNG: the server accepts only a PNG in the shop's own folder, and the printer path reads one format.
      const png = await toPngBlob(file, 576, 200);
      const path = await deps.uploadLogo(png, shop.shopId);
      edit({ receiptLogoUrl: path });
    } catch (err) {
      setLogoError(reasonOf(err));
    }
  }

  async function submitBusiness(e: FormEvent) {
    e.preventDefault();
    setSaved(false);
    setSaveError(null);
    // The inline rate message is already showing; saving a made-up rate would be worse.
    if (parsedRate === null && business!.sst.enabled) return;
    setBusy(true);
    try {
      const { was } = await saveBusiness(deps, current);
      setBusiness((b) => (b ? { ...b, was } : b));
      setSaved(true);
    } catch (err) {
      setSaveError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Settings</h1>
      <div className="mt-4 grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
        <form aria-label="Business settings" onSubmit={(e) => void submitBusiness(e)} className="flex flex-col gap-4">
          <Section title="Business and receipt">
            <Field label="Business name">
              <input className={inputClass} value={business.businessName} onChange={(e) => edit({ businessName: e.target.value })} />
            </Field>
            <Field label="SSM number">
              <input className={inputClass} value={business.ssmNo} onChange={(e) => edit({ ssmNo: e.target.value })} />
            </Field>
            <Field label="Address">
              <input className={inputClass} value={business.address} onChange={(e) => edit({ address: e.target.value })} />
            </Field>
            <Field label="Phone">
              <input className={inputClass} value={business.phone} onChange={(e) => edit({ phone: e.target.value })} />
            </Field>
            <Field label="Footer message">
              <input className={inputClass} value={business.footerMessage} onChange={(e) => edit({ footerMessage: e.target.value })} />
            </Field>
            <Field label="Receipt width">
              <select
                className={inputClass}
                value={String(business.receiptWidth)}
                onChange={(e) => edit({ receiptWidth: e.target.value === '48' ? 48 : 32 })}
              >
                <option value="32">32 characters (58 mm paper)</option>
                <option value="48">48 characters (80 mm paper)</option>
              </select>
            </Field>
            <p className="text-sm text-ink-2">The printer address is set on the tablet, not here.</p>
          </Section>

          <Section title="SST">
            <label className="flex items-center gap-2 text-sm font-medium text-ink-2">
              <input type="checkbox" className="size-5" checked={business.sst.enabled} onChange={(e) => editSst({ enabled: e.target.checked })} />
              Charge SST
            </label>
            {business.sst.enabled ? (
              <p className="rounded-xl bg-warn/10 px-3 py-2 text-sm text-warn ring-1 ring-warn/40">
                Check with your accountant that SST applies to your business before switching it on. The rate and number
                below print on every receipt.
              </p>
            ) : null}
            <Field label="SST rate (%)" error={business.sst.enabled ? rateError : null}>
              <input className={inputClass} inputMode="decimal" value={rateText} onChange={(e) => { setSaved(false); setRateText(e.target.value); }} />
            </Field>
            <Field label="SST number">
              <input className={inputClass} value={business.sst.sstNo} onChange={(e) => editSst({ sstNo: e.target.value })} />
            </Field>
          </Section>

          <Section title="Receipt extras">
            <label className="flex items-center gap-2 text-sm font-medium text-ink-2">
              <input type="checkbox" className="size-5" checked={business.showNameAlt} onChange={(e) => edit({ showNameAlt: e.target.checked })} />
              Show the second-language name under each item (counter and receipt)
            </label>
            <Field label="Receipt logo (PNG or JPG, printed in black and white)" error={logoError}>
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="text-sm font-normal"
                onChange={(e) => {
                  void pickLogo(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
            </Field>
            {business.receiptLogoUrl ? (
              <div className="flex items-center gap-3">
                <img src={deps.logoPublicUrl?.(business.receiptLogoUrl) ?? ''} alt="Receipt logo" className="h-16 max-w-48 rounded-lg border border-line object-contain" style={{ background: 'white' }} />
                <Button onClick={() => edit({ receiptLogoUrl: null })}>Remove logo</Button>
              </div>
            ) : null}
            <Field label="Footer QR code text or link (optional)">
              <input
                className={inputClass}
                maxLength={QR_MAX_BYTES}
                placeholder="https://example.com/review"
                value={business.receiptQrText}
                onChange={(e) => edit({ receiptQrText: e.target.value })}
              />
            </Field>
            <p className="text-sm text-ink-2">
              Payment types (Cash, Card, DuitNow and any you add) are set under Settings, Payment types.
            </p>
          </Section>

          <div className="flex flex-col gap-2">
            {warnings.map((w) => (
              <p key={w} role="status" className="text-sm text-warn">
                {w}
              </p>
            ))}
            {saveError ? (
              <p role="alert" className={`text-sm ${errorBoxClass}`}>
                {saveError}
              </p>
            ) : null}
            <div className="flex items-center gap-3">
              <Button variant="primary" type="submit" disabled={busy} data-guide="shop" className="text-sm">
                Save business settings
              </Button>
              {saved ? (
                <span role="status" className="text-sm text-success">
                  Saved
                </span>
              ) : null}
            </div>
            <p className="text-sm text-ink-2">{onDevice() ? 'The counter uses the changes straight away.' : 'The tablet picks changes up on its next sync.'}</p>
          </div>
        </form>

        <aside className="lg:sticky lg:top-4">
          <h2 className="text-lg font-bold tracking-tight">Receipt preview</h2>
          <p className="text-sm text-ink-2">A sample sale, laid out exactly as the counter prints it.</p>
          <pre
            aria-label="Receipt preview"
            className="mt-2 overflow-x-auto rounded-2xl border border-line bg-surface p-4 font-mono text-xs leading-snug text-ink"
          >
            {lines.join('\n')}
          </pre>
          {business.receiptLogoUrl ? (
            <img src={deps.logoPublicUrl?.(business.receiptLogoUrl) ?? ''} alt="Logo as printed at the top of the receipt" className="mx-auto mt-2 max-h-24 grayscale contrast-200" style={{ background: 'white' }} />
          ) : null}
          <QrPreview text={business.receiptQrText} />
        </aside>
      </div>

      <EditionSetting />
      {has('storageMeter') && <SoloSettings />}
      {has('reportEmail') && <ReportSettings saved={savedReport!} onSaved={setSavedReport} />}

      <OrderTypesForm />
      <OperatingDaysForm />
    </section>
  );
}
