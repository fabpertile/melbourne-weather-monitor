// Melbourne Weather Monitor - Cloudflare Worker
//
// Fetches Bureau of Meteorology (BOM) data, merges it into one small JSON
// document for the dashboard, and serves the dashboard files.
//
//   GET /api/bom          observations + forecast for one location
//   GET /api/bom/search   find an Australian town by name
//
// Weather data (c) Commonwealth of Australia, Bureau of Meteorology.
// Observations: the BOM 72-hour station feed (half-hourly).
// Forecasts:    BOM's official précis forecast file (www.bom.gov.au/fwo/IDV10753.xml)
//               for known locations; BOM's weather API for any other town.
// Gaps:         BOM publishes no pressure/humidity forecast, no UV history and
//               only ~3 days of wind forecast. Open-Meteo fills ONLY those
//               missing values; anything BOM supplies always wins.

import { TIDES } from "./tides.js";

const BOM_API = "https://api.weather.bom.gov.au/v1";
const BOM_FWO = "https://www.bom.gov.au/fwo";
const OPEN_METEO = "https://api.open-meteo.com/v1/forecast";
const USER_AGENT =
  "Mozilla/5.0 (compatible; MelbourneWeatherMonitor/1.0; personal non-commercial dashboard)";

// How long Cloudflare may reuse a BOM answer (seconds). BOM only updates
// observations every 30 minutes and forecasts a few times a day, so this keeps
// load on BOM very low even with the page refreshing every hour.
const OBS_TTL = 600;
const FORECAST_TTL = 900;
const LOOKUP_TTL = 86400;

const HISTORY_DAYS = 3;     // whole days of observations to show before today
const FORECAST_DAYS = 7;    // days of forecast after today
const FULL_DAY_OBS = 44;    // half-hourly readings needed to call a day complete

// Official BOM forecast files for locations we know. The précis XML lists daily
// maximum/minimum temperature, chance of rain and a summary for each town.
const FORECAST_FEEDS = {
  r1r0fsn: { products: ["IDV10753", "IDV10450"], aac: "VIC_PT042", area: "Melbourne" }
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function reply(body, status, maxAge) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": maxAge ? "public, max-age=" + maxAge : "no-store"
    }, CORS)
  });
}

// ---------- fetching ----------

async function fromBom(url, label, ttl, asText) {
  let res;
  try {
    res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, "Accept": "application/json" },
      cf: {
        cacheEverything: true,
        cacheTtlByStatus: { "200-299": ttl, "400-599": 0 }
      }
    });
  } catch (e) {
    throw new Error(label + ": could not connect (" + e.message + ")");
  }
  if (!res.ok) throw new Error(label + ": HTTP " + res.status);
  if (asText) return await res.text();
  try {
    return await res.json();
  } catch (e) {
    throw new Error(label + ": reply was not valid JSON");
  }
}

// ---------- small helpers ----------

function num(v) {
  if (v === null || v === undefined || v === "" || v === "-") return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

function mean(list) {
  return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
}

function maxOf(list) { return list.length ? Math.max.apply(null, list) : null; }
function minOf(list) { return list.length ? Math.min.apply(null, list) : null; }

function present(list) { return list.filter((v) => v !== null); }

function validTimeZone(tz) {
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; }
  catch (e) { return false; }
}

// Returns a function turning a Date into the local {date:"YYYY-MM-DD", hour}
// for the given IANA time zone.
function localiser(tz) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  return function (d) {
    const p = {};
    fmt.formatToParts(d).forEach((x) => { p[x.type] = x.value; });
    return {
      date: p.year + "-" + p.month + "-" + p.day,
      hour: Number(p.hour) % 24,
      minute: Number(p.minute)
    };
  };
}

function addDays(dateStr, n) {
  const a = dateStr.split("-").map(Number);
  return new Date(Date.UTC(a[0], a[1] - 1, a[2] + n)).toISOString().slice(0, 10);
}

// Minutes this time zone is ahead of UTC right now.
function utcOffset(tz) {
  const now = new Date();
  const parts = {};
  new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric",
    month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
    .formatToParts(now).forEach((p) => { parts[p.type] = +p.value; });
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return Math.round((wall - now.getTime()) / 60000);
}

// ---------- observations (BOM 72-hour station feed) ----------

