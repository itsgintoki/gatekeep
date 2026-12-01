import { decryptText, encryptText } from "./crypto";
import { httpError } from "./http";

export interface NoteContentState {
  content: string;
  isEncrypted: boolean;
}

export interface NoteContentUpdate {
  content?: string;
  currentPassphrase?: string;
  newPassphrase?: string | null;
}

export function prepareNoteContent(
  existing: NoteContentState,
  update: NoteContentUpdate
): NoteContentState {
  if (update.content === undefined && update.newPassphrase === undefined) {
    return existing;
  }
  if (update.newPassphrase === "") {
    throw httpError(400, "New passphrase cannot be empty");
  }

  if (!existing.isEncrypted) {
    if (update.currentPassphrase) {
      throw httpError(400, "Current passphrase was provided for an unencrypted note");
    }
    const plainText = update.content ?? existing.content;
    return update.newPassphrase
      ? { content: encryptText(plainText, update.newPassphrase), isEncrypted: true }
      : { content: plainText, isEncrypted: false };
  }

  if (!update.currentPassphrase) {
    throw httpError(400, "Current passphrase is required to change encrypted content");
  }

  const currentPlainText = decryptText(existing.content, update.currentPassphrase);
  const nextPlainText = update.content ?? currentPlainText;
  if (update.newPassphrase === null) {
    return { content: nextPlainText, isEncrypted: false };
  }

  return {
    content: encryptText(nextPlainText, update.newPassphrase ?? update.currentPassphrase),
    isEncrypted: true,
  };
}
