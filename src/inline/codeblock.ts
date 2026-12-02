/**
 * Reading-view rendering for ```encrypted_txt``` blocks.
 *
 * The block always stores ciphertext. Decrypting only ever changes what is on
 * screen; it never writes plaintext back into the file. That is why "save while
 * in edit mode gives you ciphertext" needs no special casing - the buffer was
 * already ciphertext.
 */

import { MarkdownPostProcessorContext, Notice, setIcon } from "obsidian";
import type SealedNotePlugin from "../main";
import { openInline } from "../core/format";
import { describeError } from "../util/errors";
import { log } from "../util/log";
import { t } from "../i18n";
import { ConfirmModal } from "../ui/modals";

const logInline = log.child("inline");

export function registerEncryptedCodeBlocks(plugin: SealedNotePlugin): void {
  const langs = ["encrypted_txt", "txt_encrypted", "sealed"];
  for (const lang of langs) {
    plugin.registerMarkdownCodeBlockProcessor(lang, async (source, el, ctx) => {
      await renderEncryptedBlock(plugin, source, el, ctx);
    });
  }
}

async function renderEncryptedBlock(
  plugin: SealedNotePlugin,
  source: string,
  el: HTMLElement,
  ctx: MarkdownPostProcessorContext,
): Promise<void> {
  const payload = source.trim();
  const card = el.createDiv({ cls: "sealed-block" });

  if (!payload.startsWith("sn1.")) {
    // Not ciphertext yet: the user typed this block as plaintext. It is a
    // pending seal, not an error. Offer the same unlock click model as the
    // lock pill: click, authenticate, the block's plaintext is sealed into
    // sn1.* ciphertext IN THE FILE. The bytes are only rewritten after the
    // key is accepted; nothing is ever deleted here.
    card.addClass("sealed-block-unsealed");
    const btn = card.createEl("button", { cls: "sealed-block-lock" });
    setIcon(btn, "lock-open");
    btn.createSpan({ text: t("card.unsealedTitle") });
    card.createDiv({ text: t("card.unsealedHint"), cls: "sealed-hint" });
    const seal = card.createEl("button", { text: t("card.unsealedSeal"), cls: "sealed-btn" });
    seal.addEventListener("click", () => {
      seal.disabled = true;
      void (async () => {
      try {
        // Seal the file's plaintext blocks through the same path the leaving
        // hooks use: read current bytes, encrypt each unsealed block, one
        // self-write. Cancel/failure keeps every byte as-is. notify=false:
        // this card reports the outcome, the trail stays as the reminder.
        const sealed = await plugin.sealPlainNote(ctx.sourcePath, {
          interactive: true,
          notify: false,
        });
        if (sealed < 0) new Notice(t("notice.sealCancelledCard"), 6000);
        else if (sealed > 0) new Notice(t("notice.blocksSealed", { n: sealed }), 5000);
        // sealed === 0: a concurrent seal already fixed the file; nothing to
        // announce, the re-rendered card already shows the sealed state.
      } finally {
        seal.disabled = false;
      }
      })();
    });
    return;
  }

  const render = () => {
    card.empty();
    const label = card.createEl("button", { cls: "sealed-block-lock" });
    setIcon(label, "lock");
    label.createSpan({ text: ` ${t("block.encrypted", { n: payload.length })}` });
    label.addEventListener("click", () => void decrypt());
    addDeleteButton(plugin, card, ctx, payload);
  };

  const confirmAndDelete = async (): Promise<void> => {
    // The credential gates destruction, not decryption: a block the key can no
    // longer open is exactly the one the user may need to remove.
    const dek = await plugin.unlockService.dekFor(ctx.sourcePath, {
      subject: ctx.sourcePath.split("/").pop() ?? "",
    });
    if (!dek) return;
    const ok = await new Promise<boolean>((resolve) => {
      new ConfirmModal(
        plugin.app,
        {
          title: t("block.deleteTitle"),
          body: t("block.deleteConfirmBody"),
          confirmText: t("block.deleteConfirmOk"),
          danger: true,
        },
        resolve,
      ).open();
    });
    if (!ok) return;
    await plugin.removeEncryptedBlock(ctx.sourcePath, payload);
  };

  // The X on the card: unlock, confirm, and the fenced block leaves the file.
  // It renders INLINE right after the label - Obsidian's native "edit this
  // block" button owns the card's top-right corner on hover, and the two must
  // never compete for the same click.
  function addDeleteButton(
    plugin: SealedNotePlugin,
    host: HTMLElement,
    ctx: MarkdownPostProcessorContext,
    payload: string,
  ): void {
    const btn = host.createEl("button", { cls: "sealed-block-delete" });
    btn.setText("×");
    btn.setAttribute("title", t("block.delete"));
    btn.setAttribute("aria-label", t("block.delete"));
    btn.addEventListener("click", (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      void confirmAndDelete();
    });
  }

  const decrypt = async () => {
    try {
      const dek = await plugin.unlockService.dekFor(ctx.sourcePath, {
        subject: ctx.sourcePath.split("/").pop() ?? "",
      });
      if (!dek) return;
      const plain = await openInline(dek, plugin.vaultId(), payload);

      card.empty();
      card.addClass("is-revealed");
      const body = card.createEl("pre", { cls: "sealed-block-plain" });
      body.setText(plain);

      const bar = card.createDiv({ cls: "sealed-block-bar" });
      const copy = bar.createEl("button", { text: t("block.copy"), cls: "sealed-btn" });
      copy.addEventListener("click", () => {
        void (async () => {
          await navigator.clipboard.writeText(plain);
          new Notice(t("block.copied"));
        })();
      });
      const hide = bar.createEl("button", { text: t("block.hide"), cls: "sealed-btn" });
      hide.addEventListener("click", () => {
        card.removeClass("is-revealed");
        render();
      });

      logInline.info("block_decrypted", { path: ctx.sourcePath });
    } catch (error) {
      new Notice(describeError(error), 6000);
      logInline.warn("block_decrypt_failed", { path: ctx.sourcePath, error: String(error) });
    }
  };

  render();
}