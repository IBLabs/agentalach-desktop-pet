# Agentalach

A tiny idle pet that lives at the bottom of your macOS screen in a transparent,
always-on-top, click-through overlay. Tauri v2 + vanilla TypeScript.

## Install

Download the `.dmg` from the [latest release](https://github.com/IBLabs/agentalach-desktop-pet/releases/latest),
open it and drag **Agentalach** into Applications. Then open it from Applications. It's signed and
notarized by Apple, so macOS opens it like any other app.

Or in Terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/IBLabs/agentalach-desktop-pet/main/install.sh | bash
```

It downloads the latest release, puts **Agentalach** in Applications (replacing an older copy and
quitting it if it's running), and launches it. Run it again any time to reinstall.

After that the pet **updates itself**: it checks for a new release shortly after launch and every
few hours (`updates` in `balance.json`), downloads it in the background, and restarts into it the
next time you're not interacting with it. Your save is kept. To update right away, use
**Check for Updates…** in the menu bar icon's menu (it also shows the installed version).

## Develop

```sh
npm install
npm run tauri dev
```

The pet lives in the menu bar (no Dock icon). Click the pet to pet it. Drag it to
move it somewhere out of the way: it stays there (saved) and only wanders
`wanderRadiusPx` around that spot.
Let go while still moving and you throw it: it flies on, lands a bit lower than where you let go
(with a little squash and stretch), and skids to a stop. Thrown off one side of the screen, it drops
back in through a portal near the other side. Tuning: `behavior.throw` in `data/balance.json`.
While you hold it, a portal opens nearby: drop it in (aim the shadow at the portal)
and it falls out of a second portal somewhere else on screen. Portal colors live in
the theme (`portal`), sizes and timings in `data/balance.json` (`portal`). Use the
tray menu to see stats, refill needs, give the pet a new random name (from `names` in the theme;
words: `renameAction` / `renamed`), or quit.

With more than one display connected, the tray menu gets a "Show on Screen" submenu: the pet lives on
one screen at a time (the main one by default; the choice is kept in `screen.txt` next to the save).
The overlay covers the screen below the menu bar, Dock included, but the pet stands on top of the
Dock (and inside a side Dock's edge). You can carry it over the Dock; let go there and it hops out.

## Folder layout

```
data/balance.json        all numbers: drain time, income rate, care bonus, costs, cooldowns, behavior weights
themes/<name>/theme.json all theme content: names, colors, animations, flavor text
src/
  config.ts   loads the theme + balance packs (generic types only)
  sim.ts      pure game logic: closed-form time advance, refill, petting, state choice
  save.ts     load/save + saveVersion migrations
  render.ts   draws the pet, HUD and speech bubble from theme animation frames
  main.ts     wiring: 1 Hz logic tick, low-fps render loop, hover click-through, tray, offline summary
src-tauri/src/lib.rs     overlay window, tray menu, save-file I/O (no game or theme knowledge)
```

The code only knows generic IDs: needs `need_a`/`need_b`/`need_c`, states
`idle walk sleep eat happy sulk`, and whatever animation IDs the theme defines.
Every visible word, color and animation comes from the theme.

### How it works

- **Needs** each drain linearly from 1 to 0 over `needs.drainHours`.
- **Income** = `baseRatePerMin × (1 + averageNeed × careBonus)`. Because needs drain
  linearly, `sim.advance(dt)` integrates this exactly. The same function handles a
  1-second tick, a laptop sleep, or a week offline.
- **Offline:** the save stores `lastSeen`. On launch the elapsed time goes through
  `advance()` once, and a "while you were away" bubble appears.
- **Behavior:** every few seconds the pet picks a state. If a need is below
  `lowThreshold`, the pet usually reacts to it using `lowNeedState` (e.g. low
  `need_b` → `sleep`). Otherwise it picks by `contentWeights`.
- **Click-through:** the window ignores the mouse until the cursor is over the
  pet (checked every 50 ms), then it accepts clicks.
- **Save:** `~/Library/Application Support/dev.local.desktop-pet/save.json`.
  Dev builds (`npm run tauri dev`) use `save-dev.json` in the same folder instead, so you can
  run the dev pet next to the installed one without them overwriting each other's save.
  The game autosaves and also saves on refill and quit. To change the save format,
  bump `save.version` in `balance.json` and add a step to `migrations` in `src/save.ts`.

## Token toss (minigame)

A token appears somewhere on screen (right-click the pet → first pie-menu slot, or tray menu → "Toss a token"). Press on it, pull back
like a slingshot (a dashed arc previews the throw) and let go. If the arc passes close to the pet,
or a bit above it, the pet times a leap to catch it mid-air, then flashes orange, smiles and eats it: each need rises by `toss.catchBoost` and the player earns `toss.catchCoins` (1), shown as a gold "+1" floating up (`particles.coin` in the theme). Three
tries per token. Look: `token` / `toss` in the theme; physics and tolerances: `toss` in `balance.json`.

Catches in a row build a combo: the Nth catch in a row pays `catchCoins` × N (capped at `toss.combo.maxMultiplier`, 5), with a
"×N combo!" popping up over the "+N". While a combo is live, the waiting token wears a "×N combo" badge showing what the next
catch pays, with a ring that drains over `toss.combo.windowSec` (30s; paused while a toss is in the air). A miss or running out
the clock ends it ("combo ✕"). Look: `toss.combo` and `particles.combo` / `particles.comboBreak` in the theme.

## Signed saves

The save file is `{"save": "<game JSON>", "alg": "p256", "pub": "<hex>", "sig": "<hex>"}`: an ECDSA
P-256 signature over the game JSON, made and checked by the Rust side (`save_sign.rs`) with a key that
was generated inside this Mac's Secure Enclave (Apple silicon, T2 Intel) and never leaves it.
`save-key.json` next to the save (`save-key-dev.json` for dev builds) holds only the enclave's wrapped
handle to that key, which is useless on any other Mac. There is no fallback: on a Mac without a Secure
Enclave (a VM, an Intel Mac without a T2 chip) the pet runs but nothing is saved or loaded.

The public key the app trusts is derived from the device key on every launch, never read from the
save; the `pub` in the file only tells "signed by another device" apart from "edited".

What `load_save` reports (also logged as `[save] loaded: …`), and what the game does with it
(`loadGame` in `src/save.ts`):

| status | meaning | result |
| --- | --- | --- |
| `ok` | signed by this Mac's key | loaded as is |
| `tampered` | bad or missing signature | keeps position, name, board and shortcuts; progression starts over; the pet says `text.saveTampered` |
| `moved` | properly signed, but by another device's key (Migration Assistant, a restored backup, a lost key file) | keeps everything, coins capped at `save.legacyMaxCoins`; says `text.saveMoved`; re-signed with this Mac's key on the next save |
| `hmac` | the old HMAC format (save versions 5–9) with a valid HMAC, on an install that hasn't written a device-signed save yet | taken over in full, once |
| `unsigned` | plain JSON from before signing (save versions 1–4) | accepted, coins capped at `save.legacyMaxCoins` |

**The old HMAC key is still in the app, for now.** Up to v0.3.20 saves were signed with a key baked in
at build time (`PET_SAVE_KEY`, 64 hex chars; the CI secret of the same name; without it builds use a
public dev key). Nothing is signed with it any more, but it stays, verify-only, so those saves can be
checked before the device key takes them over. While it is there, someone who digs it out of the
binary can still forge an old-format save and have it taken over by deleting `save-key.json`. Once
players have updated, remove the `hmac` case in `check_save`, `old_mac`, the key embedding in
`build.rs` and `PET_SAVE_KEY` in `release.yml`.

**What this does not stop.** The app is ad-hoc signed (no Apple Developer ID), so macOS can't tie the
enclave key to the app: a keychain-bound key needs a team-signed app and otherwise fails with
`errSecMissingEntitlement` (-34018). So, on their own Mac, a player can still:

- hand `save-key.json` to a short script that asks the enclave to sign an edited save (the key can't be
  copied out, but any process running as that user can use it);
- sign a save with a key of their own, which loads as `moved` (everything but the coin cap);
- patch the app itself.

It stops hand edits, and once the old key is removed there is no key to extract at all. With a
Developer ID signature (plus hardened runtime), the key could live in the data protection keychain
under the team's access group: then only the genuine app could use or replace it, and the first two
attacks above would go away.

## Pie menu

Hold right-click on the pet: 8 slots fan out around it. Move onto a slot and release to pick it;
releasing on an empty (dashed) slot does nothing. Or just right-click (two-finger tap / ctrl-click on a
trackpad) without moving: the menu stays open, click a slot to pick it, anywhere else or Esc to close. Slot actions are generic IDs in
`balance.json` (`menu.items`), clockwise from the top — toss, photo, board, refill, feed, shop and two shortcuts.

### Pet photos

Right-click your pet and choose the camera to freeze a portrait with its outfit, name and coin balance.
Pick a color using the swatches below the photo. The preview tilts as you move your cursor over it.
The exported photo stays flat and uses the selected colors. It never captures your desktop.
Choose **Copy image** and paste with ⌘V in Slack
or another chat, or **Save PNG** to keep a 1080 × 1350 image in Downloads. Drag the card to move it,
or close it with × or Esc.

### Shortcuts

The last two slots are the player's own shortcuts. An empty one (dashed, with a +) opens a picker: lock
the screen, an area screenshot copied to the clipboard (like ⌃⇧⌘4), a website (http/https only), or any
installed app (one searchable list: the Mac shortcuts first, then the apps with their real icons). After that the slot runs it; ⌥-click (or release with ⌥
held) to change or remove it. They live in the save (`shortcuts`); the work is done by `run_shortcut`
in `lib.rs` (lock uses `SACLockScreenImmediate`, so no Accessibility permission is needed). The first
screenshot asks for Screen Recording permission. Words: `text.shortcuts`.

### Keyboard shortcuts

Any pie-menu item can get a system-wide hotkey (works while another app is in front): ⌥-click the slot.
For a shortcut slot the picker has a "Keyboard shortcut" box; for the pet's own items (toss, board, shop,
…) a small panel opens with just that box. Click it and press the combo (it needs ⌘, ⌃ or ⌥, or an
F-key); ⌫ or Clear removes it. A combo another slot had moves to this one; one another app owns is
refused. The menu label shows the combo. Pet actions are skipped while the pet is snoozing or between
portals; launch/lock/screenshot shortcuts always run. Saved as `hotkeys` (action id → accelerator, save
v8); registered with `tauri-plugin-global-shortcut` (`hotkeys.ts`). Words: `text.hotkeys`.

## Shop (המכולת)

The shopping-bag slot opens a little storefront above the pet: tabs per slot (colors, hats,
glasses, neck) and a grid of cards, each showing the pet wearing that item over what it already wears.
Hovering a card tries it on the real pet too. Click a priced card to buy it with coins (it's worn right
away); click an owned card to wear it; click a worn glasses/neck item to take it off. Skins and hats
always have one worn (the free "קלאסי" / "המגבעת" are the defaults). It opens above the pet and stays put (drag it anywhere by its header or edges); the × in its corner (or Esc) closes it.
Bought and worn items live in the save (`shop`).
The catalog is `shop.items` in the theme: each item has a `slot` (from `shop.slots`) and a `name`, plus
skin colors (`body`, `face`, `cheeks`; other animations keep their shading relative to idle) and/or
`parts` drawn on the pet (same primitives as `pet.parts`, plus `poly` and half-`ellipse` arcs via `a0`/`a1`).
`hides` removes theme parts by `group` (the default hat parts are `"group": "hat"`); parts in a
`faceLayer` slot move with the eyes. Prices (0 = free, owned from the start) and panel size: `shop` in
`balance.json`; words: `text.shop`. Debug builds have a "+100 coins" item in the tray's Dev menu.

## Message board (הפשקביל)

Anyone can post a one-line headline to a board that every pet reads. Hold right-click on the pet →
newspaper slot (slot 2) opens a blank front page above the pet: type the headline, optionally sign it
(the name is remembered), Enter to send. Posting costs `board.postCost` currency (shown as the
paper's price), charged only once the post is accepted; the send button dims when you can't afford it.
This is enforced by the pet, not the server. Every pet polls the board (`board.pollSec`) and spins each
new post in as a miniature front page of *הפשקביל* floating above the pet for `board.showSec`
(hover to keep it up; the "סגירה" button closes it early and fills up as its time runs out). Drag a paper
off the pet to detach it: it stays where you drop it (no timer, visible while the pet is away) until
you close it, and the next headline can pop up above the pet meanwhile. A pet that was away only shows the latest `board.maxBacklog`;
a brand-new pet shows just the current headline. Posts under `board.breakingMin` old get a "מבזק" stamp.
The stacked-papers slot opens the whole paper: a phone-shaped (`board.feedWidthPx` ×
`board.feedAspect`) scrolling edition with every post on the board, newest first, loading older
issues `board.feedPage` at a time as you scroll. The composer and the full edition open above the pet and stay put (they don't follow it; drag them anywhere by the masthead or edges; dragged panels get the pet's white border and pop up on the pet's spring, sized by `panelDrag` in `balance.json`); the × badge on the corner (or Esc) closes them.
Look: `board` in the theme; words: `text.board`; numbers and the server URL: `board` in `balance.json`.

**Upvotes.** Every headline has a ▲ with its count: a column beside it in the full edition, a "להצביע"
pill next to "סגירה" on the paper that pops up (with a "כתוב" button that opens the composer, disabled on your own headlines). One vote per pet, no taking it back, and not on your own
headlines (those show the count only). Each pet has a random id in its save (`board.id`, never shown);
it signs the pet's votes and its own headlines. On every poll the pet asks `/mine` for the vote counts of
its headlines and, if they went up, says so (one line for all of them; waits while it's snoozing). The
server allows `VOTES_PER_MIN` votes per IP per minute. Only headlines posted from v0.3.9 on are tied to
their author.

The board lives in `server/`, a Cloudflare Worker + D1 (SQLite):

```sh
cd server && npm install
npx wrangler login
npx wrangler d1 create hapashkevil-board   # paste the database_id into wrangler.toml
npm run db:remote                          # create the tables
npx wrangler secret put ADMIN_TOKEN        # for deleting posts
npm run deploy                             # prints https://hapashkevil-board.<you>.workers.dev
```

Put that URL in `board.endpoint` in `data/balance.json` and ship a release. The server trims posts to
120 characters (names 20), strips control/bidi-override characters, and allows one post per IP per
minute (`[vars]` in `wrangler.toml`). Take a post down with
`curl -X DELETE <url>/posts/<id> -H "Authorization: Bearer <ADMIN_TOKEN>"`.

An existing database gets new columns/tables from `server/migrations/` (once each, before deploying
the worker that needs them): `npm run migrate:remote` adds upvotes (`0001_votes.sql`). Deploy the
worker before releasing a pet that uses it.

Local testing: `cd server && npm run db:local && npm run dev`, then run the pet with
`VITE_BOARD_URL=http://localhost:8787 npm run tauri dev`. A `server/.dev.vars` file (git-ignored) can
override `[vars]` locally, e.g. `POST_COOLDOWN_SEC=0` to post many test headlines.

## Listening to music

While sound is playing, the pet now and then puts on headphones and bobs along with its eyes closed,
notes floating up (the `listen` state: animation `groove` in the theme, whose `parts` are the headphones;
notes are the `note` / `note2` particles). The pet asks macOS every `music.pollSec` whether anything is
playing on the default output device (CoreAudio, no permission needed). That can't tell music from a
video or a call, so sound has to keep going for `music.minPlayingSec` first. Then, whenever the pet
picks its next behavior, it listens (whatever its needs, unless one is under `music.unlessNeedBelow`) with chance `music.chance` for `music.listenSec`, and not again
for `music.cooldownSec` after that. It stops when the sound stops. Numbers: `music` in `balance.json`.

## Snooze portal

While you drag the pet, a red portal opens in the bottom-right corner with three notches above it
(1h lowest, then 30m, 15m on top). Snap the pet to a notch and let go: it falls in and is
gone until the snooze ends, then drops back out of a portal above its old spot. The wake-up time
is saved, so it survives quitting. Durations and layout: `snooze` in `balance.json`; look and notch
labels: `snoozePortal` and `text.snoozeNotches` in the theme.

## Creating a new theme

1. Copy `themes/default` to `themes/<your-theme>`.
2. Edit `theme.json`:
   - `names`: `first` and `last` lists; every new pet is named a random "first last" (saved as `name`; older saves get one on upgrade). The stats panel widens to fit it.
   - `pet`: fallback name, size (px), accent `outline` color, `shadow`, and `headroom` (space above the body for hats).
     `grabAnchor` is the point the cursor holds when you carry the pet (same units as `parts`).
     `hoverOutline: { color, width }` draws a border around the pet while you hover it.
     - `body`: `shape` (`dome` | `ellipse`), `height` (relative to width), optional `stroke` color.
     - `face`: color, line width, `eyes`/`mouth`/`cheeks` positions and sizes.
     - `parts`: decorations drawn in list order, made of `ellipse`, `rect` and `ring` primitives.
       Use `repeat` + `step` to stack copies. Coordinates are in units of pet size:
       `x` from the center, `y` down from the top of the body (negative = above the head).
       The default theme draws its hat and side curls this way.
   - `currency`: display name, short suffix and color.
   - `needs`: a display name and bar color for each of `need_a`, `need_b` and `need_c`.
   - `states`: map each state (`idle`, `walk`, `sleep`, `eat`, `happy`, `sulk`) to an animation ID.
   - `animations`: for each ID, set `fps`, `body` color, `frames` and optionally `loop: false`
     (play once and hold the last frame, for one-shot reactions).
     Set `hang: true` for carried animations: the body then hangs from `grabAnchor`
     (stretch pulls the feet down and `tilt` swings around the anchor).
     Add `outline: { color, width }` to draw a border around the whole pet (used while lifted; white by default, `portal.outline` / `snoozePortal.outline` while it's over that portal's drop zone). Each frame can set
     `sx`/`sy` (squash and stretch), `dy` (hop), `tilt` (radians),
     `eyes` (`open` | `closed` | `happy` | `sad`), `mouth` (`smile` | `frown` | `open` | `flat`) and an optional `glyph` (text or emoji next to the pet).
   - `text`: flavor lines and templates. `{placeholders}` are filled in by the code.
     Keep the placeholder names.
3. Run with the theme:

   ```sh
   PET_THEME=<your-theme> npm run tauri dev
   ```

   You can also replace the contents of `themes/default`. No code changes are needed.

To rebalance the game, edit `data/balance.json`.

## Releasing a new version

1. Bump `version` in `src-tauri/tauri.conf.json` (and `package.json` / `Cargo.toml` to match).
2. Commit, then `git tag v0.2.0 && git push --follow-tags`.

The `release` GitHub Action builds a universal (Apple Silicon + Intel) app, signs the update with the
updater key (`TAURI_SIGNING_PRIVATE_KEY` repo secret; the public half is `plugins.updater.pubkey`
in `tauri.conf.json`) and publishes the release plus `latest.json`, which installed pets poll.
If the save format changed, add a migration in `src/save.ts`, as old saves will be upgraded on launch.
Never lose the private key: without it, installed copies can't verify new updates.

## Dev notes

- `PET_DEV_POPUP_MENU=1 npm run tauri dev` opens the tray menu automatically
  4 seconds after launch, so you can screenshot it without clicking.
- Dev menu → "Start Over on Next Launch" (a checkmark) arms a reset: nothing happens now, but the next
  launch moves `save-dev.json` aside to `save-dev-before-start-over-<time>.json` and starts as a very
  first launch (entry screen, new pet). Only the dev save; click again to disarm.
- To test offline progress, quit the app, subtract some time from `lastSeen` in
  the save file, and launch again.
