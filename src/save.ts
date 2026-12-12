// Save file = JSON in the app data dir, written and signed by the Rust side with this Mac's Secure
// Enclave key (see save_sign.rs).
import { invoke } from "@tauri-apps/api/core";
import { balance, randomName } from "./config";
import { GameState, newGame, newPetId } from "./sim";

const CURRENT_VERSION = balance.save.version;

/** migrations[n] upgrades a save from version n to n + 1. */
const migrations: Record<number, (s: any) => any> = {
  1: (s) => ({ ...s, place: null, saveVersion: 2 }), // v2: user-placed pet position
  2: (s) => ({ ...s, snoozeUntil: 0, saveVersion: 3 }), // v3: snooze
  3: (s) => ({ ...s, board: { seen: 0, name: "" }, saveVersion: 4 }), // v4: message board
  4: (s) => ({ ...s, shop: { owned: [], equipped: {} }, saveVersion: 5 }), // v5: shop (bought + worn items)
  5: (s) => ({ ...s, name: randomName(), saveVersion: 6 }), // v6: every pet has its own name
  6: (s) => ({ ...s, shortcuts: [], saveVersion: 7 }), // v7: pie-menu shortcuts
  7: (s) => ({ ...s, hotkeys: {}, saveVersion: 8 }), // v8: keyboard shortcuts for pie-menu items
  8: (s) => ({ ...s, board: { ...s.board, id: newPetId(), voted: [], mine: {} }, saveVersion: 9 }), // v9: upvotes
  9: (s) => ({ ...s, seenVersion: "", saveVersion: 10 }), // v10: changelog ("" = show this version's notes once)
  10: (s) => ({ ...s, saveVersion: 11 }), // v11: saves are signed by the device key, no longer by HMAC
  11: (s) => ({ ...s, shop: { ...s.shop, equipped: { ...s.shop?.equipped, head: "head_santa" } }, saveVersion: 12 }), // v12: every pet puts on the Christmas hat once
};

function migrate(raw: any): GameState {
  let s = raw;
  while ((s.saveVersion ?? 0) < CURRENT_VERSION) {
    const step = migrations[s.saveVersion ?? 0];
    if (!step) throw new Error(`no migration from v${s.saveVersion}`);
    s = step(s);
  }
  return s as GameState;
}

/** Saves from before signing (v1–v4) are accepted unsigned once; anything newer must be signed. */
const FIRST_SIGNED_VERSION = 5;
/** Saves up to v10 were signed with the old HMAC key: one whose HMAC still checks out is taken over as
 * it is, once (the Rust side stops reporting "hmac" after the first device-signed save). From v11 on
 * only a device-key signature counts. Temporary: goes away with the "hmac" case in save_sign.rs. */
const FIRST_DEVICE_SIGNED_VERSION = 11;

/**
 * Load the save. Statuses come from `check_save` (save_sign.rs).
 * - `tampered`: edited by hand (bad signature, unsigned but too new to predate signing, old HMAC
 *   format but too new to predate device keys). Keeps only harmless state (position, board) and
 *   starts its progression over.
 * - `moved`: properly signed, but by another device's key: the save came from another Mac
 *   (Migration Assistant, a restored backup) or this Mac's key was lost. The pet keeps everything,
 *   except that coins are capped like an unsigned legacy save's, since nothing vouches for them.
 */
export async function loadGame(now: number): Promise<{ state: GameState; fresh: boolean; tampered: boolean; moved: boolean }> {
  const base = newGame(now);
  try {
    const { status, json } = await invoke<{ status: string; json: string | null }>("load_save");
    const raw = json ? JSON.parse(json) : null;
    const version = raw?.saveVersion ?? 0;
    const tampered =
      status === "tampered" ||
      (status === "unsigned" && version >= FIRST_SIGNED_VERSION) ||
      (status === "hmac" && version >= FIRST_DEVICE_SIGNED_VERSION);
    if (raw && !tampered) {
      const loaded = migrate(raw);
      const moved = status === "moved";
      if (status === "unsigned" || moved) loaded.currency = Math.min(loaded.currency, balance.save.legacyMaxCoins); // can't vouch for it
      // Fill in any needs added to balance.json since this save was written.
      return { state: { ...base, ...loaded, needs: { ...base.needs, ...loaded.needs } }, fresh: false, tampered: false, moved };
    }
    if (tampered) {
      let keep: Partial<GameState> = {};
      try {
        const s = raw && migrate(raw);
        if (s) keep = { place: s.place ?? null, board: s.board ?? base.board, name: s.name || base.name, shortcuts: s.shortcuts ?? [], hotkeys: s.hotkeys ?? {}, seenVersion: s.seenVersion ?? "" };
      } catch { /* unreadable: nothing to keep */ }
      return { state: { ...base, ...keep }, fresh: !raw, tampered: true, moved: false };
    }
  } catch (e) {
    console.error("load failed, starting fresh", e);
  }
  return { state: base, fresh: true, tampered: false, moved: false };
}

export async function saveGame(s: GameState, now: number): Promise<void> {
  s.lastSeen = now;
  await invoke("write_save", { json: JSON.stringify(s) });
}
