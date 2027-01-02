import { useEffect, useId, useState, type ReactNode } from 'react';
import type { CutMode } from '../../../domain';
import { Button, Panel, inputClass, errorBoxClass } from '../../../ui';
import type { Staff } from '../../db/schema';
import { isNative, deviceWord, onComputer } from '../../native/platform';
import { listPairedPrinters, listUsbPrinters, requestBluetoothAccess, requestUsbAccess, type UsbDeviceInfo } from '../../native/printers';
import { parsePrinterConfig, savePrinterConfig } from '../../printing/config';
import { PrinterError, SHEET_SIZES, type PrinterConfig, type PrinterConnection, type SheetSize } from '../../printing/types';
import { recordAuditEvent } from '../../services/permissions';
import { useApproval } from '../components/Approval';
import { useDeps } from '../DepsContext';
import { usePrint } from '../PrintContext';
import { chooseSerialPrinter, chooseUsbPrinter, webSerialAvailable, webUsbAvailable } from '../../native/webPrinters';
import { ComputerPrinter } from './ComputerPrinter';
import { STEPS, STEP_NAME, clearDraft, defaultSheet, loadDraft, saveDraft, sheetSizes, type SetupDraft, type Step } from './draft';
import { printerHelp, type PrinterHelp } from './help';
import type { UsbId } from '../../printing/usb';
import { NotAPrinterDialog } from './NotAPrinterDialog';
import { UsbPicker, usbName } from './UsbPicker';
import { CutFull, CutNone, CutPartial, DrawerNone, DrawerOpen, Paper58, Paper80 } from './pictures';

export interface PrinterSetupProps {
  /** The signed-in staff member, so opening the drawer asks for permission. Without one nothing is gated. */
  staff?: Staff | undefined;
  onClose: () => void;
}

const btn = 'text-lg font-semibold';
/** What makes it another printer. */
const PRINTER_KEYS = ['kind', 'host', 'port', 'address', 'usb', 'serial', 'baud', 'sheet'] as const;
const input = `${inputClass} mt-1 w-full text-lg font-normal`;

function Choice({ chosen, onPick, picture, title, note, disabled }: {
  chosen: boolean;
  onPick: () => void;
  picture?: ReactNode;
  title: string;
  note?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-pressed={chosen}
      disabled={disabled}
      onClick={onPick}
      className={`flex min-h-16 flex-1 basis-56 flex-col items-center gap-2 card-pick p-4 text-center ring-2 disabled:opacity-50 ${chosen ? 'card-chosen bg-surface ring-live' : 'ring-ink/15 hover:ring-live'}`}
    >
      {picture}
      <span className="text-lg font-bold">{title}</span>
      {note && <span className="text-base text-ink-2">{note}</span>}
    </button>
  );
}

function connectionOf(d: SetupDraft) {
  if (d.kind === 'lan') return { kind: 'lan', host: d.host.trim(), port: Number(d.port) };
  if (d.kind === 'usb') return { kind: 'usb', ...d.usb, name: d.name };
  if (d.kind === 'system') return { kind: 'system', paper: d.sheet ?? defaultSheet() };
  if (d.kind === 'serial') return d.serial ? { kind: 'serial', ...d.serial, baudRate: d.baud ?? 9600, name: d.name } : null;
  return { kind: 'bluetooth', address: d.address, name: d.name };
}

function printerTitle(d: SetupDraft): string {
  if (d.kind === 'lan') return `Network printer at ${d.host.trim()}`;
  if (d.kind === 'usb') return `USB printer ${d.name}`;
  if (d.kind === 'system') {
    return onComputer() ? `Print through this ${deviceWord()}, ${SHEET_SIZES[d.sheet ?? defaultSheet()]}` : `Office or home printer, ${SHEET_SIZES[d.sheet ?? 'a4']} paper`;
  }
  if (d.kind === 'serial') return `Receipt printer on a ${d.name || 'serial port'}`;
  return `Bluetooth printer ${d.name || d.address}`;
}

