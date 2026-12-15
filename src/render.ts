// Draws the pet + mini HUD into a small canvas that moves with the pet.
// All visuals (body shape, face, parts, animation frames) come from the theme.
import { Animation, drawLogo, Frame, NEED_IDS, Part, PortalStyle, StateId, theme } from "./config";

export const CANVAS_W = 280;
export const CANVAS_H = 280;
/** Canvas y of the pet's ground line (= petState.groundY on screen); space below is for hanging feet. */
export const GROUND = 260;
/** Feet sit this far above the ground line, leaving room for the shadow. */
export const FOOT_PAD = 8;
/** How far the stats panel slides while fading in/out. */
const HUD_SLIDE_PX = 8;
const BAR_SWELL = 4; // a bar 10% past full is 40% taller

export interface View {
  state: StateId;
  facing: 1 | -1;
  needs: Record<string, number>; // as shown: springs past the real value when it changes (can go above 1)
  needVelocity?: Record<string, number>; // per bar, /s: a filling bar shines brighter the faster it moves
  currency: number;
  name: string; // shown at the top of the stats panel
  bubble: string[] | null; // lines of text above the pet
  hud: number; // stats panel visibility 0..1 (eased in/out: fade + slide up)
  scale: number; // extra pet scale (spring "pop" on pick-up / drop)
  air: number; // px lifted above the ground; the shadow stays on the ground and shrinks
  swing: number; // extra tilt (radians) from cursor motion, applied to hanging animations
  squash: number; // landing squash & stretch: > 0 wider and shorter, < 0 taller and narrower (feet stay put)
  shadow: boolean;
  flash: number; // 0..1 orange "fun" light around the pet (after catching a token)
  outlineColor: string | null; // overrides the animation's outline color (e.g. red over the snooze portal)
  /** While passing through a portal: hide the pet on one side of the portal's plane (outside its hole). */
  mask: (PortalShape & { keep: "above" | "below" }) | null;
  /** What the pet is wearing (shop skin + accessories); none = the theme's plain look. */
  outfit?: Outfit;
}

/** Shop look applied on top of the theme pet. Colors are the idle shade; other animations keep their relative shading. */
export interface Outfit {
  body?: string; face?: string; cheeks?: string;
  hide: string[]; // theme part groups not drawn
  parts: Part[]; // drawn after the theme parts
  faceParts: Part[]; // drawn with the face (follow the eyes' look shift), e.g. glasses
  ball?: string; // toss token look (theme.token.balls), e.g. a basketball with the jersey
  lashes?: string; // eyelash color, none = no lashes
  text?: Record<string, string>; // theme.text lines the worn items replace
  snow?: boolean; // a worn item brings the occasional snow flurry
}

/** A portal as drawn: center, radii and highlight (0..1). Coordinates are in the target canvas. */
export interface PortalShape { x: number; y: number; rx: number; ry: number; glow: number; up?: boolean }

// Every canvas with its CSS size, so all of them can be rebuilt when the screen or its scaling changes.
const sized = new Map<HTMLCanvasElement, () => [number, number]>();

