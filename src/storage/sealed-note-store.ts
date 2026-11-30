/**
 * Reading and writing private notes.
 *
 * The .sealed.md file body IS the encrypted note envelope (an HTML comment
 * wrapping JSON). Renaming, moving or syncing the note can never separate it
 * from its ciphertext: there is no sidecar file and no reference annotation.
 * Unlocking replaces the body with bare plaintext; locking replaces it with
 * the envelope again.
 *
 * Invariants: cipher bytes are backed up before an overwrite, plaintext never
 * is, and body writes go through vault.modify so the Obsidian editor buffer
 * stays in sync with disk.
 */

import { t } from "../i18n";
import { App, TFile, normalizePath } from "obsidian";
import {
  KeyCopy,
  NoteEnvelope,
  looksLikeNoteEnvelope,
  noteBodyState,
  openNote,
  parseNoteEnvelope,
  sealNote,
  serializeNoteEnvelope,
  serializeNotePlain,
} from "../core/format";
import { KeyringData, keyCopyFromKeyringData } from "../core/keyring";
import { Err } from "../util/errors";
import { log } from "../util/log";

export const SEALED_EXTENSION = "sealed.md";
const KEEP_BACKUPS = 5;

export interface EnvelopeSource {
  envelope: NoteEnvelope;
}

/**
 * Exactly one key-copy builder exists: the wrapped key in a payload IS the
 * keyring in this design. It must keep the TOTP slot and TOTP mode, or the
 * configured unlock method disappears after a restart.
 */
export class SealedNoteStore {
  private readonly log = log.child("sealed-note-store");
  /** per-path write chain: two saves of one file must never interleave */
  private readonly writeChains = new Map<string, Promise<void>>();
  /**
   * Ordinary notes locked in place keep their filename, so the `.sealed.md`
   * suffix alone cannot identify them. This set is the content-detected
   * registry: populated at startup by scanning note bodies, and updated on
   * lock/reveal/create/delete. Callers get a synchronous isSealedPath while
   * the source of truth remains the envelope in each note.
   */
  private readonly vaultPaths = new Set<string>();
  /**
   * Paths whose body is CURRENTLY plaintext and still belongs to a private
   * note - i.e. notes that were unlocked and not yet re-sealed. Persisted as
   * a transient journal (revealed.json) that exists ONLY while entries
   * remain: unlock writes it, re-seal removes it, a clean run deletes it.
   * The steady state leaves no plugin-side file behind; only the crash
   * window (plaintext on disk, hooks never ran) keeps the journal alive so
   * the next boot can recognise and offer to re-seal those notes.
   */
  private readonly revealedPaths = new Set<string>();

  constructor(
    private readonly app: App,
    private readonly pluginDir: string,
  ) {}

  /* ---------------- paths ------------------------------------------------- */

  isSealedPath(path: string): boolean {
    return this.vaultPaths.has(path) || path.toLowerCase().endsWith(`.${SEALED_EXTENSION}`);
  }

  /** Leftover of the removed permanent index, cleaned up once at boot. */
  private get legacyIndexPath(): string {
    return normalizePath(`${this.pluginDir}/vault-notes.json`);
  }

  /** Path of the transient re-seal journal, inside the plugin's own dir. */
  private get revealedJournalPath(): string {
    return normalizePath(`${this.pluginDir}/revealed.json`);
  }

