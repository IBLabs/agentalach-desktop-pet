// Wiring: logic tick (1 Hz), render loop (low fps), hover click-through, tray, persistence.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { balance, fmt, NEED_IDS, newName, pick, StateId, theme } from "./config";
import { advance, chooseState, comboMultiplier, feedToken, GameState, multiplier, pet, refill } from "./sim";
import { loadGame, saveGame } from "./save";
import { checkNow, startUpdates } from "./updater";
import { getVersion } from "@tauri-apps/api/app";
import { startIntro } from "./intro";
import { boardActive, boardBusy, closeComposer, closeFeed, compose, openFeed, overBoard, startBoard, stepBoard } from "./board";
import { keepPanelsOnScreen, panelDragging } from "./drag";
import { closePhoto, openPhoto, overPhoto, photoOpen } from "./photo";
import { closeShop, currentOutfit, openShop, overShop, shopOpen, startShop, stepShop } from "./shop";
import { changelogOpen, closeChangelog, openChangelog, overChangelog, startChangelog, stepChangelog } from "./changelog";
import { closePicker, openKeyPanel, overPicker, pickerOpen, pickShortcut, shortcutSlot, startShortcuts, stepShortcuts } from "./shortcuts";
import { actionName, drawMenu, hoveredSlot, openMenu, PieMenu, slotAction, stepMenu } from "./menu";
import { startHotkeys } from "./hotkeys";
import { Aim, drawAimArc, drawBand, drawToken, findCatch, launchVelocity, newToken, positionAt, pullTarget, spawnSpot, Token } from "./toss";
import { floorY, leftX, readInsets, rightX } from "./screen";
import { CANVAS_W, createCanvas, createFxCanvas, draw, drawDropMark, drawPortal, FOOT_PAD, GROUND, petBox, PortalShape, refitCanvases } from "./render";

const win = getCurrentWindow();
const fx = createFxCanvas(); // portals, behind the pet
const fxCtx = fx.getContext("2d")!;
const canvas = createCanvas();
const ui = createFxCanvas(); // pie menu + floating emotes, above the pet and its speech bubbles
const uiCtx = ui.getContext("2d")!;
let uiDirty = false;
const ctx = canvas.getContext("2d")!;
// Theme text, with any lines the worn outfit replaces (the girl speaks about herself in the feminine).
const T = new Proxy(theme.text, { get: (t, k: string) => currentOutfit().text?.[k] ?? t[k] });
const B = balance.behavior;

const loaded = await loadGame(Date.now());
const game: GameState = loaded.state;
let lastTick = Date.now();

// Where the pet stands: x = center, groundY = feet. Clamped so the pet stays on screen.
// Limits come from the pet's own size (not the larger canvas), so it can sit flush against any screen edge.
const PET_HALF_W = theme.pet.size / 2;
const PET_H = theme.pet.size * (theme.pet.body.height + theme.pet.headroom);
// The floor and walls stop at the Dock; only a carried pet may hang over it (clampCarried*).
await readInsets();
const clampX = (x: number) => Math.min(Math.max(x, leftX() + PET_HALF_W), rightX() - PET_HALF_W);
const clampY = (y: number, air = 0) => Math.min(Math.max(y, PET_H + air), floorY());
const clampCarriedX = (x: number) => Math.min(Math.max(x, PET_HALF_W), window.innerWidth - PET_HALF_W);
const clampCarriedY = (y: number, air = 0) => Math.min(Math.max(y, PET_H + air), window.innerHeight);
const home = {
  x: clampX(game.place?.x ?? (leftX() + rightX()) / 2),
  y: clampY(game.place?.y ?? floorY()),
};
const petState = {
  state: "idle" as StateId,
  x: home.x,
  groundY: home.y,
  targetX: home.x,
  facing: 1 as 1 | -1,
  nextDecision: 0,
  since: performance.now(), // when the current state started, so its animation plays from frame 0
  air: 0, // px the pet is lifted above its ground (its shadow stays on the ground)
  fallSpeed: 0, // px/s while falling back down after release
  onLand: null as null | (() => void), // runs when a fall reaches the ground
  fling: null as null | { vx: number }, // thrown: horizontal px/s, carried through the fall and skidded out on landing
};
let bubble: { lines: string[]; until: number } | null = null;
let hovered = false; // stats HUD only shows while the cursor is over the pet
// dx/dy = pet anchor (x center, feet) minus cursor; eased toward the theme's grab point while carried.
let drag: { dx: number; dy: number; startX: number; startY: number; cx: number; cy: number; moved: boolean } | null = null;
const dragTrail: { t: number; x: number; y: number }[] = []; // recent cursor positions while carried, for the throw speed

function say(lines: string[], seconds = 2.5) {
  bubble = { lines, until: Date.now() + seconds * 1000 };
}
/** How long the current speech bubble has left, in ms (0 = none). */
const bubbleLeftMs = () => (bubble ? Math.max(0, bubble.until - Date.now()) : 0);

function randBetween([a, b]: number[]) {
  return a + Math.random() * (b - a);
}

function setState(state: StateId, holdSec = randBetween(B.decideEverySec)) {
  if (state !== petState.state) petState.since = performance.now();
  petState.state = state;
  petState.nextDecision = Date.now() + holdSec * 1000;
  if (state === "walk") {
    // Wander the whole bottom edge by default; once placed by the user, stay near that spot.
    const m = B.edgeMarginPx + PET_HALF_W;
    const left = leftX() + m, right = rightX() - m;
    const lo = game.place ? Math.max(Math.min(left, home.x), home.x - B.wanderRadiusPx) : left;
    const hi = game.place ? Math.min(Math.max(right, home.x), home.x + B.wanderRadiusPx) : right;
    petState.targetX = lo + Math.random() * Math.max(0, hi - lo);
    petState.facing = petState.targetX >= petState.x ? 1 : -1;
  }
}

// ---- offline progress -------------------------------------------------------
/** "1h 5m" by default; `units` = theme templates ({h}, {m}) for the pet's own language. */
function formatDuration(sec: number, units?: { hm: string; m: string }) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  if (units) return fmt(h ? units.hm : units.m, { h, m });
  return h ? `${h}h ${m}m` : `${m}m`;
}
// What the pet says uses its own words for coins and needs (the tray keeps theme.currency/needs names).
const speechCurrency = (T.speechCurrency as string | undefined) ?? theme.currency.name;
const speechNeed = (id: string) => (T.speechNeeds?.[id] as string | undefined) ?? theme.needs[id].name;

/** "While you were away" bubble: time gone, coins earned, and each need before → after. */
function sayAwaySummary(elapsed: number, earned: number, before: Record<string, number>, after: Record<string, number>) {
  const pct = (n: number) => Math.round(n * 100);
  say([
    fmt(T.awayTitle, { time: formatDuration(elapsed, T.awayTime) }),
    fmt(T.awayEarned, { amount: Math.floor(earned), currency: speechCurrency }),
    ...NEED_IDS.map((id) => fmt(T.awayNeed, { name: speechNeed(id), from: pct(before[id]), to: pct(after[id]) })),
  ], balance.offline.summaryShowSec);
}

if (loaded.tampered) say([T.saveTampered], 6); // the save was edited by hand: progression starts over
else if (loaded.moved && T.saveMoved) say([T.saveMoved], 6); // the save came from another Mac: all kept, coins capped
else if (!loaded.fresh) {
  const elapsed = (lastTick - game.lastSeen) / 1000;
  const before = { ...game.needs };
  const earned = advance(game, elapsed);
  if (elapsed >= balance.offline.minSecondsForSummary) sayAwaySummary(elapsed, earned, before, game.needs);
}
setState(chooseState(game));

// ---- music: while something plays, the pet now and then puts on headphones and bobs along ----------
// (the system only says whether any sound is playing, so a video or a call counts too)
const MU = balance.music;
let soundSince = 0; // Date.now() ms when sound started playing, 0 = quiet
let nextListenAt = 0;
const musicOn = () => soundSince > 0 && Date.now() - soundSince >= MU.minPlayingSec * 1000;
setInterval(async () => {
  const playing = await invoke<boolean>("audio_playing").catch(() => false);
  soundSince = !playing ? 0 : soundSince || Date.now();
}, MU.pollSec * 1000);

/** Next behavior: maybe listen to the music (unless a need is really low), otherwise what the needs ask for. */
function decide() {
  const neglected = NEED_IDS.some((id) => game.needs[id] < MU.unlessNeedBelow);
  if (!neglected && musicOn() && Date.now() >= nextListenAt && Math.random() < MU.chance) {
    const sec = randBetween(MU.listenSec);
    nextListenAt = Date.now() + (sec + randBetween(MU.cooldownSec)) * 1000;
    return setState("listen", sec);
  }
  setState(chooseState(game));
}

let nextNoteAt = 0, noteFlip = false;
/** Notes float up from a listening pet. */
function stepNotes(here: boolean) {
  if (petState.state !== "listen" || !here || performance.now() < nextNoteAt) return;
  nextNoteAt = performance.now() + MU.noteEverySec * 1000;
  emit((noteFlip = !noteFlip) ? "note" : "note2");
}

// ---- logic tick ---------------------------------------------------------------
let lastSave = Date.now();

