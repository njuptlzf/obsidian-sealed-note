# Impact profile — sealed-note (obsidian-encrypt-text)

Project-specific map for codebase-impact-analysis / cbm-investigate runs. Method lives in the skills; only the map lives here. Verified against source at tag 2.2.0+ / branch fix/settings-regression-and-lost-keyring-guard.

## 1. Repos in this product

| repo dir | cbm project name | role | index together? |
|---|---|---|---|
| D:/work/obsidian-encrypt-text | D-work-obsidian-encrypt-text | plugin (single repo; tools/decrypt.html is an offline sibling inside it) | n/a |
| D:/work/obsidian | (never indexed) | the user's live vault = runtime data, NOT source | never |

## 2. Entry points per flow

| flow | entry symbol | kind |
|---|---|---|
| boot | `SealedNotePlugin.onload` → `loadSettings` / `SealedNoteStore.refreshVaultPaths` / `detectLostKeyring` / `NoteKeyringStore.load` | lifecycle |
| create private note | `newSealedNote` → `requireInitialised` → `runSetup` (gated by `confirmFreshKeyring`) | command |
| recover lost keyring | `rebuildKeyringFromNote` → `VaultRecoveryService.findCandidates` → `rebuild` → `SealedNoteStore.restoreBackupAsNote` | command + settings row |
| unlock | `UnlockService.dekFor` → UnlockModal prompt | service |
| settings UI | `SealedNoteSettingTab.display` (display() ONLY — the declarative getSettingDefinitions path was removed on purpose; see §7) | UI |
| offline decrypt | `tools/decrypt.html` (browser, zero Obsidian API; shares core/format + core/crypto semantics) | standalone tool |

## 3. Dispatch mechanisms

Obsidian event hooks registered via `registerEvent`: `vault.on(modify|rename|delete)`, `workspace.on(file-open|active-leaf-change)`, plus `registerMarkdownCodeBlockProcessor` / `registerMarkdownPostProcessor` (READING VIEW only — live preview renders fences natively; "block not rendering" complaints usually mean the wrong view mode). No RPC/event bus/queues.

## 4. Persisted-model ownership

- settings upgrader: `normalizeSettings` (src/settings.ts) — new fields need default + normalize branch + i18n + UI in one pass
- note envelope: `format.ts` `sealed-note/note/1` — body IS the ciphertext; the embedded `keys` field is the ONLY keyring storage (no keyring.json by design)
- registry: `vault-notes.json` under plugin dir — rebuilt by `refreshVaultPaths` (persisted list ∪ content scan); content is source of truth
- backups: `backups/notes/*.bak` — only sealed bodies; `listSealedBackups` is the recovery pool for lost-keyring repair

## 5. Flow vocabulary

| business term | identifier | notes |
|---|---|---|
| 私密笔记 / 加密块 / 行内密文 | sealed note / fenced block / inline `sn1.` payload | 中文 UI 用"解密模式"指 unlock mode，"主密码"仅指 password slot |
| 密钥库丢失 | `lostKeyring` flag (main.ts) + `hasSealedBackups` | guard = detectLostKeyring + confirmFreshKeyring |
| 恢复 | `rebuildKeyringFromNote` | candidates = live notes ∪ backups |
| 封存/解封 | `sealNote` / `revealNote` / `reSealNote` | leaving-note flush = scheduleFlush |

## 6. Frontend layout

- UI dirs: `src/ui/` (modals, settings, tabs), `src/inline/`, `src/editor/` — a hit here is a real caller
- generated/bundle to ignore for source queries: `main.js`, `dist-tests/`
- no API client layer (fully local)

## 7. Known failures

### Declarative settings path hid half the page
- **Concluded:** settings fine (lint clean, display() intact in code).
- **Actually true:** Obsidian ≥1.13 renders ONLY `getSettingDefinitions()` output and skips `display()`; cached definitions also broke language-switch re-render. Removed the declarative path entirely.
- **Gate:** none of the cbm signals — this is an app-runtime contract; profile §2 now pins "display() ONLY" so future runs do not reintroduce definitions.

### Loss guard pointed at a recovery that could never find anything
- **Concluded:** call graph complete (trace_path inbound: findCandidates reached from rebuild, rebuild from settings); each function passed its own test.
- **Actually true:** `hasSealedBackups` read `backups/notes/*.bak`, `findCandidates` read only live vault files — disjoint pools behind one prose promise ("use Rebuild…"); success path also lacked a durable write (memory-only keyring after restart).
- **Gate that would have caught it:** `CB-GATE` handoff-promise question — `analysis-rules.md` "Handoff promise verification" steps 2-5 (dual outbound trace to data-access leaves, pool diff, durability follow-up, seam test in the triggering state).

## 8. Open unknowns (gap ledger)

- `Setting.setDesc(fragment)` realm behavior: observed `[object DocumentFragment]` on 1.13.7 popout; not in official docs — re-verify before relying on setDesc for fragments (current code writes into `descEl` directly).
- Whether a restored-from-backup note under `recovered/` keeps correct sync/merge behavior across devices — untested against real sync clients.
