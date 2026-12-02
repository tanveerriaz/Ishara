# 📱 iPhone PWA: 3D by default, adaptive quality, safe updates

> The owner uses Ishara almost only as the installed home-screen app on an iPhone.
> This change makes that the primary target: 3D graph everywhere WebGL works, a render
> quality that follows what the device really delivers, and a release path that cannot
> leave a days-old installed app on yesterday's data.

> **Related:** [Navigation (touch, mouse, trackpad)](navigation.md) ·
> [The details sheet on a phone](bottom-sheet.md)

<p align="center">
  <img src="img/iphone-3d-update-toast.png" alt="Ishara on an iPhone 15 Pro profile: 3D graph, 3D toggle in the header, and the Updated — tap to reload notice" width="320">
</p>

<sub>Captured in headless Chrome with the iPhone 15 Pro device profile on a software GL
renderer, not on a real iPhone. The graph is the default Explore-all view.</sub>

- **Why 3D by default:** the flat 2D view was the default on anything phone-like, so the
  best view was never the one on the device used most.
- **Why adaptive:** one fixed quality cannot suit a 120 Hz Pro iPhone and a four-year-old
  Android. Guessing "mobile = low" gave the Pro iPhone the cheap scene.
- **Why a release path:** `/data/*` is cached for a day (+ a week stale-while-revalidate)
  and the old service worker did nothing, so an installed PWA kept yesterday's graph and
  never learned a new build existed.

## ✨ What changed

| Area | Before | Now |
| --- | --- | --- |
| Default view | 2D on phones / low-power, 3D on desktop | 3D wherever WebGL2 works; saved choice still wins; 2D if WebGL is missing or the context is lost |
| 2D/3D switch | Inside the mobile "Graph" menu | Own 44×44 header button on every layout |
| 3D weight | One setting (DPR ≤ 2, bloom desktop-only) | `high` / `medium` / `low` tiers, measured and corrected (below) |
| Data URLs | `/data/graph.json` | `/data/graph.json?v=<build id>` (all five fetch sites, `src/dataUrl.ts`) |
| Service worker | No-op | Per-build cache, offline shell, update detection |
| Updates | Silent | Non-blocking "Updated — tap to reload" notice, never auto-reloads |
| Page gestures | Page could rubber-band / zoom | Fixed app shell on phones, safe-area padding, 16 px search input, 44 px targets |

<p align="center">
  <img src="img/iphone-header-safe-area.png" alt="Header on an iPhone profile with a 59px top safe-area inset: Back, 3D toggle, Graph" width="320">
</p>

<sub>Header with a 59 px top safe-area inset applied through Chrome's safe-area override.</sub>

## 🧠 Adaptive quality

`web/src/graph3d/quality.ts` picks a starting tier from device hints, then measures
real frame times from the scene's own `requestAnimationFrame` loop and steps down when
the device cannot keep up.

```mermaid
%%{init: {'theme':'base','themeVariables':{'primaryColor':'#2a2a2a','primaryTextColor':'#faf2d6','primaryBorderColor':'#f8c537','lineColor':'#bdae93','secondaryColor':'#242424','tertiaryColor':'#191919','fontFamily':'DM Sans, system-ui, sans-serif'}}}%%
flowchart LR
  H["Device hints<br/>DPR, cores, memory, Save-Data, iOS"]:::in --> S{{"Start tier"}}:::dec
  S -->|"iOS or DPR ≥ 2 with ≥ 6 cores"| T0
  S -->|"otherwise"| T1
  S -->|"≤ 3 cores, ≤ 2 GB, Save-Data"| T2
  T0["0 · high<br/>bloom, DPR ≤ 3 (2.5 on big canvases), particles, full nodes"]:::hi
  T1["1 · medium<br/>bloom-lite, DPR ≤ 2, particles, full nodes"]:::mid
  T2["2 · low<br/>no bloom, DPR 1.25, no particles, small node budget"]:::lo
  T3["3 · low<br/>DPR 1.0 (floor)"]:::lo
  T0 -->|"median frame &gt; 24 ms for ~2 s"| T1
  T1 -->|"same"| T2
  T2 -->|"same"| T3
  T1 -.->|"once: only after a transient step-down, then 6 s at the display rate"| T0
  classDef in fill:#242424,stroke:#bdae93,color:#faf2d6
  classDef dec fill:#3a3320,stroke:#f8c537,color:#faf2d6
  classDef hi fill:#1f3a2a,stroke:#6fcf97,color:#faf2d6
  classDef mid fill:#3a3320,stroke:#f6c945,color:#faf2d6
  classDef lo fill:#3a2222,stroke:#e15a2b,color:#faf2d6
```

