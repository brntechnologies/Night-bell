// LLM providers. Keys are read from environment variables only and are never logged.
// LLM_PROVIDER = auto (default) | groq | gemini | rules
import { TOOL_DEFINITIONS } from "./tools.ts";
import { PRE_ACK_INSTRUCTION } from "./ack-wording.ts";
import { knowledgePrompt, relevantKnowledgePrompt } from "./knowledge.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  thoughtSignature?: string;
}

export interface StreamResult {
  text: string;
  toolCalls: ToolCall[];
}

export interface LLMProvider {
  name: string;
  model: string;
  stream(messages: ChatMessage[], onToken: (t: string) => void, signal: AbortSignal): Promise<StreamResult>;
}

export class LLMError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/** Parse an OpenAI-style SSE stream, forwarding content tokens as they arrive. */
export async function parseOpenAIStream(body: ReadableStream<Uint8Array>, onToken: (t: string) => void): Promise<StreamResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let text = "";
  const calls = new Map<number, ToolCall>();
  const handleLine = (line: string) => {
    const l = line.trim();
    if (!l.startsWith("data:")) return;
    const payload = l.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let json: any;
    try { json = JSON.parse(payload); } catch { return; }
    const delta = json.choices?.[0]?.delta;
    if (!delta) return;
    if (typeof delta.content === "string" && delta.content.length) {
      text += delta.content;
      onToken(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        const cur = calls.get(idx) ?? { id: tc.id ?? `call_${idx}`, type: "function" as const, function: { name: "", arguments: "" } };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        calls.set(idx, cur);
      }
    }
  };
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      handleLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf) handleLine(buf);
  return { text, toolCalls: [...calls.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]) };
}

/** Concise, non-secret warning so server logs show why a provider fell back. Never includes keys. */
export function warnProviderFailure(provider: string, model: string, status: number | undefined, type: string): void {
  console.warn(`[nightbell] ${provider} (${model}) failed: ${status ? `HTTP ${status}` : "no HTTP response"}, ${type}`);
}

/** Pull a short error type/code and safe reason out of a provider error body without echoing secrets. */
export function errorTypeFromBody(body: string): string {
  try {
    const j = JSON.parse(body);
    const e = j?.error ?? j;
    const code = [
      typeof e?.code === "string" ? e.code : undefined,
      typeof e?.type === "string" ? e.type : undefined,
      typeof e?.status === "string" ? e.status : undefined,
    ].find((v): v is string => Boolean(v && v.length <= 60));
    const rawMsg = typeof e?.message === "string" ? e.message.replace(/\s+/g, " ").trim() : "";
    const safeMsg = rawMsg.replace(/(?:AIza|gsk_|sk-)[A-Za-z0-9_-]{8,}/g, "[redacted]").slice(0, 120);
    if (code && safeMsg) return `${code}: ${safeMsg}`;
    if (code) return code;
    if (safeMsg) return safeMsg;
  } catch { /* not JSON */ }
  return "request_failed";
}

/** Ensure every provider request carries the community knowledge exactly once. */
export function withCommunityKnowledge(messages: ChatMessage[], compact = false): ChatMessage[] {
  const grounded = groundedMessages(messages, compact);
  if (grounded.some(m => m.role === "system" && m.content?.includes(PRE_ACK_INSTRUCTION))) return grounded;
  const first = grounded.findIndex(m => m.role === "system");
  if (first < 0) return [{ role: "system", content: PRE_ACK_INSTRUCTION }, ...grounded];
  return grounded.map((m, i) => i === first ? { ...m, content: (m.content ?? "") + "\n" + PRE_ACK_INSTRUCTION } : m);
}