function logicTick() {
  const now = Date.now();
  advance(game, (now - lastTick) / 1000); // real elapsed time, so system sleep is covered too
  lastTick = now;
  if (isSnoozing() && now >= game.snoozeUntil) wakeUp();
  if (!drag && !transit && !leap && !isSnoozing() && !petState.air && !petState.fling && now >= petState.nextDecision) decide();
  if (petState.state === "listen" && !soundSince) setState("idle"); // the music stopped
  updateTray();
  if (now - lastSave > balance.save.autosaveSec * 1000) {
    lastSave = now;
    saveGame(game, now);
  }
}
setInterval(logicTick, balance.logicTickMs);

/**
 * The pet's canvas is only CANVAS_H tall with the ground near its bottom. When the pet is higher
 * than fits (long portal falls, top snooze notch), raise the whole canvas instead of drawing the
 * pet off its top edge.
 */
const AIR_IN_CANVAS = 120;
const canvasLift = () => Math.max(0, petState.air - AIR_IN_CANVAS);

function positionCanvas() {
  canvas.style.transform = `translate(${petState.x - CANVAS_W / 2}px, ${petState.groundY - GROUND - canvasLift()}px)`;
}

// ---- pick-up "pop": a spring on the pet's scale --------------------------------------
const SP = B.spring;
const spring = { value: 1, velocity: 0, target: 1 };

function kickSpring(target: number, velocity: number) {
  spring.target = target;
  spring.velocity += velocity;
}

/** Damped spring step. Returns true while still moving. */
function stepSpring(dt: number): boolean {
  const accel = -SP.stiffness * (spring.value - spring.target) - SP.damping * spring.velocity;
  spring.velocity += accel * dt;
  spring.value += spring.velocity * dt;
  const moving = Math.abs(spring.value - spring.target) > 1e-3 || Math.abs(spring.velocity) > 1e-2;
  if (!moving) (spring.value = spring.target), (spring.velocity = 0);
  return moving;
}

// ---- landing squash & stretch after a throw: a small spring on the body's width/height ----------
const SQ = B.throw.squash;
const squash = { value: 0, velocity: 0 };
const kickSquash = (impactSpeed: number) =>
  (squash.velocity = Math.max(0, squash.velocity) + Math.min(SQ.maxKick, impactSpeed * SQ.perSpeed));

function stepSquash(dt: number): boolean {
  // falling after a throw: stretch out tall with the fall speed, then the impact kicks it into a squash
  const falling = petState.fling && petState.air > 0 && petState.fallSpeed > 0;
  const target = falling ? -Math.min(SQ.maxFallStretch, petState.fallSpeed * SQ.fallStretchPerSpeed) : 0;
  squash.velocity += (-SQ.stiffness * (squash.value - target) - SQ.damping * squash.velocity) * dt;
  squash.value += squash.velocity * dt;
  const moving = target !== 0 || Math.abs(squash.value) > 1e-3 || Math.abs(squash.velocity) > 1e-2;
  if (!moving) squash.value = squash.velocity = 0;
  return moving;
}

// ---- lift height: rise while held, fall with gravity on release ---------------------------
// ---- swing: while carried, the pet sways against the cursor's motion like a pendulum ----
const SW = B.swing;
const swing = { angle: 0, velocity: 0, lastX: 0, vx: 0 };

function stepSwing(dt: number): boolean {
  if (dt <= 0) return false;
  const carried = drag !== null || petState.air > 0 || transit !== null;
  // smoothed horizontal speed of the grab point (px/s)
  const vx = (petState.x - swing.lastX) / dt;
  swing.lastX = petState.x;
  swing.vx += (vx - swing.vx) * (1 - Math.exp(-dt * SW.smoothPerSec));
  if (!carried && Math.abs(swing.angle) < 1e-3 && Math.abs(swing.velocity) < 1e-2) {
    swing.angle = swing.velocity = swing.vx = 0;
    return false;
  }
  // it hangs from the grab point, so moving right swings the feet trailing left (positive = clockwise
  // about that point), then it springs back and wobbles; once put down it wobbles back upright
  const target = carried ? Math.max(-SW.maxAngle, Math.min(SW.maxAngle, swing.vx * SW.gain)) : 0;
  const accel = -SW.stiffness * (swing.angle - target) - SW.damping * swing.velocity;
  swing.velocity += accel * dt;
  swing.angle += swing.velocity * dt;
  return true;
}

function stepAir(dt: number) {
  if (transit || leap) return; // the portal sequence / catch leap move the pet themselves
  if (drag) {
    // lifted height; over the portal's drop mark it hangs higher (snapLiftPx) so it drops in from above
    const targetAir = B.liftHeightPx + ((snapTo?.air ?? B.liftHeightPx) - B.liftHeightPx) * snap;
    petState.air += (targetAir - petState.air) * (1 - Math.exp(-dt * B.liftRisePerSec));
  } else if (petState.air > 0 || petState.fallSpeed < 0) {
    petState.fallSpeed += B.gravityPxPerSec2 * dt;
    petState.air -= petState.fallSpeed * dt;
    if (petState.air <= 0 && petState.fling && petState.fallSpeed > TH.minBounceSpeed) {
      petState.air = 0; // thrown hard enough: a little bounce before it lands
      kickSquash(petState.fallSpeed);
      petState.fallSpeed *= -TH.bounce;
    } else if (petState.air <= 0 && petState.fallSpeed >= 0) { // still rising from below the floor (out of the Dock): not yet
      if (petState.fling) kickSquash(petState.fallSpeed);
      petState.air = petState.fallSpeed = 0;
      const land = petState.onLand;
      petState.onLand = null;
      land?.();
    }
  }
}

// ---- throw: let go while moving and the pet keeps some of the cursor's speed --------------
const TH = B.throw;

/** Cursor velocity (px/s) over the last few moves; zero if it had stopped before the release. */
function releaseVelocity(now: number) {
  const recent = dragTrail.filter((s) => now - s.t <= TH.sampleMs);
  const last = recent[recent.length - 1];
  if (recent.length < 2 || now - last.t > TH.stillMs) return { x: 0, y: 0 };
  const first = recent[0];
  const dt = Math.max((last.t - first.t) / 1000, 1 / 240);
  return { x: (last.x - first.x) / dt, y: (last.y - first.y) / dt };
}

const clampAbs = (v: number, max: number) => Math.max(-max, Math.min(max, v));

/** Carry the thrown pet sideways (light air drag), then skid to a stop once it's on the ground. */
function stepFling(dt: number): boolean {
  const f = petState.fling;
  if (!f) return false;
  if (drag || transit || leap) {
    petState.fling = null;
    return false;
  }
  if (petState.air > 0) f.vx *= Math.exp(-dt * TH.airDragPerSec);
  else {
    const dv = TH.frictionPxPerSec2 * dt;
    f.vx = Math.abs(f.vx) <= dv ? 0 : f.vx - Math.sign(f.vx) * dv;
  }
  petState.x = petState.targetX = petState.x + f.vx * dt;
  const off = PET_HALF_W + TH.offscreenPx;
  if (petState.x < -off || petState.x > window.innerWidth + off) {
    petState.fling = null;
    returnFromOffscreen();
    return true;
  }
  if (petState.air <= 0 && f.vx === 0) {
    petState.fling = null;
    const inside = clampX(petState.x);
    settleAt(inside, petState.groundY);
    if (inside !== petState.x) {
      // stopped hanging over the edge: walk back in
      setState("walk");
      petState.targetX = inside;
      petState.facing = inside > petState.x ? 1 : -1;
    }
  }
  positionCanvas();
  return true;
}

/** Thrown clean off the screen: it drops back in through a portal by the opposite edge, as if it went round. */
function returnFromOffscreen() {
  const m = TH.returnMarginPx + PET_HALF_W;
  const drop = PB.dropHeightPx;
  const x = petState.x > window.innerWidth / 2 ? leftX() + m : rightX() - m;
  const y = Math.min(Math.max(petState.groundY, PET_H + drop + FOOT_PAD + PB.edgeMarginPx), floorY());
  petState.onLand = null;
  petState.x = petState.targetX = x;
  swing.lastX = x; // teleport, not motion
  swing.angle = swing.velocity = swing.vx = 0;
  petState.groundY = y;
  petState.air = drop;
  petState.fallSpeed = 0;
  transit = { phase: "gap", wait: TH.returnGapSec, drop }; // lands and settles at the new spot
}

// ---- portals: lifting opens one nearby; drop the pet in and it falls out of another ----------
const PB = balance.portal;
interface Portal { x: number; y: number; t: number; opening: boolean; glow: number } // t = open amount 0..1
let entry: Portal | null = null;
let exit: Portal | null = null;
let snoozer: Portal | null = null; // red "snooze" portal in the bottom-right corner while dragging
// via = the portal it fell into; minutes > 0 = that was the snooze portal (sleep that long)
// drop = how far above the ground the exit portal opens (default PB.dropHeightPx);
// arrive = launch / end-of-snooze drop-in: landing doesn't count as the user placing the pet
let transit: null | {
  phase: "enter" | "gap" | "exit"; wait: number; via?: Portal; minutes?: number; drop?: number; arrive?: boolean;
} = null;
let fxDirty = false;
const SN = balance.snooze;

