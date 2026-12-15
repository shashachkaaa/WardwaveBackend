import { PrismaClient } from '@prisma/client';
import { createJiti } from 'jiti';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
const load = createJiti(import.meta.url, {
    tsconfigPaths: true,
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
const { QuotaTemplates } = await load.import('../src/modules/traffic/quota-templates.ts');
const { TemplateEngine } = await load.import(
    '../src/common/utils/templates/replace-templates-values.ts',
);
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
            const quotas = new QuotaTemplates(db, user);
            await quotas.prepare(['{{QUOTA_LEFT_GB}}']);
            assert.equal(quotas.value('left'), '0');
            assert.equal(quotas.value('total', String(rid)), '1');
            assert.equal(quotas.value('used'), '1');
            await service.action(rid, 'disable');
            const disabled = new QuotaTemplates(db, user);
            await disabled.prepare(['{{QUOTA_LEFT_GB}}']);
            assert.equal(disabled.value('left'), '-');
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

test('quota variables use a request-local snapshot for every template and respect filters', async () => {
    const source = randomUUID();
    const fallback = randomUUID();
    const node = randomUUID();
    const rule = (id, fields) => ({
        id,
        config: JSON.stringify({
            name: 'quota',
            kind: 'quota',
            squad: source,
            fallback,
            gib: 10,
            nodes: [node],
            days: 2,
            ...fields,
        }),
    });
    let calls = 0;
    const db = {
        trafficRule: {
            findMany: async ({ where }) => {
                assert.deepEqual(where, { enabled: true, kind: 'quota' });
                return [
                    rule(1, {}),
                    rule(2, { gib: 5 }),
                    rule(3, { tag: 'other' }),
                    rule(4, { exempt: ['alice'] }),
                    rule(5, { squad: randomUUID() }),
                    rule(6, { start: 14, end: 18 }),
                ];
            },
        },
        internalSquadMembers: { findMany: async () => [{ internalSquadUuid: source }] },
        trafficMove: { findMany: async () => [] },
        nodesUserUsageHistory: {
            aggregate: async ({ where }) => {
                calls++;
                assert.equal(where.userId, 42n);
                assert.deepEqual(where.node.uuid.in, [node]);
                assert.equal(where.createdAt.gte.toISOString(), '2026-03-01T00:00:00.000Z');
                return { _sum: { totalBytes: 1342177280n } };
            },
        },
    };
    const user = { id: 42n, username: 'alice', tag: null, expireAt: new Date() };
    const q = new QuotaTemplates(db, user, new Date('2026-03-02T10:00:00Z'));
    const str = '{{USERNAME}} {{QUOTA_LEFT_GB}} / {{QUOTA_TOTAL_GB}} ГиБ · {{QUOTA_USED_GB}}';
    await q.prepare(['{{USERNAME}}']);
    assert.equal(calls, 0);
    await Promise.all([q.prepare([str]), q.prepare([str])]);
    assert.equal(calls, 1);
    const render = (text) => TemplateEngine.formatWithUser(text, user, {}, 'example.org', q);
    assert.equal(render(str), 'alice 3.75 / 5 ГиБ · 1.25');
    assert.equal(render('{{QUOTA_LEFT_GB:id=1}}'), '8.75');
    assert.equal(
        render('rwEncodeBase64:' + str),
        'base64:' + Buffer.from(render(str)).toString('base64'),
    );
    for (const id of [3, 4, 5, 6, 999, 'abc'])
        assert.equal(render('{{QUOTA_LEFT_GB:id=' + id + '}}'), '-');
    assert.equal(
        TemplateEngine.formatWithUser(str, user, {}, 'example.org'),
        'alice - / - ГиБ · -',
    );
});

test('host remark and encoded description resolve per subscription without changing cached fields', async () => {
    const { ResolveProxyConfigService } = await load.import(
        '../src/modules/subscription-template/resolve-proxy/resolve-proxy-config.service.ts',
    );
    const service = new ResolveProxyConfigService({ getOrThrow: () => 'example.org' });
    const host = {
        address: 'example.org',
        port: 443,
        remark: 'Test {{QUOTA_LEFT_GB}}',
        serverDescription: '{{QUOTA_USED_GB:id=8}} ГиБ',
        rawInbound: {
            protocol: 'trojan',
            tag: 'test',
            settings: {},
            streamSettings: { network: 'tcp', security: 'none' },
        },
        inboundTag: 'test',
        tags: [],
        includeInSrrRules: [],
    };
    const quotas = {
        prepare: async (texts) => assert.ok(texts.includes(host.serverDescription)),
        value: (metric, id) => (metric === 'left' ? '3' : id === '8' ? '7' : '-'),
    };
    const [config] = await service.resolveProxyConfig({
        user: { status: 'ACTIVE' },
        hosts: [host],
        subscriptionSettings: {},
        quotas,
    });
    assert.equal(config.finalRemark, 'Test 3');
    assert.equal(
        Buffer.from(config.clientOverrides.serverDescription, 'base64').toString(),
        '7 ГиБ',
    );
    assert.equal(host.serverDescription, '{{QUOTA_USED_GB:id=8}} ГиБ');
});
