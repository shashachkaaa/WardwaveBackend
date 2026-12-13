import { createJiti } from 'jiti';
import assert from 'node:assert/strict';
import test from 'node:test';
const { deckOrigin, deckOverview } = await createJiti(import.meta.url).import(
    '../../src/common/utils/remnadeck.ts',
);

test('admin summary is opt-in, filters secrets and fails closed', async (t) => {
    const key = 'x'.repeat(64);
    process.env.WARDDECK_KEY = key;
    process.env.WARDDECK_DOMAIN = 'example.org; frame-src *';
    assert.equal(deckOrigin(), null);
    assert.equal(await deckOverview(), null);
    process.env.WARDDECK_DOMAIN = 'deck.example.org';
    const counts = { quotas: 1, moved: 2, speed: 3, limits: 4, bans: 5, automations: 6 };
    const request = t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, 'http://warddeck:8090/api/wardwave/summary');
        assert.equal(options.headers['X-Wardwave-Key'], key);
        assert.equal(options.redirect, 'error');
        return Response.json({ ...counts, ready: true, token: key });
    });
    assert.deepEqual(await deckOverview(), {
        origin: 'https://deck.example.org',
        counts,
        ready: true,
        shaping: false,
    });
    request.mock.mockImplementation(async () => Response.json({ ...counts, bans: -1 }));
    assert.equal((await deckOverview()).counts, null);
    request.mock.mockImplementation(async () => {
        throw new Error('offline');
    });
    assert.equal((await deckOverview()).counts, null);
});