function readObservations(raw) {
  const block = raw && raw.observations;
  const rows = block && block.data;
  if (!Array.isArray(rows) || !rows.length) {
    throw new Error("observations: BOM sent no readings");
  }
  const header = (block.header && block.header[0]) || {};
  const list = [];
  rows.forEach((r) => {
    const t = String(r.local_date_time_full || "");
    if (!/^\d{12}/.test(t)) return;
    list.push({
      stamp: t.slice(0, 12),
      date: t.slice(0, 4) + "-" + t.slice(4, 6) + "-" + t.slice(6, 8),
      time: t.slice(8, 10) + ":" + t.slice(10, 12),
      at: utcStamp(r.aifstime_utc),
      temp: num(r.air_temp),
      humidity: num(r.rel_hum),
      pressure: num(r.press_msl),
      wind: num(r.wind_spd_kmh),
      gust: num(r.gust_kmh),
      dir: r.wind_dir && r.wind_dir !== "-" ? String(r.wind_dir) : null
    });
  });
  if (!list.length) throw new Error("observations: BOM readings were unreadable");
  list.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
  return {
    station: header.name || rows[0].name || "BOM station",
    issued: header.refresh_message || null,
    rows: list
  };
}

function groupObservations(rows) {
  const byDate = {};
  rows.forEach((r) => {
    const d = byDate[r.date] || (byDate[r.date] =
      { temp: [], pressure: [], humidity: [], wind: [], count: 0 });
    d.count++;
    d.temp.push(r.temp);
    d.pressure.push(r.pressure);
    d.humidity.push(r.humidity);
    d.wind.push(r.wind);
  });
  return byDate;
}

// ---------- hourly temperature (BOM only) ----------

// Station readings for the past, then BOM's hourly forecast, then its
// 3-hourly forecast beyond that. Open-Meteo is never used here.
function temperatureSeries(rows, hourlyFc, threeHourlyFc) {
  const out = [];
  rows.forEach((r) => {
    if (r.at !== null && r.temp !== null) out.push({ at: r.at, temp: r.temp, fc: false });
  });
  let end = out.length ? out[out.length - 1].at : 0;
  [hourlyFc, threeHourlyFc].forEach((list) => {
    list.slice().sort((a, b) => a.at - b.at).forEach((h) => {
      if (h.temp !== null && h.at > end) {
        out.push({ at: h.at, temp: h.temp, fc: true });
        end = h.at;
      }
    });
  });
  return out;
}

function utcStamp(s) {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)/.exec(String(s || ""));
  return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]) : null;
}

// ---------- nearest station, for any BOM locality ----------

const STATE_LETTER = { VIC: "V", NSW: "N", ACT: "N", QLD: "Q", SA: "S", WA: "W", TAS: "T", NT: "D" };
const MAX_STATION_KM = 100;

function distanceKm(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const x = (lon2 - lon1) * rad * Math.cos((lat1 + lat2) * rad / 2);
  const y = (lat2 - lat1) * rad;
  return Math.sqrt(x * x + y * y) * 6371;
}

