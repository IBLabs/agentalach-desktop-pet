// Shop ("המכולת"): skins and accessories for the pet, bought with the coins it earns. Opens from the
// pie menu as a little storefront above the pet: tabs per slot, a grid of cards, each showing the pet
// wearing that item. Hovering a card also tries it on the real pet.
// Catalog + look: theme.shop / theme.text.shop; prices + size: balance.shop.
import { floorY, leftX, rightX } from "./screen";
import { balance, fmt, ShopItem, theme } from "./config";
import { drawPetPreview, Outfit } from "./render";
import { draggable, injectDragStyles } from "./drag";

const SB = balance.shop;
const ST = theme.shop;
const TS = theme.text.shop as Record<string, string>;
const PRICES = SB.prices as Record<string, number>;
const PREVIEW_W = 88, PREVIEW_H = 80, PREVIEW_PET = 42;

/** What the shop needs from the game: the saved shop state and the wallet. */
export interface ShopHost {
  state: { owned: string[]; equipped: Record<string, string> };
  coins: () => number;
  spend: (amount: number) => void;
  save: () => void;
  /** Called after a purchase (the pet reacts). */
  bought: (item: ShopItem) => void;
  focusWindow: () => Promise<void>;
}

interface Card { item: ShopItem; el: HTMLElement; canvas: HTMLCanvasElement; tag: HTMLElement; outfit: Outfit; msgUntil: number }

let host: ShopHost | null = null;
let panel: HTMLElement | null = null;
let wallet: HTMLElement | null = null;
let cards: Card[] = [];
let hoverId: string | null = null;
let tab = ST.slots[0].id; // last tab viewed (opens on the first slot)
let shownCoins = -1;
let lastPreview = 0;
let anchor = { x: 0, y: 0 };

const items = ST.items;
const byId = new Map(items.map((i) => [i.id, i]));
const slots = new Map(ST.slots.map((s) => [s.id, s]));
const price = (it: ShopItem) => PRICES[it.id] ?? 0;
const owns = (it: ShopItem) => price(it) === 0 || !!host?.state.owned.includes(it.id);

/** Item worn in a slot: the saved choice ("" = nothing), else the slot's free default (optional slots: nothing). */
function worn(slot: string, eq: Record<string, string>): ShopItem | undefined {
  const id = eq[slot];
  if (id === "") return undefined;
  if (id && byId.has(id)) return byId.get(id);
  return slots.get(slot)?.optional ? undefined : items.find((i) => i.slot === slot && price(i) === 0);
}

export function outfitOf(eq: Record<string, string>): Outfit {
  const o: Outfit = { hide: [], parts: [], faceParts: [] };
  for (const slot of ST.slots) {
    const it = worn(slot.id, eq);
    if (!it) continue;
    o.body = it.body ?? o.body;
    o.face = it.face ?? o.face;
    o.cheeks = it.cheeks ?? o.cheeks;
    o.ball = it.ball ?? o.ball;
    o.hide.push(...(it.hides ?? []));
    (slot.faceLayer ? o.faceParts : o.parts).push(...(it.parts ?? []));
  }
  return o;
}

let cached = { key: "", outfit: outfitOf({}) };
/** What the pet wears right now (including the card being hovered in the shop, as a try-on). */
export function currentOutfit(): Outfit {
  if (!host) return cached.outfit;
  const hov = hoverId ? byId.get(hoverId) : undefined;
  const eq = hov ? { ...host.state.equipped, [hov.slot]: hov.id } : host.state.equipped;
  const key = JSON.stringify(eq);
  if (key !== cached.key) cached = { key, outfit: outfitOf(eq) };
  return cached.outfit;
}

