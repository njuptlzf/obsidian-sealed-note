/**
 * Rebuild a lost keyring from a note that carries a key copy.
 *
 * The scenario this exists for is mundane, not exotic: `.obsidian/` excluded
 * from the sync tool, or the plugin reinstalled, and suddenly 200 notes are
 * noise. Because every note embeds a wrapped copy of the same vault key, any one
 * of them is enough.
 *
 * Nothing is invented here - we copy the wrapped slots verbatim and then verify
 * that the user's secret actually unwraps the DEK before declaring success.
 */

import { t } from "../i18n";
import { App, normalizePath } from "obsidian";
import { KeyCopy, NoteEnvelope, noteBodyState, parseNoteEnvelope } from "../core/format";
import {
  KeyringData,
  formatKeyringFromCopy,
  parseKeyring,
  unlockWithRecovery,
  unlockWithPassword,
} from "../core/keyring";
import { log } from "../util/log";
import { Err } from "../util/errors";

export interface RecoveryCandidate {
  /** display path: the live note, or the backup's original note name */
  path: string;
  /** set when the candidate comes from the plugin's backup dir, not the vault */
  backupPath?: string;
  envelope: NoteEnvelope;
  keyCopy: KeyCopy;
}

export interface RecoveryResult {
  keyring: KeyringData;
  /** the data key the supplied secret unwrapped; re-seals the leftover plaintext */
  dek: Uint8Array;
  /** the note we recovered from */
  source: string;
  /** vault id taken from the key copy */
  vaultId: string;
  /** which slot the supplied secret matched */
  slot: string;
  /** set when the candidate came from a backup: the keyring needs a live home */
  backupPath?: string;
}

export class VaultRecoveryService {
  private readonly log = log.child("recovery-service");

  constructor(
    private readonly app: App,
    private readonly notes: import("../storage/sealed-note-store").SealedNoteStore,
  ) {}

  /**
   * Every sealed source that carries a key copy, newest epoch first: live
   * vault notes AND the plugin's backup dir. The backup scan is what breaks
   * the dead loop where the loss guard finds backups but recovery only
   * looked at live notes and reported "nothing found".
   */
  async findCandidates(): Promise<RecoveryCandidate[]> {
    const files = this.app.vault.getFiles();
    const out: RecoveryCandidate[] = [];

    for (const file of files) {
      // Notes and payload files both carry key copies; the store owns the rule.
      if (!this.notes.isKeySourcePath(file.path)) continue;
      try {
        if (this.notes.isSealedPath(file.path)) {
          const noteRaw = await this.app.vault.read(file).catch(() => "");
          if (noteBodyState(noteRaw) !== "sealed") continue;
        }
        const envelope = await this.notes.tryReadEnvelope(file);
        if (!envelope?.keys) continue;
        out.push({ path: file.path, envelope, keyCopy: envelope.keys });
      } catch {
        // An unreadable file is not a recovery candidate; keep looking.
      }
    }

    for (const backup of await this.notes.listSealedBackups()) {
      const envelope = parseNoteEnvelope(backup.body);
      if (!envelope?.keys) continue;
      out.push({
        path: backup.name,
        backupPath: backup.path,
        envelope,
        keyCopy: envelope.keys,
      });
    }

    out.sort((a, b) => b.keyCopy.epoch - a.keyCopy.epoch);
    this.log.info("recovery_candidates", { count: out.length });
    return out;
  }

  /**
   * Turn a note's key copy back into a keyring, verifying the supplied secret
   * against it first. A wrong secret must fail here, loudly, before we write
   * anything.
   */
  async rebuild(
    candidate: RecoveryCandidate,
    secret: string,
  ): Promise<RecoveryResult> {
    const copy = candidate.keyCopy;
    // Reuse the canonical conversion so the rebuilt keyring keeps the TOTP
    // slot and its mode, exactly like the one NoteKeyringStore.load() returns.
    const keyring: KeyringData = formatKeyringFromCopy(copy);

    // Prove the rebuild is usable before we let the caller persist it.
    const unlocked = await this.tryUnlock(keyring, secret);
    this.log.info("recovery_rebuilt", {
      source: candidate.path,
      epoch: copy.epoch,
      slot: unlocked.slot,
    });

    return {
      keyring,
      dek: unlocked.dek,
      source: candidate.path,
      vaultId: copy.vaultId,
      slot: unlocked.slot,
      ...(candidate.backupPath ? { backupPath: candidate.backupPath } : {}),
    };
  }

  private async tryUnlock(
    keyring: KeyringData,
    secret: string,
  ): Promise<{ slot: string; dek: Uint8Array }> {
    // Try recovery formatting first (the literal secret we hand the user), then
    // the password slot. Both are cheap enough to attempt on a single note.
    if (keyring.slots.recovery) {
      try {
        return { slot: "recovery", dek: await unlockWithRecovery(keyring, secret) };
      } catch {
        /* try the next slot */
      }
    }
    if (keyring.slots.password) {
      try {
        return { slot: "password", dek: await unlockWithPassword(keyring, secret) };
      } catch {
        /* fall through */
      }
    }
    throw Err.wrongSecret();
  }

  /** Validate an existing keyring file against a candidate, to pick the right one. */
  async describeCandidate(candidate: RecoveryCandidate): Promise<string> {
    const slots = Object.keys(candidate.keyCopy.slots);
    return t("recovery.candidateDesc", { path: candidate.path, epoch: candidate.keyCopy.epoch, slots: slots.join(" / ") });
  }

  static isKeyringPath(path: string): boolean {
    return normalizePath(path).endsWith("/keyring.json");
  }

  static parseExistingKeyring(raw: string): KeyringData {
    return parseKeyring(raw);
  }
}