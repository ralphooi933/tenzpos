// The product sketches play once (the hero on load, the others from their button): items are tapped, the total builds up, and (for the Event
// sketch) the payment QR shows and is marked paid. A button replays it. Each run is under 5 seconds, so nothing needs a
// pause control. Under reduced motion, or without script, the finished screen simply stands.
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
const STEP_MS = 800;

document.querySelectorAll<HTMLElement>('[data-demo]').forEach((el) => {
  const last = Number(el.dataset.demo);
  const replay = document.querySelector<HTMLButtonElement>(`[data-replay="${el.id}"]`);
  let timer: number | undefined;

  const stop = () => {
    window.clearInterval(timer);
    el.removeAttribute('data-step');
  };
  const play = () => {
    stop();
    let step = 0;
    el.setAttribute('data-step', '0');
    timer = window.setInterval(() => {
      step += 1;
      if (step >= last) stop();
      else el.setAttribute('data-step', String(step));
    }, STEP_MS);
  };

  if (replay) {
    replay.hidden = reduced.matches;
    replay.addEventListener('click', play);
  }
  reduced.addEventListener('change', (e) => {
    stop();
    if (replay) replay.hidden = e.matches;
  });
  // Only the hero plays by itself, once, on load; the others wait for their button.
  if (el.hasAttribute('data-autoplay') && !reduced.matches) window.setTimeout(play, 900);
});
