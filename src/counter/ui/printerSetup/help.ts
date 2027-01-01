import { deviceWord } from '../../native/platform';
import { PrinterError, type PrinterConnection, type PrinterErrorCode } from '../../printing/types';

export interface PrinterHelp {
  title: string;
  tries: string[];
}

const POWER = 'Check the printer is switched on and its light is not red or blinking.';
const PAPER = 'Open the cover, check there is paper, put the roll in the other way up if it comes out blank, and close the cover firmly.';

function computerHelp(code: PrinterErrorCode | null, kind: PrinterConnection['kind'] | null): PrinterHelp {
  if (kind === 'system') {
    return {
      title: code === 'timeout' ? 'The print window was left open too long.' : `The ${deviceWord()} could not print.`,
      tries: deviceWord() !== 'computer' ? ['Check the printer is switched on, has AirPrint, and is on the same Wi-Fi.', 'In the print window, choose your printer, then tap Print.'] : ['Check the printer is switched on and set up on this computer.', 'In the print window, choose your printer, then click Print.'],
    };
  }
  if (code === 'held_by_system') {
    return {
      title: 'The computer is keeping this printer for its own driver.',
      tries: ['Go back to "Connection" and choose "Print through this computer". It works with any printer.'],
    };
  }
  if (code === 'unsupported') {
    return { title: 'This browser cannot connect to a printer directly.', tries: ['Use Google Chrome or Microsoft Edge, or choose "Print through this computer".'] };
  }
  return {
    title: 'The computer cannot print to this printer.',
    tries: [
      POWER,
      PAPER,
      kind === 'serial' ? 'Check the port and the speed, and that no other program is using the printer.' : 'Unplug the cable, plug it in again, and choose the printer again.',
    ],
  };
}

/** A failed print in plain words, with what to try. */
export function printerHelp(e: unknown, kind: PrinterConnection['kind'] | null, computer = false): PrinterHelp {
  const code = e instanceof PrinterError ? e.code : null;
  const bluetooth = kind === 'bluetooth';
  if (computer && code !== 'no_drawer') return computerHelp(code, kind);
  if (code === 'no_drawer') return { title: 'This printer cannot open a cash drawer.', tries: ['Open the drawer with its key, or use a receipt printer.'] };
  if (kind === 'system' && code !== 'unsupported') {
    return {
      title: code === 'timeout' ? 'The print screen was left open too long.' : 'Android could not print.',
      tries: [
        'Check the printer is switched on and on the same Wi-Fi as the tablet.',
        'On the Android print screen, choose your printer at the top, then tap the print button.',
        "Printer not listed? Install its maker's print service app from the Play Store.",
      ],
    };
  }
  switch (code) {
    case 'bluetooth_off':
      return { title: 'Bluetooth is off.', tries: ['Swipe down from the top of the tablet and turn Bluetooth on, then try again.'] };
    case 'permission_denied':
      if (kind === 'usb') {
        return {
          title: 'The app is not allowed to use the USB printer.',
          tries: ['Try again, and tap OK when Android asks to let TenzPOS use the USB device.', 'No question shows? Unplug the cable, plug it in again and try.'],
        };
      }
      return {
        title: 'The app is not allowed to use Bluetooth.',
        tries: ['Open the tablet Settings, then Apps, this app, Permissions, and allow Nearby devices.'],
      };
    case 'unsupported':
      return { title: 'Printing works in the tablet app only.', tries: ['Open this screen in the app on your tablet.'] };
    case 'unreachable':
      return {
        title: 'The tablet cannot reach the printer.',
        tries: kind === 'usb'
          ? [POWER, 'Check the USB cable is firmly in both ends, and the OTG adapter if you use one.', 'Unplug the cable, wait a few seconds, plug it in again and try.']
          : bluetooth
          ? [POWER, 'Check it is paired: tablet Settings, then Bluetooth. Pair it there if it is not listed.', 'Bring the tablet closer, and switch off other tablets or phones using this printer.']
          : [POWER, 'Check the tablet and the printer are on the same Wi-Fi or router.', 'Print the self-test page again: the printer address can change after the router restarts.'],
      };
    case 'timeout':
      return { title: 'The printer did not answer.', tries: [POWER, PAPER, 'Turn the printer off, wait ten seconds, turn it on, and try again.'] };
    case 'write_failed':
      return { title: 'The printer stopped part way.', tries: [PAPER, 'Check the battery or power lead.', 'Try again.'] };
    case 'not_configured':
      return { title: 'No printer chosen yet.', tries: ['Go back to "Find it" and choose your printer.'] };
    default:
      return { title: 'Printing failed.', tries: [POWER, 'Try again.'] };
  }
}
