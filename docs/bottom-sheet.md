# 🧭 The details sheet on a phone

> On a phone the note for a selected word lives in a bottom sheet with three resting
> positions. Selecting a word shows only its title card, so the graph stays in view; the
> reader pulls the sheet up to read, and the graph recentres itself in what is left above it.

- **Three snap points.** *Peek* (grip and title card, about 88 px with the home-indicator
  inset), *half* (46 % of the pane) and *full* (the pane minus 72 px, so the search bar and a
  sliver of the graph stay visible).
- **No React work while a finger moves.** The sheet is a fixed-height panel moved with
  `transform`, written once per animation frame. React hears about it only when the sheet comes
  to rest on a snap.
- **The graph follows.** The focused word is recentred in the part of the pane that nothing
  covers, at peek, at half and while the sheet is dragged.

<p align="center">
  <img src="img/bottom-sheet-peek.png" alt="Peek: the word merciful centred in the graph above a title card with grip, type badge and headline; the colour legend sits just above it" width="230">
  <img src="img/bottom-sheet-half.png" alt="Half: the same word still centred in the graph above the open sheet, with the translation toggle and the Arabic form" width="230">
  <img src="img/bottom-sheet-full.png" alt="Full: the sheet scrolled to the verses, with the Arabic ayah and the Sahih International and Yusuf Ali translations" width="230">
</p>

<sub>Peek, half and full for the word <em>merciful</em>. Captured in headless Chromium with the iPhone 15 Pro
profile at 393×852 on a software GL renderer, not on a real iPhone. The keyboard focus ring on
the grip in the last two shows because the capture script moved the sheet with the arrow keys.</sub>

## ✨ What the reader can do

| Gesture | Result |
| --- | --- |
| Select a word (graph or search) | Sheet opens at **peek**: grip, type badge, headline. If the reader has used half or full before, it opens at **half** (full opens as half, because full hides the graph just tapped). |
| Tap the grip or the title card | peek → half → full → half |
| Drag the grip or the title card | The sheet follows the finger. Past peek or full it resists (rubber band, at most 40 / 72 px of give). |
| Flick | Projects the release velocity 220 ms ahead and takes the nearest snap; a flick (over 650 px/s) never lands short of the next snap in its direction, and a very fast one can skip one. |
| Drag the note, sheet not full | The **sheet grows first**; the note does not scroll. If the same drag goes past full, the rest scrolls the note, with a little momentum on release. |
| Drag the note up, sheet full | The note scrolls natively. |
| Drag the note down, note at the top | The sheet shrinks. |
| Drag the note down, note scrolled | The note scrolls back; the sheet stays. |
| Drag the graph above an open sheet | The graph turns. The sheet does not move. |
| Tap empty graph | Sheet folds to peek (after 330 ms, in case it was the first half of a double-tap, which re-centres the graph). |
| Escape (focus in the sheet) | Back to peek. History is not touched. |
| Back (title card or header) | Previous word, as before. Folding or closing the sheet never pops history. |

Keyboard: the grip is a `role="slider"` button (`aria-valuetext` is `peek`, `half` or `full`).
Up and Down step one stop, Home and End go to the ends, Enter and Space cycle. Every control in
the title card is at least 44 px; the drag region (grip plus title card) is about 58 px tall.
With `prefers-reduced-motion` the sheet snaps with no transition.

## 🏗️ How it works

```mermaid
%%{init: {'theme':'base','themeVariables':{'primaryColor':'#2a2a2a','primaryTextColor':'#faf2d6','primaryBorderColor':'#f8c537','lineColor':'#bdae93','secondaryColor':'#242424','tertiaryColor':'#191919','fontFamily':'DM Sans, system-ui, sans-serif'}}}%%
flowchart LR
  subgraph In["Input"]
    H["Title card + grip<br/>pointer events · touch-action: none"]:::in
    B["Note<br/>touch events · touch-action: pan-y"]:::in
  end
  H --> D["useSheetDrag<br/>transform written in rAF<br/>no React state"]:::core
  B -->|"8 px direction lock, then<br/>sheet drag or native scroll"| D
  D -->|"settle: CSS transition<br/>cubic-bezier(.2,.8,.2,1), 280–360 ms"| S["BottomSheet<br/>translate3d, height = full"]:::out
  D -->|"snap at rest"| A["App state: snap<br/>localStorage ishara-sheet-snap"]:::core
  D -->|"visible height, every frame"| I["InsetStore<br/>top (search bar) · bottom (sheet)"]:::core
  I --> G3["3D scene<br/>lens shift · refit when settled"]:::out
  I --> G2["2D view<br/>fit into the uncovered area"]:::out
  classDef in fill:#242424,stroke:#bdae93,color:#faf2d6
  classDef core fill:#3a3320,stroke:#f8c537,color:#faf2d6
  classDef out fill:#1f3a2a,stroke:#6fcf97,color:#faf2d6
```