Rules the code and `npm run test:quality` hold to:

- Only a **sustained** slow median steps down; one hitch cannot. A healthy device never does.
- At most **4** tier changes per session, and **one** step up. That makes oscillation impossible.
- A step up needs a step down that overlapped a transient (graph swap, camera fly) **and**
  6 s of frames that hold the display's refresh rate.
- Measuring pauses while the tab is hidden, while the bottom sheet is dragged, and for the
  first 300 ms of a camera fly. A gap over 1 s (iOS suspending the page) is not slowness.
- Pixel ratio is `min(devicePixelRatio, 3)`, capped at 2.5 once the canvas would exceed
  about 4.5 Mpx.

On the graph container: `data-quality`, `data-quality-step`, `data-dpr`. Append `?perf=1`
for a live fps / tier / pixel-ratio read-out, and `?quality=high|medium|low` to force the
starting tier (adaptation still runs).

## 🔄 How an update reaches an installed phone

```mermaid
%%{init: {'theme':'base','themeVariables':{'primaryColor':'#2a2a2a','primaryTextColor':'#faf2d6','primaryBorderColor':'#f8c537','lineColor':'#bdae93','actorBkg':'#2a2a2a','actorBorder':'#f8c537','actorTextColor':'#faf2d6','signalColor':'#bdae93','signalTextColor':'#faf2d6','noteBkgColor':'#3a3320','noteTextColor':'#faf2d6'}}}%%
sequenceDiagram
  participant P as Open PWA page (build A)
  participant W as Service worker
  participant S as Cloudflare Pages (build B)
  Note over S: deploy: new sw.js bytes, new version.json,<br/>new /assets/*, data under ?v=B
  P->>P: returns to foreground (or load, online, every 30 min)
  P->>W: registration.update() (updateViaCache: none)
  P->>S: GET /version.json (cache: no-store)
  S-->>P: { id: B }  ≠ A
  W->>S: install: precache shell + assets (past the HTTP cache)
  W->>W: skipWaiting, then activate: delete every cache but ishara-B, clients.claim
  W-->>P: controllerchange
  P->>P: show "Updated — tap to reload" (once; dismiss holds for build B)
  P->>S: user taps: reload, navigation is network-first, gets build B
```

1. The page re-checks whenever it returns to the foreground (iOS keeps PWAs alive for
   days), on load, on reconnect, and every 30 min while visible, at most once per 10 s.
2. Two independent signals: the browser re-fetching `sw.js` (`updateViaCache: 'none'`), and
   `/version.json` compared with the `__BUILD_ID__` baked into the bundle.
3. A new worker installs, precaches the new shell, takes over (`skipWaiting` +
   `clients.claim`) and deletes every cache that is not its own.
4. Either signal raises the same notice. **Nothing reloads by itself.** The first install
   claiming a page is not an update and shows nothing.
5. Tapping reloads: navigations are network-first (3 s), so the new HTML and its new hashed
   assets arrive. Data requests now carry `?v=<new id>`, so no old cached JSON can answer.
6. A lazy chunk that 404s on an old page after a deploy (`vite:preloadError`) raises the same
   notice; the 3D view still falls back to 2D in the meantime.