/** A drop mark the carried pet can snap to: hang over `portal` at lift height `air`. */
interface SnapTarget { portal: Portal; air: number; minutes: number; notch: number }
let snapTo: SnapTarget | null = null;
let snap = 0; // 0..1: how far the carried pet is pulled onto snapTo's mark
const notchFocus: number[] = []; // per snooze notch, 0..1: label slides out + grows while snapped there

function snapTargets(): SnapTarget[] {
  const base = B.liftHeightPx + PB.snapLiftPx;
  const list: SnapTarget[] = [];
  if (entry?.opening) list.push({ portal: entry, air: base, minutes: 0, notch: 0 });
  // snooze notches stacked above the red portal: the longest snooze sits lowest, the shortest on top
  if (snoozer?.opening) {
    const top = SN.minutes.length - 1;
    SN.minutes.forEach((m, i) => list.push({ portal: snoozer!, air: base + (top - i) * SN.notchSpacingPx, minutes: m, notch: i }));
  }
  return list;
}

/** Where the cursor must be for the carried pet to hang over the target's portal at its height. */
function markOf(t: SnapTarget) {
  const o = grabOffset(SP.liftScale, t.air);
  return { x: t.portal.x - o.dx, y: t.portal.y - o.dy };
}

const isSnoozing = () => game.snoozeUntil > 0;
const PET_FULL_H = PET_H * 1.3; // generous: includes stretch + pop scale

const easeOutBack = (t: number) => 1 + 2.7 * Math.pow(t - 1, 3) + 1.7 * Math.pow(t - 1, 2);

function portalShape(p: Portal): PortalShape {
  // pops open with a little overshoot; closes by shrinking straight down
  const k = p.opening ? Math.max(0, easeOutBack(p.t)) : p.t * p.t;
  // aimed at (pet over its drop zone): the hole widens a little, eased with the glow
  const rx = theme.pet.size * PB.sizeScale * k * (1 + PB.aimWiden * p.glow);
  return { x: p.x, y: p.y, rx, ry: rx * PB.squash, glow: p.glow };
}

/** Random point on screen within [minDist, maxDist] of (x, y). */
function randomSpotNear(x: number, y: number) {
  const m = PB.edgeMarginPx;
  for (let i = 0; i < 20; i++) {
    const a = Math.random() * Math.PI * 2;
    const d = PB.minDistPx + Math.random() * (PB.maxDistPx - PB.minDistPx);
    const px = x + Math.cos(a) * d, py = y + Math.sin(a) * d * 0.6;
    if (px > leftX() + m && px < rightX() - m && py > PET_H + m && py < floorY() - m / 2) return { x: px, y: py };
  }
  return { x: Math.min(Math.max(x + PB.minDistPx, leftX() + m), rightX() - m), y: Math.min(y, floorY() - m / 2) };
}

function openPortal(x: number, y: number): Portal {
  return { x, y, t: 0, opening: true, glow: 0 };
}

/** Is the ground point (x, y) inside the portal's opening (with some slack)? */
function inPortal(p: Portal, x: number, y: number) {
  const { rx, ry } = portalShape(p);
  if (rx < 1) return false;
  return ((x - p.x) / rx) ** 2 + ((y - p.y) / ry) ** 2 <= PB.catchSlack ** 2;
}

function stepPortalAnim(p: Portal | null, dt: number): Portal | null {
  if (!p) return null;
  p.t = p.opening ? Math.min(1, p.t + dt / PB.openSec) : Math.max(0, p.t - dt / PB.closeSec);
  return p.opening || p.t > 0 ? p : null;
}

/** Is the carried pet in this portal's drop zone (let go now and it falls in)? */
const aimedAt = (p: Portal | null) =>
  !!p && !!drag?.moved && ((snapTo?.portal === p && snap > 0.5) || (p === entry && inPortal(p, petState.x, petState.groundY)));

/** Carried pet's border: the animation's (white) normally; the portal's color over a drop zone or falling through it. */
function petOutline(): string | null {
  if (aimedAt(snoozer) || (snoozer && transit?.via === snoozer)) return theme.snoozePortal.outline;
  if (aimedAt(entry) || (entry && transit?.via === entry)) return theme.portal.outline ?? null;
  return null;
}

function stepPortals(dt: number): boolean {
  for (const p of [entry, snoozer]) if (p) p.glow += ((aimedAt(p) ? 1 : 0) - p.glow) * (1 - Math.exp(-dt * 15));
  SN.minutes.forEach((_, i) => {
    const target = snapTo && snapTo.portal === snoozer && snapTo.notch === i ? snap : 0;
    notchFocus[i] = (notchFocus[i] ?? 0) + (target - (notchFocus[i] ?? 0)) * (1 - Math.exp(-dt * 18));
  });
  entry = stepPortalAnim(entry, dt);
  exit = stepPortalAnim(exit, dt);
  snoozer = stepPortalAnim(snoozer, dt);
  if (transit) stepTransit(dt);
  return !!(entry || exit || snoozer || transit);
}

/** Redraw the full-window effects layer (portals, token, aim arc) while anything is on it. */
function drawFx(active: boolean) {
  if (!active && !fxDirty) return;
  fxCtx.clearRect(0, 0, window.innerWidth, window.innerHeight);
  const now = performance.now() / 1000;
  if (entry) drawPortal(fxCtx, portalShape(entry), now);
  if (snoozer) drawPortal(fxCtx, portalShape(snoozer), now, theme.snoozePortal);
  if (exit) drawPortal(fxCtx, { ...portalShape(exit), up: true }, now);
  for (const tg of snapTargets()) {
    const m = markOf(tg);
    const style = tg.portal === snoozer ? theme.snoozePortal : theme.portal;
    const active = snapTo === tg || (snap > 0.5 && snapTo?.portal === tg.portal && snapTo.notch === tg.notch);
    drawDropMark(fxCtx, m.x, m.y, tg.portal.t, now, style, active);
    if (tg.minutes > 0) drawNotchLabel(m.x, m.y, (T.snoozeNotches as string[])[tg.notch] ?? `${tg.minutes}m`, tg.portal.t, notchFocus[tg.notch] ?? 0);
  }
  if (token && !token.flying) {
    drawBand(fxCtx, token.home, token.pos);
    if (aim && pullLength(token) >= TB.minPullPx) drawAimArc(fxCtx, token.pos, launchVelocity(token.home, token.pos), now);
  }
  if (token) drawToken(fxCtx, token, 1, currentOutfit().ball);
  if (token && !token.flying && combo.streak) drawComboBadge(token);
  fxDirty = active;
}

/** "×N combo" pill above the waiting token: what the next catch pays, with a ring that drains as the
 * combo's time runs out. Bounces in after each catch. */
function drawComboBadge(k: Token) {
  const C = theme.toss.combo;
  const text = fmt(C.label, { n: comboMultiplier(combo.streak + 1) });
  const bounce = 1 + 0.35 * Math.sin((combo.pop / TC.popSec) * Math.PI);
  const c = fxCtx;
  c.save();
  c.globalAlpha = Math.min(1, k.appear * 1.6) * k.fade;
  c.translate(k.pos.x, k.pos.y - TC.badgeOffsetPx);
  c.scale(bounce, bounce);
  c.font = "bold 12px -apple-system, sans-serif";
  const ringR = 6, pad = 7, gap = 5;
  const w = c.measureText(text).width + pad * 2 + ringR * 2 + gap, h = 20;
  c.beginPath();
  c.roundRect(-w / 2, -h / 2, w, h, h / 2);
  c.fillStyle = C.fill;
  c.fill();
  c.lineWidth = 1.5;
  c.strokeStyle = C.edge;
  c.stroke();
  const rx = -w / 2 + pad + ringR; // timer ring at the pill's start
  c.lineWidth = 2;
  c.beginPath();
  c.arc(rx, 0, ringR, 0, Math.PI * 2);
  c.strokeStyle = C.track;
  c.stroke();
  c.beginPath();
  c.arc(rx, 0, ringR, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0, combo.left / TC.windowSec));
  c.strokeStyle = C.ring;
  c.stroke();
  c.fillStyle = C.text;
  c.textAlign = "left";
  c.textBaseline = "middle";
  c.fillText(text, rx + ringR + gap, 0.5);
  c.restore();
}

/** Notch label to the right of its drop mark; when the pet snaps there it slides further out and grows. */
function drawNotchLabel(x: number, y: number, text: string, amount: number, focus: number) {
  fxCtx.save();
  fxCtx.globalAlpha = Math.min(1, amount) * (0.8 + 0.2 * focus);
  fxCtx.translate(x + 18 + focus * (theme.pet.size * 0.6), y); // clear of the hanging pet's hat brim
  fxCtx.scale(1 + 0.3 * focus, 1 + 0.3 * focus);
  fxCtx.font = "bold 11px -apple-system, sans-serif";
  fxCtx.textAlign = "left";
  fxCtx.textBaseline = "middle";
  fxCtx.fillStyle = theme.snoozePortal.label;
  fxCtx.fillText(text, 0, 0);
  fxCtx.restore();
}