  /**
   * Rebuild the registry at startup. Locked notes are found by content scan
   * (the envelope in the body is the only truth about identity); notes left
   * revealed by a crash are found through the transient journal. Stale
   * journal entries (file gone, or re-sealed meanwhile) are pruned, and an
   * empty journal means the file is deleted outright.
   */
  async refreshVaultPaths(): Promise<void> {
    this.vaultPaths.clear();
    this.revealedPaths.clear();
    // Older builds persisted a permanent path index here; delete it once.
    try {
      if (await this.app.vault.adapter.exists(this.legacyIndexPath)) {
        await this.app.vault.adapter.remove(this.legacyIndexPath);
        this.log.info("legacy_index_removed", {});
      }
    } catch {
      /* best effort */
    }
    // The journal is deliberately loaded before the scan: revealed notes have
    // no envelope, so the scan alone can never see them.
    const journal = new Set(await this.loadRevealedJournal());
    let revealed = 0;
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (file.path.toLowerCase().endsWith(`.${SEALED_EXTENSION}`)) {
        this.vaultPaths.add(file.path);
        continue;
      }
      try {
        const raw = await this.app.vault.cachedRead(file);
        if (looksLikeNoteEnvelope(raw)) {
          this.vaultPaths.add(file.path);
          continue;
        }
        // Plaintext body: only the journal can vouch for it.
        if (journal.has(file.path)) {
          this.vaultPaths.add(file.path);
          this.revealedPaths.add(file.path);
          revealed++;
        }
      } catch {
        // unreadable file: leave it out, it cannot be opened either
      }
    }
    await this.persistRevealedJournal();
    // files/count make boot-time cache races visible: if `files` is much
    // larger than what produced `count`, reads came back empty during onload.
    this.log.info("vault_paths_scanned", {
      count: this.vaultPaths.size,
      files: this.app.vault.getMarkdownFiles().length,
      revealed,
    });
  }

  /** Read the transient journal; missing or corrupt yields an empty list. */
  private async loadRevealedJournal(): Promise<string[]> {
    try {
      const raw = await this.app.vault.adapter.read(this.revealedJournalPath);
      const paths: unknown = JSON.parse(raw) as unknown;
      if (!Array.isArray(paths)) return [];
      return paths.filter((p): p is string => typeof p === "string");
    } catch {
      return []; // no journal: steady state, nothing is revealed
    }
  }

  /**
   * Write the journal through the per-path chain. Empty set deletes the file:
   * the steady state leaves no plugin-side file behind.
   */
  private persistRevealedJournal(): Promise<void> {
    return this.chainWrite(this.revealedJournalPath, async () => {
      try {
        if (this.revealedPaths.size === 0) {
          await this.app.vault.adapter.remove(this.revealedJournalPath).catch(() => undefined);
          return;
        }
        const dir = this.pluginDir;
        if (dir && !(await this.app.vault.adapter.exists(dir))) {
          await this.app.vault.adapter.mkdir(dir);
        }
        await this.app.vault.adapter.write(
          this.revealedJournalPath,
          JSON.stringify([...this.revealedPaths].sort(), null, 2),
        );
      } catch (error) {
        this.log.warn("revealed_journal_write_failed", { error: String(error) });
      }
    });
  }

  /** A note's body became plaintext (unlock). Journal it for crash safety. */
  async markRevealed(path: string): Promise<void> {
    if (!this.vaultPaths.has(path)) {
      // Revealing requires a previous envelope; register defensively anyway
      // so isSealedPath stays synchronous-correct during the unlocked window.
      this.vaultPaths.add(path);
    }
    this.revealedPaths.add(path);
    await this.persistRevealedJournal();
  }

  /** Register a path after sealing a note in place. Awaited by create(). */
  async markSealed(path: string): Promise<void> {
    this.vaultPaths.add(path);
    if (this.revealedPaths.delete(path)) {
      // Only rewrite when the journal actually changed: create() and backup
      // restore call this for notes that were never revealed.
      await this.persistRevealedJournal();
    }
  }

  /**
   * Content is the source of truth for what a private note IS; the suffix and
   * the registry are only how we recognise it cheaply. A note can lose both
   * while keeping its envelope: renamed outside the plugin (sync client,
   * another device, a lost rename event), or registered before a crash wiped
   * the index. When that happens, the body itself still says "sealed" - so
   * re-register from the content instead of treating the note as ordinary.
   * Returns true when the note was healed (or already known).
   */
  async healIdentity(file: TFile): Promise<boolean> {
    if (this.isSealedPath(file.path)) return true;
    // Only a parseable envelope counts. A plaintext body is NOT registered:
    // it may be an ordinary note, and a leaked revealed note is handled by
    // the plugin's re-seal safety net, not by silently changing its identity.
    // cachedRead: this runs on open/modify for EVERY note, so it must not
    // force a disk read.
    const raw = await this.app.vault.cachedRead(file).catch(() => "");
    if (noteBodyState(raw) !== "sealed") return false;
    if (!parseNoteEnvelope(raw)) return false;
    await this.markSealed(file.path);
    this.log.info("identity_healed_from_content", { path: file.path });
    return true;
  }

  /** Every known vault note path. */
  vaultNotePaths(): string[] {
    return [...this.vaultPaths];
  }

  /**
   * Paths the journal says are private notes currently sitting in plaintext
   * (a quit or crash interrupted the re-seal). The keyring has no live source
   * while these exist, so recovery uses the list to put them back.
   */
  revealedNotePaths(): string[] {
    return [...this.revealedPaths];
  }

  /**
   * Every sealed backup that carries a key copy, newest stamp per original
   * note name. The backup dir is where the ciphertext goes when the live note
   * is revealed, deleted, or renamed away - recovery must look here too, or
   * the loss warning points at an action that can never find anything.
   * Reads only; never modifies the backups.
   */
  async listSealedBackups(): Promise<Array<{ path: string; body: string; name: string }>> {
    const dir = normalizePath(`${this.pluginDir}/backups/notes`);
    let listed: { files?: string[] };
    try {
      listed = await this.app.vault.adapter.list(dir);
    } catch {
      return []; // no backup dir yet: nothing was ever lost
    }
    const newest = new Map<string, { path: string; body: string; name: string }>();
    for (const p of listed.files ?? []) {
      if (!p.endsWith(".bak")) continue;
      try {
        const raw = await this.app.vault.adapter.read(p);
        if (noteBodyState(raw) !== "sealed") continue;
        if (!parseNoteEnvelope(raw)?.keys) continue;
        // "<name>.<ISO stamp>.bak": ISO stamps sort lexicographically, so the
        // greatest path per stripped name is the newest copy of that note.
        const key = p.replace(/\.[0-9]{4}-[0-9]{2}-[0-9]{2}T[^/]*\.bak$/, "");
        const prev = newest.get(key);
        if (!prev || p > prev.path) {
          newest.set(key, { path: p, body: raw, name: key.split("/").pop() ?? key });
        }
      } catch {
        /* unreadable backup: not evidence */
      }
    }
    return [...newest.values()];
  }

  /**
   * Write a sealed backup body back into the vault as a live note so the
   * keyring it carries has a home again. The path is derived from the backup
   * file name under a recovered/ folder (the underscore-joined original name
   * is kept verbatim: guessing the original slashes is ambiguous, and the
   * envelope - not the path - is what makes it a private note). Never
   * overwrites an existing file. Returns the created path.
   */
  async restoreBackupAsNote(backupPath: string): Promise<string> {
    const body = await this.app.vault.adapter.read(backupPath);
    if (noteBodyState(body) !== "sealed") throw Err.badEnvelope(backupPath);
    const base = (backupPath.split("/").pop() ?? "recovered.md").replace(
      /\.[0-9]{4}-[0-9]{2}-[0-9]{2}T[^/]*\.bak$/,
      "",
    );
    let target = normalizePath(`recovered/${base}`);
    if (this.app.vault.getAbstractFileByPath(target)) {
      target = normalizePath(`recovered/${base.replace(/\.md$/, "")} (recovered).md`);
      if (this.app.vault.getAbstractFileByPath(target)) {
        throw Err.io(t("error.fileExists", { path: target }));
      }
    }
    await this.ensureFolder(target);
    await this.app.vault.create(target, body);
    await this.markSealed(target);
    this.log.info("backup_restored_as_note", { path: target });
    return target;
  }

  /** True when any recoverable sealed backup exists. */
  async hasSealedBackups(): Promise<boolean> {
    return (await this.listSealedBackups()).length > 0;
  }

  /** Drop a path when a note is deleted or permanently unlocked. */
  async unmarkSealed(path: string): Promise<void> {
    const changed = this.vaultPaths.delete(path);
    if (this.revealedPaths.delete(path)) await this.persistRevealedJournal();
    if (!changed) {
      this.log.warn("unmark_unknown_path", { path });
    }
  }

  /**
   * Carry registry and journal membership across a user rename. Only when the
   * old path was registered: a plain note renamed to bar.md must not become a
   * vault note, and a demoted note must stay demoted.
   */
  renameVaultPath(oldPath: string, newPath: string): Promise<void> {
    const was = this.vaultPaths.delete(oldPath);
    if (was) this.vaultPaths.add(newPath);
    if (this.revealedPaths.delete(oldPath)) {
      this.revealedPaths.add(newPath);
      return this.persistRevealedJournal();
    }
    return Promise.resolve();
  }

  /** Every locked note carries a key copy in its own body. */
  isKeySourcePath(path: string): boolean {
    return this.isSealedPath(path);
  }

  withExtension(path: string): string {
    return this.isSealedPath(path) ? path : `${path}.${SEALED_EXTENSION}`;
  }

  /* ---------------- create ------------------------------------------------ */

  /** Create a single file whose body is the envelope for an empty note. */
  async create(
    kr: { vaultId: string; kid: string; keyring?: KeyringData },
    dek: Uint8Array,
    path: string,
    _title: string,
    _placeholderHint?: string,
  ): Promise<TFile> {
    const normalized = normalizePath(this.withExtension(path));
    const existing = this.app.vault.getAbstractFileByPath(normalized);
    if (existing) throw Err.io(t("error.fileExists", { path: normalized }));

    const copy = kr.keyring ? keyCopyFromKeyringData(kr.keyring) : undefined;
    // The revealed note will open as a clean blank editor, exactly like
    // Obsidian's own "New note". Locked body already carries the ciphertext.
    const sealed = parseNoteEnvelope(await sealNote(dek, kr.vaultId, kr.kid, "", copy));
    if (!sealed) throw Err.io(t("error.envelopeFail"));

    await this.ensureFolder(normalized);
    const file = await this.app.vault.create(normalized, serializeNoteEnvelope(sealed));
    // Persist, not just remember: the body is revealed immediately after
    // creation, so the envelope (and with it the suffix-free identity of this
    // note) exists on disk only for a moment. If the registry were only
    // rebuilt from bodies at next boot, a renamed or crash-revealed note would
    // silently stop being a vault note.
    await this.markSealed(normalized);
    this.log.info("sealed_note_created", { path: normalized });
    return file;
  }

  /* ---------------- read -------------------------------------------------- */

  async readCiphertext(file: TFile): Promise<string> {
    return this.app.vault.read(file);
  }

  /** Envelope from the note body itself. No sidecar is ever consulted. */
  async tryReadEnvelope(file: TFile): Promise<NoteEnvelope | null> {
    const raw = await this.app.vault.read(file).catch(() => "");
    if (noteBodyState(raw) !== "sealed") return null;
    return parseNoteEnvelope(raw);
  }

  async resolveEnvelope(file: TFile): Promise<EnvelopeSource> {
    const raw = await this.readCiphertext(file);
    if (noteBodyState(raw) !== "sealed") throw Err.badEnvelope(file.path);
    const envelope = parseNoteEnvelope(raw);
    if (!envelope) throw Err.badEnvelope(file.path);
    return { envelope };
  }

  /** Decrypt a note. Throws if the envelope is missing or damaged. */
  async readPlaintext(file: TFile, dek: Uint8Array, vaultId: string): Promise<string> {
    const { envelope } = await this.resolveEnvelope(file);
    if (envelope.kid && envelope.kid !== vaultId) {
      this.log.warn("note_kid_mismatch", { path: file.path, kid: envelope.kid, vaultId });
    }
    return openNote(dek, vaultId, envelope);
  }

  /* ---------------- write ------------------------------------------------- */

  /**
   * Encrypt plaintext and write the envelope into the SAME file body.
   * vault.modify keeps Obsidian's editor buffer in sync; adapter-level swaps
   * would leave a stale buffer that overwrites the ciphertext on the next key.
   */
  async writePlaintext(
    file: TFile,
    dek: Uint8Array,
    vaultId: string,
    kid: string,
    plaintext: string,
    keyring?: KeyringData,
  ): Promise<void> {
    const copy = keyring ? keyCopyFromKeyringData(keyring) : undefined;
    const sealed = parseNoteEnvelope(await sealNote(dek, vaultId, kid, plaintext, copy));
    if (!sealed) throw Err.io(t("error.envelopeFail"));
    const body = serializeNoteEnvelope(sealed);

    await this.chainWrite(file.path, async () => {
      await this.backupCiphertext(file.path);
      await this.app.vault.modify(file, body);
    });
  }

  /** Replace only the `keys` field; salt/IV/data are copied verbatim. */
  async updateKeyCopy(
    file: TFile,
    envelope: NoteEnvelope,
    keyCopy: KeyCopy,
  ): Promise<void> {
    const updated: NoteEnvelope = { ...envelope, keys: keyCopy };
    await this.chainWrite(file.path, async () => {
      await this.backupCiphertext(file.path);
      await this.app.vault.modify(file, serializeNoteEnvelope(updated));
    });
  }

  private async ensureFolder(filePath: string): Promise<void> {
    const dir = filePath.split("/").slice(0, -1).join("/");
    if (dir && !(await this.app.vault.adapter.exists(dir))) {
      await this.app.vault.adapter.mkdir(dir);
    }
  }

  /* ---------------- in-place reveal / reseal ------------------------------ */

  /**
   * In-place editing: an unlocked note's body IS the plaintext, with no
   * annotation at all. Locked, the very same body is the encrypted envelope.
   */

  /** True when a note body currently holds revealed plaintext (unlocked). */
  isRevealedText(text: string): boolean {
    const state = noteBodyState(text);
    return state === "revealed" || state === "empty";
  }

  /** Decrypt the body envelope and replace it with bare plaintext. */
  async revealNote(file: TFile, dek: Uint8Array, vaultId: string): Promise<void> {
    const raw = await this.app.vault.read(file);
    if (this.isRevealedText(raw)) return; // idempotent unlock
    const plaintext = await this.readPlaintext(file, dek, vaultId);
    await this.chainWrite(file.path, () => this.app.vault.modify(file, serializeNotePlain(plaintext)));
    this.log.info("note_revealed", { path: file.path });
  }

  /**
   * Encrypt the note's current plaintext body into that same body. Idempotent:
   * a locked note (envelope body) is skipped.
   */
  async reSealNote(
    file: TFile,
    dek: Uint8Array,
    vaultId: string,
    kid: string,
    keyring?: KeyringData,
  ): Promise<void> {
    const raw = await this.app.vault.read(file);
    if (!this.isRevealedText(raw)) return; // already locked
    await this.writePlaintext(file, dek, vaultId, kid, serializeNotePlain(raw), keyring);
    this.log.info("note_resealed", { path: file.path });
  }

  /** Plaintext currently sitting in a revealed note body (not the envelope). */
  async readRevealedBody(file: TFile): Promise<string> {
    const raw = await this.app.vault.read(file);
    return this.isRevealedText(raw) ? serializeNotePlain(raw) : "";
  }

  /* ---------------- lifecycle -------------------------------------------- */

  /**
   * Serialise writes to one path. An autosave flush racing a lock re-seal must
   * never interleave; the chain keeps a strict order per file. Body writes go
   * through vault.modify so the editor buffer stays in sync with disk.
   */
  private chainWrite(path: string, write: () => Promise<void>): Promise<void> {
    const normalized = normalizePath(path);
    const previous = this.writeChains.get(normalized) ?? Promise.resolve();
    const next = previous.then(write);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.writeChains.set(normalized, tail);
    void tail.then(() => {
      if (this.writeChains.get(normalized) === tail) this.writeChains.delete(normalized);
    });
    return next;
  }

  /** Backup ONLY cipher bodies. A plaintext body must never reach the backup dir. */
  private async backupCiphertext(path: string): Promise<void> {
    try {
      const current = await this.app.vault.adapter.read(path);
      if (!current || noteBodyState(current) !== "sealed") return;
      await this.backupBeforeOverwrite(path);
    } catch {
      /* backup is best effort */
    }
  }

  /** Keep the last few versions; cipher bodies only, never plaintext. */
  private async backupBeforeOverwrite(path: string): Promise<void> {
    try {
      const current = await this.app.vault.adapter.read(path);
      if (!current || noteBodyState(current) !== "sealed") return;
      const dir = normalizePath(`${this.pluginDir}/backups/notes`);
      if (!(await this.app.vault.adapter.exists(dir))) await this.app.vault.adapter.mkdir(dir);
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const safeName = path.replace(/[\\/]/g, "_");
      await this.app.vault.adapter.write(normalizePath(`${dir}/${safeName}.${stamp}.bak`), current);
      await this.pruneBackups(dir, safeName);
    } catch (error) {
      this.log.warn("backup_failed", { path, error: String(error) });
    }
  }

  private async pruneBackups(dir: string, safeName: string): Promise<void> {
    const prefix = `${safeName}.`;
    const all = (await this.app.vault.adapter.list(dir)).files
      .filter((f) => f.startsWith(`${dir}/${prefix}`))
      .sort();
    for (const stale of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) {
      await this.app.vault.adapter.remove(stale);
    }
  }

  /* ---------------- detection --------------------------------------------- */

  async isSealedFile(file: TFile): Promise<boolean> {
    if (file.extension !== "md") return false;
    if (this.isSealedPath(file.path)) return true;
    try {
      return noteBodyState(await this.app.vault.read(file)) === "sealed";
    } catch {
      return false;
    }
  }
}
