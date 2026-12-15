import type { PrismaService } from '@common/database/prisma.service';

import { appliesToUser, schema, since } from './policy';

const GIB = 1073741824n;
type User = { id: bigint; username: string; tag: string | null; expireAt: Date };
type Balance = { left: bigint; used: bigint; total: bigint };

// One instance per subscription response. Never cache balances on a user or shared host.
export class QuotaTemplates {
    private readonly balances = new Map<string, Balance>();
    private closest?: Balance;
    private pending?: Promise<void>;

    constructor(
        private readonly db: PrismaService,
        private readonly user: User,
        private readonly now = new Date(),
    ) {}

    async prepare(texts: (string | null | undefined)[]) {
        if (texts.some((text) => text?.includes('{{QUOTA_'))) {
            this.pending ??= this.load();
            await this.pending;
        }
    }

    value(metric: keyof Balance, id?: string): string {
        const balance = id === undefined ? this.closest : this.balances.get(id.trim());
        if (!balance) return '-';
        const bytes = balance[metric];
        // Floor remaining traffic so we never advertise more than is available.
        const hundredths = (bytes * 100n + (metric === 'left' ? 0n : GIB / 2n)) / GIB;
        return String(Number(hundredths) / 100);
    }

    private async load() {
        const { db, user, now } = this;
        const rows = await db.trafficRule.findMany({
            where: { enabled: true, kind: 'quota' },
            orderBy: { id: 'asc' },
        });
        if (!rows.length) return;
        const [memberships, moves] = await Promise.all([
            db.internalSquadMembers.findMany({
                where: { userId: user.id },
                select: { internalSquadUuid: true },
            }),
            db.trafficMove.findMany({
                where: { userId: user.id },
                select: { ruleId: true },
            }),
        ]);
        const squads = new Set(memberships.map((m) => m.internalSquadUuid));
        const moved = new Set(moves.map((m) => m.ruleId));
        const usage = new Map<string, bigint>();
        for (const row of rows) {
            const r = schema.parse(JSON.parse(row.config));
            if (!squads.has(r.squad!) && !(moved.has(row.id) && squads.has(r.fallback!))) continue;
            const total = BigInt(Math.ceil(r.gib * Number(GIB)));
            // Check the same schedule, expiry and audience even before reaching the threshold.
            if (!appliesToUser(r, user, now)) continue;
            const key = JSON.stringify([r.days, [...r.nodes].sort()]);
            let used = usage.get(key);
            if (used === undefined) {
                const result = await db.nodesUserUsageHistory.aggregate({
                    where: {
                        userId: user.id,
                        createdAt: { gte: since(r.days, now) },
                        ...(r.nodes.length ? { node: { uuid: { in: r.nodes } } } : {}),
                    },
                    _sum: { totalBytes: true },
                });
                used = result._sum.totalBytes ?? 0n;
                usage.set(key, used);
            }
            const balance = { used, total, left: total > used ? total - used : 0n };
            this.balances.set(String(row.id), balance);
            if (!this.closest || balance.left < this.closest.left) this.closest = balance;
        }
    }
}