// ---- styles -------------------------------------------------------------------------------
function injectStyles() {
  const C = ST.colors, F = theme.board;
  const st = document.createElement("style");
  st.textContent = `
  .shop {
    --paper:${C.paper}; --card:${C.card}; --edge:${C.cardEdge}; --ink:${C.ink}; --muted:${C.muted}; --accent:${C.accent};
    --coin:${C.coin}; --coin-edge:${C.coinEdge}; --worn:${C.equipped};
    position:fixed; left:0; top:0; box-sizing:border-box; direction:rtl; display:flex; flex-direction:column;
    color:var(--ink); font-family:${F.fontBody}; background:var(--paper); border-radius:12px; overflow:hidden;
    box-shadow: 0 1px 0 rgba(0,0,0,.08), 0 14px 30px -8px rgba(0,0,0,.5), 0 2px 6px rgba(0,0,0,.18);
    transform-origin:50% 100%; z-index:6; pointer-events:auto; cursor:default; outline:none; will-change:transform;
  }
  .shop .awning {
    flex:none; height:22px; position:relative;
    background:repeating-linear-gradient(90deg, ${C.stripe} 0 22px, ${C.stripeAlt} 22px 44px);
    box-shadow: inset 0 -3px 4px -2px rgba(0,0,0,.18);
  }
  .shop .awning::after { /* scalloped edge */
    content:""; position:absolute; left:0; right:0; top:100%; height:11px; z-index:1;
    background:
      radial-gradient(circle at 11px 0, ${C.stripe} 10.5px, transparent 11px) 0 0/44px 11px repeat-x,
      radial-gradient(circle at 11px 0, ${C.stripeAlt} 10.5px, transparent 11px) 22px 0/44px 11px repeat-x;
    filter: drop-shadow(0 2px 1.5px rgba(0,0,0,.18));
  }
  .shop header { flex:none; display:flex; align-items:flex-end; justify-content:space-between; gap:8px; padding:18px 14px 8px; }
  .shop .masthead { font-family:${F.fontMasthead}; font-weight:700; font-size:32px; line-height:.9; letter-spacing:-.5px; }
  .shop .sub { font-size:10px; color:var(--muted); margin-top:3px; }
  .shop .wallet {
    display:inline-flex; align-items:center; gap:5px; height:24px; padding:0 9px 0 4px; border-radius:999px; direction:ltr;
    background:var(--ink); color:#fff; font:700 12px -apple-system, sans-serif; font-variant-numeric:tabular-nums;
  }
  .shop i.coin {
    display:inline-block; flex:none; width:14px; height:14px; border-radius:50%; box-sizing:border-box;
    background:radial-gradient(circle at 35% 30%, #fff4c9 0 18%, var(--coin) 22%); border:1.5px solid var(--coin-edge);
  }
  .shop .wallet i.coin { width:16px; height:16px; }
  .shop nav { flex:none; display:flex; gap:4px; padding:0 12px 8px; overflow-x:auto; scrollbar-width:none; }
  .shop nav button {
    all:unset; cursor:pointer; box-sizing:border-box; display:inline-flex; align-items:center; gap:6px; flex:none;
    height:22px; padding-inline:10px; border-radius:999px; font:700 11px -apple-system, sans-serif; line-height:1;
    color:var(--muted); border:1px solid rgba(28,26,22,.2); transition:background .12s, color .12s, border-color .12s;
  }
  .shop nav button:hover { color:var(--ink); border-color:rgba(28,26,22,.45); }
  .shop nav button.on { background:var(--ink); color:var(--paper); border-color:var(--ink); }
  .shop .grid {
    flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain; display:grid; grid-template-columns:repeat(3, minmax(0, 1fr));
    grid-auto-rows:max-content; gap:8px; padding:4px 12px 12px; align-content:start;
    scrollbar-width:thin; scrollbar-color:rgba(28,26,22,.3) transparent;
  }
  .shop .grid::-webkit-scrollbar { width:4px; }
  .shop .grid::-webkit-scrollbar-thumb { background:rgba(28,26,22,.3); border-radius:4px; }
  .shop .card {
    cursor:pointer; box-sizing:border-box; position:relative; display:flex; flex-direction:column; align-items:center; outline:none;
    padding:2px 2px 5px; border-radius:10px; background:var(--card); border:2px solid var(--edge); box-shadow:0 1px 0 rgba(0,0,0,.04);
    transition:transform .12s, box-shadow .12s, border-color .12s;
  }
  .shop .card[hidden] { display:none; }
  .shop .card:hover { transform:translateY(-2px); border-color:var(--ink); box-shadow:0 4px 10px -4px rgba(0,0,0,.25); }
  .shop .card.worn { border-color:var(--worn); }
  .shop .card canvas { position:static; display:block; flex:none; width:${PREVIEW_W}px; height:${PREVIEW_H}px; }
  .shop .card > span { flex:none; }
  .shop .card .name { font-size:11px; font-weight:700; text-align:center; line-height:1.15; margin-top:1px; min-height:13px; }
  .shop .card .tag {
    display:inline-flex; align-items:center; justify-content:center; gap:4px; margin-top:5px; height:18px; padding:0 8px;
    border-radius:999px; font:700 10.5px -apple-system, sans-serif; line-height:1; white-space:nowrap;
    background:rgba(28,26,22,.07); color:var(--ink);
  }
  .shop .card .tag .num { direction:ltr; font-variant-numeric:tabular-nums; }
  .shop .card .tag i.coin { width:12px; height:12px; }
  .shop .card.owned .tag { background:var(--ink); color:var(--paper); }
  .shop .card.worn .tag { background:var(--worn); color:#fff; }
  .shop .card .tag .off { display:none; }
  .shop .card.removable:hover .tag { background:var(--accent); }
  .shop .card.removable:hover .tag .on { display:none; }
  .shop .card.removable:hover .tag .off { display:inline; }
  .shop .card.poor .tag { color:var(--muted); }
  .shop .card.poor canvas { opacity:.55; }
  .shop .card .tag.msg { background:var(--accent); color:#fff; }
  .shop button.x {
    all:unset; cursor:pointer; box-sizing:border-box; position:absolute; top:3px; left:5px; z-index:2;
    width:16px; height:16px; border-radius:50%; display:flex; align-items:center; justify-content:center;
    font:600 13px/1 -apple-system, sans-serif; color:var(--ink); background:var(--paper);
    box-shadow:0 1px 2px rgba(0,0,0,.25); transition:background .12s;
  }
  .shop button.x:hover { background:#fff; }
  /* the × is two bars (a text glyph sits low in its line box) */
  .shop button.x::before, .shop button.x::after {
    content:""; position:absolute; left:50%; top:50%; width:8px; height:1.6px; border-radius:1px; background:currentColor;
  }
  .shop button.x::before { transform:translate(-50%, -50%) rotate(45deg); }
  .shop button.x::after { transform:translate(-50%, -50%) rotate(-45deg); }
  .shop .spark { position:absolute; width:8px; height:8px; margin:-4px; border-radius:50%; pointer-events:none;
    background:var(--coin); box-shadow:0 0 0 1.5px var(--coin-edge) inset; }
  `;
  document.head.appendChild(st);
}

