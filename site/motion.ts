// Calm scroll motion for the landing page. (The dashboard numbers settle as it scrolls into view.)
// Everything here is off under prefers-reduced-motion, follows the preference if it changes while the page is open,
// and the page reads complete without it (no JS, or reduced motion, shows the final state).
const reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

// The dashboard settles as you scroll: the numbers count up and the sales line draws, scrubbed to the scroll.
const section = document.getElementById('backoffice');

type Num = { node: Text; final: string; value: number; dec: number; shown: string };

const withCommas = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
// toFixed plus a comma pass is far cheaper than toLocaleString on every frame.
const format = (value: number, dec: number) => {
  const [whole = '0', frac] = value.toFixed(dec).split('.');
  return frac ? `${withCommas(whole)}.${frac}` : withCommas(whole);
};

if (section) {
  const nums: Num[] = [];
  section.querySelectorAll<HTMLElement>('.tz-metric b').forEach((el) => {
    const node = Array.from(el.childNodes).reverse().find((n): n is Text => n.nodeType === 3 && /\d/.test(n.textContent ?? ''));
    if (!node) return;
    const final = node.textContent ?? '';
    const value = parseFloat(final.replace(/,/g, ''));
    if (!Number.isFinite(value)) return;
    nums.push({ node, final, value, dec: (final.split('.')[1] ?? '').length, shown: final });
  });
  const paths = Array.from(section.querySelectorAll<SVGPathElement>('.tz-trend svg > path')).filter((p) => p.getAttribute('stroke'));
  paths.forEach((p) => p.setAttribute('pathLength', '1'));

  // Cached geometry: where the section sits in the document and how tall the window is. Measured when the scrub starts
  // and when the page is resized, never inside the scroll frame.
  let docTop = 0;
  let winH = 0;
  const measure = () => {
    docTop = section.getBoundingClientRect().top + window.scrollY;
    winH = window.innerHeight;
  };

  let lastK = -1;
  const paint = (k: number) => {
    if (k === lastK) return;
    lastK = k;
    for (const n of nums) {
      const text = k >= 1 ? n.final : format(n.value * k, n.dec);
      if (text !== n.shown) { n.node.textContent = text; n.shown = text; }
    }
    const offset = String(1 - k);
    paths.forEach((pa) => { pa.style.strokeDashoffset = offset; });
  };

  let queued = false;
  const frame = () => {
    queued = false;
    const p = Math.min(1, Math.max(0, (winH * 0.85 - (docTop - window.scrollY)) / (winH * 0.65)));
    paint(1 - Math.pow(1 - p, 3));
  };
  const onScroll = () => { if (!queued) { queued = true; requestAnimationFrame(frame); } };
  const onResize = () => { measure(); onScroll(); };

  // The scrub listens only while the section is near the viewport.
  let listening = false;
  const listen = () => {
    if (listening) return;
    listening = true;
    measure();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);
    onScroll();
  };
  const unlisten = () => {
    if (!listening) return;
    listening = false;
    window.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', onResize);
  };
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) listen();
      else if (listening) { unlisten(); frame(); } // settle on the end (or start) state when the section leaves
    }
  }, { rootMargin: '100% 0px 100% 0px' });

  const start = () => {
    paths.forEach((p) => { p.style.strokeDasharray = '1'; });
    measure();
    frame();
    io.observe(section);
  };
  const stop = () => {
    io.disconnect();
    unlisten();
    lastK = -1;
    paint(1);
    paths.forEach((p) => { p.style.strokeDasharray = ''; p.style.strokeDashoffset = ''; });
  };

  if (!reducedQuery.matches) start();
  reducedQuery.addEventListener('change', (e) => (e.matches ? stop() : start()));
}
