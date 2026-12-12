import { AIRLABS_SOURCE, airLabsFailureNote, fetchAirLabs } from "./airlabs.js";
import { newest } from "./geo.js";
import { upstream, UpstreamError } from "./providers.js";
import type { Entity, SourceStatus } from "./types.js";

const OPENSKY_URL = "https://opensky-network.org/api/states/all";
const OPENSKY_TOKEN_URL = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token";
class OpenSkyError extends Error {}
type OpenSkyEndpoint = "OAuth token" | "aircraft states";

async function openSkyRequest(endpoint: OpenSkyEndpoint, url: string, init: RequestInit) {
  try {
    return await upstream(url, init);
  } catch (error) {
    if (error instanceof UpstreamError) {
      error.message = "OpenSky " + endpoint + " request returned " + error.message;
      throw error;
    }
    const name = error instanceof Error ? error.name : "";
    const code = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code : undefined;
    const diagnosticCodes = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT",
      "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"];
    const detail = name === "TimeoutError" || name === "AbortError" ? "timed out" :
      "failed to connect" + (code && diagnosticCodes.includes(code) ? " (" + code + ")" : "");
    throw new OpenSkyError("OpenSky " + endpoint + " request " + detail);
  }
}

async function openSkyJson(response: Response, endpoint: OpenSkyEndpoint): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    const detail = error instanceof SyntaxError ? "returned invalid JSON" : "response body could not be read";
    throw new OpenSkyError("OpenSky " + endpoint + " " + detail);
  }
}
type Region = { lat: number; lon: number; radiusNm: number; label: string };

type OpenSkyState = [
  string, string | null, string, number | null, number, number | null, number | null,
  number | null, boolean, number | null, number | null, number | null, unknown,
  number | null, string | null, ...unknown[],
];

type AdsbAircraft = {
  hex?: string; flight?: string; lat?: number; lon?: number;
  alt_baro?: number | "ground"; alt_geom?: number; gs?: number;
  track?: number; seen?: number; seen_pos?: number; squawk?: string; category?: string;
  t?: string; r?: string; dbFlags?: number;
};

const DEFAULT_REGIONS: Region[] = [
  { lat: 19.076, lon: 72.878, radiusNm: 250, label: "Mumbai" },
  { lat: 28.614, lon: 77.209, radiusNm: 250, label: "Delhi" },
  { lat: 12.972, lon: 77.595, radiusNm: 250, label: "Bengaluru" },
  { lat: 22.573, lon: 88.364, radiusNm: 250, label: "Kolkata" },
  { lat: 17.385, lon: 78.487, radiusNm: 250, label: "Hyderabad" },
];

function parseRegions(raw?: string): Region[] {
  if (!raw?.trim()) return DEFAULT_REGIONS;
  const parsed = raw.split(";").map((part, i) => {
    const [lat, lon, radius] = part.split(",").map(Number);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return { lat, lon, radiusNm: Math.min(250, Math.max(25, radius || 250)), label: `Region ${i + 1}` };
  }).filter((r): r is Region => !!r);
  return parsed.length ? parsed : DEFAULT_REGIONS;
}

const MAX_AGE_MS = 2 * 60_000;

export class AircraftSource {
  private snapshot: Entity[] = [];
  private liveEntities(): Entity[] {
    const cutoff = Date.now() - MAX_AGE_MS;
    this.snapshot = this.snapshot.filter(entity => entity.ts >= cutoff);
    return this.snapshot;
  }

  private availableAirLabs() {
    return this.airLabsSnapshot && Date.now() < this.airLabsSnapshot.expiresAt ? this.airLabsSnapshot : undefined;
  }

  private selectedAirLabs(live: Entity[]) {
    return this.airLabsFirst || !live.length ? this.availableAirLabs() : undefined;
  }

  get entities(): Entity[] {
    const live = this.liveEntities();
    return this.selectedAirLabs(live)?.rows ?? live;
  }

  get status(): SourceStatus {
    const live = this.liveEntities();
    const fallback = this.selectedAirLabs(live);
    if (fallback) return { ok: true, count: fallback.rows.length, lastUpdate: fallback.fetchedAt,
      note: "AirLabs worldwide snapshot · cached aircraft positions" };
    return { ...this.liveStatus, count: live.length };
  }