function fit(c: HTMLCanvasElement, size: () => [number, number]) {
  const [w, h] = size();
  const dpr = window.devicePixelRatio || 1;
  c.width = w * dpr; // also clears it and resets the transform
  c.height = h * dpr;
  c.style.width = `${w}px`;
  c.style.height = `${h}px`;
  c.getContext("2d")!.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function sizedCanvas(size: () => [number, number]): HTMLCanvasElement {
  const c = document.createElement("canvas");
  sized.set(c, size);
  fit(c, size);
  return c;
}

const makeCanvas = () => sizedCanvas(() => [CANVAS_W, CANVAS_H]);

/** Rebuild every canvas for the current window size and pixel ratio (they come back blank). */
export function refitCanvases() {
  for (const [c, size] of sized) fit(c, size);
}

/** Full-window layer behind the pet for portals. Never takes mouse input. */
export function createFxCanvas(): HTMLCanvasElement {
  const c = sizedCanvas(() => [window.innerWidth, window.innerHeight]);
  c.style.pointerEvents = "none";
  document.body.appendChild(c);
  return c;
}

/**
 * Squashed-ellipse portal: a dark hole with light rings scrolling down through it like tunnel lights.
 * The rings step at the theme's `rings.fps` (deliberately choppy), looping forever.
 */
export function drawPortal(ctx: CanvasRenderingContext2D, p: PortalShape, timeSec: number, P: PortalStyle = theme.portal) {
  if (p.rx < 0.5) return;
  const R = P.rings;
  ctx.save();
  // hole (soft glow only while it's the drop target)
  ctx.shadowColor = P.glow;
  ctx.shadowBlur = 8 * p.glow;
  const g = ctx.createRadialGradient(p.x, p.y + p.ry * 0.3, 0, p.x, p.y, p.rx);
  g.addColorStop(0, P.holeCenter);
  g.addColorStop(1, P.holeEdge);
  ctx.beginPath();
  ctx.ellipse(p.x, p.y, p.rx, p.ry, 0, 0, Math.PI * 2);
  ctx.fillStyle = g;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.clip();
  // tunnel rings: hole-sized ellipses that slide down through the opening (clipped by it),
  // entering from the rim (brightest there) and dimming as they slide down and out the bottom.
  // `up` (exit portals) flips the tunnel to point upward, rings flowing down out to the rim.
  const phase = (Math.floor(timeSec * R.fps) / R.fps) * R.speed;
  ctx.strokeStyle = R.color;
  ctx.lineWidth = 1.5;
  for (let i = 0; i < R.count; i++) {
    const f = (i / R.count + phase) % 1;
    const d = p.up ? 1 - f : f; // 0 = at the rim, 1 = deepest
    ctx.globalAlpha = Math.min(1, d / 0.08) * Math.pow(1 - d, 1.5) * R.alpha; // brightest at the rim, dimmer as it sinks
    ctx.beginPath();
    ctx.ellipse(p.x, p.y + (p.up ? -1 : 1) * d * p.ry * 2, p.rx, p.ry, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
  drawBeam(ctx, p, P);
}

/** Soft light rising out of the hole: a widening column that fades to nothing upward. */
function drawBeam(ctx: CanvasRenderingContext2D, p: PortalShape, P: PortalStyle) {
  const B = P.beam;
  const h = p.rx * B.height;
  const spread = p.rx * B.spread;
  const g = ctx.createLinearGradient(0, p.y, 0, p.y - h);
  g.addColorStop(0, B.color);
  g.addColorStop(1, "transparent");
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  ctx.fillStyle = g;
  // stacked, progressively narrower columns: brightest in the middle, soft at the sides
  const layers = 10;
  ctx.globalAlpha = B.alpha / layers;
  for (let i = 0; i < layers; i++) {
    const k = 1 - i * 0.08;
    const rx = p.rx * k, top = spread * k;
    ctx.beginPath();
    ctx.moveTo(p.x + rx, p.y);
    ctx.lineTo(p.x + top, p.y - h);
    ctx.lineTo(p.x - top, p.y - h);
    ctx.lineTo(p.x - rx, p.y);
    ctx.ellipse(p.x, p.y, rx, p.ry * k, 0, Math.PI, 0, true); // along the near (bottom) edge of the opening
    ctx.fill();
  }
  ctx.restore();
}

/**
 * Where to drop the pet so it falls into the portal: a small ring (ellipse: ry = rx × mark.squash) with a
 * dashed rim that slowly crawls around it. The one the pet is snapped to grows and gets a faint fill.
 */
export function drawDropMark(
  ctx: CanvasRenderingContext2D, x: number, y: number, amount: number, timeSec: number,
  P: PortalStyle = theme.portal, active = false,
) {
  const M = P.mark;
  const k = Math.min(1, amount) * (active ? 1.35 : 1);
  const rx = M.rx * k, ry = rx * M.squash;
  if (rx < 0.5) return;
  ctx.save();
  ctx.globalAlpha = Math.min(1, amount);
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  if (active) {
    ctx.fillStyle = P.dot;
    ctx.globalAlpha *= 0.18;
    ctx.fill();
    ctx.globalAlpha /= 0.18;
  }
  ctx.strokeStyle = P.dot;
  ctx.lineWidth = M.lineWidth;
  ctx.setLineDash(M.dash);
  ctx.lineDashOffset = -timeSec * M.dashSpeed; // px per second along the rim
  ctx.stroke();
  ctx.restore();
}

export function createCanvas(): HTMLCanvasElement {
  const c = makeCanvas();
  document.body.appendChild(c);
  return c;
}

// Offscreen layers for the silhouette outline (pet layer + the same layer tinted).
const petLayer = makeCanvas();
const tintLayer = makeCanvas();

/** Pet hit box inside the canvas (body plus headroom for hats etc.). */
export function petBox() {
  const p = theme.pet;
  const h = p.size * (p.body.height + p.headroom) + 8;
  return { x: CANVAS_W / 2 - p.size * 0.6, y: GROUND - h, w: p.size * 1.2, h };
}

function animationFrame(anim: Animation, timeSec: number) {
  const i = Math.floor(timeSec * anim.fps);
  return anim.frames[anim.loop === false ? Math.min(i, anim.frames.length - 1) : i % anim.frames.length];
}

export function draw(ctx: CanvasRenderingContext2D, v: View, timeSec: number) {
  ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
  const anim = theme.animations[theme.states[v.state].animation];
  const f = animationFrame(anim, timeSec);
  const s = theme.pet.size * v.scale;
  const cx = CANVAS_W / 2;
  const ground = GROUND - FOOT_PAD;
  const hang = anim.hang === true;
  const w = s * (f.sx ?? 1) * (1 + v.squash);
  const h = s * theme.pet.body.height * (f.sy ?? 1) * (1 - v.squash);
  // Standing: feet stay on the ground and stretch grows upward.
  // Hanging (carried): the grab anchor stays fixed, so stretch pulls the feet down.
  const top = (hang ? ground - s * theme.pet.body.height : ground - h) + (f.dy ?? 0) - v.air;

  // shadow stays on the ground; the higher the pet, the smaller and fainter it gets
  if (v.shadow) {
    const k = 1 / (1 + Math.max(0, v.air) / 60);
    ctx.save();
    ctx.globalAlpha = 0.4 + 0.6 * k;
    ctx.fillStyle = theme.pet.shadow;
    ctx.beginPath();
    ctx.ellipse(cx, ground, s * 0.45 * k, s * 0.05 * k, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  ctx.save();
  if (v.mask) {
    // visible = the kept side of the portal's plane, plus the hole itself
    const m = v.mask;
    ctx.beginPath();
    if (m.keep === "above") ctx.rect(0, 0, CANVAS_W, m.y);
    else ctx.rect(0, m.y, CANVAS_W, CANVAS_H - m.y);
    ctx.ellipse(m.x, m.y, m.rx, m.ry, 0, 0, Math.PI * 2);
    ctx.clip();
  }
  const drawPet = (ctx: CanvasRenderingContext2D) => drawBody(ctx, anim.body, f, v, cx, top, w, h, s, hang, anim.parts);
  const hoverLine = theme.pet.hoverOutline;
  if (v.flash > 0) {
    // warm light behind the pet, plus a matching outline
    const r = s * 1.1;
    const g = ctx.createRadialGradient(cx, top + h * 0.5, 0, cx, top + h * 0.5, r);
    g.addColorStop(0, theme.toss.flashColor);
    g.addColorStop(1, "transparent");
    ctx.save();
    ctx.globalAlpha = 0.55 * v.flash;
    ctx.fillStyle = g;
    ctx.fillRect(cx - r, top + h * 0.5 - r, r * 2, r * 2);
    ctx.restore();
  }
  if (anim.outline) drawOutlined(ctx, drawPet, v.outlineColor ?? anim.outline.color, anim.outline.width, 1);
  else if (v.flash > 0) drawOutlined(ctx, drawPet, theme.toss.flashColor, 3.5, v.flash);
  else if (hoverLine && v.hud > 0) drawOutlined(ctx, drawPet, hoverLine.color, hoverLine.width, v.hud); // fades with the stats
  else drawPet(ctx);
  ctx.restore();

  if (f.glyph) {
    ctx.font = `bold ${Math.round(s * 0.28)}px -apple-system, sans-serif`;
    ctx.textAlign = "left";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "#ffffff";
    ctx.strokeText(f.glyph, cx + w * 0.45, top + 4);
    ctx.fillStyle = theme.pet.outline;
    ctx.fillText(f.glyph, cx + w * 0.45, top + 4);
  }

  let y = top - theme.pet.headroom * s - 6;
  if (v.hud > 0) {
    const e = 1 - Math.pow(1 - v.hud, 3); // ease-out cubic
    ctx.save();
    ctx.globalAlpha = e;
    ctx.translate(0, (1 - e) * HUD_SLIDE_PX); // starts lower, slides up into place
    const above = drawHud(ctx, v, cx, y);
    ctx.restore();
    y += (above - y) * e; // bubble moves up smoothly with the panel
  }
  if (v.bubble) drawBubble(ctx, v.bubble, cx, y);
}

/** Draw the pet with a solid border around its whole silhouette (body + hat + parts). */
function drawOutlined(
  ctx: CanvasRenderingContext2D, drawPet: (c: CanvasRenderingContext2D) => void,
  color: string, width: number, alpha: number,
) {
  const pc = petLayer.getContext("2d")!;
  const tc = tintLayer.getContext("2d")!;
  pc.clearRect(0, 0, CANVAS_W, CANVAS_H);
  drawPet(pc);
  tc.clearRect(0, 0, CANVAS_W, CANVAS_H);
  tc.drawImage(petLayer, 0, 0, CANVAS_W, CANVAS_H);
  tc.globalCompositeOperation = "source-in";
  tc.fillStyle = color;
  tc.fillRect(0, 0, CANVAS_W, CANVAS_H);
  tc.globalCompositeOperation = "source-over";
  // stamp the tinted silhouette in a ring around the pet, then the pet on top
  ctx.save();
  ctx.globalAlpha = alpha;
  const steps = 16;
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    ctx.drawImage(tintLayer, Math.cos(a) * width, Math.sin(a) * width, CANVAS_W, CANVAS_H);
  }
  ctx.restore();
  ctx.drawImage(petLayer, 0, 0, CANVAS_W, CANVAS_H);
}

/** Shop and photo portraits, with the feet anchored at (cx, ground). */
export function drawPetPreview(ctx: CanvasRenderingContext2D, outfit: Outfit, cx: number, ground: number, s: number, timeSec: number,
  state: StateId = "idle", facing: 1 | -1 = 1) {
  const anim = theme.animations[theme.states[state].animation];
  const f = animationFrame(anim, timeSec);
  const w = s * (f.sx ?? 1), h = s * theme.pet.body.height * (f.sy ?? 1);
  ctx.save();
  ctx.fillStyle = theme.pet.shadow;
  ctx.beginPath();
  ctx.ellipse(cx, ground, s * 0.45, s * 0.05, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
  drawBody(ctx, anim.body, f, { facing, swing: 0, outfit }, cx, ground - h + (f.dy ?? 0) * s / theme.pet.size, w, h, s, false, anim.parts);
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
/** Skin color for an animation: the skin, shaded like that animation's body is shaded relative to idle's. */
function shadeSkin(skin: string, animBody: string): string {
  const base = rgb(theme.animations[theme.states.idle.animation].body), cur = rgb(animBody), sk = rgb(skin);
  return `rgb(${sk.map((c, i) => Math.round(Math.min(255, (c * cur[i]) / Math.max(1, base[i])))).join(",")})`;
}

function drawBody(
  ctx: CanvasRenderingContext2D, color: string, f: Frame, v: Pick<View, "facing" | "swing" | "outfit">,
  cx: number, top: number, w: number, h: number, s: number, hang: boolean, props: Part[] = [],
) {
  // body, face and parts share one transform: origin = bottom-center of the body
  ctx.save();
  // tilt pivots on the feet when standing, on the grab anchor when hanging
  const pivotY = hang ? top + theme.pet.grabAnchor.y * s : top + h;
  const pivotX = hang ? cx + theme.pet.grabAnchor.x * s : cx;
  ctx.translate(pivotX, pivotY);
  ctx.rotate((f.tilt ?? 0) + (hang ? v.swing : 0));
  ctx.translate(cx - pivotX, top + h - pivotY);
  const o = v.outfit;
  bodyPath(ctx, theme.pet.body.shape, w, h);
  ctx.fillStyle = o?.body && /^#[0-9a-f]{6}$/i.test(color) ? shadeSkin(o.body, color) : (o?.body ?? color);
  ctx.fill();
  if (theme.pet.body.stroke) {
    ctx.strokeStyle = theme.pet.body.stroke;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  // part/face coords are in units of pet size: x from center, y down from the body's top
  const at = (x: number, y: number): [number, number] => [x * w, -h + y * s];
  const clip = () => (bodyPath(ctx, theme.pet.body.shape, w, h), ctx.clip());
  drawFace(ctx, f, at, s, v.facing * theme.pet.face.lookShift * s, o);
  for (const part of theme.pet.parts) if (!part.group || !o?.hide.includes(part.group)) drawPart(ctx, part, at, s, clip);
  for (const part of o?.parts ?? []) drawPart(ctx, part, at, s, clip);
  for (const part of props) drawPart(ctx, part, at, s, clip);
  ctx.restore();
}

/** Body outline with origin at bottom-center. "dome" = narrow rounded top, wide soft bottom. */
function bodyPath(ctx: CanvasRenderingContext2D, shape: string, w: number, h: number) {
  ctx.beginPath();
  if (shape === "dome") {
    // one closed outline (top → right side → bottom → left side → top), so fills have no seam
    ctx.moveTo(0, -h);
    ctx.bezierCurveTo(w * 0.3, -h, w * 0.5, -h * 0.6, w * 0.5, -h * 0.3);
    ctx.bezierCurveTo(w * 0.5, -h * 0.05, w * 0.28, 0, 0, 0);
    ctx.bezierCurveTo(-w * 0.28, 0, -w * 0.5, -h * 0.05, -w * 0.5, -h * 0.3);
    ctx.bezierCurveTo(-w * 0.5, -h * 0.6, -w * 0.3, -h, 0, -h);
    ctx.closePath();
  } else ctx.ellipse(0, -h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
}

type At = (x: number, y: number) => [number, number];

function drawFace(ctx: CanvasRenderingContext2D, f: Frame, at: At, s: number, shift: number, o?: Outfit) {
  const face = { ...theme.pet.face, color: o?.face ?? theme.pet.face.color };
  ctx.save();
  ctx.translate(shift, 0);
  ctx.strokeStyle = ctx.fillStyle = face.color;
  ctx.lineWidth = Math.max(1.5, face.lineWidth * s);
  ctx.lineCap = "round";
  const c = face.cheeks;
  if (c) for (const side of [-1, 1]) {
    const [x, y] = at(side * c.x, c.y);
    ctx.beginPath();
    ctx.ellipse(x, y, c.rx * s, c.ry * s, 0, 0, Math.PI * 2);
    ctx.fillStyle = o?.cheeks ?? c.color;
    ctx.fill();
  }
  ctx.fillStyle = face.color;
  const e = face.eyes, eyes = f.eyes ?? "open";
  const rx = e.rx * s, ry = e.ry * s;
  for (const side of [-1, 1]) {
    const [x, y] = at(side * e.x, e.y);
    ctx.beginPath();
    if (eyes === "open") ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2), ctx.fill();
    else if (eyes === "closed") ctx.moveTo(x - rx * 1.4, y), ctx.lineTo(x + rx * 1.4, y), ctx.stroke();
    else if (eyes === "happy") ctx.arc(x, y + ry * 0.5, rx * 1.4, Math.PI * 1.15, Math.PI * 1.85), ctx.stroke();
    else ctx.moveTo(x - rx * 1.4, y - side * ry * 0.4), ctx.lineTo(x + rx * 1.4, y + side * ry * 0.4), ctx.stroke(); // sad
    if (o?.lashes) drawLashes(ctx, eyes, x, y, rx, ry, side, o.lashes);
  }
  const m = face.mouth, mouth = f.mouth ?? m.style;
  const [mx, my] = at(0, m.y);
  const r = m.r * s;
  ctx.beginPath();
  if (mouth === "smile") ctx.arc(mx, my - r * 0.5, r, Math.PI * 0.15, Math.PI * 0.85);
  else if (mouth === "frown") ctx.arc(mx, my + r * 0.7, r, Math.PI * 1.2, Math.PI * 1.8);
  else if (mouth === "open") ctx.ellipse(mx, my, r * 0.45, r * 0.55, 0, 0, Math.PI * 2);
  else ctx.moveTo(mx - r * 0.6, my), ctx.lineTo(mx + r * 0.6, my); // flat
  if (mouth === "open") ctx.fill();
  else ctx.stroke();
  for (const part of o?.faceParts ?? []) drawPart(ctx, part, at, s);
  ctx.restore();
}

/** Two little lashes flicking out from the outer top of an eye (side: -1 left, 1 right). */
function drawLashes(ctx: CanvasRenderingContext2D, eyes: string, x: number, y: number, rx: number, ry: number, side: number, color: string) {
  // root of the lashes on the eye's outline, and the direction they flick out
  const [ax, ay, dir] =
    eyes === "open" ? [x + side * rx * 0.75, y - ry * 0.65, -0.55]
    : eyes === "happy" ? [x + side * rx * 1.25, y + ry * 0.05, 0.1]
    : eyes === "closed" ? [x + side * rx * 1.4, y, 0.25]
    : [x + side * rx * 1.4, y + ry * 0.4, 0.35]; // sad
  const len = Math.max(2, rx * 1.1);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1.1, ctx.lineWidth * 0.6);
  for (const [k, a] of [[0, dir - 0.5], [0.45, dir + 0.15]]) {
    const bx = ax - side * k * rx * 0.6, by = ay - k * ry * 0.35;
    ctx.beginPath();
    ctx.moveTo(bx, by);
    ctx.quadraticCurveTo(bx + side * len * 0.6, by + len * Math.sin(a) * 0.4, bx + side * len * Math.cos(a), by + len * Math.sin(a));
    ctx.stroke();
  }
  ctx.restore();
}

const pathCache = new Map<string, Path2D>();

/** Theme-defined decorations (hats, curls, ears…) built from simple primitives. */
function drawPart(ctx: CanvasRenderingContext2D, p: Part, at: At, s: number, clipToBody?: () => void) {
  for (let i = 0; i < (p.repeat ?? 1); i++) {
    const [x, y] = at(p.x, p.y + i * (p.step ?? 0));
    ctx.save();
    if (p.clip) clipToBody?.();
    ctx.translate(x, y);
    ctx.rotate(p.rot ?? 0);
    if (p.spin) ctx.scale(Math.cos((performance.now() / 1000) * p.spin * Math.PI * 2) || 1e-3, 1);
    ctx.globalAlpha *= p.alpha ?? 1;
    if (p.type === "logo") {
      drawLogo(ctx, p.logo!, p.w! * s, p.color);
      ctx.restore();
      continue;
    }
    if (p.type === "text") {
      ctx.font = `800 ${p.h! * s}px "Arial Black", -apple-system, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = p.color;
      ctx.fillText(p.text ?? "", 0, 0);
      ctx.restore();
      continue;
    }
    if (p.type === "path") {
      ctx.scale(s, s); // path data is in pet-size units
      const path = pathCache.get(p.d!) ?? new Path2D(p.d!);
      pathCache.set(p.d!, path);
      if (p.color !== "none") (ctx.fillStyle = p.color), ctx.fill(path);
      if (p.stroke) {
        ctx.strokeStyle = p.stroke;
        ctx.lineWidth = Math.max(1, (p.strokeWidth ?? 0.02) * s) / s;
        ctx.lineCap = ctx.lineJoin = "round";
        ctx.stroke(path);
      }
      ctx.restore();
      continue;
    }
    ctx.beginPath();
    if (p.type === "ellipse") ctx.ellipse(0, 0, p.rx! * s, p.ry! * s, 0, p.a0 ?? 0, p.a1 ?? Math.PI * 2);
    else if (p.type === "poly") p.points!.forEach(([px, py], i) => (i ? ctx.lineTo(px * s, py * s) : ctx.moveTo(px * s, py * s)));
    else if (p.type === "rect") ctx.roundRect((-p.w! * s) / 2, (-p.h! * s) / 2, p.w! * s, p.h! * s, (p.r ?? 0) * s);
    else ctx.arc(0, 0, p.rx! * s, 0, Math.PI * 2); // ring
    if (p.type === "ring") {
      ctx.strokeStyle = p.color;
      ctx.lineWidth = Math.max(1.2, (p.width ?? 0.02) * s);
      ctx.stroke();
    } else {
      ctx.fillStyle = p.color;
      ctx.fill();
      if (p.stroke) {
        ctx.strokeStyle = p.stroke;
        ctx.lineWidth = Math.max(1, (p.strokeWidth ?? 0.02) * s);
        ctx.stroke();
      }
    }
    ctx.restore();
  }
}

/** Width of an amount written with the currency sign right after it (no space). */
export function amountWidth(ctx: CanvasRenderingContext2D, amount: string): number {
  const sign = theme.currency.sign;
  if (!sign) return ctx.measureText(`${amount} ${theme.currency.short}`).width;
  return ctx.measureText(amount).width + ctx.measureText(sign.glyph).width + 1.5; // + the bars' overhang
}

/** Draw an amount + currency sign, left edge at x, on `baseline` (uses the current font and fill). */
export function drawAmount(ctx: CanvasRenderingContext2D, amount: string, x: number, baseline: number) {
  const sign = theme.currency.sign;
  ctx.save();
  ctx.direction = "ltr";
  ctx.textAlign = "left";
  if (!sign) {
    ctx.fillText(`${amount} ${theme.currency.short}`, x, baseline);
    return ctx.restore();
  }
  ctx.fillText(amount, x, baseline);
  const gx = x + ctx.measureText(amount).width + 0.5;
  const m = ctx.measureText(sign.glyph);
  ctx.fillText(sign.glyph, gx, baseline);
  // bars struck across the glyph, centered on its height, overhanging it a little on both sides
  const h = m.actualBoundingBoxAscent, w = m.width;
  for (let i = 0; i < sign.bars; i++) {
    const by = baseline - h * (0.5 + (i - (sign.bars - 1) / 2) * 0.28);
    ctx.fillRect(gx - 1, by - 0.6, w + 2, 1.2);
  }
  ctx.restore();
}

/** Stats panel: name and currency on one row (name on its reading side), need bars below. Returns the y above it. */
function drawHud(ctx: CanvasRenderingContext2D, v: View, cx: number, bottom: number): number {
  const barW = 70, barH = 4, barGap = 4, pad = 7, rowH = 12, sectionGap = 6, textGap = 10;
  const coins = String(Math.floor(v.currency));
  ctx.font = "bold 11px -apple-system, sans-serif";
  const nameW = Math.ceil(ctx.measureText(v.name).width), coinW = Math.ceil(amountWidth(ctx, coins));
  const boxW = Math.max(barW, nameW + textGap + coinW) + pad * 2; // long names widen the panel
  const barsH = NEED_IDS.length * barH + (NEED_IDS.length - 1) * barGap;
  const boxH = pad + rowH + sectionGap + barsH + pad;
  const x = cx - boxW / 2;
  const y = bottom - boxH;
  roundRect(ctx, x, y, boxW, boxH, 7, theme.hud.panel);

  // Both texts share a baseline that centers a digit's height on the row (Hebrew letters are about as tall),
  // so letters line up and descenders like ק or ן hang below instead of pulling the name up.
  const baseline = y + pad + rowH / 2 + ctx.measureText("0").actualBoundingBoxAscent / 2;
  const text = (t: string, color: string, atRight: boolean, rtl: boolean) => {
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.textAlign = atRight ? "right" : "left";
    ctx.fillStyle = color;
    ctx.fillText(t, atRight ? x + boxW - pad : x + pad, baseline);
  };
  const rtl = /[\u0590-\u05FF]/.test(v.name); // Hebrew/Yiddish names sit at the right, currency at the left
  text(v.name, theme.hud.text, rtl, rtl);
  ctx.fillStyle = theme.currency.color;
  drawAmount(ctx, coins, rtl ? x + pad : x + boxW - pad - coinW, baseline);
  ctx.direction = "ltr";
  ctx.textAlign = "left";

  const barsTop = y + pad + rowH + sectionGap;
  NEED_IDS.forEach((id, i) => {
    const by = barsTop + i * (barH + barGap);
    roundRect(ctx, x + pad, by, boxW - pad * 2, barH, 2, theme.hud.track);
    // past full, the overshoot can't widen the bar: it swells taller instead (centered on its track)
    const n = v.needs[id], over = Math.max(0, n - 1), h = barH * (1 + over * BAR_SWELL);
    const bw = (boxW - pad * 2) * Math.max(0, Math.min(1, n));
    roundRect(ctx, x + pad, by - (h - barH) / 2, bw, h, h / 2, theme.needs[id].color);
    const shine = Math.min(0.55, Math.abs(v.needVelocity?.[id] ?? 0) * 0.35);
    if (shine > 0.01 && bw > 0) {
      ctx.save();
      ctx.globalAlpha = shine;
      roundRect(ctx, x + pad, by - (h - barH) / 2, bw, h, h / 2, "#ffffff");
      ctx.restore();
    }
  });
  return y - 6;
}

function drawBubble(ctx: CanvasRenderingContext2D, lines: string[], cx: number, bottom: number) {
  ctx.font = "12px -apple-system, sans-serif";
  const lh = 15, pad = 7;
  const w = Math.min(CANVAS_W - 4, Math.max(...lines.map((l) => ctx.measureText(l).width)) + pad * 2);
  const h = lines.length * lh + pad * 2 - 3;
  const x = Math.max(2, cx - w / 2);
  const y = Math.max(2, bottom - h);
  roundRect(ctx, x, y, w, h, 8, "rgba(255,255,255,0.95)");
  ctx.strokeStyle = theme.pet.outline;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = "#222";
  lines.forEach((l, i) => {
    // Hebrew/Yiddish lines run right-to-left: lay them out RTL, right-aligned, so punctuation lands right
    const rtl = /[\u0590-\u05FF]/.test(l);
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.textAlign = rtl ? "right" : "left";
    ctx.fillText(l, rtl ? x + w - pad : x + pad, y + pad + 10 + i * lh);
  });
  ctx.direction = "ltr";
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, fill: string) {
  ctx.beginPath();
  ctx.roundRect(x, y, Math.max(0, w), h, r);
  ctx.fillStyle = fill;
  ctx.fill();
}
