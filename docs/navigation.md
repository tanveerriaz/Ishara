# 🧭 Navigation (touch, mouse, trackpad)

> The 3D graph is meant to feel like an object held in the palm of your hand: put a finger
> (or the pointer) on it anywhere, and the point under it stays under it as you turn it.
> This page lists what every gesture does on every device, how a `wheel` event is told
> apart (mouse wheel, trackpad scroll or trackpad pinch), and what only real hardware can
> confirm.

- **One model for every input.** The scene is an arcball (a virtual trackball): quaternion
  maths only, so there is no gimbal lock, no flip at the poles and no roll drift
  (`web/src/graph3d/handControls.ts`).
- **The trackpad is a first-class device.** Two-finger scroll orbits, pinch zooms, shift +
  scroll pans. A MacBook user never needs a mouse button or a keyboard modifier to turn,
  zoom and re-centre.
- **The graph owns its gestures.** Over the canvas the page never zooms, scrolls, rubber-bands
  or swipes back. The note panel and the bottom sheet are outside that area and scroll normally.

## ✨ What each gesture does

| Gesture | iPhone / touch | Mouse | MacBook trackpad (Chrome, Firefox) | MacBook trackpad (Safari) |
| --- | --- | --- | --- | --- |
| Turn the scene | One finger, anywhere (also from a node) | Left-drag | Click-drag, or **two-finger scroll** | Click-drag, or **two-finger scroll** |
| Zoom toward the pivot | Pinch | Wheel: 12 % of the distance per notch | Pinch (reported as ctrl + wheel) | Pinch (reported as `gesture*` events) |
| Pan | Two-finger drag | Right-drag, middle-drag, shift + left-drag | Shift + two-finger scroll, or the mouse buttons | Shift + two-finger scroll |
| Fling | Release at speed: the spin coasts and decays | Same | Two-finger scroll coasts on **macOS's own momentum**; we add none on top | Same |
| Select a word | Tap (44 px hit area) | Click (24 px hit area) | Click | Click |
| Re-centre on the focused word | Double-tap | Double-click | Double-click | Double-click |
| Stop a spin | Touch the canvas | Click or wheel | Click, scroll or pinch | Click, scroll or pinch |

Details that make it feel right:

- **1:1 grab.** A drag across the whole pane turns the scene about 180–200°. A finger-width
  drag near the centre turns it about 0.2°/px.
- **Pinch never rotates**, and the pivot stays centred on screen while it zooms. Zoom is
  clamped (`min` and `max` distance) so a node can never pass through the camera.
- **Two fingers to one finger** re-baselines the arcball at the finger that is left, so the
  view never jumps.
- **A drag turns, never selects.** A press becomes a drag after 6 px (8 px for touch).
- **Idle drift** stops on the first touch, click or wheel and resumes after about 6 s. It is
  off with `prefers-reduced-motion`, and while the bottom sheet is being dragged.

## 🏗️ How a wheel event is classified

Browsers give no "this is a trackpad" flag, only the numbers in the event.
`web/src/graph3d/wheelKind.ts` is a pure function (state in, state out) that turns those
numbers into one of three verdicts and keeps it for the whole gesture:

```mermaid
%%{init: {'theme':'base','themeVariables':{'primaryColor':'#2a2a2a','primaryTextColor':'#faf2d6','primaryBorderColor':'#f8c537','lineColor':'#bdae93','secondaryColor':'#242424','tertiaryColor':'#191919','fontFamily':'DM Sans, system-ui, sans-serif'}}}%%
flowchart TD
  E["wheel event on the canvas<br/>preventDefault always"]:::in --> C{{"ctrlKey?"}}:::dec
  C -->|yes| P["pinch<br/>zoom = exp(deltaY · 0.01)"]:::zoom
  C -->|no| M{{"deltaMode lines/pages?"}}:::dec
  M -->|yes| W["mouse wheel<br/>12 % per notch"]:::zoom
  M -->|no| F{{"first event of the gesture"}}:::dec
  F -->|"fractional delta or deltaX ≠ 0"| T["trackpad scroll<br/>orbit (shift: pan)"]:::orbit
  F -->|"whole number, no deltaX, |deltaY| ≥ 50"| W
  F -->|"small whole number"| H{{"hint: last gesture, within 4 s"}}:::dec
  H -->|"mouse"| W
  H -->|"otherwise"| T
  T -. "second and later events: 2 gaps &lt; 24 ms = continuous cadence, locks trackpad" .-> T
  W -. "≥ 45 ms gap, whole number = wheel detents; 2 gaps &lt; 24 ms flips to trackpad" .-> T
  classDef in fill:#242424,stroke:#bdae93,color:#faf2d6
  classDef dec fill:#3a3320,stroke:#f8c537,color:#faf2d6
  classDef zoom fill:#1f3a2a,stroke:#6fcf97,color:#faf2d6
  classDef orbit fill:#22304a,stroke:#7aa7ff,color:#faf2d6
```