  private liveStatus: SourceStatus = { ok: false, count: 0, lastUpdate: null, note: "starting" };
  private timer: NodeJS.Timeout | null = null;
  private backoffMs = 0;
  private stopped = true;
  private primaryRetryAt = 0;
  private adsbNextAt = 0;
  private airLabsNextAt = 0;
  private airLabsSnapshot?: Awaited<ReturnType<typeof fetchAirLabs>>;
  private readonly airLabsKey?: string;
  private readonly airLabsPollMs: number;
  private readonly airLabsFirst: boolean;
  private readonly skipOpenSky: boolean;
  private readonly adsbPollMs: number;
  private readonly adsbKey?: string;
  private accessToken?: { value: string; expiresAt: number };
  readonly providers: Record<string, SourceStatus> = {
    OpenSky: { ok: false, count: 0, lastUpdate: null, note: "Waiting for provider" },
    "ADSB.lol": { ok: false, count: 0, lastUpdate: null, note: "Regional standby" },
  };
  private readonly regions: Region[];

  constructor(
    private intervalMs = 30_000,
    regions?: string,
    private env: NodeJS.ProcessEnv = process.env,
  ) {
    this.regions = parseRegions(regions);
    const mode = this.env.AIRCRAFT_PROVIDER?.trim().toLowerCase();
    this.airLabsFirst = mode === "airlabs";
    this.skipOpenSky = this.airLabsFirst || mode === "adsblol";
    this.adsbKey = this.env.ADSBLOL_API_KEY?.trim() || undefined;
    this.airLabsKey = this.env.AIRLABS_API_KEY?.trim() || undefined;
    const airLabsPollSeconds = Number(this.env.AIRLABS_POLL_SECONDS);
    this.airLabsPollMs = (Number.isFinite(airLabsPollSeconds) && airLabsPollSeconds >= 3600
      ? Math.min(airLabsPollSeconds, 86_400) : 3600) * 1000;
    if (this.airLabsKey || this.airLabsFirst) {
      this.providers[AIRLABS_SOURCE] = { ok: false, count: 0, lastUpdate: null,
        note: this.airLabsKey ? "Worldwide snapshot standby" : "Add AIRLABS_API_KEY for worldwide snapshots" };
    }
    const pollSeconds = Number(this.env.ADSBLOL_POLL_SECONDS);
    this.adsbPollMs = Number.isFinite(pollSeconds) && pollSeconds >= 30 ? Math.min(pollSeconds, 3600) * 1000 : intervalMs;
    if (this.skipOpenSky) this.providers.OpenSky.note = "Disabled by AIRCRAFT_PROVIDER=" + mode;
  }

  start(onUpdate: () => void) {
    const tick = async () => {
      if (this.airLabsFirst) await this.pollAirLabsIfDue();
      if (this.stopped) return;
      const primaryAvailable = this.airLabsFirst
        ? Boolean(this.availableAirLabs()) : !this.skipOpenSky && await this.pollOpenSky();
      if (this.stopped) return;
      if (!primaryAvailable && Date.now() >= this.adsbNextAt) await this.pollAdsbLol();
      if (this.stopped) return;
      if (!this.airLabsFirst && !this.liveEntities().length) await this.pollAirLabsIfDue();
      if (this.stopped) return;
      const airLabsStatus = this.providers[AIRLABS_SOURCE];
      if (airLabsStatus?.ok && !this.availableAirLabs()) {
        this.providers[AIRLABS_SOURCE] = { ...airLabsStatus, ok: false, count: 0, note: "Cached snapshot expired" };
      }
      onUpdate();
      const delay = this.skipOpenSky && !this.airLabsKey
        ? Math.max(this.intervalMs, this.adsbNextAt - Date.now()) : this.intervalMs;
      this.timer = setTimeout(tick, delay);
    };
    if (!this.stopped) return;
    this.stopped = false;
    void tick();
  }

  private async pollOpenSky(): Promise<boolean> {
    if (Date.now() < this.primaryRetryAt) return false;
    try {
      await this.fetchOpenSky();
      if (this.stopped) return false;
      this.providers.OpenSky = this.liveStatus;
      return true;
    } catch (err) {
      if (this.stopped) return false;
      const note = err instanceof UpstreamError || err instanceof OpenSkyError
        ? err.message : "OpenSky aircraft snapshot could not be processed";
      this.primaryRetryAt = Date.now() + Math.max(60_000, err instanceof UpstreamError
        ? err.retryMs || (err.status === 429 ? 300_000 : 0) : 0);
      this.providers.OpenSky = { ...this.providers.OpenSky, ok: false, note };
      console.warn("[aircraft]", note);
      return false;
    }
  }