// ---- token toss minigame ------------------------------------------------------------------
const TB = balance.toss;
let menu: PieMenu | null = null; // right-click pie menu around the pet
let menuPress = { button: 2, x: 0, y: 0, at: 0 };
const MENU_TAP_MS = 350, MENU_TAP_PX = 6; // the press that opened it: hold-release vs. click
let token: Token | null = null;
let aim: Aim | null = null; // pulling the token back, slingshot style
// A planned leap to meet the token in the air; peaks exactly when the token arrives.
let leap: null | { start: number; up: number; height: number; x0: number; x1: number; caught: boolean } = null;
let flash = 0; // seconds of orange "fun" flash left after a catch
// Catches in a row: each one pays more coins (comboMultiplier). A miss, or toss.combo.windowSec
// without a catch, ends it.
const TC = TB.combo;
const combo = { streak: 0, left: 0, pop: 0 }; // left = seconds until it lapses; pop = badge bounce after a catch

function breakCombo() {
  if (combo.streak >= 2) emit("comboBreak");
  combo.streak = 0;
  combo.left = 0;
}

/** Orange "having fun" flash after a catch: one brief flash that fades out (0..1). */
function flashAmount() {
  if (flash <= 0) return 0;
  const f = flash / TB.flashSec;
  return f * f;
}

const pullLength = (k: Token) => Math.hypot(k.pos.x - k.home.x, k.pos.y - k.home.y);

function startToss() {
  if (drag || transit || leap || isSnoozing() || token || aim) return; // one token at a time (tray / hotkey while one is out)
  token = newToken(spawnSpot({ x: petState.x, y: petState.groundY - PET_H / 2 }));
}

function overToken(x: number, y: number) {
  return !!token && !token.flying && token.fade >= 1 && Math.hypot(x - token.pos.x, y - token.pos.y) <= theme.token.radius + TB.grabRadiusPx;
}

function launchToken() {
  if (!token || !aim) return;
  aim = null;
  if (pullLength(token) < TB.minPullPx) return; // barely pulled: the spring just pulls it back home
  const from = { ...token.pos };
  const vel = launchVelocity(token.home, from);
  Object.assign(token, { flying: true, t: 0, launch: from, vel });
  if (drag || transit || petState.air > 0 || petState.fling) return; // busy: can't catch
  const c = findCatch(from, vel, { x: petState.x, y: petState.groundY - FOOT_PAD }, theme.pet.size);
  if (!c) return;
  const up = Math.min(TB.jumpUpSec, c.t);
  leap = { start: performance.now() / 1000 + (c.t - up), up, height: c.jump, x0: petState.x, x1: clampX(c.at.x), caught: false };
  setState("idle", Infinity); // stand still and watch it come
}

function tokenMissed() {
  if (!token) return;
  token.triesLeft--;
  breakCombo();
  if (token.triesLeft <= 0) token = null;
  else Object.assign(token, { flying: false, t: 0, pos: { ...token.home }, spring: { x: 0, y: 0 }, appear: 0, fade: 1, spin: 0 }); // try again
}

function stepToss(dt: number): boolean {
  const now = performance.now() / 1000;
  if (token) {
    token.appear = Math.min(1, token.appear + dt / TB.appearSec);
    if (aim) {
      token.pos = pullTarget(aim); // follows the cursor, stiffening near the pull limit
      token.spring = { x: 0, y: 0 };
    } else if (!token.flying) {
      // let go without throwing: spring back to its rest spot
      const target = token.home;
      const ax = -TB.springStiffness * (token.pos.x - target.x) - TB.springDamping * token.spring.x;
      const ay = -TB.springStiffness * (token.pos.y - target.y) - TB.springDamping * token.spring.y;
      token.spring.x += ax * dt;
      token.spring.y += ay * dt;
      token.pos = { x: token.pos.x + token.spring.x * dt, y: token.pos.y + token.spring.y * dt };
    }
    if (token.flying) {
      token.t += dt;
      token.pos = positionAt(token.launch, token.vel, token.t);
      token.spin += TB.spinPerSec * dt;
      const off = token.pos.y > window.innerHeight + 60 || token.pos.x < -60 || token.pos.x > window.innerWidth + 60;
      if (off && !leap) tokenMissed();
    }
  }
  if (leap && now >= leap.start) {
    const u = (now - leap.start) / leap.up; // 0 → 1 rising, 1 → 2 falling
    if (!leap.caught && petState.state !== "leap") setState("leap", Infinity);
    petState.air = Math.max(0, leap.height * (1 - (u - 1) ** 2));
    petState.x = petState.targetX = leap.x0 + (leap.x1 - leap.x0) * Math.min(1, u);
    if (!leap.caught && u >= 1) {
      leap.caught = true;
      token = null; // got it!
      flash = TB.flashSec;
      setState("catch", TB.catchHoldSec);
      combo.streak++;
      combo.left = TC.windowSec;
      combo.pop = TC.popSec;
      const mult = comboMultiplier(combo.streak);
      say([mult > 1 ? fmt(T.tossCombo as string, { n: mult }) : pick(T.tossCatch as string[])]);
      const coins = feedToken(game, mult); // a caught token is a snack: needs go up, and it pays coins (× the combo)
      showNeedsGain();
      emit("coin", coins); // "+N" in the token's gold: what it paid
      if (mult > 1) emit("combo", mult, -26); // "×N combo!" just above it
      saveGame(game, Date.now());
      updateTray();
    }
    if (u >= 2) {
      petState.air = 0;
      leap = null;
      kickSpring(1, -SP.landKick);
    }
  }
  flash = Math.max(0, flash - dt);
  combo.pop = Math.max(0, combo.pop - dt);
  if (combo.streak && !leap && !(token?.flying)) { // the clock stops while a toss is in the air
    combo.left -= dt;
    if (combo.left <= 0) breakCombo();
  }
  return !!(token || leap || aim || flash > 0);
}

function stepTransit(dt: number) {
  if (!transit) return;
  const fall = () => {
    petState.fallSpeed += B.gravityPxPerSec2 * dt;
    petState.air -= petState.fallSpeed * dt;
  };
  if (transit.phase === "enter" && transit.via) {
    const via = transit.via;
    petState.x += (via.x - petState.x) * (1 - Math.exp(-dt * 20)); // center on the hole
    fall();
    if (petState.air < -PET_FULL_H && transit.minutes) {
      via.opening = false;
      startSnooze(transit.minutes);
    } else if (petState.air < -PET_FULL_H) {
      // fully swallowed: close this portal, open another somewhere on screen above a new ground spot
      via.opening = false;
      const m = PB.edgeMarginPx + PET_HALF_W;
      const gx = leftX() + m + Math.random() * Math.max(0, rightX() - leftX() - 2 * m);
      const minY = PET_H + PB.dropHeightPx + FOOT_PAD + m;
      const gy = minY + Math.random() * Math.max(0, floorY() - minY);
      petState.x = petState.targetX = gx;
      swing.lastX = gx; // teleport, not motion: don't let it kick the swing
      petState.groundY = gy;
      petState.air = PB.dropHeightPx;
      petState.fallSpeed = 0;
      transit = { phase: "gap", wait: PB.gapSec }; // a beat of nothing before the exit portal opens
    }
  } else if (transit.phase === "gap") {
    transit.wait -= dt;
    if (transit.wait <= 0) {
      const drop = transit.drop ?? PB.dropHeightPx;
      exit = openPortal(petState.x, petState.groundY - FOOT_PAD - drop);
      transit = { phase: "exit", wait: PB.exitDelaySec, drop, arrive: transit.arrive };
    }
  } else if (transit.phase === "exit") {
    // keeps falling after the exit portal has closed (long drops, e.g. the entry screen's)
    if (transit.wait > 0) {
      transit.wait -= dt;
      return;
    }
    fall();
    if (exit?.opening && petState.air + PET_FULL_H < (transit.drop ?? PB.dropHeightPx)) exit.opening = false; // fully out
    if (petState.air <= 0) {
      petState.air = petState.fallSpeed = 0;
      const arrived = transit.arrive;
      transit = null;
      if (exit) exit.opening = false;
      if (!arrived) settleAt(petState.x, petState.groundY);
      setState("land", B.landSec);
      kickSpring(1, -SP.landKick);
    }
  }
}

/** Gone for `minutes`: hidden, back at its old spot, until the snooze runs out (survives restarts). */
function startSnooze(minutes: number) {
  transit = null;
  game.snoozeUntil = Date.now() + minutes * 60_000;
  petState.x = petState.targetX = home.x;
  petState.groundY = home.y;
  petState.air = petState.fallSpeed = 0;
  setState("sleep", Infinity);
  saveGame(game, Date.now());
  updateTray();
}

