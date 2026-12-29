# Design system — PV Monitor (MASTER)

Produced with the ui-ux-pro-max skill (commit d643997), then checked. Where the first `--design-system` result did not fit the product, the domain search was re-run and the verified result kept, as the skill's query contract requires.

| Decision               | Choice                                                                                                                 | Source                                                                                                                                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Style                  | Data-Dense Dashboard: KPI row, compact cards, 8–12 px padding, grid layout                                             | `--domain style "data-dense dashboard calm dark"` (accessibility risk: low). The first suggestion, Glassmorphism, was set aside: conditional contrast risk on a data-dense ops screen. |
| Pattern                | Real-time operations: telemetry labelled live only when fresh, update time and stale state shown                       | `--design-system` pattern "Real-Time / Operations"                                                                                                                                     |
| Palette (dark)         | bg `#0F172A`, card `#1B2336`, muted `#272F42`, fg `#F8FAFC`, fg-muted `#94A3B8`, accent `#22C55E`                      | `--design-system` colours ("dark tech + status green")                                                                                                                                 |
| Palette (light)        | bg `#F4F6F8`, card `#FFFFFF`, fg `#0F172A`, fg-muted `#475569`, accent `#15803D`                                       | derived, contrast checked                                                                                                                                                              |
| Status colours         | normal / warning / critical / offline: dark `#4ADE80 #FBBF24 #F87171 #94A3B8`, light `#15803D #B45309 #B91C1C #475569` | every text colour ≥ 4.5:1 on bg and card in both themes (computed, lowest 4.63)                                                                                                        |
| Typography             | Fira Sans (text), Fira Code (numbers, codes, tabular figures)                                                          | `--domain typography "dashboard data technical"` → "Dashboard Data". The first suggestion (Cinzel / Josefin Sans, "luxury real estate") did not fit.                                   |
| Density / motion dials | density 8 (8–32 px spacing), motion 3 (subtle)                                                                         | `--design-system --density 8 --motion 3`                                                                                                                                               |

## Rules applied

- Colour never carries meaning alone: every state and level has an icon and a label (`src/lib/status.tsx`), per `--domain ux "status color icon label"` (Accessibility / Color Only, severity High).
- Base text 14 px, never under 12 px; line height 1.5; tabular numerals for live values.
- Visible focus ring (`:focus-visible`, 2 px), skip link, ARIA labels on icon buttons, `role="img"` + description on the 3D canvas and on charts (three.js stack guideline "Canvas aria-label").
- `prefers-reduced-motion`: no tweening, no auto-rotate, no pulsing or sparks in 3D, instant camera moves.
- Skeletons while loading, an empty state and an error state with retry on every data panel; optimistic alert acknowledgement with rollback.
- 3D: antialias set at renderer construction, `frameloop="demand"` (renders only while something moves), adaptive DPR, lazy chunk, 2D SVG fallback without WebGL.
