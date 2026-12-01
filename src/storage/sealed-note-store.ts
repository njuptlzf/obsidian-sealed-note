/**
 * Reading and writing private notes.
 *
 * The .sealed.md file body IS the encrypted note envelope (an HTML comment
 * wrapping JSON). Renaming, moving or syncing the note can never separate it
 * from its ciphertext: there is no sidecar file and no reference annotation.
 * Unlocking replaces the body with bare plaintext; locking replaces it with
 * the envelope again.
 *
 * While a note is unlocked its body carries no envelope, so identity and the
 * wrapped key copy would be gone from disk. A sibling shadow file
 * (`<note>.shadow`, NOT a .md file) holds the envelope bytes for exactly that
 * window: it is written once at unlock, deleted on re-seal / delete / demote,
 * and never refreshed on autosave. A crash therefore leaves plaintext + shadow,
 * which the next open recognises and re-seals.
 *
 * There is no boot scan. Identity is content-based and resolved lazily for the
 * one note a user opens or clicks; `.sealed.md` and the in-memory set only make
 * repeated checks cheap.
 *
 * Invariants: cipher bytes are backed up before an overwrite, plaintext never
 * is, and body writes go through vault.modify so the Obsidian editor buffer
 * stays in sync with disk.
 */

import { t } from "../i18n";
import { App, TFile, normalizePath } from "obsidian";
import {
  FORMAT_NOTE,
  KeyCopy,
  NoteEnvelope,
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
/** Sibling file that carries a note's envelope while the note is plaintext. */
export const SHADOW_SUFFIX = ".shadow";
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
   * Paths recognised as private THIS SESSION (from `.sealed.md`, a note body
   * envelope, or a note-kind shadow). Purely a cache: content and the shadow
   * file remain the sources of truth, so nothing is lost by an empty set at
   * boot. It makes the many synchronous call sites (menus, lock loops) cheap.
   */
  private readonly knownPrivate = new Set<string>();
  /**
   * Plain notes whose body holds sn1. ciphertext blocks. Block payloads carry
   * no key copy (they must stay short), so such a note keeps a key-only shadow
   * alive until its last block is decrypted. The set is rebuilt lazily by
   * classify() - it is never needed for identity.
   */
  private readonly blockKeyPaths = new Set<string>();

  constructor(
    private readonly app: App,
    private readonly pluginDir: string,
  ) {}

  /* ---------------- paths ------------------------------------------------- */

  /** True only for notes this session already proved private (or suffixed). */
  isSealedPath(path: string): boolean {
    return this.knownPrivate.has(path) || path.toLowerCase().endsWith(`.${SEALED_EXTENSION}`);
  }

  isShadowPath(path: string): boolean {
    return path.toLowerCase().endsWith(SHADOW_SUFFIX);
  }

  withExtension(path: string): string {
    return this.isSealedPath(path) ? path : `${path}.${SEALED_EXTENSION}`;
  }

  /** `<dir>/<name>.md` -> `<dir>/<name>.md.shadow`, in the SAME folder. */
  shadowPathFor(notePath: string): string {
    return `${notePath}${SHADOW_SUFFIX}`;
  }

  /** Synchronous, filesystem-map based: is there a shadow for this note? */
  hasShadow(notePath: string): boolean {
    return this.app.vault.getAbstractFileByPath(this.shadowPathFor(notePath)) !== null;
  }

  /** Note paths that currently have a shadow file (cheap: file list only). */
  shadowNotePaths(): string[] {
    return this.app.vault
      .getFiles()
      .filter((f) => this.isShadowPath(f.path))
      .map((f) => f.path.slice(0, -SHADOW_SUFFIX.length));
  }

  /** Every note path this session proved private. */
  privateNotePaths(): string[] {
    return [...this.knownPrivate];
  }

  /** Leftover of the removed permanent index, cleaned up once at boot. */
  private get legacyIndexPath(): string {
    return normalizePath(`${this.pluginDir}/vault-notes.json`);
  }

  /** Leftover of the removed transient journal. */
  private get legacyJournalPath(): string {
    return normalizePath(`${this.pluginDir}/revealed.json`);
  }

  /**
   * Remove files left behind by older builds. Deliberately does NOT read any
   * note: nothing here rebuilds the identity registry.
   */
  async cleanLegacyState(): Promise<void> {
    for (const path of [this.legacyIndexPath, this.legacyJournalPath]) {
      try {
        if (await this.app.vault.adapter.exists(path)) {
          await this.app.vault.adapter.remove(path);
          this.log.info("legacy_state_removed", { path });
        }
      } catch {
        /* best effort */
      }
    }
  }

  /* ---------------- shadows ----------------------------------------------- */

  /** A shadow is a note shadow when it carries ciphertext, not just a key. */
  private shadowKind(envelope: NoteEnvelope): "note" | "block" {
    return (envelope.data ?? "") !== "" ? "note" : "block";
  }

  private async readShadow(notePath: string): Promise<NoteEnvelope | null> {
    try {
      const raw = await this.app.vault.adapter.read(this.shadowPathFor(notePath));
      return parseNoteEnvelope(raw);
    } catch {
      return null;
    }
  }

  /** Write the envelope bytes captured right before a body became plaintext. */
  private async writeShadow(notePath: string, envelopeBody: string): Promise<void> {
    const envelope = parseNoteEnvelope(envelopeBody);
    if (!envelope) return; // nothing worth keeping; identity stays content-based
    await this.chainWrite(this.shadowPathFor(notePath), async () => {
      await this.app.vault.adapter.write(this.shadowPathFor(notePath), envelopeBody);
    });
  }

  async deleteShadow(notePath: string): Promise<void> {
    const path = this.shadowPathFor(notePath);
    await this.chainWrite(path, async () => {
      try {
        if (await this.app.vault.adapter.exists(path)) await this.app.vault.adapter.remove(path);
      } catch (error) {
        this.log.warn("shadow_delete_failed", { path, error: String(error) });
      }
    });
  }

  /* ---------------- classification ---------------------------------------- */

  /**
   * Resolve what one note is, reading only that note (and its shadow).
   * "private": envelope body, or a revealed body with a note-kind shadow.
   * "block":   ordinary note holding sn1. ciphertext, shadow is key-only.
   * "plain":   everything else.
   * Unknown paths stay unknown until someone asks - there is no boot scan.
   */
  async classify(file: TFile): Promise<"private" | "block" | "plain"> {
    if (file.path.toLowerCase().endsWith(`.${SEALED_EXTENSION}`)) {
      this.knownPrivate.add(file.path);
      return "private";
    }
    const raw = await this.app.vault.cachedRead(file).catch(() => "");
    if (noteBodyState(raw) === "sealed" && parseNoteEnvelope(raw)) {
      this.knownPrivate.add(file.path);
      return "private";
    }
    const shadow = await this.readShadow(file.path);
    if (shadow) {
      if (this.shadowKind(shadow) === "note") {
        this.knownPrivate.add(file.path);
        return "private";
      }
      this.blockKeyPaths.add(file.path);
      return "block";
    }
    return "plain";
  }

  /** True when this path is a private note (any state: locked or revealed). */
  async isPrivatePath(path: string): Promise<boolean> {
    if (this.isSealedPath(path)) return true;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return false;
    return (await this.classify(file)) === "private";
  }

  /**
   * Content is the source of truth for what a private note IS; the suffix and
   * the in-memory set are only how we recognise it cheaply. A note can lose
   * both while keeping its envelope or its shadow (renamed outside the plugin,
   * another device, a crash). Re-register from content instead of treating the
   * note as ordinary. Returns true when the note is private.
   */
  async healIdentity(file: TFile): Promise<boolean> {
    if (this.isSealedPath(file.path)) return true;
    if ((await this.classify(file)) === "private") {
      this.log.info("identity_healed_from_content", { path: file.path });
      return true;
    }
    return false;
  }

  /** Every known private note path (this session's cache). */
  vaultNotePaths(): string[] {
    return [...this.knownPrivate];
  }

  /**
   * Private notes whose body is currently plaintext because a quit or crash
   * interrupted the re-seal. Found through shadows only (bounded by the number
   * of currently unlocked notes), never by scanning the vault.
   */
  async revealedNotePaths(): Promise<string[]> {
    const out: string[] = [];
    for (const notePath of this.shadowNotePaths()) {
      const shadow = await this.readShadow(notePath);
      if (!shadow || this.shadowKind(shadow) !== "note") continue;
      const file = this.app.vault.getAbstractFileByPath(notePath);
      if (!(file instanceof TFile)) continue;
      // vault.read, not cachedRead: this runs at startup, where the content
      // cache can still return "" and make a sealed note look revealed.
      const raw = await this.app.vault.read(file).catch(() => "");
      if (this.isRevealedText(raw)) out.push(notePath);
    }
    return out;
  }

  /* ---------------- identity bookkeeping ---------------------------------- */

  /** A note's body became plaintext (unlock). Shadow it for crash safety. */
  async markRevealed(path: string, envelopeBody?: string): Promise<void> {
    this.knownPrivate.add(path);
    let body = envelopeBody;
    if (body === undefined) {
      const file = this.app.vault.getAbstractFileByPath(path);
      body = file instanceof TFile ? await this.app.vault.read(file).catch(() => "") : "";
    }
    await this.writeShadow(path, body);
  }

  /** Register a path after sealing a note in place; drops the shadow. */
  async markSealed(path: string): Promise<void> {
    this.knownPrivate.add(path);
    this.blockKeyPaths.delete(path);
    await this.deleteShadow(path);
  }

  /** Drop a path when a note is deleted, demoted, or permanently unlocked. */
  async unmarkSealed(path: string): Promise<void> {
    this.knownPrivate.delete(path);
    this.blockKeyPaths.delete(path);
    await this.deleteShadow(path);
  }

  /**
   * Carry identity (and the shadow file) across a user rename. Only when the
   * old path was a private note: a plain note renamed to bar.md must not become
   * one, and a demoted note must stay demoted.
   */
  async renameVaultPath(oldPath: string, newPath: string): Promise<void> {
    const wasPrivate = this.knownPrivate.delete(oldPath);
    const wasBlock = this.blockKeyPaths.delete(oldPath);
    if (wasPrivate) this.knownPrivate.add(newPath);
    if (wasBlock) this.blockKeyPaths.add(newPath);
    if (!wasPrivate && !wasBlock) return;
    // A shadow is a separate file: Obsidian's rename moves only the note.
    const from = this.shadowPathFor(oldPath);
    const to = this.shadowPathFor(newPath);
    await this.chainWrite(to, async () => {
      try {
        if (await this.app.vault.adapter.exists(from)) {
          await this.app.vault.adapter.rename(from, to);
        }
      } catch (error) {
        this.log.warn("shadow_rename_failed", { from, to, error: String(error) });
      }
    });
  }

  /** Every sealed backup that carries a key copy, newest stamp per original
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

  /**
   * A plain note now holds sn1. ciphertext, so the key copy must survive on
   * disk for it (block payloads carry none). A key-only shadow (empty cipher
   * field) provides it WITHOUT making this note look private. Idempotent.
   */
  async markBlockKeySource(path: string, keyring: KeyringData): Promise<void> {
    if (this.knownPrivate.has(path) || this.blockKeyPaths.has(path)) return;
    const existing = await this.readShadow(path);
    if (existing && this.shadowKind(existing) === "note") return; // note shadow already carries the key
    const body = serializeNoteEnvelope({
      format: FORMAT_NOTE,
      kid: keyring.vaultId,
      salt: "",
      iv: "",
      data: "",
      keys: keyCopyFromKeyringData(keyring),
    });
    this.blockKeyPaths.add(path);
    await this.writeShadow(path, body);
  }

  /** The last block on this note is gone: stop holding a copy for it. */
  async markBlockKeyRemoved(path: string): Promise<void> {
    if (!this.blockKeyPaths.delete(path)) return;
    const shadow = await this.readShadow(path);
    if (shadow && this.shadowKind(shadow) === "block") await this.deleteShadow(path);
  }

  /** Refresh a shadow's wrapped copy after a credential change. */
  async updateShadowKeyCopy(notePath: string, copy: KeyCopy): Promise<void> {
    const path = this.shadowPathFor(notePath);
    await this.chainWrite(path, async () => {
      try {
        const raw = await this.app.vault.adapter.read(path);
        const envelope = parseNoteEnvelope(raw);
        if (!envelope) return;
        await this.app.vault.adapter.write(path, serializeNoteEnvelope({ ...envelope, keys: copy }));
      } catch (error) {
        this.log.warn("shadow_key_copy_update_failed", { path, error: String(error) });
      }
    });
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
    const body = serializeNoteEnvelope(sealed);
    const file = await this.app.vault.create(normalized, body);
    // The note is revealed immediately after creation, so the envelope must
    // also exist in the shadow: without it the restarted vault would see a
    // plaintext note with no identity (and, for the first note, no key copy).
    await this.markRevealed(normalized, body);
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
    // Capture the envelope (identity + wrapped key) BEFORE it is overwritten.
    await this.markRevealed(file.path, raw);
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

  /** True when the note's own body (or suffix) says private. Content based. */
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
