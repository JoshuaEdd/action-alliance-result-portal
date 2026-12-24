import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import 'express-async-errors';
import express from 'express';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import router from '../src/routes/admin.js';
import { pool } from '../src/config/db.js';

test('admin photo API preserves protected storage retrieval', async (t) => {
  const originalQuery = pool.query;
  const originalSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-only-ephemeral-signing-key';
  t.after(() => {
    pool.query = originalQuery;
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });
  const directory = await mkdtemp(path.join(os.tmpdir(), 'admin-photo-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.from('stored image bytes');
  const legacyPath = path.join(directory, 'legacy.png');
  await writeFile(legacyPath, bytes);
  let storedPhoto;
  let detailRow;
  const queries = [];
  pool.query = async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes('FROM polling_units pu')) return { rows: detailRow ? [detailRow] : [] };
    if (sql.includes('FROM submission_photos')) return { rows: storedPhoto ? [storedPhoto] : [] };
    return { rows: [] };
  };
  const app = express();
  app.use('/api/admin', router);
  app.use((error, req, res, next) => res.status(500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/admin/photos/photo-1`;
  const headers = (role) => ({ Authorization: `Bearer ${jwt.sign({ id: 'test-admin', role }, process.env.JWT_SECRET)}` });

  await t.test('rejects anonymous and agent requests before querying photos', async () => {
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: headers('agent') })).status, 403);
    assert.equal(queries.length, 0);
  });
  await t.test('all existing admin roles can retrieve database bytes with private caching and audit', async () => {
    storedPhoto = { data: bytes, mime_type: 'image/png' };
    for (const role of ['limited_admin', 'verifying_admin', 'chief_admin']) {
      const response = await fetch(url, { headers: headers(role) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'image/png');
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    }
    assert.ok(queries.some(({ sql, params }) => sql.includes('INSERT INTO audit_log') && params[1] === 'view_photo'));
  });
  await t.test('retrieves legacy file bytes and returns 404 for missing records/files', async () => {
    storedPhoto = { storage_path: legacyPath, mime_type: 'image/png' };
    const response = await fetch(url, { headers: headers('chief_admin') });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    storedPhoto.storage_path = path.join(directory, 'missing.png');
    assert.equal((await fetch(url, { headers: headers('chief_admin') })).status, 404);
    storedPhoto = null;
    assert.equal((await fetch(url, { headers: headers('chief_admin') })).status, 404);
  });

  await t.test('polling-unit detail supplies parent IDs even without a submission', async () => {
    detailRow = { id: null, pu_name: 'Test PU', ward_id: 'ward-1', lga_id: 'lga-1' };
    const response = await fetch(url.replace('/photos/photo-1', '/polling-units/pu-1'), { headers: headers('chief_admin') });
    assert.equal(response.status, 200);
    const detail = await response.json();
    assert.equal(detail.ward_id, 'ward-1');
    assert.equal(detail.lga_id, 'lga-1');
    assert.deepEqual(detail.photos, []);
    const query = queries.find(({ sql }) => sql.includes('FROM polling_units pu'));
    assert.match(query.sql, /w\.id AS ward_id/);
    assert.match(query.sql, /lg\.id AS lga_id/);
    assert.deepEqual(query.params, ['pu-1']);
  });

  await t.test('photo downloads return original bytes when format matches and enforce auth/allowlist', async () => {
    const pngBytes = await sharp({
      create: { width: 2, height: 2, channels: 3, background: { r: 255, g: 0, b: 0 } },
    })
      .png()
      .toBuffer();
    storedPhoto = {
      data: pngBytes,
      mime_type: 'image/png',
      photo_type: 'result_sheet',
      captured_at: '2026-12-21T10:00:00Z',
      reference_number: 'REF-1',
    };
    const base = url.replace('/photos/photo-1', '/photos/dl-png-1/download');

    assert.equal((await fetch(`${base}?format=png`)).status, 401);
    assert.equal((await fetch(`${base}?format=png`, { headers: headers('agent') })).status, 403);

    const same = await fetch(`${base}?format=png`, { headers: headers('chief_admin') });
    assert.equal(same.status, 200);
    assert.equal(same.headers.get('content-type'), 'image/png');
    assert.match(same.headers.get('content-disposition'), /attachment; filename="REF-1-result_sheet-2026-12-21\.png"/);
    assert.deepEqual(Buffer.from(await same.arrayBuffer()), pngBytes);

    const converted = await fetch(`${base}?format=jpeg`, { headers: headers('limited_admin') });
    assert.equal(converted.status, 200);
    assert.equal(converted.headers.get('content-type'), 'image/jpeg');
    assert.match(converted.headers.get('content-disposition'), /\.jpg"$/);
    const jpg = Buffer.from(await converted.arrayBuffer());
    assert.equal(jpg[0], 0xff);
    assert.equal(jpg[1], 0xd8);
    assert.ok(queries.some(({ sql, params }) => sql.includes('INSERT INTO audit_log') && params[1] === 'download_photo'));

    const bad = await fetch(`${base}?format=gif`, { headers: headers('chief_admin') });
    assert.equal(bad.status, 400);

    // Stored JPEG: JPEG download returns the original bytes unchanged;
    // PNG download converts to real PNG. Every photo type keeps its name.
    const jpgBytes = await sharp({
      create: { width: 3, height: 2, channels: 3, background: { r: 10, g: 120, b: 200 } },
    })
      .jpeg({ quality: 90 })
      .toBuffer();
    for (const photoType of ['agent_tag', 'result_sheet', 'agent_passport']) {
      storedPhoto = {
        data: jpgBytes,
        mime_type: 'image/jpeg',
        photo_type: photoType,
        captured_at: '2026-12-21T10:00:00Z',
        reference_number: 'REF-1',
      };
      const jpegResp = await fetch(
        url.replace('/photos/photo-1', `/photos/dl-${photoType}-jpeg/download`) + '?format=jpeg',
        { headers: headers('chief_admin') }
      );
      assert.equal(jpegResp.status, 200);
      assert.equal(jpegResp.headers.get('content-type'), 'image/jpeg');
      assert.match(
        jpegResp.headers.get('content-disposition'),
        new RegExp(`filename="REF-1-${photoType}-2026-12-21\\.jpg"`)
      );
      assert.deepEqual(Buffer.from(await jpegResp.arrayBuffer()), jpgBytes);

      const pngResp = await fetch(
        url.replace('/photos/photo-1', `/photos/dl-${photoType}-png/download`) + '?format=png',
        { headers: headers('chief_admin') }
      );
      assert.equal(pngResp.status, 200);
      assert.equal(pngResp.headers.get('content-type'), 'image/png');
      assert.match(pngResp.headers.get('content-disposition'), /\.png"$/);
      const convertedBytes = Buffer.from(await pngResp.arrayBuffer());
      assert.deepEqual([...convertedBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    }
  });

  await t.test('correction evidence downloads use the correction photo table and filename', async () => {
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      'base64'
    );
    const originalQueryImpl = pool.query;
    pool.query = async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('FROM correction_photos')) {
        return { rows: [{ data: pngBytes, mime_type: 'image/png', captured_at: '2026-12-20T09:00:00Z', reference_number: 'REF-2' }] };
      }
      return { rows: [] };
    };
    try {
      const response = await fetch(
        url.replace('/photos/photo-1', '/correction-photos/cp-1/download') + '?format=png',
        { headers: headers('verifying_admin') }
      );
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-disposition'), /REF-2-correction-evidence-2026-12-20\.png/);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), pngBytes);
      assert.ok(queries.some(({ sql, params }) => sql.includes('INSERT INTO audit_log') && params[1] === 'download_correction_evidence'));
    } finally {
      pool.query = originalQueryImpl;
    }
  });

  await t.test('retired invite endpoints return 404 for every admin role without database writes', async () => {
    const start = queries.length;
    for (const role of ['limited_admin', 'verifying_admin', 'chief_admin']) {
      for (const [method, route] of [['POST', '/invite-codes'], ['POST', '/invite-codes/bulk'], ['GET', '/invite-codes'], ['DELETE', '/invite-codes/old-code']]) {
        const response = await fetch(url.replace('/photos/photo-1', route), { method, headers: headers(role) });
        assert.equal(response.status, 404, `${role}: ${method} ${route}`);
      }
    }
    assert.equal(queries.length, start);
  });
});
