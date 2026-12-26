(function () {
  // Reduced motion: no entrance classes at all, so nothing is hidden or timed. (The page rests, and reads complete.)
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  var root = document.documentElement;
  root.classList.add('m-enter', 'mo-js');
  setTimeout(function () { root.classList.add('m-enter-done'); }, 700);
  setTimeout(function () { root.classList.add('mo-safe'); }, 2500);
})();
