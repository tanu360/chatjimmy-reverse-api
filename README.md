<div align="center">
  <h1>🤖 ChatJimmy API</h1>

  <p>
    <strong>Free OpenAI & Anthropic compatible API proxy — powered by chatjimmy.ai</strong>
  </p>

  <p>
    <a href="#features">Features</a> •
    <a href="#endpoints">Endpoints</a> •
    <a href="#quick-start">Quick Start</a> •
    <a href="#examples">Examples</a> •
    <a href="#tool-calling">Tool Calling</a> •
    <a href="#architecture">Architecture</a> •
    <a href="#deploy">Deploy</a> •
    <a href="#license">License</a>
  </p>

  <br/>
</div>

> **Auth:** `Authorization: Bearer <API_KEY>` or `x-api-key: <API_KEY>`, where `API_KEY` is a Worker secret you set (see [Deploy](#deploy))
>
> **Model:** `llama3.1-8B` (default), with a hard **6,144-token context** (prompt + output)

---

<a id="overview"></a>

## 🌟 Overview

ChatJimmy API is a Cloudflare Worker that translates standard **OpenAI** and **Anthropic** API formats into [chatjimmy.ai](https://chatjimmy.ai)'s backend format. Use it as a drop-in replacement with any OpenAI/Anthropic SDK or tool — Continue, Cursor, etc.

This project is **unofficial** and not affiliated with chatjimmy.ai.

---

<a id="features"></a>

## ✨ Key Features

- **API compatibility** — OpenAI `/v1/chat/completions`, OpenAI Responses `/v1/responses` (Codex CLI) and Anthropic `/v1/messages` (Claude Code)
- **Context budget** — system prompt, tool schemas and history are compacted to fit the 6,144-token upstream context
- **Streaming & non-streaming** — full SSE streaming support for both formats
- **Tool calling** — translates OpenAI/Anthropic tool calls via `<tool_calls>` XML injection
- **Think block stripping** — removes `<|think|>` blocks from responses
- **Stats passthrough** — token counts, speed metrics, TTFT in usage fields
- **Upstream pacing** — a Durable Object queues all upstream calls (burst of 3, then one every 4s) to stay under chatjimmy's ~20 requests/min limit; an upstream 429 pauses the queue for its `Retry-After`, and queued calls whose turn lands inside that pause get a 429 instead of going upstream
- **Zero dependencies** — single file, pure Cloudflare Workers API
- **Global edge** — deploys to 300+ Cloudflare edge locations

---

<a id="endpoints"></a>

## 🛠️ Endpoints

| Method | Path                   | Description                   |
| ------ | ---------------------- | ----------------------------- |
| `GET`  | `/api`                 | Health check + endpoint list  |
| `GET`  | `/health`              | Upstream health status        |
| `GET`  | `/v1/models`           | Available models + limits     |
| `GET`  | `/v1/models/{id}`      | One model                     |
| `POST` | `/v1/chat/completions` | OpenAI-compatible chat        |
| `POST` | `/v1/messages`         | Anthropic-compatible messages |
| `POST` | `/v1/responses`        | OpenAI Responses API (Codex)  |

All endpoints support CORS and return JSON.

---

<a id="quick-start"></a>

## 🚀 Quick Start

### With cURL

```bash
curl https://jimmy.aikit.club/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "llama3.1-8B",
    "messages": [{"role": "user", "content": "Hello!"}],
    "stream": true
  }'
```

### With OpenAI SDK

```javascript
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: "YOUR_API_KEY",
  baseURL: "https://jimmy.aikit.club/v1",
});

const response = await client.chat.completions.create({
  model: "llama3.1-8B",
  messages: [{ role: "user", content: "Hello!" }],
});

console.log(response.choices[0].message.content);
```

### With Anthropic SDK

```javascript
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({
  apiKey: "YOUR_API_KEY",
  baseURL: "https://jimmy.aikit.club",
});

const message = await client.messages.create({
  model: "llama3.1-8B",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Hello!" }],
});

console.log(message.content[0].text);
```

### With Vanilla JS (fetch)

```javascript
const res = await fetch("https://jimmy.aikit.club/v1/chat/completions", {
  method: "POST",
  headers: {
    Authorization: "Bearer YOUR_API_KEY",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    model: "llama3.1-8B",
    messages: [{ role: "user", content: "Hello!" }],
  }),
});

const data = await res.json();
console.log(data.choices[0].message.content);
```

### With opencode

Add a provider to `~/.config/opencode/opencode.json`:

```json
{
  "provider": {
    "jimmy": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Jimmy",
      "options": { "baseURL": "https://your-worker.example.com/v1", "apiKey": "YOUR_API_KEY" },
      "models": {
        "llama3.1-8B": { "name": "llama3.1-8B (Jimmy)", "tool_call": true, "limit": { "context": 32768, "output": 4096 } }
      }
    }
  },
  "model": "jimmy/llama3.1-8B"
}
```

Keep `limit.context` at about 32K. The proxy fits every request into the 6,144-token upstream context itself. Below ~16K, opencode compacts the conversation before the first reply, and your message is lost in that summary.

### Client settings

`/v1/models` reports the limits below in the fields OpenAI, OpenRouter, LiteLLM, Anthropic and Gemini clients read (`context_length`, `context_window_tokens`, `max_input_tokens`, `inputTokenLimit`, `maximum_output_tokens`, `top_provider.max_completion_tokens`, `supports_tools`, `supports_reasoning`, ...). Clients and plugins that build their model list from `/v1/models` pick them up. opencode itself does not: its built-in openai-compatible provider uses only the `models` block in its config, as above. Apps that cannot read the list need these values set by hand:

| Setting                    | Value         | Why                                                                         |
| -------------------------- | ------------- | --------------------------------------------------------------------------- |
| Base URL                   | `https://your-worker.example.com/v1` | OpenAI-compatible apps (Cherry Studio, opencode, Continue, ...) |
| Model                      | `llama3.1-8B` | Any name works; upstream serves only this model                             |
| Context window             | `32768`       | The proxy compacts to 6,144 tokens; below ~16K clients compact on the first turn, far above wastes CPU on huge histories |
| Max output tokens          | `1280`–`4096` | Output shares the 6,144-token context, so long prompts get shorter replies  |
| Context messages (chat apps) | `10`–`20`   | Older turns get summarized anyway                                           |
| Vision / reasoning         | off           | Text only                                                                   |

Agents that call tools (Claude Code, Codex, opencode) work through the emulated tool calling. An 8B model with 6K context handles short, concrete tasks; long multi-file work is unreliable.

---

<a id="examples"></a>

## 💡 Usage Examples

### Streaming Chat

```javascript
const response = await fetch("https://jimmy.aikit.club/v1/chat/completions", {
  method: "POST",
  headers: {
    Authorization: "Bearer YOUR_API_KEY",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    model: "llama3.1-8B",
    messages: [
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: "Write a haiku about coding" },
    ],
    stream: true,
  }),
});

const reader = response.body.getReader();
const decoder = new TextDecoder();

while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  const chunk = decoder.decode(value);
  // Parse SSE chunks: "data: {...}\n\n"
  for (const line of chunk.split("\n")) {
    if (line.startsWith("data: ") && line !== "data: [DONE]") {
      const data = JSON.parse(line.slice(6));
      process.stdout.write(data.choices[0]?.delta?.content || "");
    }
  }
}
```

### Non-Streaming

```bash
curl https://jimmy.aikit.club/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "llama3.1-8B",
    "messages": [{"role": "user", "content": "What is 2+2?"}],
    "stream": false
  }'
```

### Non-Streaming (Vanilla JS)

```javascript
const res = await fetch("https://jimmy.aikit.club/v1/chat/completions", {
  method: "POST",
  headers: {
    Authorization: "Bearer YOUR_API_KEY",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    model: "llama3.1-8B",
    messages: [
      { role: "system", content: "You are a helpful assistant." },
      { role: "user", content: "What is 2+2?" },
    ],
    stream: false,
  }),
});

const data = await res.json();
console.log(data.choices[0].message.content); // "2 + 2 = 4"
```

**Response:**

```json
{
  "id": "chatcmpl-abc123",
  "object": "chat.completion",
  "created": 1710000000,
  "model": "llama3.1-8B",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "2 + 2 = 4" },
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 12,
    "completion_tokens": 8,
    "total_tokens": 20
  }
}
```

---

<a id="tool-calling"></a>

## 🔧 Tool Calling

The proxy supports OpenAI and Anthropic tool calling formats. Tools are injected into the system prompt using `<tool_calls>` XML tags, and the model's responses are parsed back into proper tool call objects.

### OpenAI Format

```bash
curl https://jimmy.aikit.club/v1/chat/completions \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "llama3.1-8B",
    "messages": [{"role": "user", "content": "What is the weather in Tokyo?"}],
    "tools": [{
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "Get current weather",
        "parameters": {
          "type": "object",
          "properties": {
            "city": { "type": "string" }
          },
          "required": ["city"]
        }
      }
    }]
  }'
```

### Anthropic Format

```bash
curl https://jimmy.aikit.club/v1/messages \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "llama3.1-8B",
    "max_tokens": 1024,
    "messages": [{"role": "user", "content": "What is the weather in Tokyo?"}],
    "tools": [{
      "name": "get_weather",
      "description": "Get current weather",
      "input_schema": {
        "type": "object",
        "properties": {
          "city": { "type": "string" }
        },
        "required": ["city"]
      }
    }]
  }'
```

### Tool Calling — Vanilla JS (OpenAI Format)

```javascript
const res = await fetch("https://jimmy.aikit.club/v1/chat/completions", {
  method: "POST",
  headers: {
    Authorization: "Bearer YOUR_API_KEY",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    model: "llama3.1-8B",
    messages: [{ role: "user", content: "What is the weather in Tokyo?" }],
    tools: [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "Get current weather",
          parameters: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      },
    ],
  }),
});

const data = await res.json();
const msg = data.choices[0].message;

if (msg.tool_calls) {
  for (const tc of msg.tool_calls) {
    console.log(tc.function.name); // "get_weather"
    console.log(JSON.parse(tc.function.arguments)); // { city: "Tokyo" }
  }
} else {
  console.log(msg.content);
}
```

### Tool Calling — Vanilla JS (Anthropic Format)

```javascript
const res = await fetch("https://jimmy.aikit.club/v1/messages", {
  method: "POST",
  headers: {
    Authorization: "Bearer YOUR_API_KEY",
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
  },
  body: JSON.stringify({
    model: "llama3.1-8B",
    max_tokens: 1024,
    messages: [{ role: "user", content: "What is the weather in Tokyo?" }],
    tools: [
      {
        name: "get_weather",
        description: "Get current weather",
        input_schema: {
          type: "object",
          properties: { city: { type: "string" } },
          required: ["city"],
        },
      },
    ],
  }),
});

const data = await res.json();

for (const block of data.content) {
  if (block.type === "tool_use") {
    console.log(block.name); // "get_weather"
    console.log(block.input); // { city: "Tokyo" }
  } else if (block.type === "text") {
    console.log(block.text);
  }
}
```

> **Note:** Tool calling reliability depends on the underlying model (llama3.1-8B). Complex tool schemas with many parameters may not always produce valid JSON.

---

<a id="architecture"></a>

## 🏗️ Architecture

```
Client Request (OpenAI or Anthropic format)
  │
  ▼
┌──────────────────────────────┐
│  Auth Check                   │
│  Bearer / x-api-key must      │
│  equal the API_KEY secret     │
└──────────────┬───────────────┘
               │
               ▼
┌──────────────────────────────┐
│  Format Translation           │
│  • Parse messages             │
│  • Convert tool definitions   │
│  • Build system prompt        │
│  • Handle tool_calls ↔ XML    │
└──────────────┬───────────────┘
               │
               ▼
┌──────────────────────────────┐
│  Upstream Gate (Durable Obj.) │
│  FIFO pacing: burst 3, then   │
│  1 per 4s; 429 if wait > 15s  │
└──────────────┬───────────────┘
               │
               ▼
┌──────────────────────────────┐
│  chatjimmy.ai Upstream        │
│  POST /api/chat               │
│  {messages, chatOptions,      │
│   attachment}                 │
└──────────────┬───────────────┘
               │
               ▼
┌──────────────────────────────┐
│  Response Translation         │
│  • Strip <|think|> blocks     │
│  • Parse <|stats|> for usage  │
│  • Parse <tool_calls> XML     │
│  • Convert to OpenAI/Anthropic│
│    streaming or non-streaming │
└──────────────────────────────┘
```

---

<a id="deploy"></a>

## 🚀 Deploy

### Prerequisites

- [Node.js](https://nodejs.org/) 18+
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/)

### Setup

```bash
git clone https://github.com/tarun/chatjimmy.git
cd chatjimmy
npm install
```

### Development

```bash
npm run dev
```

### API key

Requests are rejected until an `API_KEY` secret exists:

```bash
npx wrangler secret put API_KEY
```

For local development put `API_KEY=...` in `.dev.vars` (git-ignored).

### Production

```bash
npm run deploy
```

---

## ⚙️ Configuration

All configuration is via constants at the top of `chatjimmy.js`:

| Constant                 | Default       | Description                       |
| ------------------------ | ------------- | --------------------------------- |
| `DEFAULT_MODEL`          | `llama3.1-8B` | Default model when none specified |
| `DEFAULT_TOP_K`          | `8`           | Default top_k sampling parameter  |
| `DEFAULT_TIMEOUT_MS`     | `30000`       | Upstream request timeout (30s)    |
| `DEFAULT_MAX_BODY_BYTES` | `1000000`     | Max request body size             |
| `CONTEXT_TOKENS`         | `6144`        | Upstream context (prompt + output) |
| `OUTPUT_RESERVE_TOKENS`  | `1280`        | Tokens kept free for the reply    |
| `GATE_BURST`             | `3`           | Upstream calls allowed at once    |
| `GATE_INTERVAL_MS`       | `4000`        | Pace after the burst              |
| `GATE_MAX_WAIT_MS`       | `15000`       | Longer queue waits get a 429      |

Worker vars `UPSTREAM_BURST` and `UPSTREAM_INTERVAL_MS` override the gate; `UPSTREAM_THROTTLE = "off"` disables it. The gate uses the `UPSTREAM_GATE` Durable Object binding in `wrangler.toml`; without it each isolate paces on its own. Its state is kept in Durable Object storage, so it survives hibernation. There is one gate for the whole deployment because the upstream limit is per IP, not per user: one heavy client can make others wait or get 429s.

---

<a id="license"></a>

## 📜 License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details.
