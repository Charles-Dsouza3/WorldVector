type Field = { label: string; definition: string; aliases?: string[] };

export const TRACKING_FIELDS = {
  icao24: { label: "ICAO24", definition: "The 24-bit aircraft transponder address, written as six hexadecimal characters.", aliases: ["icao 24", "icao address", "hex code", "transponder address"] },
  mmsi: { label: "MMSI", definition: "Maritime Mobile Service Identity, a nine-digit number used to identify a vessel or other maritime station in AIS and radio messages." },
  norad: { label: "NORAD ID", definition: "The number assigned to an object in the satellite catalog.", aliases: ["norad", "norad number", "catalog number", "satellite catalog number"] },
  epoch: { label: "Element epoch", definition: "The reference time of the satellite’s orbital elements. WorldVector uses those elements to calculate positions at other times.", aliases: ["tle epoch", "orbital epoch", "epoch"] },
  age: { label: "Element age", definition: "The elapsed time since the orbital elements’ epoch.", aliases: ["tle age", "age of the orbital elements"] },
  tle: { label: "TLE", definition: "A two-line element set describes a satellite orbit. WorldVector uses SGP4 to propagate it to a specified time.", aliases: ["two line elements", "orbital elements"] },
  callsign: { label: "Callsign", definition: "The operational identifier reported for a flight or vessel.", aliases: ["call sign", "flight number"] },
  registration: { label: "Registration", definition: "The registration assigned to the aircraft, often shown on its tail.", aliases: ["tail number", "aircraft registration"] },
  aircraftType: { label: "Aircraft type", definition: "The model or type code reported for the aircraft.", aliases: ["aircraft model", "plane model", "type code"] },
  vesselType: { label: "Vessel type", definition: "The vessel’s reported category, such as cargo, tanker or passenger.", aliases: ["ship type", "ship class"] },
  imo: { label: "IMO number", definition: "A permanent vessel identifier issued under the International Maritime Organization scheme.", aliases: ["imo", "imo id"] },
  squawk: { label: "Squawk", definition: "The four-digit code set on an aircraft’s transponder.", aliases: ["squawk code"] },
  altitude: { label: "Altitude", definition: "The reported aircraft height or calculated satellite height.", aliases: ["height"] },
  heading: { label: "Heading", definition: "The direction reported by the feed, in degrees clockwise from north. Some feeds supply course or track in this field.", aliases: ["direction", "bearing"] },
  speed: { label: "Speed", definition: "The speed reported for a tracked vehicle or calculated for a satellite.", aliases: ["ground speed", "groundspeed", "speed over ground", "sog", "orbital speed"] },
  position: { label: "Position", definition: "The object’s latitude and longitude for the reported or calculated time.", aliases: ["coordinates", "location", "latitude and longitude"] },
  verticalRate: { label: "Vertical rate", definition: "How quickly an aircraft is climbing or descending. Positive indicates climbing.", aliases: ["climb rate", "rate of climb"] },
  departure: { label: "Reported origin", definition: "The reported departure airport when the flight feed supplies one.", aliases: ["departure", "departure airport", "origin airport"] },
  arrival: { label: "Reported destination", definition: "The destination airport or port supplied by the provider.", aliases: ["arrival", "arrival airport", "destination", "destination airport"] },
  period: { label: "Orbital period", definition: "The estimated time for one orbit.", aliases: ["period", "orbit period"] },
  inclination: { label: "Orbital inclination", definition: "The angle between the orbital plane and Earth’s equatorial plane.", aliases: ["inclination"] },
  eccentricity: { label: "Orbital eccentricity", definition: "A measure of how elliptical the orbit is. Zero represents a circle.", aliases: ["eccentricity"] },
  group: { label: "Catalog group", definition: "The collection that WorldVector’s satellite provider placed the object in.", aliases: ["group", "satellite group"] },
  groundTrack: { label: "Ground track", definition: "The path traced by the point directly below the satellite on Earth’s surface." },
  source: { label: "Data source", definition: "The provider behind the report, forecast, or orbital elements.", aliases: ["source", "provider"] },
  timestamp: { label: "Report time", definition: "The time supplied by the provider for the observation, or the calculation time for a propagated satellite position.", aliases: ["last reported", "last report", "timestamp", "last update", "reported time"] },
  freshness: { label: "Data freshness", definition: "How WorldVector labels the record, such as an observation, a delayed report or a forecast.", aliases: ["freshness"] },
  magnitude: { label: "Earthquake magnitude", definition: "A measure of the size of an earthquake, reported by the data provider.", aliases: ["magnitude"] },
  depth: { label: "Earthquake depth", definition: "How far below the surface the earthquake originated, reported in kilometres.", aliases: ["depth"] },
  confidence: { label: "Detection confidence", definition: "The source’s confidence in the thermal detection. It does not establish that a wildfire occurred.", aliases: ["confidence", "firms confidence"] },
  alertLevel: { label: "Alert level", definition: "The alert classification supplied by the event provider." },
  category: { label: "Category", definition: "The category supplied for the object or event by its provider." },
  precipitation: { label: "Precipitation", definition: "Water falling as rain, snow or other forms. WorldVector’s weather model reports the total in millimetres." },
  temperature: { label: "Temperature", definition: "The modeled air temperature for the forecast time and location.", aliases: ["air temperature"] },
} satisfies Record<string, Field>;

export type TrackingField = keyof typeof TRACKING_FIELDS;
export const FINDABLE_FIELDS = Object.keys(TRACKING_FIELDS) as TrackingField[];
const terms = FINDABLE_FIELDS.flatMap(field => {
  const definition: Field = TRACKING_FIELDS[field];
  return [definition.label, ...(definition.aliases ?? [])].map(term => ({ field, term: term.toLowerCase() }));
}).sort((a, b) => b.term.length - a.term.length);

export function parseFieldQuestion(raw: string): { field: TrackingField; query?: string; define?: boolean } | undefined {
  const text = raw.trim().replace(/[?!.,]+$/, "").replace(/’/g, "'");
  const explicitDefinition = /^(?:define\s+|what does\s+)(.+?)(?:\s+(?:mean|stand for))?$/i.exec(text);
  const question = /^(?:what(?:'s| is)\s+|give me\s+|show me\s+)?(?:(?:the|an?|its)\s+)?(.+)$/i.exec(explicitDefinition?.[1] ?? text)?.[1];
  if (!question) return;

  const normalized = question.toLowerCase();
  const match = terms.find(({ term }) => normalized === term ||
    normalized.startsWith(term + " of ") || normalized.startsWith(term + " for ") ||
    normalized.endsWith("'s " + term));
  if (!match) return;
  const { field, term } = match;
  const query = normalized === term ? undefined : normalized.endsWith("'s " + term)
    ? question.slice(0, -(term.length + 3))
    : question.slice(term.length).replace(/^\s+(?:of|for)\s+/i, "");
  const named = query?.replace(/^(?:the\s+)?(?:aircraft|flight|plane|vessel|ship|satellite)\s+/i, "");
  return { field, query: named && !/^(?:this|that|it|the selected\b|selected\b)/i.test(named) ? named : undefined,
    define: Boolean(explicitDefinition) };
}
