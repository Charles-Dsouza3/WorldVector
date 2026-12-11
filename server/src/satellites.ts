// Satellites are propagated in the browser with satellite.js, so the server only
// needs to proxy and cache orbital elements (TLEs).

const GROUPS: Record<string, string> = {
  stations: "https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=tle",
  visual: "https://celestrak.org/NORAD/elements/gp.php?GROUP=visual&FORMAT=tle",
  starlink: "https://celestrak.org/NORAD/elements/gp.php?GROUP=starlink&FORMAT=tle",
};

const AMSAT_URL = "https://www.amsat.org/tle/current/nasabare.txt";
const STATIONS = new Set(["25544", "48274"]);

const TTL_MS = 6 * 60 * 60_000; // CelesTrak updates a few times a day; be polite.
const cache = new Map<string, { at: number; tles: Tle[] }>();
const pending = new Map<string, Promise<void>>();
const retryAfter = new Map<string, number>();

export interface Tle {
  name: string;
  line1: string;
  line2: string;
  group: string;
  source: "CelesTrak" | "AMSAT";
}

function parse(text: string, group: string, source: Tle["source"]): Tle[] {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
  const out: Tle[] = [];
  for (let i = 0; i + 2 < lines.length; i += 3) {
    if (/^1 [0-9A-Z]{5}/.test(lines[i + 1]) && lines[i + 2].startsWith("2 ") &&
      lines[i + 1].slice(2, 7) === lines[i + 2].slice(2, 7) &&
      /^\d{5}\.\d{8}$/.test(lines[i + 1].slice(18, 32))) {
      out.push({ name: lines[i].trim(), line1: lines[i + 1], line2: lines[i + 2], group, source });
    }
  }
  return out;
}

async function refreshGroup(g: string, url: string, source: Tle["source"]): Promise<void> {
  if (Date.now() < (retryAfter.get(g) ?? 0) || Date.now() - (cache.get(g)?.at ?? 0) < TTL_MS) return;
  if (pending.has(g)) return pending.get(g);
  const refresh = (async () => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const tles = parse(await res.text(), g, source);
      if (!tles.length) throw new Error("No valid orbital elements");
      cache.set(g, { at: Date.now(), tles });
      retryAfter.delete(g);
    } catch (err) {
      retryAfter.set(g, Date.now() + 300_000);
      console.warn("[satellites]", source, g, (err as Error).message);
    }
  })().finally(() => pending.delete(g));
  pending.set(g, refresh);
  return refresh;
}

export async function getTles(groups: string[], limitPerGroup = 400): Promise<Tle[]> {
  const requested = groups.filter(group => Object.hasOwn(GROUPS, group));
  await Promise.all(requested.map(group => refreshGroup(group, GROUPS[group], "CelesTrak")));

  if (requested.some(group => (group === "stations" || group === "visual") && !cache.has(group))) {
    await refreshGroup("amateur", AMSAT_URL, "AMSAT");
  }
  return selectTles(requested, limitPerGroup);
}

function selectTles(groups: string[], limitPerGroup: number) {
  const stationsMissing = groups.includes("stations") && !cache.has("stations");
  const visualMissing = groups.includes("visual") && !cache.has("visual");
  const primary = groups.flatMap(group => cache.get(group)?.tles.slice(0, limitPerGroup) ?? []);
  const fallback = cache.get("amateur")?.tles ?? [];
  const stations = stationsMissing
    ? fallback.filter(tle => STATIONS.has(tle.line1.slice(2, 7))).slice(0, limitPerGroup)
      .map(tle => ({ ...tle, group: "stations" }))
    : [];
  const amateur = visualMissing ? fallback.slice(0, limitPerGroup) : [];
  return unique([...primary, ...stations, ...amateur]);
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
  return selectTles(AVAILABLE_GROUPS, Infinity);
}

export function satelliteIndex() {
  return cachedTles().map(t => ({ id: "sat:" + t.line1.slice(2, 7).trim(), name: t.name }));
}