// Stations in the state observation file that report a temperature, nearest first.
function nearestStations(xml, lat, lon) {
  const found = [];
  const re = /<station\b([^>]*)>([\s\S]*?)<\/station>/g;
  let m;
  while ((m = re.exec(xml))) {
    const wmo = xmlAttr(m[1], "wmo-id");
    const sLat = num(xmlAttr(m[1], "lat"));
    const sLon = num(xmlAttr(m[1], "lon"));
    if (!wmo || sLat === null || sLon === null || m[2].indexOf('type="air_temperature"') < 0) continue;
    const km = distanceKm(lat, lon, sLat, sLon);
    if (km <= MAX_STATION_KM) found.push({ wmo: wmo, km: km, pressure: /type="(msl_)?pres/.test(m[2]) });
  }
  return found.sort((a, b) => a.km - b.km);
}

// 72-hour history from the closest station that has one. A slightly farther
// station is preferred when the closest does not measure pressure.
async function nearestObservations(state, lat, lon) {
  const letter = STATE_LETTER[state];
  if (!letter) throw new Error("observations: no station list for this location");
  const xml = await fromBom(BOM_FWO + "/ID" + letter + "60920.xml", "station list", OBS_TTL, true);
  const near = nearestStations(xml, lat, lon);
  if (near.length && !near[0].pressure) {
    const better = near.findIndex((s) => s.pressure && s.km <= near[0].km + 15);
    if (better > 0) near.unshift(near.splice(better, 1)[0]);
  }
  const products = ["ID" + letter + "60801"];
  if (letter === "N") products.push("IDN60903");   // Canberra area
  for (const station of near.slice(0, 3)) {
    for (const product of products) {
      try {
        const raw = await fromBom(BOM_FWO + "/" + product + "/" + product + "." + station.wmo + ".json",
                                  "observations", OBS_TTL);
        if (readObservations(raw).rows.length) return raw;
      } catch (e) { /* try the next one */ }
    }
  }
  throw new Error("observations: no BOM station history within " + MAX_STATION_KM + " km");
}

// Centre of a geohash, if BOM's location record has no coordinates.
function geohashCentre(hash) {
  const chars = "0123456789bcdefghjkmnpqrstuvwxyz";
  const lat = [-90, 90], lon = [-180, 180];
  let even = true;
  for (const c of hash) {
    for (let bit = 16; bit; bit >>= 1) {
      const range = even ? lon : lat;
      range[chars.indexOf(c) & bit ? 0 : 1] = (range[0] + range[1]) / 2;
      even = !even;
    }
  }
  return { lat: (lat[0] + lat[1]) / 2, lon: (lon[0] + lon[1]) / 2 };
}

// ---------- forecast (BOM weather API) ----------

function readDaily(raw, local) {
  const items = raw && raw.data;
  if (!Array.isArray(items) || !items.length) {
    throw new Error("forecast: BOM sent no daily forecast");
  }
  const out = [];
  items.forEach((it) => {
    const when = new Date(it.date);
    if (isNaN(when.getTime())) return;
    out.push({
      date: local(when).date,
      tempMax: num(it.temp_max),
      tempMin: num(it.temp_min),
      uv: it.uv ? num(it.uv.max_index) : null,
      rainChance: it.rain ? num(it.rain.chance) : null
    });
  });
  if (!out.length) throw new Error("forecast: BOM daily dates were unreadable");
  if (!out.some((d) => d.tempMax !== null)) {
    const keys = Object.keys(items[0] || {}).join(",");
    out.warning = "forecast: BOM reply had no maximum temperatures (fields seen: " + keys + ")";
  }
  return { days: out, warning: out.warning || null, issued: (raw.metadata && raw.metadata.issue_time) || null };
}

function readThreeHourly(raw, local) {
  const items = raw && raw.data;
  if (!Array.isArray(items)) return [];
  const out = [];
  items.forEach((it) => {
    const when = new Date(it.time);
    if (isNaN(when.getTime())) return;
    const l = local(when);
    out.push({
      at: when.getTime(),
      date: l.date,
      temp: num(it.temp),
      wind: it.wind ? num(it.wind.speed_kilometre) : null,
      dir: it.wind && it.wind.direction ? String(it.wind.direction) : null
    });
  });
  return out;
}

// ---------- official forecast file (BOM precis XML) ----------

function xmlAttr(attrs, name) {
  const m = new RegExp("(?:^|\\s)" + name + '="([^"]*)"').exec(attrs);
  return m ? m[1] : null;
}

function readPrecisXml(xml, feed) {
  // 1. find the right town: prefer the exact area code, else the same name
  const areas = [];
  const areaRe = /<area\b([^>]*[^>\/])>([\s\S]*?)<\/area>/g;   // skips <area .../>
  let m, byCode = null, byName = null;
  while ((m = areaRe.exec(xml))) {
    const type = xmlAttr(m[1], "type");
    const code = xmlAttr(m[1], "aac");
    const name = xmlAttr(m[1], "description");
    areas.push(name || code || "?");
    if (type && type !== "location") continue;
    if (code === feed.aac) byCode = m[2];
    else if (!byName && name && name.toLowerCase() === feed.area.toLowerCase()) byName = m[2];
  }
  const body = byCode || byName;
  if (!body) {
    throw new Error("area " + feed.area + " (" + feed.aac + ") not found (areas seen: " +
      areas.slice(0, 8).join(", ") + ")");
  }

  // 2. read each daily period
  const days = [];
  const periodRe = /<forecast-period\b([^>]*)>([\s\S]*?)<\/forecast-period>/g;
  while ((m = periodRe.exec(body))) {
    const start = xmlAttr(m[1], "start-time-local") || "";
    if (!/^\d{4}-\d{2}-\d{2}/.test(start)) continue;
    const vals = {};
    const itemRe = /<(element|text)\b([^>]*)>([\s\S]*?)<\/\1>/g;
    let it;
    while ((it = itemRe.exec(m[2]))) {
      const type = xmlAttr(it[2], "type");
      if (type) vals[type] = it[3].trim();
    }
    const chance = vals.probability_of_precipitation;
    days.push({
      date: start.slice(0, 10),
      tempMax: num(vals.air_temperature_maximum),
      tempMin: num(vals.air_temperature_minimum),
      uv: null,
      rainChance: chance ? num(String(chance).replace("%", "")) : null
    });
  }
  if (!days.length) throw new Error("no daily periods found for " + feed.area);
  if (!days.some((d) => d.tempMax !== null)) {
    throw new Error("no maximum temperatures found for " + feed.area);
  }

  const issue = /<issue-time-local[^>]*>([^<]+)</.exec(xml);
  return { days: days, issued: issue ? issue[1] : null, warning: null };
}

async function fetchPrecis(feed) {
  const problems = [];
  for (const product of feed.products) {
    try {
      const xml = await fromBom(BOM_FWO + "/" + product + ".xml",
        "forecast " + product, FORECAST_TTL, true);
      const parsed = readPrecisXml(xml, feed);
      parsed.product = product;
      return parsed;
    } catch (e) {
      problems.push(e.message.indexOf("forecast ") === 0 ? e.message : "forecast " + product + ": " + e.message);
    }
  }
  throw new Error(problems.join("; "));
}

// ---------- gap filler (Open-Meteo) ----------

function readOpenMeteo(raw) {
  const h = raw && raw.hourly;
  if (!h || !Array.isArray(h.time) || !h.time.length) {
    throw new Error("gap-fill: Open-Meteo sent no hourly data");
  }
  const byDate = {};
  const byHour = {};
  h.time.forEach((t, i) => {
    const date = String(t).slice(0, 10);
    const d = byDate[date] || (byDate[date] =
      { temp: [], pressure: [], humidity: [], uv: [], wind: [] });
    const row = {
      temp: num(h.temperature_2m && h.temperature_2m[i]),
      pressure: num(h.pressure_msl && h.pressure_msl[i]),
      humidity: num(h.relative_humidity_2m && h.relative_humidity_2m[i]),
      uv: num(h.uv_index && h.uv_index[i]),
      wind: num(h.wind_speed_10m && h.wind_speed_10m[i])
    };
    byHour[String(t)] = row;
    Object.keys(row).forEach((k) => { if (row[k] !== null) d[k].push(row[k]); });
  });
  return { byDate: byDate, byHour: byHour };
}

function pad2(n) { return (n < 10 ? "0" : "") + n; }


// ---------- clearly labelled tide estimate (not a full harmonic prediction) ----------
// BOM's public endpoint supplies the next high and low only. We anchor those two
// events, then extend the curve using the average lunar half-cycle (about 6h 12m).
// Heights are held at the next high/low values; this is illustrative, not navigational.
// Smooth curve through BOM's predicted highs and lows. Nothing is extrapolated:
// dates outside the table have no tide.
function predictedTide(now) {
  const events = TIDES.map((e) => ({ at: e[0] * 60000, height: e[1] / 100 }));
  const start = now - 4 * 86400000;
  const end = now + 9 * 86400000;
  const points = [];
  for (let i = 0; i < events.length - 1; i++) {
    const a = events[i];
    const b = events[i + 1];
    if (b.at < start || a.at > end || b.at - a.at > 86400000) continue;
    for (let at = a.at; at < b.at; at += 30 * 60000) {
      const blend = (1 - Math.cos(Math.PI * (at - a.at) / (b.at - a.at))) / 2;
      points.push({ at: at, height: a.height + (b.height - a.height) * blend });
    }
    points.push({ at: b.at, height: b.height });
  }
  if (!points.length) return null;
  return { source: "BOM predictions, Melbourne (Williamstown)", estimated: false, points: points };
}

// ---------- put it all together ----------

// Places other than Melbourne: BOM's statewide forecast file lists a 7-day
// forecast for a set of towns. Use the listed town closest to the place.
const STATE_FORECASTS = {
  D: "IDD10207", N: "IDN11060", Q: "IDQ11295", S: "IDS10044",
  T: "IDT16710", V: "IDV10753", W: "IDW14199"
};
const MAX_FORECAST_KM = 150;

// The forecast file has no coordinates, so each town is located by the weather
// stations that carry its name ("Geelong" -> "Geelong Racecourse").
function nearestForecastTown(precisXml, stationXml, lat, lon) {
  const stations = [];
  const stationRe = /<station\b([^>]*)>/g;
  let m;
  while ((m = stationRe.exec(stationXml))) {
    const name = xmlAttr(m[1], "description") || xmlAttr(m[1], "stn-name");
    const sLat = num(xmlAttr(m[1], "lat"));
    const sLon = num(xmlAttr(m[1], "lon"));
    if (name && sLat !== null && sLon !== null) {
      stations.push({ name: name.toLowerCase(), km: distanceKm(lat, lon, sLat, sLon) });
    }
  }

  let best = null;
  const areaRe = /<area\b([^>]*)>/g;
  while ((m = areaRe.exec(precisXml))) {
    if (xmlAttr(m[1], "type") !== "location") continue;
    const aac = xmlAttr(m[1], "aac");
    const area = xmlAttr(m[1], "description");
    if (!area) continue;
    const town = area.toLowerCase();
    stations.forEach((s) => {
      const matches = s.name.indexOf(town) === 0 && !/[a-z]/.test(s.name.charAt(town.length));
      if (matches && s.km <= MAX_FORECAST_KM && (!best || s.km < best.km)) {
        best = { aac: aac, area: area, km: s.km };
      }
    });
  }
  return best;
}

async function fetchTownForecast(letter, lat, lon) {
  const product = STATE_FORECASTS[letter];
  if (!product || lat === null || lon === null) {
    throw new Error("forecast: no state or coordinates for this location");
  }
  const files = await Promise.all([
    fromBom(BOM_FWO + "/" + product + ".xml", "forecast " + product, FORECAST_TTL, true),
    fromBom(BOM_FWO + "/ID" + letter + "60920.xml", "station list", OBS_TTL, true)
  ]);
  const town = nearestForecastTown(files[0], files[1], lat, lon);
  if (!town) throw new Error("forecast: no BOM forecast town near this location");
  const parsed = readPrecisXml(files[0], town);
  parsed.product = product;
  parsed.area = town.area;
  return parsed;
}

async function buildWeather(params) {
  const geohash = params.geohash;
  const warnings = [];

  let tz = params.tz;
  let lat = params.lat;
  let lon = params.lon;
  let place = null;
  const findStation = !(params.product && params.station) && !FORECAST_FEEDS[geohash];
  if (!tz || lat === null || lon === null || findStation) {
    try {
      const loc = await fromBom(BOM_API + "/locations/" + geohash, "location", LOOKUP_TTL);
      place = loc && loc.data;
      if (!tz) tz = place && place.timezone;
      if (lat === null && place) lat = num(place.latitude);
      if (lon === null && place) lon = num(place.longitude);
    } catch (e) {
      warnings.push(e.message);
    }
    if (!tz) {
      tz = "Australia/Melbourne";
      warnings.push("location: time zone unknown, assumed Australia/Melbourne");
    }
  }
  const local = localiser(tz);

  const feed = FORECAST_FEEDS[geohash];
  const jobs = {};
  if (feed) {
    jobs.xml = fetchPrecis(feed);
  } else {
    // The station product ("IDN60901") or the state name gives the state.
    const letter = params.product ? params.product.charAt(2) : STATE_LETTER[place && place.state];
    const at = lat !== null && lon !== null ? { lat: lat, lon: lon } : geohashCentre(geohash);
    jobs.xml = fetchTownForecast(letter, at.lat, at.lon);
    jobs.hourly = fromBom(BOM_API + "/locations/" + geohash.slice(0, -1) + "/forecasts/3-hourly",
                          "3-hourly forecast", FORECAST_TTL);
  }
  const fcBase = BOM_API + "/locations/" + geohash.slice(0, 6) + "/forecasts/";
  jobs.tempHourly = fromBom(fcBase + "hourly", "hourly temperature", FORECAST_TTL);
  jobs.temp3h = fromBom(fcBase + "3-hourly", "3-hourly temperature", FORECAST_TTL);
  if (params.product && params.station) {
    jobs.obs = fromBom(BOM_FWO + "/" + params.product + "/" + params.product + "." +
                       params.station + ".json", "observations", OBS_TTL)
      .catch((e) => {
        // no history file for this station: use the nearest one that has it
        if (lat === null || lon === null) throw e;
        const letter = params.product.charAt(2);
        return nearestObservations(Object.keys(STATE_LETTER).find((k) => STATE_LETTER[k] === letter), lat, lon);
      });
  } else {
    jobs.now = fromBom(BOM_API + "/locations/" + geohash + "/observations",
                       "current observation", OBS_TTL);
    if (findStation) {
      const at = lat !== null && lon !== null ? { lat: lat, lon: lon } : geohashCentre(geohash);
      jobs.obs = nearestObservations(place && place.state, at.lat, at.lon);
    }
  }

  if (!feed) {
    // other locations are BOM only
  } else if (lat !== null && lon !== null) {
    jobs.meteo = fromBom(OPEN_METEO + "?latitude=" + lat + "&longitude=" + lon +
      "&hourly=temperature_2m,relative_humidity_2m,pressure_msl,uv_index,wind_speed_10m" +
      "&past_days=" + HISTORY_DAYS + "&forecast_days=" + (FORECAST_DAYS + 1) +
      "&timezone=" + encodeURIComponent(tz), "gap-fill (Open-Meteo)", FORECAST_TTL);
  } else {
    warnings.push("gap-fill: no coordinates for this location");
  }

  const names = Object.keys(jobs);
  const settled = await Promise.allSettled(names.map((n) => jobs[n]));
  const got = {};
  names.forEach((n, i) => {
    if (settled[i].status === "fulfilled") got[n] = settled[i].value;
    else warnings.push(settled[i].reason.message);
  });

  let obs = null, daily = null, hourly = [], meteo = null, forecastSource = null;
  if (got.obs) {
    try { obs = readObservations(got.obs); } catch (e) { warnings.push(e.message); }
  }
  if (got.xml) {
    daily = got.xml;
    forecastSource = "BOM forecast file " + got.xml.product +
      (got.xml.area ? " (" + got.xml.area + ")" : "");
  } else if (got.daily) {
    try {
      daily = readDaily(got.daily, local);
      forecastSource = "BOM weather API";
      if (daily.warning) warnings.push(daily.warning);
    } catch (e) { warnings.push(e.message); }
  }
  if (got.hourly) {
    try { hourly = readThreeHourly(got.hourly, local); } catch (e) { warnings.push(e.message); }
  }

  const tempSeries = temperatureSeries(obs ? obs.rows : [],
    readThreeHourly(got.tempHourly, local), readThreeHourly(got.temp3h, local));

  if (got.meteo) {
    try { meteo = readOpenMeteo(got.meteo); } catch (e) { warnings.push(e.message); }
  }

  if (!obs && !daily && !meteo) {
    const err = new Error("BOM data unavailable - " + warnings.join("; "));
    err.warnings = warnings;
    throw err;
  }

  const today = local(new Date()).date;
  const first = addDays(today, -HISTORY_DAYS);
  const last = addDays(today, FORECAST_DAYS);

  const observed = obs ? groupObservations(obs.rows) : {};
  const forecast = {};
  if (daily) daily.days.forEach((d) => { forecast[d.date] = d; });

  const windForecast = {};
  hourly.forEach((h) => {
    (windForecast[h.date] || (windForecast[h.date] = [])).push(h.wind);
  });

  const days = [];
  const filledFields = {};
  for (let date = first; date <= last; date = addDays(date, 1)) {
    const o = observed[date];
    const f = forecast[date];
    const m = meteo && meteo.byDate[date];
    if (!o && !f && !m) continue;

    const temps = present([].concat(o ? o.temp : [], f ? [f.tempMax] : []));
    const lows = present([].concat(o ? o.temp : [], f ? [f.tempMin] : []));
    const windObs = o ? present(o.wind) : [];
    const windFc = present(windForecast[date] || []);

    const day = {
      date: date,
      temp: maxOf(temps),
      tempMin: minOf(lows),
      pressure: o ? mean(present(o.pressure)) : null,
      humidity: o ? mean(present(o.humidity)) : null,
      uv: f ? f.uv : null,
      wind: windObs.length ? mean(windObs) : mean(windFc),
      rainChance: f ? f.rainChance : null,
      readings: o ? o.count : 0,
      partial: !!o && date !== today && o.count < FULL_DAY_OBS,
      filled: []
    };

    // Open-Meteo only supplies values BOM did not.
    if (m) {
      const gap = {
        temp: maxOf(m.temp), tempMin: minOf(m.temp), pressure: mean(m.pressure),
        humidity: mean(m.humidity), uv: maxOf(m.uv), wind: mean(m.wind)
      };
      Object.keys(gap).forEach((k) => {
        if (day[k] === null && gap[k] !== null) {
          day[k] = gap[k];
          day.filled.push(k);
          filledFields[k] = true;
        }
      });
    }
    days.push(day);
  }

  // Current conditions: latest station reading, else BOM's current observation,
  // else the nearest 3-hourly forecast.
  let current = null;
  if (obs) {
    const r = obs.rows[obs.rows.length - 1];
    current = {
      temp: r.temp, humidity: r.humidity, pressure: r.pressure,
      wind: r.wind, windDir: r.dir, gust: r.gust,
      observedAt: r.date + " " + r.time, from: "station"
    };
  } else if (got.now && got.now.data) {
    const n = got.now.data;
    current = {
      temp: num(n.temp), humidity: num(n.humidity), pressure: null,
      wind: n.wind ? num(n.wind.speed_kilometre) : null,
      windDir: n.wind && n.wind.direction ? String(n.wind.direction) : null,
      gust: n.gust ? num(n.gust.speed_kilometre) : null,
      observedAt: null, from: "bom-current"
    };
  }
  if (!current || current.temp === null) {
    let best = null;
    hourly.forEach((h) => {
      if (!best || Math.abs(h.at - Date.now()) < Math.abs(best.at - Date.now())) best = h;
    });
    if (best) {
      current = Object.assign({
        humidity: null, pressure: null, gust: null, observedAt: null
      }, current || {}, {
        temp: best.temp, wind: best.wind, windDir: best.dir, from: "forecast"
      });
    }
  }
  if (current) {
    current.filled = [];
    const now = local(new Date());
    const hourNow = meteo && meteo.byHour[now.date + "T" + pad2(now.hour) + ":00"];
    if (hourNow) {
      ["pressure", "humidity", "wind"].forEach((k) => {
        if (current[k] === null || current[k] === undefined) {
          if (hourNow[k] !== null) { current[k] = hourNow[k]; current.filled.push(k); }
        }
      });
    }
  }
  const todayRow = days.filter((d) => d.date === today)[0];
  if (current) {
    current.uv = todayRow ? todayRow.uv : null;
    if (todayRow && todayRow.filled.indexOf("uv") >= 0) current.filled.push("uv");
  }

  const debug = !params.debug ? undefined : {
    asked: Object.keys(jobs),
    answered: Object.keys(got),
    bomForecastFile: got.xml ? { product: got.xml.product, issued: got.xml.issued, firstTwo: got.xml.days.slice(0, 2) } : null,
    bomDaily: got.daily ? { topLevelKeys: Object.keys(got.daily), firstTwo: (got.daily.data || []).slice(0, 2) } : null,
    bomThreeHourly: got.hourly ? { topLevelKeys: Object.keys(got.hourly), first: (got.hourly.data || []).slice(0, 1) } : null,
    bomObservations: got.obs && got.obs.observations ? { headerKeys: Object.keys((got.obs.observations.header || [{}])[0] || {}), rows: (got.obs.observations.data || []).length, newestRow: (got.obs.observations.data || [])[0] || null } : null,
    openMeteo: got.meteo && got.meteo.hourly ? { hours: (got.meteo.hourly.time || []).length, first: (got.meteo.hourly.time || [])[0] } : null
  };

  // The tide table is for Williamstown, so only Melbourne gets a tide.
  const tide = feed ? predictedTide(Date.now()) : null;
  if (feed && !tide) warnings.push("tide: no BOM table loaded for these dates");

  return {
    source: "Bureau of Meteorology",
    timezone: tz,
    utcOffset: utcOffset(tz),
    place: place ? { name: place.name, state: place.state } : null,
    station: obs ? obs.station : null,
    forecastSource: forecastSource,
    today: today,
    current: current,
    days: days,
    tempSeries: tempSeries,
    tide: tide,
    issued: {
      observations: obs ? obs.issued : null,
      forecast: daily ? daily.issued : null
    },
    gapFill: { source: "Open-Meteo", used: Object.keys(filledFields) },
    warnings: warnings,
    debug: debug
  };
}

// Town search over the weather stations in BOM's state observation files.
function geohashEncode(lat, lon, length) {
  const chars = "0123456789bcdefghjkmnpqrstuvwxyz";
  const latR = [-90, 90], lonR = [-180, 180];
  let hash = "", bits = 0, n = 0, even = true;
  while (hash.length < length) {
    const r = even ? lonR : latR;
    const mid = (r[0] + r[1]) / 2;
    const high = (even ? lon : lat) >= mid;
    r[high ? 0 : 1] = mid;
    n = n * 2 + (high ? 1 : 0);
    even = !even;
    if (++bits === 5) { hash += chars.charAt(n); bits = 0; n = 0; }
  }
  return hash;
}

const STATE_NAMES = { D: "NT", N: "NSW", Q: "QLD", S: "SA", T: "TAS", V: "VIC", W: "WA" };

function findStations(xml, letter, term) {
  const found = [];
  const re = /<station\b([^>]*)>/g;
  let m;
  while ((m = re.exec(xml))) {
    const name = xmlAttr(m[1], "description") || xmlAttr(m[1], "stn-name");
    if (!name || name.toLowerCase().indexOf(term) < 0) continue;
    const wmo = xmlAttr(m[1], "wmo-id");
    const lat = num(xmlAttr(m[1], "lat"));
    const lon = num(xmlAttr(m[1], "lon"));
    if (!/^\d{5,6}$/.test(wmo || "") || lat === null || lon === null) continue;
    found.push({
      name: name.replace(/&amp;/g, "&").replace(/&apos;/g, "'"),
      state: /canberra|tuggeranong/i.test(name) ? "ACT" : STATE_NAMES[letter],
      geohash: geohashEncode(lat, lon, 7),
      product: "ID" + letter + "60801",
      station: wmo,
      tz: xmlAttr(m[1], "tz") || "",
      lat: lat,
      lon: lon
    });
  }
  return found;
}

async function searchPlaces(q) {
  const term = q.toLowerCase();
  const letters = Object.keys(STATE_NAMES);
  const settled = await Promise.allSettled(letters.map((letter) =>
    fromBom(BOM_FWO + "/ID" + letter + "60920.xml", "station list", LOOKUP_TTL, true)));
  let found = [], answered = 0, problem = "";
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") {
      answered++;
      found = found.concat(findStations(r.value, letters[i], term));
    } else {
      problem = r.reason.message;
    }
  });
  if (!answered) throw new Error(problem);

  // names that start with the search text come first
  const rank = (p) => p.name.toLowerCase().indexOf(term) === 0 ? 0 : 1;
  found.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return { results: found.slice(0, 15) };
}

