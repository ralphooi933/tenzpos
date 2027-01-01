// The help centre: every screen has an article, readers see only what is theirs, search forgives, and nothing personal
// is kept of a question.
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ROUTES } from '../../src/backoffice/ui/routes';
import { ANSWERS, ARTICLES, articleForScreen, articlesFor, answersFor, bodyFor, type Reader } from '../../src/help/content';
import { HelpBody } from '../../src/help/HelpBody';
import { HelpButton } from '../../src/help/HelpButton';
import { flushQuestions, QUEUE_MAX, recordQuestion, scrubQuestion } from '../../src/help/questions';
import { matchAnswers, searchArticles } from '../../src/help/search';
import { SUPPORT, supportLinks } from '../../src/help/support';
import { has, setMode } from '../../src/shared/mode';

const owner: Reader = { run: 'hosted', edition: 'full', role: 'owner' };
const cashier: Reader = { run: 'hosted', edition: 'full', role: 'cashier' };

afterEach(() => {
  localStorage.clear();
  setMode({ edition: 'full', run: 'server' });
});

describe('every screen has an article', () => {
  it('each back-office route', () => {
    expect(ROUTES.filter((r) => !ARTICLES.some((a) => a.screens.includes(r.path))).map((r) => r.path)).toEqual([]);
  });

  it('each route, in every version that shows it', () => {
    const missing: string[] = [];
    for (const run of ['solo', 'hosted', 'selfhost'] as const) {
      for (const edition of ['full', 'event'] as const) {
        setMode({ edition, run: run === 'solo' ? 'device' : 'server' });
        for (const r of ROUTES) {
          if (r.feature && !has(r.feature)) continue;
          if (r.device && run !== 'solo') continue;
          if (r.path.startsWith('/event') && edition !== 'event') continue;
          if (r.path === '/billing' && run !== 'hosted') continue;
          if (!articleForScreen(r.path, { run, edition, role: 'owner' })) missing.push(`${run} ${edition} ${r.path}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('each counter screen', () => {
    const everyone = ['unlock', 'open-shift', 'sell', 'payment', 'history', 'stock', 'pickups', 'cash', 'close', 'settings'];
    const full = ['tables', 'reservations', 'bill'];
    for (const s of everyone) expect(articleForScreen(`counter:${s}`, cashier), s).toBeDefined();
    for (const s of [...full, 'kitchen']) expect(articleForScreen(`counter:${s}`, cashier), s).toBeDefined();
    expect(articleForScreen('counter:event', { ...cashier, edition: 'event' })).toBeDefined();
  });

  it('every article and answer points somewhere real', () => {
    const ids = new Set(ARTICLES.map((a) => a.id));
    for (const a of ANSWERS) expect(ids.has(a.article!), a.id).toBe(true);
    for (const d of [...ARTICLES, ...ANSWERS]) {
      expect(d.body, d.id).not.toMatch(/\{\{|—/);
      // Every block is closed.
      const marks = d.body.split('\n').filter((l) => l.startsWith(':::'));
      expect(marks.filter((l) => l.trim() === ':::').length, d.id).toBe(marks.filter((l) => l.trim() !== ':::').length);
    }
  });
});

describe('who sees what', () => {
  it('a cashier never gets owner or manager articles, in lists, search or the screen "?"', () => {
    for (const run of ['solo', 'hosted', 'selfhost'] as const) {
      for (const edition of ['full', 'event'] as const) {
        const r: Reader = { run, edition, role: 'cashier' };
        for (const d of [...articlesFor(r), ...answersFor(r)]) {
          expect(d.role, d.id).toBe('cashier');
          expect(bodyFor(d.body, r), d.id).not.toMatch(/Forgot password\?|Manage billing|cannot be recovered\. It is/);
        }
      }
    }
    expect(searchArticles('billing cancel subscription', articlesFor(cashier), cashier).map((d) => d.id)).not.toContain('billing');
    expect(articleForScreen('/billing', cashier)).toBeUndefined();
  });

  it('a limited manager gets only the articles of their permissions', () => {
    const r: Reader = { run: 'hosted', edition: 'full', role: 'manager', permissions: ['catalog'] };
    expect(articleForScreen('/catalog', r)?.id).toBe('catalog');
    expect(articleForScreen('/dashboard', r)).toBeUndefined();
    expect(articleForScreen('/history', r)).toBeUndefined();
  });

  it('shows only what fits the version', () => {
    const solo: Reader = { run: 'solo', edition: 'full', role: 'owner' };
    const ids = articlesFor(solo).map((d) => d.id);
    expect(ids).toContain('backup');
    expect(ids).not.toContain('billing');
    expect(ids).not.toContain('devices');
    expect(articlesFor({ ...owner, edition: 'event' }).map((d) => d.id)).not.toContain('members');
    expect(bodyFor(ARTICLES.find((a) => a.id === 'forgot-pin')!.body, solo)).not.toContain('Forgot password?');
    expect(bodyFor(ARTICLES.find((a) => a.id === 'forgot-pin')!.body, owner)).toContain('Forgot password?');
  });
});

describe('scripted answers and search', () => {
  it.each([
    ['printer not printing', 'printer'],
    ['my printr wont print', 'printer'],
    ['pencetak tak keluar resit', 'printer'],
    ['lupa pin', 'forgot-pin'],
    ['i forgot my pasword', 'forgot-pin'],
    ['tambah tablet', 'add-tablet'],
    ['how to refnd', 'refund'],
    ['bayar balik pelanggan', 'refund'],
    ['cukai sst', 'sst'],
    ['batal langganan', 'cancel'],
    ['berapa harga', 'price'],
    ['bakup', 'backup-online'],
  ])('"%s"', (q, id) => {
    expect(matchAnswers(q, answersFor(owner))[0]?.id).toBe(id);
  });

  it('answers Solo backup, and finds nothing for nonsense', () => {
    const solo: Reader = { run: 'solo', edition: 'full', role: 'owner' };
    expect(matchAnswers('sandaran', answersFor(solo))[0]?.id).toBe('backup');
    expect(matchAnswers('zebra trampoline', answersFor(owner))).toEqual([]);
    expect(searchArticles('zebra trampoline', articlesFor(owner), owner)).toEqual([]);
    expect(searchArticles('stocktake', articlesFor(owner), owner)[0]).toBeDefined();
  });
});

describe('beginner questions and how-to pages', () => {
  it.each([
    ['what is a shift', 'q-shift'],
    ['how much cash do i start with', 'q-float'],
    ['cash not match', 'q-difference'],
    ['wrong payment', 'q-wrongpay'],
    ['sold out', 'q-soldout'],
    ['no internet', 'q-internet'],
  ])('"%s"', (q, id) => {
    expect(matchAnswers(q, answersFor(owner))[0]?.id).toBe(id);
  });

  it.each([
    ['download report', 'how-report'],
    ['send report email', 'how-email'],
    ['upload menu', 'how-upload'],
    ['close shift', 'how-close'],
    ['change price', 'how-price'],
  ])('finds the guide for "%s"', (q, id) => {
    expect(searchArticles(q, articlesFor(owner), owner).slice(0, 3).map((d) => d.id)).toContain(id);
  });

  it('every guide has numbered steps, and its button opens a page its reader has', () => {
    const guides = ARTICLES.filter((a) => a.guide);
    expect(guides.length).toBeGreaterThanOrEqual(12);
    for (const g of guides) {
      expect(g.body, g.id).toMatch(/^1\. /m);
      if (!g.go) continue;
      const route = ROUTES.find((r) => r.path === g.go);
      expect(route, g.id).toBeDefined();
      if (route!.device) expect(g.show, g.id).toEqual(['solo']);
      if (route!.permission) expect(g.permission, g.id).toContain(route!.permission);
    }
  });

  it('takes the reader to the page, and shows no button where there is none to open', () => {
    const went = vi.fn();
    const { unmount } = render(<HelpBody reader={owner} onGo={went} />);
    fireEvent.click(screen.getByRole('button', { name: 'How do I change a price?' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open my menu' }));
    expect(went).toHaveBeenCalledWith('/catalog');
    unmount();
    const counter = render(<HelpBody reader={owner} />);
    fireEvent.click(screen.getByRole('button', { name: 'How do I change a price?' }));
    expect(screen.queryByRole('button', { name: 'Open my menu' })).toBeNull();
    counter.unmount();
  });
});

describe('contact', () => {
  it('is hidden until the owner fills it in', () => {
    expect(supportLinks()).toEqual([]);
    expect(SUPPORT).toEqual({ email: '', whatsapp: '' });
    expect(supportLinks({ email: 'help@example.test', whatsapp: '60 12-000' }).map((l) => l.href)).toEqual(['mailto:help@example.test', 'https://wa.me/6012000']);
  });
});

describe('unanswered questions', () => {
  it('keeps no names, numbers or addresses', () => {
    const q = scrubQuestion('Ahmad Zulkifli 012-345 6789 ahmad@shop.test cannot print at www.kedai.test RM45');
    expect(q).not.toMatch(/ahmad|zulkifli|012|345|6789|shop\.test|kedai|45/i);
    expect(q).toContain('cannot print');
    expect(scrubQuestion('Zulkifli 0123456789')).toBe('');
    expect(scrubQuestion('print '.repeat(200)).length).toBeLessThanOrEqual(160);
  });

  it('waits while offline, caps the queue, sends when online, and keeps nothing when it may not send', async () => {
    const sent: string[] = [];
    const send = async (q: string) => void sent.push(q);
    recordQuestion('scale not working', null);
    expect(localStorage.length).toBe(0);
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const words = ['scale', 'barcode', 'label', 'sticker', 'phone', 'laptop', 'excel', 'pdf', 'wifi', 'internet', 'android', 'iphone', 'ipad', 'sms', 'boost', 'grab', 'lazada', 'shopee', 'maybank', 'tng', 'telegram', 'scanner'];
    for (const w of words) recordQuestion(`${w} broken`, send);
    expect(sent).toEqual([]);
    online.mockReturnValue(true);
    await flushQuestions(send);
    expect(sent).toHaveLength(QUEUE_MAX);
    expect(localStorage.length).toBe(0);
    online.mockRestore();
  });
});

describe('the panel', () => {
  it('opens this page\'s article, closes on Escape without the screen hearing it, and searches', async () => {
    const heard = vi.fn();
    document.addEventListener('keydown', heard);
    render(<HelpButton screen="/catalog" reader={owner} />);
    fireEvent.click(screen.getByRole('button', { name: 'Help for this page' }));
    expect(await screen.findByRole('dialog', { name: 'Help' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Add and change items' })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    document.removeEventListener('keydown', heard);
  });

  it('says when nothing matches and offers contact only when one is set', () => {
    const sent: string[] = [];
    const send = async (q: string) => void sent.push(q);
    const { unmount } = render(<HelpBody reader={owner} send={send} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search help' }), { target: { value: 'zebra trampoline broken' } });
    expect(screen.getByText('We have no answer for that yet.')).toBeInTheDocument();
    expect(screen.queryByText('Contact support')).toBeNull();
    unmount();
    render(<HelpBody reader={owner} links={supportLinks({ email: 'help@example.test', whatsapp: '' })} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search help' }), { target: { value: 'zebra trampoline' } });
    expect(screen.getByRole('link', { name: 'Email help@example.test' })).toBeInTheDocument();
  });
});
