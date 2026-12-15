import { invoke } from "@tauri-apps/api/core";
import titleUrl from "./assets/title.png";
import { StateId, theme } from "./config";
import { draggable } from "./drag";
import { amountWidth, drawAmount, drawPetPreview, Outfit } from "./render";
import { floorY, leftX, rightX } from "./screen";
import type { GameState } from "./sim";

const title = new Image();
title.src = titleUrl;
const T = theme.text.photo;
const C = theme.shop.colors;
type Palette = { name: string; sky: string; light: string; paper: string; ink: string; accent: string };
const palettes: Palette[] = T.palettes;
let selected = palettes[0];
type Pose = { state: StateId; facing: 1 | -1; since: number; x: number; groundY: number };
let panel: HTMLElement | null = null;

export const photoOpen = () => panel !== null;

export function closePhoto() {
  panel?.remove();
  panel = null;
}

export function overPhoto(x: number, y: number) {
  const r = panel?.getBoundingClientRect();
  return !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

// Freeze the pose (including spinning accessories) before the player starts changing colors.
function capturePet(outfit: Outfit, pose: Pose) {
  const pet = document.createElement("canvas");
  pet.width = 1080;
  pet.height = 768;
  const ctx = pet.getContext("2d")!;
  ctx.scale(3, 3);
  const time = Math.max(0, performance.now() - pose.since) / 1000;
  drawPetPreview(ctx, outfit, 180, 225, pose.state === "happy" ? 132 : 148, time, pose.state, pose.facing);
  return pet;
}

function portrait(canvas: HTMLCanvasElement, pet: HTMLCanvasElement, name: string, amount: string, colors: Palette) {
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(3, 0, 0, 3, 0, 0);
  const box = (x: number, y: number, w: number, h: number, r: number, color: string) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  };
  box(0, 0, 360, 450, 0, colors.paper);
  ctx.save();
  box(12, 12, 336, 244, 12, colors.sky);
  ctx.clip();
  ctx.translate(180, 185);
  ctx.fillStyle = colors.light;
  for (let i = 0; i < 24; i++) {
    ctx.rotate(Math.PI / 12);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(280, -18);
    ctx.lineTo(280, 18);
    ctx.fill();
  }
  ctx.beginPath();
  ctx.ellipse(0, 92, 245, 65, 0, 0, Math.PI * 2);
  ctx.fillStyle = colors.paper;
  ctx.fill();
  ctx.restore();

  for (const [x, y, r] of [[55, 100, 11], [79, 80, 5], [295, 158, 12], [315, 137, 5], [275, 59, 7], [66, 182, 6]]) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(r, r);
    ctx.fillStyle = C.card;
    ctx.fill(new Path2D("M0 -1.3 Q.12 -.12 1 0 Q.12 .12 0 1.3 Q-.12 .12 -1 0 Q-.12 -.12 0 -1.3"));
    ctx.restore();
  }
  ctx.drawImage(pet, 0, 0, 360, 256);

  ctx.save();
  ctx.textAlign = "center";
  ctx.fillStyle = colors.ink;
  ctx.font = `bold 36px ${theme.board.fontMasthead}`;
  ctx.letterSpacing = "-1.4px";
  ctx.fillText(name, 180, 282, 314);
  ctx.restore();

  ctx.font = "bold 20px -apple-system, sans-serif";
  const width = amountWidth(ctx, amount);
  box(180 - width / 2 - 16, 298, width + 32, 33, 17, C.coin);
  ctx.fillStyle = C.ink;
  drawAmount(ctx, amount, 180 - width / 2, 322);
  if (!title.naturalWidth) return;
  // Tint the white intro artwork without changing the paper underneath.
  const logo = document.createElement("canvas");
  logo.width = title.naturalWidth;
  logo.height = title.naturalHeight;
  const ink = logo.getContext("2d")!;
  ink.drawImage(title, 0, 0);
  ink.globalCompositeOperation = "source-in";
  ink.fillStyle = colors.accent;
  ink.fillRect(0, 0, logo.width, logo.height);
  ctx.drawImage(logo, 70, 350, 220, 220 * logo.height / logo.width);
}

// Keep the hit area still while its contents tilt, so the transform never feeds back into the angle.
function tiltOnHover(panel: HTMLElement, surface: HTMLElement) {
  const reset = () => {
    surface.style.transform = "";
    surface.style.removeProperty("--tilt-shadow");
    surface.classList.remove("lit");
  };
  panel.addEventListener("mousemove", (e) => {
    if (e.buttons) return;
    const r = panel.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - 0.5;
    const y = (e.clientY - r.top) / r.height - 0.5;
    surface.style.transform = `perspective(1100px) rotateX(${-9 * y}deg) rotateY(${12 * x}deg)`;
    surface.style.setProperty("--tilt-shadow", `${-20 * x}px ${10 - 16 * y}px 34px #23170850`);
    surface.style.setProperty("--shine", `${50 + 62 * x + 30 * y}%`);
    surface.classList.add("lit");
  });
  panel.addEventListener("mouseleave", reset);
  panel.addEventListener("mousedown", (e) => {
    if (!(e.target as Element).closest("button")) reset();
  });
}

