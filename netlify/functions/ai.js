const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_PROMPT_CHARS = 35000;
const MAX_BODY_BYTES = 65536;

const HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store, no-cache, must-revalidate",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'"
};

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: HEADERS,
    body: JSON.stringify(payload)
  };
}

function safeParseJson(rawText) {
  const cleaned = String(rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const parsed = JSON.parse(cleaned, (k, v) =>
    k === "__proto__" || k === "constructor" || k === "prototype" ? undefined : v
  );
  if (parsed && !Array.isArray(parsed) && typeof parsed === "object") {
    if (Array.isArray(parsed.items)) return parsed.items;
    for (const val of Object.values(parsed)) {
      if (Array.isArray(val)) return val;
    }
  }
  return parsed;
}

function sanitizePrompt(input) {
  if (typeof input !== "string") return "";
  // Strip null bytes and non-printable control characters except tab/newline/carriage-return
  return input.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").trim();
}

async function callGeminiModel(model, prompt, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);

  try {
    const res = await fetch(`${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.2
        }
      }),
      signal: controller.signal
    });

    const bodyText = await res.text();
    let payload = null;
    try {
      payload = JSON.parse(bodyText);
    } catch (_) {}

    if (!res.ok) {
      const apiMsg = payload?.error?.message || `Gemini HTTP ${res.status}`;
      const err = new Error(apiMsg);
      err.status = res.status;
      throw err;
    }

    const candidateText = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!candidateText) {
      throw new Error("Empty response returned by Gemini.");
    }

    const data = safeParseJson(candidateText);
    if (!Array.isArray(data)) {
      throw new Error("Gemini returned non-array JSON.");
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function callGroqModel(model, prompt, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);

  try {
    const res = await fetch(GROQ_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              'You are a precise academic assistant. Always respond with a valid JSON object containing a single key "items" whose value is the exact JSON array requested by the user.'
          },
          {
            role: "user",
            content: prompt
          }
        ]
      }),
      signal: controller.signal
    });

    const bodyText = await res.text();
    let payload = null;
    try {
      payload = JSON.parse(bodyText);
    } catch (_) {}

    if (!res.ok) {
      const apiMsg = payload?.error?.message || `Groq HTTP ${res.status}`;
      const err = new Error(apiMsg);
      err.status = res.status;
      throw err;
    }

    const candidateText = payload?.choices?.[0]?.message?.content;
    if (!candidateText) {
      throw new Error("Empty response returned by Groq.");
    }

    const data = safeParseJson(candidateText);
    if (!Array.isArray(data)) {
      throw new Error("Groq returned non-array JSON.");
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

exports.handler = async (event) => {
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const groqKey = (process.env.GROQ_API_KEY || "").trim();

  // Same-origin enforcement against cross-site request abuse
  const origin = (event.headers?.origin || event.headers?.Origin || "").trim();
  const host = (event.headers?.host || event.headers?.Host || "").trim();
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host) {
        return jsonResponse(403, { ok: false, error: "Cross-origin requests are not permitted." });
      }
    } catch (_) {
      return jsonResponse(400, { ok: false, error: "Invalid Origin header." });
    }
  }

  if (event.httpMethod === "GET") {
    if (!geminiKey && !groqKey) {
      return jsonResponse(503, {
        ok: false,
        gemini: false,
        groq: false,
        error: "Add GEMINI_API_KEY or GROQ_API_KEY in Netlify Environment Variables."
      });
    }
    return jsonResponse(200, {
      ok: true,
      gemini: Boolean(geminiKey),
      groq: Boolean(groqKey),
      priority: ["Gemini", "Groq"]
    });
  }

  if (event.httpMethod !== "POST") {
    return jsonResponse(405, { ok: false, error: "Method not allowed." });
  }

  const contentType = (event.headers?.["content-type"] || event.headers?.["Content-Type"] || "").toLowerCase();
  if (!contentType.includes("application/json")) {
    return jsonResponse(415, { ok: false, error: "Content-Type must be application/json." });
  }

  if (!geminiKey && !groqKey) {
    return jsonResponse(503, {
      ok: false,
      error: "Server missing API keys. Add GEMINI_API_KEY and GROQ_API_KEY in Netlify."
    });
  }

  const rawBody = event.body || "";
  if (rawBody.length > MAX_BODY_BYTES) {
    return jsonResponse(413, { ok: false, error: "Request payload too large." });
  }

  let body;
  try {
    body = JSON.parse(rawBody, (k, v) =>
      k === "__proto__" || k === "constructor" || k === "prototype" ? undefined : v
    );
  } catch (_) {
    return jsonResponse(400, { ok: false, error: "Invalid JSON request body." });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { ok: false, error: "Request body must be a JSON object." });
  }

  const prompt = sanitizePrompt(body.prompt);
  const tier = body.tier === "quick" ? "quick" : "default";
  const skipGemini = Boolean(body.skipGemini);

  if (!prompt) {
    return jsonResponse(400, { ok: false, error: "Prompt is required." });
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    return jsonResponse(413, {
      ok: false,
      error: `Prompt exceeds maximum allowed length (${MAX_PROMPT_CHARS} characters).`
    });
  }

  let geminiRateLimited = false;
  let lastError = null;

  // 1. FIRST PRIORITY: Google Gemini (2026 GA models)
  if (geminiKey && !skipGemini) {
    const geminiModels =
      tier === "quick"
        ? ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite", "gemini-4-hydrogen"]
        : ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash-lite"];

    for (const model of geminiModels) {
      try {
        const data = await callGeminiModel(model, prompt, geminiKey);
        return jsonResponse(200, {
          ok: true,
          data,
          provider: "Gemini",
          model
        });
      } catch (err) {
        lastError = err;
        if (err.status === 429) {
          geminiRateLimited = true;
          continue;
        }
        if ([400, 404, 500, 502, 503].includes(err.status) || err.name === "AbortError" || err instanceof SyntaxError) {
          continue;
        }
        break;
      }
    }
  }

  // 2. SECOND PRIORITY (AUTOMATIC BACKUP): Groq
  if (groqKey) {
    const groqModels =
      tier === "quick"
        ? ["llama-3.1-8b-instant", "openai/gpt-oss-20b"]
        : ["llama-3.3-70b-versatile", "openai/gpt-oss-120b", "llama-3.1-8b-instant"];

    for (const model of groqModels) {
      try {
        const data = await callGroqModel(model, prompt, groqKey);
        return jsonResponse(200, {
          ok: true,
          data,
          provider: "Groq",
          model,
          geminiRateLimited
        });
      } catch (err) {
        lastError = err;
        if ([400, 404, 429, 500, 502, 503].includes(err.status) || err.name === "AbortError" || err instanceof SyntaxError) {
          continue;
        }
        break;
      }
    }
  }

  const status = lastError?.status === 429 ? 429 : 502;
  return jsonResponse(status, {
    ok: false,
    geminiRateLimited,
    error:
      status === 429
        ? "Both Gemini and Groq rate limits are temporarily full. Please wait 30 seconds and try again."
        : "AI service could not complete the request right now. Please try again."
  });
};
