import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import worker, { type Env } from '../index.js';
import { database } from './database.js';

let fixture: ReturnType<typeof database>, env: Env;

beforeEach(() => {
  fixture = database();
  fixture.sqlite
    .prepare('INSERT INTO users(login_id,display_name,role,created_at) VALUES(?,?,?,?)')
    .run('admin@example.com', 'Admin', 'ADMIN', new Date().toISOString());

  env = {
    DB: fixture.db,
    ASSETS: { fetch: async () => new Response('<html></html>') } as unknown as Fetcher,
    DEV_BYPASS_AUTH_EMAIL: 'admin@example.com',
  };
});

afterEach(() => fixture.sqlite.close());

describe('Mobile QR and Suggestions API', () => {
  it('redirects /qr to /mobile/ and counts scans and unique visitors with IP hashing', async () => {
    // First scan from IP 1.2.3.4
    const res1 = await worker.fetch(
      new Request('http://localhost/qr', {
        headers: { 'cf-connecting-ip': '1.2.3.4' },
      }),
      env,
    );
    expect(res1.status).toBe(302);
    expect(res1.headers.get('Location')).toBe('http://localhost/mobile/');

    // Second scan from SAME IP
    const res2 = await worker.fetch(
      new Request('http://localhost/qr', {
        headers: { 'cf-connecting-ip': '1.2.3.4' },
      }),
      env,
    );
    expect(res2.status).toBe(302);

    // Third scan from DIFFERENT IP
    const res3 = await worker.fetch(
      new Request('http://localhost/qr', {
        headers: { 'cf-connecting-ip': '5.6.7.8' },
      }),
      env,
    );
    expect(res3.status).toBe(302);

    // Query stats from database
    const stats = fixture.sqlite
      .prepare('SELECT unique_visitors, total_scans FROM qr_daily_stats')
      .all() as { unique_visitors: number; total_scans: number }[];

    expect(stats).toHaveLength(1);
    expect(stats[0]!.total_scans).toBe(3);
    expect(stats[0]!.unique_visitors).toBe(2);

    // Verify raw IPs are NOT stored anywhere
    const uniques = fixture.sqlite.prepare('SELECT * FROM qr_daily_uniques').all() as {
      scan_date: string;
      ip_hash: string;
    }[];
    expect(uniques).toHaveLength(2);
    for (const row of uniques) {
      expect(row.ip_hash).not.toContain('1.2.3.4');
      expect(row.ip_hash).not.toContain('5.6.7.8');
      expect(row.ip_hash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('handles suggestion submission and validation', async () => {
    // Valid submission
    const res = await worker.fetch(
      new Request('http://localhost/api/suggestions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: 'WRONG_TIME',
          message: 'The 10:00 AM bus to Kandy actually left at 10:30 AM.',
          routeHint: 'Kandy',
        }),
      }),
      env,
    );

    expect(res.status).toBe(201);
    const body = (await res.json()) as { ok: boolean; id: string };
    expect(body.ok).toBe(true);
    expect(typeof body.id).toBe('string');

    // Query suggestions from database
    const rows = fixture.sqlite
      .prepare('SELECT * FROM suggestions WHERE id = ?')
      .all(body.id) as {
      id: string;
      category: string;
      route_hint: string;
      message: string;
      status: string;
    }[];

    expect(rows).toHaveLength(1);
    expect(rows[0]!.category).toBe('WRONG_TIME');
    expect(rows[0]!.route_hint).toBe('Kandy');
    expect(rows[0]!.message).toContain('10:00 AM bus');
    expect(rows[0]!.status).toBe('OPEN');

    // Invalid category
    const invalidCat = await worker.fetch(
      new Request('http://localhost/api/suggestions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: 'NOT_VALID',
          message: 'Some issue message.',
        }),
      }),
      env,
    );
    expect(invalidCat.status).toBe(422);

    // Too short message
    const tooShort = await worker.fetch(
      new Request('http://localhost/api/suggestions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: 'APP_ISSUE',
          message: 'hi',
        }),
      }),
      env,
    );
    expect(tooShort.status).toBe(422);
  });

  it('admin endpoints list suggestions and qr stats', async () => {
    // Seed a suggestion
    await worker.fetch(
      new Request('http://localhost/api/suggestions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: 'MISSING_BUS',
          message: 'No 7:00 AM bus on Sunday.',
        }),
      }),
      env,
    );

    // Request admin suggestions
    const adminRes = await worker.fetch(
      new Request('http://localhost/api/admin/suggestions', {
        headers: {
          Origin: 'http://localhost',
          'X-Requested-With': 'XMLHttpRequest',
        },
      }),
      env,
    );
    expect(adminRes.status).toBe(200);
    const data = (await adminRes.json()) as { ok: boolean; suggestions: { id: string; status: string }[] };
    expect(data.ok).toBe(true);
    expect(data.suggestions.length).toBeGreaterThanOrEqual(1);
    const sugId = data.suggestions[0]!.id;
    expect(data.suggestions[0]!.status).toBe('OPEN');

    // Mark resolved via PATCH
    const patchRes = await worker.fetch(
      new Request(`http://localhost/api/admin/suggestions/${sugId}`, {
        method: 'PATCH',
        headers: {
          Origin: 'http://localhost',
          'X-Requested-With': 'XMLHttpRequest',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status: 'RESOLVED' }),
      }),
      env,
    );
    expect(patchRes.status).toBe(200);
    const patchData = (await patchRes.json()) as { ok: boolean; status: string };
    expect(patchData.ok).toBe(true);
    expect(patchData.status).toBe('RESOLVED');

    // Verify in db
    const updated = fixture.sqlite
      .prepare('SELECT status FROM suggestions WHERE id = ?')
      .get(sugId) as { status: string };
    expect(updated.status).toBe('RESOLVED');

    // Request admin qr stats
    const statsRes = await worker.fetch(
      new Request('http://localhost/api/admin/qr-stats', {
        headers: {
          Origin: 'http://localhost',
          'X-Requested-With': 'XMLHttpRequest',
        },
      }),
      env,
    );
    expect(statsRes.status).toBe(200);
    const statsData = (await statsRes.json()) as { ok: boolean; stats: unknown[] };
    expect(statsData.ok).toBe(true);

    // Trigger TV Reload via POST /api/admin/tv-reload
    const reloadRes = await worker.fetch(
      new Request('http://localhost/api/admin/tv-reload', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost',
          'X-Requested-With': 'XMLHttpRequest',
        },
      }),
      env,
    );
    expect(reloadRes.status).toBe(200);
    const reloadData = (await reloadRes.json()) as { ok: boolean; reloadNonce: string };
    expect(reloadData.ok).toBe(true);
    expect(typeof reloadData.reloadNonce).toBe('string');
    expect(reloadData.reloadNonce.length).toBeGreaterThan(0);

    // Verify GET /tv/version.json returns the bumped reloadNonce
    const versionRes = await worker.fetch(
      new Request('http://localhost/tv/version.json'),
      {
        ...env,
        ASSETS: {
          fetch: async () =>
            new Response(JSON.stringify({ buildId: 'test-build-123' }), {
              headers: { 'Content-Type': 'application/json' },
            }),
        } as unknown as Fetcher,
      },
    );
    expect(versionRes.status).toBe(200);
    expect(versionRes.headers.get('Cache-Control')).toContain('no-cache');
    const versionData = (await versionRes.json()) as {
      buildId: string;
      reloadNonce: string;
      forceReloadToken: string;
    };
    expect(versionData.buildId).toBe('test-build-123');
    expect(versionData.reloadNonce).toBe(reloadData.reloadNonce);
    expect(versionData.forceReloadToken).toBe(reloadData.reloadNonce);
  });

  it('supports device_token filtering on GET /api/suggestions/mine and admin read, reply, delete moderation', async () => {
    const tokenA = '11111111-1111-4111-8111-111111111111';
    const tokenB = '22222222-2222-4222-8222-222222222222';

    const subARes = await worker.fetch(
      new Request('http://localhost/api/suggestions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: 'WRONG_TIME',
          routeHint: 'Kandy',
          message: 'Kandy 2:00 PM bus departed at 2:15 PM.',
          device_token: tokenA,
        }),
      }),
      env,
    );
    expect(subARes.status).toBe(201);
    const subA = (await subARes.json()) as { ok: boolean; id: string };

    const subBRes = await worker.fetch(
      new Request('http://localhost/api/suggestions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          category: 'OTHER',
          message: 'Other device feedback should stay isolated.',
          device_token: tokenB,
        }),
      }),
      env,
    );
    expect(subBRes.status).toBe(201);
    const subB = (await subBRes.json()) as { ok: boolean; id: string };

    // Device A sees only its own feedback with safe public fields
    const mineBeforeRes = await worker.fetch(
      new Request(`http://localhost/api/suggestions/mine?device_token=${encodeURIComponent(tokenA)}`),
      env,
    );
    expect(mineBeforeRes.status).toBe(200);
    const mineBefore = (await mineBeforeRes.json()) as {
      ok: boolean;
      suggestions: Array<Record<string, unknown>>;
    };
    expect(mineBefore.ok).toBe(true);
    expect(mineBefore.suggestions).toHaveLength(1);
    expect(mineBefore.suggestions[0]!['id']).toBe(subA.id);
    expect(mineBefore.suggestions[0]!['is_read']).toBe(0);
    expect(mineBefore.suggestions[0]!['admin_reply']).toBeNull();
    expect(mineBefore.suggestions[0]!['device_token']).toBeUndefined();

    // Admin marks Device A's feedback as read
    const readRes = await worker.fetch(
      new Request(`http://localhost/api/admin/suggestions/${subA.id}/read`, {
        method: 'PATCH',
        headers: {
          Origin: 'http://localhost',
          'X-Requested-With': 'XMLHttpRequest',
        },
      }),
      env,
    );
    expect(readRes.status).toBe(200);
    const readData = (await readRes.json()) as { ok: boolean; is_read: number };
    expect(readData.ok).toBe(true);
    expect(readData.is_read).toBe(1);

    // Empty reply is rejected with 422
    const emptyReplyRes = await worker.fetch(
      new Request(`http://localhost/api/admin/suggestions/${subA.id}/reply`, {
        method: 'PATCH',
        headers: {
          Origin: 'http://localhost',
          'X-Requested-With': 'XMLHttpRequest',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ admin_reply: '   ' }),
      }),
      env,
    );
    expect(emptyReplyRes.status).toBe(422);

    // Valid reply saves admin_reply, sets is_read=1 and replied_at
    const replyRes = await worker.fetch(
      new Request(`http://localhost/api/admin/suggestions/${subA.id}/reply`, {
        method: 'PATCH',
        headers: {
          Origin: 'http://localhost',
          'X-Requested-With': 'XMLHttpRequest',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ admin_reply: 'Updated to 2:15 PM. Thank you!' }),
      }),
      env,
    );
    expect(replyRes.status).toBe(200);
    const replyData = (await replyRes.json()) as {
      ok: boolean;
      is_read: number;
      admin_reply: string;
      replied_at: string;
    };
    expect(replyData.ok).toBe(true);
    expect(replyData.is_read).toBe(1);
    expect(replyData.admin_reply).toBe('Updated to 2:15 PM. Thank you!');
    expect(typeof replyData.replied_at).toBe('string');

    // Device A sees the reply and Seen status
    const mineAfterRes = await worker.fetch(
      new Request(`http://localhost/api/suggestions/mine?device_token=${encodeURIComponent(tokenA)}`),
      env,
    );
    expect(mineAfterRes.status).toBe(200);
    const mineAfter = (await mineAfterRes.json()) as {
      ok: boolean;
      suggestions: Array<{
        id: string;
        is_read: number;
        admin_reply: string | null;
        replied_at: string | null;
      }>;
    };
    expect(mineAfter.suggestions).toHaveLength(1);
    expect(mineAfter.suggestions[0]!.is_read).toBe(1);
    expect(mineAfter.suggestions[0]!.admin_reply).toBe('Updated to 2:15 PM. Thank you!');
    expect(mineAfter.suggestions[0]!.replied_at).toBeTruthy();

    // Admin deletes Device B's feedback
    const delRes = await worker.fetch(
      new Request(`http://localhost/api/admin/suggestions/${subB.id}`, {
        method: 'DELETE',
        headers: {
          Origin: 'http://localhost',
          'X-Requested-With': 'XMLHttpRequest',
        },
      }),
      env,
    );
    expect(delRes.status).toBe(200);
    const delData = (await delRes.json()) as { ok: boolean; deleted: boolean };
    expect(delData.ok).toBe(true);
    expect(delData.deleted).toBe(true);

    // Deleting again returns 404
    const delAgainRes = await worker.fetch(
      new Request(`http://localhost/api/admin/suggestions/${subB.id}`, {
        method: 'DELETE',
        headers: {
          Origin: 'http://localhost',
          'X-Requested-With': 'XMLHttpRequest',
        },
      }),
      env,
    );
    expect(delAgainRes.status).toBe(404);

    // Audit log recorded read, reply, and delete actions
    const logs = fixture.sqlite
      .prepare('SELECT action, detail FROM audit_log ORDER BY id ASC')
      .all() as { action: string; detail: string }[];
    expect(logs.map((l) => l.action)).toEqual([
      'SUGGESTION_READ',
      'SUGGESTION_REPLY',
      'SUGGESTION_DELETE',
    ]);
  });
});