The build id is `ISHARA_BUILD_ID`, else the CI commit sha, else the git short sha (with a
timestamp suffix when the tree is dirty, so two local builds off one commit never share a
cache). `public/_headers` makes `/`, `index.html`, `sw.js`, `manifest.webmanifest` and
`version.json` `no-cache, must-revalidate`; `/assets/*` stays immutable.

## 🚀 Try it

```bash
cd web
npm run lint
npm run test:quality          # 19 simulation tests of the quality controller
npm run build                 # writes dist/sw.js (id injected) and dist/version.json
npx vite preview --port 5202  # service worker only registers in a production build

# a different id means a different worker and cache name
ISHARA_BUILD_ID=build-b npm run build && grep -n "const BUILD_ID" dist/sw.js
```

On a phone, open the app once with `?perf=1` to read the tier and frame times on the real
GPU. The thresholds below were chosen, not measured on an iPhone.

## 🧪 Verified, and what was not

| Verified (headless Chrome, iPhone 15 Pro profile, software GL) | Not verified |
| --- | --- |
| 3D is the default in a fresh context; saved 2D wins; no WebGL gives 2D with the toggle disabled | Real iPhone / iOS Safari frame rates and the thresholds |
| Quality steps down 3 times under software rendering and stops at the floor | iOS-only behaviour: rubber-band, callout, focus-zoom, standalone status bar |
| Service worker over three builds a → b → c: no toast on first install, per-build cache, versioned data, offline reload, toast on deploy, no self-reload, old cache evicted, dismiss holds, newer deploy re-prompts, tap loads the new build | `_headers` on Cloudflare Pages (vite preview ignores it) |
| Page cannot scroll, app height equals the viewport, safe-area insets, 44 px targets, in-app and browser Back, no zero-padded surah numbers, Arabic shown | Google Fonts caching offline (fonts were not exercised) |

## ⚠️ Decisions worth a second look

- **"First drop bloom" is interpreted, not literal.** Tiers are `high` / `medium` / `low`
  with bloom *on* in the first two, so `high → medium` makes bloom cheaper (quarter-res blur
  on every layout, little or no MSAA; phones already blur at that size at `high`) and caps
  the pixel ratio at 2; bloom is removed at `medium → low` together with particles and the
  node budget.
- **"Very healthy" is median ≤ 17.5 ms (p90 ≤ 21), not < 14 ms.** A 60 Hz display cannot
  produce frames under 16.7 ms, so < 14 ms would never trigger a step up on most iPhones.
  The step-down threshold stays 24 ms.
- **Animate now defaults on** everywhere except `prefers-reduced-motion` and Save-Data.
  Otherwise phones would never show the drift or link particles the high tier pays for.
- **iOS Low Power Mode** caps `requestAnimationFrame` at 30 fps, which reads as slow and
  degrades quality. That also saves battery, but it is a behaviour to know about.
- **A saved 2D choice still wins.** If the owner ever toggled 2D on the phone, the new
  default will not apply until he taps 3D once.
- **`maximum-scale=1`** stops page pinch-zoom (an accessibility trade-off, commented in
  `index.html`); in-graph pinch replaces it.
- **Pre-existing bug fixed on the way:** the sheet's drag handle covered the top 6 px of
  the Back / Close buttons, so taps there hit the handle.

## 📱 Check it on a real iPhone: five steps

Everything above was verified in headless Chrome and WebKit on a software renderer. These five
steps are the part only a phone can answer. Deploy a build, then on the iPhone:

1. **Add to Home Screen.** In Safari open the site, Share, *Add to Home Screen*, keep the name
   *Ishara*. *Expect:* the app icon (`web/public/app-icon-180.png`, with the maskable variant for
   Android) not clipped or squashed, and a launch with no Safari bars. *Look for:* a white flash or a letterboxed splash, the status bar over the header (the
   header must clear the notch or Dynamic Island), the home-indicator strip empty under the sheet.
