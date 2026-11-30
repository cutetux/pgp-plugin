import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import * as openpgp from 'openpgp';

const outDir = 'node_modules/.cache/pgp-plugin-tests';
await mkdir(outDir, { recursive: true });
const outfile = `${outDir}/onBeforeEditDraft.mjs`;
await build({
  entryPoints: ['src/hooks/onBeforeEditDraft.ts'],
  bundle: true,
  outfile,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
  external: ['openpgp', 'hash-wasm'],
  alias: { '@plugin-host': './test/stubs/plugin-host.mjs' },
  plugins: [{
    name: 'draft-keys',
    setup(b) {
      b.onResolve({ filter: /^\.\.\/util\.ts$/ }, (args) =>
        args.importer.endsWith('onBeforeEditDraft.ts') ? { path: 'draft-keys', namespace: 'draft-keys' } : undefined);
      b.onResolve({ filter: /^(\.\.\/storage|\.\/import|\.\/session-broadcast)\.ts$/ }, (args) =>
        args.importer.endsWith('decrypt.ts') ? { path: args.path, namespace: 'unlock' } : undefined);
      b.onLoad({ filter: /.*/, namespace: 'unlock' }, () => ({
        contents: [
          'export const getKeyRecord = async (id) => ({ id });',
          'export const unlockPrivateKey = async () => ({ unlockedPrivateKey: "unlocked" });',
          'export const broadcastUnlockKey = (entry) => { globalThis.__unlocked.push(entry.id); };',
        ].join('\n'),
        loader: 'js',
      }));
      b.onLoad({ filter: /.*/, namespace: 'draft-keys' }, () => ({
        contents: [
          'export const unlockedDecryptMaps = async () => globalThis.__draftKeys();',
          'export const unlockedKeyFor = async (id) => { globalThis.__keyFetches.push(id); return globalThis.__draftKeys().unlockedKeys.get(id); };',
        ].join('\n'),
        loader: 'js',
      }));
    },
  }],
});
const { onBeforeEditDraft } = await import(pathToFileURL(outfile).href);
const stub = globalThis.__pluginHostStub;

async function keyPair(email) {
  return openpgp.generateKey({
    type: 'ecc',
    curve: 'curve25519Legacy',
    userIDs: [{ email }],
    format: 'armored',
  });
}
const own = await keyPair('me@example.test');
const other = await keyPair('gone@example.test');
const ownRecord = { id: 'own', accountId: 'acc', email: 'me@example.test', publicKey: own.publicKey };
const otherRecord = { id: 'other', accountId: 'acc', email: 'gone@example.test', publicKey: other.publicKey };

async function encryptTo(text, key) {
  return openpgp.encrypt({
    message: await openpgp.createMessage({ text }),
    encryptionKeys: await openpgp.readKey({ armoredKey: key.publicKey }),
  });
}

function draft(text, html, extra = {}) {
  return {
    textBody: [{ partId: '1' }],
    htmlBody: [{ partId: '2' }],
    bodyValues: { 1: { value: text }, 2: { value: html } },
    ...extra,
  };
}

const unlocked = () => ({ keyRecords: [ownRecord], unlockedKeys: new Map([['own', own.privateKey]]) });
const locked = () => ({ keyRecords: [ownRecord], unlockedKeys: new Map() });

beforeEach(() => {
  stub.settings = { encryptDrafts: true };
  stub.config = {};
  stub.toasts = [];
  stub.prompts = [];
  stub.promptAnswer = null;
  globalThis.__draftKeys = unlocked;
  globalThis.__keyFetches = [];
  globalThis.__unlocked = [];
  stub.rerenders = [];
});

test('a draft encrypted to an imported key opens decrypted, the stored email stays as it was', async () => {
  const email = draft(await encryptTo('hello', own), await encryptTo('<p>hello</p>', own));
  const stored = structuredClone(email);
  const result = await onBeforeEditDraft(email);
  assert.equal(result.bodyValues[1].value, 'hello');
  assert.equal(result.bodyValues[2].value, '<p>hello</p>');
  assert.deepEqual(email, stored);
  assert.deepEqual(stub.toasts, []);
});

