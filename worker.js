const ALLOWED_ORIGINS = new Set([
  "https://classicpage.in",
  "https://www.classicpage.in"
]);

function jsonResponse(body, status, origin = "") {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Vary": "Origin"
  });
  if (ALLOWED_ORIGINS.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type");
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function safeError(message) {
  const errors = {
    invalid_request: [400, "Please check the details and try again."],
    invalid_coupon_code: [400, "One or more coupon numbers are invalid."],
    duplicate_coupon: [400, "Remove repeated coupon numbers."],
    draw_not_open: [409, "This draw is not open for reservations."],
    capacity_reached: [409, "This draw has reached its coupon limit."],
    coupon_unavailable: [409, "One or more selected coupons are no longer available."],
    invalid_agent_code: [400, "The agent referral code is invalid."],
    payment_route_not_configured: [503, "The payment route is not configured."],
    invalid_price_configuration: [503, "Pricing is not configured for this draw."]
  };
  return errors[message] || [502, "The order could not be reserved. Please try again later."];
}

async function verifyTurnstile(token, secret, request) {
  const form = new URLSearchParams({ secret, response: token });
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) form.set("remoteip", ip);

  const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form
  });
  if (!response.ok) return false;

  const result = await response.json();
  return result.success === true &&
    (result.hostname === "classicpage.in" || result.hostname === "www.classicpage.in");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";

    if (url.pathname === "/api/health") {
      if (request.method !== "GET") {
        return jsonResponse({ ok: false, status: "method-not-allowed" }, 405, origin);
      }

      const supabaseUrl = env.SUPABASE_URL;
      const publishableKey = env.SUPABASE_PUBLISHABLE_KEY;
      if (!supabaseUrl || !publishableKey) {
        return jsonResponse({ ok: false, status: "configuration-needed" }, 503, origin);
      }

      try {
        const baseUrl = supabaseUrl.endsWith("/") ? supabaseUrl.slice(0, -1) : supabaseUrl;
        const response = await fetch(
          baseUrl + "/rest/v1/draws?select=id&status=eq.open&limit=1",
          { headers: { apikey: publishableKey } }
        );
        return jsonResponse(
          { ok: response.ok, status: response.ok ? "connected" : "database-error" },
          response.ok ? 200 : 502,
          origin
        );
      } catch {
        return jsonResponse({ ok: false, status: "database-unreachable" }, 502, origin);
      }
    }

    if (url.pathname === "/api/orders") {
      if (request.method === "OPTIONS") {
        if (!ALLOWED_ORIGINS.has(origin)) return jsonResponse({ error: "origin-not-allowed" }, 403, origin);
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
            "Access-Control-Max-Age": "600",
            "Vary": "Origin"
          }
        });
      }

      if (request.method !== "POST") {
        return jsonResponse({ error: "method-not-allowed" }, 405, origin);
      }
      if (!ALLOWED_ORIGINS.has(origin)) {
        return jsonResponse({ error: "origin-not-allowed" }, 403, origin);
      }
      if (env.ORDER_API_ENABLED !== "true") {
        return jsonResponse({ error: "checkout-closed" }, 503, origin);
      }
      if (!env.SUPABASE_URL || !env.SUPABASE_SECRET_KEY || !env.TURNSTILE_SECRET_KEY) {
        return jsonResponse({ error: "backend-configuration-needed" }, 503, origin);
      }
      if (!(request.headers.get("Content-Type") || "").toLowerCase().includes("application/json")) {
        return jsonResponse({ error: "json-required" }, 415, origin);
      }

      const contentLength = Number(request.headers.get("Content-Length") || 0);
      if (contentLength > 512000) {
        return jsonResponse({ error: "request-too-large" }, 413, origin);
      }

      let body;
      try {
        const raw = await request.text();
        if (raw.length > 512000) return jsonResponse({ error: "request-too-large" }, 413, origin);
        body = JSON.parse(raw);
      } catch {
        return jsonResponse({ error: "invalid-json" }, 400, origin);
      }

      const fullName = typeof body.fullName === "string" ? body.fullName.trim() : "";
      const mobile = typeof body.mobile === "string" ? body.mobile.trim() : "";
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const drawNumber = Number(body.drawNumber);
      const couponCodes = Array.isArray(body.couponCodes)
        ? body.couponCodes.map(code => typeof code === "string" ? code.trim().toUpperCase() : "")
        : [];
      const agentCode = typeof body.agentCode === "string" && body.agentCode.trim()
        ? body.agentCode.trim().toUpperCase()
        : null;
      const idempotencyKey = typeof body.idempotencyKey === "string"
        ? body.idempotencyKey.trim()
        : "";
      const turnstileToken = typeof body.turnstileToken === "string"
        ? body.turnstileToken.trim()
        : "";

      if (
        fullName.length < 2 || fullName.length > 80 ||
        !/^[6-9][0-9]{9}$/.test(mobile) ||
        (email && (email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) ||
        !Number.isInteger(drawNumber) || drawNumber < 1 || drawNumber > 999 ||
        couponCodes.length < 1 || couponCodes.length > 10000 ||
        couponCodes.some(code => !/^[A-Z][0-9]{1,4}$/.test(code)) ||
        new Set(couponCodes).size !== couponCodes.length ||
        (agentCode && !/^[A-Z0-9_-]{2,32}$/.test(agentCode)) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey) ||
        !turnstileToken
      ) {
        return jsonResponse({ error: "invalid-request" }, 400, origin);
      }

      let captchaValid = false;
      try {
        captchaValid = await verifyTurnstile(turnstileToken, env.TURNSTILE_SECRET_KEY, request);
      } catch {
        captchaValid = false;
      }
      if (!captchaValid) return jsonResponse({ error: "captcha-failed" }, 403, origin);

      try {
        const baseUrl = env.SUPABASE_URL.endsWith("/") ? env.SUPABASE_URL.slice(0, -1) : env.SUPABASE_URL;
        const response = await fetch(baseUrl + "/rest/v1/rpc/reserve_order_v1", {
          method: "POST",
          headers: {
            apikey: env.SUPABASE_SECRET_KEY,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            p_idempotency_key: idempotencyKey,
            p_draw_number: drawNumber,
            p_full_name: fullName,
            p_mobile: mobile,
            p_email: email || null,
            p_coupon_codes: couponCodes,
            p_agent_code: agentCode
          })
        });

        if (!response.ok) {
          let message = "";
          try {
            const failure = await response.json();
            message = typeof failure.message === "string" ? failure.message : "";
          } catch {}
          const [status, friendly] = safeError(message);
          return jsonResponse({ error: friendly }, status, origin);
        }

        const result = await response.json();
        if (
          !result ||
          !["odd", "even"].includes(result.payment_route) ||
          typeof result.payment_upi_id !== "string" ||
          !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(result.payment_upi_id) ||
          !Number.isInteger(result.amount_paise) ||
          typeof result.order_code !== "string"
        ) {
          return jsonResponse({ error: "payment-route-unavailable" }, 502, origin);
        }

        const paymentUri = new URL("upi://pay");
        paymentUri.searchParams.set("pa", result.payment_upi_id);
        paymentUri.searchParams.set("am", (result.amount_paise / 100).toFixed(2));
        paymentUri.searchParams.set("cu", "INR");
        paymentUri.searchParams.set("tr", result.order_code);
        paymentUri.searchParams.set("tn", "Classic Page " + result.order_code);

        return jsonResponse({
          ...result,
          payment_uri: paymentUri.toString(),
          payment_note: "Payment is pending and has not been independently verified."
        }, 201, origin);
      } catch {
        return jsonResponse({ error: "order-service-unavailable" }, 502, origin);
      }
    }

    return env.ASSETS.fetch(request);
  }
};
