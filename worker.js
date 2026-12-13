export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      if (request.method !== "GET") {
        return new Response("Method not allowed", {
          status: 405,
          headers: { Allow: "GET" }
        });
      }

      const supabaseUrl = env.SUPABASE_URL;
      const publishableKey = env.SUPABASE_PUBLISHABLE_KEY;

      if (!supabaseUrl || !publishableKey) {
        return Response.json(
          { ok: false, status: "configuration-needed" },
          { status: 503, headers: { "Cache-Control": "no-store" } }
        );
      }

      try {
        const response = await fetch(
          supabaseUrl.replace(/\\/$/, "") +
            "/rest/v1/draws?select=id&status=eq.open&limit=1",
          {
            headers: {
              apikey: publishableKey,
              Authorization: "Bearer " + publishableKey
            }
          }
        );

        return Response.json(
          { ok: response.ok, status: response.ok ? "connected" : "database-error" },
          {
            status: response.ok ? 200 : 502,
            headers: { "Cache-Control": "no-store" }
          }
        );
      } catch {
        return Response.json(
          { ok: false, status: "database-unreachable" },
          { status: 502, headers: { "Cache-Control": "no-store" } }
        );
      }
    }

    return env.ASSETS.fetch(request);
  }
};