/** Snooze over: drop back out of a portal above its old spot. */
function wakeUp() {
  game.snoozeUntil = 0;
  dropIn(0);
  saveGame(game, Date.now());
}
/** Arrive by falling out of a portal `drop` px above (x, groundY), after `delaySec` of nothing. */
function dropIn(delaySec: number, drop = PB.dropHeightPx, x = home.x, groundY = home.y) {
  petState.x = petState.targetX = clampX(x);
  petState.groundY = groundY;
  petState.air = drop;
  petState.fallSpeed = 0;
  swing.lastX = petState.x;
  transit = { phase: "gap", wait: delaySec, drop, arrive: true };
}
// On launch the pet drops in through a portal instead of popping into view (unless it's away snoozing).
// The very first launch (or VITE_PET_INTRO=1) plays the entry screen first, and the portal opens under its title.
/** Entry screen, then the pet drops out of a portal under its title onto the bottom edge. */
async function playIntro() {
  document.querySelector(".intro")?.remove(); // replaying mid-intro: start over
  const intro = await startIntro();
  const ground = floorY(); // always lands on the floor
  dropIn(intro.portalInSec, Math.max(PB.dropHeightPx, ground - FOOT_PAD - intro.portalY), intro.portalX, ground);
}
if (loaded.fresh || import.meta.env.VITE_PET_INTRO === "1") await playIntro();
else if (!isSnoozing()) dropIn(PB.launchDelaySec);

/** Remember where the pet ended up (it stays and wanders around there). */
function settleAt(x: number, y: number) {
  home.x = x;
  home.y = y;
  game.place = { ...home };
  saveGame(game, Date.now());
}

/** Mask for the pet while it passes through a portal, in pet-canvas coordinates. */
function portalView(): { mask: (PortalShape & { keep: "above" | "below" }) | null } {
  const p = transit?.phase === "enter" ? (transit.via ?? null) : transit?.phase === "exit" ? exit : null;
  if (!p) return { mask: null };
  const shape = portalShape(p);
  const local = { ...shape, x: p.x - (petState.x - CANVAS_W / 2), y: p.y - (petState.groundY - GROUND - canvasLift()) };
  return { mask: { ...local, keep: transit!.phase === "enter" ? "above" : "below" } };
}

// ---- floating emotes (e.g. a heart when petted): detached from the pet, drift up, wiggle, fade --
const PB2 = balance.particles;
const particles: { id: string; text: string; x: number; y: number; t: number; phase: number }[] = [];

/** `n` fills a "{n}" in the glyph (e.g. "+{n}" coins); `dy` shifts it up/down from the pet's head. */
function emit(id: string, n?: number, dy = 0) {
  const P = theme.particles[id];
  if (!P) return;
  const p = theme.pet;
  const headY = petState.groundY - FOOT_PAD - petState.air - p.size * p.body.height;
  const text = fmt(P.glyph, { n: n ?? 1 });
  particles.push({ id, text, x: petState.x + p.size * 0.35, y: headY + dy, t: 0, phase: Math.random() * Math.PI * 2 });
}

function stepParticles(dt: number) {
  for (const q of particles) q.t += dt;
  for (let i = particles.length - 1; i >= 0; i--) if (particles[i].t >= PB2.lifeSec) particles.splice(i, 1);
}

function drawParticles(c: CanvasRenderingContext2D) {
  for (const q of particles) {
    const P = theme.particles[q.id];
    const u = q.t / PB2.lifeSec;
    const rise = PB2.risePx * (1 - Math.pow(1 - u, 2)); // ease out
    const x = q.x + Math.sin(q.phase + q.t * Math.PI * 2 * PB2.wiggleHz) * PB2.wigglePx;
    const pop = Math.min(1, q.t / 0.12); // quick pop-in
    c.save();
    c.globalAlpha = 1 - u * u;
    c.translate(x, q.y - rise);
    c.scale(pop, pop);
    c.font = `bold ${P.size}px -apple-system, sans-serif`;
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.lineWidth = 3;
    c.lineJoin = "round";
    c.strokeStyle = P.outline ?? "#ffffff";
    c.strokeText(q.text, 0, 0);
    c.fillStyle = P.color;
    c.fillText(q.text, 0, 0);
    c.restore();
  }
}

// ---- snow: now and then a short flurry falls around a pet wearing a snowy item (the Santa hat) ----
const SNOW = balance.snow;
const flakes: { x: number; y: number; floor: number; vy: number; r: number; phase: number; t: number }[] = [];
let nextFlurryAt = performance.now() + randBetween(SNOW.firstSec) * 1000;
let flurryUntil = 0, toSpawn = 0;

function startFlurry() {
  flurryUntil = performance.now() + randBetween(SNOW.durationSec) * 1000;
}

function stepSnow(dt: number, here: boolean) {
  const now = performance.now();
  if (now >= nextFlurryAt) {
    nextFlurryAt = now + randBetween(SNOW.everySec) * 1000;
    if (here && currentOutfit().snow) startFlurry();
  }
  if (now < flurryUntil && here && currentOutfit().snow) {
    const P = theme.pet;
    const top = petState.groundY - FOOT_PAD - P.size * (P.body.height + P.headroom) - SNOW.abovePx;
    for (toSpawn += dt * SNOW.flakesPerSec; toSpawn >= 1; toSpawn--) {
      flakes.push({
        x: petState.x + (Math.random() * 2 - 1) * SNOW.halfWidthPx,
        y: top - Math.random() * 20,
        floor: petState.groundY - Math.random() * 6,
        vy: randBetween(SNOW.fallPxPerSec),
        r: randBetween(SNOW.radiusPx),
        phase: Math.random() * Math.PI * 2,
        t: 0,
      });
    }
  } else toSpawn = 0;
  for (const f of flakes) (f.t += dt), (f.y += f.vy * dt);
  for (let i = flakes.length - 1; i >= 0; i--) if (flakes[i].y >= flakes[i].floor) flakes.splice(i, 1);
}

function drawSnow(c: CanvasRenderingContext2D) {
  c.save();
  c.fillStyle = theme.snow.color;
  c.strokeStyle = theme.snow.outline;
  c.lineWidth = 1;
  for (const f of flakes) {
    const x = f.x + Math.sin(f.phase + f.t * Math.PI * 2 * SNOW.swayHz) * SNOW.swayPx;
    c.globalAlpha = Math.min(1, f.t / 0.4, (f.floor - f.y) / 12); // fade in at the top, out just above the floor
    c.beginPath();
    c.arc(x, f.y, f.r, 0, Math.PI * 2);
    c.fill();
    c.stroke();
  }
  c.restore();
}

// ---- stats panel: fades + slides in on hover (or briefly after a feed), out otherwise ------
const hud = { value: 0 };
let hudPeekUntil = 0; // performance.now() ms: show the panel without hover, so a feed's bars can be seen filling
function stepHud(dt: number): boolean {
  const target = (hovered || performance.now() < hudPeekUntil) && !drag && !menu && !transit && !petState.air && !petState.fling ? 1 : 0;
  const step = dt / B.hudFadeSec;
  hud.value = target > hud.value ? Math.min(1, hud.value + step) : Math.max(0, hud.value - step);
  return hud.value !== target;
}

// ---- need bars: they spring to the real value (overshoot, settle) instead of jumping ------------
const NB = B.needBars;
const bars: Record<string, { value: number; velocity: number; delay: number }> = Object.fromEntries(
  NEED_IDS.map((id) => [id, { value: game.needs[id], velocity: 0, delay: 0 }]),
);
const shownNeeds: Record<string, number> = Object.fromEntries(NEED_IDS.map((id) => [id, game.needs[id]]));

/** Call after a feed raised the needs: peek the stats panel and fill the bars one after another. */
function showNeedsGain() {
  hudPeekUntil = performance.now() + NB.peekSec * 1000;
  NEED_IDS.forEach((id, i) => (bars[id].delay = i * NB.staggerSec));
}

function stepNeedBars(dt: number): boolean {
  // a feed's fill waits until the panel is fully in view, so it isn't spent while hidden
  if (hud.value < 1 && performance.now() < hudPeekUntil) return true;
  let moving = false;
  for (const id of NEED_IDS) {
    const b = bars[id], target = game.needs[id];
    if (b.delay > 0) {
      b.delay -= dt;
      moving = true;
    } else {
      b.velocity += (-NB.stiffness * (b.value - target) - NB.damping * b.velocity) * dt;
      b.value += b.velocity * dt;
      if (Math.abs(b.value - target) < 1e-3 && Math.abs(b.velocity) < 1e-2) (b.value = target), (b.velocity = 0);
      else moving = true;
    }
    shownNeeds[id] = b.value;
  }
  return moving;
}

