# SpinWave — Design system (2026-11-28 overhaul)

Identity: Reynard, the illuminated manuscript. Renaissance, not tech. The tower built a maze; SpinWave is the straight line. Composition borrows Kindly's warm product-page structure; information architecture borrows Carbon Arc's catalog-first data clarity (as translated in STANZA Cross-Chain's app.css). Interaction craft follows Emil Kowalski's design engineering (emil-design-eng skill, pulled from iMac 2026-11-28).

## Palette (locked)
- Vellum `#EDE4D0` — ground. Parchment `#DCCFAF` — secondary ground.
- Paper card `#F8F2E1` — raised cards on vellum (cream, never stark white).
- Umber ink `#2E2419` — primary text. Sepia `#4A3B28` — secondary text.
- Oxblood `#6E3232` — accent: headlines detail, seals, primary actions.
- Burnt orange `#A8431F` — CTA gradient end only (oxblood → burnt orange), with vellum text (4.76:1; the lighter #B84A2B failed at 4.10:1).
- Tarnished gold `#A8894A` — rules, borders, fleurons. Never body text (fails contrast); darkened gold `#7A5E2E` when gold-toned text is unavoidable.
- Dusty olive `#5E5E3B` — sparingly. Live dot `#5C6B3C`.
- Verified teal `#0E5F56` — ONLY verified/anchored data states and data links. Never decoration.
- No purple, ever.

## Type
- Cormorant Garamond — display, small-caps labels, buttons.
- EB Garamond — body. Measure 65–75ch.
- Mono (ui-monospace stack) — on-chain facts only: hashes, contracts, wallets, fingerprints. Tabular numerals in data.

## Shape and depth
- Radii: cards 14px, big containers 24px, pills 999px for small controls only.
- Elevation declared once: soft offset shadow OR border, not both stacked (no ghost cards). Shadows carry offset + blur; no hard offset block shadows, no zero-offset glows.
- Double gold rules remain the Reynard signature on section dividers and the certificate frame.

## Motion (Emil)
- `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`. Never ease-in on UI. Never `transition: all`.
- Buttons: `scale(0.97)` on :active, 160ms. Dropdowns 200ms, origin-aware (top right). UI durations under 300ms.
- Hover effects gated behind `@media (hover: hover) and (pointer: fine)`.
- One authored motion moment per surface: index keeps the ember drift (paused off-screen, hidden on mobile + reduced motion). Operate surfaces appear at once — no entrance fades.
- Reduced motion: opacity/color only, no transform movement; content visible by default (no opacity:0 traps without JS).

## Bans (impeccable craft floor + house rules)
- No eyebrow/kicker above any heading. No gradient text. No glass as decoration. No side-stripe borders >1px. No identical card grids as page structure. No hero-metric template. No section numbers. No emoji/glyph icon systems (fleuron ❦ and ❧ ticks are manuscript ornaments, kept as the world's own marks).
- No finance imagery, no charts-as-decoration, no invented logos/stats/testimonials.

## Reference measurements
Kindly + Carbon Arc measured with rea_landing_page_synthesizer on the iMac (2026-11-28 runs: kindly-com-spinwave-20261128, carbonarc-ai-spinwave-20261128; tokens kept in the goal hidden_files).
- Kindly: the attached image is a Trexa Lab design mock, not the live kindly.com (live site measures white ground, system-ui, 40px/600 h1). The mock is used as composition evidence only, labeled APPROX. No Kindly token was copied.
- Carbon Arc (live, VERIFIED computed styles): dark ground, orange accent #FC7424 / #FF7125, radii 32px / 24px / pill, 32px section gaps, pill buttons. SpinWave takes the IA and the radii/pill language, translated into the Reynard warm-light world (as Cross-Chain already did); Carbon Arc's dark ground and Avenir do not transfer.
- Reynard tokens above are the committed world and win on any conflict.
