export function BrandMark({ className = 'h-8 w-auto', decorative = false }: { className?: string; decorative?: boolean }) {
  return (
    <svg
      className={className}
      viewBox="0 0 128 116"
      {...(decorative ? { 'aria-hidden': true } : { 'aria-label': 'TenzPOS', role: 'img' })}
    >
      {/* The dark tile keeps the lime mark readable on light pages. */}
      <rect width="128" height="116" rx="24" fill="#0B1A2F" />
      <path fill="#A8FF00" d="M14 16h100l-18 18H77v66H51V34H32z" />
      <path fill="#00E5FF" d="M14 16h46L42 34H32z" />
      <path fill="#8B5CF6" d="M77 34h19L78 50H77z" />
    </svg>
  );
}

export function BrandLogo({ className = '' }: { className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2 ${className}`.trim()}>
      <BrandMark className="h-8 w-auto" decorative />
      <span className="text-xl font-extrabold tracking-tight text-ink">TenzPOS</span>
    </span>
  );
}
