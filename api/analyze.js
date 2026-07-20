// Undertone — serverless backend for Vercel (Gemini free tier)
// Tries several current Gemini models in order, so a retired model name
// never breaks the app again.

const hits = new Map(); // ip -> { count, windowStart }
const WINDOW_MS = 60 * 60 * 1000; // 1 hour
const MAX_PER_WINDOW = 25;        // 25 reads per hour per IP

const MODELS = [
  "gemini-3.5-flash",
  "gemini-3-flash",
  "gemini-3.1-flash-lite",
  "gemini-flash-latest",
  "gemini-2.5-flash",
];

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  // --- simple rate limit ---
  const ip = (req.headers["x-forwarded-for"] || "unknown").split(",")[0].trim();
  const now = Date.now();
  const entry = hits.get(ip) || { count: 0, windowStart: now };
  if (now - entry.windowStart > WINDOW_MS) {
    entry.count = 0;
    entry.windowStart = now;
  }
  entry.count++;
  hits.set(ip, entry);
  if (entry.count > MAX_PER_WINDOW) {
    return res.status(429).json({ error: "Slow down a little — try again in a bit." });
  }

  try {
    const { messages } = req.body || {};
    if (!Array.isArray(messages) || !messages.length) {
      return res.status(400).json({ error: "Missing message" });
    }
    const prompt = String(messages[0].content || "");

    let lastError = "The AI didn't answer. Try again.";

    for (const model of MODELS) {
      const upstream = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" +
          model +
          ":generateContent?key=" +
          process.env.GEMINI_API_KEY,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }
      );

      const data = await upstream.json();

      if (upstream.ok) {
        const text =
          (((data.candidates || [])[0] || {}).content || {}).parts
            ?.map((p) => p.text || "")
            .join("\n") || "";
        if (text) {
          return res.status(200).json({ content: [{ type: "text", text }] });
        }
        lastError = "The AI sent back an empty answer. Try again.";
        continue;
      }

      lastError =
        (data && data.error && data.error.message) || "Error " + upstream.status;

      // Model missing/retired/no access? -> try the next one in the list.
      if (upstream.status === 404 || /not (available|found|supported)/i.test(lastError)) {
        continue;
      }
      // Any other error (bad key, over quota) applies to every model — stop and report it.
      return res.status(upstream.status).json({ error: lastError });
    }

    return res.status(502).json({ error: lastError });
  } catch (err) {
    return res.status(500).json({ error: "Something went wrong. Try again." });
  }
}
