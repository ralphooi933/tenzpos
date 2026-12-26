import { afterEach, describe, expect, it, vi } from 'vitest';
import { eventSummaryHtml, type EventReportData } from '../../../src/backoffice/services/eventReport';
import { printInBrowser } from '../../../src/counter/native/webPrint';

const data: EventReportData = {
  event: { id: 'e', name: 'Fair', startsOn: '2026-11-21', endsOn: '2026-11-21', floatSen: 0, status: 'ended', deviceId: 'T1', openedBy: null, closedBy: null, startedAt: '2026-11-21T01:00:00.000Z', endedAt: null, version: 1 },
  from: '2026-11-21', to: '2026-11-21', bills: 1, takenSen: 450, items: [], payments: [], hours: [], cash: [],
};

afterEach(() => window.dispatchEvent(new Event('afterprint')));

describe('printing the event summary', () => {
  it('goes through the page itself, styled without any inline style, and leaves the app\'s own look alone', async () => {
    const print = vi.fn();
    window.print = print;
    await printInBrowser({ html: eventSummaryHtml(data), name: 'fair', paper: 'a4' });
    expect(print).toHaveBeenCalled();
    expect(document.querySelector('.print-area')).toHaveTextContent('RM 4.50');
    const css = [...(document.adoptedStyleSheets ?? [])].flatMap((s) => [...s.cssRules].map((r) => r.cssText)).join('\n') || [...document.head.querySelectorAll('style')].map((s) => s.textContent).join('\n');
    expect(css).toContain('.slip');
    expect(css).not.toMatch(/(^|\n)\s*(body|h1|table|th|td)\b[^,{]*\{[^}]*(width|font|margin)/);
  });
});
