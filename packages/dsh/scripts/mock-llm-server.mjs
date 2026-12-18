// Minimal local OpenAI-compatible Chat Completions server for the Tessera DSH
// live probe. It makes no external requests and needs no real credentials.
//
// Usage:
//   node scripts/mock-llm-server.mjs
// Env:
//   MOCK_LLM_PORT   listen port (default 17991)
//   MOCK_LLM_LOG    optional JSONL request log path
//   MOCK_LLM_PLAN   optional JSON file with an array of steps, each either
//                   { "tool": "tessera_probe", "args": { ... } }
//                   or { "text": "final answer" }
//   MOCK_LLM_PAD    padChars for the default tessera_probe step (default 60000)
//
// Default plan: tessera_probe (padded) -> tessera_probe_report -> final text.
// Requests without a `tools` array (for example a title-generation auxiliary
// call) are answered with plain text and do not advance the plan.
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const port = Number(process.env.MOCK_LLM_PORT ?? 17991);
const logPath = process.env.MOCK_LLM_LOG ?? '';
const padChars = Number(process.env.MOCK_LLM_PAD ?? 60000);
const messageText = process.env.MOCK_LLM_MESSAGE ?? 'tessera live probe from mock llm';
const planPath = process.env.MOCK_LLM_PLAN ?? '';

let plan;
if (planPath.length > 0) {
  plan = JSON.parse((await import('node:fs')).readFileSync(planPath, 'utf8'));
} else {
  plan = [
    { tool: 'tessera_probe', args: { message: messageText, padChars } },
    { tool: 'tessera_probe_report', args: { limit: 40 } },
    { text: 'Probe complete. I called tessera_probe and tessera_probe_report.' },
  ];
}

let requestCount = 0;
let step = 0;

function log(entry) {
  try {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
    if (logPath.length > 0) appendFileSync(logPath, line, 'utf8');
    console.log(line.trimEnd());
  } catch {
    // Logging must never break the mock server.
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Bounded per-user-message preview length recorded in the mock request log. */
const USER_MESSAGE_PREVIEW_CHARS = 320;

/** Extract text from an OpenAI chat message content (string or content-block array). */
function contentText(content) {
  try {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((block) => {
          if (typeof block === 'string') return block;
          if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') return block.text;
          return '';
        })
        .filter((text) => text.length > 0)
        .join('\n');
    }
    return '';
  } catch {
    return '';
  }
}

function chunk(id, model, delta, finishReason = null) {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function usageChunk(id, model, promptTokens, completionTokens) {
  return {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
  };
}

function sendSse(res, chunks) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  for (const item of chunks) res.write(`data: ${JSON.stringify(item)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function toolCall(id, model, name, args) {
  return chunk(id, model, {
    role: 'assistant',
    content: null,
    tool_calls: [{
      index: 0,
      id: `call_${id}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args ?? {}) },
    }],
  });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, planLength: plan.length, step }));
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'probe-model', object: 'model', owned_by: 'probe' }] }));
      return;
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `unhandled ${req.method} ${url.pathname}` } }));
      return;
    }

    requestCount += 1;
    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid JSON' } }));
      return;
    }
    const id = `chatcmpl-probe-${requestCount}`;
    const model = typeof body.model === 'string' ? body.model : 'probe-model';
    const tools = Array.isArray(body.tools) ? body.tools.map((tool) => tool?.function?.name ?? tool?.name).filter(Boolean) : [];
    // P-06: record the actual serialized schema surface the model received for
    // every offered tool so the coordinator can measure real payload cost
    // against a baseline without a tokenizer dependency. Token figures are the
    // documented `ceil(UTF-8 bytes / 4)` estimate; chars/bytes are exact.
    const toolSchemas = (Array.isArray(body.tools) ? body.tools : []).map((tool) => {
      const name = tool?.function?.name ?? tool?.name ?? '';
      let serialized = 'null';
      try {
        serialized = JSON.stringify(tool ?? null);
      } catch {
        // An unserializable entry contributes zero measurable bytes.
      }
      const chars = serialized.length;
      const bytes = Buffer.byteLength(serialized, 'utf8');
      return { name: typeof name === 'string' ? name : '', chars, bytes, estimatedTokens: Math.ceil(bytes / 4) };
    });
    const probeToolSchemas = toolSchemas.filter((entry) => entry.name === 'tessera_probe' || entry.name === 'tessera_probe_report');
    const toolSchemaTotalChars = toolSchemas.reduce((total, entry) => total + entry.chars, 0);
    const toolSchemaTotalBytes = toolSchemas.reduce((total, entry) => total + entry.bytes, 0);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const roles = messages.map((m) => m.role);
    // W-P02: record bounded user-message text previews so the coordinator can
    // prove an injected resume note actually reached the model request. The
    // Authorization header and token are never logged.
    const userMessageTexts = messages
      .filter((m) => m.role === 'user')
      .map((m) => contentText(m.content).slice(0, USER_MESSAGE_PREVIEW_CHARS));
    const toolMessages = messages.filter((m) => m.role === 'tool');
    const lastTool = toolMessages.at(-1);
    log({
      request: requestCount,
      model,
      stream: body.stream === true,
      tools,
      toolCount: toolSchemas.length,
      toolSchemaTotalChars,
      toolSchemaTotalBytes,
      toolSchemaTotalEstimatedTokens: Math.ceil(toolSchemaTotalBytes / 4),
      toolSchemaEstimateMethod: 'utf8-bytes-div-4',
      probeToolSchemas,
      roles,
      userMessageCount: userMessageTexts.length,
      userMessageTexts,
      toolResultCount: toolMessages.length,
      lastToolPreview: lastTool === undefined ? undefined : String(lastTool.content ?? '').slice(0, 240),
      lastToolChars: lastTool === undefined ? undefined : String(lastTool.content ?? '').length,
    });

    if (tools.length === 0) {
      // Auxiliary call (for example session-title generation): plain text, no plan step.
      sendSse(res, [
        chunk(id, model, { role: 'assistant', content: 'Tessera live probe' }),
        chunk(id, model, {}, 'stop'),
        usageChunk(id, model, 20, 4),
      ]);
      return;
    }

    const current = plan[Math.min(step, plan.length - 1)];
    if (current !== undefined && typeof current.tool === 'string') {
      step += 1;
      const callId = `call_${requestCount}`;
      log({ step: step - 1, action: 'tool', tool: current.tool, args: current.args ?? {} });
      sendSse(res, [
        toolCall(id, model, current.tool, current.args ?? {}),
        chunk(id, model, {}, 'tool_calls'),
        usageChunk(id, model, 200, 20),
      ]);
      return;
    }
    const text = typeof current?.text === 'string' ? current.text : 'Probe complete.';
    step += 1;
    log({ step: step - 1, action: 'text', text });
    sendSse(res, [
      chunk(id, model, { role: 'assistant', content: text }),
      chunk(id, model, {}, 'stop'),
      usageChunk(id, model, 400, 30),
    ]);
  } catch (error) {
    log({ error: error instanceof Error ? error.message : String(error) });
    try {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'mock server failure' } }));
    } catch {
      // response may already be gone
    }
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`mock-llm-server listening on http://127.0.0.1:${port} (plan steps: ${plan.length}, pad: ${padChars})`);
});