const el = (tag: string, cls = "", text = "") => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};

// ---- cards ------------------------------------------------------------------------------
function renderCard(c: Card) {
  if (!host) return;
  const it = c.item, eq = host.state.equipped;
  const isWorn = worn(it.slot, eq) === it;
  const own = owns(it);
  const optional = !!slots.get(it.slot)?.optional;
  c.el.classList.toggle("worn", isWorn);
  c.el.classList.toggle("owned", own && !isWorn);
  c.el.classList.toggle("removable", isWorn && optional);
  c.el.classList.toggle("poor", !own && host.coins() < price(it));
  c.outfit = outfitOf({ ...eq, [it.slot]: it.id });
  if (performance.now() < c.msgUntil) return; // showing "not enough coins" for a moment
  c.tag.className = "tag";
  c.tag.replaceChildren();
  if (isWorn) c.tag.append(el("span", "on", `✓ ${TS.equipped}`), el("span", "off", TS.remove));
  else if (own) c.tag.append(el("span", "", TS.equip));
  else c.tag.append(el("i", "coin"), el("span", "num", String(price(it))));
}

function refresh() {
  for (const c of cards) renderCard(c);
  if (wallet && host) {
    shownCoins = Math.floor(host.coins());
    wallet.lastChild!.textContent = String(shownCoins);
  }
  lastPreview = 0; // redraw previews now
}

