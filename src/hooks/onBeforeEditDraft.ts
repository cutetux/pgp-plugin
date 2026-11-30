import host from '@plugin-host';
import { pgpDecrypt, PgpKeyLockedError } from '../pgp/decrypt.ts';
import { BEGIN_PGP_MESSAGE, END_PGP_MESSAGE, isOnlyArmoredPgpMessage } from '../pgp/normalize.ts';

import {config, settings} from '../shared.ts';
import { unlockedDecryptMaps, unlockedKeyFor } from '../util.ts';

type DecryptMaps = Awaited<ReturnType<typeof unlockedDecryptMaps>>;

const METADATA_REGEX = /<--PGP_METADATA_START-->([\s\S]*?)<--PGP_METADATA_END-->/;

export async function onBeforeEditDraft(email: any): Promise<any> {
  try {
    if(settings().encryptDrafts !== true && await config('forceDraftAndAttachmentsEncryption') !== true) return email;

    const indexText = email?.textBody?.[0]?.partId;
    const indexHtml = email?.htmlBody?.[0]?.partId;
    const candidates = [
      { partId: indexText, isText: true },
      ...(indexHtml !== indexText ? [{ partId: indexHtml, isText: false }] : []),
    ].filter((part) => part.partId != null);
    const parts = candidates.filter((part) => {
      const bodyValue = email.bodyValues?.[part.partId];
      return !bodyValue?.isTruncated && isOnlyArmoredPgpMessage(bodyValue?.value);
    });
    const incomplete = candidates.some((part) => {
      const bodyValue = email.bodyValues?.[part.partId];
      const value = bodyValue?.value;
      return typeof value === 'string' && value.trimStart().startsWith(BEGIN_PGP_MESSAGE)
        && (bodyValue.isTruncated === true || !value.includes(END_PGP_MESSAGE));
    });
    if (parts.length === 0) {
      if (incomplete) host.toast.warning(host.i18n.t('warn.draft_not_decrypted'));
      return email;
    }

    const modifiedEmail = { ...email, bodyValues: { ...email.bodyValues } };
    const maps = await unlockedDecryptMaps();
    let decrypted = false;
    let notDecrypted = incomplete;
    let locked = false;

    for (const { partId, isText } of parts) {
      try {
        let value = await decryptPart(email.bodyValues[partId].value, maps);
        value = isText ? restoreAttachments(modifiedEmail, value) : value.replace(METADATA_REGEX, '').trim();
        modifiedEmail.bodyValues[partId] = { ...modifiedEmail.bodyValues[partId], value };
        decrypted = true;
      } catch (err) {
        if (err instanceof PgpKeyLockedError) {
          locked = true;
          break;
        }
        host.log.warn('onBeforeEditDraft: draft part left as stored', err);
        notDecrypted = true;
      }
    }

    if (notDecrypted) host.toast.warning(host.i18n.t('warn.draft_not_decrypted'));
    if (locked) host.toast.warning(host.i18n.t('warn.draft_locked'));
    return decrypted ? modifiedEmail : email;
  } catch (err) {
    host.log.error('onBeforeEditDraft failed', err);
    return email;
  }
}

async function decryptPart(armored: string, maps: DecryptMaps): Promise<string> {
  const cmsBytes = new TextEncoder().encode(armored);
  const decoder = new TextDecoder('utf-8');
  try {
    return decoder.decode((await pgpDecrypt({ cmsBytes, ...maps })).mimeBytes);
  } catch (err) {
    if (!(err instanceof PgpKeyLockedError)) throw err;
    const key = await unlockedKeyFor(err.keyRecordId);
    if (!key) throw err;
    maps.unlockedKeys.set(err.keyRecordId, key);
    return decoder.decode((await pgpDecrypt({ cmsBytes, ...maps })).mimeBytes);
  }
}

function restoreAttachments(modifiedEmail: any, text: string): string {
  const match = text.match(METADATA_REGEX);
  if (!match || !match[1]) return text;

  let metadataMap: Record<string, { originalName: string; originalType: string }>;
  try {
    metadataMap = JSON.parse(match[1].trim());
  } catch (err) {
    host.log.warn('onBeforeEditDraft: attachment metadata unreadable', err);
    host.toast.warning(host.i18n.t('warn.metadata_unreadable'));
    return text.replace(METADATA_REGEX, '').trim();
  }

  if (modifiedEmail.bodyStructure && Array.isArray(modifiedEmail.bodyStructure.subParts)) {
    modifiedEmail.bodyStructure = {
      ...modifiedEmail.bodyStructure,
      subParts: modifiedEmail.bodyStructure.subParts.map((subPart: any, index: number) => {
        if (index >= 1 && subPart.blobId) {
          const meta = metadataMap[subPart.blobId];
          if (meta) {
            return {
              ...subPart,
              name: meta.originalName,
              type: meta.originalType
            };
          }
        }
        return subPart;
      }),
    };
  }

  if (Array.isArray(modifiedEmail.attachments)) {
    modifiedEmail.attachments = modifiedEmail.attachments.map((attachment: any) => {
      if (attachment.blobId && metadataMap[attachment.blobId]) {
        return {
          ...attachment,
          name: metadataMap[attachment.blobId].originalName,
          type: metadataMap[attachment.blobId].originalType
        };
      }
      return attachment;
    });
  }

  return text.replace(METADATA_REGEX, '').trim();
}
