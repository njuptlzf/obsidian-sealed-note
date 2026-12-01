/**
 * Keyring WITHOUT a keyring file.
 *
 * There is no keyring.json any more. The wrapped vault key lives in the `keys`
 * field of every locked note's body envelope, and in the sibling shadow of a
 * revealed note (`<note>.shadow`). Those are ordinary vault files that every
 * sync tool handles (unlike `.obsidian/`, which Remotely Save excludes by
 * default and which a plugin reinstall wipes).
 *
 * Consequences of this design:
 *
 *   - no single point of failure: losing one note loses that note, not the key
 *   - no hidden config file, no special sync settings
 *   - unlocking reads the newest key copy from any private note or shadow
 *   - changing a credential rewrites only the `keys` field of those files;
 *     the ciphertext is copied through byte for byte
 *
 * There is no boot scan: discovery is lazy, and stops at the first note that
 * carries a key copy (newest modification time first) instead of reading the
 * whole vault.
 */

import { App, TFile } from "obsidian";
import { KeyCopy, NoteEnvelope, keyCopiesEqual } from "../core/format";
import { KeyringData, formatKeyringFromCopy, keyCopyFromKeyringData } from "../core/keyring";
import { SealedNoteStore, SHADOW_SUFFIX } from "../storage/sealed-note-store";
import { log } from "../util/log";
import { Err } from "../util/errors";

export interface NoteKeyringSource {
  file: TFile;
  envelope: NoteEnvelope;
  keyCopy: KeyCopy;
  /** true when the source is the note's shadow file, not the note itself */
  shadow: boolean;
}

export class NoteKeyringStore {
  private readonly log = log.child("note-keyring");
  /**
   * Discovery result for this session. `undefined` = not asked yet, `null` =
   * asked and the vault has no key copy. Cached because every unlocked action
   * asks again, and discovery reads files; invalidate() re-opens the question.
   */
  private cached: KeyringData | null | undefined = undefined;

  constructor(
    private readonly app: App,
    private readonly notes: SealedNoteStore,
  ) {}

  /* ------------------------------------------------------------------ */
  /* read                                                               */
  /* ------------------------------------------------------------------ */

  /**
   * The sources that can be refreshed in place without scanning the vault:
   * shadow files and notes already known private this session. Sealed notes
   * that were never opened are handled by the explicit "refresh key copies"
   * pass, which is allowed to read the vault.
   */
  async sources(): Promise<NoteKeyringSource[]> {
    const out: NoteKeyringSource[] = [];
    for (const file of this.app.vault.getFiles()) {
      try {
        if (this.notes.isShadowPath(file.path)) {
          const envelope = await this.notes.tryReadEnvelope(file);
          if (envelope?.keys) out.push({ file, envelope, keyCopy: envelope.keys, shadow: true });
          continue;
        }
        if (!this.notes.isSealedPath(file.path)) continue;
        const envelope = await this.notes.tryReadEnvelope(file);
        if (envelope?.keys) out.push({ file, envelope, keyCopy: envelope.keys, shadow: false });
      } catch {
        /* unreadable notes/payloads are not key sources */
      }
    }
    out.sort((a, b) => b.keyCopy.epoch - a.keyCopy.epoch);
    return out;
  }

  /**
   * Newest key copy on disk, without a full scan:
   *   1. shadows (there are as many as unlocked notes - cheap)
   *   2. markdown notes, newest modification first, first key-bearing one wins
   * Stopping at the first hit is what keeps a vault with 100k notes cheap; all
   * copies wrap the same key, so any one of them is enough.
   */
  private async discoverNewestCopy(): Promise<{ copy: KeyCopy; source: string } | null> {
    let best: { copy: KeyCopy; source: string } | null = null;
    const consider = (copy: KeyCopy, source: string): void => {
      if (!best || copy.epoch > best.copy.epoch) best = { copy, source };
    };

    for (const file of this.app.vault.getFiles()) {
      if (!this.notes.isShadowPath(file.path)) continue;
      try {
        const envelope = await this.notes.tryReadEnvelope(file);
        if (envelope?.keys) consider(envelope.keys, file.path);
      } catch {
        /* unreadable shadow: not a source */
      }
    }

    const notes = this.app.vault
      .getMarkdownFiles()
      .sort((a, b) => (b.stat?.mtime ?? 0) - (a.stat?.mtime ?? 0));
    for (const file of notes) {
      try {
        const envelope = await this.notes.tryReadEnvelope(file);
        if (!envelope?.keys) continue;
        consider(envelope.keys, file.path);
        break; // first key-bearing note wins; do not read the rest
      } catch {
        /* unreadable note: keep looking */
      }
    }
    return best;
  }

