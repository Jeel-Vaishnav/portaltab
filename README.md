# PortalTab — Cross-Window Physics Handoff

A zero-dependency Vanilla HTML5, CSS3, and JavaScript physics sandbox where a moving ball seamlessly travels between separate browser windows placed side-by-side (or stacked vertically) using the `BroadcastChannel` API.

**Live Demo:** [https://jeel-vaishnav.github.io/portaltab/](https://jeel-vaishnav.github.io/portaltab/)

---

## Screenshots

### Side-by-Side Portal Link (Vertical Offset Alignment)
Two real `index.html` instances communicating over `BroadcastChannel('portaltab-sync')`, with Window B positioned **38px lower** than Window A. Notice the glowing cyan beams along the exact overlapping edge segment, the aligned coordinate grid & standing waves, and single-ball ownership (`Window B` recognizes Window A's `hasBall: true` heartbeat and displays *"Ball is in another window"*).

![PortalTab side-by-side linked windows](./assets/portaltab-side-by-side.png)

### Solo Mode (Desktop 1280×720)
![PortalTab desktop view](./assets/portaltab-desktop.png)

### Compact Window Layout (640×720)
![PortalTab compact view](./assets/portaltab-compact.png)

---

## Project Structure

```text
portaltab/
├── index.html          # Semantic HTML5 markup & Canvas shell
├── styles.css          # Dark sci-fi glassmorphic Vanilla CSS3 & responsive layouts
├── app.js              # Delta-time physics, BroadcastChannel sync, portal math & renderer
├── assets/
│   ├── portaltab-side-by-side.png
│   ├── portaltab-desktop.png
│   └── portaltab-compact.png
└── README.md
```

---

## Setup & Running Locally

`BroadcastChannel` requires both windows to share the **same origin**, so serve the folder over HTTP (rather than opening via `file://`, where some browsers isolate origins):

```bash
# Option 1: Python
python -m http.server 8080

# Option 2: Node.js
npx serve .
```

1. Open `http://localhost:8080` (or the [live GitHub Pages URL](https://jeel-vaishnav.github.io/portaltab/)) in **Window A**.
2. Click **`+ Connect 2nd Window`** (or **`+ 2nd Window`** in the bottom dock), or manually open the same URL in a **second browser window** (**Window B**).
3. Drag both windows side-by-side so their vertical edges meet (up to `140px` tolerance handles OS window borders/shadows).
4. Wait for the shared edge to glow cyan (`Portal Linked`) and click-and-drag anywhere to flick the ball between windows!

---

## README Questions

### Question 01
> **What exact values are you sending over BroadcastChannel when the ball crosses over? If Window B is placed slightly lower than Window A on my screen, show me where you adjust the ball's y position so it lines up.**

When a ball crosses an active portal edge, [`sendBallHandoff()`](app.js#L477-L520) posts a `{ type: 'BALL_HANDOFF', payload }` message over the `'portaltab-sync'` `BroadcastChannel` containing these exact fields:

```js
const payload = {
  transferId,                       // Unique UUID per handoff (makeId('tx') using crypto.randomUUID)
  ballId: ball.id,                  // Persistent ball identifier across windows
  sourceId: WINDOW_ID,              // Sending window's UUID
  targetId: portal.peerId,          // Receiving peer window's UUID
  entryEdge: oppositeEdgeMap[exitEdge], // 'left' | 'right' | 'top' | 'bottom'
  globalX: myBounds.x + ball.x,     // Ball X in shared desktop screen space
  globalY: myBounds.y + ball.y,     // Ball Y in shared desktop screen space
  vx: ball.vx,                      // Horizontal velocity (px/s)
  vy: ball.vy,                      // Vertical velocity (px/s)
  radius: ball.radius,              // Ball radius (px)
  hue: ball.hue                     // Ball color hue
};
```

#### Where the ball's `y` position is adjusted when Window B is lower than Window A

1. **Compute each window's viewport origin in desktop space — [`getWindowBounds()`](app.js#L155-L168):**
   Accounts for browser top chrome (tabs/address bar) via `outerHeight - innerHeight` and symmetric side borders via `(outerWidth - innerWidth) / 2`:

   ```js
   function getWindowBounds(id = WINDOW_ID) {
     const chromeOffsetY = Math.max(0, window.outerHeight - window.innerHeight);
     const chromeOffsetX = Math.max(0, Math.round((window.outerWidth - window.innerWidth) / 2));
     return {
       id,
       shortId: id.slice(0, 4).toUpperCase(),
       x: window.screenX + chromeOffsetX,
       y: window.screenY + chromeOffsetY,
       width: window.innerWidth,
       height: window.innerHeight,
       hasBall: balls.length > 0,
       timestamp: Date.now()
     };
   }
   ```

2. **Convert local → shared desktop coordinates on send — [`sendBallHandoff()`](app.js#L477-L500):**

   ```js
   globalX: myBounds.x + ball.x,
   globalY: myBounds.y + ball.y,
   ```

3. **Convert shared desktop → Window B local coordinates on receive — [`handleBallHandoff()`](app.js#L526-L558):**

   ```js
   const myBounds = getWindowBounds(WINDOW_ID);
   const r = payload.radius || BALL_RADIUS;

   let localX = payload.globalX - myBounds.x;
   let localY = payload.globalY - myBounds.y;

   if (payload.entryEdge === 'left') {
     localX = r * 0.35;
     localY = Math.max(r, Math.min(viewHeight - r, localY));
   }
   ```

**Concrete example:** Suppose Window A's viewport starts at desktop `y = 30`, and the ball crosses its right edge at local `ball.y = 300`. `sendBallHandoff()` sends `globalY = 30 + 300 = 330`. If Window B is placed **38px lower** (`myBounds.y = 68`), `handleBallHandoff()` computes:

```text
localY = 330 - 68 = 262
```

So the ball appears at `localY = 262` inside Window B — the exact same physical row (`68 + 262 = 330`) on the monitor! The same offset math is used inside [`recomputePortals()`](app.js#L313-L407) to draw glowing portal beams strictly along the overlapping edge segment (`vOverlapTop - myTop` to `vOverlapBottom - myTop`).

---

### Question 02
> **Walk me through the exact frame where the ball hits the portal edge. How do you stop the first window from sending multiple handoff messages and spawning duplicate balls?**

Trace a ball traveling right (`b.vx > 0`) inside Window A while `activePortals.right` is linked to Window B inside [`updatePhysics(dt)`](app.js#L646-L790):

1. **Before the center exits (`viewWidth - b.radius <= b.x < viewWidth`):**
   - `canPortal` checks three conditions: `b.handoffCooldown <= 0`, `b.vx > 0` (moving *outward*), and [`isInsidePortalRange(b.y, b.radius, activePortals.right)`](app.js#L638-L641).
   - Because `canPortal` is `true`, the ball skips the wall-bounce branch and smoothly slides across the glowing edge instead of bouncing back.
2. **The exact handoff frame (`b.x >= viewWidth`):**
   - Window A calls `transferred = sendBallHandoff(b, 'right', activePortals.right)`, which mints a unique `transferId` via `makeId('tx')` (`crypto.randomUUID()`), posts `BALL_HANDOFF` once, spawns exit particles/ripple, and returns `true`.
   - Every remaining edge check (`left`, `bottom`, `top`) in the same frame is guarded by `if (!transferred && ...)`, so a ball hitting a corner cannot trigger two handoffs in one tick.
   - At the end of that loop iteration ([`app.js:764`](app.js#L764-L766)):
     ```js
     if (!transferred) {
       survivingBalls.push(b);
     }
     ```
     Removing the ball from `balls` in the **exact same frame** guarantees Window A never evaluates or re-sends that ball on the next `requestAnimationFrame` tick.
3. **Receiver-side deduplication & bounce-back protection — [`handleBallHandoff()`](app.js#L526-L575):**
   - **Target check:** Drops messages where `payload.targetId !== WINDOW_ID`.
   - **Idempotency `Set` ([`app.js:530`](app.js#L530-L537)):** Checks `if (processedTransfers.has(payload.transferId)) return;`, then records `transferId` for 4 seconds so even a duplicate message can never spawn a second ball.
   - **Entry cooldown ([`app.js:570`](app.js#L570)):** Sets `incomingBall.handoffCooldown = 0.08` (80ms) and places the ball at `r * 0.35` inside the entry seam so it cannot immediately re-trigger the entry edge back toward Window A.

---

## Key Features & Bonus Stories

- **Zero dependencies:** Pure Vanilla HTML5, CSS3, and ES6+ JavaScript.
- **Desktop-synced background visuals:** Screen-anchored grid, interactive electromagnetic/gravitational vector field bending toward balls, wave superposition curves, and Lissajous harmonic resonator.
- **Heartbeat & disconnect handling:** Broadcasts window bounds every `200ms`; [`pruneStalePeers()`](app.js#L285-L307) removes silent peers after `PEER_TIMEOUT_MS = 1500` (1.5s) and reverts portals to solid walls. Closing a tab cleanly sends `PEER_GOODBYE` and tears down timers, `requestAnimationFrame`, and the `BroadcastChannel` inside the [`beforeunload`](app.js#L1421-L1439) handler.
- **Bonus features included:** Optional Gravity mode, Physics Settings sliders (restitution, gravity strength, ball radius), vertical `TOP`/`BOTTOM` portals, and `3+` connected window support.

## Checklist (`USER_STORIES.CHK`)

- [x] Open the same URL in 2 browser windows and automatically discover the peer window via `BroadcastChannel`.
- [x] Render a smoothly animated ball with delta-time-based velocity using `requestAnimationFrame`.
- [x] Allow users to click-and-flick (or launch) the ball with custom direction and speed.
- [x] Accurately map local viewport coordinates to shared desktop coordinates, accounting for window chrome offsets.
- [x] Seamlessly transfer the ball horizontally between Left and Right windows when placed side-by-side, preserving velocity and vertical alignment.
- [x] Highlight the active portal edge visually so users can see which side is connected.
- [x] Implement a peer heartbeat mechanism so closing one window reverts the portal edge to a solid wall within 2 seconds (`1.5s` timeout + `PEER_GOODBYE`).
- [x] Include a "Reset / Spawn Ball" button in case the windows are separated.
- [x] *(Optional)* Support vertical (top/bottom) handoff and 3+ connected windows.
- [x] Ensure zero console errors and clean teardown on `beforeunload`.
- [x] Document setup instructions, include screenshots in `README.md`, and deploy live site via GitHub Pages.