  private async pollAdsbLol() {
    const primary = this.skipOpenSky ? "" : `OpenSky unavailable (${this.providers.OpenSky.note}); `;
    try {
      const retryMs = await this.fetchAdsbLol();
      if (this.stopped) return;
      this.adsbNextAt = Date.now() + Math.max(this.adsbPollMs, retryMs);
      this.providers["ADSB.lol"] = this.liveStatus;
      this.backoffMs = 0;
      this.liveStatus = { ...this.liveStatus, note: primary + this.liveStatus.note };
    } catch (error) {
      if (this.stopped) return;
      const note = error instanceof Error ? error.message : "Unavailable";
      this.backoffMs = Math.min((this.backoffMs || this.intervalMs) * 2, 5 * 60_000);
      const delay = Math.max(this.adsbPollMs, this.backoffMs, error instanceof UpstreamError ? error.retryMs : 0);
      this.adsbNextAt = Date.now() + delay;
      this.providers["ADSB.lol"] = { ...this.providers["ADSB.lol"], ok: false, note };
      this.liveStatus = { ...this.liveStatus, ok: false, note: `${primary}ADSB.lol ${note}; retrying in ${Math.ceil(delay / 1000)}s` };
      console.warn("[aircraft]", this.liveStatus.note);
    }
  }

  private async pollAirLabsIfDue() {
    if (this.airLabsKey && Date.now() >= this.airLabsNextAt) await this.pollAirLabs(this.airLabsKey);
  }