// ---------- routing ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS" && path.indexOf("/api/") === 0) {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (path === "/api/bom") {
      const q = url.searchParams;
      const geohash = (q.get("geohash") || "").toLowerCase();
      const product = q.get("product") || "";
      const station = q.get("station") || "";
      const tz = q.get("tz") || "";
      const lat = q.get("lat") === null ? null : num(q.get("lat"));
      const lon = q.get("lon") === null ? null : num(q.get("lon"));
      const debug = q.get("debug") === "1";

      if (!/^[0-9b-hjkmnp-z]{6,9}$/.test(geohash)) {
        return reply({ error: "geohash parameter missing or invalid" }, 400);
      }
      if ((product || station) &&
          !(/^ID[A-Z]\d{5}$/.test(product) && /^\d{5,6}$/.test(station))) {
        return reply({ error: "product/station parameters invalid" }, 400);
      }
      if ((q.get("lat") !== null && (lat === null || lat < -90 || lat > 90)) ||
          (q.get("lon") !== null && (lon === null || lon < -180 || lon > 180))) {
        return reply({ error: "lat/lon parameters invalid" }, 400);
      }
      if (tz && !validTimeZone(tz)) {
        return reply({ error: "tz parameter invalid" }, 400);
      }

      try {
        return reply(await buildWeather({ geohash, product, station, tz, lat, lon, debug }), 200, 300);
      } catch (e) {
        return reply({ error: e.message, warnings: e.warnings || [] }, 502);
      }
    }

    if (path === "/api/bom/search") {
      const term = (url.searchParams.get("q") || "").trim();
      if (term.length < 2 || term.length > 60) {
        return reply({ error: "search text must be 2 to 60 characters" }, 400);
      }
      try {
        return reply(await searchPlaces(term), 200, 3600);
      } catch (e) {
        return reply({ error: e.message }, 502);
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Dashboard files are not configured yet.", { status: 503 });
  }
};