  async exists(): Promise<boolean> {
    return (await this.load()) !== null;
  }

  /**
   * Load the keyring from the newest key copy found on disk.
   * Returns null when no private notes exist yet (first-run state).
   */
  async load(): Promise<KeyringData | null> {
    if (this.cached !== undefined) return this.cached;
    const found = await this.discoverNewestCopy();
    this.cached = found ? formatKeyringFromCopy(found.copy) : null;
    if (found) {
      this.log.info("keyring_loaded_from_note", {
        path: found.source,
        epoch: found.copy.epoch,
      });
    }
    return this.cached;
  }

  async require(): Promise<KeyringData> {
    const kr = await this.load();
    if (!kr) throw Err.notInitialized();
    return kr;
  }

  /* ------------------------------------------------------------------ */
  /* write - update the keys field of every live copy                    */
  /* ------------------------------------------------------------------ */

  /**
   * Persist a keyring by writing its wrapped slots into the shadows and the
   * notes already known private. Only the `keys` field changes: salt, iv and
   * ciphertext are copied through unchanged.
   *
   * Idempotent and resumable: a source at the same or newer epoch is skipped.
   * Sealed notes that were never opened are refreshed by KeyCopyRefreshService
   * (the explicit pass) - never by a hidden full scan here.
   */
  async save(keyring: KeyringData, opts: { force?: boolean } = {}): Promise<void> {
    const copy = keyCopyFromKeyringData(keyring);
    const sources = await this.sources();

    let updated = 0;
    let skipped = 0;
    for (const source of sources) {
      // Device-local metadata (the seeded totp.seedRef) can change without an
      // epoch bump: it is not part of the wrapped credential. When force is set
      // we rewrite those copies so a re-import actually persists on this device.
      if (
        !opts.force &&
        (source.keyCopy.epoch > copy.epoch || keyCopiesEqual(source.keyCopy, copy))
      ) {
        skipped++;
        continue;
      }
      try {
        if (source.shadow) {
          await this.notes.updateShadowKeyCopy(source.file.path.slice(0, -SHADOW_SUFFIX.length), copy);
        } else {
          await this.notes.updateKeyCopy(source.file, source.envelope, copy);
        }
        updated++;
      } catch (error) {
        // A failed note is not fatal: the update is idempotent and can be
        // re-run later. Do not abort the rest of the batch.
        this.log.warn("keyring_note_update_failed", {
          path: source.file.path,
          error: String(error),
        });
      }
    }
    this.cached = keyring;
    this.log.info("keyring_saved_to_notes", { updated, skipped, epoch: keyring.epoch });
  }

  /** Used after a user confirmed a legitimate key rotation / restore. */
  async acknowledgeRollback(_keyring: KeyringData): Promise<void> {
    // No device-side high-water mark in this design: there is no separate file
    // whose rollback could be detected. The newest epoch among notes is the only
    // state we have, and it travels with the notes.
    return;
  }

  async backupCurrent(): Promise<string | null> {
    // Per-note backups are already taken by SealedNoteStore before each write.
    return null;
  }

  /** Forget the discovery result (a note appeared, vanished, or was rebuilt). */
  invalidate(): void {
    this.cached = undefined;
  }

  get rollbackWarning(): null {
    return null;
  }

  /** Used during first-run setup: write the initial key copy into the first note. */
  initialCopy(keyring: KeyringData): KeyCopy {
    return keyCopyFromKeyringData(keyring);
  }
}