function groundedMessages(messages: ChatMessage[], compact = false): ChatMessage[] {
  const recentUser = messages
    .filter((m) => m.role === "user")
    .slice(-2)
    .map((m) => m.content ?? "")
    .join(" ")
    .trim();
  const informational = messages.some((m) => m.role === "system" && /informational conversation turn/i.test(m.content ?? ""));
  const knowledge = compact ? relevantKnowledgePrompt(recentUser, informational ? 4 : 2) : knowledgePrompt();
  const first = messages.findIndex((m) => m.role === "system");
  if (compact) {
    // The agent stores the full knowledge in its system prompt; swap it for the compact per-turn copy instead of appending.
    const full = knowledgePrompt();
    if (messages.some((m) => m.role === "system" && m.content?.includes(full))) {
      return messages.map((m) => m.role === "system" && m.content?.includes(full) ? { ...m, content: m.content.replace(full, knowledge) } : m);
    }
  }
  if (messages.some((m) => m.role === "system" && m.content?.includes(knowledge))) return messages;
  if (first < 0) return [{ role: "system", content: knowledge }, ...messages];
  return messages.map((m, i) => i === first ? { ...m, content: (m.content ?? "") + "\n\n" + knowledge } : m);
}

/** Build a strictly valid Gemini v1beta payload (combined systemInstruction, alternating roles, non-empty parts, thought signatures). */
export function buildGeminiRequest(messages: ChatMessage[], model = "gemini-3.5-flash-lite") {
  const informational = messages.some((m) => m.role === "system" && /informational conversation turn/i.test(m.content ?? ""));
  const systemText = messages
    .filter((m) => m.role === "system" && typeof m.content === "string" && m.content.trim().length > 0)
    .map((m) => m.content!.trim())
    .join("\n\n");

  const contents: Array<{ role: "user" | "model"; parts: any[] }> = [];
  const pushTurn = (role: "user" | "model", rawParts: any[]) => {
    const parts = rawParts.filter((p) => {
      if (!p || typeof p !== "object") return false;
      if ("text" in p) return typeof p.text === "string" && p.text.length > 0;
      return true;
    });
    if (!parts.length) return;
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  };

  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      if (typeof m.content === "string" && m.content.trim().length > 0) {
        pushTurn("user", [{ text: m.content }]);
      }
    } else if (m.role === "assistant") {
      const parts: any[] = [];
      if (typeof m.content === "string" && m.content.trim().length > 0) {
        parts.push({ text: m.content });
      }
      for (const tc of m.tool_calls ?? []) {
        let args: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(tc.function.arguments || "{}");
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed;
        } catch { /* ignore */ }
        parts.push({
          functionCall: { name: tc.function.name, args },
          thoughtSignature: tc.thoughtSignature || "skip_thought_signature_validator",
        });
      }
      pushTurn("model", parts);
    } else if (m.role === "tool") {
      let response: Record<string, unknown>;
      try {
        const parsed = JSON.parse(m.content ?? "{}");
        response = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { result: parsed };
      } catch {
        response = { result: m.content ?? "" };
      }
      pushTurn("user", [{ functionResponse: { name: m.name ?? "tool", response } }]);
    }
  }

  if (!contents.length) {
    contents.push({ role: "user", parts: [{ text: "Hello" }] });
  }

  return {
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    contents,
    ...(informational ? {} : { tools: [{ functionDeclarations: TOOL_DEFINITIONS.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }] }),
    generationConfig: {
      temperature: 0.3,
      maxOutputTokens: 220,
      ...(/gemini-3/i.test(model) ? { thinkingConfig: { thinkingLevel: "MINIMAL" } } : {}),
    },
  };
}

