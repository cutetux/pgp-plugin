import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import * as openpgp from 'openpgp';

const outDir = 'node_modules/.cache/pgp-plugin-tests';
await mkdir(outDir, { recursive: true });
const outfile = `${outDir}/onBeforeDraftAutoSave.mjs`;
await build({
  entryPoints: ['src/hooks/onBeforeDraftAutoSave.ts'],
  bundle: true,
  outfile,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
  external: ['openpgp', 'hash-wasm'],
  alias: { '@plugin-host': './test/stubs/plugin-host.mjs' },
  plugins: [{
    name: 'default-key',
    setup(b) {
      b.onResolve({ filter: /^\.\.\/storage\.ts$/ }, (args) =>
        args.importer.endsWith('onBeforeDraftAutoSave.ts') ? { path: 'default-key', namespace: 'default-key' } : undefined);
      b.onLoad({ filter: /.*/, namespace: 'default-key' }, () => ({
        contents: 'export const getDefaultPublicKeyForEncryption = async () => globalThis.__defaultKey;',
        loader: 'js',
      }));
    },
  }],
});
const { onBeforeDraftAutoSave } = await import(pathToFileURL(outfile).href);
const stub = globalThis.__pluginHostStub;

const own = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'me@example.test' }], format: 'armored' });
const gone = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'gone@example.test' }], format: 'armored' });

async function encryptTo(text, key) {
  return openpgp.encrypt({
    message: await openpgp.createMessage({ text }),
    encryptionKeys: await openpgp.readKey({ armoredKey: key.publicKey }),
  });
}

async function decryptWith(armored, key) {
  const { data } = await openpgp.decrypt({
    message: await openpgp.readMessage({ armoredMessage: armored }),
    decryptionKeys: await openpgp.readPrivateKey({ armoredKey: key.privateKey }),
  });
  return data;
}

beforeEach(() => {
  stub.settings = { encryptDrafts: true };
  stub.config = {};
  globalThis.__defaultKey = own.publicKey;
});

test('a draft in clear is encrypted to the default key', async () => {
  const saved = await onBeforeDraftAutoSave({ to: [], subject: 's', body: 'hello', htmlBody: '<p>hello</p>' });
  assert.equal(await decryptWith(saved.body, own), 'hello');
  assert.equal(await decryptWith(saved.htmlBody, own), '<p>hello</p>');
});

test('a draft that opened as stored ciphertext is saved as it is, not encrypted twice', async () => {
  const body = await encryptTo('hello', gone);
  const htmlBody = await encryptTo('<p>hello</p>', gone);
  const attachments = [{ blobId: 'b1', name: '0b6c1f8e-2d4a-4c7e-9f3b-5a1d2e3f4a5b', type: 'application/octet-stream', size: 1 }];
  const saved = await onBeforeDraftAutoSave({ to: [], subject: 's', body, htmlBody, attachments });
  assert.equal(saved.body, body);
  assert.equal(saved.htmlBody, htmlBody);
  assert.deepEqual(saved.attachments, attachments);
});

test('text typed next to the stored ciphertext is still encrypted', async () => {
  const body = `my note\n${await encryptTo('hello', gone)}`;
  const saved = await onBeforeDraftAutoSave({ to: [], subject: 's', body });
  assert.notEqual(saved.body, body);
  assert.equal(await decryptWith(saved.body, own), body);
});

test('an attachment added to a draft that is still ciphertext does not keep its name', async () => {
  const body = await encryptTo('hello', gone);
  const saved = await onBeforeDraftAutoSave({
    to: [], subject: 's', body,
    attachments: [{ blobId: 'b2', name: 'salary-2026.xlsx', type: 'application/vnd.ms-excel', size: 1 }],
  });
  assert.notEqual(saved.attachments[0].name, 'salary-2026.xlsx');
  assert.equal(saved.attachments[0].type, 'application/octet-stream');
  const inner = await decryptWith(saved.body, own);
  assert.ok(inner.startsWith(body));
  assert.ok(inner.includes('salary-2026.xlsx'));
});

test('an attachment hidden by an earlier save keeps its name when the draft is saved again', async () => {
  const hidden = { blobId: 'b1', name: '0b6c1f8e-2d4a-4c7e-9f3b-5a1d2e3f4a5b', type: 'application/octet-stream', size: 1 };
  const added = { blobId: 'b2', name: 'notes.txt', type: 'text/plain', size: 1 };
  const saved = await onBeforeDraftAutoSave({ to: [], subject: 's', body: await encryptTo('hello', gone), attachments: [hidden, added] });
  assert.deepEqual(saved.attachments[0], hidden);
  const inner = await decryptWith(saved.body, own);
  assert.ok(!inner.includes(hidden.name));
  assert.ok(inner.includes('notes.txt'));
});
