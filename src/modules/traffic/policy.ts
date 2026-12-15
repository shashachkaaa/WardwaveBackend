import { BlockList, isIP } from 'node:net';
import { z } from 'zod';

function subnet(value: string) {
    const [address, bits, ...rest] = value.split('/');
    const version = isIP(address);
    const prefix = bits === undefined ? (version === 4 ? 32 : 128) : Number(bits);
    if (
        !version ||
        rest.length ||
        address.includes('%') ||
        !Number.isInteger(prefix) ||
        prefix < (version === 4 ? 16 : 32) ||
        prefix > (version === 4 ? 32 : 128)
    )
        return null;
    return { address, prefix, version };
}
const rate = z.number().int().min(0).max(10000000).default(0);
export const schema = z
    .object({
        name: z.string().trim().min(1).max(80),
        kind: z.enum(['quota', 'speed', 'ban', 'subscription', 'automation', 'status']),
        nodes: z.array(z.uuid()).max(250).default([]),
        username: z.string().trim().max(100).default(''),
        tag: z.string().trim().max(100).default(''),
        exempt: z.array(z.string().max(100)).max(500).default([]),
        squad: z.uuid().optional(),
        fallback: z.uuid().optional(),
        gib: z.number().min(0).max(8000000).default(0),
        days: z.number().int().min(0).max(366).default(0),
        expires: z.number().int().min(0).max(3650).nullable().default(null),
        start: z.number().int().min(0).max(23).default(0),
        end: z.number().int().min(0).max(24).default(24),
        until: z.iso.datetime().optional(),
        down: rate,
        up: rate,
        by: z.enum(['ip', 'hwid']).default('ip'),
        value: z.string().trim().max(200).default(''),
        message: z.string().trim().max(300).default(''),
        hide: z.array(z.string().min(1).max(64)).max(100).default([]),
    })
    .superRefine((r, c) => {
        const check = (bad: unknown, message: string) => {
            if (bad) c.addIssue({ code: 'custom', message });
        };
        if (r.kind === 'quota' || r.kind === 'automation') {
            check(
                !r.squad || !r.fallback || r.squad === r.fallback,
                'Выберите разные основной и запасной сквады',
            );
            check(r.kind === 'quota' && !r.gib, 'Задайте квоту');
            check(
                r.kind === 'automation' &&
                    !r.gib &&
                    r.expires === null &&
                    r.start === 0 &&
                    r.end === 24,
                'Укажите условие автоматизации',
            );
        }
        if (r.kind === 'speed')
            check(!r.nodes.length || !(r.up || r.down), 'Укажите ноды и скорость');
        if (r.kind === 'status') check(!r.nodes.length, 'Выберите публичные ноды');
        if (r.kind === 'subscription')
            check(!r.message && !r.hide.length, 'Введите сообщение или теги хостов');
        if (r.kind === 'ban')
            check(
                r.by === 'ip' ? !subnet(r.value) : !/^[a-zA-Z0-9=-]{10,64}$/.test(r.value),
                'Некорректный IP, подсеть или HWID',
            );
        check(r.start === r.end, 'Начало и конец должны различаться');
    });
export type Policy = z.infer<typeof schema>;
export function active(r: Policy, now = new Date()) {
    const hour = now.getUTCHours();
    return (
        (!r.until || Date.parse(r.until) > now.getTime()) &&
        (r.start < r.end ? hour >= r.start && hour < r.end : hour >= r.start || hour < r.end)
    );
}
export function blocked(r: Policy, ip: string, hwid?: string) {
    if (r.kind !== 'ban' || !active(r)) return false;
    if (r.by === 'hwid') return hwid?.toLowerCase() === r.value.toLowerCase();
    const net = subnet(r.value);
    if (!net || !isIP(ip)) return false;
    const list = new BlockList();
    list.addSubnet(net.address, net.prefix, net.version === 4 ? 'ipv4' : 'ipv6');
    return list.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6');
}
export function since(days: number, now = new Date()) {
    return new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), days ? now.getUTCDate() - days + 1 : 1),
    );
}
export function appliesToUser(
    r: Policy,
    u: { username: string; tag: string | null; expireAt: Date },
    now = new Date(),
) {
    return (
        active(r, now) &&
        (!r.username || r.username === u.username) &&
        (!r.tag || r.tag === u.tag) &&
        !r.exempt.includes(u.username) &&
        (r.expires === null || u.expireAt.getTime() - now.getTime() <= r.expires * 86400000)
    );
}
export function matches(
    r: Policy,
    u: { username: string; tag: string | null; expireAt: Date },
    bytes: bigint,
    now = new Date(),
) {
    return appliesToUser(r, u, now) && bytes >= BigInt(Math.ceil(r.gib * 1073741824));
}
export function transition(
    squads: string[],
    source: string,
    target: string,
    over: boolean,
    move?: { added: boolean },
) {
    if (move) {
        if (squads.includes(source) || !squads.includes(target)) return { forget: true };
        if (!over)
            return { restore: [...squads.filter((s) => !move.added || s !== target), source] };
    } else if (over && squads.includes(source)) {
        const added = !squads.includes(target);
        return {
            added,
            replace: [...squads.filter((s) => s !== source), ...(added ? [target] : [])],
        };
    }
    return {};
}
