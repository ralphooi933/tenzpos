// Loads the kit (system, motion, layout) as plain files at runtime. External, so the page CSP (script-src 'self') allows it.
const kit = '/site/assets/';
import(/* @vite-ignore */ kit + 'system.js')
  .then(() => Promise.all(['motion/motion.js', 'layout/layout.js'].map((f) => import(/* @vite-ignore */ kit + f))))
  .catch((e) => console.warn('kit failed to load', e));