export function openPhoto(game: GameState, outfit: Outfit, pose: Pose) {
  const p = document.createElement("section");
  panel = p;
  p.className = "pet-photo";
  p.setAttribute("aria-label", T.menuAction);
  const styles = document.createElement("style");
  styles.textContent = `
    .pet-photo { position:fixed; z-index:7; width:min(340px,95vw,calc((100vh - 148px) * .8)); border-radius:14px; }
    .pet-photo .surface { position:relative; transition:transform 160ms ease-out, box-shadow 160ms ease-out;
      background:${C.paper}; color:${C.ink}; border-radius:14px; text-align:center;
      box-shadow:var(--tilt-shadow, 0 6px 30px #23170845),0 1px 4px #23170833; font:13px -apple-system,sans-serif; }
    .pet-photo .surface::after { content:""; position:absolute; inset:0; border-radius:inherit;
      pointer-events:none; opacity:0; transition:opacity 160ms ease-out;
      background:linear-gradient(115deg, transparent calc(var(--shine) - 17%),
        #ffffff2e calc(var(--shine) - 5%), #ffffff40 var(--shine),
        #ffffff24 calc(var(--shine) + 5%), transparent calc(var(--shine) + 14%)); }
    .pet-photo .surface.lit::after { opacity:1; }
    .pet-photo canvas { display:block; width:100%; border-radius:14px; }
    .pet-photo button { cursor:pointer; border:none; background:${C.cardEdge}; color:${C.ink};
      width:44%; padding:9px 0; margin:0 1%; border-radius:8px; font:600 14px -apple-system,sans-serif; }
    .pet-photo button.close { position:absolute; top:17px; right:17px; width:26px; height:26px;
      border-radius:50%; padding:0; font-size:19px; background:${C.paper}; }
    .pet-photo .swatches { display:flex; gap:12px; justify-content:center; padding:11px 0 14px; }
    .pet-photo .swatches button { width:24px; height:24px; padding:0; margin:0; border-radius:50%;
      box-shadow:inset 0 0 0 1px #0002; }
    .pet-photo .swatches button[aria-pressed=true] { outline:2px solid ${C.ink}; outline-offset:2px; }
    @media (prefers-reduced-motion: reduce) {
      .pet-photo .surface { transform:none !important; --tilt-shadow:initial !important; }
      .pet-photo .surface::after { display:none; }
    }
    .pet-photo button:hover { filter:brightness(.94); }
    .pet-photo button:active { transform:scale(.96); }
    .pet-photo output { display:block; padding:10px 5px 13px; color:${C.muted}; }
  `;
  const surface = document.createElement("div");
  surface.className = "surface";
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1350;
  const pet = capturePet(outfit, pose);
  const name = game.name;
  const amount = Math.floor(game.currency).toLocaleString("en-US");
  const close = document.createElement("button");
  close.className = "close";
  close.textContent = "×";
  close.ariaLabel = close.title = T.close;
  close.onclick = closePhoto;
  const copy = document.createElement("button");
  copy.className = "primary";
  copy.textContent = T.copy;
  let copyTimer: number | undefined;
  function resetCopyLabel() {
    window.clearTimeout(copyTimer);
    copy.textContent = T.copy;
  }
  const save = document.createElement("button");
  save.textContent = T.save;
  const status = document.createElement("output");
  status.textContent = T.hint;

  const swatches = document.createElement("div");
  swatches.className = "swatches";
  swatches.setAttribute("role", "group");
  swatches.setAttribute("aria-label", T.paletteLabel);
  function redraw() {
    portrait(canvas, pet, name, amount, selected);
    copy.style.backgroundColor = selected.accent;
    copy.style.color = selected.paper;
    swatches.querySelectorAll("button").forEach((button, i) => {
      button.setAttribute("aria-pressed", String(palettes[i] === selected));
    });
  }
  for (const palette of palettes) {
    const button = document.createElement("button");
    button.title = button.ariaLabel = palette.name;
    button.style.background = `linear-gradient(135deg, ${palette.light} 50%, ${palette.sky} 50%)`;
    button.onclick = () => {
      resetCopyLabel();
      selected = palette;
      status.textContent = T.hint;
      status.title = "";
      redraw();
    };
    swatches.append(button);
  }
  redraw();
  copy.disabled = save.disabled = true;
  title.decode().then(() => {
    redraw();
    copy.disabled = save.disabled = false;
  }).catch(() => { status.textContent = T.failed; });

  async function exportPhoto(command: "copy_photo" | "save_photo") {
    resetCopyLabel();
    copy.disabled = save.disabled = true;
    try {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error("PNG encoding failed");
      const name = await invoke<string | null>(command, new Uint8Array(await blob.arrayBuffer()));
      if (command === "copy_photo") {
        copy.textContent = T.copied;
        copyTimer = window.setTimeout(resetCopyLabel, 1500);
      }
      status.textContent = command === "copy_photo" ? T.hint : T.saved;
      status.title = name ?? "";
    } catch (error) {
      console.error("Photo export failed", error);
      status.textContent = T.failed;
    } finally {
      copy.disabled = save.disabled = false;
    }
  }
  copy.onclick = () => exportPhoto("copy_photo");
  save.onclick = () => exportPhoto("save_photo");
  surface.append(canvas, close, swatches, copy, save, status);
  p.append(styles, surface);
  tiltOnHover(p, surface);
  document.body.appendChild(p);
  draggable(p);
  p.style.left = Math.max(leftX(), Math.min(pose.x - p.offsetWidth / 2, rightX() - p.offsetWidth)) + "px";
  p.style.top = Math.max(0, Math.min(pose.groundY - p.offsetHeight - 85, floorY() - p.offsetHeight)) + "px";
  p.animate([{ opacity: 0, transform: "scale(.92) rotate(-3deg)" }, { opacity: 1, transform: "none" }], 180);
}
