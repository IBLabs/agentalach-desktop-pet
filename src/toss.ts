// Token toss minigame: a token appears somewhere on screen; pull it back like a slingshot and
// let go to launch it. If its arc passes near (or a bit above) the pet, the pet leaps to catch it.
import { floorY, leftX, rightX } from "./screen";
import { balance, drawLogo, theme } from "./config";

const TB = balance.toss;

export interface Vec { x: number; y: number }

export interface Token {
  home: Vec; // where it sits waiting to be thrown
  pos: Vec;
  launch: Vec; // where it was let go
  vel: Vec; // launch velocity, px/s
  flying: boolean;
  t: number; // seconds since launch (position is computed exactly from launch + vel + t)
  spring: Vec; // velocity of the spring that holds it to the cursor / its rest spot while not flying
  appear: number; // 0..1 pop-in amount (fade + scale up)
  fade: number; // 1 = visible, fades to 0 after a miss
  spin: number; // radians, for the coin-flip look
  triesLeft: number;
}

export interface Aim { from: Vec; to: Vec } // drag start (token home) and current cursor

export function newToken(at: Vec): Token {
  return {
    home: { ...at }, pos: { ...at }, launch: { ...at }, vel: { x: 0, y: 0 }, flying: false, t: 0, spring: { x: 0, y: 0 },
    appear: 0, fade: 1, spin: 0, triesLeft: TB.attempts,
  };
}

/** Random spot on screen, at least spawnMinDistPx away from the pet. */
export function spawnSpot(pet: Vec): Vec {
  const m = TB.spawnMarginPx;
  const left = leftX() + m, right = rightX() - m, bottom = floorY() - m; // never over the Dock
  for (let i = 0; i < 40; i++) {
    const p = { x: left + Math.random() * (right - left), y: m + Math.random() * (bottom - m) };
    if (Math.hypot(p.x - pet.x, p.y - pet.y) >= TB.spawnMinDistPx) return p;
  }
  return { x: pet.x < (left + right) / 2 ? right : left, y: bottom / 2 };
}

/**
 * Where the token sits while you pull it. It follows the cursor 1:1 at first, then resists more
 * and more as it nears maxPullPx, like a spring reaching its limit (it never goes past it).
 */
export function pullTarget(a: Aim): Vec {
  const dx = a.to.x - a.from.x, dy = a.to.y - a.from.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return { ...a.from };
  // Near a screen edge the cursor can't move far enough, so stretch the pull: reaching the edge
  // counts as a full pull, and the token itself may go past the edge.
  const ux = dx / len, uy = dy / len;
  const raw = len * Math.max(1, (TB.maxPullPx * TB.edgeFullPull) / Math.max(1, roomToEdge(a.from, ux, uy)));
  const free = TB.maxPullPx * TB.freePullFraction; // pulls freely up to here
  const room = TB.maxPullPx - free;
  const eased = raw <= free ? raw : free + room * Math.tanh((raw - free) / room);
  return { x: a.from.x + ux * eased, y: a.from.y + uy * eased };
}

/** Distance from p along direction (ux, uy) to the edge of the screen (a few px inside it). */
function roomToEdge(p: Vec, ux: number, uy: number): number {
  const m = 4, W = window.innerWidth, H = window.innerHeight;
  let t = Infinity;
  if (ux > 1e-6) t = Math.min(t, (W - m - p.x) / ux);
  if (ux < -1e-6) t = Math.min(t, (m - p.x) / ux);
  if (uy > 1e-6) t = Math.min(t, (H - m - p.y) / uy);
  if (uy < -1e-6) t = Math.min(t, (m - p.y) / uy);
  return t;
}

/** Launch velocity for a token stretched to pos from its rest spot (slingshot: opposite the pull). */
export function launchVelocity(home: Vec, pos: Vec): Vec {
  return { x: -(pos.x - home.x) * TB.power, y: -(pos.y - home.y) * TB.power };
}

export function positionAt(p: Vec, v: Vec, t: number): Vec {
  return { x: p.x + v.x * t, y: p.y + v.y * t + 0.5 * TB.gravityPxPerSec2 * t * t };
}

/**
 * Where (and when) the pet can catch a token launched from p with velocity v.
 * petFeet = the pet's feet on screen; mouth sits partway up its body.
 * Returns the first point along the arc that is horizontally close to the pet and between its mouth
 * and maxJumpPx above it, plus the jump height needed.
 */
export function findCatch(p: Vec, v: Vec, petFeet: Vec, petSize: number) {
  const mouthY = petFeet.y - petSize * theme.pet.body.height * 0.55;
  const reachX = petSize * 0.6 + TB.catchToleranceX;
  for (let t = 0.05; t < 4; t += 1 / 120) {
    const q = positionAt(p, v, t);
    if (q.y > window.innerHeight + 100) break;
    const jump = mouthY - q.y; // how high the mouth must go to meet it
    if (Math.abs(q.x - petFeet.x) <= reachX && jump >= -TB.catchToleranceY && jump <= TB.maxJumpPx) {
      return { t, at: q, jump: Math.max(jump, TB.minHopPx) };
    }
  }
  return null;
}

// ---- drawing (on the full-window fx layer) ---------------------------------------------