Files: `web/src/sheetPhysics.ts` (pure maths, `npm run test:sheet`), `useSheetDrag.ts` (gestures),
`BottomSheet.tsx` (markup, geometry, a11y), `visibleInsets.ts` (the observable that carries the
covered height to the graph without a React render), and the `.bsheet` rules in `index.css`.

### Scroll versus drag

The browser decides whether a touch scrolls or not when it starts, so the note uses touch events
(not pointer events: those end with `pointercancel` the moment the browser takes over scrolling).
After an 8 px direction lock the first `touchmove` is either default-prevented (the sheet takes the
drag) or left alone (native scroll, with the browser's momentum). The note's own bottom padding
includes `--sheet-hidden` (how much of the sheet is below the screen), so at half the end of the
note can still be scrolled into view. The scroller has `overscroll-behavior: contain`, and the page
itself never scrolls.

### Recentring the graph

`--sheet-height` (on `.main`) and an `InsetStore { top, bottom, settled }` carry how much of the pane
is covered. In 3D the scene shifts the lens (`camera.setViewOffset`), easing toward half the
difference between the bottom and top insets (about 250 ms), so the pivot sits in the middle of
the uncovered area; picking and the arcball's centre account for the same shift. While the sheet
is dragged only that slide runs; once it has settled at a new height the cluster is refitted to the
uncovered height (the fit never assumes less than half the pane). In 2D the graph is fitted by hand
into the uncovered rectangle. The colour legend sits above the peek (`--sheet-peek-height`) and
fades out while the sheet is open.

All `env(safe-area-inset-*)` values go through `--safe-top`, `--safe-right`, `--safe-bottom`,
`--safe-left`, defined once on `:root`, so a test (or a future in-app setting) can override them.

## 🧪 Testing

```bash
cd web
npm run test:sheet     # 11 unit tests: snap points, rubber band, flick rules, opening rule
npx vite --port 5201 --strictPort &
node ~/ishara-3d-work/iph/sheet-test.mjs    # Chromium with real touch (CDP) at 393×852 and 375×667, then WebKit
```

Last full run: 100 of 100 checks (92 in Chromium at both phone sizes, 8 in WebKit); the same run of
the navigation suites gave 115 of 115 (touch and mouse) and 46 of 46 (trackpad).

The browser suite drives real touch input at exact timestamps and asserts: the three snap heights,
that the focused node is visible and recentred (within a pixel or two) above the sheet at peek and
half, the legend above the peek, tap and keyboard cycling, slow drags landing exactly on half, flicks
at about 900, 2800 and 6000 px/s, scroll versus drag arbitration (the note's `scrollTop` changes only
when it should), 60 or more frames of a drag with the sheet tracking the finger on every one, no
React render storm, rubber band and spring-back, Escape without a history change, Back, a remembered
snap, a simulated 34 px home-indicator inset, and reduced motion.

## ⚠️ What only a real iPhone can confirm

- **The feel.** Momentum, the length of the settle and the rubber band were chosen from the usual
  numbers and checked with synthetic fingers on a software-rendered page. Whether they feel right
  under a real thumb at 120 Hz is a matter of hands.
- **Safari's touch-event behaviour.** Preventing the first `touchmove` to stop native scrolling is
  standard, but it is exercised here in Chromium only. Playwright's WebKit cannot synthesise
  touch swipes, so the WebKit run drives the title card with synthetic pointer events and does not
  cover dragging the note itself.
- **The home indicator.** The safe-area inset is simulated with `--safe-bottom: 34px`; real
  `env()` values come from the device.
- **Rubber-band overscroll of the note** (iOS bounce) is native and not tested.
