import { useEffect, useId, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { CutMode, PrintLanguage } from '../../../domain';
import { isNative, deviceWord, onComputer } from '../../native/platform';
import { listPairedPrinters, listUsbPrinters, requestBluetoothAccess, requestUsbAccess, type UsbDeviceInfo } from '../../native/printers';
import { loadPrinterConfig, parsePrinterConfig, savePrinterConfig } from '../../printing/config';
import { loadPrintLanguage, savePrintLanguage } from '../../printing/language';
import { PrinterError, SHEET_SIZES, type PrinterConnection, type SerialId, type SheetSize } from '../../printing/types';
import { Button, Panel, inputClass, errorBoxClass } from '../../../ui';
import type { Staff } from '../../db/schema';
import { recordAuditEvent } from '../../services/permissions';
import { useApproval } from '../components/Approval';
import { useDeps } from '../DepsContext';
import { printErrorMessage, usePrint } from '../PrintContext';
import { PrinterSetup } from '../printerSetup';
import { chooseSerialPrinter, chooseUsbPrinter, webSerialAvailable, webUsbAvailable } from '../../native/webPrinters';
import { ComputerPrinter } from '../printerSetup/ComputerPrinter';
import { clearDraft, defaultSheet, sheetSizes } from '../printerSetup/draft';
import { NotAPrinterDialog } from '../printerSetup/NotAPrinterDialog';
import { UsbPicker, usbName } from '../printerSetup/UsbPicker';

const btn = 'text-lg font-semibold';
const input = `${inputClass} mt-1 w-full text-lg font-normal`;

const LANGUAGE_LABEL: Record<PrintLanguage, string> = { auto: 'Auto (recommended)', image: 'Always image', text: 'Text only' };
const CUT_LABEL: Record<CutMode, string> = { full: 'Full cut', partial: 'Partial cut', none: 'No cut' };

type Note = { ok: boolean; text: string } | null;

/** Printer connection, paper width, cut and drawer, with a test print and reprint of the last receipt. */
export function PrinterSettings({ staff }: { staff?: Staff } = {}) {
  const deps = useDeps();
  // Without a signed-in staff member (a bare render) nothing is gated.
  const approval = useApproval(staff ?? { role: 'owner' });
  const print = usePrint();
  const uid = useId();
  const data = useLiveQuery(async () => {
    const settings = await deps.db.settings.get('settings');
    return { width: settings?.receiptWidth ?? null };
  }, [deps]);

  const computer = onComputer();
  const [kind, setKind] = useState<PrinterConnection['kind']>(computer ? 'system' : 'lan');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('9100');
  const [btAddress, setBtAddress] = useState('');
  const [btName, setBtName] = useState('');
  const [btList, setBtList] = useState<Array<{ address: string; name: string }>>([]);
  const [usb, setUsb] = useState<Extract<PrinterConnection, { kind: 'usb' }> | null>(null);
  /** Chosen in the browser but does not say it is a printer: waiting for the owner. */
  const [unsure, setUnsure] = useState<Extract<PrinterConnection, { kind: 'usb' }> | null>(null);
  const [usbList, setUsbList] = useState<UsbDeviceInfo[] | null>(null);
  const [sheet, setSheet] = useState<SheetSize>(defaultSheet);
  const [serial, setSerial] = useState<(SerialId & { name: string }) | null>(null);
  const [baud, setBaud] = useState(9600);
  const [cut, setCut] = useState<CutMode>('full');
  const [kick, setKick] = useState(false);
  /** Set by the printer setup; kept as it is when this form is saved. */
  const [paperWidth, setPaperWidth] = useState<32 | 48 | undefined>(undefined);
  const language = useLiveQuery(() => loadPrintLanguage(deps), [deps]) ?? 'auto';
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note>(null);
  const [setup, setSetup] = useState(false);

  // Fill the form from the saved config once. A corrupt stored value loads as null: the defaults stay.
  useEffect(() => {
    if (setup) return;
    let live = true;
    void loadPrinterConfig(deps).then((c) => {
      if (!live || !c) return;
      setKind(c.connection.kind);
      if (c.connection.kind === 'lan') {
        setHost(c.connection.host);
        setPort(String(c.connection.port));
      } else if (c.connection.kind === 'system') {
        setSheet(c.connection.paper);
      } else if (c.connection.kind === 'usb') {
        setUsb(c.connection);
      } else if (c.connection.kind === 'serial') {
        const { kind: _, baudRate, ...port } = c.connection;
        setSerial(port);
        setBaud(baudRate);
      } else {
        setBtAddress(c.connection.address);
        setBtName(c.connection.name);
      }
      setCut(c.cut);
      setKick(c.kickDrawer);
      setPaperWidth(c.connection.kind === 'system' ? undefined : c.paperWidth);
      // Stored as "no cutter" for an office printer, which is not the answer for a receipt printer.
      if (c.connection.kind === 'system') setCut('full');
    });
    return () => {
      live = false;
    };
  }, [deps, setup]);

  /** The form as a valid config, or null with the reason shown. */
  function buildConfig() {
    const connection =
      kind === 'lan'
        ? { kind: 'lan' as const, host: host.trim(), port: Number(port) }
        : kind === 'usb'
          ? usb
          : kind === 'system'
            ? { kind: 'system' as const, paper: sheet }
            : kind === 'serial'
              ? serial && { kind: 'serial' as const, ...serial, baudRate: baud }
              : { kind: 'bluetooth' as const, address: btAddress.trim(), name: btName };
    const config = parsePrinterConfig({ connection, cut, kickDrawer: kick, paperWidth });
    if (!config) {
      setNote({
        ok: false,
        text:
          kind === 'lan'
            ? 'Enter an IP like 192.168.1.50 and a port from 1 to 65535.'
            : kind === 'usb'
              ? computer
                ? 'Choose your USB printer first.'
                : 'Find your USB printer and allow it first.'
              : kind === 'serial'
                ? 'Choose the printer’s port first.'
              : 'Enter the printer Bluetooth address like AA:BB:CC:DD:EE:FF.',
      });
    }
    return config;
  }

  /** Runs fn with the buttons held; fn returns the success text, or null for the default. */
  async function run(fn: () => Promise<string | void>, done: string) {
    setBusy(true);
    setNote(null);
    try {
      const text = await fn();
      setNote({ ok: true, text: text ?? done });
    } catch (e) {
      setNote({ ok: false, text: printErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    const config = buildConfig();
    if (!config) return;
    // Saved by hand: an unfinished step-by-step setup would now be out of date.
    await run(() => savePrinterConfig(deps, config).then(() => clearDraft(deps)), 'Printer settings saved');
  }

  async function testPrint() {
    const config = buildConfig();
    if (!config) return;
    // The test page goes to the saved config, so save the form first.
    await run(async () => {
      await savePrinterConfig(deps, config);
      await print.printTest();
      return 'Sent. Check the test page came out of the printer.';
    }, 'Sent');
  }

  async function reprintLast() {
    if (staff) {
      // A reprint needs the permission or a manager, and is audited.
      approval.require(
        'reprint_receipt',
        (by) => {
          void recordAuditEvent(deps, { kind: 'receipt_reprint', staffId: staff.id, approvedBy: by?.id ?? null, detail: { last: true } }).catch(() => undefined);
          void doReprintLast();
        },
        { title: 'Ask a manager to reprint' },
      );
      return;
    }
    await doReprintLast();
  }

  async function doReprintLast() {
    if ((await deps.db.sales.count()) === 0) {
      setNote({ ok: false, text: 'No receipts yet' });
      return;
    }
    await run(async () => `Printed receipt ${(await print.printLast()).receiptNo}`, 'Printed');
  }

  async function openDrawer() {
    if (!staff) {
      await run(() => print.openDrawer(), 'Drawer opened');
      return;
    }
    // Opening the drawer with no sale needs the permission or a manager, and is audited.
    approval.require(
      'open_drawer',
      (by) => {
        void recordAuditEvent(deps, { kind: 'drawer_open', staffId: staff.id, approvedBy: by?.id ?? null }).catch(() => undefined);
        void run(() => print.openDrawer(), 'Drawer opened');
      },
      { title: 'Ask a manager to open the drawer' },
    );
  }

  /** Picking Bluetooth asks for the Nearby devices permission now, during setup, not on the first sale. */
  function chooseKind(next: PrinterConnection['kind']) {
    setKind(next);
    if (next !== 'bluetooth') return;
    setNote(null);
    // Save stays disabled until the prompt is answered, so a pending or denied permission is never saved as ready.
    setBusy(true);
    requestBluetoothAccess()
      .catch((e: unknown) => setNote({ ok: false, text: printErrorMessage(e) }))
      .finally(() => setBusy(false));
  }

  async function choose() {
    setBusy(true);
    setNote(null);
    try {
      if (kind === 'usb') {
        const found = await chooseUsbPrinter();
        if (found?.vendor) setUnsure({ kind: 'usb', ...found });
        else if (found) setUsb({ kind: 'usb', ...found });
      } else {
        const found = await chooseSerialPrinter();
        if (found) setSerial(found);
      }
    } catch (e) {
      setNote({ ok: false, text: printErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  async function findUsb() {
    setBusy(true);
    setNote(null);
    try {
      setUsbList(await listUsbPrinters());
    } catch (e) {
      setNote({ ok: false, text: printErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  }

  async function allowUsb(device: UsbDeviceInfo) {
    await run(async () => {
      const vendor = device.printer ? {} : { vendor: true };
      const { serialNumber = device.serialNumber } = await requestUsbAccess({ ...device, ...vendor });
      const { vendorId, productId } = device;
      setUsb({ kind: 'usb', vendorId, productId, ...(serialNumber ? { serialNumber } : {}), ...vendor, name: usbName(device) });
      return 'USB printer allowed. Tap Save printer.';
    }, '');
  }

  async function findPrinters() {
    setBusy(true);
    setNote(null);
    try {
      const list = await listPairedPrinters();
      setBtList(list);
      if (list.length === 0) {
        setNote({ ok: false, text: 'No paired printers found. Pair the printer in Android Bluetooth settings first.' });
      }
    } catch (e) {
      const text =
        e instanceof PrinterError && e.code === 'unsupported'
          ? 'Bluetooth printing works in the tablet app only'
          : printErrorMessage(e);
      setNote({ ok: false, text });
    } finally {
      setBusy(false);
    }
  }

  const field = (id: string, label: string, value: string, set: (v: string) => void, inputMode?: 'numeric' | 'decimal') => (
    <label htmlFor={`${uid}-${id}`} className="block text-lg font-semibold">
      {label}
      <input
        id={`${uid}-${id}`}
        type="text"
        inputMode={inputMode}
        value={value}
        autoComplete="off"
        onChange={(e) => set(e.target.value)}
        className={input}
      />
    </label>
  );

  if (setup) return <PrinterSetup staff={staff} onClose={() => setSetup(false)} />;

  return (
    <Panel className="space-y-3 p-5 text-ink">
      {approval.dialog}
      <h2 className="text-2xl font-bold">Printer</h2>
      {!isNative() && !computer && (
        <p role="note" className="rounded-xl bg-warn/10 p-3 text-lg font-semibold text-warn ring-1 ring-warn/40">
          Printing works only in the tablet app
        </p>
      )}

      <Button onClick={() => setSetup(true)} className={btn}>
        Set up step by step
      </Button>

      <label htmlFor={`${uid}-kind`} className="block text-lg font-semibold">
        Connection
        <select
          id={`${uid}-kind`}
          value={kind}
          onChange={(e) => chooseKind(e.target.value as PrinterConnection['kind'])}
          className={input}
        >
          {computer ? (
            <>
              <option value="system">{`Print through this ${deviceWord()}`}</option>
              {webUsbAvailable() && <option value="usb">Receipt printer on a USB cable</option>}
              {webSerialAvailable() && <option value="serial">Receipt printer on a Bluetooth or serial port</option>}
            </>
          ) : (
            <>
              <option value="lan">Network (LAN)</option>
              <option value="bluetooth">Bluetooth</option>
              <option value="usb">USB cable</option>
              <option value="system">Another printer (office or home printer)</option>
            </>
          )}
        </select>
      </label>

      {kind === 'lan' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {field('host', 'Printer IP address', host, setHost, 'decimal')}
          {field('port', 'Printer port', port, setPort, 'numeric')}
        </div>
      ) : kind === 'system' ? (
        <div className="space-y-2">
          <label htmlFor={`${uid}-sheet`} className="block text-lg font-semibold">
            Paper size
            <select id={`${uid}-sheet`} value={sheet} onChange={(e) => setSheet(e.target.value as SheetSize)} className={input}>
              {sheetSizes().map((s) => (
                <option key={s} value={s}>
                  {SHEET_SIZES[s]}
                </option>
              ))}
            </select>
          </label>
          <p role="note" className="text-lg text-ink-2">
            {computer ? 'The print window' : "Android's print screen"} opens every time something is printed. This printer cannot open a
            cash drawer.
          </p>
        </div>
      ) : computer && (kind === 'usb' || kind === 'serial') ? (
        <ComputerPrinter
          kind={kind}
          chosen={(kind === 'usb' ? usb?.name : serial?.name) ?? null}
          baudRate={baud}
          busy={busy}
          onBaud={setBaud}
          onChoose={() => void choose()}
        />
      ) : kind === 'usb' ? (
        <div className="space-y-2">
          <UsbPicker chosen={usb ?? undefined} busy={busy} devices={usbList} onFind={() => void findUsb()} onAllow={(d) => void allowUsb(d)} />
          {usb && <p className="text-lg font-semibold">Chosen: {usb.name}</p>}
        </div>
      ) : (
        <div className="space-y-2">
          {field('bt', 'Bluetooth address', btAddress, setBtAddress)}
          <p className="text-ink-2">
            Find it in the printer's Bluetooth settings or on its self-test page, like AA:BB:CC:DD:EE:FF.
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <Button disabled={busy} onClick={() => void findPrinters()} className={btn}>
              Find paired printers
            </Button>
            {btList.length > 0 && (
              <label htmlFor={`${uid}-btpick`} className="block flex-1 text-lg font-semibold">
                Paired printers found
                <select
                  id={`${uid}-btpick`}
                  value=""
                  onChange={(e) => {
                    const picked = btList.find((p) => p.address === e.target.value);
                    if (!picked) return;
                    setBtAddress(picked.address);
                    setBtName(picked.name);
                  }}
                  className={input}
                >
                  <option value="">Choose to fill the address</option>
                  {btList.map((p) => (
                    <option key={p.address} value={p.address}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </div>
      )}

      {kind !== 'system' && (
        <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label htmlFor={`${uid}-cut`} className="block text-lg font-semibold">
          Paper cut
          <select id={`${uid}-cut`} value={cut} onChange={(e) => setCut(e.target.value as CutMode)} className={input}>
            {(Object.keys(CUT_LABEL) as CutMode[]).map((c) => (
              <option key={c} value={c}>
                {CUT_LABEL[c]}
              </option>
            ))}
          </select>
        </label>
        <div className="text-lg">
          <p className="font-semibold">Paper width</p>
          <p data-testid="paper-width">
            {(paperWidth ?? data?.width) === 48
              ? '80 mm (48 characters)'
              : (paperWidth ?? data?.width) === 32
                ? '58 mm (32 characters)'
                : '—'}
          </p>
          <p className="text-ink-2">{paperWidth ? 'Set for this printer by the printer setup' : 'Change in the back office'}</p>
        </div>
      </div>

      <label htmlFor={`${uid}-language`} className="block text-lg font-semibold">
        Print in my language
        <select
          id={`${uid}-language`}
          value={language}
          onChange={(e) => void savePrintLanguage(deps, e.target.value as PrintLanguage)}
          className={input}
        >
          {(Object.keys(LANGUAGE_LABEL) as PrintLanguage[]).map((l) => (
            <option key={l} value={l}>
              {LANGUAGE_LABEL[l]}
            </option>
          ))}
        </select>
        <span className="block text-base font-normal text-ink-2">
          Auto prints Chinese, Tamil, Arabic and other scripts as pictures and everything else as fast text. Use Text only if your
          printer prints rubbish instead of pictures.
        </span>
      </label>

      <label htmlFor={`${uid}-kick`} className="flex min-h-12 items-center gap-3 text-lg font-semibold">
        <input
          id={`${uid}-kick`}
          type="checkbox"
          checked={kick}
          onChange={(e) => setKick(e.target.checked)}
          className="size-6"
        />
        Open cash drawer with sale receipts
      </label>
        </>
      )}

      <div className="flex flex-wrap gap-3">
        <Button variant="primary" disabled={busy} onClick={() => void save()} className={btn}>
          Save printer
        </Button>
        <Button disabled={busy} onClick={() => void testPrint()} className={btn}>
          Test print
        </Button>
        <Button disabled={busy} onClick={() => void reprintLast()} className={btn}>
          Print last receipt again
        </Button>
        {kind !== 'system' && (
          <Button disabled={busy} onClick={() => void openDrawer()} className={btn}>
            Open cash drawer
          </Button>
        )}
      </div>

      <p role={note?.ok === false ? 'alert' : 'status'} className={`min-h-6 text-lg ${note?.ok ? 'text-success' : note ? errorBoxClass : ''}`}>
        {note?.text}
      </p>
      {unsure && (
        <NotAPrinterDialog
          name={unsure.name}
          onCancel={() => setUnsure(null)}
          onYes={() => {
            setUsb(unsure);
            setUnsure(null);
          }}
        />
      )}
    </Panel>
  );
}
