const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const MAX_PROMPT_CHARS = 35000;

const HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff"
};

function jsonResponse(statusCode, payload) {
  return {
    statusCode,
    headers: HEADERS,
    body: JSON.stringify(payload)
  };
}

function parseModelJson(rawText) {
  const cleaned = String(rawText || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const parsed = JSON.parse(cleaned);
  if (parsed && !Array.isArray(parsed) && typeof parsed === "object") {
    if (Array.isArray(parsed.items)) return parsed.items;
    for (const val of Object.values(parsed)) {
      if (Array.isArray(val)) return val;
    }
  }
  return parsed;
}

async function callGeminiModel(model, prompt, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(`${GEMINI_BASE}/${model}:generateContent`, {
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

    return parseModelJson(candidateText);
  } finally {
    clearTimeout(timer);
  }
}

async function callGroqModel(model, prompt, apiKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8500);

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

    return parseModelJson(candidateText);
  } finally {
    clearTimeout(timer);
  }
}

exports.handler = async (event) => {
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const groqKey = (process.env.GROQ_API_KEY || "").trim();

  if (event.httpMethod === "GET") {
    if (!geminiKey && !groqKey) {
      return jsonResponse(503, {
        ok: false,
        gemini: false,
        groq: false,
        error: "Add GEMINI_API_KEY or GROQ_API_KEY in Netlify Keys and secrets."
      });
    }
    return jsonResponse(200, {
      ok: true,
      gemini: Boolean(geminiKey),
      groq: Boolean(groqKey)
    });
  }

  if (event.httpMethod !== "POST") {
    return jsonResponse(405, { ok: false, error: "Method not allowed." });
  }

  if (!geminiKey && !groqKey) {
    return jsonResponse(503, {
      ok: false,
      error: "Server missing API keys. Add GEMINI_API_KEY and GROQ_API_KEY in Netlify."
    });
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch (_) {
    return jsonResponse(400, { ok: false, error: "Invalid JSON request body." });
  }

  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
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

  // 1. Primary Engine: Google Gemini (automatically resumes once quota resets)
  if (geminiKey && !skipGemini) {
    const geminiModels =
      tier === "quick"
        ? ["gemini-2.5-flash-lite", "gemini-3.5-flash-lite", "gemini-4-hydrogen"]
        : ["gemini-2.5-flash", "gemini-4-hydrogen", "gemini-3.8-flash", "gemini-2.5-flash-lite"];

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
        if ([404, 500, 503].includes(err.status) || err.name === "AbortError") {
          continue;
        }
        break;
      }
    }
  }

  // 2. Automatic Backup Engine: Groq (used seamlessly when Gemini hits quota)
  if (groqKey) {
    const groqModels =
      tier === "quick"
        ? ["openai/gpt-oss-20b", "meta-llama/llama-4-scout-17b-16e-instruct"]
        : ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "openai/gpt-oss-20b"];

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
        if ([400, 404, 429, 500, 503].includes(err.status) || err.name === "AbortError") {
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
        ? "Both Gemini and Groq free-tier limits are temporarily full. Wait 30 seconds and retry."
        : lastError?.message || "AI generation failed."
  });
};
