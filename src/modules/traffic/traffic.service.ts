import { TrafficRule } from '@prisma/client';

import {
    BadRequestException,
    ConflictException,
    Injectable,
    Logger,
    OnApplicationBootstrap,
    OnApplicationShutdown,
} from '@nestjs/common';

import { AxiosService } from '@common/axios';
import { PrismaService } from '@common/database/prisma.service';

import { UsersService } from '@modules/users/users.service';

import { matches, Policy, schema, since, transition } from './policy';

type Limits = Map<string, { id: string; down: number; up: number }>;
const parse = (row: TrafficRule): Policy => schema.parse(JSON.parse(row.config));

@Injectable()
export class TrafficService implements OnApplicationBootstrap, OnApplicationShutdown {
    private timer?: NodeJS.Timeout;
    private jwt = false;
    private readonly lastStatus = new Map<string, string>();
    private log = new Logger(TrafficService.name);
    private busy = false;
    constructor(
        private db: PrismaService,
        private users: UsersService,
        private client: AxiosService,
    ) {}

    onApplicationBootstrap() {
        this.timer = setInterval(() => void this.tick(), 60000);
    }
    onApplicationShutdown() {
        clearInterval(this.timer);
    }
    private async event(message: string) {
        await this.db.trafficEvent.create({ data: { message } });
    }
    private async locked<T>(fn: () => Promise<T>) {
        return this.db.$transaction(
            async (tx) => {
                const [row] = await tx.$queryRaw<
                    { ok: boolean }[]
                >`SELECT pg_try_advisory_xact_lock(876140028) AS ok`;
                if (!row.ok) throw new ConflictException('Выполняется расчёт правил');
                return fn();
            },
            { timeout: 240000 },
        );
    }

    async list() {
        const [rules, nodes, squads, events, moved] = await Promise.all([
            this.db.trafficRule.findMany({ orderBy: { id: 'asc' } }),
            this.db.nodes.findMany({
                select: {
                    uuid: true,
                    name: true,
                    isConnected: true,
                    isDisabled: true,
                    countryCode: true,
                },
                orderBy: { name: 'asc' },
            }),
            this.db.internalSquads.findMany({
                select: { uuid: true, name: true },
                orderBy: { name: 'asc' },
            }),
            this.db.trafficEvent.findMany({ orderBy: { id: 'desc' }, take: 60 }),
            this.db.trafficMove.groupBy({ by: ['ruleId'], _count: true }),
        ]);
        return {
            rules: rules.map((row) => ({
                ...parse(row),
                id: row.id,
                enabled: row.enabled,
                moved: moved.find((m) => m.ruleId === row.id)?._count ?? 0,
            })),
            nodes,
            squads,
            events,
        };
    }

    async save(input: unknown, id?: number) {
        const result = schema.safeParse(input);
        if (!result.success) throw new BadRequestException(result.error.issues[0].message);
        const rule = result.data;
        return this.locked(async () => {
            const squads = [rule.squad, rule.fallback].filter((s): s is string => !!s);
            if (
                (await this.db.internalSquads.count({ where: { uuid: { in: squads } } })) !==
                    squads.length ||
                (await this.db.nodes.count({ where: { uuid: { in: rule.nodes } } })) !==
                    rule.nodes.length
            )
                throw new BadRequestException('Проверьте ноды и сквады');
            const data = { kind: rule.kind, config: JSON.stringify(rule) };
            if (id !== undefined) {
                const prev = await this.db.trafficRule.findUniqueOrThrow({ where: { id } });
                if (prev.enabled || (await this.db.trafficMove.count({ where: { ruleId: id } })))
                    throw new ConflictException('Отключите правило перед изменением');
                await this.db.trafficRule.update({ where: { id }, data });
            } else await this.db.trafficRule.create({ data });
            await this.event('Сохранено: ' + rule.name);
            return true;
        });
    }

