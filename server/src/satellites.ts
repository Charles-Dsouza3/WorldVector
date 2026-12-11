// Satellites are propagated in the browser with satellite.js, so the server only
// needs to proxy + cache orbital elements (TLEs) from CelesTrak.

const GROUPS: Record<string, string> = {
  stations: "https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=tle",
  visual: "https://celestrak.org/NORAD/elements/gp.php?GROUP=visual&FORMAT=tle",
  starlink: "https://celestrak.org/NORAD/elements/gp.php?GROUP=starlink&FORMAT=tle",
};

const TTL_MS = 6 * 60 * 60_000; // CelesTrak updates a few times a day; be polite.
const cache = new Map<string, { at: number; tles: Tle[] }>();
const pending = new Map<string, Promise<void>>();
const retryAfter = new Map<string, number>();

export interface Tle {
  name: string;
  line1: string;
  line2: string;
  group: string;
}

function parse(text: string, group: string): Tle[] {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  const out: Tle[] = [];
  for (let i = 0; i + 2 < lines.length; i += 3) {
    if (/^1 [0-9A-Z]{5}/.test(lines[i + 1]) && lines[i + 2].startsWith("2 ") &&
      lines[i + 1].slice(2, 7) === lines[i + 2].slice(2, 7) &&
      /^\d{5}\.\d{8}$/.test(lines[i + 1].slice(18, 32))) {
      out.push({ name: lines[i].trim(), line1: lines[i + 1], line2: lines[i + 2], group });
    }
  }
  return out;
}

export async function getTles(groups: string[], limitPerGroup = 400): Promise<Tle[]> {
  await Promise.all(groups.map(async g => {
    const url = GROUPS[g];
    if (!url || Date.now() < (retryAfter.get(g) ?? 0) || Date.now() - (cache.get(g)?.at ?? 0) < TTL_MS) return;
    if (pending.has(g)) return pending.get(g);
    const refresh = (async () => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`CelesTrak HTTP ${res.status}`);
        const tles = parse(await res.text(), g);
        if (!tles.length) throw new Error("No valid orbital elements");
        cache.set(g, { at: Date.now(), tles });
        retryAfter.delete(g);
      } catch (err) {
        retryAfter.set(g, Date.now() + 300_000);
        console.warn("[satellites]", g, (err as Error).message);
      }
    })().finally(() => pending.delete(g));
    pending.set(g, refresh);
    return refresh;
  }));
  return unique(groups.flatMap(g => cache.get(g)?.tles.slice(0, limitPerGroup) ?? []));
}

export const AVAILABLE_GROUPS = Object.keys(GROUPS);

/** Names + ids of every satellite currently cached, so the voice agent can find them. */
function unique(tles: Tle[]) {
  const byId = new Map<string, Tle>();
  for (const tle of tles) {
    const id = tle.line1.slice(2, 7);
    if (!byId.has(id)) byId.set(id, tle);
  }
  return [...byId.values()];
}

export function cachedTles() {
  return unique([...cache.values()].flatMap(entry => entry.tles));
}

export function satelliteIndex() {
  return cachedTles().map(t => ({ id: "sat:" + t.line1.slice(2, 7).trim(), name: t.name }));
}