test('a draft encrypted to a key that is gone opens as stored, with one warning', async () => {
  const email = draft(await encryptTo('hello', other), await encryptTo('<p>hello</p>', other));
  const result = await onBeforeEditDraft(email);
  assert.deepEqual(result.bodyValues, email.bodyValues);
  assert.deepEqual(stub.toasts, [{ level: 'warning', message: 'warn.draft_not_decrypted' }]);
});

test('a draft saved in clear opens as it is', async () => {
  const email = draft('just text', '<p>just text</p>');
  assert.equal(await onBeforeEditDraft(email), email);
  assert.deepEqual(stub.toasts, []);
});

test('a draft that quotes an encrypted message is not replaced by the quote', async () => {
  const quoted = await encryptTo('the quoted message', own);
  const email = draft(`my answer\n\n${quoted}`, `<p>my answer</p><blockquote>${quoted}</blockquote>`);
  assert.equal(await onBeforeEditDraft(email), email);
});

test('text typed after an encrypted block is not replaced by its plaintext', async () => {
  const email = draft(`${await encryptTo('hello', own)}\nmy own note`, '<p>my own note</p>');
  assert.equal(await onBeforeEditDraft(email), email);
});

test('an HTML part that only quotes an encrypted message is not decrypted', async () => {
  const quoted = await encryptTo('the quoted message', own);
  const email = draft(`> ${quoted.split('\n').join('\n> ')}`, `<blockquote>${quoted}</blockquote>`);
  assert.equal(await onBeforeEditDraft(email), email);
});

test('a part the server cut short opens as stored, with a warning', async () => {
  const full = await encryptTo('hello', own);
  const cut = full.slice(0, full.indexOf('-----END'));
  const email = {
    textBody: [{ partId: '1' }],
    htmlBody: [{ partId: '1' }],
    bodyValues: { 1: { value: cut, isTruncated: true } },
  };
  assert.equal(await onBeforeEditDraft(email), email);
  assert.deepEqual(stub.toasts, [{ level: 'warning', message: 'warn.draft_not_decrypted' }]);
});

test('the metadata block is stripped from the HTML part too', async () => {
  const html = '<p>hello</p>\n<--PGP_METADATA_START-->{}<--PGP_METADATA_END-->';
  const result = await onBeforeEditDraft(draft(await encryptTo('hello', own), await encryptTo(html, own)));
  assert.equal(result.bodyValues[2].value, '<p>hello</p>');
});

test('a draft without a text part does not throw', async () => {
  const email = { textBody: [], htmlBody: [], bodyValues: {} };
  assert.equal(await onBeforeEditDraft(email), email);
});

test('when only the HTML part fails, the text part still opens decrypted', async () => {
  const email = draft(await encryptTo('hello', own), await encryptTo('<p>hello</p>', other));
  const result = await onBeforeEditDraft(email);
  assert.equal(result.bodyValues[1].value, 'hello');
  assert.equal(result.bodyValues[2].value, email.bodyValues[2].value);
  assert.equal(stub.toasts.length, 1);
});

test('attachment names come back from the metadata, which leaves the text', async () => {
  const metadata = JSON.stringify({ blob1: { originalName: 'report.pdf', originalType: 'application/pdf' } });
  const text = `hello\n<--PGP_METADATA_START-->${metadata}<--PGP_METADATA_END-->`;
  const email = draft(await encryptTo(text, own), await encryptTo('<p>hello</p>', own), {
    hasAttachment: true,
    attachments: [{ blobId: 'blob1', name: 'f3a1', type: 'application/octet-stream' }],
  });
  const result = await onBeforeEditDraft(email);
  assert.equal(result.bodyValues[1].value, 'hello');
  assert.deepEqual(result.attachments, [{ blobId: 'blob1', name: 'report.pdf', type: 'application/pdf' }]);
  assert.equal(email.attachments[0].name, 'f3a1');
});

test('unreadable attachment metadata keeps the decrypted text and warns about the attachments', async () => {
  const text = 'hello\n<--PGP_METADATA_START-->{broken<--PGP_METADATA_END-->';
  const email = draft(await encryptTo(text, own), await encryptTo('<p>hello</p>', own), { hasAttachment: true });
  const result = await onBeforeEditDraft(email);
  assert.equal(result.bodyValues[1].value, 'hello');
  assert.deepEqual(stub.toasts, [{ level: 'warning', message: 'warn.metadata_unreadable' }]);
});

