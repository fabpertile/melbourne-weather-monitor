// Cloudflare Worker: relays weather and city-search requests to Open-Meteo
// (so old browsers only need to trust this site's certificate) and serves
// the dashboard files.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

// Copy of the upstream response with CORS headers, so a page hosted on
// another address (for example github.io) is allowed to read it.
function withCors(response) {
  const out = new Response(response.body, response);
  Object.keys(CORS).forEach(function (name) {
    out.headers.set(name, CORS[name]);
  });
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Answer browser pre-flight checks for the API routes
    if (request.method === "OPTIONS" && url.pathname.indexOf("/api/") === 0) {
      return new Response(null, { status: 204, headers: CORS });
    }

    // Weather forecast proxy
    if (url.pathname === "/api/weather") {
      const upstream = new URL(
        "https://api.open-meteo.com/v1/forecast"
      );

      upstream.search = url.search;

      return withCors(await fetch(upstream.toString()));
    }

    // City search proxy
    if (url.pathname === "/api/geocode") {
      const upstream = new URL(
        "https://geocoding-api.open-meteo.com/v1/search"
      );

      upstream.search = url.search;

      return withCors(await fetch(upstream.toString()));
    }

    // Serve the dashboard
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response(
      "Dashboard files are not configured yet.",
      { status: 503 }
    );
  }
};
