(() => {
  'use strict';

  /* ========================================================================
     1. CONFIGURATION & CONSTANTS
     ======================================================================== */
  const CHANNEL_NAME = 'portaltab-sync';
  const HEARTBEAT_INTERVAL_MS = 200;     // Broadcast window bounds every 200ms
  const PEER_TIMEOUT_MS = 1500;          // 1.5s timeout -> reverts portal to solid wall
  const EDGE_ALIGN_TOLERANCE_PX = 140;   // Accounts for OS window borders/shadows/small gaps
  let BALL_RADIUS = 20;
  let WALL_RESTITUTION = 0.96;           // Crisp bounce off solid walls
  const AIR_DRAG = 0.9985;               // Subtle damping per 60fps step
  let GRAVITY_ACCEL = 920;               // px/s^2 when gravity mode is enabled
  const MAX_LAUNCH_SPEED = 1650;         // Max flick launch velocity (px/s)
  const FLICK_POWER_SCALE = 5.2;         // Drag distance to velocity multiplier
  const MAX_DT = 0.05;                   // Clamp delta-time to 50ms to prevent tunneling

  /* ========================================================================
     2. UNIQUE WINDOW IDENTITY & BROADCAST CHANNEL
     ======================================================================== */
  const WINDOW_ID = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? crypto.randomUUID()
    : `win-${Math.random().toString(36).slice(2, 10)}`;
  const SHORT_ID = WINDOW_ID.slice(0, 4).toUpperCase();

  let channel = null;
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
  } catch (err) {
    console.error('BroadcastChannel is not supported in this environment:', err);
  }

  /* ========================================================================
     3. DOM REFERENCES
     ======================================================================== */
  const canvas = document.getElementById('physicsCanvas');
  const ctx = canvas.getContext('2d');

  const windowIdBadge = document.getElementById('windowIdBadge');
  const statusPill = document.getElementById('statusPill');
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');

  const metricPos = document.getElementById('metricPos');
  const metricSize = document.getElementById('metricSize');
  const metricPeers = document.getElementById('metricPeers');
  const metricPortal = document.getElementById('metricPortal');
  const compactPos = document.getElementById('compactPos');
  const compactPeers = document.getElementById('compactPeers');
  const compactPortal = document.getElementById('compactPortal');
  const topGravityPill = document.getElementById('topGravityPill');

  const glowLeft = document.getElementById('glowLeft');
  const glowRight = document.getElementById('glowRight');
  const glowTop = document.getElementById('glowTop');
  const glowBottom = document.getElementById('glowBottom');

  const resetBallBtn = document.getElementById('resetBallBtn');
  const openPeerBtn = document.getElementById('openPeerBtn');
  const topConnectPeerBtn = document.getElementById('topConnectPeerBtn');
  const gravityToggleBtn = document.getElementById('gravityToggleBtn');
  const gravityBtnLabel = document.getElementById('gravityBtnLabel');
  const physicsSettingsBtn = document.getElementById('physicsSettingsBtn');
  const topSettingsBtn = document.getElementById('topSettingsBtn');
  const fullscreenBtn = document.getElementById('fullscreenBtn');
  const guideToggleBtn = document.getElementById('guideToggleBtn');

  const howCard = document.getElementById('howCard');
  const howCardToggle = document.getElementById('howCardToggle');
  const settingsPopover = document.getElementById('settingsPopover');
  const closeSettingsBtn = document.getElementById('closeSettingsBtn');
  const sliderBounce = document.getElementById('sliderBounce');
  const sliderGravity = document.getElementById('sliderGravity');
  const sliderRadius = document.getElementById('sliderRadius');
  const valBounce = document.getElementById('valBounce');
  const valGravity = document.getElementById('valGravity');
  const valRadius = document.getElementById('valRadius');
  const toastEl = document.getElementById('toast');

  windowIdBadge.textContent = `ID: #${SHORT_ID}`;

  /* ========================================================================
     4. APPLICATION & PHYSICS STATE
     ======================================================================== */
  let viewWidth = window.innerWidth;
  let viewHeight = window.innerHeight;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  let lastScreenX = window.screenX;
  let lastScreenY = window.screenY;

  let balls = [];
  const particles = [];
  const portalPulses = [];

  // Active peer windows indexed by peerId
  const peers = new Map();

  // Active portal edges computed from aligned peers
  let activePortals = {
    left: null,
    right: null,
    top: null,
    bottom: null
  };

  // Deduplication set for incoming ball handoff transfer IDs
  const processedTransfers = new Set();
  const transferTimers = new Set();

  // Physics options
  let gravityEnabled = false;

  // Pointer drag / click-and-flick state
  const dragState = {
    active: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    currentX: 0,
    currentY: 0,
    targetBallId: null,
    savedVx: 0,
    savedVy: 0
  };

  // Animation loop & timer handles for clean teardown
  let rafId = null;
  let heartbeatTimer = null;
  let initialSpawnTimer = null;
  let toastTimer = null;
  let lastFrameTime = performance.now();

  /* ========================================================================
     5. UTILITY HELPERS & DESKTOP COORDINATE MAPPING
     ======================================================================== */

  /**
   * Generates a unique ID with a fallback for non-HTTPS contexts where
   * crypto.randomUUID may be unavailable.
   */
  function makeId(prefix = 'id') {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /**
   * Computes this window's viewport bounding box in shared desktop coordinates.
   * Accounts for browser top chrome (tabs, address bar) via outerHeight - innerHeight
   * and symmetric side window borders via (outerWidth - innerWidth) / 2.
   */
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

  /**
   * Displays a non-blocking toast message.
   */
  function showToast(message, durationMs = 2600) {
    toastEl.textContent = message;
    toastEl.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('visible');
    }, durationMs);
  }

  /**
   * Creates a new ball object at local viewport coordinates.
   */
  function createBall({
    id = makeId('ball'),
    x = viewWidth * 0.5,
    y = viewHeight * 0.5,
    vx = 380,
    vy = 190,
    radius = BALL_RADIUS,
    hue = 192
  } = {}) {
    return {
      id,
      x,
      y,
      vx,
      vy,
      radius,
      hue,
      trail: [],
      handoffCooldown: 0
    };
  }

  /**
   * Spawns or resets a single ball in the center of this window with a gentle velocity.
   */
  function resetOrSpawnBall() {
    const angle = (Math.random() * 0.7 - 0.35); // Favor horizontal motion for easy portal testing
    const direction = activePortals.left && !activePortals.right ? -1 : 1;
    const speed = 460;
    const ball = createBall({
      x: viewWidth * 0.5,
      y: viewHeight * 0.5,
      vx: Math.cos(angle) * speed * direction,
      vy: Math.sin(angle) * speed,
      hue: 192
    });
    balls = [ball];
    spawnParticles(ball.x, ball.y, '#22d3ee', 16, 180);
    broadcastHeartbeat();
  }

  /**
   * Spawns glowing spark particles for bounces and portal transitions.
   */
  function spawnParticles(x, y, color, count = 14, maxSpeed = 240) {
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = 40 + Math.random() * maxSpeed;
      particles.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        radius: 1.5 + Math.random() * 2.5,
        alpha: 1,
        decay: 1.6 + Math.random() * 1.4,
        color
      });
    }
  }

  /**
   * Spawns a portal entry/exit shockwave ripple along the crossed edge.
   */
  function spawnPortalPulse(x, y, color = '#22d3ee') {
    portalPulses.push({
      x,
      y,
      radius: 8,
      maxRadius: 72,
      alpha: 0.95,
      color
    });
  }

  /* ========================================================================
     6. PEER DISCOVERY, PORTAL ALIGNMENT & HEARTBEAT CLEANUP
     ======================================================================== */

  /**
   * Broadcasts this window's desktop bounding box to all peers.
   */
  function broadcastHeartbeat() {
    if (!channel) return;
    const bounds = getWindowBounds(WINDOW_ID);
    try {
      channel.postMessage({
        type: 'HEARTBEAT',
        payload: bounds
      });
    } catch (err) {
      // Ignore postMessage errors if channel is closing
    }
    updateMetricsHUD(bounds);
  }

  /**
   * Removes peers that have not sent a heartbeat within PEER_TIMEOUT_MS (1.5s).
   * Recomputes active portal edges so disconnected edges revert to solid walls.
   */
  function pruneStalePeers() {
    const now = Date.now();
    let removedAny = false;
    let lostBallPeer = false;

    for (const [peerId, peer] of peers.entries()) {
      if (now - peer.timestamp > PEER_TIMEOUT_MS) {
        if (peer.hasBall) lostBallPeer = true;
        peers.delete(peerId);
        removedAny = true;
      }
    }

    recomputePortals();

    if (removedAny) {
      showToast(
        lostBallPeer && balls.length === 0
          ? 'Peer timed out — portal closed. Click Reset / Spawn Ball.'
          : 'Peer timed out — portal reverted to solid wall'
      );
    }
  }

  /**
   * Compares this window's desktop bounds against all active peers to detect
   * aligned horizontal (Left/Right) and vertical (Top/Bottom) portal edges.
   */
  function recomputePortals() {
    const me = getWindowBounds(WINDOW_ID);
    const myLeft = me.x;
    const myRight = me.x + me.width;
    const myTop = me.y;
    const myBottom = me.y + me.height;

    const nextPortals = {
      left: null,
      right: null,
      top: null,
      bottom: null
    };

    const bestGap = {
      left: Infinity,
      right: Infinity,
      top: Infinity,
      bottom: Infinity
    };

    for (const peer of peers.values()) {
      const pLeft = peer.x;
      const pRight = peer.x + peer.width;
      const pTop = peer.y;
      const pBottom = peer.y + peer.height;

      // --- Horizontal Alignment (Left / Right Side-by-Side) ---
      const vOverlapTop = Math.max(myTop, pTop);
      const vOverlapBottom = Math.min(myBottom, pBottom);
      const vOverlapLen = vOverlapBottom - vOverlapTop;

      if (vOverlapLen >= BALL_RADIUS * 2.2) {
        // Peer is to our RIGHT
        const rightGap = Math.abs(pLeft - myRight);
        if (rightGap <= EDGE_ALIGN_TOLERANCE_PX && pLeft >= myLeft + me.width * 0.45 && rightGap < bestGap.right) {
          bestGap.right = rightGap;
          nextPortals.right = {
            peerId: peer.id,
            peerShortId: peer.shortId,
            localStart: vOverlapTop - myTop,
            localEnd: vOverlapBottom - myTop,
            globalStart: vOverlapTop,
            globalEnd: vOverlapBottom
          };
        }

        // Peer is to our LEFT
        const leftGap = Math.abs(myLeft - pRight);
        if (leftGap <= EDGE_ALIGN_TOLERANCE_PX && pRight <= myLeft + me.width * 0.55 && leftGap < bestGap.left) {
          bestGap.left = leftGap;
          nextPortals.left = {
            peerId: peer.id,
            peerShortId: peer.shortId,
            localStart: vOverlapTop - myTop,
            localEnd: vOverlapBottom - myTop,
            globalStart: vOverlapTop,
            globalEnd: vOverlapBottom
          };
        }
      }

      // --- Vertical Alignment (Top / Bottom Bonus Support) ---
      const hOverlapLeft = Math.max(myLeft, pLeft);
      const hOverlapRight = Math.min(myRight, pRight);
      const hOverlapLen = hOverlapRight - hOverlapLeft;

      if (hOverlapLen >= BALL_RADIUS * 2.2) {
        // Peer is BELOW us
        const bottomGap = Math.abs(pTop - myBottom);
        if (bottomGap <= EDGE_ALIGN_TOLERANCE_PX && pTop >= myTop + me.height * 0.45 && bottomGap < bestGap.bottom) {
          bestGap.bottom = bottomGap;
          nextPortals.bottom = {
            peerId: peer.id,
            peerShortId: peer.shortId,
            localStart: hOverlapLeft - myLeft,
            localEnd: hOverlapRight - myLeft,
            globalStart: hOverlapLeft,
            globalEnd: hOverlapRight
          };
        }

        // Peer is ABOVE us
        const topGap = Math.abs(myTop - pBottom);
        if (topGap <= EDGE_ALIGN_TOLERANCE_PX && pBottom <= myTop + me.height * 0.55 && topGap < bestGap.top) {
          bestGap.top = topGap;
          nextPortals.top = {
            peerId: peer.id,
            peerShortId: peer.shortId,
            localStart: hOverlapLeft - myLeft,
            localEnd: hOverlapRight - myLeft,
            globalStart: hOverlapLeft,
            globalEnd: hOverlapRight
          };
        }
      }
    }

    activePortals = nextPortals;
    updateConnectionHUD();
  }

  /**
   * Updates the HUD status indicator, portal labels, and CSS ambient edge glows.
   */
  function updateConnectionHUD() {
    const peerCount = peers.size;
    const peerCountStr = String(peerCount);
    metricPeers.textContent = peerCountStr;
    compactPeers.textContent = peerCountStr;

    const linkedEdges = [];
    if (activePortals.left) linkedEdges.push('LEFT');
    if (activePortals.right) linkedEdges.push('RIGHT');
    if (activePortals.top) linkedEdges.push('TOP');
    if (activePortals.bottom) linkedEdges.push('BOTTOM');

    glowLeft.classList.toggle('active', Boolean(activePortals.left));
    glowRight.classList.toggle('active', Boolean(activePortals.right));
    glowTop.classList.toggle('active', Boolean(activePortals.top));
    glowBottom.classList.toggle('active', Boolean(activePortals.bottom));

    if (linkedEdges.length > 0) {
      const edgeStr = linkedEdges.join('/');
      statusDot.className = 'status-dot linked';
      statusPill.className = 'topbar-status-pill linked';
      statusText.textContent = `Portal Linked (${linkedEdges.join(' + ')})`;
      metricPortal.textContent = edgeStr;
      compactPortal.textContent = edgeStr;
    } else if (peerCount > 0) {
      statusDot.className = 'status-dot connected';
      statusPill.className = 'topbar-status-pill connected';
      statusText.textContent = `${peerCount} Peer Found — Align Side-by-Side`;
      metricPortal.textContent = 'UNALIGNED';
      compactPortal.textContent = 'UNALIGNED';
    } else {
      statusDot.className = 'status-dot';
      statusPill.className = 'topbar-status-pill';
      statusText.textContent = 'Solo Mode — Ready for 2nd Window';
      metricPortal.textContent = 'NONE';
      compactPortal.textContent = 'NONE';
    }
  }

  /**
   * Updates desktop position and viewport dimension readouts in the HUD.
   */
  function updateMetricsHUD(bounds) {
    const posStr = `${Math.round(bounds.x)}, ${Math.round(bounds.y)}`;
    const sizeStr = `${Math.round(bounds.width)}×${Math.round(bounds.height)}`;
    metricPos.textContent = posStr;
    metricSize.textContent = sizeStr;
    compactPos.textContent = posStr;
  }

  /* ========================================================================
     7. CROSS-WINDOW BALL HANDOFF (SEND & RECEIVE)
     ======================================================================== */

  /**
   * Sends a ball across an active portal edge to the target peer window.
   * Translates the ball's local viewport coordinate into shared desktop space
   * so vertical (or horizontal) alignment is preserved even if windows are offset.
   */
  function sendBallHandoff(ball, exitEdge, portal) {
    if (!channel || !portal) return false;

    const myBounds = getWindowBounds(WINDOW_ID);
    const oppositeEdgeMap = {
      right: 'left',
      left: 'right',
      bottom: 'top',
      top: 'bottom'
    };

    const transferId = makeId('tx');

    const payload = {
      transferId,
      ballId: ball.id,
      sourceId: WINDOW_ID,
      targetId: portal.peerId,
      entryEdge: oppositeEdgeMap[exitEdge],
      globalX: myBounds.x + ball.x,
      globalY: myBounds.y + ball.y,
      vx: ball.vx,
      vy: ball.vy,
      radius: ball.radius,
      hue: ball.hue
    };

    try {
      channel.postMessage({
        type: 'BALL_HANDOFF',
        payload
      });
    } catch (err) {
      console.error('Failed to send BALL_HANDOFF:', err);
      return false;
    }

    // Visual exit effect at the portal boundary
    const pulseColor = (exitEdge === 'left' || exitEdge === 'right') ? '#22d3ee' : '#a855f7';
    spawnPortalPulse(ball.x, ball.y, pulseColor);
    spawnParticles(ball.x, ball.y, pulseColor, 18, 220);

    return true;
  }

  /**
   * Receives a ball handoff targeted at this window, converts shared desktop
   * coordinates back into local viewport coordinates, and injects the ball.
   */
  function handleBallHandoff(payload) {
    if (!payload || payload.targetId !== WINDOW_ID) return;

    // Idempotency guard: never process the same transferId twice
    if (processedTransfers.has(payload.transferId)) return;
    processedTransfers.add(payload.transferId);
    const cleanupTimer = setTimeout(() => {
      processedTransfers.delete(payload.transferId);
      transferTimers.delete(cleanupTimer);
    }, 4000);
    transferTimers.add(cleanupTimer);

    const myBounds = getWindowBounds(WINDOW_ID);
    const r = payload.radius || BALL_RADIUS;

    let localX = payload.globalX - myBounds.x;
    let localY = payload.globalY - myBounds.y;

    // Snap the crossing axis to the entry seam and clamp the perpendicular axis safely
    if (payload.entryEdge === 'left') {
      localX = r * 0.35;
      localY = Math.max(r, Math.min(viewHeight - r, localY));
    } else if (payload.entryEdge === 'right') {
      localX = viewWidth - r * 0.35;
      localY = Math.max(r, Math.min(viewHeight - r, localY));
    } else if (payload.entryEdge === 'top') {
      localY = r * 0.35;
      localX = Math.max(r, Math.min(viewWidth - r, localX));
    } else if (payload.entryEdge === 'bottom') {
      localY = viewHeight - r * 0.35;
      localX = Math.max(r, Math.min(viewWidth - r, localX));
    }

    const incomingBall = createBall({
      id: payload.ballId,
      x: localX,
      y: localY,
      vx: payload.vx,
      vy: payload.vy,
      radius: r,
      hue: payload.hue || 192
    });

    // Short cooldown prevents immediate re-triggering on the entry edge
    incomingBall.handoffCooldown = 0.08;

    balls.push(incomingBall);

    const pulseColor = (payload.entryEdge === 'left' || payload.entryEdge === 'right') ? '#22d3ee' : '#a855f7';
    spawnPortalPulse(localX, localY, pulseColor);
    spawnParticles(localX, localY, pulseColor, 18, 220);
  }

  /* ========================================================================
     8. BROADCAST CHANNEL MESSAGE ROUTER
     ======================================================================== */
  if (channel) {
    channel.onmessage = (event) => {
      const msg = event.data;
      if (!msg || !msg.type) return;

      switch (msg.type) {
        case 'HEARTBEAT': {
          const peerBounds = msg.payload;
          if (!peerBounds || peerBounds.id === WINDOW_ID) return;

          const isNewPeer = !peers.has(peerBounds.id);
          peers.set(peerBounds.id, {
            ...peerBounds,
            timestamp: Date.now()
          });

          recomputePortals();

          // Immediately reply when discovering a brand-new peer for instant handshake
          if (isNewPeer) {
            broadcastHeartbeat();
            showToast(`Discovered peer #${peerBounds.shortId}`);
          }
          break;
        }

        case 'BALL_HANDOFF': {
          handleBallHandoff(msg.payload);
          break;
        }

        case 'PEER_GOODBYE': {
          const departingId = msg.payload && msg.payload.id;
          if (departingId && peers.has(departingId)) {
            const departingPeer = peers.get(departingId);
            peers.delete(departingId);
            recomputePortals();
            showToast(
              departingPeer.hasBall && balls.length === 0
                ? 'Peer closed — click Reset / Spawn Ball to continue'
                : 'Peer closed — edge restored to solid wall'
            );
          }
          break;
        }
      }
    };
  }

  /* ========================================================================
     9. PHYSICS SIMULATION LOOP (FRAME-RATE-INDEPENDENT DELTA TIME)
     ======================================================================== */

  /**
   * Checks whether a given coordinate lies inside an active portal's overlap range.
   */
  function isInsidePortalRange(coord, radius, portal) {
    if (!portal) return false;
    return (coord + radius * 0.4 >= portal.localStart) && (coord - radius * 0.4 <= portal.localEnd);
  }

  /**
   * Advances all balls, particles, and portal ripples by delta-time dt (seconds).
   */
  function updatePhysics(dt) {
    // Detect window moves between heartbeats so portal alignment stays silky-smooth
    if (window.screenX !== lastScreenX || window.screenY !== lastScreenY) {
      lastScreenX = window.screenX;
      lastScreenY = window.screenY;
      broadcastHeartbeat();
      recomputePortals();
    }

    const dragFactor = Math.pow(AIR_DRAG, dt * 60);
    const survivingBalls = [];

    for (let i = 0; i < balls.length; i++) {
      const b = balls[i];

      // Hold the grabbed ball steady while the user aims their click-and-flick shot
      if (dragState.active && b.id === dragState.targetBallId) {
        survivingBalls.push(b);
        continue;
      }

      // Decrease post-entry handoff cooldown
      if (b.handoffCooldown > 0) {
        b.handoffCooldown = Math.max(0, b.handoffCooldown - dt);
      }

      // Apply optional gravity & subtle air damping
      if (gravityEnabled) {
        b.vy += GRAVITY_ACCEL * dt;
      }
      b.vx *= dragFactor;
      b.vy *= dragFactor;

      // Integrate position
      b.x += b.vx * dt;
      b.y += b.vy * dt;

      // Record motion trail
      b.trail.push({ x: b.x, y: b.y });
      if (b.trail.length > 18) {
        b.trail.shift();
      }

      let transferred = false;

      // --- RIGHT EDGE CHECK ---
      if (b.x + b.radius >= viewWidth) {
        const canPortal = b.handoffCooldown <= 0
          && b.vx > 0
          && isInsidePortalRange(b.y, b.radius, activePortals.right);

        if (canPortal) {
          // Trigger handoff once the ball center crosses the right edge
          if (b.x >= viewWidth) {
            transferred = sendBallHandoff(b, 'right', activePortals.right);
          }
        } else {
          b.x = viewWidth - b.radius;
          b.vx = -Math.abs(b.vx) * WALL_RESTITUTION;
          spawnParticles(viewWidth, b.y, '#64748b', 6, 120);
        }
      }

      // --- LEFT EDGE CHECK ---
      if (!transferred && b.x - b.radius <= 0) {
        const canPortal = b.handoffCooldown <= 0
          && b.vx < 0
          && isInsidePortalRange(b.y, b.radius, activePortals.left);

        if (canPortal) {
          if (b.x <= 0) {
            transferred = sendBallHandoff(b, 'left', activePortals.left);
          }
        } else {
          b.x = b.radius;
          b.vx = Math.abs(b.vx) * WALL_RESTITUTION;
          spawnParticles(0, b.y, '#64748b', 6, 120);
        }
      }

      // --- BOTTOM EDGE CHECK ---
      if (!transferred && b.y + b.radius >= viewHeight) {
        const canPortal = b.handoffCooldown <= 0
          && b.vy > 0
          && isInsidePortalRange(b.x, b.radius, activePortals.bottom);

        if (canPortal) {
          if (b.y >= viewHeight) {
            transferred = sendBallHandoff(b, 'bottom', activePortals.bottom);
          }
        } else {
          b.y = viewHeight - b.radius;
          b.vy = -Math.abs(b.vy) * WALL_RESTITUTION;
          // Stop micro-bouncing when resting in gravity mode
          if (gravityEnabled && Math.abs(b.vy) < 35) b.vy = 0;
          spawnParticles(b.x, viewHeight, '#64748b', 6, 120);
        }
      }

      // --- TOP EDGE CHECK ---
      if (!transferred && b.y - b.radius <= 0) {
        const canPortal = b.handoffCooldown <= 0
          && b.vy < 0
          && isInsidePortalRange(b.x, b.radius, activePortals.top);

        if (canPortal) {
          if (b.y <= 0) {
            transferred = sendBallHandoff(b, 'top', activePortals.top);
          }
        } else {
          b.y = b.radius;
          b.vy = Math.abs(b.vy) * WALL_RESTITUTION;
          spawnParticles(b.x, 0, '#64748b', 6, 120);
        }
      }

      // Only keep balls that were NOT handed off to a peer.
      // Removing the ball in the exact frame of handoff prevents duplicate sends!
      if (!transferred) {
        survivingBalls.push(b);
      }
    }

    balls = survivingBalls;

    // Update particles
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 0.96;
      p.vy *= 0.96;
      p.alpha -= p.decay * dt;
      if (p.alpha <= 0) {
        particles.splice(i, 1);
      }
    }

    // Update portal shockwave pulses
    for (let i = portalPulses.length - 1; i >= 0; i--) {
      const pulse = portalPulses[i];
      pulse.radius += 210 * dt;
      pulse.alpha -= 2.4 * dt;
      if (pulse.alpha <= 0 || pulse.radius >= pulse.maxRadius) {
        portalPulses.splice(i, 1);
      }
    }
  }

  /* ========================================================================
     10. CANVAS RENDERER
     ======================================================================== */

  function drawBackgroundGrid(me) {
    ctx.fillStyle = '#090d16';
    ctx.fillRect(0, 0, viewWidth, viewHeight);

    // Coordinate grid anchored to desktop screen coordinates so lines align across windows
    const gridSpacing = 44;
    const offsetX = ((-me.x % gridSpacing) + gridSpacing) % gridSpacing;
    const offsetY = ((-me.y % gridSpacing) + gridSpacing) % gridSpacing;

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.055)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = offsetX; x < viewWidth; x += gridSpacing) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, viewHeight);
    }
    for (let y = offsetY; y < viewHeight; y += gridSpacing) {
      ctx.moveTo(0, y);
      ctx.lineTo(viewWidth, y);
    }
    ctx.stroke();

    // Soft radial vignette for depth
    const vig = ctx.createRadialGradient(
      viewWidth * 0.5, viewHeight * 0.55, viewWidth * 0.12,
      viewWidth * 0.5, viewHeight * 0.55, Math.max(viewWidth, viewHeight) * 0.72
    );
    vig.addColorStop(0, 'rgba(34, 211, 238, 0.035)');
    vig.addColorStop(1, 'rgba(4, 7, 14, 0.45)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, viewWidth, viewHeight);
  }

  /**
   * Renders a live physics-inspired background synchronized to desktop coordinates:
   * 1. Interactive Vector Field: reacts to harmonic waves and nearby balls.
   * 2. Wave Superposition Interferometer: cyan & violet standing waves.
   * 3. Lissajous Phase-Space Resonator: subtle harmonic orbit in the center.
   */
  function drawPhysicsBackdrop(nowMs, me) {
    const t = nowMs * 0.001;

    ctx.save();

    // --- 1. Interactive Electromagnetic / Gravitational Vector Field ---
    const spacing = 64;
    const startX = ((-me.x % spacing) + spacing) % spacing;
    const startY = ((-me.y % spacing) + spacing) % spacing;
    const influenceRadius = 210;

    ctx.lineCap = 'round';
    for (let x = startX; x < viewWidth; x += spacing) {
      for (let y = startY; y < viewHeight; y += spacing) {
        const gx = me.x + x;
        const gy = me.y + y;

        let angle = Math.sin(gx * 0.0045 + t * 0.9) * Math.cos(gy * 0.0045 - t * 0.7) * Math.PI;
        let energy = 0;

        for (let i = 0; i < balls.length; i++) {
          const b = balls[i];
          const dx = b.x - x;
          const dy = b.y - y;
          const dist = Math.hypot(dx, dy);
          if (dist < influenceRadius && dist > 1) {
            const pull = Math.pow(1 - dist / influenceRadius, 2);
            const ballAngle = Math.atan2(dy, dx);
            const diff = Math.atan2(Math.sin(ballAngle - angle), Math.cos(ballAngle - angle));
            angle += diff * pull * 0.92;
            energy = Math.max(energy, pull);
          }
        }

        const len = 10 + energy * 10;
        const halfLen = len * 0.5;
        const cosA = Math.cos(angle);
        const sinA = Math.sin(angle);

        ctx.strokeStyle = energy > 0.08
          ? `rgba(34, 211, 238, ${0.14 + energy * 0.55})`
          : 'rgba(148, 163, 184, 0.11)';
        ctx.lineWidth = 1 + energy * 1.1;

        ctx.beginPath();
        ctx.moveTo(x - cosA * halfLen, y - sinA * halfLen);
        ctx.lineTo(x + cosA * halfLen, y + sinA * halfLen);
        ctx.stroke();

        if (energy > 0.18) {
          ctx.fillStyle = `rgba(168, 85, 247, ${energy * 0.75})`;
          ctx.beginPath();
          ctx.arc(x + cosA * halfLen, y + sinA * halfLen, 1.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // --- 2. Wave Superposition Interferometer ---
    const waveBaseY = viewHeight * 0.64;
    const waveAmp = Math.min(46, viewHeight * 0.065);
    const stepX = 12;

    const waves = [
      { freq: 0.0085, speed: 1.35, amp: waveAmp * 0.75, color: 'rgba(34, 211, 238, 0.16)', width: 1.5 },
      { freq: 0.0115, speed: -1.05, amp: waveAmp * 0.65, color: 'rgba(168, 85, 247, 0.16)', width: 1.5 },
      { freq: 0, speed: 0, amp: 0, color: 'rgba(103, 232, 249, 0.24)', width: 2.0, isSum: true }
    ];

    for (let w = 0; w < waves.length; w++) {
      const wave = waves[w];
      ctx.beginPath();
      for (let x = 0; x <= viewWidth + stepX; x += stepX) {
        const gx = me.x + x;
        let yOffset;
        if (wave.isSum) {
          const y1 = Math.sin(gx * waves[0].freq + t * waves[0].speed) * waves[0].amp;
          const y2 = Math.sin(gx * waves[1].freq + t * waves[1].speed) * waves[1].amp;
          yOffset = (y1 + y2) * 0.85;
        } else {
          yOffset = Math.sin(gx * wave.freq + t * wave.speed) * wave.amp;
        }
        const y = waveBaseY + yOffset;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = wave.color;
      ctx.lineWidth = wave.width;
      ctx.stroke();
    }

    // --- 3. Subtle Lissajous Harmonic Phase-Space Resonator ---
    const cx = viewWidth * 0.5;
    const cy = viewHeight * 0.48;
    const rx = Math.min(170, viewWidth * 0.22);
    const ry = Math.min(115, viewHeight * 0.16);
    const phase = t * 0.35;

    ctx.beginPath();
    const samples = 140;
    for (let i = 0; i <= samples; i++) {
      const u = (i / samples) * Math.PI * 2;
      const lx = cx + Math.sin(3 * u + phase) * rx;
      const ly = cy + Math.sin(2 * u) * ry;
      if (i === 0) ctx.moveTo(lx, ly);
      else ctx.lineTo(lx, ly);
    }
    const lissGrad = ctx.createLinearGradient(cx - rx, cy - ry, cx + rx, cy + ry);
    lissGrad.addColorStop(0, 'rgba(34, 211, 238, 0.14)');
    lissGrad.addColorStop(0.5, 'rgba(139, 92, 246, 0.16)');
    lissGrad.addColorStop(1, 'rgba(34, 211, 238, 0.14)');
    ctx.strokeStyle = lissGrad;
    ctx.lineWidth = 1.4;
    ctx.stroke();

    for (let p = 0; p < 2; p++) {
      const u = t * 0.85 + p * Math.PI;
      const px = cx + Math.sin(3 * u + phase) * rx;
      const py = cy + Math.sin(2 * u) * ry;
      const pColor = p === 0 ? '#22d3ee' : '#a855f7';

      ctx.save();
      ctx.shadowColor = pColor;
      ctx.shadowBlur = 12;
      ctx.fillStyle = pColor;
      ctx.globalAlpha = 0.7;
      ctx.beginPath();
      ctx.arc(px, py, 2.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();
  }

  /**
   * Renders glowing portal energy beams strictly along the overlapping
   * segment of any connected edge (left, right, top, bottom).
   */
  function drawPortalBeams(nowMs) {
    const pulse = 0.72 + 0.28 * Math.sin(nowMs * 0.005);

    const drawEdgeBeam = (edge, portal, color) => {
      if (!portal) return;
      const start = Math.max(0, portal.localStart);
      const end = (edge === 'left' || edge === 'right')
        ? Math.min(viewHeight, portal.localEnd)
        : Math.min(viewWidth, portal.localEnd);
      if (end <= start) return;

      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 4;
      ctx.shadowColor = color;
      ctx.shadowBlur = 18 * pulse;
      ctx.globalAlpha = 0.88 * pulse;

      ctx.beginPath();
      if (edge === 'left') {
        ctx.moveTo(2, start);
        ctx.lineTo(2, end);
      } else if (edge === 'right') {
        ctx.moveTo(viewWidth - 2, start);
        ctx.lineTo(viewWidth - 2, end);
      } else if (edge === 'top') {
        ctx.moveTo(start, 2);
        ctx.lineTo(end, 2);
      } else if (edge === 'bottom') {
        ctx.moveTo(start, viewHeight - 2);
        ctx.lineTo(end, viewHeight - 2);
      }
      ctx.stroke();
      ctx.restore();
    };

    drawEdgeBeam('left', activePortals.left, '#22d3ee');
    drawEdgeBeam('right', activePortals.right, '#22d3ee');
    drawEdgeBeam('top', activePortals.top, '#a855f7');
    drawEdgeBeam('bottom', activePortals.bottom, '#a855f7');
  }

  /**
   * Draws a subtle helper prompt when no balls are currently in this window.
   */
  function drawEmptyHint() {
    if (balls.length > 0) return;
    ctx.save();
    ctx.font = '500 13px Inter, sans-serif';
    ctx.fillStyle = 'rgba(148, 163, 184, 0.6)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const msg = peers.size > 0
      ? 'Ball is in another window — flick it back or click anywhere to spawn'
      : 'Click and drag anywhere to flick a ball';
    ctx.fillText(msg, viewWidth * 0.5, viewHeight * 0.44);
    ctx.restore();
  }

  /**
   * Renders the click-and-flick aiming vector and launch speed preview.
   */
  function drawFlickAim() {
    if (!dragState.active) return;

    const targetBall = balls.find((b) => b.id === dragState.targetBallId);
    const originX = targetBall ? targetBall.x : dragState.startX;
    const originY = targetBall ? targetBall.y : dragState.startY;

    // Highlight ring around the grabbed ball
    if (targetBall) {
      ctx.save();
      ctx.strokeStyle = 'rgba(103, 232, 249, 0.85)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(originX, originY, targetBall.radius + 7, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    const dx = dragState.currentX - dragState.startX;
    const dy = dragState.currentY - dragState.startY;
    const dist = Math.hypot(dx, dy);
    if (dist < 4) return;

    const speed = Math.min(dist * FLICK_POWER_SCALE, MAX_LAUNCH_SPEED);
    const angle = Math.atan2(dy, dx);
    const clampedDist = Math.min(dist, MAX_LAUNCH_SPEED / FLICK_POWER_SCALE);
    const endX = originX + Math.cos(angle) * clampedDist;
    const endY = originY + Math.sin(angle) * clampedDist;

    ctx.save();
    // Dashed trajectory line
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.85)';
    ctx.lineWidth = 2.5;
    ctx.setLineDash([6, 6]);
    ctx.beginPath();
    ctx.moveTo(originX, originY);
    ctx.lineTo(endX, endY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Arrowhead
    const headLen = 12;
    ctx.fillStyle = '#22d3ee';
    ctx.beginPath();
    ctx.moveTo(endX, endY);
    ctx.lineTo(endX - headLen * Math.cos(angle - Math.PI / 6), endY - headLen * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(endX - headLen * Math.cos(angle + Math.PI / 6), endY - headLen * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();

    // Speed badge
    ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
    ctx.font = '600 11px JetBrains Mono, monospace';
    const label = `${Math.round(speed)} px/s`;
    const tw = ctx.measureText(label).width + 12;
    ctx.fillRect(endX - tw / 2, endY - 28, tw, 20);
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.45)';
    ctx.lineWidth = 1;
    ctx.strokeRect(endX - tw / 2, endY - 28, tw, 20);
    ctx.fillStyle = '#e0f2fe';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, endX, endY - 18);
    ctx.restore();
  }

  /**
   * Renders all active balls with luminous trails and 3D-like radial shading.
   */
  function drawBalls() {
    for (const b of balls) {
      // Luminous comet stardust trail
      for (let i = 0; i < b.trail.length; i++) {
        const pt = b.trail[i];
        const ratio = (i + 1) / b.trail.length;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, b.radius * ratio * 0.68, 0, Math.PI * 2);
        ctx.fillStyle = `hsla(${b.hue}, 95%, 68%, ${ratio * 0.26})`;
        ctx.fill();

        if (i % 2 === 0 && ratio > 0.25) {
          const jitterX = Math.sin(i * 12.7) * b.radius * 0.45 * (1 - ratio);
          const jitterY = Math.cos(i * 9.3) * b.radius * 0.45 * (1 - ratio);
          ctx.beginPath();
          ctx.arc(pt.x + jitterX, pt.y + jitterY, 1.4, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(186, 230, 253, ${ratio * 0.65})`;
          ctx.fill();
        }
      }

      // Main energy sphere
      ctx.save();
      ctx.shadowColor = `hsla(${b.hue}, 95%, 62%, 0.85)`;
      ctx.shadowBlur = 26;

      const grad = ctx.createRadialGradient(
        b.x - b.radius * 0.3,
        b.y - b.radius * 0.3,
        b.radius * 0.1,
        b.x,
        b.y,
        b.radius
      );
      grad.addColorStop(0, '#ffffff');
      grad.addColorStop(0.28, `hsl(${b.hue}, 98%, 78%)`);
      grad.addColorStop(0.72, `hsl(${b.hue + 10}, 92%, 52%)`);
      grad.addColorStop(1, `hsl(${b.hue + 22}, 88%, 30%)`);

      ctx.beginPath();
      ctx.arc(b.x, b.y, b.radius, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();

      // Crisp rim highlight
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = 'rgba(224, 242, 254, 0.7)';
      ctx.stroke();
      ctx.restore();
    }
  }

  /**
   * Renders bounce/portal spark particles and shockwave ripples.
   */
  function drawEffects() {
    for (const pulse of portalPulses) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(pulse.x, pulse.y, pulse.radius, 0, Math.PI * 2);
      ctx.strokeStyle = pulse.color;
      ctx.globalAlpha = Math.max(0, pulse.alpha);
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.restore();
    }

    for (const p of particles) {
      ctx.save();
      ctx.globalAlpha = Math.max(0, p.alpha);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  /**
   * Main animation frame loop using delta time.
   */
  function animate(now) {
    const rawDt = (now - lastFrameTime) / 1000;
    lastFrameTime = now;
    const dt = Math.min(Math.max(rawDt, 0.0001), MAX_DT);

    updatePhysics(dt);

    const me = getWindowBounds(WINDOW_ID);
    drawBackgroundGrid(me);
    drawPhysicsBackdrop(now, me);
    drawPortalBeams(now);
    drawEmptyHint();
    drawEffects();
    drawBalls();
    drawFlickAim();

    rafId = requestAnimationFrame(animate);
  }

  /* ========================================================================
     11. CLICK-AND-FLICK POINTER INTERACTION (MOUSE + TOUCH)
     ======================================================================== */
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    canvas.setPointerCapture(e.pointerId);

    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    // Pick the nearest ball if one exists in this window; otherwise spawn one at pointer
    let target = balls[0] || null;
    if (balls.length > 1) {
      let bestDist = Infinity;
      for (const b of balls) {
        const d = Math.hypot(b.x - x, b.y - y);
        if (d < bestDist) {
          bestDist = d;
          target = b;
        }
      }
    }

    if (!target) {
      target = createBall({ x, y, vx: 0, vy: 0 });
      balls.push(target);
    }

    dragState.active = true;
    dragState.pointerId = e.pointerId;
    dragState.startX = x;
    dragState.startY = y;
    dragState.currentX = x;
    dragState.currentY = y;
    dragState.targetBallId = target.id;
    dragState.savedVx = target.vx;
    dragState.savedVy = target.vy;
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!dragState.active || e.pointerId !== dragState.pointerId) return;
    const rect = canvas.getBoundingClientRect();
    dragState.currentX = e.clientX - rect.left;
    dragState.currentY = e.clientY - rect.top;
  });

  function finishFlick(e) {
    if (!dragState.active || e.pointerId !== dragState.pointerId) return;
    if (canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }

    const dx = dragState.currentX - dragState.startX;
    const dy = dragState.currentY - dragState.startY;
    const dist = Math.hypot(dx, dy);

    const targetBall = balls.find((b) => b.id === dragState.targetBallId);
    if (targetBall) {
      if (dist >= 6) {
        const speed = Math.min(dist * FLICK_POWER_SCALE, MAX_LAUNCH_SPEED);
        const angle = Math.atan2(dy, dx);
        targetBall.vx = Math.cos(angle) * speed;
        targetBall.vy = Math.sin(angle) * speed;
        spawnParticles(targetBall.x, targetBall.y, '#22d3ee', 10, 160);
      } else {
        // Short tap preserves existing motion instead of stopping the ball
        targetBall.vx = dragState.savedVx;
        targetBall.vy = dragState.savedVy;
      }
    }

    dragState.active = false;
    dragState.pointerId = null;
    dragState.targetBallId = null;
  }

  canvas.addEventListener('pointerup', finishFlick);
  canvas.addEventListener('pointercancel', finishFlick);

  /* ========================================================================
     12. UI CONTROLS & WINDOW LIFECYCLE
     ======================================================================== */
  resetBallBtn.addEventListener('click', () => {
    resetOrSpawnBall();
    showToast('Ball spawned in this window');
  });

  function openSecondWindow() {
    const availLeft = window.screen.availLeft || 0;
    const availWidth = window.screen.availWidth || window.screen.width;
    const w = Math.max(460, Math.min(680, Math.floor(availWidth / 2) - 24));
    const h = Math.max(500, Math.min(760, window.innerHeight));

    // Open to the right if room allows; otherwise open to the left
    let left = window.screenX + window.outerWidth + 8;
    if (left + w > availLeft + availWidth) {
      left = Math.max(availLeft, window.screenX - w - 8);
    }
    const top = window.screenY;

    const popup = window.open(
      window.location.href,
      '_blank',
      `width=${w},height=${h},left=${left},top=${top}`
    );

    if (!popup) {
      showToast('Popup blocked — open this URL in a 2nd browser window manually', 3800);
    } else {
      showToast('Opened 2nd window — align side-by-side!');
    }
  }

  openPeerBtn.addEventListener('click', openSecondWindow);
  topConnectPeerBtn.addEventListener('click', openSecondWindow);

  function toggleGravity() {
    gravityEnabled = !gravityEnabled;
    const label = `Gravity: ${gravityEnabled ? 'ON' : 'OFF'}`;
    gravityBtnLabel.textContent = label;
    topGravityPill.textContent = label;
    gravityToggleBtn.classList.toggle('active-toggle', gravityEnabled);
    topGravityPill.classList.toggle('gravity-on', gravityEnabled);
  }

  gravityToggleBtn.addEventListener('click', toggleGravity);
  topGravityPill.addEventListener('click', toggleGravity);

  function toggleSettingsPopover() {
    settingsPopover.classList.toggle('open');
  }

  physicsSettingsBtn.addEventListener('click', toggleSettingsPopover);
  topSettingsBtn.addEventListener('click', toggleSettingsPopover);
  closeSettingsBtn.addEventListener('click', () => {
    settingsPopover.classList.remove('open');
  });

  sliderBounce.addEventListener('input', (e) => {
    WALL_RESTITUTION = parseFloat(e.target.value);
    valBounce.textContent = WALL_RESTITUTION.toFixed(2);
  });

  sliderGravity.addEventListener('input', (e) => {
    GRAVITY_ACCEL = parseInt(e.target.value, 10);
    valGravity.textContent = `${GRAVITY_ACCEL} px/s²`;
  });

  sliderRadius.addEventListener('input', (e) => {
    BALL_RADIUS = parseInt(e.target.value, 10);
    valRadius.textContent = `${BALL_RADIUS} px`;
    for (const b of balls) {
      b.radius = BALL_RADIUS;
      b.x = Math.max(b.radius, Math.min(viewWidth - b.radius, b.x));
      b.y = Math.max(b.radius, Math.min(viewHeight - b.radius, b.y));
    }
  });

  howCardToggle.addEventListener('click', () => {
    const collapsed = howCard.classList.toggle('collapsed');
    howCardToggle.setAttribute('aria-expanded', String(!collapsed));
  });

  guideToggleBtn.addEventListener('click', () => {
    if (window.innerWidth <= 880) {
      howCard.classList.toggle('force-open');
      howCard.classList.remove('collapsed');
    } else {
      const collapsed = howCard.classList.toggle('collapsed');
      howCardToggle.setAttribute('aria-expanded', String(!collapsed));
    }
  });

  fullscreenBtn.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {
        showToast('Fullscreen not available in this context');
      });
    } else {
      document.exitFullscreen().catch(() => {});
    }
  });

  /**
   * Resizes the HTML5 Canvas cleanly with devicePixelRatio scaling
   * and immediately broadcasts updated window bounds to peers.
   */
  function handleResize() {
    viewWidth = window.innerWidth;
    viewHeight = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);

    canvas.width = Math.floor(viewWidth * dpr);
    canvas.height = Math.floor(viewHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    for (const b of balls) {
      b.x = Math.max(b.radius, Math.min(viewWidth - b.radius, b.x));
      b.y = Math.max(b.radius, Math.min(viewHeight - b.radius, b.y));
    }

    broadcastHeartbeat();
    recomputePortals();
  }

  window.addEventListener('resize', handleResize);
  window.addEventListener('focus', broadcastHeartbeat);

  /**
   * Clean teardown on window close: notify peers immediately, stop timers,
   * cancel animation loop, and close BroadcastChannel to avoid memory leaks.
   */
  window.addEventListener('beforeunload', () => {
    if (channel) {
      try {
        channel.postMessage({
          type: 'PEER_GOODBYE',
          payload: { id: WINDOW_ID }
        });
        channel.close();
      } catch (err) {
        // Safe ignore during unload
      }
    }
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (initialSpawnTimer) clearTimeout(initialSpawnTimer);
    if (toastTimer) clearTimeout(toastTimer);
    for (const id of transferTimers) clearTimeout(id);
    transferTimers.clear();
    if (rafId) cancelAnimationFrame(rafId);
  });

  /* ========================================================================
     13. BOOTSTRAP ON WINDOW LOAD
     ======================================================================== */
  window.onload = () => {
    handleResize();

    // Start periodic heartbeat broadcast & stale peer cleanup
    heartbeatTimer = setInterval(() => {
      broadcastHeartbeat();
      pruneStalePeers();
    }, HEARTBEAT_INTERVAL_MS);

    // Wait briefly to see if a peer already has an active ball before spawning one
    initialSpawnTimer = setTimeout(() => {
      const peerAlreadyHasBall = Array.from(peers.values()).some((p) => p.hasBall);
      if (balls.length === 0 && !peerAlreadyHasBall) {
        resetOrSpawnBall();
      }
    }, 320);

    lastFrameTime = performance.now();
    rafId = requestAnimationFrame(animate);
  };
})();