  private async pollAirLabs(key: string) {
    try {
      const snapshot = await fetchAirLabs(key, 2 * this.airLabsPollMs);
      if (this.stopped) return;
      this.airLabsNextAt = Date.now() + this.airLabsPollMs;
      this.airLabsSnapshot = snapshot;
      this.providers[AIRLABS_SOURCE] = { ok: true, count: snapshot.rows.length, lastUpdate: snapshot.fetchedAt,
        note: "Worldwide snapshot · shared across all clients" };
    } catch (error) {
      if (this.stopped) return;
      const retryMs = error instanceof UpstreamError ? error.retryMs : 0;
      this.airLabsNextAt = Date.now() + Math.max(this.airLabsPollMs, retryMs);
      const note = airLabsFailureNote(error);
      this.providers[AIRLABS_SOURCE] = { ...this.providers[AIRLABS_SOURCE], ok: false, note };
      console.warn("[aircraft]", AIRLABS_SOURCE, note);
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private async fetchOpenSky() {
    const clientId = this.env.OPENSKY_CLIENT_ID?.trim();
    const secret = this.env.OPENSKY_CLIENT_SECRET?.trim();
    if (Boolean(clientId) !== Boolean(secret)) {
      throw new OpenSkyError("OpenSky OAuth needs both OPENSKY_CLIENT_ID and OPENSKY_CLIENT_SECRET");
    }
    const request = async () => {
      const token = clientId && secret ? await this.openSkyToken(clientId, secret) : undefined;
      return openSkyRequest("aircraft states", OPENSKY_URL, { headers: token ? { Authorization: "Bearer " + token } : {} });
    };
    let res: Response;
    try {
      res = await request();
    } catch (err) {
      if (!(err instanceof UpstreamError) || err.status !== 401) throw err;
      if (!clientId || !secret) throw new OpenSkyError("OpenSky rejected anonymous access (HTTP 401). Configure an OAuth API client.");
      this.accessToken = undefined;
      try { res = await request(); }
      catch (retry) {
        if (retry instanceof UpstreamError && retry.status === 401) {
          this.accessToken = undefined;
          throw new OpenSkyError("OpenSky states endpoint rejected the renewed bearer token (HTTP 401)");
        }
        throw retry;
      }
    }
    const data = await openSkyJson(res, "aircraft states") as { time: number; states: OpenSkyState[] | null } | null;
    if (!data || !Number.isFinite(data.time) || (data.states !== null && !Array.isArray(data.states))) {
      throw new OpenSkyError("OpenSky aircraft states returned an unexpected snapshot format");
    }
    const states = data.states ?? [];
    const out: Entity[] = [];
    for (const s of states) {
      if (!Array.isArray(s) || typeof s[0] !== "string" || !/^[0-9a-f]{6}$/i.test(s[0])) continue;
      const lon = s[5], lat = s[6];
      if (lon == null || lat == null || s[8] || !Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
      out.push({
        id: `ac:${s[0].toLowerCase()}`, type: "aircraft", name: (typeof s[1] === "string" ? s[1].trim() : "") || s[0].toUpperCase(),
        lat, lon, alt: s[13] ?? s[7] ?? 0, heading: s[10] ?? 0, speed: s[9] ?? 0,
        ts: (s[3] ?? data.time) * 1000,
        meta: { country: s[2], verticalRate: s[11], squawk: s[14], icao24: s[0], source: "OpenSky" },
      });
    }
    const fresh = newest(out.filter(row => Number.isFinite(row.ts) && row.ts >= Date.now() - MAX_AGE_MS));
    if (!fresh.length) throw new OpenSkyError("OpenSky aircraft states returned no recent airborne positions (" + states.length + " states received)");
    this.snapshot = fresh;
    this.liveStatus = { ok: true, count: fresh.length, lastUpdate: Date.now(), note: "OpenSky live global snapshot" };
  }

  private async openSkyToken(clientId: string, secret: string) {
    if (this.accessToken && this.accessToken.expiresAt > Date.now()) return this.accessToken.value;
    try {
      const response = await openSkyRequest("OAuth token", OPENSKY_TOKEN_URL, {
        method: "POST", body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: secret }),
      });
      const token = await openSkyJson(response, "OAuth token") as { access_token?: string; expires_in?: number } | null;
      if (typeof token?.access_token !== "string" || !token.access_token) throw new OpenSkyError("OpenSky OAuth returned no access token");
      this.accessToken = { value: token.access_token, expiresAt: Date.now() + Math.max(5, (token.expires_in ?? 60) - 30) * 1000 };
      return token.access_token;
    } catch (err) {
      if (err instanceof UpstreamError && [400, 401, 403].includes(err.status)) {
        throw new OpenSkyError(`OpenSky OAuth rejected the API client (HTTP ${err.status}). Check or replace its client ID and secret.`);
      }
      throw err;
    }
  }

  /**
   * Regional provider. Each query covers at most 250 NM;
   * configure additional centers for other areas in ADSBLOL_REGIONS.
   */
  private async fetchAdsbLol() {
    const found = new Map<string, Entity>();
    const successful: string[] = [];
    const failures: string[] = [];
    let retryMs = 0;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.adsbKey) headers["x-api-key"] = this.adsbKey;
    await Promise.all(this.regions.slice(0, 12).map(async (region) => {
      const url = `https://api.adsb.lol/v2/point/${region.lat}/${region.lon}/${region.radiusNm}`;
      try {
        const res = await upstream(url, { headers, redirect: "error" }, 86_400_000);
        const data = await res.json() as { ac?: AdsbAircraft[] };
        successful.push(region.label);
        for (const a of data.ac ?? []) {
          if (!a?.hex || !/^[0-9a-f]{6}$/i.test(a.hex) || a.alt_baro === "ground" || !Number.isFinite(a.lat) || !Number.isFinite(a.lon) || Math.abs(a.lat!) > 90 || Math.abs(a.lon!) > 180) continue;
          const altFeet = typeof a.alt_baro === "number" ? a.alt_baro : (a.alt_geom ?? 0);
          const knots = Number(a.gs ?? 0);
          const id = `ac:${a.hex.toLowerCase()}`;
          const ts = Date.now() - Math.max(0, Number(a.seen_pos ?? a.seen ?? NaN)) * 1000;
          if (!Number.isFinite(ts) || ts < Date.now() - MAX_AGE_MS || (found.get(id)?.ts ?? 0) >= ts) continue;
          found.set(id, {
            id, type: "aircraft", name: (a.flight ?? "").trim() || a.hex.toUpperCase(),
            lat: a.lat!, lon: a.lon!, alt: Math.max(0, altFeet) * 0.3048,
            heading: Number(a.track ?? 0), speed: Math.max(0, knots) * 0.514444,
            ts,
            meta: { icao24: a.hex.toLowerCase(), squawk: a.squawk ?? null, aircraftType: a.t ?? null,
              registration: a.r ?? null, category: a.category ?? null, source: "ADSB.lol" },
          });
        }
      } catch (error) {
        if (error instanceof UpstreamError && error.status === 429) retryMs = Math.max(retryMs, error.retryMs || 300_000);
        failures.push(`${region.label}: ${error instanceof UpstreamError ? error.message : "request unavailable"}`);
      }
    }));
    if (!successful.length) {
      if (retryMs) throw new UpstreamError(429, retryMs);
      throw new Error(`regional requests failed (${failures.join("; ")})`);
    }
    this.snapshot = newest([...found.values(), ...this.liveEntities()]);
    const partial = failures.length ? `; failed regions: ${failures.join("; ")}` : "";
    const auth = this.adsbKey ? "API key configured" : "anonymous";
    this.liveStatus = { ok: true, count: this.snapshot.length, lastUpdate: Date.now(),
      note: `ADSB.lol regional coverage · ${auth} · successful: ${successful.join(", ")} · up to 250 NM per center${partial}` };
    return retryMs;
  }
}
