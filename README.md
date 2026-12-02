# Sealed Note

**English** | [简体中文](README.zh-CN.md)

An Obsidian plugin that encrypts **only the notes and fragments you choose** — not your whole vault. Losing your password never means permanently losing your data: a recovery key resets the password and rewraps the same data key without touching a single byte of your notes.

## Screenshots

![Settings page and the unlock-method picker (password + TOTP / password only / TOTP only)](docs/screenshots/settings-unlock-method.png)

*Settings page with the unlock-method picker.*

![A locked note in the editor: the ciphertext envelope with the anti-corruption banner and Unlock and edit button on top](docs/screenshots/ciphertext-guard.png)

*A locked note opened in the native editor: the body is the ciphertext envelope, and the banner on top refuses accidental edits until you press Unlock and edit.*

## Features

- **Only what you mark is encrypted** — whole notes, private blocks (` ```encrypted_txt ` fences in normal notes), and inline `sn1.…` fragments. The rest of the vault stays plain and searchable. A quick guide for blocks lives in the plugin settings under *Notes*.
- **Password can be reset, never recovered** — anyone claiming to recover your password either deceives you or kept a backdoor. Here the recovery key rewraps the same data key; note content is never re-encrypted.
- **No keyring file, no sidecar** — the wrapped key lives in the `keys` field of every locked note's own body, so it syncs with your notes and any one note can unlock the whole vault. There is no `sealed-data/` folder and no annotation to maintain. In the steady state no separate key file exists; only while a note is unlocked (or a plain note holds `sn1.` blocks) does a temporary `<note>.shadow` sit next to the note — see *The shadow file* below. Startup reads no notes at all: only the note you open is read.
- **Lock any note in place, on demand** — right-click any Markdown note → *Lock this normal note as a private note*. The filename stays exactly as it is; only the body becomes ciphertext. No custom view, no renamed copy. *Turn this private note into a normal note* remains in the command palette.
- **State-aware file menu** — recognised private notes show their exact verbs (*Temporarily unlock and edit* / *Lock this note* / *Turn this private note into a normal note* / *Discard undecryptable ciphertext*); notes not yet seen this session show only *Lock this normal note as a private note*, read at click time. Unlocking never needs the menu: the guard banner / locked card on the opened note carries *Unlock and edit*. "Decrypt document" lives in the command palette only: on a private note it duplicates "unlock".
- **Native Markdown editing** — a locked note opens in the normal editor showing its ciphertext. Unlock writes plaintext **in place** into the note's own body: source mode, live preview, immersive mode and every editor command work as usual. There is never a second plaintext file on disk.
- **Ciphertext cannot be damaged by accident** — while the buffer holds an envelope, typing, pasting, dropping and undo are refused at the editor level (content-based, any filename), and a banner at the top offers *Unlock and edit*. Sealed `sn1.…` blocks and inline payloads inside ORDINARY notes are protected the same way, region by region: the rest of the note stays editable, but keystrokes that would touch the ciphertext are refused and the payload is marked with a dashed underline and a tooltip. One stray keystroke can never corrupt a note into undecryptability.
- **Three unlock modes, switchable any time** — password only, TOTP only, or password + TOTP as strict two-factor (no password-only door exists in that mode). The recovery key is always the last-resort channel.
- **Automatic locking** — a three-tier policy (blur / close note / per-session) decides when an unlocked note re-encrypts and drops its key, defaulting to the strictest: lock on any focus loss.
- **Offline emergency decrypt** — a single self-contained `tools/decrypt.html` that needs no network, for verifying backups or decrypting on a machine without Obsidian.
- **Desktop & mobile** — depends only on Web Crypto, no Node API.

> 📖 Crypto principles, glossary and architecture: **[docs/CRYPTO.md](docs/CRYPTO.md)** · TOTP internals: **[docs/TOTP-PRINCIPLE.md](docs/TOTP-PRINCIPLE.md)**

---

## Architecture overview

```
┌────────────────────── Human credential layer ───────────────────────────┐
│                                                                          │
│   Master password (in your head)   Recovery key (on paper)   TOTP seed  │
│        │                              │                          │      │
│        │ you set                      │ randomBytes(20)          │      │
│        │ never stored                 │ 52 chars                 │      │
└────────┼──────────────────────────────┼──────────────────────────┼──────┘
         │                              │                          │
         │ credentialFor() with domain prefix (sn-pwd| / sn-rec| / sn-totp|)
         ▼                              ▼                          ▼
   PBKDF2-HMAC-SHA512 × 600,000 + per-slot independent salt
         │                              │                          │
         ▼                              ▼                          ▼
┌──────────────── Envelope layer (inside every locked note's own body) ──┐
│                                                                          │
│   slot.password     slot.recovery      slot.totp    slot.password-totp   │
│   ┌──────────┐      ┌──────────┐      ┌────────┐    ┌──────────┐       │
│   │KEK→DEK   │      │KEK→DEK   │      │KEK→DEK  │    │KEK→DEK   │       │
│   └──────────┘      └──────────┘      └────────┘    └──────────┘       │
│                                                                          │
│   Any one box opens → same DEK (32 bytes. Never kept in the open,       │
│   unchanged across credential rotations)                                │
│   AAD = sealed-note|keyring|vaultId|slot|gen  → prevents cross-vault /  │
│   cross-slot / rollback tampering                                       │
└──────────────────────────────┬──────────────────────────────────────────┘
                               │ HKDF-SHA256 (domain isolation per object)
                               ▼
┌────────────────────────── Object layer ────────────────────────────────┐
│                                                                          │
│  ① Private note body = ciphertext envelope (becomes plaintext on unlock, │
│     any original filename when locked in place)                          │
│  ② ```encrypted_txt``` block inside an ordinary note                    │
│  ③ Inline pill `sn1.<base64>`                     Ctrl+click → clipboard│
│                                                                          │
│  All three share the same DEK's different HKDF subkeys, per-file/per-    │
│  position independent salt and IV                                        │
└──────────────────────────────┬──────────────────────────────────────────┘
                               │
         ┌─────────────────────┼─────────────────────┐
         ▼                     ▼                     ▼
┌──────────────────────┐ ┌──────────────────┐ ┌────────────────────┐
│ Vault on disk        │ │ Local-only store  │ │ Cloud sync          │
│ Private note body    │ │ Device key (wraps │ │ Remotely Save/Git/ │
│ = envelope / plain   │ │ the seed)         │ │ Obsidian Sync       │
│ <note>.shadow        │ │ seedRef (wrapped  │ │ → note + shadow     │
│ (temporary while     │ │ seed)             │ │   travel together   │
│  unlocked, encrypted)│ │ in-memory session  │ │                    │
│ backups/ (cipheronly)│ │ DEK               │ │                    │
│ No boot scan         │ │                    │ │                    │
└──────────────────────┘ └──────────────────┘ └────────────────────┘
                               │
                               ▼
                  tools/decrypt.html (offline, no network)
                  Paste any locked-note body (or <note>.shadow) + password
                  / recovery key → plaintext
```

**One-sentence walkthrough**: each credential wraps the same DEK (envelope layer) → the DEK is split by HKDF into subkeys (object layer) → ciphertext and key boxes live together inside note bodies, so they sync and travel as one. While a note is unlocked its body cannot carry a key copy, so an encrypted `<note>.shadow` sits beside it and is deleted on lock — there is no boot scan; a note is classified only when you open or right-click it. The local device key exists solely so you do not re-derive when TOTP / device key is available.

---

## Installation

### Community plugin store (recommended once listed)

1. Open **Settings → Community plugins → Browse** in Obsidian.
2. Search **Sealed Note** and install, then **Enable** it.

### Manual install

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/njuptlzf/obsidian-sealed-note/releases/latest).
2. Put all three files into `<your-vault>/.obsidian/plugins/sealed-note/` (create the folder if missing).
3. In Obsidian, turn off Restricted mode if needed, then enable **Sealed Note** under **Settings → Community plugins → Installed plugins**.

### From source

```bash
npm install
npm run build
npm run deploy -- "<your-vault>"
```

Restart Obsidian and enable **Sealed Note** under **Settings → Community plugins**.

### First run

1. Click the 🔒 ribbon icon, or run "New private note" from the command palette.
2. **Pick an unlock method**: password only / TOTP only / password + TOTP (all independent, changeable later).
3. Set the master password and/or scan the TOTP QR code.
4. **Save the recovery key** — copy, download or print it, then tick the confirmation.
5. The key is written when you create your first note.

TOTP-only works from day one — no master password needed. The recovery key is always generated as the final fallback.

---

## Usage

### Private notes (whole-note encryption)

1. Create a note via the ribbon icon or the command palette, **or** right-click any existing Markdown note → *Lock this normal note as a private note*. New notes get `.sealed.md` from the wizard; notes locked in place keep their original filename. The key is verified **before** anything changes; cancel creates nothing.
   - **Renaming and moving are safe** — the ciphertext is inside the file itself, so nothing can be separated from it. Locked notes are recognised by their envelope content alone, not by their filename, and no persistent state file is kept; renaming does not change the name you chose. (While a note is unlocked, a transient encrypted `<note>.shadow` sits beside it — see *The shadow file*.)
2. Opening a locked note shows the ciphertext in the native editor. Reading view shows a **locked card** (🔒 *This note is encrypted*) instead of a blank page. Double-click the card or choose **Temporarily unlock and edit** from the file menu; the credential prompt happens only when you choose to unlock.
3. Unlock replaces the body with **bare plaintext**: no ID comment, no annotation, nothing to maintain. Source mode, live preview, immersive mode and every editor command work as usual.
4. **When it locks is decided by the lock policy** (table below). Locking encrypts the latest content and replaces the very same body with the envelope, then drops the key from memory. Obsidian's own autosave handles the plaintext while you edit; there is no second file to sync.
5. Opening a locked note never pops a dialog or steals any pane — the credential prompt happens only when you choose to unlock.
6. Inline encrypted blocks in normal notes are independent of whole-note locking — you can edit the whole document without decrypting. Plaintext blocks are sealed when you leave the note; sealed blocks unlock only when you click them. Both share the same lock-policy timing above.

### Lock policy (three tiers, strictest by default)

Settings → Sealed Note → **When an unlocked note re-locks**:

| Tier | Switch window (browser / other app) | Switch note / tab / settings | **Close this note's tab** | Quit Obsidian |
| --- | --- | --- | --- | --- |
| **On any focus loss** (default, most secure) | 🔒 lock | 🔒 lock | 🔒 lock | 🔒 lock |
| **When the note's tab is closed** | — | — (plaintext stays in the body, coming back continues without a prompt) | 🔒 lock | 🔒 lock |
| **Once per Obsidian session** | — | — | — | 🔒 lock |

- "Switch window" means Obsidian loses focus (Alt+Tab, switching apps).
- The cost of "don't lock when switching": at the middle tier, notes whose tab is still open keep plaintext in the `.sealed.md` body (indexed/synced) until you close that tab, lock manually, or quit Obsidian.

> 🔒 **One file, no sidecar, no annotation** — in the steady state. A locked `.sealed.md` body is the encrypted envelope itself (an HTML comment wrapping JSON, rendered as a locked card in reading view). Unlocking swaps it for bare plaintext; locking swaps it back. There is no `sealed-data/` directory, no `.sealedpayload` file, no `sealed-note:ref` comment. The only extra file ever created is the transient `<note>.shadow` beside an unlocked note (see above); it is deleted on lock and holds no plaintext.
>
> ⚠️ **The one window:** while unlocked, plaintext lives in the note body and is indexed and synced. That is the honest boundary of application-layer in-place editing. Unlock only when editing; the configured policy (default: lock on focus loss) re-seals it for you. If Obsidian crashes while unlocked, the plaintext body is left untouched — nothing is silently wiped, and the next lock seals it with the real key.
>
> Sync locked notes as you would any note. One file is the whole note, so there is nothing extra to remember to sync — the transient shadow of an unlocked note syncs along with it automatically.

**Deleting a note** deletes its ciphertext with it, since they are the same file. Ordinary file backup / version history is the recovery path, exactly as for any other note.

### Private blocks (inline encrypted blocks)

Write plaintext in a fenced block in any normal note (the settings page carries the same quick guide under *Notes*):

````markdown
```encrypted_txt
my secret text
```
````

- **Sealed automatically when you leave** (switch note/tab, window blur, open settings, switch to reading view, or close the tab) — the same timing as a private note's lock policy, including *close note to lock*: closing the tab retires the cached key, so reopening asks for the credential again. Once unlocked in this session, sealing is silent; the block is rewritten to `sn1.…` ciphertext in place. If the key is gone, you are asked once.
- **Sealed ciphertext is tamper-proof in source mode** — typing over the `sn1.…` bytes (or deleting the fence) is refused; the payload carries a dashed underline + tooltip. Decrypt the selection first if you want to change it.
- **Nothing is deleted on cancel.** The block stays plaintext, the status bar keeps a `⚠` warning, and the next visit asks again. Obsidian cannot veto a view switch, so the warning is the honest fallback.
- **Reading view** shows `🔓 Not encrypted yet` with an **Encrypt this block** button — click it to seal on demand. Already-sealed blocks show `🔒 Encrypted content`; click to decrypt (on screen only, file untouched).
- Aliases: `txt_encrypted`, `sealed`. You can also select text → right-click / command palette → **"Encrypt selection (as block)"** to seal immediately without waiting for a leave point.

### Inline ciphertext

Select text → right-click → **Encrypt selection** → becomes `` `sn1.xxx` ``, shown as `🔒` in reading mode.
`Ctrl`-click copies it straight to the clipboard **without displaying it**.

### Context menus

| Where | Menu items |
| --- | --- |
| Source-mode editor (any note) | Decrypt document / Encrypt selection / Decrypt selection / Decrypt selection to clipboard. While the body is ciphertext the editor is read-only by design. |
| File tree → **folder** | New private note (created in that folder, like native "New note") |
| File tree (private note, locked) | **Temporarily unlock and edit** / Turn this private note into a normal note / Discard undecryptable ciphertext in this note |
| File tree (private note, unlocked) | **Lock this note** / Turn this private note into a normal note / Discard undecryptable ciphertext in this note |
| File tree (note not yet seen this session) | Only **Lock this normal note as a private note**, read at click time; if the note turns out to be an encrypted private note, the notice points you to open it. Unlocking is never a menu item here — the guard banner / locked card shown after opening carries the *Unlock and edit* button |
| Reading-mode block / pill | Click → unlock dialog per configured method → show original. The card carries an × next to its "encrypted" label: unlock (credential), confirm, and the fenced block is removed from the file — even when the ciphertext no longer decrypts |

---

## The shadow file (`<note>.shadow`)

In the steady state the plugin directory holds no key file, and no extra file sits beside a note. Two situations force a temporary **shadow**:

1. **A whole note is unlocked** — the body is bare plaintext, so the envelope (and the key copy inside it) is gone from that note.
2. **An ordinary note contains private blocks** — an `sn1.` payload stores salt + iv + ciphertext only, with **no key copy** (that is what keeps a pill short).

The plugin then writes `<note>.shadow` **next to the note** (for example `life/apikey.md.shadow`). Its content is the envelope captured just before unlocking, including the wrapped key. It is not a `.md` file, so it never shows up as a note, and it syncs with the vault like any other attachment.

| Created when | Kept while | Deleted when |
| --- | --- | --- |
| a note is unlocked / created | until that note is re-sealed (or deleted / demoted) | on re-seal |
| a plain note holds `sn1.` ciphertext (registered on first unlock/seal) | that note still has ciphertext blocks | the last block is decrypted or removed |
| a note is renamed | the shadow follows the rename | same as above |

The shadow is written once, at unlock, and never refreshed while you edit — the body holds the latest text. **There is no boot scan:** the plugin reads only the note you open. A plaintext body with a shadow beside it is still a private note, so the next open asks for the credential before sealing it back. The file menu shows state-aware verb entries (*Temporarily unlock and edit* / *Lock this note* / *Lock this normal note as a private note*); the unlock entrance is the banner / card button on the opened note.

**What it buys:** if Obsidian crashes with the only note unlocked, or a vault's only private content is blocks, the next start still recognises the keyring and shows the normal unlock prompt (the credential is still required) — no "no keyring, rebuild from a backup" loop. It is not a second key: it is the same wrapped key, kept on disk only while a body cannot carry it.

**Privacy:** the shadow holds an encrypted envelope, never plaintext, and lives in the note's folder, so it travels with your notes to other devices.

> Think of WPS's shadow file: present while editing, deleted on close. The difference is that it stores an encrypted envelope, not the document.

---

## Unlock methods

Pick one mode at setup (changeable later). The recovery key is always listed as a fallback, and the dialog only shows the channels that actually exist in the current mode:

| Mode | You enter | New device / after restart | Notes |
| --- | --- | --- | --- |
| **Password only** | Your password (never stored, only used in derivation) | Works immediately | Simplest |
| **TOTP only** | The 6-digit code from your authenticator | Authenticator travels with you; the device seed is stored encrypted locally (not synced), so no re-scan needed | New computer: enter with the recovery key → Settings → "Restore local seed cache", paste the otpauth link |
| **Password + TOTP** | Password + 6-digit code (both required) | Strict two-factor: no password-only channel exists, no bypass tab in the dialog. Seed restores automatically after restart | New device: recovery key → restore seed from the otpauth link |
| **Recovery key** | 52 chars (auto-inserts `-`, case/space insensitive) | Always available | The last offline door; if you misplace it, regenerate a copy in Settings while you still have the password |

**Rate-limited, never slower over time:** 5 free attempts, then exponential backoff 1s → 2s → 4s → … capped at 60s; **any success resets immediately**. Empty submits don't count or consume attempts. The counter lives in the key copy, so it survives device changes.

> **Honest note on "password + TOTP":** it is strict two-factor — setup no longer creates a standalone password slot, and the dialog has no password-only tab, only password + code or the recovery key. Vaults from early versions still carry that single-password channel: the settings page shows a "strict two-factor" section with a "close the password-only door" button (it also refreshes key copies in all notes; no re-scan needed).

TOTP QR codes are generated **locally** (never networked) for Authy / Google Authenticator / 1Password.

**The key material is the 160-bit seed in your authenticator, not the 6-digit code.** The code only proves you hold the authenticator; the seed is never written to disk, notes or the network. It is stored encrypted by a device key (not synced), so **the same device only needs the 6-digit code after a restart — no re-scan**. Only a new device needs the otpauth link once. Two phones scanning the same QR get the same seed, so they show the same code.

> 📖 See **[docs/TOTP-PRINCIPLE.md §11](docs/TOTP-PRINCIPLE.md#11-种子在插件的哪里多设备一致吗)** for where the seed lives and multi-device consistency.

### What each unlock error means

Every rejected credential shows **one generic message** in every mode. Naming the failing factor would turn the dialog into an oracle: an attacker at your machine could confirm one credential and then focus on breaking the other — which is exactly what two-factor mode exists to prevent. The internal cause is still written to the console log for debugging.

| You see | What it means | What to do |
| --- | --- | --- |
| "Credential rejected…" | One or more of what you typed is wrong, or this device's seed/binding changed | Check your typing; if it keeps failing, unlock once with the recovery key, then re-bind the dynamic password / reset the password in Settings |
| "Enter a 6-digit code" (or a missing field) | The field is empty | Fill it in — empty submits don't consume attempts |
| "No usable TOTP seed on this device" | New computer, or local app data cleared | Unlock with the recovery key → Settings → "Restore local seed cache", paste the otpauth link (same seed, phone untouched); the dialog stays open so you can do it in place |
| "Too many attempts, locked for …" | The rate-limit guard after repeated rejections | Wait it out, or unlock with the recovery key (a different tab still works once the guard allows) |

Don't confuse three notices: **in the dialog** = can't get into the keyring; **top-right** "can't decrypt this note…" = in the keyring but this note's ciphertext won't open (recover from backup/file history); **top-right** raw error text = disk write failure (this path is fixed; it shouldn't appear again).

---

## What happens when you change the password

**Note content is not re-encrypted.** Data is AES-256-GCM ciphertext and the data key didn't change; the `data` field is untouched byte for byte.

```
Update the keys field of every encrypted note
  → only those JSON lines change, data/salt/iv are copied verbatim
  → PBKDF2 runs once
  → only encrypted notes are touched, no plain Markdown
  → resumable; already-updated notes are skipped
```

---

## Offline decryption tool

`tools/decrypt.html` is a single file, dependency-free, no network. **The plugin never uses it.**

1. Open it in a browser (double-click).
2. Paste a whole `.sealed.md` note.
3. Enter the master password **or** the recovery key.

The key is inside the note itself, so usually no extra file is needed. Use it to verify a backup still opens, or to decrypt on a machine without Obsidian.

A compatibility test runs the actual HTML to make sure it produces the same result as the plugin.

**Security:** only use the copy in your own repo. A version someone sent you may have been tampered with.

---

## Security boundary

### What it protects against

- Cloud sync leakage (Nutstore / iCloud / Git only ever see ciphertext)
- A computer with Obsidian locked
- Someone with the vault + password but not your phone (with TOTP: combined or TOTP-only are strict channels — a lone password gets you nowhere)
- Offline brute force slowed by 600,000 PBKDF2 iterations

### What it does not protect against (important)

- **While unlocked:** plaintext is in memory and the render layer — readable via screenshot, screen recording, clipboard, or a malicious plugin
- **File names, sizes, counts, modification times**
- **Keyloggers**, a compromised OS
- **Weak password + the note** → offline brute force (strength hint exists, not enforced)
- **Recovery key photographed into your photo library** = taping the key to your door

### File names and indexing

`.sealed.md` file names are plaintext and enter Obsidian's index. A locked body is the encrypted envelope, wrapped in an HTML comment so reading view shows nothing; unlocked, the same body holds plaintext. Use neutral names in sensitive setups.

### If a note gets damaged

There is no annotation to lose: the ciphertext is the note. (The only transient extra file, `<note>.shadow`, exists just while a note is unlocked and is recreated from the envelope on the next unlock, so it never needs manual care.) Recovery is ordinary file recovery:

1. **Version control (best):** Git or a history-capable sync tool restores the `.sealed.md` to a good version — lossless and automatic.
2. **Recovery key:** if the envelope's key copy is intact but the credential is forgotten, use the recovery key through the normal unlock flow. If an external editor replaced the envelope with text, the plugin encrypts that text on next unlock and backs up the old bytes first.
3. If the file itself is gone, only file history can bring it back — exactly like any other note.

---

## Backup

1. **Recovery key** → print it, store it somewhere physically safe, not on the same sync drive as the vault.
2. **The vault itself** → your existing sync/backup scheme (notes carry their key; sync *is* backup).
3. The plugin's `backups/` keeps the last 5 ciphertext generations.

**Before uninstalling:** decrypt all notes first. After uninstall `.sealed.md` can't be opened by the plugin — `tools/decrypt.html` can rescue them.

---

## Compatibility

Obsidian 1.5.0+, desktop and mobile (Web Crypto only, no Node API).
Works with Obsidian Sync, Remotely Save, Git and similar sync schemes.

## License

MIT