function choose(c: Card) {
  if (!host) return;
  const it = c.item;
  if (worn(it.slot, host.state.equipped) === it) {
    if (slots.get(it.slot)?.optional) equip(it.slot, "");
    return;
  }
  if (!owns(it)) {
    const need = price(it) - Math.floor(host.coins());
    if (need > 0) return tooPoor(c, need);
    host.spend(price(it));
    host.state.owned.push(it.id);
    celebrate(c);
    host.bought(it);
  }
  equip(it.slot, it.id);
}

function equip(slot: string, id: string) {
  if (!host) return;
  host.state.equipped[slot] = id;
  host.save();
  refresh();
}

function tooPoor(c: Card, need: number) {
  c.el.animate(
    [0, -5, 5, -4, 4, -2, 0].map((x) => ({ transform: `translateX(${x}px)` })),
    { duration: 360, easing: "ease-out" },
  );
  c.msgUntil = performance.now() + 1500;
  c.tag.className = "tag msg";
  c.tag.replaceChildren(el("span", "", fmt(TS.tooPoor, { need })));
  setTimeout(() => cards.includes(c) && renderCard(c), 1550);
}

/** Purchase flourish: the card pops and a few coins burst out of its price tag. */
function celebrate(c: Card) {
  c.el.animate(
    [{ transform: "scale(1)" }, { transform: "scale(1.08)", offset: 0.35 }, { transform: "scale(.98)", offset: 0.7 }, { transform: "scale(1)" }],
    { duration: 420, easing: "ease-out" },
  );
  const x = c.tag.offsetLeft + c.tag.offsetWidth / 2, y = c.tag.offsetTop + c.tag.offsetHeight / 2;
  for (let i = 0; i < 7; i++) {
    const s = el("i", "spark");
    s.style.left = `${x}px`;
    s.style.top = `${y}px`;
    c.el.append(s);
    const a = -Math.PI / 2 + (i - 3) * 0.42, d = 30 + Math.random() * 18;
    s.animate(
      [{ transform: "translate(0,0) scale(1)", opacity: 1 }, { transform: `translate(${Math.cos(a) * d}px, ${Math.sin(a) * d}px) scale(.4)`, opacity: 0 }],
      { duration: 520 + Math.random() * 160, easing: "cubic-bezier(.2,.7,.3,1)", fill: "forwards" },
    ).finished.then(() => s.remove());
  }
}

function drawPreviews(t: number) {
  for (const [i, c] of cards.entries()) {
    if (c.el.hidden) continue;
    const ctx = c.canvas.getContext("2d")!;
    ctx.clearRect(0, 0, PREVIEW_W, PREVIEW_H);
    // only the card under the cursor bobs; the rest hold their first frame
    drawPetPreview(ctx, c.outfit, PREVIEW_W / 2, PREVIEW_H - 8, PREVIEW_PET, hoverId === c.item.id ? t + i : 0);
  }
}

function showTab(id: string) {
  tab = id;
  if (!panel) return;
  for (const b of panel.querySelectorAll<HTMLElement>("nav button")) b.classList.toggle("on", b.dataset.tab === id);
  for (const c of cards) c.el.hidden = c.item.slot !== id;
  lastPreview = 0;
}

// ---- the panel ----------------------------------------------------------------------------
function place(p: HTMLElement) {
  const w = p.offsetWidth, h = p.offsetHeight, m = 8;
  const x = Math.min(Math.max(anchor.x - w / 2, leftX() + m), rightX() - w - m);
  const y = Math.max(m, anchor.y - h);
  p.style.left = `${x}px`;
  p.style.top = `${y}px`;
  p.style.transformOrigin = `${Math.min(Math.max(anchor.x - x, 0), w)}px 100%`;
}

