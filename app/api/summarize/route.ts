import { NextRequest, NextResponse } from "next/server";
import type { HFItem } from "@/lib/hf";
import { isDemo, demoHFSummary } from "@/lib/demo";
import { llmAuthHeaders } from "@/lib/llmAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SYSTEM = `You are a concise technical editor. Given metadata about a HuggingFace release, output STRICT JSON with one field:
{
  "summary": "<one short English fragment>"
}
Rules:
- summary: one short fragment describing WHAT IT DOES, max 14 words. The UI already shows the author/name above the summary, so DO NOT repeat the model name, author name, or the word "model"/"dataset"/"space" unless it is essential. Just describe the function. Good: "chat finetune trained on multilingual data", "image-to-video diffusion with camera control", "curated Spanish RAG eval set". Bad: "Foo-Bar is a chat model finetuned on…" (repeats name), "This model is a…" (filler).
- Facts only. State a parameter count ONLY when the input gives "Parameters", and use that exact figure. State a quantization (e.g. 4-bit, FP8, GGUF) or a base model ONLY when the input names it. Never guess sizes, benchmarks or capabilities from the name. With little input, write less: a vaguer true fragment beats a specific false one.
- Start with the substantive detail, not with "a", "the", "this is", or the name.
- If the input says this is an UPDATE (not a new release), lead with what changed, paraphrasing the commit title and adding nothing it doesn't say. A generic title like "Update README.md" means only "model card updated". Still do not repeat the repo name.
- Do not include any other text, markdown, or code fences. JSON only.`;

/** Sampling params some backends (e.g. vLLM diffusion models) reject with a
 *  400. When they do, the error body names them — we strip the named ones and
 *  retry. Only params we actually send need appear here. */
const SAMPLING_PARAMS = [
  "temperature",
  "min_p",
  "seed",
  "min_tokens",
  "logit_bias",
  "bad_words",
  "allowed_token_ids",
] as const;

interface SummarizeBody {
  item: HFItem;
  llmUrl?: string;
  llmModel?: string;
  llmKey?: string;
}

/** 2779931837184 → "2.8T", 7615616512 → "7.6B", 494032768 → "494M". */
function formatParams(n: number): string {
  const units: [number, string][] = [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
  ];
  for (const [size, unit] of units) {
    if (n >= size) {
      const v = n / size;
      return `${v >= 100 ? Math.round(v) : Number(v.toFixed(1))}${unit}`;
    }
  }
  return String(n);
}

function buildUserPrompt(item: HFItem): string {
  const lines = [
    `Kind: ${item.kind}`,
    `Author: ${item.author}`,
    `Name: ${item.name}`,
  ];
  if (item.pipeline) lines.push(`Pipeline: ${item.pipeline}`);
  if (item.params) lines.push(`Parameters: ${formatParams(item.params)}`);
  if (item.baseModel) lines.push(`Base model: ${item.baseModel}`);
  if (item.tags && item.tags.length) lines.push(`Tags: ${item.tags.slice(0, 12).join(", ")}`);
  if (item.description) lines.push(`HF description: ${item.description.slice(0, 500)}`);
  if (item.isUpdate) {
    lines.push("Event: UPDATE to an existing repo (not a brand-new release)");
    if (item.lastCommit) lines.push(`Last commit: ${item.lastCommit}`);
    if (item.lastCommitBy) lines.push(`Pushed by: ${item.lastCommitBy}`);
  } else {
    lines.push("Event: NEW release");
  }
  return lines.join("\n");
}

function extractJSON(text: string): { summary?: string } {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // best-effort: extract the first {...} block
    const m = trimmed.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        // ignore
      }
    }
  }
  return {};
}

async function discoverModel(llmUrl: string, llmKey?: string): Promise<string | undefined> {
  try {
    const modelsUrl = llmUrl.replace(/\/chat\/completions\/?$/, "/models");
    const res = await fetch(modelsUrl, {
      headers: llmAuthHeaders(llmKey),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { data?: { id?: string }[] };
    return data.data?.[0]?.id;
  } catch {
    return undefined;
  }
}

export async function POST(req: NextRequest) {
  try {
    const { item, llmUrl, llmModel, llmKey } = (await req.json()) as SummarizeBody;
    if (!item) return NextResponse.json({ error: "item required" }, { status: 400 });
    if (isDemo()) return NextResponse.json(demoHFSummary(item));
    if (!llmUrl) return NextResponse.json({ error: "llmUrl required" }, { status: 400 });

    const model = llmModel?.trim() || (await discoverModel(llmUrl, llmKey));
    if (!model) {
      return NextResponse.json({ error: "no model configured or discoverable" }, { status: 400 });
    }

    // Sampling params live in a mutable object so we can strip the ones a
    // given backend rejects and retry. `temperature` is the usual offender:
    // reasoning backends (Qwen3 & co.) want it, but diffusion models served
    // through the same vLLM (e.g. diffusiongemma) 400 on it — along with
    // min_p/seed/min_tokens/logit_bias/bad_words/allowed_token_ids. We only
    // send `temperature` from that set, so dropping it clears the 400.
    const params: Record<string, unknown> = {
      model,
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: buildUserPrompt(item) },
      ],
      temperature: 0.3,
      max_tokens: 4096,
      stream: false,
      // This task wants a 14-word fragment, not a reasoning trace. Reasoning
      // backends (Qwen3 & co. behind vLLM) otherwise burn the whole token
      // budget in `reasoning_content` and leave `message.content` empty on a
      // `finish_reason: "length"` — the summary then silently fails. Turning
      // thinking off makes the call both reliable and several times faster.
      chat_template_kwargs: { enable_thinking: false },
      reasoning_effort: "none",
    };

    const callUpstream = () =>
      fetch(llmUrl, {
        method: "POST",
        headers: { "content-type": "application/json", ...llmAuthHeaders(llmKey) },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(120_000),
      });

    let upstream = await callUpstream();

    // Some backends reject sampling params they don't support with a 400 that
    // names the offending fields. Strip whatever it names and retry once, so a
    // model swap on the same endpoint doesn't silently break summaries.
    if (upstream.status === 400) {
      const body = await upstream.text().catch(() => "");
      const stripped = SAMPLING_PARAMS.filter(
        (p) => p in params && body.includes(p)
      );
      if (stripped.length) {
        for (const p of stripped) delete params[p];
        console.warn(
          `[summarize] retrying without unsupported params [${stripped.join(", ")}] for ${item.author}/${item.name}`
        );
        upstream = await callUpstream();
      } else {
        console.error(`[summarize] LLM 400 for ${item.author}/${item.name}: ${body.slice(0, 200)}`);
        return NextResponse.json(
          { error: `LLM 400: ${body.slice(0, 200)}` },
          { status: 502 }
        );
      }
    }

    if (!upstream.ok) {
      const body = await upstream.text().catch(() => "");
      console.error(`[summarize] LLM ${upstream.status} for ${item.author}/${item.name}: ${body.slice(0, 200)}`);
      return NextResponse.json(
        { error: `LLM ${upstream.status}: ${body.slice(0, 200)}` },
        { status: 502 }
      );
    }
    const data = (await upstream.json()) as {
      choices?: {
        finish_reason?: string;
        message?: { content?: string; reasoning_content?: string };
      }[];
    };
    const choice = data.choices?.[0];
    const msg = choice?.message ?? {};
    // Reasoning backends put the answer in `content` but, when they run out of
    // budget mid-thought (`finish_reason: "length"`), `content` is empty while
    // `reasoning_content` holds the trace. Fall back to the trace so a partial
    // JSON blob there can still be salvaged instead of silently failing.
    const content = msg.content?.trim() || msg.reasoning_content?.trim() || "";
    const parsed = extractJSON(content);
    const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
    if (!summary) {
      console.error(
        `[summarize] unusable output for ${item.author}/${item.name} (finish=${choice?.finish_reason}): ${content.slice(0, 200)}`
      );
      return NextResponse.json(
        { error: "LLM returned unusable output", finish: choice?.finish_reason, raw: content.slice(0, 300) },
        { status: 502 }
      );
    }
    return NextResponse.json({ summary });
  } catch (err) {
    const message = err instanceof Error ? err.message : "unknown error";
    console.error(`[summarize] error: ${message}`);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