/** The printer as answered so far, or null when it has not been found yet. */
const configOf = (d: SetupDraft): PrinterConfig | null =>
  d.kind === null
    ? null
    : parsePrinterConfig({ connection: connectionOf(d), cut: d.cut ?? 'full', kickDrawer: d.kick ?? false, paperWidth: d.paper });

export function SheetChoices({ chosen, onPick }: { chosen: SheetSize; onPick: (s: SheetSize) => void }) {
  return (
    <div className="flex flex-wrap gap-3">
      {sheetSizes().map((s) => (
        <Choice key={s} chosen={chosen === s} onPick={() => onPick(s)} title={SHEET_SIZES[s]} />
      ))}
    </div>
  );
}

/** A step-by-step printer setup in plain words. Every step can be skipped and come back to. */
export function PrinterSetup({ staff, onClose }: PrinterSetupProps) {
  const deps = useDeps();
  const print = usePrint();
  const approval = useApproval(staff ?? { role: 'owner' });
  const uid = useId();
  const [draft, setDraft] = useState<SetupDraft | null>(null);
  const [paired, setPaired] = useState<Array<{ address: string; name: string }> | null>(null);
  const [usb, setUsb] = useState<UsbDeviceInfo[] | null>(null);
  const [unsure, setUnsure] = useState<(UsbId & { name: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [help, setHelp] = useState<PrinterHelp | null>(null);
  const [message, setMessage] = useState('');
  const [saved, setSaved] = useState(false);
  /** A test page was sent: did it come out? */
  const [sent, setSent] = useState(false);

  useEffect(() => {
    let live = true;
    void loadDraft(deps).then((d) => live && setDraft(d));
    return () => {
      live = false;
    };
  }, [deps]);

  if (!draft) return null;
  const d = draft;
  const config = configOf(d);
  const at = STEPS.indexOf(d.step);
  const system = d.kind === 'system';
  const computer = onComputer();
  const apple = computer && deviceWord() !== 'computer';

  function update(change: Partial<SetupDraft>) {
    // Another printer, or another way to reach it, has printed nothing yet.
    const other = PRINTER_KEYS.some((k) => k in change && change[k] !== d[k]);
    const next = { ...d, ...(other ? { tested: false } : {}), ...change };
    setDraft(next);
    void saveDraft(deps, next);
  }

  function go(step: Step) {
    setSent(false);
    setHelp(null);
    setMessage('');
    update({ step });
  }

  // What to press next moves gently: one thing at a time, and only when it is the way on.
  const answered = !!{ connect: d.kind, find: config, test: d.tested, check: system || (d.paper && d.cut && d.kick !== undefined), save: false }[d.step];
  // Nothing goes on without a printer that was found and has printed. How the paper looked may be left at the usual answers.
  const passed: Record<Step, boolean> = { connect: d.kind !== null, find: config !== null, test: config !== null && d.tested === true, check: true, save: false };
  const reachable = (i: number): boolean => STEPS.slice(0, i).every((s) => passed[s]);
  const MISSING: Partial<Record<Step, string>> = {
    connect: 'Choose how your printer is connected to go on.',
    find: 'No printer is chosen yet. Choose yours to go on.',
    test: 'Print a test page, and say that it came out, to go on.',
  };

  /** Runs a printer action with the buttons held, showing what to try when it fails. */
  async function attempt(fn: () => Promise<void>, done: string) {
    setBusy(true);
    setHelp(null);
    setMessage('');
    try {
      await fn();
      setMessage(done);
    } catch (e) {
      setHelp(printerHelp(e, d.kind, onComputer()));
    } finally {
      setBusy(false);
    }
  }

  function chooseKind(kind: PrinterConnection['kind']) {
    update({ kind, step: 'find' });
    setHelp(null);
    setMessage('');
    // The Android permission prompt comes now, not in the middle of a sale.
    if (kind === 'bluetooth') void attempt(() => requestBluetoothAccess(), '');
  }

  const findPaired = () =>
    attempt(async () => {
      setPaired(await listPairedPrinters());
    }, '');

  function openDrawer(c: PrinterConfig) {
    const open = () => void attempt(() => print.openDrawer(c), 'Told the drawer to open.');
    if (!staff) return open();
    approval.require(
      'open_drawer',
      (by) => {
        void recordAuditEvent(deps, { kind: 'drawer_open', staffId: staff.id, approvedBy: by?.id ?? null }).catch(() => undefined);
        open();
      },
      { title: 'Ask a manager to open the drawer' },
    );
  }

  const save = (c: PrinterConfig) =>
    attempt(async () => {
      await savePrinterConfig(deps, c);
      await clearDraft(deps);
      setSaved(true);
    }, 'Printer saved.');

  const needPrinter = (
    <div className="space-y-2">
      <p className="text-lg">Find your printer first.</p>
      <Button onClick={() => go(d.kind === null ? 'connect' : 'find')} className={btn}>
        Find my printer
      </Button>
    </div>
  );

  let body: ReactNode;
  if (d.step === 'connect') {
    body = (
      <>
        <h3 className="text-xl font-bold">How is your printer connected?</h3>
        {computer ? (
        <div className="flex flex-wrap gap-3">
          <Choice chosen={system} onPick={() => chooseKind('system')} title={`Print through this ${deviceWord()}`} note={apple ? `Any printer your ${deviceWord()} can print to (AirPrint), on the same Wi-Fi. The print window opens each time. No cash drawer.` : 'Any printer this computer can print to: receipt, inkjet or laser. The print window opens each time. No cash drawer.'} />
          {webUsbAvailable() && (
            <Choice chosen={d.kind === 'usb'} onPick={() => chooseKind('usb')} title="Connect a receipt printer (USB cable)" note="Prints straight away and can open the cash drawer." />
          )}
          {webSerialAvailable() && (
            <Choice chosen={d.kind === 'serial'} onPick={() => chooseKind('serial')} title="Connect a receipt printer (Bluetooth or serial port)" note="Prints straight away and can open the cash drawer." />
          )}
        </div>
        ) : (
        <div className="flex flex-wrap gap-3">
          <Choice chosen={d.kind === 'bluetooth'} onPick={() => chooseKind('bluetooth')} title="Bluetooth" note="Most small receipt printers. No cable to the tablet." />
          <Choice chosen={d.kind === 'lan'} onPick={() => chooseKind('lan')} title="Wi-Fi or network" note="A cable to your router, or the printer is on your Wi-Fi." />
          <Choice chosen={d.kind === 'usb'} onPick={() => chooseKind('usb')} title="USB cable" note="A cable from the printer straight to the tablet." />
          <Choice chosen={system} onPick={() => chooseKind('system')} title="Another printer (office or home printer)" note="Inkjet and laser printers, through Android's print screen. No cash drawer." />
        </div>
        )}
      </>
    );
  } else if (d.step === 'find') {
    body =
      d.kind === null ? (
        <div className="space-y-2">
          <p className="text-lg">First say how the printer is connected.</p>
          <Button onClick={() => go('connect')} className={btn}>
            Choose the connection
          </Button>
        </div>
      ) : system ? (
        <>
          <h3 className="text-xl font-bold">Choose the paper</h3>
          <p className="text-lg text-ink-2">
            {apple
              ? `The print window opens every time something is printed: choose your printer there and tap Print. The printer must have AirPrint and be on the same Wi-Fi as your ${deviceWord()}. Small Bluetooth receipt printers do not work with ${deviceWord()} yet.`
              : computer
              ? 'The print window opens every time something is printed: choose your printer there and click Print. Pick the paper your printer takes.'
              : "Android's print screen opens every time something is printed: choose your printer there and tap the print button. Switch the printer on and put it on the same Wi-Fi as the tablet."}
          </p>
          <SheetChoices chosen={d.sheet ?? defaultSheet()} onPick={(sheet) => update({ sheet })} />
          <p role="note" className="text-lg font-semibold">This printer cannot open a cash drawer.</p>
        </>
      ) : computer && (d.kind === 'usb' || d.kind === 'serial') ? (
        <>
          <h3 className="text-xl font-bold">Choose your receipt printer</h3>
          <ComputerPrinter
            kind={d.kind}
            chosen={(d.kind === 'usb' ? d.usb : d.serial) ? d.name : null}
            baudRate={d.baud ?? 9600}
            busy={busy}
            onBaud={(baud) => update({ baud })}
            onChoose={() =>
              void attempt(async () => {
                if (d.kind === 'usb') {
                  const found = await chooseUsbPrinter();
                  if (!found) return;
                  const { name, ...usbId } = found;
                  if (found.vendor) setUnsure(found);
                  else update({ usb: usbId, name });
                } else {
                  const found = await chooseSerialPrinter();
                  if (!found) return;
                  const { name, ...serial } = found;
                  update({ serial, name });
                }
              }, '')
            }
          />
        </>
      ) : d.kind === 'usb' ? (
        <>
          <h3 className="text-xl font-bold">Plug in your USB printer</h3>
          <UsbPicker
            chosen={d.usb}
            busy={busy}
            devices={usb}
            onFind={() => void attempt(async () => setUsb(await listUsbPrinters()), '')}
            onAllow={(device) =>
              void attempt(async () => {
                const vendor = device.printer ? {} : { vendor: true };
                const { serialNumber } = await requestUsbAccess({ ...device, ...vendor });
                const { vendorId, productId } = device;
                update({ usb: { vendorId, productId, serialNumber: serialNumber ?? device.serialNumber, ...vendor }, name: usbName(device) });
              }, 'Ready. Print a test page next.')
            }
          />
          {d.usb && <p className="text-lg font-semibold">Chosen: {d.name}</p>}
        </>
      ) : d.kind === 'bluetooth' ? (
        <>
          <h3 className="text-xl font-bold">Choose your Bluetooth printer</h3>
          <p className="text-lg text-ink-2">
            Pair it with the tablet first: switch the printer on, open the tablet Settings, then Bluetooth, and tap the printer. If
            it asks for a PIN, try 0000 or 1234. Then come back here.
          </p>
          <Button disabled={busy} onClick={() => void findPaired()} className={btn}>
            Show paired devices
          </Button>
          {paired?.length === 0 && <p role="alert" className={`text-lg ${errorBoxClass}`}>Nothing is paired yet. Pair the printer in the tablet Settings, then tap again.</p>}
          <div className="flex flex-wrap gap-3">
            {(paired ?? []).map((p) => (
              <Choice key={p.address} chosen={d.address === p.address} onPick={() => update({ address: p.address, name: p.name })} title={p.name} note={p.address} />
            ))}
          </div>
          {d.address && <p className="text-lg font-semibold">Chosen: {d.name || d.address}</p>}
        </>
      ) : (
        <>
          <h3 className="text-xl font-bold">Type the printer's address</h3>
          <p className="text-lg text-ink-2">
            The printer can print it for you: switch it off, hold the FEED button, switch it on, and let go when paper comes out. Look
            for "IP address" on that self-test page.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label htmlFor={`${uid}-host`} className="block text-lg font-semibold">
              Printer address
              <input id={`${uid}-host`} type="text" inputMode="decimal" autoComplete="off" placeholder="192.168.1.50" value={d.host} onChange={(e) => update({ host: e.target.value })} className={input} />
            </label>
            <label htmlFor={`${uid}-port`} className="block text-lg font-semibold">
              Port (usually 9100)
              <input id={`${uid}-port`} type="text" inputMode="numeric" autoComplete="off" value={d.port} onChange={(e) => update({ port: e.target.value })} className={input} />
            </label>
          </div>
          {d.host.trim() !== '' && !config && <p className="text-lg text-warn">The address is four numbers with dots, like 192.168.1.50.</p>}
        </>
      );
  } else if (d.step === 'test') {
    body = (
      <>
        <h3 className="text-xl font-bold">Print a test page</h3>
        <p className="text-lg text-ink-2">
          {system
            ? computer
              ? 'The print window opens: choose your printer and click Print.'
              : "Android's print screen opens: choose your printer and tap the print button."
            : 'It has two rulers, a few names in your language, and a square QR code.'}
        </p>
        {config ? (
          <>
            <Button
              variant={sent || answered ? 'secondary' : 'primary'}
              disabled={busy}
              onClick={() => {
                setSent(false);
                void attempt(async () => {
                  await print.printSetupTest(config);
                  setSent(true);
                }, 'Sent. Take a look at the paper.');
              }}
              className={`${btn} ${sent || answered || busy ? '' : 'guide-here'}`}
            >
              {sent || answered ? 'Print it again' : 'Print test page'}
            </Button>
            {sent && !answered && (
              <div role="group" aria-label="Did the page come out?" className="space-y-3 border-l-4 border-live bg-sunk p-4">
                <p className="text-lg font-bold">Did the page come out of the printer?</p>
                <div className="flex flex-wrap gap-3">
                  <Button variant="primary" className={`${btn} guide-here`} onClick={() => { setMessage(''); update({ tested: true, step: 'check' }); setSent(false); }}>
                    Yes, it printed
                  </Button>
                  <Button className={btn} onClick={() => { setSent(false); setMessage(''); setHelp(printerHelp(new PrinterError('timeout'), d.kind, onComputer())); }}>
                    No, nothing came out
                  </Button>
                </div>
              </div>
            )}
          </>
        ) : (
          needPrinter
        )}
      </>
    );
  } else if (d.step === 'check' && system) {
    body = (
      <>
        <h3 className="text-xl font-bold">Does the page look right?</h3>
        <p className="text-lg text-ink-2">
          It should show your shop's name, a few names with prices and a square QR code. If not, go back and check the paper size.
        </p>
        <p role="note" className="text-lg font-semibold">No cutter or cash drawer to set up: this printer cannot open a drawer.</p>
      </>
    );
  } else if (d.step === 'check') {
    const cuts: Array<[CutMode, string, ReactNode]> = [
      ['full', 'Cut right off', <CutFull key="f" />],
      ['partial', 'Cut, but hanging on', <CutPartial key="p" />],
      ['none', 'Not cut, I tear it', <CutNone key="n" />],
    ];
    body = (
      <>
        <h3 className="text-xl font-bold">Does this look right?</h3>
        <fieldset className="space-y-2">
          <legend className="text-lg font-semibold">The two rulers on the paper</legend>
          <div className="flex flex-wrap gap-3">
            <Choice chosen={d.paper === 32} onPick={() => update({ paper: 32 })} picture={<Paper58 />} title="The long one spilled over" note="Narrow paper, 58 mm" />
            <Choice chosen={d.paper === 48} onPick={() => update({ paper: 48 })} picture={<Paper80 />} title="Both fit on one line" note="Wide paper, 80 mm" />
          </div>
        </fieldset>
        <fieldset className="space-y-2">
          <legend className="text-lg font-semibold">The end of the paper</legend>
          <div className="flex flex-wrap gap-3">
            {cuts.map(([cut, title, picture]) => (
              <Choice key={cut} chosen={d.cut === cut} onPick={() => update({ cut })} picture={picture} title={title} />
            ))}
          </div>
        </fieldset>
        <fieldset className="space-y-2">
          <legend className="text-lg font-semibold">Cash drawer plugged into the printer</legend>
          {config && (
            <Button disabled={busy} onClick={() => openDrawer(config)} className={btn}>
              Try to open the drawer
            </Button>
          )}
          <div className="flex flex-wrap gap-3">
            <Choice chosen={d.kick === true} onPick={() => update({ kick: true })} picture={<DrawerOpen />} title="The drawer opened" note="Open it with cash sales" />
            <Choice chosen={d.kick === false} onPick={() => update({ kick: false })} picture={<DrawerNone />} title="No drawer, or it stayed shut" />
          </div>
        </fieldset>
        <p className="text-base text-ink-2">
          Names in your language show as boxes or rubbish? Set "Print in my language" to Text only in the printer settings.
        </p>
      </>
    );
  } else {
    body = (
      <>
        <h3 className="text-xl font-bold">Save this printer</h3>
        {saved ? (
          <Button variant="primary" onClick={onClose} data-guide="printer" className={btn}>
            Done
          </Button>
        ) : config ? (
          <>
            <ul className="text-lg">
              <li>{printerTitle(d)}</li>
              {system ? (
                <li>No cash drawer: this printer cannot open one</li>
              ) : (
                <>
              <li>{d.paper === 48 ? '80 mm paper' : d.paper === 32 ? '58 mm paper' : "Paper width from the shop's settings"}</li>
              <li>{(d.cut ?? 'full') === 'none' ? 'No cutter' : (d.cut ?? 'full') === 'partial' ? 'Partial cut' : 'Full cut'}</li>
              <li>{d.kick ? 'Opens the cash drawer with cash sales' : 'Does not open a cash drawer'}</li>
                </>
              )}
            </ul>
            <Button variant="primary" disabled={busy} onClick={() => void save(config)} className={`${btn} ${busy ? '' : 'guide-here'}`}>
              Save printer
            </Button>
          </>
        ) : (
          needPrinter
        )}
      </>
    );
  }

  return (
    <Panel className="space-y-4 p-5 text-ink">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-bold">Set up your printer</h2>
        <Button onClick={onClose} className={btn}>
          {saved ? 'Close' : 'No printer now, do this later'}
        </Button>
      </div>
      {!isNative() && !computer && (
        <p role="note" className="rounded-xl bg-warn/10 p-3 text-lg font-semibold text-warn ring-1 ring-warn/40">
          Printing works only in the tablet app
        </p>
      )}
      <nav aria-label="Setup steps" className="flex flex-wrap gap-x-2 border-b border-line">
        {STEPS.map((s, i) => (
          <button
            key={s}
            type="button"
            aria-current={s === d.step ? 'step' : undefined}
            disabled={s !== d.step && !reachable(i)}
            onClick={() => go(s)}
            className={`-mb-px min-h-12 border-b-[3px] px-3 text-base font-semibold disabled:text-ink-3 disabled:opacity-60 ${s === d.step ? 'border-live text-ink' : 'border-transparent text-ink-2 enabled:hover:border-line enabled:hover:text-ink'}`}
          >
            {i + 1}. {STEP_NAME[s]}
          </button>
        ))}
      </nav>

      {body}

      {help && (
        <div role="alert" className={`space-y-1 text-lg ${errorBoxClass}`}>
          <p className="font-bold">{help.title}</p>
          <ul className="list-disc pl-5">
            {help.tries.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        </div>
      )}
      <p role="status" className="min-h-6 text-lg text-success">
        {message}
      </p>

      <div className="flex justify-between gap-3">
        <Button disabled={at === 0} onClick={() => go(STEPS[at - 1]!)} className={btn}>
          Back
        </Button>
        {at < STEPS.length - 1 && (
          <Button variant={answered ? 'primary' : 'secondary'} disabled={!passed[d.step] || !reachable(at)} onClick={() => go(STEPS[at + 1]!)} className={`${btn} ${answered && !busy ? 'guide-here' : ''}`}>
            {answered || d.step !== 'check' ? 'Next' : 'Skip these questions'}
          </Button>
        )}
      </div>
      {!passed[d.step] && MISSING[d.step] && <p className="text-right text-base text-ink-2">{MISSING[d.step]}</p>}
      {approval.dialog}
      {unsure && (
        <NotAPrinterDialog
          name={unsure.name}
          onCancel={() => setUnsure(null)}
          onYes={() => {
            const { name, ...usbId } = unsure;
            update({ usb: usbId, name });
            setUnsure(null);
          }}
        />
      )}
    </Panel>
  );
}
