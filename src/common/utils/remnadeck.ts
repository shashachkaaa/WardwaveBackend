export function deckOrigin(): string | null {
    const domain = process.env.WARDDECK_DOMAIN;
    if (!domain || !/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,63}$/i.test(domain)) return null;
    return 'https://' + domain.toLowerCase();
}

export async function deckOverview() {
    const origin = deckOrigin();
    const key = process.env.WARDDECK_KEY;
    if (!origin || !key) return null;
    try {
        const response = await fetch('http://warddeck:8090/api/wardwave/summary', {
            headers: { 'X-Wardwave-Key': key },
            redirect: 'error',
            signal: AbortSignal.timeout(2500),
        });
        if (!response.ok) throw new Error('RemnaDeck unavailable');
        const data = await response.json();
        const fields = ['quotas', 'moved', 'speed', 'limits', 'bans', 'automations'] as const;
        const counts = Object.fromEntries(
            fields.map((field) => {
                const value = data[field];
                if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid count');
                return [field, value];
            }),
        );
        return { origin, counts, ready: data.ready === true, shaping: data.shaping === true };
    } catch {
        return { origin, counts: null, ready: false, shaping: false };
    }
}
