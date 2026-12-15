// Radial (pie) menu, two ways: hold right-click on the pet, move onto a slot, release to pick it;
// or just right-click / two-finger tap (no movement) and the menu stays open to click a slot.
// Slot actions are generic IDs from balance.json (menu.items); look and labels come from the theme.
import { balance, fmt, theme } from "./config";
import { hotkeySuffix } from "./hotkeys";
import { drawShortcutIcon, shortcutAt, shortcutLabel, shortcutSlot } from "./shortcuts";
import { currentOutfit } from "./shop";
import { drawToken, newToken, Vec } from "./toss";

const MB = balance.menu;

export interface PieMenu {
  center: Vec;
  cursor: Vec;
  t: number; // 0..1 open amount
  closing: boolean;
  /** Opened with a quick click instead of a hold: stays open; a click picks the slot under it. */
  sticky: boolean;
}

export function openMenu(center: Vec): PieMenu {
  return { center: { ...center }, cursor: { ...center }, t: 0, closing: false, sticky: false };
}

/** Advance the open/close animation. Returns false once fully closed. */
export function stepMenu(m: PieMenu, dt: number): boolean {
  m.t = m.closing ? Math.max(0, m.t - dt / MB.closeSec) : Math.min(1, m.t + dt / MB.openSec);
  return !(m.closing && m.t <= 0);
}

const slotAngle = (i: number) => (i / MB.slots) * Math.PI * 2 - Math.PI / 2; // slot 0 at the top, clockwise

export function slotPos(m: PieMenu, i: number): Vec {
  const a = slotAngle(i);
  return { x: m.center.x + Math.cos(a) * MB.radiusPx, y: m.center.y + Math.sin(a) * MB.radiusPx };
}

/** Slot under the cursor (by direction from the center), or null inside the dead zone. */
export function hoveredSlot(m: PieMenu): number | null {
  if (m.sticky) {
    // clicking: only a slot the cursor is actually on (anywhere else closes the menu)
    for (let i = 0; i < MB.slots; i++) {
      const p = slotPos(m, i);
      if (Math.hypot(m.cursor.x - p.x, m.cursor.y - p.y) <= MB.slotRadiusPx * 1.35) return i;
    }
    return null;
  }
  const dx = m.cursor.x - m.center.x, dy = m.cursor.y - m.center.y;
  if (Math.hypot(dx, dy) < MB.deadZonePx) return null;
  const step = (Math.PI * 2) / MB.slots;
  const a = Math.atan2(dy, dx) + Math.PI / 2; // 0 = up
  return ((Math.round(a / step) % MB.slots) + MB.slots) % MB.slots;
}

/** Action ID in a slot ("" = empty). */
export const slotAction = (i: number | null): string => (i === null ? "" : (MB.items[i] ?? ""));