// ---- render loop --------------------------------------------------------------
// Idle animation runs at the low renderFps; while dragging or springing, every display frame is drawn.
let lastFrame = performance.now();
let lastDraw = 0;
function renderLoop(t: number) {
  requestAnimationFrame(renderLoop);
  if (overDock && !drag && !transit && !petState.fling && !petState.air && petState.fallSpeed === 0) setOverDock(false); // landed
  // Simulate the real time since the last frame (up to 0.5 s, e.g. after system sleep) in small
  // slices, so a throttled or janky frame rate never turns falls and springs into slow motion.
  const elapsed = Math.min((t - lastFrame) / 1000, 0.5);
  lastFrame = t;
  let springing = false, hudMoving = false, barsMoving = false, portals = false, tossing = false, swinging = false, flinging = false, squashing = false;
  for (let left = elapsed; ; ) {
    const step = Math.min(left, 1 / 60);
    left -= step;
    springing = stepSpring(step);
    stepAir(step);
    flinging = stepFling(step);
    swinging = stepSwing(step);
    squashing = stepSquash(step);
    if (drag?.moved) followCursor(step);
    hudMoving = stepHud(step);
    barsMoving = stepNeedBars(step);
    portals = stepPortals(step);
    tossing = stepToss(step);
    if (left <= 1e-6) break;
  }
  const dt = elapsed;
  const P = theme.pet;
  const headY = petState.groundY - FOOT_PAD - petState.air - P.size * (P.body.height + P.headroom) - 10;
  const petHere = !isSnoozing() && !transit && !drag && !petState.air;
  stepBoard(dt, petState.x, headY, petHere && !shopOpen()); // headlines wait while shopping
  stepShop(petState.x, headY);
  const bodyH = P.size * P.body.height;
  stepChangelog(petState.x, petState.groundY - FOOT_PAD - petState.air - bodyH / 2, P.size * 0.5, headY, petHere);
  stepShortcuts(petState.x, headY);
  if (menu && !stepMenu(menu, dt)) menu = null;
  drawFx(portals || tossing);
  stepNotes(petHere);
  stepParticles(dt);
  stepSnow(dt, petHere);
  if (menu || particles.length || flakes.length || uiDirty) {
    uiCtx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    drawSnow(uiCtx);
    drawParticles(uiCtx);
    if (menu) drawMenu(uiCtx, menu, (action) =>
      action === "refill" ? game.currency >= balance.refill.cost
      : action === "board" ? game.currency >= balance.board.postCost
      : true);
    uiDirty = !!menu || particles.length > 0 || flakes.length > 0;
  }
  if (!springing && !hudMoving && !barsMoving && !portals && !tossing && !swinging && !flinging && !squashing && !menu && !particles.length && !drag && !petState.air && t - lastDraw < 1000 / balance.renderFps) return;
  renderFrame(t, (t - lastDraw) / 1000);
  lastDraw = t;
}
requestAnimationFrame(renderLoop);

function renderFrame(t: number, dt: number) {
  // Pick-up/drop reactions: lift → held while carried, land → idle after the drop.
  if (Date.now() >= petState.nextDecision) {
    if (petState.state === "lift") setState("held", Infinity);
    else if (petState.state === "land") setState("idle");
  }
  if (petState.state === "walk") {
    const dx = petState.targetX - petState.x;
    const step = B.walkSpeedPxPerSec * dt;
    if (Math.abs(dx) <= step) {
      petState.x = petState.targetX;
      setState("idle");
    } else petState.x += Math.sign(dx) * step;
  }
  if (bubble && Date.now() > bubble.until) bubble = null;
  canvas.style.visibility = transit?.phase === "gap" || isSnoozing() ? "hidden" : "visible"; // away: between portals / snoozing
  positionCanvas();
  draw(ctx, {
    state: petState.state, facing: petState.facing, needs: shownNeeds, needVelocity: Object.fromEntries(NEED_IDS.map((id) => [id, bars[id].velocity])), currency: game.currency, name: game.name,
    bubble: bubble?.lines ?? null, hud: hud.value, scale: spring.value, air: petState.air - canvasLift(), swing: swing.angle, squash: squash.value,
    // raised canvas: the real ground is below it, and the shadow is faint that high anyway
    // no shadow while hanging over the Dock: there's no floor under it there
    shadow: transit?.phase !== "enter" && canvasLift() === 0 && petState.groundY <= floorY() + 0.5, ...portalView(),
    flash: flashAmount(),
    outfit: currentOutfit(),
    outlineColor: petOutline(),
  }, Math.max(0, t - petState.since) / 1000); // since can be a hair after this frame's timestamp
}

// ---- click-through except over the pet --------------------------------------------
// The native side reports the cursor in the window's own points, so unplugging a screen (which
// changes the primary screen and the scales under us) can't throw the pet's click target off.
let ignoring = true;
let pollingSince = 0; // a poll stuck on a call that never answers (mid display change) stops blocking after a second

// ---- the screen changed (display plugged in/out, resolution, scaling, Dock): the native side refits
// the window, and everything sized or clamped to the old window follows ----
let lastFloor = floorY();
// Resize, Dock and screen-move notices can arrive together; handle them one at a time so each sees the
// floor the previous one left (a half-updated floor would otherwise lose track of who stood on it).
let screenQueue = Promise.resolve();
const onScreenChange = () => (screenQueue = screenQueue.then(fitToScreen, fitToScreen));
async function fitToScreen() {
  await readInsets();
  refitCanvases();
  await win.setIgnoreCursorEvents(ignoring).catch(() => {}); // the window moved screens: say again whether it takes clicks
  const wasFloor = lastFloor;
  lastFloor = floorY();
  // standing on the floor stays on the floor; anywhere else just gets pulled back on screen
  const reground = (y: number) => (y >= wasFloor - 1 ? lastFloor : clampY(y));
  home.x = clampX(home.x);
  home.y = reground(home.y);
  if (game.place && (game.place.x !== home.x || game.place.y !== home.y)) {
    game.place = { ...home }; // so the next launch on this screen starts here too
    saveGame(game, Date.now());
  }
  petState.x = clampX(petState.x);
  petState.targetX = clampX(petState.targetX);
  petState.groundY = reground(petState.groundY);
  if (token && !token.flying) {
    const m = 40;
    token.home = { x: Math.min(Math.max(token.home.x, leftX() + m), rightX() - m), y: Math.min(Math.max(token.home.y, m), floorY() - m) };
    token.pos = { ...token.home };
  }
  if (pickerOpen()) closePicker();
  keepPanelsOnScreen();
  fxDirty = uiDirty = true;
  lastDraw = 0; // redraw the pet right away
}
window.addEventListener("resize", () => void onScreenChange());
void listen("screen-changed", () => void onScreenChange()); // the Dock moved or resized
void win.onScaleChanged(() => void onScreenChange());

function overPet(clientX: number, clientY: number) {
  if (isSnoozing() || transit) return false;
  const box = petBox();
  const left = petState.x - CANVAS_W / 2 + box.x;
  const top = petState.groundY - GROUND + box.y - petState.air;
  return clientX >= left && clientX <= left + box.w && clientY >= top && clientY <= top + box.h;
}

setInterval(async () => {
  const now = performance.now();
  if (now - pollingSince < 1000) return;
  pollingSince = now;
  try {
    const [x, y] = await invoke<[number, number]>("cursor_in_window");
    const over = overPet(x, y);
    hovered = over;
    const tokenHover = overToken(x, y);
    const boardHover = boardActive() && overBoard(x, y);
    const shopHover = overPhoto(x, y) || overShop(x, y) || overPicker(x, y) || overChangelog(x, y);
    const wantInput = over || tokenHover || boardHover || shopHover || panelDragging() || drag !== null || aim !== null || (menu !== null && !menu.closing); // keep mouse events for whole drags
    if (wantInput === ignoring) {
      await win.setIgnoreCursorEvents(!wantInput); // flip the flag only once it took, so a failed call is retried
      ignoring = !wantInput;
    }
  } finally {
    pollingSince = 0;
  }
}, 50);

/** Offset from the cursor (grab point) to the pet's ground point, for a given scale and lift height. */
function grabOffset(scale: number, air: number) {
  const p = theme.pet;
  return {
    dx: -p.grabAnchor.x * p.size * scale,
    dy: (p.body.height - p.grabAnchor.y) * p.size * scale + FOOT_PAD + air,
  };
}

// ---- the Dock: a carried pet may hang over it (the window goes above the Dock meanwhile), and when
// let go there it hops up out of it onto the floor, which is the Dock's top edge ----
let overDock = false;
function setOverDock(on: boolean) {
  if (on === overDock) return;
  overDock = on;
  void invoke("set_over_dock", { on });
}

/** Let go below the floor (over the Dock): same spot on screen, measured from the floor, plus a hop. */
function hopOutOfDock() {
  const below = petState.groundY - floorY();
  if (below <= 0) return;
  petState.groundY -= below;
  petState.air -= below;
  if (petState.air < B.dockHopPx) {
    const rise = Math.sqrt(2 * B.gravityPxPerSec2 * (B.dockHopPx - petState.air)); // peaks dockHopPx above the floor
    petState.fallSpeed = Math.min(petState.fallSpeed, -rise);
  }
}

/**
 * Hang the pet from the cursor by the theme's grab point, wherever it was grabbed:
 * the grab offset eases to that point (grabSnapPerSec), then stays locked.
 */
function followCursor(dt: number) {
  if (!drag) return;
  const { dx: targetDx, dy: targetDy } = grabOffset(spring.value, petState.air);
  const k = 1 - Math.exp(-dt * B.grabSnapPerSec);
  drag.dx += (targetDx - drag.dx) * k;
  drag.dy += (targetDy - drag.dy) * k;
  const freeX = clampCarriedX(drag.cx + drag.dx);
  const freeY = clampCarriedY(drag.cy + drag.dy, petState.air);
  // Cursor near a drop mark: ease the pet so it hangs right over that portal (at that notch's height).
  let best: SnapTarget | null = null;
  let bestD: number = PB.snapRadiusPx;
  for (const tg of snapTargets()) {
    const m = markOf(tg);
    const d = Math.hypot(drag.cx - m.x, drag.cy - m.y);
    if (d < bestD) (best = tg), (bestD = d);
  }
  if (best) {
    if (snapTo && snapTo.portal !== best.portal) snap = 0; // switching portals: ease in afresh
    snapTo = best;
  }
  snap += ((best ? 1 : 0) - snap) * (dt > 0 ? 1 - Math.exp(-dt * PB.snapPerSec) : 0);
  if (!best && snap < 0.01) snapTo = null;
  const sp = snapTo?.portal;
  petState.x = petState.targetX = sp ? freeX + (sp.x - freeX) * snap : freeX;
  petState.groundY = sp ? freeY + (sp.y - freeY) * snap : freeY;
  positionCanvas();
}

