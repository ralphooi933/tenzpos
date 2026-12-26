// Local preview of the daily report: `npm run report:preview` (Node 24 runs this .ts file directly).
// Builds the four fixtures and writes HTML, text and xlsx for each into .superpowers/report-preview/.
// No network and no environment access: nothing is sent anywhere.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildReport } from '../supabase/functions/_shared/report/build.ts';
import { buildWorkbook } from '../supabase/functions/_shared/report/excel.ts';
import { escapeHtml, renderEmailHtml, renderEmailText } from '../supabase/functions/_shared/report/render.ts';
import { emptyDay, fullDay, hostileDay, NOW, warningsDay } from '../tests/report/fixture.ts';

const out = fileURLToPath(new URL('../.superpowers/report-preview/', import.meta.url));
mkdirSync(out, { recursive: true });

const fixtures = { fullDay, emptyDay, warningsDay, hostileDay };
const links: string[] = [];

for (const [name, snapshot] of Object.entries(fixtures)) {
  const model = buildReport(snapshot, { now: NOW });
  writeFileSync(`${out}report-${name}.html`, renderEmailHtml(model), 'utf8');
  writeFileSync(`${out}report-${name}.txt`, renderEmailText(model), 'utf8');
  writeFileSync(`${out}report-${name}.xlsx`, await buildWorkbook(snapshot));
  links.push(
    `<li>${escapeHtml(name)}: <a href="report-${name}.html">html</a> | <a href="report-${name}.txt">text</a> | <a href="report-${name}.xlsx">xlsx</a></li>`,
  );
}

writeFileSync(
  `${out}index.html`,
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Report preview</title></head><body><h1>Report preview</h1><ul>${links.join('')}</ul></body></html>`,
  'utf8',
);

console.log(out);
