import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createTestHarness } from 'wrangler';
import configuration from '../wrangler.json' with { type: 'json' };

const token = randomBytes(32).toString('hex');
const authorization = { authorization: `Bearer ${token}` };
const artifacts = '/v8/artifacts';
const server = createTestHarness({
  workers: [
    { configPath: './wrangler.json', secrets: { TURBO_TOKEN: token } },
    { config: { ...configuration, name: 'unconfigured-cache' }, secrets: { TURBO_TOKEN: '' } },
  ],
});

before(() => server.listen());
after(() => server.close());

test('cache routes require a valid bearer token and fail closed without a configured secret', async () => {
  const statusPath = `${artifacts}/status`;
  assert.equal((await server.fetch(statusPath)).status, 401);
  assert.equal((await server.fetch(statusPath, {
    headers: { authorization: `Bearer ${'z'.repeat(token.length)}` },
  })).status, 401);
  assert.equal((await server.fetch(`${artifacts}/ab`, { method: 'PUT', body: 'untrusted' })).status, 401);

  const status = await server.fetch(statusPath, { headers: authorization });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { status: 'enabled' });
  assert.equal((await server.getWorker('unconfigured-cache').fetch(statusPath, {
    headers: authorization,
  })).status, 503);
});

test('stores bytes and signing metadata in R2 and keeps distinct namespaces', async () => {
  const hash = 'aabb12';
  const artifact = `${artifacts}/${hash}`;
  const namespaced = `${artifact}?slug=build-team`;
  const bytes = new Uint8Array([255, 0, 31, 79]);
  const metadata = {
    'x-artifact-duration': '25',
    'x-artifact-tag': 'Y2FjaGUtc2lnbmF0dXJl',
    'x-artifact-sha': 'abc123',
    'x-artifact-dirty-hash': 'def456',
  };

  assert.equal((await server.fetch(namespaced, { method: 'HEAD', headers: authorization })).status, 404);
  const upload = await server.fetch(namespaced, {
    method: 'PUT',
    headers: { ...authorization, ...metadata, 'content-length': String(bytes.byteLength) },
    body: bytes,
  });
  assert.equal(upload.status, 202, await upload.text());

  const head = await server.fetch(namespaced, { method: 'HEAD', headers: authorization });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(bytes.byteLength));
  assert.equal(await head.text(), '');

  const download = await server.fetch(namespaced, { headers: authorization });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('cache-control'), 'private, no-store');
  for (const [name, value] of Object.entries(metadata)) {
    assert.equal(head.headers.get(name), value);
    assert.equal(download.headers.get(name), value);
  }
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
  assert.equal((await server.fetch(namespaced)).status, 401);
  assert.equal((await server.fetch(`${artifact}?slug=other-team`, { headers: authorization })).status, 404);

  const batch = await server.fetch(`${artifacts}?slug=build-team`, {
    method: 'POST',
    headers: { ...authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ hashes: [hash, 'eeee'] }),
  });
  assert.equal(batch.status, 200);
  assert.deepEqual(await batch.json(), {
    [hash]: { size: 4, taskDurationMs: 25, tag: metadata['x-artifact-tag'], sha: 'abc123', dirtyHash: 'def456' },
    eeee: null,
  });
});

test('answers the Turborepo preflight and rejects malformed artifact requests', async () => {
  const preflight = await server.fetch(`${artifacts}/abc`, {
    method: 'OPTIONS',
    headers: { ...authorization, 'access-control-request-method': 'PUT' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-headers'), 'Authorization');
  assert.equal((await server.fetch(`${artifacts}/events`, {
    method: 'POST',
    headers: authorization,
    body: '[]',
  })).status, 200);
  assert.equal((await server.fetch(`${artifacts}/not-hex`, { headers: authorization })).status, 400);
  assert.equal((await server.fetch(artifacts, {
    method: 'POST',
    headers: authorization,
    body: JSON.stringify({ hashes: ['aabb', 3] }),
  })).status, 400);
});
