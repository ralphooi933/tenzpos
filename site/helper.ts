// The plan helper's page wiring: show the next question, then the suggestion, and mark the matching card.
import { questionsFor, recommend, type Answers } from './chooser';

const form = document.getElementById('helper');
if (form) {
  const result = document.getElementById('helper-result')!;
  const hint = result.querySelector<HTMLElement>('[data-hint]')!;
  const answer = result.querySelector<HTMLElement>('[data-answer]')!;
  const title = result.querySelector<HTMLElement>('[data-title]')!;
  const why = result.querySelector<HTMLElement>('[data-why]')!;
  const note = result.querySelector<HTMLElement>('[data-note]')!;
  const cta = result.querySelector<HTMLAnchorElement>('[data-cta]')!;

  const read = (): Answers =>
    Object.fromEntries(Array.from(form.querySelectorAll<HTMLInputElement>('input:checked'), (i) => [i.name, i.value])) as Answers;

  const update = () => {
    let answers = read();
    const shown = questionsFor(answers);
    // An answer to a question that is no longer asked must not steer the result.
    form.querySelectorAll<HTMLFieldSetElement>('fieldset[data-q]').forEach((f) => {
      const on = shown.includes(f.dataset.q as (typeof shown)[number]);
      f.hidden = !on;
      if (!on) f.querySelectorAll('input').forEach((i) => (i.checked = false));
    });
    answers = read();
    const r = recommend(answers);
    hint.hidden = r !== null;
    answer.hidden = r === null;
    document.querySelectorAll<HTMLElement>('[data-plan]').forEach((c) => c.classList.toggle('is-picked', c.dataset.plan === r?.plan));
    if (!r) return;
    title.textContent = r.title;
    why.textContent = r.why;
    note.textContent = r.note;
    note.hidden = !r.note;
    cta.textContent = r.cta.label;
    cta.href = r.cta.href;
  };

  form.addEventListener('change', update);
  form.querySelector('[data-again]')!.addEventListener('click', () => {
    form.querySelectorAll('input').forEach((i) => (i.checked = false));
    update();
    form.querySelector('input')?.focus();
  });
  update();
}
