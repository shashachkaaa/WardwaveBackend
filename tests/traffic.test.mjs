import { PrismaClient } from '@prisma/client';
import { createJiti } from 'jiti';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
const load = createJiti(import.meta.url, {
    alias: Object.fromEntries(
        ['@common/axios', '@common/database/prisma.service', '@modules/users/users.service'].map(
            (name) => [name, import.meta.dirname + '/traffic-stubs.mjs'],
        ),
    ),
});
const { blocked, schema, active, since, transition } = await load.import(
    '../src/modules/traffic/policy.ts',
);
const { subscriptionChanges, banned } = await load.import('../src/modules/traffic/subscription.ts');
const { TrafficService } = await load.import('../src/modules/traffic/traffic.service.ts');

test('network bans, schedules and squad ownership', () => {
    const ban = (value) => schema.parse({ name: 'test', kind: 'ban', value });
    assert.throws(() => ban('0.0.0.0/0'));
    assert.equal(blocked(ban('192.0.2.0/24'), '::ffff:192.0.2.1'), true);
    assert.equal(blocked(ban('2001:db8::/64'), '2001:db8::2'), true);
    assert.equal(blocked(ban('2001:db8::/64'), '2001:db9::2'), false);
    const time = new Date('2026-03-01T22:00:00Z');
    assert.equal(active({ ...ban('192.0.2.1'), start: 21, end: 2 }, time), true);
    assert.equal(since(2, time).toISOString(), '2026-02-28T00:00:00.000Z');
    assert.deepEqual(transition(['b', 'c'], 'a', 'b', false, { added: false }), {
        restore: ['b', 'c', 'a'],
    });
    assert.deepEqual(transition(['c'], 'a', 'b', false, { added: true }), { forget: true });
});

test(
    'native policies on disposable PostgreSQL',
    { skip: !process.env.WARD_TEST_DATABASE_URL },
    async () => {
        const db = new PrismaClient({ datasourceUrl: process.env.WARD_TEST_DATABASE_URL });
        try {
            assert.equal(await db.trafficRule.count(), 0, 'Requires an empty test database');
            const id = randomUUID();
            const node = await db.nodes.create({ data: { name: id, address: id } });
            const squads = await Promise.all(
                ['full', 'fallback', 'other'].map((name) =>
                    db.internalSquads.create({ data: { name: id + name } }),
                ),
            );
            const [source, target, other] = squads.map((s) => s.uuid);
            const user = await db.users.create({
                data: {
                    shortUuid: id,
                    traffic: { create: {} },
                    username: id,
                    expireAt: new Date(Date.now() + 86400000),
                    trojanPassword: id,
                    vlessUuid: id,
                    ssPassword: id,
                    activeInternalSquads: {
                        create: [source, other].map((internalSquadUuid) => ({ internalSquadUuid })),
                    },
                },
            });
            await db.nodesUserUsageHistory.create({
                data: { nodeId: node.id, userId: user.id, totalBytes: 1073741824n },
            });
            const calls = [];
            const service = new TrafficService(
                db,
                {
                    updateUser: async (dto) => {
                        assert.equal(dto.id, Number(user.id));
                        await db.users.update({
                            where: { id: user.id },
                            data: {
                                activeInternalSquads: {
                                    deleteMany: {},
                                    create: dto.activeInternalSquads.map((internalSquadUuid) => ({
                                        internalSquadUuid,
                                    })),
                                },
                            },
                        });
                        return { isOk: true };
                    },
                },
                {
                    setJwt: async () => {},
                    applyTrafficLimits: async (_, limits) => {
                        calls.push(limits);
                        return { isOk: true, response: { filters: 1 } };
                    },
                },
            );
            const add = async (kind, fields) => {
                await service.save({ kind, name: kind, ...fields });
                return (await service.list()).rules.at(-1).id;
            };
            const rid = await add('quota', {
                gib: 1,
                nodes: [node.uuid],
                squad: source,
                fallback: target,
            });
            assert.equal((await service.action(rid, 'preview')).moves, 1);
            assert.equal(await db.trafficMove.count(), 0);
            await service.action(rid, 'enable');
            await service.sync();
            await service.sync();
            assert.equal((await service.list()).rules[0].moved, 1);
            const current = async () =>
                new Set(
                    (await db.internalSquadMembers.findMany({ where: { userId: user.id } })).map(
                        (s) => s.internalSquadUuid,
                    ),
                );
            assert.deepEqual(await current(), new Set([other, target]));
            await service.action(rid, 'disable');
            assert.deepEqual(await current(), new Set([other, source]));
            for (const fields of [{ down: 500 }, { down: 1000, username: id }]) {
                await service.action(
                    await add('speed', { ...fields, nodes: [node.uuid] }),
                    'enable',
                );
            }
            await service.sync();
            assert.deepEqual(calls, [[{ id: String(user.id), down: 1000, up: 0 }]]);
            const bid = await add('ban', { by: 'hwid', value: 'Example1234' });
            await service.action(bid, 'enable');
            assert.equal(await banned(db, '192.0.2.1', 'example1234'), true);
            await service.action(bid, 'disable');
            assert.equal(await banned(db, '192.0.2.1', 'example1234'), false);
            await service.action(
                await add('subscription', { message: 'test', hide: ['internal'], gib: 1 }),
                'enable',
            );
            assert.deepEqual(await subscriptionChanges(db, user), {
                hide: new Set(['internal']),
                message: 'test',
            });
        } finally {
            await db.$disconnect();
        }
    },
);
