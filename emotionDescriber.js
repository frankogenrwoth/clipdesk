// Usage:  GEMINI_API_KEY=... node emotionDescriber.js "A lone runner climbs a foggy hill at dawn"
// Module: import { describeEmotion } from "./emotionDescriber.js";
// Requires Node 18+. No dependencies.

import { SYSTEM_PROMPT, buildUserPrompt } from "./prompt.js";
import { fileURLToPath } from "node:url";

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

export async function describeEmotion(description) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("Set GEMINI_API_KEY.");
  if (!description?.trim()) throw new Error("Description is empty.");

  const res = await fetch(URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [
        {
          role: "user",
          parts: [{ text: buildUserPrompt(description.trim()) }],
        },
      ],
      generationConfig: {
        temperature: 0.7,
        responseMimeType: "application/json",
      },
    }),
  });
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${await res.text()}`);

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? "")
    .join("");
  if (!text) throw new Error("Empty response from model.");
  const out = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim());

  // The string you embed: scene + feeling + narration-style lines.
  out.embedding_text = [
    `Scene: ${description.trim()}`,
    `Feeling: ${out.emotional_description}`,
    `Emotions: ${out.emotions.join(", ")}.`,
    `Fits narration like: ${out.narration_fit.join(" / ")}`,
  ].join("\n");
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  describeEmotion(process.argv.slice(2).join(" "))
    .then((r) => console.log(JSON.stringify(r, null, 2)))
    .catch((e) => (console.error(e.message), process.exit(1)));
}