// ---- press = pick it up; release in place = pet it; drag = move it somewhere else ---------

// No selection highlight or native drag, e.g. on double-click or click-and-drag.
for (const ev of ["selectstart", "dragstart", "dblclick"]) window.addEventListener(ev, (e) => e.preventDefault());

window.addEventListener("contextmenu", (e) => e.preventDefault()); // no browser right-click menu

canvas.addEventListener("mousedown", (e) => {
  e.preventDefault();
  if (transit || leap || drag || aim || !overPet(e.clientX, e.clientY)) return;
  if (e.button === 2 || (e.button === 0 && e.ctrlKey)) {
    // right button (or ctrl-click): pie menu centered on the pet's body; release over a slot to
    // pick it, or release without moving and it stays open to click one
    const p = theme.pet;
    menu = openMenu({ x: petState.x, y: petState.groundY - FOOT_PAD - petState.air - p.size * p.body.height * 0.5 });
    menu.cursor = { x: e.clientX, y: e.clientY };
    menuPress = { button: e.button, x: e.clientX, y: e.clientY, at: performance.now() };
    return;
  }
  if (e.button !== 0 || menu) return;
  petState.onLand = null;
  petState.fallSpeed = 0;
  petState.fling = null;
  dragTrail.length = 0;
  drag = { dx: petState.x - e.clientX, dy: petState.groundY - e.clientY, startX: e.clientX, startY: e.clientY, cx: e.clientX, cy: e.clientY, moved: false };
  document.body.style.cursor = "grabbing";
  setState("lift", B.liftSec);
  kickSpring(SP.liftScale, SP.liftKick);
});

// An open (clicked, not held) pie menu takes the next click: on a slot picks it, anywhere else closes.
window.addEventListener("mousedown", (e) => {
  if (!menu || !menu.sticky || menu.closing) return;
  e.preventDefault();
  e.stopPropagation();
  menu.cursor = { x: e.clientX, y: e.clientY };
  pickSlot(slotAction(hoveredSlot(menu)), e.altKey);
}, true);
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !menu) closePhoto();
  if (e.key === "Escape" && menu && !menu.closing) pickSlot("");
});

/** `edit` (⌥ held): change the slot (a shortcut's target, any slot's keyboard shortcut) instead of running it. */
function pickSlot(action: string, edit = false) {
  if (!menu) return;
  menu.closing = true;
  document.body.style.cursor = "default";
  runAction(action, edit);
}

/** Run a pie-menu action: picked from the menu, or its keyboard shortcut was pressed. */
function runAction(action: string, edit = false) {
  if (!action) return;
  const sc = shortcutSlot(action);
  if (sc !== null) {
    if (edit || !game.shortcuts[sc]) closePhoto(), closeShop(), closeComposer(), closeFeed(), closeChangelog(); // the picker opens: one panel at a time
    return pickShortcut(sc, edit);
  }
  if (edit) {
    closePhoto(), closeShop(), closeComposer(), closeFeed(), closeChangelog();
    return openKeyPanel(action, actionName(action));
  }
  if (action === "board" || action === "feed" || action === "shop" || action === "photo") {
    closePhoto(), closePicker(), closeChangelog();
  }
  if (action === "board" || action === "feed") closeShop(); // one panel at a time
  if (action === "photo") {
    closeShop(), closeComposer(), closeFeed();
    openPhoto(game, currentOutfit(), petState);
    void win.setFocus();
  } else if (action === "toss") startToss();
  else if (action === "board") compose();
  else if (action === "refill") feedPet();
  else if (action === "feed") openFeed();
  else if (action === "shop") {
    closeComposer();
    closeFeed();
    openShop();
  }
}

// Token: press on it, pull back, let go to launch (capture phase so it wins over the pet).
window.addEventListener("mousedown", (e) => {
  if (e.button !== 0 || menu || overPhoto(e.clientX, e.clientY) || !overToken(e.clientX, e.clientY) || !token) return;
  e.preventDefault();
  e.stopPropagation();
  aim = { from: { ...token.home }, to: { x: e.clientX, y: e.clientY } };
  document.body.style.cursor = "grabbing";
}, true);

window.addEventListener("mousemove", (e) => {
  if (menu && !menu.closing) {
    menu.cursor = { x: e.clientX, y: e.clientY };
    document.body.style.cursor = slotAction(hoveredSlot(menu)) ? "pointer" : "default";
    return;
  }
  if (aim) {
    aim.to = { x: e.clientX, y: e.clientY };
    document.body.style.cursor = "grabbing";
    return;
  }
  const grabbable = overPet(e.clientX, e.clientY) || overToken(e.clientX, e.clientY);
  document.body.style.cursor = drag ? "grabbing" : grabbable ? "grab" : "default";
  if (!drag) return;
  if (!drag.moved && Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < B.dragThresholdPx) return;
  if (!drag.moved) {
    // first real drag movement (not a tap): open a portal nearby to drop it into
    const spot = randomSpotNear(petState.x, petState.groundY);
    entry = openPortal(spot.x, spot.y);
    // the hole sits just below the screen edge: only its beam rises into view
    snoozer = openPortal(rightX() - SN.paddingRightPx, window.innerHeight + SN.belowScreenPx);
    setOverDock(true); // carried: may hang over the Dock
  }
  drag.moved = true;
  drag.cx = e.clientX;
  drag.cy = e.clientY;
  const now = performance.now();
  dragTrail.push({ t: now, x: e.clientX, y: e.clientY });
  while (dragTrail.length && now - dragTrail[0].t > TH.sampleMs * 2) dragTrail.shift();
  followCursor(0);
});

window.addEventListener("mouseup", (e) => {
  if (menu && !menu.closing && !menu.sticky && e.button === menuPress.button) {
    const slot = hoveredSlot(menu);
    const tap = performance.now() - menuPress.at < MENU_TAP_MS && Math.hypot(e.clientX - menuPress.x, e.clientY - menuPress.y) < MENU_TAP_PX;
    if (tap || slot === null) {
      menu.sticky = true; // a click, not a hold: keep it open and let the next click choose
      document.body.style.cursor = "default";
    } else pickSlot(slotAction(slot), e.altKey);
    return;
  }
  if (e.button !== 0) return;
  if (aim) {
    launchToken();
    document.body.style.cursor = "default";
    return;
  }
  if (!drag) return;
  const wasDrag = drag.moved;
  drag = null;
  document.body.style.cursor = "grab";
  const target = snap > 0.5 ? snapTo : null;
  snap = 0;
  snapTo = null;
  const into = target ?? (wasDrag && entry && inPortal(entry, petState.x, petState.groundY)
    ? { portal: entry, air: 0, minutes: 0, notch: 0 } : null);
  if (wasDrag && into) {
    // Dropped into a portal: fall through it (feet start at the portal's plane).
    for (const p of [entry, snoozer]) if (p && p !== into.portal) p.opening = false;
    petState.groundY = into.portal.y + FOOT_PAD;
    petState.fallSpeed = 0;
    petState.onLand = null;
    transit = { phase: "enter", wait: 0, via: into.portal, minutes: into.minutes };
    return;
  }
  if (entry) entry.opening = false;
  if (snoozer) snoozer.opening = false;
  const v = wasDrag ? releaseVelocity(performance.now()) : { x: 0, y: 0 };
  if (Math.hypot(v.x, v.y) * TH.carry >= TH.minSpeed) {
    // thrown: it keeps a bit of the swing, hops up if flung upward, and settles wherever it skids to
    petState.fling = { vx: clampAbs(v.x * TH.carry, TH.maxSpeed) };
    petState.fallSpeed = Math.max(-TH.maxUpSpeed, Math.min(TH.maxSpeed, v.y * TH.carry));
    hopOutOfDock();
    // a thrown pet lands a bit below where it was let go (harder throw = lower), as if there were a floor
    // in front of it; lifting it by the same amount keeps it in place, so only the shadow moves down
    const [lo, hi] = TH.landLowerPx;
    const power = Math.min(1, Math.hypot(v.x, v.y) * TH.carry / TH.maxSpeed);
    const ground = clampY(petState.groundY + lo + (hi - lo) * power);
    petState.air += ground - petState.groundY;
    petState.groundY = ground;
    // no longer held: drop the pick-up pop and the held outline right away, fly in the open-mouthed pose
    setState("leap", Infinity);
    kickSpring(1, 0);
  } else if (wasDrag) {
    hopOutOfDock();
    settleAt(petState.x, petState.groundY); // the shadow marks where it will land
  }
  // Let go: it falls to its shadow, then lands (and reacts, if this was a tap).
  const thrown = petState.fling !== null;
  petState.onLand = () => {
    if (thrown) return setState("idle"); // the squash spring is the landing feedback
    setState("land", B.landSec);
    kickSpring(1, -SP.landKick);
    if (wasDrag) return;
    if (pet(game, Date.now())) {
      setState("happy", B.happyDurationSec);
      say([pick(T.click as string[])]);
      emit("pet");
    } else say([T.clickCooldown]);
  };
  if (!petState.air && petState.fallSpeed >= 0) {
    const land = petState.onLand; // already on the ground: land right away
    petState.onLand = null;
    land();
  }
});