2. **Open it online, then offline.** Open the app from the icon and let the graph load; select a
   couple of words so their notes are fetched. Turn on Airplane Mode, force-quit the app, open it
   again. *Expect:* the shell opens, the graph you already loaded draws, the notes you opened open.
   Words you never opened online will not have their notes (the cache holds what was fetched, under
   this build's versioned URLs). Turn Airplane Mode off: it should carry on without a reload.
3. **Orbit, pinch, double-tap.** Put one finger anywhere on the graph and turn it: the point under
   the finger should stay under it, like a globe in the hand. Flick and let go: it should coast and
   settle (about a second), and a touch should stop it dead. Pinch: it zooms toward the middle and
   never turns. Two-finger drag: it moves across the screen. Double-tap on empty space: it glides back
   to the framed view. Tap a word: it selects, with a forgiving target (a finger-width off still
   works). *Look for:* hitches during any of these (note whether Low Power Mode is on: iOS then runs
   animation at 30 fps), the page itself ever zooming or scrolling, labels fuzzy or too small to read.
   To read the quality tier and frame times, open the site once in Safari with `?perf=1` added
   to the address; the read-out is an on-screen overlay.
4. **The sheet.** Select a word: only the title card shows at the bottom and the word sits in the
   middle of the graph above it. Tap the grip: half, then full. Drag it, and flick it. At half, drag
   the note up: the sheet should grow first and only then scroll. At full, scroll the verses (Arabic,
   English, Urdu), reach the very end, then drag down from the top of the note: the sheet should
   collapse. Tap empty graph: back to peek. *Look for:* the sheet lagging or snapping under the thumb,
   the note scrolling when it should have moved the sheet (or the reverse), the safe-area inset
   under the peek, the search field pushing the layout when the keyboard opens.
5. **The update path.** With the installed app already open or recently used, deploy a new build.
   Then bring the app back to the foreground (switch away and back, or reopen it). *Expect:* within
   a few seconds the **Updated — tap to reload** notice appears, nothing reloads by itself, and
   tapping it loads the new build (the graph data URL ends in the new `?v=`). *Look for:* no notice
   after a minute (iOS may hold a background web app for a while: force-quit and reopen once),
   or a notice that comes back after dismissing for the same build.

## ⚠️ What cannot be verified without a real iPhone

Stated plainly so nobody takes a green test run for more than it is:

- **Real GPU performance.** The adaptive-quality thresholds, the tier an iPhone starts on and how
  often it steps down were chosen and tested against a software renderer. WebGL on iOS Safari,
  ProMotion at 120 Hz and Low Power Mode at 30 fps were not measured.
- **How touch feels.** The arcball scale, inertia friction, pinch and double-tap thresholds, the
  sheet's momentum, settle time and rubber band are checked numerically with synthetic fingers.
  Whether they feel natural under a thumb is the owner's call, and the constants are named and
  commented so they are one-line changes.
- **Safari's touch-event behaviour.** The sheet takes a drag away from native scrolling by
  default-preventing the first `touchmove` (standard, but exercised in Chromium only). Playwright's
  WebKit cannot synthesise touch swipes: it covers the title-card drag, snaps, layout and console
  errors, not dragging the note itself.
- **iOS standalone behaviour.** Real safe-area values (notch, Dynamic Island, home indicator),
  status-bar styling, the on-screen keyboard resizing the page, long-press callouts, input focus
  zoom, and rubber-banding at the page edge. The safe-area insets are simulated with CSS
  variables.
- **Service workers on iOS.** Install and update timing, how long iOS keeps a background web app
  alive, and the offline path were verified in Chromium. `public/_headers` is a Cloudflare Pages
  file that `vite preview` ignores.
- **WebGL context loss under memory pressure.** The fall-back to the 2D view exists and is wired
  to the context-lost event; no iPhone has been run to the point of losing a context.
- **Add to Home Screen assets.** The maskable icon and manifest are valid files; how iOS crops
  and presents them (icon, splash colour) is only visible on the device.
- **Landscape and iPad.** Not exercised; the sheet and graph recompute on resize, but no
  landscape phone or iPad layout was inspected by eye.