    async action(id: number, action: string) {
        return this.locked(async () => {
            const row = await this.db.trafficRule.findUniqueOrThrow({ where: { id } });
            const r = parse(row);
            if (action === 'preview') return this.evaluate(row, true, false);
            if (action === 'delete') {
                if (row.enabled || (await this.db.trafficMove.count({ where: { ruleId: id } })))
                    throw new ConflictException('Сначала отключите правило');
                await this.db.trafficRule.delete({ where: { id } });
            } else if (action === 'enable' || action === 'disable') {
                const enabled = action === 'enable';
                if (enabled && (r.kind === 'quota' || r.kind === 'automation')) {
                    const others = await this.db.trafficRule.findMany({
                        where: {
                            enabled: true,
                            kind: { in: ['quota', 'automation'] },
                            id: { not: id },
                        },
                    });
                    if (
                        others.some((other) => {
                            const p = parse(other);
                            return [p.squad, p.fallback].some(
                                (s) => s === r.squad || s === r.fallback,
                            );
                        })
                    )
                        throw new ConflictException('Пересечение сквадов активных правил');
                }
                if (
                    !enabled &&
                    (r.kind === 'quota' || r.kind === 'automation') &&
                    (await this.db.trafficMove.count({ where: { ruleId: id } }))
                )
                    await this.evaluate(row, false, true);
                await this.db.trafficRule.update({ where: { id }, data: { enabled } });
            } else throw new BadRequestException();
            await this.event(
                (
                    { enable: 'Включено', disable: 'Отключено', delete: 'Удалено' } as Record<
                        string,
                        string
                    >
                )[action] +
                    ': ' +
                    r.name,
            );
            return true;
        });
    }

    private async evaluate(
        row: TrafficRule,
        dry: boolean,
        restore: boolean,
        plans?: Map<string, Limits>,
    ) {
        const r = parse(row);
        const summary = { matched: 0, moves: 0, returns: 0, examples: [] as string[] };
        if (r.kind === 'status' || r.kind === 'ban') return summary;
        const changes = r.kind === 'quota' || r.kind === 'automation';
        const moves = changes
            ? await this.db.trafficMove.findMany({ where: { ruleId: row.id } })
            : [];
        const previous = new Map(moves.map((m) => [m.userId, m]));
        const now = new Date();
        const usage =
            (r.gib || (dry && r.kind === 'quota')) && !restore
                ? await this.db.nodesUserUsageHistory.groupBy({
                      by: ['userId'],
                      where: {
                          createdAt: { gte: since(r.days, now) },
                          ...(r.nodes.length ? { node: { uuid: { in: r.nodes } } } : {}),
                      },
                      _sum: { totalBytes: true },
                  })
                : [];
        const totals = new Map(usage.map((u) => [u.userId, u._sum.totalBytes ?? 0n]));
        if (
            changes &&
            (await this.db.internalSquads.count({
                where: { uuid: { in: [r.squad!, r.fallback!] } },
            })) !== 2
        )
            throw new Error('Сквад удалён');
        let cursor = 0n;
        for (;;) {
            const batch = await this.db.users.findMany({
                where: {
                    id: { gt: cursor },
                    ...(changes
                        ? {
                              OR: [
                                  {
                                      activeInternalSquads: {
                                          some: { internalSquadUuid: r.squad },
                                      },
                                  },
                                  { id: { in: [...previous.keys()] } },
                              ],
                          }
                        : { username: r.username || undefined, tag: r.tag || undefined }),
                },
                select: {
                    id: true,
                    username: true,
                    tag: true,
                    expireAt: true,
                    activeInternalSquads: { select: { internalSquadUuid: true } },
                },
                orderBy: { id: 'asc' },
                take: 500,
            });
            if (!batch.length) break;
            for (const u of batch) {
                cursor = u.id;
                const squads = u.activeInternalSquads.map((s) => s.internalSquadUuid);
                const move = previous.get(u.id);
                previous.delete(u.id);
                const bytes = totals.get(u.id) ?? 0n;
                const hit =
                    !restore &&
                    matches(r, u, bytes, now) &&
                    (!r.squad || squads.includes(r.squad) || !!move);
                if (hit) {
                    summary.matched++;
                    if (summary.examples.length < 10)
                        summary.examples.push(
                            u.username + ' · ' + (Number(bytes) / 1073741824).toFixed(2) + ' ГиБ',
                        );
                    if (r.kind === 'speed' && plans)
                        for (const uuid of r.nodes) {
                            const limits = plans.get(uuid)!;
                            const id = String(u.id);
                            if (!limits.has(id)) limits.set(id, { id, down: r.down, up: r.up });
                        }
                }
                if (!changes) continue;
                const change = transition(squads, r.squad!, r.fallback!, hit, move);
                if (change.replace) summary.moves++;
                if (change.restore) summary.returns++;
                if (dry) continue;
                const where = { ruleId_userId: { ruleId: row.id, userId: u.id } };
                const next = change.replace ?? change.restore;
                if (next) {
                    const current = await this.db.internalSquadMembers.findMany({
                        where: { userId: u.id },
                    });
                    if (
                        current.length !== squads.length ||
                        current.some((s) => !squads.includes(s.internalSquadUuid))
                    ) {
                        throw new ConflictException('Сквады изменились во время расчёта');
                    }
                    if (!Number.isSafeInteger(Number(u.id))) throw new Error('ID вне диапазона');
                    if (change.replace)
                        await this.db.trafficMove.create({
                            data: { ...where.ruleId_userId, added: change.added! },
                        });
                    const updated = await this.users.updateUser({
                        id: Number(u.id),
                        activeInternalSquads: next,
                    });
                    if (!updated.isOk) {
                        if (change.replace) await this.db.trafficMove.delete({ where });
                        throw new Error('Ошибка изменения сквадов ' + u.username);
                    }
                    await this.event(
                        r.name +
                            ' · ' +
                            u.username +
                            (change.replace ? ' → запасной сквад' : ' → возврат'),
                    );
                }
                if (change.restore || change.forget) await this.db.trafficMove.delete({ where });
            }
            if (batch.length < 500) break;
        }
        if (!dry && previous.size)
            await this.db.trafficMove.deleteMany({
                where: { ruleId: row.id, userId: { in: [...previous.keys()] } },
            });
        return summary;
    }