// ---- tray ---------------------------------------------------------------------
const appVersion = await getVersion().catch(() => "?");
let updateChecking = false;
function updateTray() {
  const vars = { currency: theme.currency.name, cost: balance.refill.cost };
  invoke("update_tray", {
    lines: [
      fmt(T.trayCurrency, { ...vars, amount: Math.floor(game.currency), mult: multiplier(game).toFixed(2) }),
      ...NEED_IDS.map((id) => fmt(T.trayNeed, { name: theme.needs[id].name, pct: Math.round(game.needs[id] * 100) })),
      isSnoozing()
        ? fmt(T.traySnoozing, { pet: game.name, left: formatDuration(Math.max(60, (game.snoozeUntil - Date.now()) / 1000)) })
        : fmt(T.trayState, { pet: game.name, state: T.stateNames[petState.state] }),
    ],
    refill: fmt(T.refillAction, vars),
    refillEnabled: game.currency >= balance.refill.cost,
    toss: fmt(T.tossAction, { token: T.tokenName }),
    wake: fmt(T.wakeAction, { pet: game.name }),
    wakeEnabled: isSnoozing(),
    rename: fmt(T.renameAction, { pet: game.name }),
    update: updateChecking ? T.updateChecking : fmt(T.updateAction, { version: appVersion }),
    updateEnabled: !updateChecking,
    changelog: T.changelogAction,
    restart: T.restartAction,
    quit: T.quitAction,
    screen: T.screenMenu ?? "Show on Screen",
  });
}
updateTray();

/** Feed & pamper: from the tray menu or the pie menu. */
function feedPet() {
  if (refill(game)) {
    showNeedsGain();
    setState("happy", B.happyDurationSec);
    say([T.refilled]);
    saveGame(game, Date.now());
  } else say([fmt(T.refillTooPoor, { currency: speechCurrency })]);
  updateTray();
}
await listen("tray-refill", feedPet);

await listen("tray-toss", () => startToss());
await listen("tray-update", async () => {
  if (updateChecking) return;
  updateChecking = true;
  updateTray();
  const r = await checkNow(() => saveGame(game, Date.now()), (version) => say([fmt(T.updateFound, { version })], 4));
  updateChecking = r.status === "installing"; // stays greyed out until the restart
  updateTray();
  if (r.status === "none") say([fmt(T.updateNone, { version: appVersion })], 3);
  else if (r.status === "failed") say([T.updateFailed], 3);
  else if (r.status === "dev") say([T.updateDev], 3);
  else if (r.status === "installing") say([fmt(T.updateInstalling, { version: r.version })], 3);
});
await listen("tray-changelog", () => openChangelog());
// New name: re-roll from theme.names (never the same one twice in a row); the pet tries it on.
await listen("tray-rename", () => {
  game.name = newName(game.name);
  saveGame(game, Date.now());
  updateTray();
  hudPeekUntil = performance.now() + NB.peekSec * 1000; // the stats panel shows the new name
  if (!isSnoozing() && !transit) {
    setState("happy", B.happyDurationSec);
    say([fmt(T.renamed, { pet: game.name })]);
  }
});

await listen("tray-wake", () => {
  if (isSnoozing() && !transit) wakeUp(); // changed your mind: bring it back now
  updateTray();
});

// Picked another screen in the tray: the overlay moved there; once it has re-laid itself out,
// the pet arrives through a portal (unless it's snoozing, carried, or already between portals).
await listen("screen-moved", () => {
  requestAnimationFrame(() => requestAnimationFrame(async () => {
    await onScreenChange(); // same-size screens don't fire a resize
    if (!isSnoozing() && !transit && !drag) dropIn(0);
  }));
});

await listen("tray-restart", async () => {
  await saveGame(game, Date.now());
  await invoke("restart_app");
});

await listen("tray-quit", async () => {
  await saveGame(game, Date.now());
  await invoke("quit_app");
});

// ---- dev menu (debug builds only: the tray's "Dev" submenu sends these) ------------------
if (import.meta.env.DEV) {
  const lines: string[] = [
    ...T.click, T.clickCooldown, ...T.tossCatch, fmt(T.tossCombo as string, { n: 3 }), T.refilled, fmt(T.refillTooPoor, { currency: speechCurrency }),
  ];
  let nextLine = 0;
  // free to start something new: not mid-drag/toss/portal (a pending arrival can be restarted)
  const idle = () => !drag && !leap && !aim && !token && (!transit || (transit.arrive && transit.phase === "gap"));
  await listen<string>("dev", ({ payload }) => {
    if (payload === "reload") return location.reload();
    if (payload === "say") return say([lines[nextLine++ % lines.length]]);
    if (payload === "snow") return startFlurry();
    if (payload === "whatsnew") {
      game.seenVersion = ""; // as if just updated from before the changelog existed
      return saveGame(game, Date.now()).then(() => location.reload());
    }
    if (payload === "coins") {
      game.currency += 100; // shop testing
      saveGame(game, Date.now());
      return updateTray();
    }
    if (payload === "hungry") {
      for (const id of NEED_IDS) game.needs[id] = 0.15 + Math.random() * 0.3; // something to refill
      game.currency += balance.refill.cost;
      return updateTray();
    }
    if (payload === "away") {
      const before = Object.fromEntries(NEED_IDS.map((id) => [id, 1]));
      const after = Object.fromEntries(NEED_IDS.map((id, i) => [id, 0.75 - i * 0.12]));
      return sayAwaySummary(65 * 60, 162, before, after);
    }
    if (!idle()) return;
    if (payload === "intro" || payload === "dropIn") {
      game.snoozeUntil = 0;
      bubble = null;
      if (payload === "intro") playIntro();
      else dropIn(0.3);
    } else if (payload === "snooze" && !isSnoozing()) startSnooze(10 / 60); // wakes on the next tick after 10 s
    updateTray();
  });
}

window.addEventListener("beforeunload", () => saveGame(game, Date.now()));

// Message board: headlines from every pet's owner, shown as a tiny front page above the pet.
startBoard({
  state: game.board,
  save: () => saveGame(game, Date.now()),
  canTalk: () => !isSnoozing() && !transit,
  notify: (line) => {
    setState("happy", B.happyDurationSec);
    say([line], 4);
  },
  coins: () => game.currency,
  spend: (amount) => {
    game.currency = Math.max(0, game.currency - amount);
    saveGame(game, Date.now());
    updateTray();
  },
  focusWindow: () => win.setFocus(),
});

// Shop: skins and accessories bought with coins; whatever is worn is drawn on the pet.
startShop({
  state: game.shop,
  coins: () => game.currency,
  spend: (amount) => {
    game.currency = Math.max(0, game.currency - amount);
    updateTray();
  },
  save: () => saveGame(game, Date.now()),
  bought: () => {
    setState("happy", B.happyDurationSec);
    say([pick(T.shop.bought as string[])]);
    emit("pet");
  },
  focusWindow: () => win.setFocus(),
});

// Pie-menu shortcuts: launch an app or a website, lock the screen, screenshot to the clipboard.
startShortcuts({
  list: game.shortcuts,
  save: () => saveGame(game, Date.now()),
  focusWindow: () => win.setFocus(),
  failed: () => say([T.shortcuts.failed]),
});

// Keyboard shortcuts for pie-menu items, system-wide. The pet's own actions wait while it's away.
startHotkeys({
  map: game.hotkeys,
  save: () => saveGame(game, Date.now()),
  run: (action) => {
    if (shortcutSlot(action) === null && (isSnoozing() || transit)) return;
    runAction(action);
  },
});

// What's new: after an update, a button beside the pet opens the changelog (the tray has it any time).
const updatedTo = startChangelog(
  {
    seen: () => game.seenVersion,
    markSeen: (v) => {
      game.seenVersion = v;
      saveGame(game, Date.now());
    },
    focusWindow: () => win.setFocus(),
    opened: () => (closePhoto(), closeShop(), closeComposer(), closeFeed(), closePicker()),
  },
  appVersion,
  loaded.fresh,
);
if (updatedTo) {
  // after the "while you were away" summary, if there is one
  setTimeout(() => {
    if (isSnoozing() || transit) return;
    setState("happy", B.happyDurationSec);
    say((T.changelogAnnounce as string[]).map((line) => fmt(line, { version: updatedTo })), 5);
  }, bubbleLeftMs() + 2500);
}

// New versions install themselves, but only restart while nobody is playing with the pet.
startUpdates(
  () => !!(drag || transit || menu || token || aim || leap || boardBusy() || photoOpen() || shopOpen() || pickerOpen() || changelogOpen()),
  () => saveGame(game, Date.now()),
);
