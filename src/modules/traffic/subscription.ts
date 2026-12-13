import { PrismaService } from '@common/database/prisma.service';

import { blocked, schema, matches, since } from './policy';
export async function banned(db: PrismaService, ip: string, hwid?: string) {
    const rules = await db.trafficRule.findMany({ where: { enabled: true, kind: 'ban' } });
    return rules.some((row) => blocked(schema.parse(JSON.parse(row.config)), ip, hwid));
}

export async function subscriptionChanges(
    db: PrismaService,
    user: { id: bigint; username: string; tag: string | null; expireAt: Date },
) {
    const rows = await db.trafficRule.findMany({
        where: { kind: 'subscription', enabled: true },
        orderBy: { id: 'asc' },
    });
    const hide = new Set<string>();
    const messages: string[] = [];
    for (const row of rows) {
        const r = schema.parse(JSON.parse(row.config));
        if (
            r.squad &&
            !(await db.internalSquadMembers.findUnique({
                where: {
                    internalSquadUuid_userId: { internalSquadUuid: r.squad, userId: user.id },
                },
            }))
        )
            continue;
        const usage = r.gib
            ? await db.nodesUserUsageHistory.aggregate({
                  where: {
                      userId: user.id,
                      createdAt: { gte: since(r.days) },
                      ...(r.nodes.length ? { node: { uuid: { in: r.nodes } } } : {}),
                  },
                  _sum: { totalBytes: true },
              })
            : null;
        if (!matches(r, user, usage?._sum.totalBytes ?? 0n)) continue;
        for (const tag of r.hide) hide.add(tag);
        if (r.message) messages.push(r.message);
    }
    return { hide, message: messages.join(' · ').slice(0, 512) };
}
