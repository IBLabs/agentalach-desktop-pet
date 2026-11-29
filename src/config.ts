// Loads the data packs. Everything theme- or number-specific comes from here.
import themeJson from "@theme/theme.json";
import balanceJson from "@data/balance.json";

export type StateId =
  | "idle" | "walk" | "sleep" | "eat" | "happy" | "sulk" | "lift" | "held" | "land" | "leap" | "catch";
export type Eyes = "open" | "closed" | "happy" | "sad";

export type Mouth = "smile" | "frown" | "open" | "flat";

export interface Frame {
  sx?: number; sy?: number; dy?: number; tilt?: number; eyes?: Eyes; mouth?: Mouth; glyph?: string;
}
/** Decoration primitive. x/y/sizes are in units of pet size; x from center, y down from body top. */
export interface Part {
  type: "ellipse" | "rect" | "ring" | "logo" | "poly" | "text";
  x: number; y: number; color: string;
  rx?: number; ry?: number; w?: number; h?: number; r?: number; width?: number; rot?: number;
  a0?: number; a1?: number; // ellipse: only the arc from a0 to a1 (radians), closed straight across
  points?: [number, number][]; // poly: corners in pet-size units, relative to (x, y)
  repeat?: number; step?: number; // draw `repeat` copies, each `step` further down
  logo?: string; alpha?: number; // logo parts: id from theme.logos (w = width); any part: drawn at this opacity
  group?: string; // shop head items hide parts by group (e.g. the default "hat")
  text?: string; // text parts: drawn centered at (x, y), h = font size (pet-size units)
  clip?: boolean; // clipped to the body outline (clothes that follow its curve)
}
/** Vector logo: one SVG path (`d` string) in a width×height box. */
export interface Logo { path: string; width: number; height: number }
export interface Animation { fps: number; body: string; frames: Frame[]; loop?: boolean; hang?: boolean;
  outline?: { color: string; width: number } }
// loop: false = play once and hold the last frame; hang: true = body hangs from pet.grabAnchor (carried);
// outline = solid border around the whole pet silhouette

export interface PortalStyle {
  outline?: string; // carried pet's border while it's over this portal's drop zone
  holeCenter: string; holeEdge: string; glow: string;
  dot: string; // drop mark color
  mark: { rx: number; squash: number; lineWidth: number; dash: number[]; dashSpeed: number }; // drop mark: ry = rx × squash
  rings: { color: string; count: number; speed: number; fps: number; alpha: number };
  beam: { color: string; alpha: number; height: number; spread: number }; // height/spread in portal widths
}

/** A shop slot (tab): skins and head items always have one equipped; optional slots can be empty. */
export interface ShopSlot { id: string; name: string; faceLayer?: boolean; optional?: boolean }
/** A shop item: a skin (body/face/cheeks colors) and/or parts drawn on the pet. Price: balance.shop.prices. */
export interface ShopItem {
  id: string; slot: string; name: string;
  body?: string; face?: string; cheeks?: string;
  hides?: string[]; // theme part groups to hide while worn
  parts?: Part[];
  ball?: string; // while worn, the toss token is this ball (theme.token.balls) instead of a coin
}
export interface ShopTheme { colors: Record<string, string>; slots: ShopSlot[]; items: ShopItem[] }

export interface Theme {
  name: string;
  pet: {
    name: string; size: number; outline: string; shadow: string; headroom: number;
    hoverOutline?: { color: string; width: number }; // border shown while the cursor is over the pet
    grabAnchor: { x: number; y: number }; // where the cursor holds the pet (pet-size units, y down from body top)
    body: { shape: "dome" | "ellipse"; height: number; stroke: string | null };
    face: {
      color: string; lineWidth: number; lookShift: number;
      eyes: { x: number; y: number; rx: number; ry: number };
      mouth: { y: number; r: number; style: Mouth };
      cheeks?: { x: number; y: number; rx: number; ry: number; color: string };
    };
    parts: Part[];
  };
  currency: {
    name: string; short: string; color: string;
    sign?: { glyph: string; bars: number }; // made-up currency sign: a glyph with bars struck through it (like ¥ / €)
  };
  needs: Record<string, { name: string; color: string }>;
  hud: { panel: string; text: string; track: string };
  logos: Record<string, Logo>;
  particles: Record<string, { glyph: string; color: string; size: number; outline?: string }>; // floating emotes by event ID ({n} in a glyph = an amount)
  token: {
    color: string; edge: string; shine: string; radius: number; logo: { id: string; color: string; size: number; highlight?: string };
    balls: Record<string, { color: string; seam: string; shine: string }>; // token looks a shop item can swap in (ShopItem.ball)
  };
  toss: {
    aimColor: string;
    flashColor: string;
    combo: { label: string; text: string; fill: string; edge: string; ring: string; track: string }; // "×N combo" badge on the waiting token
  };
  menu: { slotFill: string; slotFillActive: string; ring: string; emptyRing: string; labelBg: string; labelText: string };
  portal: PortalStyle;
  snoozePortal: PortalStyle & { label: string; outline: string }; // label = notch text, outline = pet border when snapped
  intro: { title: string }; // first-launch entry screen
  board: { paper: string; paperEdge: string; ink: string; muted: string; accent: string; fontMasthead: string; fontBody: string }; // newspaper panel
  shop: ShopTheme;
  names: { first: string[]; last: string[] }; // each new pet gets a random "first last"
  states: Record<StateId, { animation: string }>;
  animations: Record<string, Animation>;
  text: Record<string, any>;
}

export const theme = themeJson as unknown as Theme;

const logoPaths: Record<string, Path2D> = {};
/** Fill a theme logo centered at (0, 0) at the given width, keeping its aspect ratio. */
export function drawLogo(ctx: CanvasRenderingContext2D, id: string, width: number, color: string) {
  const l = theme.logos[id];
  if (!l) return;
  const path = (logoPaths[id] ??= new Path2D(l.path));
  const k = width / l.width;
  ctx.save();
  ctx.scale(k, k);
  ctx.translate(-l.width / 2, -l.height / 2);
  ctx.fillStyle = color;
  ctx.fill(path);
  ctx.restore();
}
export const balance = balanceJson;
export const NEED_IDS: string[] = balance.needs.ids;

/** Fill "{key}" placeholders from vars. */
export function fmt(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`));
}

export function pick<T>(list: T[]): T {
  return list[Math.floor(Math.random() * list.length)];
}

/** A random name for a new pet, from theme.names (falls back to the theme's pet name). */
export function randomName(): string {
  const N = theme.names;
  return N?.first?.length && N?.last?.length ? `${pick(N.first)} ${pick(N.last)}` : theme.pet.name;
}

/** A random name that isn't `current` (unless the theme has only the one). */
export function newName(current: string): string {
  for (let i = 0; i < 20; i++) {
    const n = randomName();
    if (n !== current) return n;
  }
  return current;
}