test('the metadata block leaves the text even when the server reports no attachment', async () => {
  const text = 'hello\n<--PGP_METADATA_START-->{"blob1":{"originalName":"a.png","originalType":"image/png"}}<--PGP_METADATA_END-->';
  const email = draft(await encryptTo(text, own), await encryptTo('<p>hello</p>', own), { hasAttachment: false });
  const result = await onBeforeEditDraft(email);
  assert.equal(result.bodyValues[1].value, 'hello');
});

test('a draft whose text and HTML share one part keeps the metadata out of it', async () => {
  const metadata = JSON.stringify({ blob1: { originalName: 'report.pdf', originalType: 'application/pdf' } });
  const email = {
    textBody: [{ partId: '1' }],
    htmlBody: [{ partId: '1' }],
    bodyValues: { 1: { value: await encryptTo(`hello\n<--PGP_METADATA_START-->${metadata}<--PGP_METADATA_END-->`, own) } },
    hasAttachment: true,
    attachments: [{ blobId: 'blob1', name: 'f3a1', type: 'application/octet-stream' }],
  };
  const result = await onBeforeEditDraft(email);
  assert.equal(result.bodyValues[1].value, 'hello');
  assert.equal(result.attachments[0].name, 'report.pdf');
});

test('a key unlocked at the passphrase prompt decrypts the draft right away, asking once', async () => {
  stub.promptAnswer = { passphrase: 'secret' };
  globalThis.__draftKeys = () => (globalThis.__unlocked.includes('own') ? unlocked() : locked());
  const email = draft(await encryptTo('hello', own), await encryptTo('<p>hello</p>', own));
  const result = await onBeforeEditDraft(email);
  assert.equal(result.bodyValues[1].value, 'hello');
  assert.equal(result.bodyValues[2].value, '<p>hello</p>');
  assert.equal(stub.prompts.length, 1);
  assert.deepEqual(globalThis.__unlocked, ['own']);
  assert.deepEqual(stub.rerenders, ['email', 'fetched']);
  assert.deepEqual(stub.toasts, []);
});

test('a cancelled passphrase prompt opens the draft as stored, says the key is locked, and asks once', async () => {
  globalThis.__draftKeys = locked;
  const email = draft(await encryptTo('hello', own), await encryptTo('<p>hello</p>', own));
  const result = await onBeforeEditDraft(email);
  assert.equal(result, email);
  assert.equal(stub.prompts.length, 1);
  assert.deepEqual(globalThis.__keyFetches, ['own']);
  assert.deepEqual(stub.toasts, [{ level: 'warning', message: 'warn.draft_locked' }]);
});

test('a part locked to another key does not undo the part already decrypted', async () => {
  globalThis.__draftKeys = () => ({ keyRecords: [ownRecord, otherRecord], unlockedKeys: new Map([['own', own.privateKey]]) });
  const email = draft(await encryptTo('hello', own), await encryptTo('<p>hello</p>', other));
  const result = await onBeforeEditDraft(email);
  assert.equal(result.bodyValues[1].value, 'hello');
  assert.equal(result.bodyValues[2].value, email.bodyValues[2].value);
  assert.deepEqual(stub.toasts, [{ level: 'warning', message: 'warn.draft_locked' }]);
});

test('a part that cannot be decrypted and a locked part each get their warning', async () => {
  const third = await keyPair('third@example.test');
  const thirdRecord = { id: 'third', accountId: 'acc', email: 'third@example.test', publicKey: third.publicKey };
  globalThis.__draftKeys = () => ({ keyRecords: [ownRecord, thirdRecord], unlockedKeys: new Map() });
  const email = draft(await encryptTo('hello', other), await encryptTo('<p>hello</p>', third));
  const result = await onBeforeEditDraft(email);
  assert.equal(result, email);
  assert.deepEqual(stub.toasts.map((t) => t.message), ['warn.draft_not_decrypted', 'warn.draft_locked']);
});

test('with draft encryption off, nothing is decrypted', async () => {
  stub.settings = {};
  const email = draft(await encryptTo('hello', own), await encryptTo('<p>hello</p>', own));
  assert.equal(await onBeforeEditDraft(email), email);
});