export function openShop() {
  if (panel || !host) return;
  const h = host;
  const p = el("div", "shop");
  p.tabIndex = -1;
  p.style.width = `${SB.widthPx}px`;
  p.style.height = `${Math.min(SB.maxHeightPx, floorY() - 16)}px`;

  const title = el("div");
  title.append(el("div", "masthead", TS.masthead), el("div", "sub", TS.subtitle));
  wallet = el("div", "wallet");
  wallet.append(el("i", "coin"), el("b", "", "0"));
  const head = el("header");
  head.append(title, wallet);

  const nav = el("nav");
  for (const { id, name } of ST.slots) {
    const b = el("button", "", name);
    b.dataset.tab = id;
    b.addEventListener("click", () => showTab(id));
    nav.append(b);
  }

  const grid = el("div", "grid");
  const dpr = window.devicePixelRatio || 1;
  cards = items.map((item) => {
    const card = el("div", "card"); // a div, not a <button>: WebKit squashes flex buttons in a grid
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    const canvas = el("canvas") as HTMLCanvasElement;
    canvas.width = PREVIEW_W * dpr;
    canvas.height = PREVIEW_H * dpr;
    canvas.getContext("2d")!.scale(dpr, dpr);
    const tag = el("span", "tag");
    card.append(canvas, el("span", "name", item.name), tag);
    grid.append(card);
    const c: Card = { item, el: card, canvas, tag, outfit: outfitOf({}), msgUntil: 0 };
    card.addEventListener("click", () => choose(c));
    card.addEventListener("mouseenter", () => ((hoverId = item.id), (lastPreview = 0)));
    card.addEventListener("mouseleave", () => hoverId === item.id && ((hoverId = null), (lastPreview = 0)));
    return c;
  });

  const close = el("button", "x");
  close.setAttribute("aria-label", "close");
  close.title = "esc";
  close.addEventListener("click", closeShop);

  p.append(close, el("div", "awning"), head, nav, grid);
  p.addEventListener("mousedown", (e) => e.stopPropagation()); // never reaches the pet underneath
  p.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeShop();
  });
  document.body.appendChild(p);
  draggable(p);
  panel = p;
  showTab(tab);
  refresh();
  place(p);
  p.animate(
    [
      { transform: "scale(.82) rotate(-1deg)", opacity: 0 },
      { transform: "scale(1.03) rotate(-.4deg)", opacity: 1, offset: 0.6 },
      { transform: "scale(.99) rotate(-.5deg)", offset: 0.82 },
      { transform: "scale(1) rotate(-.5deg)", opacity: 1 },
    ],
    { duration: 420, easing: "ease-out", fill: "both" },
  );
  h.focusWindow().finally(() => p.focus({ preventScroll: true }));
}

export function closeShop() {
  const p = panel;
  if (!p) return;
  panel = null;
  wallet = null;
  cards = [];
  hoverId = null;
  p.style.pointerEvents = "none";
  p.animate(
    [{ transform: "scale(1) rotate(-.5deg)", opacity: 1 }, { transform: "scale(.9) rotate(-.5deg)", opacity: 0 }],
    { duration: 180, easing: "cubic-bezier(.4,0,1,1)", fill: "both" },
  ).finished.then(() => p.remove());
}

export function startShop(h: ShopHost) {
  host = h;
  injectStyles();
  injectDragStyles();
}

/** Called every frame with the point just above the pet's head (where the shop opens; it doesn't follow the pet). */
export function stepShop(x: number, headY: number) {
  anchor = { x, y: headY };
  if (!panel || !host) return;
  if (Math.floor(host.coins()) !== shownCoins) refresh(); // earned (or spent) coins: prices may become affordable
  const now = performance.now();
  if (now - lastPreview >= 1000 / balance.renderFps) {
    lastPreview = now;
    drawPreviews(now / 1000);
  }
}

/** Is the window point over the shop (so the overlay should take the mouse)? */
export function overShop(x: number, y: number) {
  if (!panel) return false;
  const r = panel.getBoundingClientRect();
  return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

export const shopOpen = () => panel !== null;
