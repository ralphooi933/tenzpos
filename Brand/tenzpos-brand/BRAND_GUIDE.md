# TenzPOS Brand Guide

## Brand role

TenzPOS is the POS software product brand. It is separate from the identity of each tenant business. A tenant such as **Kedai Contoh** keeps its own business name, receipt identity, daily-report identity, and settings data.

## Color tokens

| Token | Hex | Use |
|---|---|---|
| `midnight-navy` | `#0B1A2F` | Primary dark surfaces, primary text on light surfaces |
| `neon-lime` | `#A8FF00` | Primary action, positive emphasis, T mark |
| `electric-cyan` | `#00E5FF` | Secondary accent, links, focus/active states |
| `neon-purple` | `#8B5CF6` | Supporting accent, secondary highlights |
| `white` | `#FFFFFF` | Logo on dark surfaces, reverse text |

CSS variables:

```css
:root {
  --tenzpos-midnight-navy: #0B1A2F;
  --tenzpos-neon-lime: #A8FF00;
  --tenzpos-electric-cyan: #00E5FF;
  --tenzpos-neon-purple: #8B5CF6;
  --tenzpos-white: #FFFFFF;
}
```

## Typography

Use **Inter** when available. Fall back to `Segoe UI`, then `Arial`, then `sans-serif`. Set the TenzPOS wordmark in a heavy weight (800). Product UI headings may use 700; body copy should use 400–500. Keep tracking tight for the wordmark and normal for body copy.

## Logo system

- `tenzpos-abstract-t.svg` — standalone abstract T symbol.
- `tenzpos-wordmark-tagline.svg` — full wordmark with “Sell Smarter · Grow Faster”.
- `tenzpos-wordmark.svg` — full wordmark without tagline.
- `tenzpos-app-icon.svg` — rounded-square app icon for dark UI contexts.
- `tenzpos-logo-light.svg` — use on light backgrounds.
- `tenzpos-logo-dark.svg` — use on Midnight Navy or other dark backgrounds.

## Clear space and minimum size

Use clear space equal to the height of the T mark’s vertical stem on all sides. Never crowd the logo with UI controls, borders, or other marks. Minimum recommended sizes: abstract T 16 px, app icon 24 px, wordmark 120 px wide, wordmark with tagline 220 px wide. Below those sizes, use the app icon or standalone T only.

## Usage rules

- Do not redraw, skew, rotate, outline, bevel, shadow, or add gradients to the mark.
- Do not place the dark logo on Midnight Navy or the white wordmark on a light background.
- Preserve the accent colors and the relationship between the three geometric pieces.
- Do not add register, calculator, cart, receipt, or other literal POS imagery to the mark.
- Do not use TenzPOS branding to overwrite a tenant’s business name or business records.
- For product UI, prefer Midnight Navy surfaces with Neon Lime primary actions and Cyan/Purple secondary accents.

## File notes

All SVGs in this package are standalone editable vectors. They contain paths, text, and shapes only; no embedded raster images.