    private async run() {
        const rules = await this.db.trafficRule.findMany({
            where: { enabled: true, kind: { in: ['speed', 'quota', 'automation'] } },
            orderBy: { id: 'asc' },
        });
        const plans = new Map<string, Limits>();
        let errors = 0;
        rules.sort((a, b) => Number(!!parse(b).username) - Number(!!parse(a).username));
        for (const row of rules) {
            const r = parse(row);
            if (r.kind === 'speed')
                for (const uuid of r.nodes) if (!plans.has(uuid)) plans.set(uuid, new Map());
            try {
                await this.evaluate(row, false, false, plans);
            } catch (e) {
                errors++;
                this.log.error(e);
                await this.event('Ошибка расчёта: ' + r.name);
            }
        }
        if (plans.size) {
            if (!this.jwt) {
                await this.client.setJwt();
                this.jwt = true;
            }
            const nodes = await this.db.nodes.findMany({
                where: { uuid: { in: [...plans.keys()] }, isDisabled: false },
            });
            const send = async (node: (typeof nodes)[number]) => {
                let status = 'Ошибка шейпинга: ' + node.name;
                try {
                    const result = await this.client.applyTrafficLimits(node, [
                        ...plans.get(node.uuid)!.values(),
                    ]);
                    if (!result.isOk || !Number.isInteger(result.response?.filters))
                        throw new Error('Node rejected traffic limits');
                    status = node.name + ' · фильтров скорости: ' + result.response.filters;
                } catch {
                    errors++;
                    this.jwt = false;
                }
                if (this.lastStatus.get(node.uuid) !== status) {
                    await this.event(status);
                    this.lastStatus.set(node.uuid, status);
                }
            };
            for (let i = 0; i < nodes.length; i += 8)
                await Promise.all(nodes.slice(i, i + 8).map(send));
        }
        for (const uuid of this.lastStatus.keys())
            if (!plans.has(uuid)) this.lastStatus.delete(uuid);
        await this.db.trafficEvent.deleteMany({
            where: { createdAt: { lt: new Date(Date.now() - 14 * 86400000) } },
        });
        return { errors };
    }
    async sync() {
        return this.locked(() => this.run());
    }
    private async tick() {
        if (this.busy) return;
        this.busy = true;
        try {
            await this.sync();
        } catch (e) {
            if (!(e instanceof ConflictException)) this.log.error(e);
        } finally {
            this.busy = false;
        }
    }
}