/** The token: a spinning coin, or a ball (theme.token.balls) when the worn outfit swaps one in. */
export function drawToken(ctx: CanvasRenderingContext2D, k: Token, scale = 1, ball?: string) {
  const T = theme.token;
  const r = T.radius * easeOutBack(k.appear) * scale;
  if (r <= 0.5 || k.fade <= 0) return;
  const B = ball ? T.balls[ball] : undefined;
  if (B) return drawBasketball(ctx, k, r, B);
  const flip = Math.max(0.15, Math.abs(Math.cos(k.spin))); // coin seen edge-on while spinning
  ctx.save();
  ctx.globalAlpha = k.fade * Math.min(1, k.appear * 1.6); // fades in a little ahead of the scale
  ctx.translate(k.pos.x, k.pos.y);
  ctx.scale(flip, 1);
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fillStyle = T.edge;
  ctx.fill();
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.78, 0, Math.PI * 2);
  ctx.fillStyle = T.color;
  ctx.fill();
  // etched look: a light rim catching the light just below-right, the recessed mark on top
  const lw = r * 0.9 * T.logo.size; // squashes with the coin flip
  if (T.logo.highlight) {
    ctx.save();
    ctx.translate(r * 0.06, r * 0.08);
    drawLogo(ctx, T.logo.id, lw, T.logo.highlight);
    ctx.restore();
  }
  drawLogo(ctx, T.logo.id, lw, T.logo.color);
  ctx.globalAlpha *= 0.7;
  ctx.beginPath();
  ctx.arc(-r * 0.38, -r * 0.4, r * 0.16, 0, Math.PI * 2);
  ctx.fillStyle = T.shine;
  ctx.fill();
  ctx.restore();
}

/** Orange ball with dark seams (a cross plus two side curves) that rolls with the spin. */
function drawBasketball(ctx: CanvasRenderingContext2D, k: Token, r: number, B: { color: string; seam: string; shine: string }) {
  ctx.save();
  ctx.globalAlpha = k.fade * Math.min(1, k.appear * 1.6);
  ctx.translate(k.pos.x, k.pos.y);
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fillStyle = B.color;
  ctx.fill();
  ctx.save();
  ctx.clip();
  ctx.rotate(k.spin * 0.5);
  ctx.strokeStyle = B.seam;
  ctx.lineWidth = Math.max(1, r * 0.1);
  ctx.beginPath();
  ctx.moveTo(-r, 0), ctx.lineTo(r, 0);
  ctx.moveTo(0, -r), ctx.lineTo(0, r);
  for (const side of [-1, 1]) {
    ctx.moveTo(side * r * 0.62, -r);
    ctx.quadraticCurveTo(side * r * 0.12, 0, side * r * 0.62, r);
  }
  ctx.stroke();
  ctx.restore();
  ctx.beginPath();
  ctx.arc(0, 0, r - ctx.lineWidth / 2, 0, Math.PI * 2);
  ctx.strokeStyle = B.seam;
  ctx.lineWidth = Math.max(1, r * 0.1);
  ctx.stroke();
  ctx.globalAlpha *= 0.55;
  ctx.beginPath();
  ctx.arc(-r * 0.38, -r * 0.4, r * 0.18, 0, Math.PI * 2);
  ctx.fillStyle = B.shine;
  ctx.fill();
  ctx.restore();
}

/** Elastic band from the token's rest spot to the token: thinner the more it's stretched. */
export function drawBand(ctx: CanvasRenderingContext2D, home: Vec, pos: Vec) {
  const stretch = Math.min(1, Math.hypot(pos.x - home.x, pos.y - home.y) / TB.maxPullPx);
  if (stretch < 0.02) return;
  ctx.save();
  ctx.strokeStyle = theme.token.edge;
  ctx.globalAlpha = 0.85;
  ctx.lineCap = "round";
  ctx.lineWidth = 4.5 - 3 * stretch;
  ctx.beginPath();
  ctx.moveTo(home.x, home.y);
  ctx.lineTo(pos.x, pos.y);
  ctx.stroke();
  ctx.fillStyle = theme.token.edge;
  ctx.beginPath();
  ctx.arc(home.x, home.y, 3, 0, Math.PI * 2); // anchor
  ctx.fill();
  ctx.restore();
}

/** Dashed preview of the toss arc; dashes march along the path (offset = time). */
export function drawAimArc(ctx: CanvasRenderingContext2D, p: Vec, v: Vec, timeSec: number) {
  const A = theme.toss;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(p.x, p.y);
  const steps = 48;
  for (let i = 1; i <= steps; i++) {
    const q = positionAt(p, v, (i / steps) * TB.predictSec);
    ctx.lineTo(q.x, q.y);
  }
  const grad = ctx.createLinearGradient(p.x, p.y, ...xy(positionAt(p, v, TB.predictSec)));
  grad.addColorStop(0, A.aimColor);
  grad.addColorStop(1, "transparent");
  ctx.strokeStyle = grad;
  ctx.lineWidth = 2.5;
  ctx.lineCap = "round";
  ctx.setLineDash([8, 9]);
  ctx.lineDashOffset = -timeSec * TB.dashSpeed;
  ctx.stroke();
  ctx.restore();
}

const xy = (p: Vec): [number, number] => [p.x, p.y];

export const easeOutBack = (t: number) => (t <= 0 ? 0 : 1 + 2.7 * Math.pow(t - 1, 3) + 1.7 * Math.pow(t - 1, 2));