export class GroqProvider implements LLMProvider {
  name = "groq";
  model: string;
  private key: string;
  private base: string;
  constructor(key: string, model = process.env.GROQ_MODEL || "openai/gpt-oss-20b", base = "https://api.groq.com/openai/v1") {
    this.key = key;
    this.model = model;
    this.base = base;
  }
  async stream(input: ChatMessage[], onToken: (t: string) => void, signal: AbortSignal): Promise<StreamResult> {
    // Per-turn compact knowledge keeps each Groq request ~1,200-1,800 tokens (well under 8,000 TPM).
    const messages = withCommunityKnowledge(input, process.env.GROQ_FULL_KNOWLEDGE !== "1");
    const informational = messages.some((m) => m.role === "system" && /informational conversation turn/i.test(m.content ?? ""));
    let res: Response;
    try {
      res = await fetch(`${this.base}/chat/completions`, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", authorization: `Bearer ${this.key}` },
        body: JSON.stringify({
          model: this.model,
          messages,
          ...(informational ? {} : { tools: TOOL_DEFINITIONS.map((t) => ({ type: "function", function: t })), tool_choice: "auto" }),
          temperature: 0.3,
          max_tokens: 220,
          stream: true,
          ...(this.model.includes("gpt-oss") ? { reasoning_effort: process.env.GROQ_REASONING_EFFORT || "low" } : {}),
        }),
      });
    } catch (err: any) {
      if (err?.name !== "AbortError") warnProviderFailure(this.name, this.model, undefined, err?.name ?? "network_error");
      throw err;
    }
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => "");
      warnProviderFailure(this.name, this.model, res.status, errorTypeFromBody(body));
      throw new LLMError(`Groq request failed with HTTP ${res.status}`, res.status);
    }
    return parseOpenAIStream(res.body, onToken);
  }
}

export class GeminiProvider implements LLMProvider {
  name = "gemini";
  model: string;
  private key: string;
  constructor(key: string, model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite") {
    this.key = key;
    this.model = model;
  }
  async stream(input: ChatMessage[], onToken: (t: string) => void, signal: AbortSignal): Promise<StreamResult> {
    const messages = withCommunityKnowledge(input, process.env.GEMINI_FULL_KNOWLEDGE !== "1");
    const payload = buildGeminiRequest(messages, this.model);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:streamGenerateContent?alt=sse`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json", "x-goog-api-key": this.key },
        body: JSON.stringify(payload),
      });
    } catch (err: any) {
      if (err?.name !== "AbortError") warnProviderFailure(this.name, this.model, undefined, err?.name ?? "network_error");
      throw err;
    }
    if (!res.ok || !res.body) {
      const body = await res.text().catch(() => "");
      warnProviderFailure(this.name, this.model, res.status, errorTypeFromBody(body));
      throw new LLMError(`Gemini request failed with HTTP ${res.status}`, res.status);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let text = "";
    const toolCalls: ToolCall[] = [];
    const handle = (line: string) => {
      const l = line.trim();
      if (!l.startsWith("data:")) return;
      let json: any;
      try { json = JSON.parse(l.slice(5).trim()); } catch { return; }
      for (const p of json.candidates?.[0]?.content?.parts ?? []) {
        if (typeof p.text === "string" && p.text) { text += p.text; onToken(p.text); }
        if (p.functionCall) {
          const thoughtSignature = typeof p.thoughtSignature === "string"
            ? p.thoughtSignature
            : (typeof p.thought_signature === "string" ? p.thought_signature : undefined);
          toolCalls.push({
            id: `gem_${toolCalls.length}_${Date.now()}`,
            type: "function",
            function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args ?? {}) },
            ...(thoughtSignature ? { thoughtSignature } : {}),
          });
        }
      }
    };
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) { handle(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    }
    if (buf) handle(buf);
    return { text, toolCalls };
  }
}

/** Choose providers in priority order. Returns [] when rules-only mode is selected or no keys exist. */
export function selectProviders(env: NodeJS.ProcessEnv = process.env): LLMProvider[] {
  const choice = (env.LLM_PROVIDER || "auto").toLowerCase();
  if (choice === "rules") return [];
  const list: LLMProvider[] = [];
  if ((choice === "auto" || choice === "groq") && env.GROQ_API_KEY) list.push(new GroqProvider(env.GROQ_API_KEY));
  if ((choice === "auto" || choice === "gemini") && env.GEMINI_API_KEY) list.push(new GeminiProvider(env.GEMINI_API_KEY));
  if (choice === "groq" && env.GEMINI_API_KEY) list.push(new GeminiProvider(env.GEMINI_API_KEY));
  if (choice === "gemini" && env.GROQ_API_KEY) list.push(new GroqProvider(env.GROQ_API_KEY));
  return list;
}