/** `enabled` dims slots whose action can't run right now (they can still be picked, to explain why). */
export function drawMenu(ctx: CanvasRenderingContext2D, m: PieMenu, enabled: (action: string) => boolean = () => true) {
  const M = theme.menu;
  const sel = m.closing ? null : hoveredSlot(m);
  for (let i = 0; i < MB.slots; i++) {
    // staggered pop-out while opening; all shrink together while closing
    const local = m.closing ? m.t : clamp01(m.t * 1.5 - i * 0.07);
    const k = easeOutBack(local);
    if (k <= 0.01) continue;
    const p = slotPos(m, i);
    const pos = { x: m.center.x + (p.x - m.center.x) * k, y: m.center.y + (p.y - m.center.y) * k };
    const action = slotAction(i);
    const sc = shortcutSlot(action);
    const unset = !action || (sc !== null && !shortcutAt(sc)); // dashed ring
    const active = sel === i;
    const r = MB.slotRadiusPx * k * (active ? 1.15 : 1);
    ctx.save();
    ctx.globalAlpha = clamp01(local * 1.5) * (!action || enabled(action) ? 1 : 0.45);
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, r, 0, Math.PI * 2);
    ctx.fillStyle = active ? M.slotFillActive : M.slotFill;
    ctx.fill();
    ctx.lineWidth = active ? 2 : 1.5;
    ctx.strokeStyle = unset ? M.emptyRing : M.ring;
    if (unset) ctx.setLineDash([4, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
    if (action === "toss") {
      const icon = newToken(pos);
      icon.appear = 1;
      drawToken(ctx, icon, (r / MB.slotRadiusPx) * 0.95, currentOutfit().ball);
    } else if (action === "photo") drawCameraIcon(ctx, pos.x, pos.y, r / MB.slotRadiusPx);
    else if (action === "board") drawPaperIcon(ctx, pos.x, pos.y, r / MB.slotRadiusPx);
    else if (action === "refill") drawBowlIcon(ctx, pos.x, pos.y, r / MB.slotRadiusPx);
    else if (action === "feed") drawStackIcon(ctx, pos.x, pos.y, r / MB.slotRadiusPx);
    else if (action === "shop") drawBagIcon(ctx, pos.x, pos.y, r / MB.slotRadiusPx);
    else if (sc !== null) drawShortcutIcon(ctx, sc, pos.x, pos.y, r / MB.slotRadiusPx);
    ctx.restore();
  }
  if (sel !== null && slotAction(sel) && m.t >= 1) drawLabel(ctx, m, slotLabel(slotAction(sel)));
}

/** Label under the menu for a slot's action, with its keyboard shortcut if it has one. */
export function slotLabel(action: string): string {
  const sc = shortcutSlot(action);
  return sc !== null ? shortcutLabel(sc) : actionName(action) + hotkeySuffix(action);
}

/** Name of a built-in action. */
export function actionName(action: string): string {
  const T = theme.text;
  if (action === "toss") return fmt(T.tossAction, { token: T.tokenName });
  if (action === "photo") return T.photo.menuAction;
  if (action === "board") return T.board.menuAction;
  if (action === "feed") return T.board.readAction;
  if (action === "shop") return T.shop.menuAction;
  if (action === "refill") return fmt(T.refillAction, { cost: balance.refill.cost, currency: theme.currency.name });
  return action;
}

function drawCameraIcon(ctx: CanvasRenderingContext2D, x: number, y: number, k: number) {
  const C = theme.shop.colors;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(k, k);
  ctx.fillStyle = C.ink;
  ctx.beginPath();
  ctx.roundRect(-14, -9, 28, 20, 4);
  ctx.roundRect(-6, -12, 12, 5, 2);
  ctx.fill();
  ctx.fillStyle = C.paper;
  ctx.fillRect(-13, -6, 26, 6);
  ctx.beginPath();
  ctx.arc(0, 1, 6, 0, Math.PI * 2);
  ctx.fillStyle = C.ink;
  ctx.fill();
  ctx.strokeStyle = C.paper;
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.fillStyle = C.accent;
  ctx.fillRect(8, -5, 3, 3);
  ctx.restore();
}

/** Tiny folded newspaper: masthead bar, headline bar, column lines. */
function drawPaperIcon(ctx: CanvasRenderingContext2D, x: number, y: number, k: number) {
  const B = theme.board;
  const w = 24 * k, h = 28 * k;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(-0.12);
  ctx.translate(-w / 2, -h / 2);
  ctx.fillStyle = B.paper;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = B.ink;
  ctx.fillRect(3 * k, 3 * k, w - 6 * k, 4.5 * k); // masthead
  ctx.fillRect(3 * k, 8.5 * k, w - 6 * k, 0.8 * k);
  ctx.fillStyle = B.accent;
  ctx.fillRect(5 * k, 11 * k, w - 10 * k, 3 * k); // headline
  ctx.fillStyle = B.muted;
  for (let i = 0; i < 4; i++) {
    const ly = (16.5 + i * 2.6) * k;
    ctx.fillRect(3 * k, ly, (w - 7 * k) / 2, 0.9 * k);
    ctx.fillRect(w / 2 + 0.5 * k, ly, (w - 7 * k) / 2, 0.9 * k);
  }
  ctx.restore();
}

/** A stack of papers (the whole edition): two fanned sheets behind a front page. */
function drawStackIcon(ctx: CanvasRenderingContext2D, x: number, y: number, k: number) {
  const B = theme.board;
  const w = 19 * k, h = 26 * k;
  const sheet = (dx: number, dy: number, rot: number, shade: string) => {
    ctx.save();
    ctx.translate(x + dx * k, y + dy * k);
    ctx.rotate(rot);
    ctx.fillStyle = shade;
    ctx.fillRect(-w / 2, -h / 2, w, h);
    ctx.restore();
  };
  sheet(4, -1, 0.22, B.paperEdge);
  sheet(2, 0, 0.1, B.paper);
  ctx.save();
  ctx.translate(x - 2 * k, y + 1 * k);
  ctx.rotate(-0.08);
  ctx.translate(-w / 2, -h / 2);
  ctx.fillStyle = B.paper;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = B.ink;
  ctx.fillRect(2.5 * k, 2.5 * k, w - 5 * k, 3.5 * k); // masthead
  ctx.fillStyle = B.muted;
  for (let i = 0; i < 3; i++) { // headline after headline
    const ly = (8.5 + i * 5.6) * k;
    ctx.fillStyle = B.ink;
    ctx.fillRect(3 * k, ly, w - 6 * k, 1.6 * k);
    ctx.fillStyle = B.muted;
    ctx.fillRect(3 * k, ly + 2.6 * k, (w - 6 * k) * 0.6, 0.8 * k);
  }
  ctx.restore();
}

/** Shopping bag in the shop's awning stripes, with a coin on the front. */
function drawBagIcon(ctx: CanvasRenderingContext2D, x: number, y: number, k: number) {
  const C = theme.shop.colors;
  const w = 22 * k, h = 18 * k, top = y - h / 2 + 3 * k;
  ctx.save();
  // handle
  ctx.strokeStyle = C.stripeAlt;
  ctx.lineWidth = 2.2 * k;
  ctx.beginPath();
  ctx.arc(x, top, 5.5 * k, Math.PI, 0);
  ctx.stroke();
  // bag (striped, slightly wider at the bottom)
  ctx.beginPath();
  ctx.moveTo(x - w / 2 + 1.5 * k, top);
  ctx.lineTo(x + w / 2 - 1.5 * k, top);
  ctx.lineTo(x + w / 2, top + h);
  ctx.lineTo(x - w / 2, top + h);
  ctx.closePath();
  ctx.fillStyle = C.stripeAlt;
  ctx.fill();
  ctx.save();
  ctx.clip();
  ctx.fillStyle = C.stripe;
  for (let i = -2; i < 3; i += 2) ctx.fillRect(x + (i - 0.5) * 4.4 * k, top, 4.4 * k, h);
  ctx.restore();
  // coin
  ctx.beginPath();
  ctx.arc(x, top + h * 0.58, 4.6 * k, 0, Math.PI * 2);
  ctx.fillStyle = C.coin;
  ctx.fill();
  ctx.lineWidth = 1.3 * k;
  ctx.strokeStyle = C.coinEdge;
  ctx.stroke();
  ctx.restore();
}

/** Food bowl with a heart floating over it: feed & pamper. */
function drawBowlIcon(ctx: CanvasRenderingContext2D, x: number, y: number, k: number) {
  ctx.save();
  ctx.translate(x, y + 3 * k);
  // food heaped above the rim
  ctx.fillStyle = "#e0a458";
  ctx.beginPath();
  ctx.ellipse(0, -1 * k, 9 * k, 4.5 * k, 0, Math.PI, 0);
  ctx.fill();
  // bowl
  ctx.fillStyle = "#f2f2f2";
  ctx.beginPath();
  ctx.moveTo(-12 * k, -1 * k);
  ctx.lineTo(12 * k, -1 * k);
  ctx.quadraticCurveTo(11 * k, 8 * k, 0, 8 * k);
  ctx.quadraticCurveTo(-11 * k, 8 * k, -12 * k, -1 * k);
  ctx.fill();
  ctx.fillStyle = "#ff5f9e";
  ctx.fillRect(-11 * k, 1.2 * k, 22 * k, 1.6 * k); // stripe
  // heart
  ctx.translate(0, -11 * k);
  const h = 3.2 * k;
  ctx.beginPath();
  ctx.moveTo(0, h * 1.1);
  ctx.bezierCurveTo(-h * 2, -h * 0.2, -h * 0.9, -h * 1.6, 0, -h * 0.5);
  ctx.bezierCurveTo(h * 0.9, -h * 1.6, h * 2, -h * 0.2, 0, h * 1.1);
  ctx.fill();
  ctx.restore();
}

function drawLabel(ctx: CanvasRenderingContext2D, m: PieMenu, text: string) {
  const M = theme.menu;
  ctx.save();
  ctx.font = "bold 12px -apple-system, sans-serif";
  ctx.direction = /[\u0590-\u05FF]/.test(text) ? "rtl" : "ltr";
  const w = ctx.measureText(text).width + 16;
  const x = m.center.x - w / 2;
  const y = m.center.y + MB.radiusPx + MB.slotRadiusPx + 10;
  ctx.beginPath();
  ctx.roundRect(x, y, w, 22, 11);
  ctx.fillStyle = M.labelBg;
  ctx.fill();
  ctx.fillStyle = M.labelText;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, m.center.x, y + 11.5);
  ctx.restore();
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const easeOutBack = (t: number) => (t <= 0 ? 0 : 1 + 2.7 * Math.pow(t - 1, 3) + 1.7 * Math.pow(t - 1, 2));