Rules that hold (and `npm run test:wheel` checks):

- A **gesture** is a run of events less than 250 ms apart. Silence of 250 ms ends it, so the
  next event is judged afresh. A trackpad swipe is **not re-labelled mid-stream**, so a
  1 px momentum tail stays "trackpad" and a swipe that opens with a big whole number is not
  taken for a mouse for long (two quick events fix it).
- **Hard evidence wins and locks the verdict:** `ctrlKey` (pinch), `deltaMode` lines or
  pages (a mouse), a fractional delta or a non-zero `deltaX` (a finger never moves perfectly
  straight).
- **Ambiguous openers cost little.** A small whole-number first event (a few pixels) turns the
  scene about a degree, or zooms a few per cent, and the next event settles it.
- A lone whole-number event followed by silence is a **wheel detent**: a trackpad never stops
  after one event. That seeds a "mouse" hint for the next few seconds.

### Trackpad scroll → orbit

Each pixel of scroll turns the scene by the angle one pixel of drag turns it at the centre
of the virtual ball (1 / ρ rad, about 0.2°/px on a laptop), so the two inputs agree.
The deltas are negated: macOS has already applied the user's "natural scrolling" choice to
them, and the scene should follow the fingers, like a drag, whichever way that is set.

- Events are **smoothed** into frames (40 ms time constant), so a 120 Hz event stream looks
  the same on a 60 Hz screen, and a single large event cannot whip the view (each one is capped
  at 240 px).
- **No double inertia.** macOS keeps sending a decaying tail of events after the fingers lift.
  While events keep arriving we add none of our own. If a stream stops dead while still fast
  (over 700 px/s in its last 90 ms), our decay takes over from that speed (the same friction as
  a touch fling); a stream that has died away ends where it is.
- **Shift + scroll pans** the pivot across the screen plane, 1 px per px.
- A pointer drag in progress owns the orientation, so scroll is ignored until it ends.

### Safari desktop

Safari reports a trackpad pinch as `gesturestart`, `gesturechange` and `gestureend` with a
cumulative `scale` instead of ctrl + wheel. Zoom is `goal = distance at gesturestart / scale`,
the same clamps apply, and the twist (`rotation`) is ignored because the graph has no roll.
Two guards avoid applying one pinch twice:

- A ctrl + wheel event that arrives while a Safari gesture is live (or within 150 ms of its
  end) is dropped.
- iOS Safari fires `gesture*` on top of the pointer events that already drive the
  two-finger pinch, so while a pointer pinch is running the gesture events are only
  default-prevented.

### Keeping the browser out of it

- A **non-passive** `wheel` listener on the canvas, and a catch-all one on the graph pane
  for the legend and hint on top of it, call `preventDefault()` for plain and ctrl + wheel
  and for every `gesture*` event: no page zoom, no swipe back or forward from horizontal
  scroll, no rubber-band.
- `overscroll-behavior: none` on `html`, `body`, the graph pane and the canvas;
  `touch-action: none` on the pane and canvas; `user-select: none` so a double-click does
  not select text.
- The note panel and the bottom sheet are not inside the graph pane: wheel events over them
  are **not** prevented and they scroll as usual.

### Tuning constants

All in `handControls.ts`, each one commented where it is defined:

| Constant | Value | Meaning |
| --- | --- | --- |
| `WHEEL_NOTCH` | 0.12 | Mouse wheel: distance change per 100 px (or 3-line) notch |
| `PINCH_GAIN` | 0.01 | Trackpad pinch: distance × exp(deltaY · gain) |
| `SCROLL_ROTATE_GAIN` | 1 | Two-finger scroll: angle per pixel relative to a drag. **First thing to adjust if it feels too fast or slow on a real trackpad.** |
| `FRICTION` | 0.945 / frame at 60 Hz | Spin decay, applied as `pow(FRICTION, dt · 60)` |
| `BALL_MIN_FRAC` / `BALL_MAX_FRAC` | 0.28 / 0.38 | Virtual ball size as a share of the short viewport side |

## 🧪 Testing

```bash
cd web
npm run test:wheel     # 14 unit tests of the classifier (pure, no browser)
npm run test:quality   # adaptive render quality
npx vite --port 5201 --strictPort &
node ~/ishara-3d-work/iph/nav-test.mjs        # touch + mouse suites (CDP touch, real pointer input)
node ~/ishara-3d-work/iph/trackpad-test.mjs   # synthetic wheel / gesture streams, Chromium + WebKit
```

Last run: `nav-test.mjs` 115 of 115 checks, `trackpad-test.mjs` 46 of 46 (Chromium, plus a WebKit smoke test),
`npm run test:wheel` 14 of 14.

The two browser suites live outside the repo, in `~/ishara-3d-work/iph/` (they drive the
Playwright install next to them) and use the `?debug=1` hook `window.__ishara3d`, which exposes camera
pose, node screen positions and the classifier verdict. They assert numbers, not
screenshots: the drag against an independent arcball formula within 0.5° at every step, the
spin's decay rate at 1×, 4× throttled and with the main thread stalled (frame-rate
independence), pinch clamps, tap versus drag thresholds, repeated passes through the poles,
and, for the trackpad, the response to a scroll stream against the drag mapping, the
smoothness of the frames, the 12 % notch, Safari gestures and `defaultPrevented`.

## 🧪 Trackpad check on a real MacBook

Chrome and Safari, with the app open on the 3D graph (`npm run dev`, or the deployed site).
Tick each one in both browsers:

1. **Two-finger swipe** on the graph turns it, the scene following your fingers. Swiping
   slowly gives fine control; a fast swipe carries on briefly (macOS momentum) and stops by
   itself, with no second spin afterwards.
2. **Pinch** zooms toward the centre, smoothly, and stops at both ends without a node
   touching the camera. The page itself must not zoom: the header and the side panel stay the
   same size.
3. **Shift + two-finger swipe** pans the graph.
4. **Click-drag** turns it; **double-click** on empty space re-centres; neither selects text.
5. **Swipe sideways** over the graph: the browser must not go back or forward a page.
6. **Scroll over the note panel**: it scrolls normally and the graph does not move.
7. **Natural scrolling off** (System Settings → Trackpad → Scroll & Zoom): the scene follows
   the fingers the other way round, like every page on that Mac. That is expected.
8. With a **mouse** attached: one wheel notch zooms by about an eighth of the distance, in
   both directions, and never rotates.

## ⚠️ What only real hardware can confirm

- **That the heuristics fit the hardware.** The classifier is verified on sequences shaped like
  what browsers emit (whole-number notches of ±100/120, fractional trackpad deltas at display
  rate, a decaying momentum tail, Firefox line mode), not on a real trackpad or wheel. In
  particular, some OS and browser combinations report a mouse notch as a small whole number
  (about ±4); those are read as a wheel only by their cadence and by the hint from the previous
  gesture. If a mouse wheel ever orbits instead of zooms, that is the case to report.
- **The feel of the gain.** 1 px of scroll = 1 px of drag is the specified mapping; whether it
  is comfortable for a trackpad swipe with macOS momentum added is a matter of hands.
  `SCROLL_ROTATE_GAIN` is the one knob.
- **Safari's real gesture stream.** The tests dispatch plain events carrying a `scale` property:
  Chromium has no `GestureEvent`, and Playwright's WebKit names one but cannot dispatch the
  objects it builds. So the `scale` semantics (cumulative, relative to `gesturestart`) come from the
  documentation, not from a recording of a real trackpad pinch in Safari.
- **Shift + scroll axes.** Some browsers swap the scroll axes when shift is held. The pan
  uses the deltas as delivered, so on those browsers a vertical swipe may pan horizontally.
- **iPhone.** See the on-device checklist in [iphone-pwa-3d.md](iphone-pwa-3d.md).
