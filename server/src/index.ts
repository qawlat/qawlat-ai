import { Store, SITE } from "./data.ts";
import { TOOLS, ToolError, callTool, INSTRUCTIONS } from "./tools.ts";

export interface Env {
  RATE_LIMITER?: { limit(o: { key: string }): Promise<{ success: boolean }> };
  USAGE?: { writeDataPoint(p: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void };
}

// عدّادٌ مجهول (Cloudflare Analytics Engine): اسم الطريقة واسم الأداة والنتيجة فقط.
// لا نصّ سؤال ولا وسائط ولا عنوان ولا هويّة — الوسائط لا تمرّ إلى هذه الدالّة أصلًا.
const KNOWN = new Set(["initialize", "ping", "tools/list", "tools/call", "notifications/initialized"]);
export function count(env: Env, m: Rpc, outcome: "ok" | "error" | "unknown"): void {
  if (!env.USAGE || typeof m?.method !== "string") return;
  // اسم الطريقة يكتبه العميل: لا يُسجَّل إلّا المعروف، فلا يصل نصٌّ حرّ إلى العدّاد.
  const method = KNOWN.has(m.method) ? m.method : "other";
  const tool = m.method === "tools/call" && TOOLS.some((t) => t.name === m.params?.name) ? String(m.params!.name) : "";
  try {
    env.USAGE.writeDataPoint({ blobs: [method, tool, outcome], doubles: [1], indexes: [tool || method] });
  } catch { /* العدّ لا يُسقط الطلب */ }
}
const outcomeOf = (r: object | null): "ok" | "error" | "unknown" =>
  !r ? "unknown" : "error" in r || (r as { result?: { isError?: boolean } }).result?.isError ? "error" : "ok";

// خادم MCP عديم الحالة، للقراءة فقط، بنقل Streamable HTTP وردود JSON.
// بلا مكتبة SDK عمدًا: حدّ المعالجة في الطبقة المجّانيّة ١٠ م.ث، والبروتوكول هنا أربع طرق.
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER = { name: "qawlat", title: "Qawlat — قَولات", version: "1.0.4", websiteUrl: `${SITE}/ai/` };
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Authorization",
};
const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS };

// طلبات الأدوات صغيرة؛ وما فوق الحدّين ليس استعمالًا سليمًا.
const MAX_BODY = 64 * 1024;
const MAX_BATCH = 10;

interface Rpc { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }
const ok = (id: Rpc["id"], result: unknown) => ({ jsonrpc: "2.0", id, result });
const err = (id: Rpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

let store: Store | undefined;
const liveFetcher = (path: string) =>
  fetch(SITE + path, { cf: { cacheEverything: true, cacheTtl: 3600 } } as RequestInit);

export async function handleRpc(m: Rpc, s: Store): Promise<object | null> {
  if (!m || m.jsonrpc !== "2.0" || typeof m.method !== "string") return err(m?.id, -32600, "Invalid Request");
  if (m.id === undefined) return null; // إشعار
  switch (m.method) {
    case "initialize": {
      const asked = String(m.params?.protocolVersion ?? "");
      return ok(m.id, {
        protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok(m.id, {});
    case "tools/list":
      return ok(m.id, { tools: TOOLS });
    case "tools/call": {
      const name = String(m.params?.name ?? "");
      if (!TOOLS.some((t) => t.name === name)) return err(m.id, -32602, `Unknown tool: ${name}`);
      try {
        const data = await callTool(name, (m.params?.arguments ?? {}) as Record<string, unknown>, s);
        return ok(m.id, { content: [{ type: "text", text: JSON.stringify(data) }] });
      } catch (e) {
        // الخطأ المتوقَّع يُعاد للنموذج ليصحّح مدخله، وغيره رسالة عامّة بلا تفاصيل داخليّة.
        const text = e instanceof ToolError ? e.message : "تعذّر جلب البيانات الآن، أعد المحاولة.";
        return ok(m.id, { isError: true, content: [{ type: "text", text }] });
      }
    }
    default:
      return err(m.id, -32601, "Method not found");
  }
}

// يُقرأ الجسم مجزّأً ويُقطع عند السقف: ترويسة الطول قد تغيب أو تكذب.
async function readCapped(req: Request): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const dec = new TextDecoder();
  let size = 0, out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + dec.decode();
    size += value.byteLength;
    if (size > MAX_BODY) { await reader.cancel(); return null; }
    out += dec.decode(value, { stream: true });
  }
}
const tooLarge = () => new Response(JSON.stringify(err(null, -32600, "Request too large")), { status: 413, headers: JSON_HEADERS });

export async function handleRequest(req: Request, env: Env, s: Store): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/\/+$/, "") || "/";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (path !== "/mcp") {
    return new Response(JSON.stringify({ name: SERVER.title, mcp: `${SITE}/mcp`, docs: `${SITE}/ai/` }), { status: path === "/" ? 200 : 404, headers: JSON_HEADERS });
  }
  if (req.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS", ...CORS } });
  }
  if (env.RATE_LIMITER) {
    // خلف وكيل Netlify يكون عنوان الاتّصال عنوان الوكيل، فيُقدَّم عنوان العميل الذي يمرّره.
    const ip = req.headers.get("x-nf-client-connection-ip") ?? req.headers.get("cf-connecting-ip") ?? "anon";
    const { success } = await env.RATE_LIMITER.limit({ key: ip });
    if (!success) return new Response(JSON.stringify(err(null, -32000, "Rate limit exceeded")), { status: 429, headers: JSON_HEADERS });
  }
  let body: Rpc | Rpc[];
  try {
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return tooLarge();
    const raw = await readCapped(req);
    if (raw === null) return tooLarge();
    body = JSON.parse(raw) as Rpc | Rpc[];
  } catch {
    return new Response(JSON.stringify(err(null, -32700, "Parse error")), { status: 400, headers: JSON_HEADERS });
  }
  if (Array.isArray(body)) {
    if (!body.length || body.length > MAX_BATCH) return new Response(JSON.stringify(err(null, -32600, body.length ? `Batch limit is ${MAX_BATCH}` : "Invalid Request")), { status: 400, headers: JSON_HEADERS });
    const all = await Promise.all(body.map((m) => handleRpc(m, s)));
    body.forEach((m, i) => count(env, m, outcomeOf(all[i])));
    const out = all.filter(Boolean);
    return out.length ? new Response(JSON.stringify(out), { headers: JSON_HEADERS }) : new Response(null, { status: 202, headers: CORS });
  }
  const out = await handleRpc(body, s);
  count(env, body, outcomeOf(out));
  return out ? new Response(JSON.stringify(out), { headers: JSON_HEADERS }) : new Response(null, { status: 202, headers: CORS });
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    store ??= new Store(liveFetcher);
    return handleRequest(req, env, store);
  },
};
