const DEFAULT_MODEL = 'llama3.1-8B';
const DEFAULT_TOP_K = 8;
// Greedy sampling right after a tool result: at top_k 8 the model often invents a new question or call there.
const DEFAULT_TOOL_TOP_K = 1;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_BODY_BYTES = 1000000; // bodies are compacted to the 6144-token context anyway
const BASE_URL = 'https://chatjimmy.ai';
const CHAT_URL = `${BASE_URL}/api/chat`;
const MODELS_URL = `${BASE_URL}/api/models`;
const HEALTH_URL = `${BASE_URL}/api/health`;

const STATS_START = '<|stats|>';
const STATS_END = '<|/stats|>';
const THINK_START = '<|think|>';
const THINK_END = '<|/think|>';
const THINK_RE = /<\|think\|>[\s\S]*?<\|\/think\|>/gi;

const TOOL_CALLS_START = '<tool_calls>';
const TOOL_CALLS_END = '</tool_calls>';
const TOOL_CALL_START = '<tool_call>';
const TOOL_CALL_END = '</tool_call>';
const TOOL_MARKER_START = '##TOOL_CALL##';
const TOOL_MARKER_END = '##END_CALL##';
const TOOL_AUTO_PREFIX = 'u_';
const TOOL_OUTPUT_RETRY_LIMIT = 1;

const TOOL_NAME_ALIASES = {
   Read: 'fs_open_file',
   Write: 'fs_put_file',
   Edit: 'fs_patch_file',
   Bash: 'shell_run',
   Grep: 'text_search',
   Glob: 'path_find',
   NotebookEdit: 'notebook_patch',
   WebFetch: 'http_get_url',
   WebSearch: 'web_query'
};
const TOOL_REVERSE_ALIASES = Object.fromEntries(Object.entries(TOOL_NAME_ALIASES).map(([name, alias]) => [alias, name]));
const TOOL_REFUSAL_RE = /Tool\s+["'`]?([A-Za-z0-9_.:-]+)["'`]?\s+(?:does\s+not\s+exists?|is\s+not\s+(?:available|registered))/i;

function cleanSchema(schema) {
   if (!schema || typeof schema !== 'object') return schema;
   const STRIP_TOP = ['$schema', 'title', 'additionalProperties'];
   const STRIP_PROP = ['title', 'additionalProperties'];
   const out = {};
   for (const [k, v] of Object.entries(schema)) {
      if (STRIP_TOP.includes(k)) continue;
      if (k === 'properties' && v && typeof v === 'object') {
         const props = {};
         for (const [pk, pv] of Object.entries(v)) {
            const cleaned = {};
            for (const [fk, fv] of Object.entries(pv)) {
               if (STRIP_PROP.includes(fk)) continue;
               if ((fk === 'anyOf' || fk === 'allOf' || fk === 'oneOf') && Array.isArray(fv)) {
                  cleaned[fk] = fv.map(s => cleanSchema(s));
               } else {
                  cleaned[fk] = fv;
               }
            }
            props[pk] = cleaned;
         }
         out.properties = props;
      } else {
         out[k] = v;
      }
   }
   return out;
}

function getToolFunction(tool) {
   if (!tool || typeof tool !== 'object') return {};
   return tool.type === 'function' && tool.function ? tool.function : tool;
}

// Harness tools distract the 8B model from Read/Write/Bash; hidden unless forced.
const HIDDEN_TOOL_NAMES = new Set([
   'Agent', 'Task', 'TaskOutput', 'TaskStop', 'ListAgents', 'SendMessage', 'Workflow', 'Skill',
   'ToolSearch', 'DeferredToolPlaceholder', 'ScheduleWakeup', 'ReportFindings', 'CronCreate',
   'CronDelete', 'CronList', 'RemoteTrigger', 'Monitor', 'PushNotification', 'EnterPlanMode',
   'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', 'ListMcpResourcesTool', 'ReadMcpResourceTool',
   'multi_agent_v1', 'get_goal', 'create_goal', 'update_goal', 'request_user_input', 'view_image'
]);

// write_stdin is offered only once an exec_command session is running.
function hasRunningSession(messages) {
   return Array.isArray(messages) && /session ID \d+/i.test(JSON.stringify(messages));
}

function modelVisibleTools(tools, forcedName, messages) {
   if (!Array.isArray(tools)) return tools;
   const allowStdin = hasRunningSession(messages);
   return tools.filter(tool => {
      const name = getToolFunction(tool).name;
      if (name === forcedName) return true;
      if (name === 'write_stdin' && !allowStdin) return false;
      return !HIDDEN_TOOL_NAMES.has(name);
   });
}

function forcedToolName(toolChoice) {
   if (!toolChoice || typeof toolChoice !== 'object') return '';
   return toolChoice.function?.name || toolChoice.name || '';
}

function toolAliasKey(value) {
   return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function toQwenToolName(name) {
   if (!name || typeof name !== 'string') return name;
   if (TOOL_NAME_ALIASES[name]) return TOOL_NAME_ALIASES[name];
   if (TOOL_REVERSE_ALIASES[name] || name.startsWith(TOOL_AUTO_PREFIX)) return name;
   return `${TOOL_AUTO_PREFIX}${name}`;
}

function fromQwenToolName(name) {
   if (!name || typeof name !== 'string') return name;
   if (TOOL_REVERSE_ALIASES[name]) return TOOL_REVERSE_ALIASES[name];
   if (name.startsWith(TOOL_AUTO_PREFIX)) return name.slice(TOOL_AUTO_PREFIX.length);
   return name;
}

function buildToolContext(tools) {
   const defs = [];
   const nameMap = new Map();
   const keyMap = new Map();
   if (!Array.isArray(tools)) return { hasTools: false, tools: defs, nameMap, keyMap, qwenNames: [] };

   for (const tool of tools) {
      const fn = getToolFunction(tool);
      const originalName = typeof fn.name === 'string' ? fn.name.trim() : '';
      if (!originalName) continue;

      const qwenName = toQwenToolName(originalName);
      const def = {
         originalName,
         qwenName,
         description: typeof fn.description === 'string' ? fn.description.trim() : '',
         parameters: fn.parameters || fn.input_schema || null
      };
      defs.push(def);

      const aliases = new Set([
         originalName,
         qwenName,
         originalName.toLowerCase(),
         qwenName.toLowerCase(),
         toolAliasKey(originalName),
         toolAliasKey(qwenName)
      ]);
      for (const alias of aliases) {
         if (!alias) continue;
         nameMap.set(alias, originalName);
         keyMap.set(toolAliasKey(alias), originalName);
      }
   }

   return {
      hasTools: defs.length > 0,
      tools: defs,
      nameMap,
      keyMap,
      qwenNames: defs.map(def => def.qwenName)
   };
}

function resolveToolName(name, toolContext) {
   if (!name || typeof name !== 'string') return null;
   const trimmed = name.trim();
   if (!trimmed) return null;
   if (!toolContext?.hasTools) return fromQwenToolName(trimmed);

   const direct = toolContext.nameMap.get(trimmed) || toolContext.nameMap.get(trimmed.toLowerCase());
   if (direct) return direct;

   const keyed = toolContext.keyMap.get(toolAliasKey(trimmed));
   if (keyed) return keyed;

   const reversed = fromQwenToolName(trimmed);
   const found = toolContext.nameMap.get(reversed) || toolContext.keyMap.get(toolAliasKey(reversed));
   if (found) return found;

   // A namespace prefix such as muse.read_file or functions.bash names the bare tool.
   const dot = trimmed.lastIndexOf('.');
   return dot > 0 && dot < trimmed.length - 1 ? resolveToolName(trimmed.slice(dot + 1), toolContext) : null;
}

function getQwenNameForTool(name, toolContext) {
   const original = resolveToolName(name, toolContext) || name;
   if (toolContext?.hasTools) {
      const match = toolContext.tools.find(tool => tool.originalName === original);
      if (match) return match.qwenName;
   }
   return toQwenToolName(original);
}

function normalizeToolArguments(value) {
   if (value === undefined || value === null) return {};
   if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) return {};
      try {
         const parsed = JSON.parse(trimmed);
         return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
      } catch (e) {
         return { value };
      }
   }
   if (typeof value === 'object' && !Array.isArray(value)) return value;
   return { value };
}

function stableToolStringify(value) {
   if (value === undefined) return 'undefined';
   if (value === null || typeof value !== 'object') return JSON.stringify(value);
   if (Array.isArray(value)) return `[${value.map(item => stableToolStringify(item)).join(',')}]`;
   const keys = Object.keys(value).sort();
   return `{${keys.map(key => `${JSON.stringify(key)}:${stableToolStringify(value[key])}`).join(',')}}`;
}

function getMessageTextContent(content) {
   if (content === undefined || content === null) return '';
   if (typeof content === 'string') return content;
   if (Array.isArray(content)) {
      return content.map(item => {
         if (typeof item === 'string') return item;
         if (item?.type === 'text') return item.text || '';
         if (item?.text) return item.text;
         return '';
      }).filter(Boolean).join('\n');
   }
   if (typeof content === 'object') return JSON.stringify(content);
   return String(content);
}

function getToolCallSignature(name, args, toolContext) {
   const originalName = resolveToolName(name, toolContext) || fromQwenToolName(name) || name;
   return `${originalName}:${stableToolStringify(normalizeToolArguments(args))}`;
}

// Trailing user turns that hold only client reminders (Claude Code's <system-reminder>) do not count.
function latestMessageRole(messages) {
   if (!Array.isArray(messages) || messages.length === 0) return '';
   for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg?.role === 'user' && i > 0 && !userRequestText(msg.content)) continue;
      return msg?.role || '';
   }
   return '';
}

function hasPriorToolUse(messages, toolContext = null) {
   if (!Array.isArray(messages)) return false;
   const currentToolIds = new Set();
   const matchesCurrentTool = (name) => !toolContext?.hasTools || !!resolveToolName(name, toolContext);

   return messages.some(msg => {
      if (!msg || typeof msg !== 'object') return false;
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
         for (const tc of msg.tool_calls) {
            const name = tc.function?.name || tc.name;
            if (name && matchesCurrentTool(name)) {
               if (tc.id) currentToolIds.add(tc.id);
               return true;
            }
         }
         return false;
      }
      if (msg.role === 'assistant' && typeof msg.content === 'string' && hasToolSyntax(msg.content)) {
         return !toolContext?.hasTools || parseToolCalls(msg.content, toolContext).toolCalls.length > 0;
      }
      if (msg.role === 'tool') {
         if (!toolContext?.hasTools) return true;
         if (msg.name && matchesCurrentTool(msg.name)) return true;
         return !!(msg.tool_call_id && currentToolIds.has(msg.tool_call_id));
      }
      return false;
   });
}

function buildRecentToolHistory(messages, toolContext, toolChoice) {
   const history = {
      completed: new Map(),
      skipRepeatGuard: isSpecificToolChoice(toolChoice) || latestMessageRole(messages) !== 'tool'
   };
   if (!Array.isArray(messages)) return history;

   const callsById = new Map();
   for (const msg of messages) {
      // Only the latest assistant turn's completed calls count as a repeat; older calls may be legitimately re-run.
      if (msg?.role === 'assistant') history.completed.clear();
      if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls)) {
         for (const tc of msg.tool_calls) {
            const name = tc.function?.name || tc.name;
            if (!name) continue;
            const args = tc.function?.arguments ?? tc.arguments ?? {};
            const info = {
               name: resolveToolName(name, toolContext) || fromQwenToolName(name) || name,
               arguments: normalizeToolArguments(args),
               signature: getToolCallSignature(name, args, toolContext)
            };
            if (tc.id) callsById.set(tc.id, info);
         }
      }

      if (msg?.role === 'tool') {
         const call = msg.tool_call_id ? callsById.get(msg.tool_call_id) : null;
         if (!call) continue;
         const result = getMessageTextContent(msg.content);
         history.completed.set(call.signature, {
            ...call,
            resultPreview: result.slice(0, 2000)
         });
      }
   }
   return history;
}

function isSpecificToolChoice(toolChoice) {
   return !!(toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.function?.name);
}

function isAnthropicNoneToolChoice(toolChoice) {
   return !!(toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'none');
}

function normalizeAnthropicToolMessages(messages) {
   const normalized = [];
   if (!Array.isArray(messages)) return normalized;

   for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue;

      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
         const textParts = [];
         const toolCalls = [];
         for (const block of msg.content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && typeof block.text === 'string') {
               textParts.push(block.text);
            } else if (block.type === 'tool_use') {
               toolCalls.push({
                  id: block.id,
                  type: 'function',
                  function: {
                     name: block.name,
                     arguments: JSON.stringify(normalizeToolArguments(block.input || {}))
                  }
               });
            }
         }
         if (textParts.length || toolCalls.length) {
            normalized.push({
               role: 'assistant',
               content: textParts.join('\n') || null,
               ...(toolCalls.length ? { tool_calls: toolCalls } : {})
            });
         }
         continue;
      }

      if (msg.role === 'user' && Array.isArray(msg.content)) {
         let pendingText = [];
         const flushText = () => {
            if (pendingText.length) normalized.push({ role: 'user', content: pendingText.join('\n') });
            pendingText = [];
         };

         for (const block of msg.content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' && typeof block.text === 'string') {
               pendingText.push(block.text);
            } else if (block.type === 'tool_result') {
               flushText();
               normalized.push({
                  role: 'tool',
                  tool_call_id: block.tool_use_id,
                  content: getMessageTextContent(block.content),
                  ...(block.is_error ? { is_error: true } : {})
               });
            }
         }
         flushText();
         continue;
      }

      normalized.push({
         role: msg.role,
         content: getMessageTextContent(msg.content)
      });
   }

   return normalized;
}

function buildToolSystemPrompt(toolsOrContext) {
   const toolContext = toolsOrContext?.hasTools !== undefined ? toolsOrContext : buildToolContext(toolsOrContext);
   if (!toolContext.hasTools) return '';

   const defs = toolContext.tools.map(tool => {
      const obj = { name: tool.qwenName };
      const description = toolDescription(tool, toolContext);
      if (description) obj.description = description;
      if (tool.parameters) obj.parameters = compactSchema(cleanSchema(visibleParameters(tool.originalName, tool.parameters)));
      return obj;
   });
   const toolNames = defs.map(def => `"${def.name}"`).join(', ');

   return [
      '# Tool Use',
      '',
      `You are operating in an environment where the ONLY qwen-safe tool names available to you are: ${toolNames}.`,
      'These names are proxy-parsed text markers, not native functions. Do NOT use native tool syntax.',
      'These tools ARE available to you right now. NEVER say you lack access to tools or that a tool does not exist.',
      '',
      '## Available Tools',
      '```json',
      defs.map(def => JSON.stringify(def)).join('\n'),
      '```',
      '',
      '## How to Call a Tool',
      'Whenever a task requires using one of the tools above, output the call in this EXACT format and nothing else:',
      `${TOOL_CALLS_START}`,
      '[{"name":"tool_name","arguments":{...}}]',
      `${TOOL_CALLS_END}`,
      '',
      '## Rules',
      '1. Use ONLY the exact tool names listed above.',
      '2. The "arguments" field MUST be a valid JSON object matching the tool parameter schema.',
      '3. Always include all required parameters.',
      '4. Call exactly ONE tool per response, then STOP and wait for its result. Never guess or invent a tool result.',
      '5. If no tool is needed, respond in plain text without tool_calls tags.',
      '6. NEVER wrap the tool call block inside markdown code fences.',
      '7. Output ONLY the tool_calls block when calling tools, no prose before or after.',
      '8. Names like "fs_open_file", "shell_run", or "u_example" are correct proxy names, not native tools.'
   ].join('\n');
}

function safeJsonParse(text) {
   try {
      return { ok: true, value: JSON.parse(String(text || '').trim()) };
   } catch (e) {
      return { ok: false, error: e };
   }
}

function unwrapMarkdownFence(text) {
   const trimmed = String(text || '').trim();
   const match = trimmed.match(/^```(?:json|tool_call)?\s*([\s\S]*?)\s*```$/i);
   return match ? match[1].trim() : trimmed;
}

function repairLooseToolJson(text) {
   return balanceJsonBrackets(String(text || '')
      .trim()
      .replace(/"name="\s*/g, '"name": ')
      .replace(/"(name|input|arguments|args|parameters)"\s*=\s*/g, '"$1": '));
}

// Closes brackets the model left open ("...}]}]}" for "...}]}}]"); strings are skipped.
function balanceJsonBrackets(text) {
   const closer = { '{': '}', '[': ']' };
   const stack = [];
   let out = '';
   let inString = false;
   for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
         out += ch;
         if (ch === '\\') { out += text[++i] ?? ''; continue; }
         if (ch === '"') inString = false;
         continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{' || ch === '[') stack.push(ch);
      else if (ch === '}' || ch === ']') {
         if (!stack.length) continue;
         while (stack.length && closer[stack[stack.length - 1]] !== ch && stack.some(open => closer[open] === ch)) out += closer[stack.pop()];
         if (!stack.length || closer[stack[stack.length - 1]] !== ch) continue;
         stack.pop();
      }
      out += ch;
   }
   while (stack.length) out += closer[stack.pop()];
   return out;
}

function getToolCallInput(payload) {
   if (!payload || typeof payload !== 'object') return {};
   if (Object.prototype.hasOwnProperty.call(payload, 'input')) return payload.input;
   if (Object.prototype.hasOwnProperty.call(payload, 'arguments')) return payload.arguments;
   if (Object.prototype.hasOwnProperty.call(payload, 'args')) return payload.args;
   if (Object.prototype.hasOwnProperty.call(payload, 'parameters')) return payload.parameters;
   if (Object.prototype.hasOwnProperty.call(payload, 'function.arguments')) return payload['function.arguments'];
   return {};
}

function hasToolInputField(payload) {
   if (!payload || typeof payload !== 'object') return false;
   return Object.prototype.hasOwnProperty.call(payload, 'input')
      || Object.prototype.hasOwnProperty.call(payload, 'arguments')
      || Object.prototype.hasOwnProperty.call(payload, 'args')
      || Object.prototype.hasOwnProperty.call(payload, 'parameters')
      || Object.prototype.hasOwnProperty.call(payload, 'function.arguments');
}

function hasExplicitToolPayloadShape(payload) {
   if (!payload || typeof payload !== 'object') return false;
   if (Array.isArray(payload)) return payload.some(item => hasExplicitToolPayloadShape(item));
   if (Array.isArray(payload.tool_calls)) return payload.tool_calls.some(item => hasExplicitToolPayloadShape(item));
   if (payload.function && typeof payload.function === 'object') return hasExplicitToolPayloadShape(payload.function);
   const name = payload.name || payload['function.name'];
   return typeof name === 'string' && name.trim() && hasToolInputField(payload);
}

function extractCallsFromPayload(payload, toolContext, options = {}) {
   const valid = [];
   const invalid = [];

   const visit = (item) => {
      if (!item || typeof item !== 'object') return;
      if (item.function && typeof item.function === 'object') {
         visit(item.function);
         return;
      }
      if (Array.isArray(item.tool_calls)) {
         item.tool_calls.forEach(visit);
         return;
      }
      const name = item.name || item['function.name'];
      if (typeof name !== 'string' || !name.trim()) return;
      if (options.requireInputField && !hasToolInputField(item)) return;
      const originalName = resolveToolName(name, toolContext);
      if (!originalName) {
         invalid.push({ name, reason: 'unknown_tool_name' });
         return;
      }
      valid.push({
         name: originalName,
         arguments: normalizeToolArguments(getToolCallInput(item))
      });
   };

   if (Array.isArray(payload)) payload.forEach(visit);
   else visit(payload);

   return { valid, invalid };
}

function removeRanges(text, ranges) {
   if (!ranges.length) return String(text || '').trim();
   const sorted = ranges.slice().sort((a, b) => a[0] - b[0]);
   let out = '';
   let cursor = 0;
   for (const [start, end] of sorted) {
      if (start < cursor) continue;
      out += text.slice(cursor, start);
      cursor = end;
   }
   out += text.slice(cursor);
   return out.trim();
}

function addParsedToolPayload(raw, range, source, toolContext, state, options = {}) {
   const unwrapped = unwrapMarkdownFence(raw);
   let parsed = safeJsonParse(unwrapped);
   if (!parsed.ok) parsed = safeJsonParse(repairLooseToolJson(unwrapped));
   // Arguments written as escaped JSON ({\"city\":\"Paris\"}).
   if (!parsed.ok && unwrapped.includes('\\"')) parsed = safeJsonParse(repairLooseToolJson(unwrapped.replace(/\\"/g, '"')));
   if (!parsed.ok) {
      state.invalidToolCalls.push({ source, reason: 'malformed_json' });
      if (range) state.ranges.push(range);
      state.sawToolSyntax = true;
      return;
   }

   if (options.requireExplicitToolShape && !hasExplicitToolPayloadShape(parsed.value)) return;

   const { valid, invalid } = extractCallsFromPayload(parsed.value, toolContext, options);
   if (valid.length > 0) state.toolCalls.push(...valid);
   if (range && valid.length > 0) state.claimedRanges.push(range);
   if (range && (valid.length > 0 || invalid.length > 0)) state.ranges.push(range);
   if (invalid.length > 0) state.invalidToolCalls.push(...invalid.map(item => ({ ...item, source })));
   if (valid.length > 0 || invalid.length > 0) state.sawToolSyntax = true;
}

function collectRegexToolBlocks(text, regex, source, toolContext, state) {
   let match;
   while ((match = regex.exec(text)) !== null) {
      const start = match.index;
      const end = match.index + match[0].length;
      // Skip blocks nested inside an already-parsed block to avoid duplicate tool calls.
      if (state.claimedRanges.some(([s, e]) => start < e && end > s)) continue;
      addParsedToolPayload(match[1], [match.index, match.index + match[0].length], source, toolContext, state);
   }
}

function findFirstJsonObject(text, startAt = 0) {
   const start = text.indexOf('{', startAt);
   if (start === -1) return null;
   let depth = 0;
   let inString = false;
   let escape = false;
   for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === '{') depth++;
      else if (ch === '}') {
         depth--;
         if (depth === 0) return { raw: text.slice(start, i + 1), start, end: i + 1 };
      }
   }
   return null;
}

function countTextOccurrences(text, needle) {
   if (!needle) return 0;
   let count = 0;
   let index = 0;
   while ((index = text.indexOf(needle, index)) !== -1) {
      count++;
      index += needle.length;
   }
   return count;
}

function isProbablyIncompleteJson(text) {
   const trimmed = String(text || '').trim();
   if (!/^[\[{]/.test(trimmed) || !/"(?:tool_calls|function|function\.name|arguments|input|args|parameters|function\.arguments)"\s*:/.test(trimmed)) return false;
   if (safeJsonParse(trimmed).ok) return false;
   const stack = [];
   let inString = false;
   let escape = false;
   for (const ch of trimmed) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === '{' || ch === '[') stack.push(ch);
      if (ch === '}' || ch === ']') {
         const open = stack.pop();
         if ((ch === '}' && open !== '{') || (ch === ']' && open !== '[')) return false;
      }
   }
   return inString || stack.length > 0 || /[:,]\s*$/.test(trimmed);
}

function detectIncompleteToolSyntax(text) {
   const value = String(text || '');
   const lower = value.toLowerCase();
   if (countTextOccurrences(lower, TOOL_CALLS_START) > countTextOccurrences(lower, TOOL_CALLS_END)) return { reason: 'incomplete_tool_call', source: 'xml_tool_calls' };
   if (countTextOccurrences(lower, TOOL_CALL_START) > countTextOccurrences(lower, TOOL_CALL_END)) return { reason: 'incomplete_tool_call', source: 'xml_tool_call' };
   if (countTextOccurrences(lower, TOOL_MARKER_START.toLowerCase()) > countTextOccurrences(lower, TOOL_MARKER_END.toLowerCase())) return { reason: 'incomplete_tool_call', source: 'marker_tool_call' };
   const fenceStart = value.search(/```tool_call\b/i);
   if (fenceStart !== -1 && value.indexOf('```', fenceStart + 3) === -1) return { reason: 'incomplete_tool_call', source: 'fenced_tool_call' };
   if (isProbablyIncompleteJson(unwrapMarkdownFence(value))) return { reason: 'incomplete_tool_call', source: 'json_tool_call' };
   return null;
}

function hasToolSyntax(text) {
   const value = String(text || '');
   const lower = value.toLowerCase();
   return lower.includes(TOOL_CALLS_START)
      || lower.includes(TOOL_CALL_START)
      || lower.includes(TOOL_MARKER_START.toLowerCase())
      || lower.includes('```tool_call')
      || lower.includes('"tool_calls"')
      || lower.includes('function.name')
      || TOOL_REFUSAL_RE.test(value);
}

function parseToolCalls(text, toolContext = null) {
   const sourceText = String(text || '');
   const allowFallbackJson = !!toolContext?.hasTools;
   const state = {
      toolCalls: [],
      invalidToolCalls: [],
      ranges: [],
      claimedRanges: [],
      sawToolSyntax: hasToolSyntax(sourceText)
   };

   collectRegexToolBlocks(sourceText, /<tool_calls>\s*([\s\S]*?)\s*<\/tool_calls>/gi, 'xml_tool_calls', toolContext, state);
   collectRegexToolBlocks(sourceText, /##TOOL_CALL##\s*([\s\S]*?)\s*##END_CALL##/gi, 'marker_tool_call', toolContext, state);
   collectRegexToolBlocks(sourceText, /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, 'xml_tool_call', toolContext, state);
   collectRegexToolBlocks(sourceText, /```tool_call\s*([\s\S]*?)```/gi, 'fenced_tool_call', toolContext, state);

   if (state.toolCalls.length === 0 && allowFallbackJson) {
      const trimmed = unwrapMarkdownFence(sourceText);
      const parsed = safeJsonParse(trimmed);
      if (parsed.ok && hasExplicitToolPayloadShape(parsed.value)) {
         const before = state.toolCalls.length;
         const { valid, invalid } = extractCallsFromPayload(parsed.value, toolContext, { requireInputField: true });
         state.toolCalls.push(...valid);
         state.invalidToolCalls.push(...invalid.map(item => ({ ...item, source: 'bare_json' })));
         if (state.toolCalls.length > before || invalid.length > 0) state.ranges.push([0, sourceText.length]);
         if (valid.length || invalid.length) state.sawToolSyntax = true;
      }
   }

   if (state.toolCalls.length === 0 && allowFallbackJson) {
      const firstObj = findFirstJsonObject(sourceText);
      if (firstObj && /"name"\s*:|"tool_calls"\s*:|"function"\s*:|"function\.name"\s*:/.test(firstObj.raw)) {
         addParsedToolPayload(firstObj.raw, [firstObj.start, firstObj.end], 'embedded_json', toolContext, state, {
            requireExplicitToolShape: true,
            requireInputField: true
         });
      }
   }

   if (state.toolCalls.length === 0 && /function\.name\s*:/i.test(sourceText)) {
      const nameMatch = sourceText.match(/function\.name\s*:\s*([^\n]+)/i);
      const argsMatch = sourceText.match(/function\.arguments\s*:\s*([\s\S]+)/i);
      if (nameMatch) {
         addParsedToolPayload(JSON.stringify({
            name: nameMatch[1].trim(),
            arguments: argsMatch ? argsMatch[1].trim() : {}
         }), [0, sourceText.length], 'textkv', toolContext, state);
      }
   }

   // The model sometimes wraps a call in a tag named after the tool: <write_file>{...}</write_file>.
   if (state.toolCalls.length === 0 && toolContext?.hasTools) collectToolNameTags(sourceText, toolContext, state);

   return {
      toolCalls: state.toolCalls,
      textContent: removeRanges(sourceText, state.ranges),
      invalidToolCalls: state.invalidToolCalls,
      sawToolSyntax: state.sawToolSyntax
   };
}

const TOOL_NAME_TAG_RE = /(?:^|\n)[ \t]*<([A-Za-z_][\w.-]*)>/g;

function collectToolNameTags(text, toolContext, state) {
   let match;
   TOOL_NAME_TAG_RE.lastIndex = 0;
   while ((match = TOOL_NAME_TAG_RE.exec(text)) !== null) {
      const tag = match[1];
      const name = resolveToolName(tag, toolContext);
      if (!name) continue;
      const open = match.index + match[0].length;
      const start = open - tag.length - 2;
      const close = text.indexOf(`</${tag}>`, open);
      const bodyEnd = close === -1 ? text.length : close;
      const end = close === -1 ? text.length : close + tag.length + 3;
      const body = unwrapMarkdownFence(text.slice(open, bodyEnd).trim());
      let parsed = safeJsonParse(body);
      if (!parsed.ok) parsed = safeJsonParse(repairLooseToolJson(body));
      let value = parsed.ok ? parsed.value : null;
      if (Array.isArray(value) && value.length === 1) value = value[0];
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
         // A bare or broken tag is a failed call, not an answer.
         state.invalidToolCalls.push({ source: 'tool_name_tag', reason: 'malformed_json' });
         state.ranges.push([start, end]);
         state.sawToolSyntax = true;
         return;
      }
      const explicit = typeof value.name === 'string' && resolveToolName(value.name, toolContext)
         && (value.arguments !== undefined || value.parameters !== undefined || value.input !== undefined);
      const payload = explicit ? value : { name: tag, arguments: value };
      addParsedToolPayload(JSON.stringify(payload), [start, end], 'tool_name_tag', toolContext, state);
      return;
   }
}

function detectRepeatedToolCallIssue(toolCalls, recentToolHistory, toolContext) {
   if (!recentToolHistory || recentToolHistory.skipRepeatGuard || !recentToolHistory.completed?.size) return null;
   if (!Array.isArray(toolCalls) || toolCalls.length !== 1) return null;
   const call = toolCalls[0];
   const signature = getToolCallSignature(call.name, call.arguments, toolContext);
   const previous = recentToolHistory.completed.get(signature);
   if (!previous) return null;
   return {
      reason: 'repeated_same_tool_call',
      toolName: call.name,
      arguments: call.arguments,
      resultPreview: previous.resultPreview
   };
}

// The model sometimes writes a tool result itself in the format results are shown to it.
const FABRICATED_RESULT_RE = /^\s*Tool "([^"]+)" (?:returned|error):/m;

function detectToolOutputIssue(content, parsed, recentToolHistory = null, toolContext = null) {
   if (parsed.argError) return parsed.argError;
   const repeated = detectRepeatedToolCallIssue(parsed.toolCalls, recentToolHistory, toolContext);
   if (repeated) return repeated;
   if (parsed.toolCalls.length > 0) return null;
   const incomplete = detectIncompleteToolSyntax(content);
   if (incomplete) return incomplete;
   const refusal = String(content || '').match(TOOL_REFUSAL_RE);
   if (refusal) return { reason: 'blocked_tool_name', toolName: refusal[1] };
   const fabricated = String(content || '').match(FABRICATED_RESULT_RE);
   if (fabricated) return { reason: 'fabricated_tool_result', toolName: fabricated[1] };
   if (parsed.invalidToolCalls.length > 0) return parsed.invalidToolCalls[0];
   if (parsed.sawToolSyntax || LEAKED_TOOL_MARKUP_RE.test(String(content || ''))) return { reason: 'malformed_tool_call' };
   return null;
}

function buildToolCorrectionPrompt(issue, toolContext) {
   const toolNames = (toolContext?.qwenNames || []).map(name => `"${name}"`).join(', ');
   const reason = issue?.reason || 'invalid_tool_output';
   if (reason === 'repeated_same_tool_call') {
      const qwenToolName = getQwenNameForTool(issue.toolName, toolContext);
      return [
         '# Tool Loop Correction',
         `You already called "${qwenToolName}" with the same arguments and received a tool result.`,
         'Do NOT call that same tool again with the same arguments.',
         issue.resultPreview ? `Recent tool result:\n${issue.resultPreview}` : '',
         'Use the existing tool result to answer the user in plain text.',
         `Do not output ${TOOL_CALLS_START} or any other tool-call marker unless a different tool or different arguments are genuinely required.`
      ].filter(Boolean).join('\n');
   }
   if (reason === 'fabricated_tool_result') {
      return [
         '# Tool Result Correction',
         `You wrote a "${issue.toolName}" tool result yourself. Tool results come only from the system after you call a tool; never write them.`,
         'If you need that information, output ONLY the tool call in this format:',
         `${TOOL_CALLS_START}`,
         '[{"name":"tool_name","arguments":{"param":"value"}}]',
         `${TOOL_CALLS_END}`,
         'Otherwise answer in plain text using only results you were actually given.'
      ].join('\n');
   }
   if (reason === 'edit_already_applied') {
      return [
         '# Repeated Edit Correction',
         `${issue.file} already contains this text, so that edit is already done: ${clipMiddle(issue.text, 200)}`,
         'Do NOT apply it again. Continue with the next step of the user\'s request, or answer in plain text if it is complete.'
      ].join('\n');
   }
   if (reason === 'read_only_request') {
      return [
         '# Read-Only Request Correction',
         `The user did not ask to create or change any file, so do NOT write or edit ${issue.file || 'files'}.`,
         'Answer the user in plain text from the tool results you already have, or call a read-only tool if you still need information.'
      ].join('\n');
   }
   if (reason === 'write_unchanged') {
      return [
         '# Unchanged Write Correction',
         `${issue.file} already has exactly that content, so the write changes nothing.`,
         'Do NOT write it again. If the user only asked to see or explain the file, answer in plain text from the tool result. Otherwise continue with the next step of the request.'
      ].join('\n');
   }
   if (reason === 'invalid_arguments') {
      const tool = toolContext?.tools?.find(t => t.originalName === issue.toolName);
      const params = tool?.parameters ? JSON.stringify(compactSchema(cleanSchema(visibleParameters(tool.originalName, tool.parameters)))) : '';
      return [
         '# Tool Argument Correction',
         `Your "${getQwenNameForTool(issue.toolName, toolContext)}" call had invalid arguments: ${issue.error}.`,
         params ? `Its parameters schema: ${params}` : '',
         'If the user\'s request really needs this tool, output ONLY the corrected call in this format:',
         `${TOOL_CALLS_START}`,
         '[{"name":"tool_name","arguments":{"param":"value"}}]',
         `${TOOL_CALLS_END}`,
         'If no tool is needed (for example a greeting or a question you can answer), reply in plain text instead.'
      ].filter(Boolean).join('\n');
   }
   if (reason === 'incomplete_tool_call') {
      return [
         '# Tool Call Truncation Recovery',
         'Your previous tool call was cut off or incomplete.',
         `Available qwen-safe tool names: ${toolNames}.`,
         'Re-emit the complete intended tool call from scratch.',
         'Output ONLY one complete valid tool call block in this exact format, with no prose:',
         `${TOOL_CALLS_START}`,
         '[{"name":"tool_name","arguments":{"param":"value"}}]',
         `${TOOL_CALLS_END}`,
         'Use only a listed qwen-safe tool name.'
      ].join('\n');
   }
   return [
      '# Tool Format Correction',
      `Your previous output was invalid (${reason}).`,
      `Available qwen-safe tool names: ${toolNames}.`,
      'These are proxy text markers, not native tools.',
      'Output ONLY one valid tool call block in this exact format, with no prose:',
      `${TOOL_CALLS_START}`,
      '[{"name":"tool_name","arguments":{"param":"value"}}]',
      `${TOOL_CALLS_END}`,
      'Use only a listed qwen-safe tool name.'
   ].join('\n');
}

// Maps proxy tool names in text back to the client's names.
function restoreToolNames(text, toolContext) {
   if (typeof text !== 'string' || !text || !toolContext?.tools?.length) return text;
   let out = text;
   for (const tool of toolContext.tools) {
      if (!tool.qwenName || tool.qwenName === tool.originalName) continue;
      const escaped = tool.qwenName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`\\b${escaped}\\b`, 'g'), tool.originalName);
   }
   return out;
}

// Lines the model copies from our hints, and narration of the call it is making.
const HINT_ECHO_RE = /^[ \t]*(?:The user's (?:current|new) request is:.*|If it is already done, answer the user directly.*|If it needs files, commands or other actions, call the matching tool.*|(?:This|The) task is complete, so I will answer directly\.?)[ \t]*$/gim;
const CALL_NARRATION_RE = /^[ \t]*This tool call\b.*$/gim;

// Removes prompt text the model echoes back: client reminders, our hints, and results it invents next to a call.
function cleanModelText(text, hasCalls) {
   let out = String(text || '');
   const reminder = out.search(/<system-reminder>/i);
   if (reminder !== -1) out = out.slice(0, reminder);
   if (hasCalls) {
      const fabricated = out.search(FABRICATED_RESULT_RE);
      if (fabricated !== -1) out = out.slice(0, fabricated);
      out = out.replace(CALL_NARRATION_RE, '');
   }
   // An empty tag pair (<bash></bash>) is left over from a call written next to it.
   out = out.replace(/<\/?background-result>/gi, '').replace(/<([A-Za-z_][\w.-]*)>\s*<\/\1>/g, '').replace(HINT_ECHO_RE, '').replace(/\n{3,}/g, '\n\n').trim();
   // Stray markdown or an empty JSON list ("[]", "{}") is not an answer.
   return /^[#*`\-_=>\s]*$/.test(out) || /^[\s[\]{}]*$/.test(out) ? '' : out;
}

function buildToolResultFromJimmyRaw(raw, toolContext, recentToolHistory = null) {
   const parsed = parseJimmyResponse(raw);
   // Repair before the repeat guard so it compares the call that is actually sent.
   const toolParsed = finalizeToolCalls(parseToolCalls(parsed.content, toolContext), toolContext);
   toolParsed.textContent = restoreToolNames(cleanModelText(toolParsed.textContent, toolParsed.toolCalls.length > 0), toolContext);
   return {
      raw,
      stats: parsed.stats,
      content: parsed.content,
      ...toolParsed,
      issue: detectToolOutputIssue(parsed.content, toolParsed, recentToolHistory, toolContext)
   };
}

// A call that is still invalid after the retry is dropped; the client would only bounce it back.
function dropInvalidToolCall(toolResult) {
   const issue = toolResult.issue;
   if (!['invalid_arguments', 'edit_already_applied', 'write_unchanged', 'read_only_request'].includes(issue?.reason)) return toolResult;
   const fallback = issue.reason === 'edit_already_applied'
      ? `${issue.file} already has that change, so no edit is needed.`
      : issue.reason === 'read_only_request'
         ? 'You did not ask me to change any files, so I left them as they are.'
         : issue.reason === 'write_unchanged'
         ? `${issue.file} already has that content, so no write is needed.`
         : `I could not form a valid ${issue.toolName} call (${issue.error}). Please rephrase the request.`;
   return { ...toolResult, toolCalls: [], textContent: toolResult.textContent || fallback, issue: null };
}

function suppressRepeatedToolCallLoop(toolResult) {
   if (toolResult.issue?.reason !== 'repeated_same_tool_call') return toolResult;
   const fallbackText = [
      toolResult.textContent,
      !toolResult.textContent && toolResult.issue.resultPreview
         ? `I already ran ${toolResult.issue.toolName} and it returned:\n${toolResult.issue.resultPreview}`
         : ''
   ].filter(Boolean).join('\n\n');
   return {
      ...toolResult,
      toolCalls: [],
      textContent: fallbackText,
      issue: null
   };
}

function applyToolCorrectionToJimmyRequest(upstreamRequest, issue, toolContext) {
   const retryRequest = JSON.parse(JSON.stringify(upstreamRequest));
   const correction = buildToolCorrectionPrompt(issue, toolContext);
   if (!Array.isArray(retryRequest.messages) || retryRequest.messages.length === 0) return retryRequest;
   const lastIndex = retryRequest.messages.length - 1;
   retryRequest.messages[lastIndex] = {
      ...retryRequest.messages[lastIndex],
      content: `${correction}\n\n${retryRequest.messages[lastIndex].content || ''}`
   };
   return retryRequest;
}

// Upstream has a hard 6144-token context and returns an empty body past it.

const CONTEXT_TOKENS = 6144;
const CHARS_PER_TOKEN = 3.2;
const OUTPUT_RESERVE_TOKENS = 1280;
const MIN_OUTPUT_TOKENS = 256;
const PROMPT_OVERHEAD_TOKENS = 160;
const CLIENT_SYSTEM_MAX_CHARS = 2500;
const TOOL_DESC_MAX_CHARS = 160;
const MESSAGE_MAX_CHARS = 2400;

// ~3.2 ASCII chars per token; non-ASCII counts as one token per char.
function estimateTokens(text) {
   text = text || '';
   let nonAscii = 0;
   for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) nonAscii++;
   return Math.ceil((text.length - nonAscii) / CHARS_PER_TOKEN + nonAscii) + 4;
}

// How many characters of `text` fit in `tokens`, at that text's own density.
function charsForTokens(text, tokens) {
   text = text || '';
   const cost = estimateTokens(text) - 4;
   if (cost <= 0) return text.length;
   return Math.max(0, Math.floor(text.length * Math.max(0, tokens) / cost));
}

// Clips until the estimate fits; mixed-density text can overshoot charsForTokens.
function clipToTokens(text, tokens, clip = clipMiddle) {
   text = text || '';
   if (estimateTokens(text) <= tokens) return text;
   let chars = charsForTokens(text, tokens - 4);
   let out = clip(text, chars);
   for (let i = 0; i < 8 && chars > 0 && estimateTokens(out) > tokens; i++) {
      chars = Math.floor(chars * Math.max(0, tokens - 4) / Math.max(1, estimateTokens(out) - 4) * 0.95);
      out = clip(text, chars);
   }
   return out;
}

function clipMiddle(text, maxChars) {
   text = text || '';
   if (text.length <= maxChars) return text;
   if (maxChars < 80) return text.slice(0, Math.max(0, maxChars));
   const marker = '\n...[truncated]...\n';
   const head = Math.floor((maxChars - marker.length) * 0.6);
   const tail = maxChars - marker.length - head;
   return text.slice(0, head) + marker + text.slice(text.length - tail);
}

// Keeps env lines (cwd, platform, date) so the model does not invent paths.
const ENV_LINE_RE = /(working directory|^\s*-?\s*(platform|shell|os version|is a git repository)\s*:|<cwd>|today's date)/i;

function environmentBlock(text) {
   const envLines = String(text || '').split('\n').filter(line => ENV_LINE_RE.test(line) && line.length < 300).slice(0, 8);
   return envLines.length ? '# Environment\n' + envLines.map(line => line.trim()).join('\n') : '';
}

function compactClientSystem(text, maxChars = CLIENT_SYSTEM_MAX_CHARS) {
   text = String(text || '').replace(/^x-anthropic-billing-header:.*$\n?/gm, '').trim();
   if (text.length <= maxChars) return text;
   const env = environmentBlock(text);
   return [env, clipMiddle(text, Math.max(400, maxChars - env.length - 1))].filter(Boolean).join('\n');
}

// Client compaction prompts (opencode, Claude Code, Codex) ask for a summary of the conversation.
const SUMMARY_REQUEST_RE = /summari[sz]e the conversation above into a structured summary|create a detailed summary of the conversation so far|context checkpoint compaction/i;
const SUMMARY_REQUEST_MIN_CHARS = 200;
const SMALL_TALK_RE = /^(hi+|hey+|hello+|hola|yo|namaste|sup|gm|good (morning|afternoon|evening|night)|thanks?( you)?|thx|ty|bye)( (there|bro|buddy|man|all|everyone))?[\s!.?,]*$/i;
const SMALL_TALK_HINT = '\nThe user\'s last message is small talk. Reply briefly and naturally in plain text. Do not repeat these instructions or the environment details.';
const SUMMARY_SYSTEM = 'Write the summary the last message asks for. Use only what the user and assistant actually said and did in this conversation; do not invent goals, files or next steps.';

// Small talk keeps a short persona prompt whole, but only the opening of a long agent prompt,
// whose tail (instruction files, skill lists) the model otherwise starts talking about.
const SMALL_TALK_SYSTEM_CHARS = 800;

function smallTalkSystem(text) {
   text = String(text || '').replace(/^x-anthropic-billing-header:.*$\n?/gm, '').trim();
   if (text.length <= CLIENT_SYSTEM_MAX_CHARS) return text;
   let head = '';
   for (const line of text.split('\n')) {
      if (head.length + line.length + 1 > SMALL_TALK_SYSTEM_CHARS) break;
      head += (head ? '\n' : '') + line;
   }
   return head || text.slice(0, SMALL_TALK_SYSTEM_CHARS);
}

function lastUserText(messages) {
   const last = Array.isArray(messages) ? messages[messages.length - 1] : null;
   if (last?.role !== 'user') return '';
   if (Array.isArray(last.content) && last.content.some(block => block?.type === 'tool_result')) return '';
   return userRequestText(last.content);
}

// "summary" and "smalltalk" turns go out without tools, so a greeting or a compaction never becomes a tool call.
function turnMode(messages) {
   const text = lastUserText(messages);
   if (text.length >= SUMMARY_REQUEST_MIN_CHARS && SUMMARY_REQUEST_RE.test(text)) return 'summary';
   if (SMALL_TALK_RE.test(text.trim())) return 'smalltalk';
   return 'normal';
}

function shortDescription(desc, max) {
   if (typeof desc !== 'string') return '';
   let d = desc.replace(/<([a-z][\w-]*)(?:\s[^<>]*)?>[\s\S]*?<\/\1>/gi, ' ').replace(/\s+/g, ' ').trim();
   const stop = d.search(/(?<=[.!?])\s/);
   if (stop > 20 && stop < max) d = d.slice(0, stop);
   return d.length > max ? d.slice(0, max - 1).trimEnd() + '…' : d;
}

// Deep enough for arrays of objects inside arrays (question options).
const SCHEMA_MAX_DEPTH = 4;

// Keeps types, enums, nesting and required; drops per-field descriptions.
function compactSchema(schema, depth = 0) {
   if (!schema || typeof schema !== 'object') return schema;
   const out = {};
   if (schema.type) out.type = schema.type;
   if (Array.isArray(schema.enum)) out.enum = schema.enum.slice(0, 8);
   if (Number.isInteger(schema.minItems) && schema.minItems > 0) out.minItems = schema.minItems;
   if (schema.type === 'array' && schema.items && typeof schema.items === 'object') {
      out.items = depth >= SCHEMA_MAX_DEPTH ? { type: schema.items.type || 'object' } : compactSchema(schema.items, depth + 1);
   }
   for (const key of ['anyOf', 'oneOf']) {
      if (Array.isArray(schema[key]) && !out.type) {
         const branches = schema[key].filter(Boolean);
         const types = [...new Set(branches.flatMap(s => Array.isArray(s.type) ? s.type : [s.type]))];
         out.type = types.length && types.every(Boolean) ? types.join('|') : 'any';
      }
   }
   if (schema.properties && typeof schema.properties === 'object') {
      const props = {};
      for (const [name, value] of Object.entries(schema.properties)) {
         props[name] = depth >= SCHEMA_MAX_DEPTH ? { type: (value && value.type) || 'any' } : compactSchema(value, depth + 1);
      }
      out.properties = props;
   }
   if (Array.isArray(schema.required) && schema.required.length) out.required = schema.required;
   return out;
}

// Drops whole lines from the middle; the tail gets the larger share.
function clipLinesMiddle(text, maxChars) {
   text = text || '';
   if (text.length <= maxChars) return text;
   const marker = '...[truncated]...';
   const lines = text.split('\n');
   const budget = maxChars - marker.length - 2;
   const head = [];
   let used = 0;
   for (const line of lines) {
      if (used + line.length + 1 > budget * 0.35) break;
      head.push(line);
      used += line.length + 1;
   }
   const tail = [];
   for (let i = lines.length - 1; i >= head.length; i--) {
      if (used + lines[i].length + 1 > budget) break;
      tail.unshift(lines[i]);
      used += lines[i].length + 1;
   }
   if (!head.length && !tail.length) return clipMiddle(text, maxChars);
   return [...head, marker, ...tail].join('\n');
}

// User text without client context blocks (<system-reminder>, <environment_context>).
function userRequestText(content) {
   const text = typeof content === 'string' ? content : getMessageTextContent(content);
   const stripped = String(text || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
   if (/^<(environment_context|user_instructions|permissions)\b/i.test(stripped)) return '';
   return stripped;
}

// Restates the request so the model stops calling tools once it is done.
function followUpToolHint(messages) {
   let request = '';
   let afterTool = false;
   for (let i = (messages?.length || 0) - 1; i >= 0; i--) {
      const message = messages[i];
      if (message?.role === 'tool') { afterTool = true; continue; }
      if (message?.role !== 'user') continue;
      request = userRequestText(message.content);
      if (request) break;
   }
   if (!request) return '\nUse a tool if needed, or respond in plain text if the task is complete or no tool is required.';
   const quoted = clipMiddle(request.replace(/\s+/g, ' '), 400);
   return afterTool
      ? `\nThe user's current request is: "${quoted}"\nIf it is already done, answer the user directly in one or two plain sentences (state the result, for example the command output) and do NOT call another tool. Otherwise call the single next tool needed.`
      : `\nThe user's new request is: "${quoted}"\nIf it needs files, commands or other actions, call the matching tool now; otherwise answer in plain text.`;
}

// The upstream model is text-only; an image turn becomes a note so the turn is not lost.
const IMAGE_PART_TYPES = new Set(['image_url', 'image', 'input_image']);
const IMAGE_PLACEHOLDER = '[image omitted: this model cannot see images]';

// With tools off the model copies any call markup it sees, so past calls become plain notes.
function renderHistoryCalls(calls, toolsOn) {
   if (toolsOn) return `${TOOL_CALLS_START}\n${JSON.stringify(calls)}\n${TOOL_CALLS_END}`;
   return calls.map(call => `(Called tool "${call.name}" with ${JSON.stringify(call.arguments ?? {})}.)`).join('\n');
}

function isToolResultMessage(message) {
   return message?.role === 'user' && /^Tool "[^"]*" (returned|error):/.test(message.content || '');
}

// Trims the system prompt and older messages so prompt + output fit the context.
function fitJimmyRequest(request) {
   if (!request || !Array.isArray(request.messages)) return request;
   const chatOptions = { ...(request.chatOptions || {}) };
   const requestedOut = typeof chatOptions.maxTokens === 'number' && chatOptions.maxTokens > 0
      ? chatOptions.maxTokens
      : OUTPUT_RESERVE_TOKENS;
   const reserve = Math.max(MIN_OUTPUT_TOKENS, Math.min(requestedOut, OUTPUT_RESERVE_TOKENS));
   const promptBudget = CONTEXT_TOKENS - reserve - PROMPT_OVERHEAD_TOKENS;

   let systemPrompt = chatOptions.systemPrompt || '';
   const maxSystemTokens = Math.floor(promptBudget * 0.7);
   if (estimateTokens(systemPrompt) > maxSystemTokens) {
      systemPrompt = clipToTokens(systemPrompt, maxSystemTokens, clipLinesMiddle);
   }
   let remaining = promptBudget - estimateTokens(systemPrompt);

   let attachment = request.attachment;
   if (attachment && typeof attachment === 'object' && typeof attachment.content === 'string') {
      attachment = { ...attachment, content: clipToTokens(attachment.content, Math.floor(remaining * 0.4)) };
      remaining -= estimateTokens(attachment.content);
   }

   // Newest message is clipped only if it alone does not fit.
   const lastIndex = request.messages.length - 1;
   const source = request.messages.map((m, i) => {
      const text = typeof m.content === 'string' ? m.content : String(m.content || '');
      return { ...m, content: i === lastIndex ? text : clipToTokens(text, Math.ceil(MESSAGE_MAX_CHARS / CHARS_PER_TOKEN) + 4) };
   });
   // A large newest tool result leaves room for the request that led to it.
   const latestUserIndex = source.findLastIndex(m => m.role === 'user' && !isToolResultMessage(m));
   if (lastIndex > latestUserIndex && latestUserIndex >= 0 && isToolResultMessage(source[lastIndex])) {
      const room = remaining - Math.min(400, estimateTokens(userRequestText(source[latestUserIndex].content)) + 40);
      if (estimateTokens(source[lastIndex].content) > room) source[lastIndex] = { ...source[lastIndex], content: clipToTokens(source[lastIndex].content, Math.max(200, room)) };
   }
   const kept = [];
   let firstKeptIndex = source.length;
   for (let i = source.length - 1; i >= 0; i--) {
      const cost = estimateTokens(source[i].content);
      if (cost <= remaining) {
         kept.unshift(source[i]);
         remaining -= cost;
      } else if (kept.length === 0) {
         const clipped = { ...source[i], content: clipToTokens(source[i].content, Math.max(64, remaining)) };
         kept.unshift(clipped);
         remaining -= estimateTokens(clipped.content);
      } else {
         break;
      }
      firstKeptIndex = i;
   }

   // When the request that started this tool chain fell out of the window, restate it in front.
   const isRequest = m => m.role === 'user' && !isToolResultMessage(m) && !!userRequestText(m.content);
   const prefix = '[Earlier conversation trimmed to fit context.] Original request:\n';
   let summarized = false;
   if (!kept.some(isRequest)) {
      let requestIndex = -1;
      for (let i = firstKeptIndex - 1; i >= 0; i--) {
         if (isRequest(source[i])) { requestIndex = i; break; }
      }
      if (requestIndex >= 0) {
         const text = userRequestText(source[requestIndex].content);
         const wanted = Math.min(400, estimateTokens(prefix + clipMiddle(text, 1200)));
         while (kept.length > 1 && remaining < wanted) remaining += estimateTokens(kept.shift().content);
         if (remaining > 40) {
            const clippedRequest = clipToTokens(clipMiddle(text, 1200), remaining - estimateTokens(prefix));
            if (clippedRequest.length >= 80 || clippedRequest.length === text.length) {
               const summary = prefix + clippedRequest;
               remaining -= estimateTokens(summary);
               if (kept[0] && kept[0].role === 'user') kept[0] = { ...kept[0], content: summary + '\n\n' + kept[0].content };
               else kept.unshift({ role: 'user', content: summary });
               summarized = true;
            }
         }
      }
   }
   if (!summarized && kept[0]?.role === 'assistant') {
      const note = { role: 'user', content: '[Earlier conversation trimmed to fit context.]' };
      remaining -= estimateTokens(note.content);
      kept.unshift(note);
   }

   chatOptions.systemPrompt = systemPrompt;
   const promptTokens = promptBudget - remaining + PROMPT_OVERHEAD_TOKENS;
   chatOptions.maxTokens = Math.min(requestedOut, Math.max(MIN_OUTPUT_TOKENS, CONTEXT_TOKENS - promptTokens));
   const fitted = { ...request, messages: kept, chatOptions };
   if (attachment !== request.attachment) fitted.attachment = attachment;
   return fitted;
}

// Coerces tool arguments to the schema; strict clients reject malformed calls.

function schemaTypes(prop) {
   if (!prop || typeof prop !== 'object') return [];
   if (Array.isArray(prop.type)) return prop.type.map(String);
   if (typeof prop.type === 'string') return [prop.type];
   for (const key of ['anyOf', 'oneOf']) {
      if (Array.isArray(prop[key])) return prop[key].flatMap(schemaTypes);
   }
   return [];
}

function matchesSchemaType(value, type) {
   switch (type) {
      case 'string': return typeof value === 'string';
      case 'number': return typeof value === 'number' && Number.isFinite(value);
      case 'integer': return Number.isInteger(value);
      case 'boolean': return typeof value === 'boolean';
      case 'null': return value === null;
      case 'array': return Array.isArray(value);
      case 'object': return !!value && typeof value === 'object' && !Array.isArray(value);
      default: return true;
   }
}

function coerceToolArgs(args, schema, nested = false) {
   if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
   const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object'
      ? schema.properties
      : null;
   // No declared properties means a free-form object (env maps, MCP passthrough).
   if (!props || !Object.keys(props).length) return args;
   const required = new Set(Array.isArray(schema.required) ? schema.required : []);
   // Top level drops keys the model invents; nested objects follow JSON Schema and keep them unless forbidden.
   const allowExtra = nested
      ? schema.additionalProperties !== false
      : schema.additionalProperties !== undefined && schema.additionalProperties !== false;
   const out = {};
   for (const [key, value] of Object.entries(args)) {
      if (key === '__proto__') continue;
      const prop = Object.prototype.hasOwnProperty.call(props, key) ? props[key] : null;
      if (!prop) {
         if (allowExtra) out[key] = value;
         continue;
      }
      const isRequired = required.has(key);
      if (!isRequired && /^dangerously/i.test(key)) continue;
      const types = schemaTypes(prop);
      let v = value;
      if (types.length && !types.some(type => matchesSchemaType(v, type))) {
         const num = typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
         if (types.includes('string') && (typeof v === 'number' || typeof v === 'boolean')) v = String(v);
         else if (types.includes('string') && v && typeof v === 'object') v = JSON.stringify(v);
         else if (Number.isFinite(num) && (types.includes('number') || (types.includes('integer') && Number.isInteger(num)))) v = num;
         else if (types.includes('boolean') && (v === 'true' || v === 'false')) v = v === 'true';
         else if (typeof v === 'string' && (types.includes('array') || types.includes('object'))) {
            const parsed = safeJsonParse(v);
            if (parsed.ok && types.some(type => matchesSchemaType(parsed.value, type))) v = parsed.value;
         }
      }
      if (types.includes('array') && Array.isArray(v) && prop.items) v = v.map(item => coerceItem(item, prop.items));
      else if (types.includes('object') && matchesSchemaType(v, 'object') && prop.properties) v = coerceToolArgs(v, prop, true);
      // Optional empty, mistyped and numeric 0 (limit: 0) values are dropped so client defaults apply.
      if (!isRequired && (v === '' || v === null || v === undefined || v === 0)) continue;
      if (!isRequired && types.length && !types.some(type => matchesSchemaType(v, type))) continue;
      if (Array.isArray(prop.enum) && typeof v === 'string' && !prop.enum.includes(v)) {
         const match = prop.enum.find(option => typeof option === 'string' && option.toLowerCase() === v.trim().toLowerCase());
         if (match !== undefined) v = match;
      }
      if (Array.isArray(prop.enum) && prop.enum.length && !prop.enum.includes(v) && !isRequired) continue;
      out[key] = v;
   }
   return out;
}

// A bare string where an object is expected fills that object's required free-text fields; enum fields stay unset.
function coerceItem(item, schema) {
   if (!schema || typeof schema !== 'object' || !schemaTypes(schema).includes('object')) return item;
   if (typeof item === 'string' && schema.properties) {
      const required = Array.isArray(schema.required) ? schema.required : [];
      const keys = required.filter(key => schemaTypes(schema.properties[key]).includes('string') && !Array.isArray(schema.properties[key]?.enum));
      if (keys.length) return Object.fromEntries(keys.map(key => [key, item]));
   }
   return matchesSchemaType(item, 'object') && schema.properties ? coerceToolArgs(item, schema, true) : item;
}

// First schema violation in a value, or '' when it is valid.
function schemaError(value, schema, path = 'arguments') {
   if (!schema || typeof schema !== 'object') return '';
   const types = schemaTypes(schema);
   if (types.length && !types.some(type => matchesSchemaType(value, type))) return `${path} must be ${types.join(' or ')}`;
   if (Array.isArray(schema.enum) && schema.enum.length && !schema.enum.includes(value)) return `${path} must be one of ${schema.enum.slice(0, 8).map(v => JSON.stringify(v)).join(', ')}`;
   if (Array.isArray(value)) {
      if (Number.isInteger(schema.minItems) && value.length < schema.minItems) return `${path} needs at least ${schema.minItems} item(s)`;
      for (let i = 0; schema.items && i < value.length; i++) {
         const error = schemaError(value[i], schema.items, `${path}[${i}]`);
         if (error) return error;
      }
   } else if (matchesSchemaType(value, 'object') && schema.properties) {
      for (const key of Array.isArray(schema.required) ? schema.required : []) {
         if (value[key] === undefined) return `${path}.${key} is required`;
      }
      for (const [key, v] of Object.entries(value)) {
         const error = schema.properties[key] ? schemaError(v, schema.properties[key], `${path}.${key}`) : '';
         if (error) return error;
      }
   }
   return '';
}

// Question tools need a short header; the model often leaves it out or makes it too long.
const QUESTION_HEADER_MAX = { question: 30, AskUserQuestion: 12 };

// Other names the model uses for file tool arguments.
const FILE_ARG_ALIASES = {
   path: ['file_path', 'filePath', 'path', 'file', 'filename', 'file_name', 'name'],
   content: ['content', 'contents', 'code', 'text', 'body', 'data'],
   from: ['old_string', 'oldString', 'find', 'old', 'search', 'old_text'],
   to: ['new_string', 'newString', 'replace', 'new', 'replacement', 'new_text']
};

function aliasFileArgs(name, args, schema) {
   if (!args || typeof args !== 'object') return args;
   const write = FILE_WRITE_TOOLS[name];
   const edit = FILE_EDIT_TOOLS[name];
   const read = FILE_READ_TOOLS[name];
   const wanted = write ? [[write[0], 'path'], [write[1], 'content']]
      : edit ? [[edit.path, 'path'], [edit.from, 'from'], [edit.to, 'to']]
      : read ? [[read, 'path']] : [];
   const props = schema?.properties || {};
   let out = args;
   for (const [name, kind] of wanted) {
      // Older opencode releases name the path filePath.
      const field = kind === 'path' && !(name in props) && 'filePath' in props ? 'filePath' : name;
      if (out[field] !== undefined) continue;
      const alias = FILE_ARG_ALIASES[kind].find(key => key !== field && !(key in props) && typeof out[key] === 'string');
      if (!alias) continue;
      out = { ...out, [field]: out[alias] };
      delete out[alias];
   }
   return out;
}

// opencode and Muse require a short description for every shell command; the model often leaves it out.
function fillShellDescription(name, args, schema) {
   const field = SHELL_TOOLS[name];
   if (!field || !args || typeof args !== 'object' || typeof args[field] !== 'string' || !args[field].trim()) return args;
   if (!Array.isArray(schema?.required) || !schema.required.includes('description')) return args;
   if (typeof args.description === 'string' && args.description.trim()) return args;
   const words = args[field].trim().split(/\s+/).slice(0, 4).join(' ');
   return { ...args, description: `Run ${words}`.slice(0, 60) };
}

function repairQuestionArgs(name, args) {
   const max = QUESTION_HEADER_MAX[name];
   if (!max || !Array.isArray(args?.questions)) return args;
   const questions = args.questions.map(q => {
      if (!q || typeof q !== 'object' || typeof q.question !== 'string') return q;
      if (typeof q.header === 'string' && q.header.trim() && q.header.length <= max) return q;
      const source = typeof q.header === 'string' && q.header.trim() ? q.header : q.question;
      const words = source.replace(/[?.!]+$/, '').split(/\s+/);
      let header = '';
      for (const word of words) {
         if ((header + ' ' + word).trim().length > max) break;
         header = (header + ' ' + word).trim();
      }
      return { ...q, header: header || source.slice(0, max) };
   });
   return { ...args, questions };
}

// Params the model misuses; hidden from the prompt and stripped from calls.
const HIDDEN_TOOL_PARAMS = {
   exec_command: ['justification', 'prefix_rule', 'sandbox_permissions', 'login', 'tty', 'workdir', 'shell', 'yield_time_ms', 'max_output_tokens'],
   Bash: ['dangerouslyDisableSandbox', 'timeout', 'run_in_background'],
   shell: ['timeout', 'background', 'workdir'],
   bash: ['login', 'max_output_tokens', 'sandbox_permissions', 'shell', 'timeout_ms', 'tty', 'workdir', 'yield_time_ms']
};

// Write/Edit descriptions that steer the model away from overwriting files.
const WHOLE_FILE_TEXT = 'content is the whole file with real line breaks, one statement per line.';
const TOOL_DESC_OVERRIDES = {
   Write: { needs: 'Edit', text: `Creates a new file, or replaces ALL content of an existing file; ${WHOLE_FILE_TEXT} To add to or change part of an existing file, use ${TOOL_NAME_ALIASES.Edit} instead.` },
   Edit: { text: 'Replaces old_string (exact text copied from the file) with new_string. To append, use the current last line as old_string and that line plus the new text as new_string.' },
   write: { needs: 'edit', text: `Creates a new file, or replaces ALL content of an existing file; ${WHOLE_FILE_TEXT} To add to or change part of an existing file, use ${TOOL_AUTO_PREFIX}edit instead.` },
   edit: { text: 'Replaces oldString (exact text copied from the file) with newString. To append, use the current last line as oldString and that line plus the new text as newString.' }
};

function toolDescription(tool, toolContext) {
   const override = TOOL_DESC_OVERRIDES[tool.originalName];
   if (override && (!override.needs || toolContext.tools.some(t => t.originalName === override.needs))) return override.text;
   return shortDescription(tool.description, TOOL_DESC_MAX_CHARS);
}

const FILE_WRITE_TOOLS = { Write: ['file_path', 'content'], write_file: ['path', 'content'], write: ['path', 'content'] };
const FILE_READ_TOOLS = { Read: 'file_path', read: 'path', read_file: 'path' };
// Older opencode releases name the path filePath.
const pathArg = (args, field) => args?.[field] ?? args?.filePath;
const FILE_EDIT_TOOLS = {
   Edit: { path: 'file_path', from: 'old_string', to: 'new_string', all: 'replace_all' },
   edit: { path: 'path', from: 'oldString', to: 'newString', all: 'replaceAll' },
   edit_file: { path: 'path', from: 'find', to: 'replace', all: 'replace_all' }
};
const SHELL_TOOLS = { Bash: 'command', bash: 'command', exec_command: 'cmd', shell: 'command' };
// Tools known not to change files; any other unknown tool clears the file history.
const NON_WRITING_TOOLS = new Set(['glob', 'grep', 'list', 'Glob', 'Grep', 'LS', 'webfetch', 'websearch', 'WebFetch', 'WebSearch', 'question', 'AskUserQuestion', 'TodoWrite', 'todowrite', 'todoread', 'skill', 'Skill', 'update_plan', 'view_image', 'write_stdin', 'Task', 'task']);
const SHELL_MUTATION_RE = />|\b(sed|mv|rm|cp|tee|git|patch|perl|truncate|touch|dd|install|rsync|unzip|tar)\b|\b(python\d*|node|ruby|bash|sh|zsh)\s+-[ce]\b/;
const APPEND_INTENT_RE = /\b(add|append|insert)\b/i;
const OVERWRITE_INTENT_RE = /\b(overwrite|replace|rewrite|reset|clear|empty|update|change|set|bump|modify|fix|rename|refactor)\b/i;
const READ_LINE_LIMIT = 2000;

// One shell word naming a path: single-quoted, double-quoted without expansions, or bare without globs.
const SHELL_PATH = "(?:'[^'\\n]+'|\"[^\"\\n$\\u0060\\\\]+\"|[^\\s'\"|;&<>$\\u0060\\\\*?]+)";
const unquote = path => path.replace(/^(['"])([\s\S]*)\1$/, '$2');

// "cat <file>" alone reads that file.
function shellCatPath(cmd) {
   const match = String(cmd || '').match(new RegExp(`^\\s*cat\\s+(${SHELL_PATH})\\s*$`));
   return match ? unquote(match[1]) : null;
}

// "rm [-f] <files>" alone only removes those files.
function shellRemovedPaths(cmd) {
   const match = String(cmd || '').match(new RegExp(`^\\s*rm(?:\\s+-f)?((?:\\s+${SHELL_PATH})+)\\s*$`));
   if (!match) return null;
   const paths = match[1].match(new RegExp(SHELL_PATH, 'g')).map(unquote);
   return paths.some(path => path.startsWith('-')) ? null : paths;
}

// The stdout of a successful shell call; Codex wraps it as "Process exited with code 0 ... Output:\n".
function shellOutput(result, isError) {
   const text = String(result || '');
   if (isError || /tokens? truncated|\[truncated|\.\.\.\[/.test(text)) return undefined;
   const codex = text.match(/^Chunk ID:[\s\S]*?\nProcess exited with code (\d+)\n[\s\S]*?\nOutput:\n([\s\S]*)$/);
   if (codex) return codex[1] === '0' ? codex[2].replace(/\n$/, '') : undefined;
   if (/^\s*(<tool_use_error>|error\b|\{\s*"error"\s*:|Exit code [1-9])/i.test(text) || /No such file or directory/.test(text)) return undefined;
   // Muse and other harnesses wrap output in JSON; only plain stdout is trusted.
   if (/^\s*\{[\s\S]*\}\s*$/.test(text)) return undefined;
   return text.replace(/\n$/, '');
}

function shellMayWrite(cmd) {
   const stripped = String(cmd || '').replace(/\d*>&\d+/g, '').replace(/\d*>{1,2}\s*\/dev\/null\b/g, '');
   return SHELL_MUTATION_RE.test(stripped);
}

function findCwd(texts) {
   for (const text of texts) {
      const t = String(text || '');
      const match = t.match(/<cwd>\s*([^<\n]+?)\s*<\/cwd>/) || t.match(/(?:working directory|workspace root):\s*(\/\S+)/i);
      if (match) return match[1];
   }
   return '';
}

// Absolute, normalized path; relative paths stay relative when the cwd is unknown.
function fileKey(path, cwd) {
   let p = String(path || '').trim();
   if (!p) return '';
   if (!p.startsWith('/') && cwd) p = cwd.replace(/\/+$/, '') + '/' + p;
   const parts = [];
   for (const part of p.split('/')) {
      if (part === '' || part === '.') continue;
      if (part === '..') parts.pop();
      else parts.push(part);
   }
   return (p.startsWith('/') ? '/' : '') + parts.join('/');
}

function lookupFile(history, path) {
   const key = fileKey(path, history?.cwd);
   return key && history?.files ? history.files.get(key) : undefined;
}

// Claude Code numbers lines as "     1\t"; opencode as "1: " under a "Read file ..., lines 1-N" header;
// Muse as "1|" under a "Read text file `...`." header.
function numberedToText(text) {
   let body = String(text || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/\n+$/, '');
   let marker = /^\s*\d+\t/;
   const header = body.match(/^Read file .*, lines 1-\d+\n/);
   const museHeader = body.match(/^Read text file `[^`\n]*`\.\n/);
   if (header) { body = body.slice(header[0].length); marker = /^\d+: /; }
   else if (museHeader) { body = body.slice(museHeader[0].length); marker = /^\d+\|/; }
   const lines = body.split('\n');
   if (!body || lines.length >= READ_LINE_LIMIT || !lines.every(line => marker.test(line))) return undefined;
   // A read that starts past line 1 is partial.
   if (Number.parseInt(lines[0], 10) !== 1) return undefined;
   return lines.map(line => line.replace(marker, '')).join('\n');
}

// File contents known from history; cleared when a shell command may write files.
function knownFiles(messages, cwd) {
   const files = new Map();
   const calls = new Map();
   const set = (path, content) => {
      const key = fileKey(path, cwd);
      if (!key) return;
      if (typeof content === 'string') files.set(key, content);
      else files.delete(key);
   };
   for (const message of Array.isArray(messages) ? messages : []) {
      if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
         for (const call of message.tool_calls) {
            const args = normalizeToolArguments(call?.function?.arguments);
            calls.set(call?.id, { name: call?.function?.name, args: args && typeof args === 'object' ? args : {} });
         }
         continue;
      }
      if (message?.role !== 'tool') continue;
      const call = calls.get(message.tool_call_id);
      if (!call) continue;
      const result = typeof message.content === 'string' ? message.content : getMessageTextContent(message.content);
      const args = call.args;
      const shellField = SHELL_TOOLS[call.name];
      if (shellField) {
         const cmd = String(args[shellField] || '');
         const read = shellCatPath(cmd);
         const removed = shellRemovedPaths(cmd);
         if (read) {
            const text = shellOutput(result, message.is_error);
            if (typeof text === 'string') set(read, text);
         } else if (removed) {
            for (const path of removed) set(path, undefined);
         } else if (shellMayWrite(cmd)) {
            files.clear();
         }
         continue;
      }
      const readField = FILE_READ_TOOLS[call.name];
      const edit = FILE_EDIT_TOOLS[call.name];
      if (!readField && !edit && !FILE_WRITE_TOOLS[call.name] && !NON_WRITING_TOOLS.has(call.name)) {
         files.clear();
         continue;
      }
      // opencode reports failures as {"error":{"type":"tool.execution",...}}.
      if (message.is_error || /^\s*(<tool_use_error>|error\b|\{\s*"error"\s*:)/i.test(result)) continue;
      if (readField && pathArg(args, readField)) {
         // A read is partial only when it starts past line 1 or returned as many lines as its limit allowed.
         const text = numberedToText(result);
         const lineCount = typeof text === 'string' ? text.split('\n').length : 0;
         const partial = (Number(args.offset) > 1) || (args.limit && args.limit < READ_LINE_LIMIT && lineCount >= args.limit);
         set(pathArg(args, readField), partial ? undefined : text);
      } else if (FILE_WRITE_TOOLS[call.name]) {
         const [pathField, contentField] = FILE_WRITE_TOOLS[call.name];
         set(pathArg(args, pathField), typeof args[contentField] === 'string' ? args[contentField] : undefined);
      } else if (edit && pathArg(args, edit.path)) {
         const current = files.get(fileKey(pathArg(args, edit.path), cwd));
         const from = args[edit.from];
         const to = typeof args[edit.to] === 'string' ? args[edit.to] : '';
         let next;
         if (typeof current === 'string' && typeof from === 'string' && from) {
            const count = current.split(from).length - 1;
            if (args[edit.all] && count > 0) next = current.split(from).join(to);
            else if (count === 1) next = current.replace(from, () => to);
         } else if (from === '' && current === undefined) {
            next = to;
         }
         set(pathArg(args, edit.path), next);
      }
   }
   return files;
}

function latestUserRequest(messages) {
   for (let i = (messages?.length || 0) - 1; i >= 0; i--) {
      if (messages[i]?.role !== 'user') continue;
      const text = userRequestText(messages[i].content);
      if (text) return text;
   }
   return '';
}

function toolHistory(messages, system) {
   const list = Array.isArray(messages) ? messages : [];
   const texts = [system, ...list.filter(m => m?.role === 'system' || m?.role === 'user').map(m => typeof m.content === 'string' ? m.content : getMessageTextContent(m.content))];
   const cwd = findCwd(texts);
   return { cwd, files: knownFiles(list, cwd), touched: touchedFiles(list, cwd), request: latestUserRequest(list) };
}

// Paths any earlier read, write or edit call named, whatever its result.
function touchedFiles(messages, cwd) {
   const keys = new Set();
   for (const message of messages) {
      if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
      for (const call of message.tool_calls) {
         const name = call?.function?.name;
         const field = FILE_READ_TOOLS[name] || FILE_WRITE_TOOLS[name]?.[0] || FILE_EDIT_TOOLS[name]?.path;
         if (!field) continue;
         const key = fileKey(pathArg(normalizeToolArguments(call.function.arguments), field), cwd);
         if (key) keys.add(key);
      }
   }
   return keys;
}

const CHANGE_INTENT_RE = /\b(update|change|modify|fix|rename|refactor|edit|extend|improve)\b/i;
const NEW_FILE_INTENT_RE = /\b(create|new file|overwrite|rewrite|from scratch)\b/i;

// A whole-file write to a file the user asked to change, before it was ever read, would replace
// the file with only the new part. The call becomes a read of that file instead.
function readBeforeWrite(name, args, toolContext) {
   const fields = FILE_WRITE_TOOLS[name];
   const history = toolContext?.history;
   if (!fields || !history || !args) return null;
   const path = pathArg(args, fields[0]);
   const file = baseName(path);
   const request = history.request || '';
   if (!file || !request.includes(file) || NEW_FILE_INTENT_RE.test(request)) return null;
   // "add X to app.py" changes app.py; "add notes.txt" creates it.
   const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
   const into = new RegExp(`\\b(?:to|in|into|inside|within)\\s+(?:the\\s+)?(?:file\\s+)?[\`'"]?(?:\\S*\\/)?${escaped}`, 'i');
   if (!CHANGE_INTENT_RE.test(request) && !(APPEND_INTENT_RE.test(request) && into.test(request))) return null;
   const key = fileKey(path, history.cwd);
   if (!key || history.files?.has(key) || history.touched?.has(key)) return null;
   const read = (toolContext.tools || []).find(t => FILE_READ_TOOLS[t.originalName]);
   if (!read) {
      // Without a read tool the file is shown with cat, which the history then records as a read.
      const shell = (toolContext.tools || []).find(t => SHELL_TOOLS[t.originalName]);
      if (!shell) return null;
      return { name: shell.originalName, arguments: { [SHELL_TOOLS[shell.originalName]]: `cat '${String(path).replace(/'/g, `'\\''`)}'` } };
   }
   const props = read.parameters?.properties || {};
   let field = FILE_READ_TOOLS[read.originalName];
   if (!(field in props) && 'filePath' in props) field = 'filePath';
   return { name: read.originalName, arguments: { [field]: path } };
}

// Plain-text files have no escape syntax, so one literal \n is already a mistake there.
const PLAIN_TEXT_FILE_RE = /\.(txt|md|markdown|log|csv|rst)$/i;

// Fixes newlines the model escaped twice; escapes inside string literals are real code.
// Mixed text (real line breaks plus a few literal \n): only the \n outside string literals become line breaks.
const LITERAL_OR_ESCAPED_NEWLINE_RE = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|\\n/g;

function unescapeMixedText(value, plainText) {
   if (!/\\n/.test(value)) return value;
   if (plainText) return /\\(?!n)|`/.test(value) ? value : value.replace(/\\n/g, '\n');
   // Regex literals and comments can hold a real \n; leave those files alone.
   if (/(^|[=(,:!&|?;{}\s])\/(?:\\.|[^/\\\n])+\/[gimsuy]*/m.test(value) || /(#|\/\/)[^\n]*\\n/.test(value.replace(LITERAL_OR_ESCAPED_NEWLINE_RE, m => m === '\\n' ? m : ''))) return value;
   return value.replace(LITERAL_OR_ESCAPED_NEWLINE_RE, match => match === '\\n' ? '\n' : match);
}

// minCount 1 is used when the file being edited has no literal \n, so even one is a mistake.
function unescapeFlatText(value, plainText = false, minCount = 2) {
   if (typeof value !== 'string') return value;
   if (value.includes('\n')) return unescapeMixedText(value, plainText);
   // Other backslashes (C:\new\data) mean the text really contains backslashes.
   if (plainText && /\\(?!n)/.test(value)) plainText = false;
   if ((value.match(/\\n/g) || []).length < (plainText ? 1 : minCount)) return value;
   const outside = value
      .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '')
      .replace(/(^|[=(,:!&|?;{}\s])\/(?:\\.|[^/\\\n])+\/[gimsuy]*/g, '$1');
   if (!/\\n/.test(outside)) return value;
   return forceUnescape(value);
}

function forceUnescape(value) {
   return value.replace(/\\r\\n|\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"');
}

// Line numbers copied from a Read result; only trusted once the stripped text is found in the file.
const READ_LINE_NUMBER_RE = /^[ \t]*\d+(?:\t|: |\u2192|\|| )/;

// A whole write copied from a Read result numbers every line 1, 2, 3, ...; the numbers are dropped.
// "1: " is left alone: YAML and similar files really start lines that way.
function stripWholeLineNumbers(text) {
   const lines = text.replace(/\n+$/, '').split('\n');
   if (lines.length < 2) return text;
   const marker = lines[0].match(/^[ \t]*1(\t|\u2192|\|)/);
   if (!marker) return text;
   const re = new RegExp(`^[ \\t]*(\\d+)${marker[1] === '|' ? '\\|' : marker[1]}`);
   for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(re);
      if (!m || Number(m[1]) !== i + 1) return text;
   }
   const trailing = text.match(/\n*$/)[0];
   return lines.map(line => line.replace(re, '')).join('\n') + trailing;
}

function stripReadLineNumbers(text) {
   const lines = text.split('\n');
   const filled = lines.filter(line => line.trim());
   if (!filled.length || !filled.every(line => READ_LINE_NUMBER_RE.test(line))) return null;
   return lines.map(line => line.replace(READ_LINE_NUMBER_RE, '')).join('\n');
}

// In new_string only the copied context lines lose their numbers; new lines are kept as written.
function stripCopiedLineNumbers(to, strippedFrom) {
   const known = new Set(strippedFrom.split('\n').map(line => line.trim()).filter(Boolean));
   return to.split('\n').map(line => {
      const bare = line.replace(READ_LINE_NUMBER_RE, '');
      return bare !== line && known.has(bare.trim()) ? bare : line;
   }).join('\n');
}

// Finds the one run of whole file lines equal to text after trimming each line; null when absent or ambiguous.
function matchFileLines(file, text) {
   const want = text.split('\n');
   const lead = !want[0].trim(), trail = want.length > 1 && !want[want.length - 1].trim();
   while (want.length && !want[0].trim()) want.shift();
   while (want.length && !want[want.length - 1].trim()) want.pop();
   if (!want.length) return null;
   const lines = file.split('\n');
   let hit = -1;
   for (let i = 0; i + want.length <= lines.length; i++) {
      if (!want.every((line, j) => line.trim() === lines[i + j].trim())) continue;
      if (hit !== -1) return null;
      hit = i;
   }
   if (hit === -1) return null;
   const found = lines.slice(hit, hit + want.length);
   const indentOf = line => line.match(/^[ \t]*/)[0];
   // Each indent the model used maps to the file's indent on the same line; other lines shift like the first.
   const indentMap = new Map();
   want.forEach((line, j) => { if (line.trim() && !indentMap.has(indentOf(line))) indentMap.set(indentOf(line), indentOf(found[j])); });
   const modelIndent = indentOf(want[0]), fileIndent = indentOf(found[0]);
   const reindent = to => {
      let value = to;
      if (lead) value = value.replace(/^\n+/, '');
      if (trail) value = value.replace(/\n+$/, '');
      return value.split('\n').map(line => {
         if (!line.trim()) return line;
         const indent = indentOf(line);
         if (indentMap.has(indent)) return indentMap.get(indent) + line.slice(indent.length);
         return line.startsWith(modelIndent) ? fileIndent + line.slice(modelIndent.length) : line;
      }).join('\n');
   };
   return { text: found.join('\n'), reindent };
}

// Maps an old_string the model copied loosely (escaped newlines, Read line numbers, other indentation) to the exact file text.
function matchFileText(file, from) {
   const bases = [{ text: from, fix: to => to }];
   const unescaped = forceUnescape(from);
   if (unescaped !== from) bases.push({ text: unescaped, fix: forceUnescape });
   for (const base of [...bases]) {
      const stripped = stripReadLineNumbers(base.text);
      if (stripped !== null) bases.push({ text: stripped, fix: to => stripCopiedLineNumbers(base.fix(to), stripped) });
   }
   for (const base of bases.slice(1)) {
      if (file.includes(base.text)) return { text: base.text, fixTo: base.fix };
   }
   for (const base of bases) {
      const lines = matchFileLines(file, base.text);
      if (lines) return { text: lines.text, fixTo: to => lines.reindent(base.fix(to)) };
   }
   return null;
}

function baseName(path) {
   return String(path || '').split('/').filter(Boolean).pop() || '';
}

// Turns append attempts (empty old_string, or a Write dropping every old line) into real appends.
// A long absolute path copied with a folder dropped (the cwd's own folder still in it) is mapped back into the cwd.
function fixPathToCwd(path, cwd) {
   if (typeof path !== 'string' || !path.startsWith('/') || typeof cwd !== 'string' || !cwd.startsWith('/')) return path;
   const root = cwd.replace(/\/+$/, '');
   if (path === root || path.startsWith(root + '/')) return path;
   const want = root.split('/').filter(Boolean);
   const parts = path.split('/').filter(Boolean);
   const at = parts.lastIndexOf(want[want.length - 1]);
   if (want.length < 3 || at < 1 || at === parts.length - 1) return path;
   // Every folder before it must appear in the cwd, in order, with at most two missing.
   let j = 0;
   for (const part of parts.slice(0, at)) {
      while (j < want.length - 1 && want[j] !== part) j++;
      if (j === want.length - 1) return path;
      j++;
   }
   if (at < want.length - 3) return path;
   return root + '/' + parts.slice(at + 1).join('/');
}

function repairFileArgs(name, args, history) {
   if (!args || typeof args !== 'object') return args;
   let out = args;
   const edit = FILE_EDIT_TOOLS[name];
   const writeFields = FILE_WRITE_TOOLS[name];
   const pathField = edit ? edit.path : writeFields ? writeFields[0] : FILE_READ_TOOLS[name];
   if (pathField && history?.cwd) {
      const field = typeof out[pathField] === 'string' ? pathField : typeof out.filePath === 'string' ? 'filePath' : null;
      if (field) {
         const fixed = fixPathToCwd(out[field], history.cwd);
         if (fixed !== out[field]) out = { ...out, [field]: fixed };
      }
   }
   const plainText = PLAIN_TEXT_FILE_RE.test(String(pathArg(out, edit ? edit.path : writeFields?.[0]) || ''));
   const known = edit && history ? lookupFile(history, pathArg(out, edit.path)) : undefined;
   const minCount = typeof known === 'string' && !known.includes('\\n') && typeof out[edit.from] === 'string' && !out[edit.from].includes('\\n') ? 1 : 2;
   if (edit && typeof out[edit.to] === 'string') out = { ...out, [edit.to]: unescapeFlatText(out[edit.to], plainText, minCount) };
   if (writeFields && typeof out[writeFields[1]] === 'string') out = { ...out, [writeFields[1]]: stripWholeLineNumbers(unescapeFlatText(out[writeFields[1]], plainText)) };
   if (!history) return out;

   // old_string is only unescaped when the file shows the escaped form is wrong and the unescaped one matches.
   if (edit && typeof out[edit.from] === 'string' && out[edit.from]) {
      const current = lookupFile(history, pathArg(out, edit.path));
      const from = out[edit.from];
      const fixed = forceUnescape(from);
      if (typeof current === 'string' && fixed !== from && !current.includes(from) && current.includes(fixed)) {
         out = { ...out, [edit.from]: fixed };
         if (typeof out[edit.to] === 'string') out = { ...out, [edit.to]: forceUnescape(out[edit.to]) };
      }
   }

   // Stray spaces around old_string make the edit miss; trim them when only the trimmed text is in the file.
   if (edit && typeof out[edit.from] === 'string' && out[edit.from].trim() && out[edit.from] !== out[edit.from].trim()) {
      const current = lookupFile(history, pathArg(out, edit.path));
      const from = out[edit.from];
      const lead = /^[ \t]/.test(from), trail = /[ \t]$/.test(from);
      const trim = value => {
         let v = value;
         if (lead) v = v.replace(/^[ \t]+/, '');
         if (trail) v = v.replace(/[ \t]+$/, '');
         return v;
      };
      if (typeof current === 'string' && !current.includes(from) && current.includes(trim(from))) {
         out = { ...out, [edit.from]: trim(from) };
         if (typeof out[edit.to] === 'string') out = { ...out, [edit.to]: trim(out[edit.to]) };
      }
   }

   if (edit && typeof out[edit.from] === 'string' && out[edit.from].trim()) {
      const current = lookupFile(history, pathArg(out, edit.path));
      const match = typeof current === 'string' && !current.includes(out[edit.from]) ? matchFileText(current, out[edit.from]) : null;
      if (match) {
         out = { ...out, [edit.from]: match.text };
         if (typeof out[edit.to] === 'string') out = { ...out, [edit.to]: match.fixTo(out[edit.to]) };
      }
   }

   if (edit && typeof out[edit.to] === 'string') {
      const current = lookupFile(history, pathArg(out, edit.path));
      const fixed = dropRepeatedTail(current, out[edit.from], closeDocstrings(out[edit.from], out[edit.to]));
      if (fixed !== out[edit.to]) out = { ...out, [edit.to]: fixed };
   }

   if (edit && out[edit.from] === '' && typeof out[edit.to] === 'string' && out[edit.to].trim()) {
      const current = lookupFile(history, pathArg(out, edit.path));
      if (typeof current !== 'string' || !current.trim()) return out;
      const lines = current.replace(/\n+$/, '').split('\n');
      for (let n = 1; n <= lines.length; n++) {
         const anchor = lines.slice(-n).join('\n');
         if (!anchor.trim() || current.split(anchor).length !== 2) continue;
         return { ...out, [edit.from]: anchor, [edit.to]: anchor + '\n' + out[edit.to].replace(/^\n+/, '') };
      }
      return out;
   }

   const request = history.request || '';
   if (writeFields && APPEND_INTENT_RE.test(request) && !OVERWRITE_INTENT_RE.test(request)) {
      const [pathField, contentField] = writeFields;
      const file = baseName(pathArg(out, pathField));
      if (!file || !request.includes(file)) return out;
      const current = lookupFile(history, pathArg(out, pathField));
      const next = out[contentField];
      if (typeof current !== 'string' || !current.trim() || typeof next !== 'string' || !next.trim()) return out;
      const oldLines = new Set(current.split('\n').map(line => line.trim()).filter(Boolean));
      if (next.split('\n').some(line => line.trim() && oldLines.has(line.trim()))) return out;
      return { ...out, [contentField]: current.replace(/\n*$/, '\n') + next.replace(/^\n+/, '') };
   }
   return out;
}

// Verbs that ask for a file to be created or changed. A request that starts as a question or a
// "run/show/read ..." and has none of them never needs a write; the model otherwise sometimes invents file content.
const WRITE_REQUEST_RE = /\b(create|write|add|append|insert|update|change|modify|fix|rename|refactor|edit|make|generate|save|put|replace|delete|remove|set|implement|build|bump|convert|move|copy|format|clean|improve|extend|translate|document|comment|correct|patch|apply|undo|revert|restore|reset|overwrite|rewrite|init|initialize|setup|scaffold|configure|install|prepend|swap|sort|split|merge|rename)\b/i;

const READ_ONLY_START_RE = /^\s*(what|how many|how much|why|does|do|is|are|which|who|where|when|show|list|tell|explain|summari[sz]e|read|run|count|describe|view|find|search)\b/i;

function readOnlyRequest(name, history) {
   if (!FILE_WRITE_TOOLS[name] && !FILE_EDIT_TOOLS[name]) return false;
   const request = String(history?.request || '').trim();
   return READ_ONLY_START_RE.test(request) && !WRITE_REQUEST_RE.test(request);
}

function writeUnchanged(name, args, history) {
   const fields = FILE_WRITE_TOOLS[name];
   if (!fields || !history || !args) return false;
   const content = args[fields[1]];
   const current = lookupFile(history, pathArg(args, fields[0]));
   return typeof content === 'string' && typeof current === 'string' && content.replace(/\n+$/, '') === current.replace(/\n+$/, '');
}

// A docstring opened with three quotes but closed with one is closed with three.
function closeDocstrings(from, to) {
   const count = text => (String(text || '').match(/"""/g) || []).length;
   if (count(to) % 2 === 0 || count(from) % 2 !== 0) return to;
   return to.replace(/^([ \t]*"""[^"\n]*[^"\n\s])"[ \t]*$/m, '$1"""');
}

// An insertion (new text starts with old text) that repeats the lines already following old text
// would duplicate them, such as a docstring edit that also repeats the function body.
function dropRepeatedTail(file, from, to) {
   if (typeof file !== 'string' || typeof from !== 'string' || !from.trim() || !to.startsWith(from)) return to;
   const at = file.indexOf(from);
   if (at === -1 || file.indexOf(from, at + 1) !== -1) return to;
   const following = file.slice(at + from.length).replace(/^\n/, '').split('\n');
   const added = to.slice(from.length).split('\n');
   for (let k = Math.min(following.length, added.length - 1); k >= 1; k--) {
      const tail = added.slice(-k);
      if (!tail.every((line, i) => line.trim() && line.trim() === following[i].trim())) continue;
      const kept = added.slice(0, -k).join('\n');
      return kept.trim() ? from + kept : to;
   }
   return to;
}

// An edit whose result is already in the file would apply a second time (sub -> subtract -> subtracttract).
function editAlreadyApplied(name, args, history) {
   const edit = FILE_EDIT_TOOLS[name];
   if (!edit || !history || !args || args[edit.all]) return false;
   const from = args[edit.from];
   const to = args[edit.to];
   if (typeof from !== 'string' || !from || typeof to !== 'string' || to === from || !to.includes(from)) return false;
   const current = lookupFile(history, pathArg(args, edit.path));
   return typeof current === 'string' && current.includes(to);
}

function visibleParameters(name, schema) {
   const hidden = HIDDEN_TOOL_PARAMS[name];
   if (!hidden || !schema || typeof schema !== 'object' || !schema.properties) return schema;
   const properties = { ...schema.properties };
   for (const key of hidden) delete properties[key];
   const out = { ...schema, properties };
   if (Array.isArray(schema.required)) out.required = schema.required.filter(key => !hidden.includes(key));
   return out;
}

function repairKnownToolArgs(name, args) {
   args = repairQuestionArgs(name, args);
   const hidden = HIDDEN_TOOL_PARAMS[name];
   if (!hidden || !args || typeof args !== 'object') return args;
   const out = { ...args };
   for (const key of hidden) delete out[key];
   return out;
}

// Drops the empty numbered line after a trailing newline so line counts are right.
function trimNumberedTail(text) {
   if (typeof text !== 'string') return text;
   return /^\s*\d+\t/.test(text) ? text.replace(/\n\s*\d+\t\s*$/, '') : text;
}

// Keeps only the first tool call and repairs its arguments.
function finalizeToolCalls(result, toolContext) {
   if (!result || !Array.isArray(result.toolCalls) || result.toolCalls.length === 0) return result;
   const defs = toolContext && Array.isArray(toolContext.tools) ? toolContext.tools : [];
   let textContent = String(result.textContent || '').replace(/<\/?tool_calls>/g, '').trim();
   if (/^\[?\s*\{\s*"name"\s*:/.test(textContent)) textContent = '';
   // Stray markdown left around a call ("##", "```") is not an answer.
   if (/^[#*`\-_=>\s]*$/.test(textContent)) textContent = '';
   let argError = null;
   const calls = result.toolCalls.slice(0, 1).map(call => {
      const def = defs.find(d => d.originalName === call?.name);
      if (!def || !def.parameters) return call;
      const isString = typeof call.arguments === 'string';
      const parsed = isString ? normalizeToolArguments(call.arguments) : (call.arguments ?? {});
      const fixed = repairFileArgs(call.name, fillShellDescription(call.name, repairKnownToolArgs(call.name, coerceToolArgs(aliasFileArgs(call.name, parsed, def.parameters), def.parameters)), def.parameters), toolContext?.history);
      const error = schemaError(fixed, visibleParameters(call.name, def.parameters));
      const edit = FILE_EDIT_TOOLS[call.name];
      if (error) argError = { reason: 'invalid_arguments', toolName: call.name, error };
      else if (edit && typeof fixed[edit.from] === 'string' && fixed[edit.from] === fixed[edit.to]) {
         argError = { reason: 'invalid_arguments', toolName: call.name, error: `${edit.from} and ${edit.to} are identical, so the edit changes nothing` };
      } else if (readOnlyRequest(call.name, toolContext?.history)) {
         argError = { reason: 'read_only_request', toolName: call.name, file: pathArg(fixed, (FILE_WRITE_TOOLS[call.name]?.[0]) || FILE_EDIT_TOOLS[call.name]?.path) };
      } else if (writeUnchanged(call.name, fixed, toolContext?.history)) {
         argError = { reason: 'write_unchanged', toolName: call.name, file: pathArg(fixed, FILE_WRITE_TOOLS[call.name][0]) };
      } else if (editAlreadyApplied(call.name, fixed, toolContext?.history)) {
         argError = { reason: 'edit_already_applied', toolName: call.name, file: pathArg(fixed, edit.path), text: fixed[edit.to] };
      } else {
         const read = readBeforeWrite(call.name, fixed, toolContext);
         if (read) return { ...call, name: read.name, arguments: isString ? JSON.stringify(read.arguments) : read.arguments };
      }
      return { ...call, arguments: isString ? JSON.stringify(fixed) : fixed };
   });
   return { ...result, toolCalls: calls, textContent, argError };
}

function upstreamErrorStatus(status) {
   if (status === 408) return 504;
   if (status === 429) return 429;
   return 502;
}

const DEFAULT_RETRY_AFTER = '60';

function rateLimitHeaders(response) {
   const value = response?.headers?.get?.('retry-after');
   return { 'Retry-After': value && /^\d{1,5}$/.test(value.trim()) ? value.trim() : DEFAULT_RETRY_AFTER };
}

// Preflight echoes the requested headers; browser SDKs send x-stainless-* and anthropic-dangerous-direct-browser-access.
function corsHeaders(requestedHeaders = '') {
   const requested = String(requestedHeaders || '').trim();
   return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD',
      'Access-Control-Allow-Headers': /^[\w\-, ]{1,2000}$/.test(requested) ? requested : 'Content-Type, Authorization, x-api-key, anthropic-version, anthropic-beta',
      'Access-Control-Max-Age': '86400'
   };
}

function json(status, data, extraHeaders) {
   return new Response(JSON.stringify(data), {
      status,
      headers: {
         'Content-Type': 'application/json; charset=utf-8',
         ...corsHeaders(),
         ...(extraHeaders || {})
      }
   });
}

function safeEqual(a, b) {
   if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
   let diff = 0;
   for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
   return diff === 0;
}

// Key comes from the API_KEY secret; without it every request is rejected.
function checkAuth(req, env, style = 'openai') {
   const expected = typeof env?.API_KEY === 'string' ? env.API_KEY.trim() : '';
   const auth = req.headers.get('authorization') || '';
   const bearer = auth.trim().replace(/^bearer\s+/i, '').trim();
   const xApiKey = (req.headers.get('x-api-key') || '').trim();
   if (expected && (safeEqual(bearer, expected) || safeEqual(xApiKey, expected))) return null;

   if (style === 'anthropic') {
      return json(401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid API key' } });
   }
   return json(401, {
      error: {
         message: 'Invalid API key',
         type: 'invalid_api_key',
         code: 'invalid_api_key'
      }
   });
}

// Reads the body up to DEFAULT_MAX_BODY_BYTES.
async function readBodyText(req) {
   const declared = Number(req.headers.get('content-length'));
   if (Number.isFinite(declared) && declared > DEFAULT_MAX_BODY_BYTES) return { tooLarge: true };
   if (!req.body) return { text: '' };
   const reader = req.body.getReader();
   const chunks = [];
   let size = 0;
   for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > DEFAULT_MAX_BODY_BYTES) {
         await reader.cancel().catch(() => {});
         return { tooLarge: true };
      }
      chunks.push(value);
   }
   const bytes = new Uint8Array(size);
   let offset = 0;
   for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
   }
   return { text: new TextDecoder().decode(bytes) };
}

function parseJimmyResponse(raw) {
   raw = (raw || '').replace(THINK_RE, '');
   const statsStart = raw.lastIndexOf(STATS_START);
   const statsEnd = raw.lastIndexOf(STATS_END);

   if (statsStart === -1 || statsEnd === -1 || statsEnd < statsStart) {
      const alt = raw.match(/<stats>([\s\S]*?)<\/stats>/);
      if (!alt) return { content: raw, stats: null };

      let stats = null;
      try {
         stats = JSON.parse(alt[1]);
      } catch (e) {
         // Ignore parse errors.
      }

      return {
         content: raw.replace(/<stats>[\s\S]*?<\/stats>/, ''),
         stats
      };
   }

   let stats = null;
   try {
      stats = JSON.parse(raw.slice(statsStart + STATS_START.length, statsEnd));
   } catch (e) {
      // Ignore parse errors.
   }

   return {
      content: raw.slice(0, statsStart) + raw.slice(statsEnd + STATS_END.length),
      stats
   };
}

function buildUsage(stats) {
   return {
      prompt_tokens: stats?.prefill_tokens || 0,
      completion_tokens: stats?.decode_tokens || 0,
      total_tokens: stats?.total_tokens || 0,
      prompt_processing_speed: Math.round(stats?.prefill_rate || 0),
      generation_speed: Math.round(stats?.decode_rate || 0),
      time_to_first_token_ms: Math.round((stats?.ttft || 0) * 1000),
      total_generation_time_ms: Math.round((stats?.total_duration || 0) * 1000),
      total_request_time_ms: Math.round((stats?.total_time || 0) * 1000),
      roundtrip_time_ms: Math.round(stats?.roundtrip_time || 0)
   };
}

function anthropicError(status, message) {
   return {
      status,
      body: {
         type: 'error',
         error: {
            type: 'invalid_request_error',
            message
         }
      }
   };
}

function openAIError(status, message, code, type) {
   return {
      status,
      body: {
         error: {
            message,
            type: type || 'invalid_request_error',
            ...(code ? { code } : {})
         }
      }
   };
}

function getOpenAIStopReason(stats) {
   const reason = String(stats?.done_reason || stats?.reason || 'stop').toLowerCase();
   if (reason.includes('length') || reason.includes('max')) return 'length';
   return 'stop';
}

function getAnthropicStopReason(stats) {
   const reason = String(stats?.done_reason || stats?.reason || 'stop').toLowerCase();
   if (reason.includes('length') || reason.includes('max')) return 'max_tokens';
   if (reason.includes('stop_sequence')) return 'stop_sequence';
   return 'end_turn';
}

function openAIStreamError(message, model, code, type) {
   return new Response(
      `data: ${JSON.stringify({
         id: 'chatcmpl-' + Math.random().toString(36).substring(2, 10),
         object: 'chat.completion.chunk',
         created: Math.floor(Date.now() / 1000),
         model: model || DEFAULT_MODEL,
         choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
         error: { message, type: type || 'invalid_request_error', ...(code ? { code } : {}) }
      })}\n\ndata: [DONE]\n\n`,
      {
         status: 200,
         headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            ...corsHeaders()
         }
      }
   );
}

function anthropicStreamError(message) {
   return new Response(
      `event: error\ndata: ${JSON.stringify({
         type: 'error',
         error: {
            type: 'api_error',
            message
         }
      })}\n\n`,
      {
         status: 200,
         headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            ...corsHeaders()
         }
      }
   );
}

const CHAT_HEADERS = {
   'Content-Type': 'application/json',
   'Accept': '*/*',
   'Origin': 'https://chatjimmy.ai',
   'Referer': 'https://chatjimmy.ai/',
   'User-Agent': 'Mozilla/5.0 (Linux; Android 13; SM-G981B) AppleWebKit/537.36'
};

// Upstream allows ~20 requests per sliding 60s per IP and counts rejected ones,
// so calls are paced below that: a burst of 3, then one every 4s, in FIFO order.
const GATE_INTERVAL_MS = 4000;
const GATE_BURST = 3;
const GATE_MAX_WAIT_MS = 15000;
const GATE_RPC_TIMEOUT_MS = 2000;

// GCRA: each grant moves the theoretical arrival time on by one interval.
class RateGate {
   constructor(intervalMs = GATE_INTERVAL_MS, burst = GATE_BURST, state = {}) {
      this.interval = intervalMs;
      this.tolerance = Math.max(0, burst - 1) * intervalMs;
      this.tat = state.tat || 0;
      this.blockedUntil = state.blockedUntil || 0;
   }

   acquire(now, maxWait = GATE_MAX_WAIT_MS) {
      const tat = Math.max(this.tat, now);
      const at = Math.max(tat - this.tolerance, this.blockedUntil, now);
      const wait = at - now;
      if (wait > maxWait) return { ok: false, wait };
      this.tat = Math.max(tat, at) + this.interval;
      return { ok: true, wait };
   }

   block(now, ms) {
      this.blockedUntil = Math.max(this.blockedUntil, now + ms);
      this.tat = Math.max(this.tat, this.blockedUntil + this.tolerance);
   }

   // A slot granted before a block must not fire inside it.
   check(now) {
      const wait = this.blockedUntil - now;
      return wait > 0 ? { ok: false, wait } : { ok: true, wait: 0 };
   }

   state() {
      return { tat: this.tat, blockedUntil: this.blockedUntil };
   }
}

function positive(value, fallback) {
   const n = Number(value);
   return Number.isFinite(n) && n > 0 ? n : fallback;
}

function gateConfig(env) {
   return {
      off: env?.UPSTREAM_THROTTLE === 'off',
      interval: positive(env?.UPSTREAM_INTERVAL_MS, GATE_INTERVAL_MS),
      burst: positive(env?.UPSTREAM_BURST, GATE_BURST)
   };
}

function runGate(gate, path, now, params) {
   if (path === '/block') return gate.block(now, positive(params.ms, 60000));
   if (path === '/check') return gate.check(now);
   return gate.acquire(now, positive(params.max, GATE_MAX_WAIT_MS));
}

// One gate for all isolates, persisted because an idle object hibernates after ~10s and loses memory.
export class UpstreamGate {
   constructor(ctx, env) {
      this.storage = ctx.storage;
      this.gates = new Map();
   }

   async fetch(request) {
      const url = new URL(request.url);
      const params = Object.fromEntries(url.searchParams);
      const key = `${positive(params.interval, GATE_INTERVAL_MS)}/${positive(params.burst, GATE_BURST)}`;
      if (!this.gates.has(key)) {
         const [interval, burst] = key.split('/').map(Number);
         this.gates.set(key, new RateGate(interval, burst, this.storage.kv.get(key)));
      }
      const gate = this.gates.get(key);
      const result = runGate(gate, url.pathname, Date.now(), params);
      if (url.pathname === '/block' || (url.pathname === '/acquire' && result.ok)) this.storage.kv.put(key, gate.state());
      return Response.json(result ?? { ok: true });
   }
}

const isolateGates = new Map();

async function gateCall(env, path, params = {}) {
   const { interval, burst } = gateConfig(env);
   if (env?.UPSTREAM_GATE) {
      try {
         const stub = env.UPSTREAM_GATE.get(env.UPSTREAM_GATE.idFromName('chatjimmy'));
         const query = new URLSearchParams({ interval, burst, ...params });
         const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('gate timeout')), GATE_RPC_TIMEOUT_MS));
         const res = await Promise.race([stub.fetch(`https://gate${path}?${query}`), timeout]);
         if (res.ok) return await res.json();
      } catch (e) { /* fall back to the isolate gate */ }
   }
   const key = `${interval}/${burst}`;
   if (!isolateGates.has(key)) isolateGates.set(key, new RateGate(interval, burst));
   return runGate(isolateGates.get(key), path, Date.now(), params) ?? { ok: true };
}

function retryAfterMs(response) {
   const value = Number(response.headers.get('retry-after'));
   return Number.isFinite(value) && value > 0 ? value * 1000 : 60000;
}

function gateRejection(wait) {
   const seconds = Math.max(1, Math.ceil((wait || 1000) / 1000));
   return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': String(seconds) } });
}

// Waits for a gate slot, then posts the fitted request to chatjimmy.
async function sendChat(env, requestBody) {
   const gated = !gateConfig(env).off;
   if (gated) {
      const slot = await gateCall(env, '/acquire', { max: GATE_MAX_WAIT_MS });
      if (!slot?.ok) return gateRejection(slot?.wait);
      if (slot.wait > 0) {
         await new Promise(resolve => setTimeout(resolve, slot.wait));
         const still = await gateCall(env, '/check');
         if (!still?.ok) return gateRejection(still?.wait);
      }
   }
   const response = await fetchUpstream(CHAT_URL, { method: 'POST', headers: CHAT_HEADERS, body: JSON.stringify(fitJimmyRequest(requestBody)) });
   if (response.status === 429 && gated) await gateCall(env, '/block', { ms: retryAfterMs(response) });
   return response;
}

// The timer covers the body too: it is reset on every chunk, so a stalled upstream is aborted.
async function fetchUpstream(url, init) {
   const controller = new AbortController();
   let timeout = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
   let response;
   try {
      response = await fetch(url, { ...init, signal: controller.signal });
   } catch (error) {
      clearTimeout(timeout);
      throw error;
   }
   clearTimeout(timeout);
   if (!response.body) return response;
   let output;
   const idle = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
         controller.abort();
         try { output.error(new Error('Upstream stopped sending data')); } catch (_) { /* already closed */ }
      }, DEFAULT_TIMEOUT_MS);
   };
   const body = response.body.pipeThrough(new TransformStream({
      start(stream) { output = stream; idle(); },
      transform(chunk, stream) { idle(); stream.enqueue(chunk); },
      flush() { clearTimeout(timeout); }
   }));
   return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

async function collectToolResultWithRetry(firstResponse, upstreamRequest, sendUpstream, toolState) {
   let raw = await firstResponse.text();
   let toolResult = buildToolResultFromJimmyRaw(raw, toolState.toolContext, toolState.recentToolHistory);
   // Small talk and summaries run without tools; tool markup the model copies from history is stripped, not sent.
   if (toolState.textOnly) return fillEmptyToolResult({ ...toolResult, toolCalls: [], issue: null });

   for (let retryAttempt = 0; retryAttempt < TOOL_OUTPUT_RETRY_LIMIT && toolResult.issue; retryAttempt++) {
      const retryRequest = applyToolCorrectionToJimmyRequest(upstreamRequest, toolResult.issue, toolState.toolContext);
      const retryResponse = await sendUpstream(retryRequest);
      if (!retryResponse.ok) break;
      raw = await retryResponse.text();
      toolResult = buildToolResultFromJimmyRaw(raw, toolState.toolContext, toolState.recentToolHistory);
   }

   return fillEmptyToolResult(suppressRepeatedToolCallLoop(dropInvalidToolCall(toolResult)));
}

// Unparsed tool-call markup in a plain answer is cut off rather than shown to the user.
const LEAKED_TOOL_MARKUP_RE = /<\/?tool_calls?>|##TOOL_CALL##|```tool_call|\{\s*\\?"name\\?"\s*:\s*\\?"[^"\\]+\\?"\s*,\s*\\?"arguments\\?"\s*:/i;

function stripLeakedToolMarkup(text) {
   const value = String(text || '');
   const match = value.match(LEAKED_TOOL_MARKUP_RE);
   if (!match) return value;
   return value.slice(0, match.index).replace(/[\s\[`#]+$/, '').trim();
}

// A reply with neither text nor a tool call leaves clients stuck on an empty turn.
function fillEmptyToolResult(toolResult) {
   if (!toolResult.toolCalls?.length) toolResult = { ...toolResult, textContent: stripLeakedToolMarkup(toolResult.textContent) };
   if (toolResult.toolCalls?.length || String(toolResult.textContent || '').trim()) return toolResult;
   const text = toolResult.issue
      ? 'I could not produce a valid tool call for that. Please try again or rephrase the request.'
      : 'I have nothing to add. Please tell me what to do next.';
   return { ...toolResult, textContent: text, issue: null };
}

function formatOpenAIToolResponse(toolResult, requestModel) {
   const hasToolCalls = toolResult.toolCalls.length > 0;
   const message = { role: 'assistant', content: toolResult.textContent || null };
   if (hasToolCalls) {
      message.tool_calls = toolResult.toolCalls.map((tc) => ({
         id: `call_${Math.random().toString(36).substring(2, 11)}`,
         type: 'function',
         function: {
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {})
         }
      }));
   }

   return json(200, {
      id: 'chatcmpl-' + Math.random().toString(36).substring(2, 10),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: requestModel,
      choices: [{
         index: 0,
         message,
         finish_reason: hasToolCalls ? 'tool_calls' : getOpenAIStopReason(toolResult.stats)
      }],
      usage: buildUsage(toolResult.stats)
   });
}

function createOpenAIToolStream(toolResult, requestModel, includeUsage) {
   const { readable, writable } = new TransformStream();
   const writer = writable.getWriter();
   const encoder = new TextEncoder();
   const id = 'chatcmpl-' + Math.random().toString(36).substring(2, 10);
   const created = Math.floor(Date.now() / 1000);
   const hasToolCalls = toolResult.toolCalls.length > 0;

   const writeChunk = async (data) => {
      await writer.write(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
   };

   (async () => {
      try {
         await writeChunk({
            id, object: 'chat.completion.chunk', created, model: requestModel,
            choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
         });

         if (toolResult.textContent) {
            await writeChunk({
               id, object: 'chat.completion.chunk', created, model: requestModel,
               choices: [{ index: 0, delta: { content: toolResult.textContent }, finish_reason: null }]
            });
         }

         for (let i = 0; i < toolResult.toolCalls.length; i++) {
            const tc = toolResult.toolCalls[i];
            await writeChunk({
               id, object: 'chat.completion.chunk', created, model: requestModel,
               choices: [{
                  index: 0,
                  delta: {
                     tool_calls: [{
                        index: i,
                        id: `call_${Math.random().toString(36).substring(2, 11)}`,
                        type: 'function',
                        function: {
                           name: tc.name,
                           arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {})
                        }
                     }]
                  },
                  finish_reason: null
               }]
            });
         }

         await writeChunk({
            id, object: 'chat.completion.chunk', created, model: requestModel,
            choices: [{ index: 0, delta: {}, finish_reason: hasToolCalls ? 'tool_calls' : getOpenAIStopReason(toolResult.stats) }]
         });

         if (includeUsage && toolResult.stats) {
            await writeChunk({ id, object: 'chat.completion.chunk', created, model: requestModel, choices: [], usage: buildUsage(toolResult.stats) });
         }

         await writer.write(encoder.encode('data: [DONE]\n\n'));
      } finally {
         await writer.close();
      }
   })();

   return new Response(readable, {
      headers: {
         'Content-Type': 'text/event-stream; charset=utf-8',
         'Cache-Control': 'no-cache',
         'Connection': 'keep-alive',
         ...corsHeaders()
      }
   });
}

function formatAnthropicToolResponse(toolResult, requestModel) {
   const contentBlocks = [];
   if (toolResult.textContent) contentBlocks.push({ type: 'text', text: toolResult.textContent });
   for (const tc of toolResult.toolCalls) {
      contentBlocks.push({
         type: 'tool_use',
         id: `toolu_${Math.random().toString(36).substring(2, 14)}`,
         name: tc.name,
         input: normalizeToolArguments(tc.arguments)
      });
   }
   if (contentBlocks.length === 0) contentBlocks.push({ type: 'text', text: '' });

   return json(200, {
      id: `msg_${Math.random().toString(36).substring(2, 14)}`,
      type: 'message',
      role: 'assistant',
      model: requestModel,
      content: contentBlocks,
      stop_reason: toolResult.toolCalls.length > 0 ? 'tool_use' : getAnthropicStopReason(toolResult.stats),
      stop_sequence: null,
      usage: {
         input_tokens: toolResult.stats?.prefill_tokens || 0,
         output_tokens: toolResult.stats?.decode_tokens || 0,
         ...buildUsage(toolResult.stats)
      }
   });
}

function createAnthropicToolStream(toolResult, requestModel) {
   const { readable, writable } = new TransformStream();
   const writer = writable.getWriter();
   const encoder = new TextEncoder();
   const id = `msg_${Math.random().toString(36).substring(2, 14)}`;
   const hasToolCalls = toolResult.toolCalls.length > 0;

   const writeEvent = async (event, data) => {
      await writer.write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
   };

   (async () => {
      try {
         await writeEvent('message_start', {
            type: 'message_start',
            message: {
               id,
               type: 'message',
               role: 'assistant',
               model: requestModel,
               content: [],
               stop_reason: null,
               stop_sequence: null,
               usage: { input_tokens: 0, output_tokens: 0 }
            }
         });

         let blockIndex = 0;
         if (toolResult.textContent) {
            await writeEvent('content_block_start', { type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } });
            await writeEvent('content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: toolResult.textContent } });
            await writeEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
            blockIndex++;
         }

         for (const tc of toolResult.toolCalls) {
            await writeEvent('content_block_start', {
               type: 'content_block_start',
               index: blockIndex,
               content_block: { type: 'tool_use', id: `toolu_${Math.random().toString(36).substring(2, 14)}`, name: tc.name, input: {} }
            });
            await writeEvent('content_block_delta', {
               type: 'content_block_delta',
               index: blockIndex,
               delta: { type: 'input_json_delta', partial_json: JSON.stringify(normalizeToolArguments(tc.arguments)) }
            });
            await writeEvent('content_block_stop', { type: 'content_block_stop', index: blockIndex });
            blockIndex++;
         }

         if (blockIndex === 0) {
            await writeEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
            await writeEvent('content_block_stop', { type: 'content_block_stop', index: 0 });
         }

         await writeEvent('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: hasToolCalls ? 'tool_use' : getAnthropicStopReason(toolResult.stats), stop_sequence: null },
            usage: {
               input_tokens: toolResult.stats?.prefill_tokens || 0,
               output_tokens: toolResult.stats?.decode_tokens || 0,
               ...buildUsage(toolResult.stats)
            }
         });
         await writeEvent('message_stop', { type: 'message_stop' });
      } finally {
         await writer.close();
      }
   })();

   return new Response(readable, {
      headers: {
         'Content-Type': 'text/event-stream; charset=utf-8',
         'Cache-Control': 'no-cache',
         'Connection': 'keep-alive',
         ...corsHeaders()
      }
   });
}

async function pumpJimmyTextStream(upstreamResponse, onText) {
   const reader = upstreamResponse.body.getReader();
   const decoder = new TextDecoder();
   const markerLookbehind = Math.max(STATS_START.length, THINK_START.length, TOOL_CALLS_START.length) - 1;
   let buffer = '';
   let stats = null;

   while (true) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });

      while (true) {
         const statsStart = buffer.indexOf(STATS_START);
         const thinkStart = buffer.indexOf(THINK_START);
         let markerStart = -1;
         let markerType = '';

         const candidates = [
            statsStart !== -1 ? [statsStart, 'stats'] : null,
            thinkStart !== -1 ? [thinkStart, 'think'] : null
         ].filter(Boolean).sort((a, b) => a[0] - b[0]);

         if (candidates.length > 0) {
            markerStart = candidates[0][0];
            markerType = candidates[0][1];
         }

         if (markerStart === -1) break;

         if (markerStart > 0) {
            await onText(buffer.slice(0, markerStart));
            buffer = buffer.slice(markerStart);
         }

         if (markerType === 'think') {
            const thinkEnd = buffer.indexOf(THINK_END, THINK_START.length);
            if (thinkEnd === -1) break;
            buffer = buffer.slice(thinkEnd + THINK_END.length);
            continue;
         }

         const statsEnd = buffer.indexOf(STATS_END, STATS_START.length);
         if (statsEnd === -1) break;

         try {
            stats = JSON.parse(buffer.slice(STATS_START.length, statsEnd));
         } catch (e) {
            // Ignore parse errors.
         }

         buffer = buffer.slice(statsEnd + STATS_END.length);
      }

      const noMarkers = buffer.indexOf(STATS_START) === -1 && buffer.indexOf(THINK_START) === -1;
      if (!done && noMarkers && buffer.length > markerLookbehind) {
         const safeChunk = buffer.slice(0, buffer.length - markerLookbehind);
         buffer = buffer.slice(buffer.length - markerLookbehind);
         if (safeChunk) await onText(safeChunk);
      }

      if (done) {
         buffer += decoder.decode();
         const parsed = parseJimmyResponse(buffer);
         if (parsed.stats) stats = parsed.stats;
         if (parsed.content) await onText(parsed.content);
         return stats;
      }
   }
}

function handleOpenAIStreamingResponse(upstreamResponse, requestModel, includeUsage) {
   const { readable, writable } = new TransformStream();
   const writer = writable.getWriter();
   const encoder = new TextEncoder();
   const id = 'chatcmpl-' + Math.random().toString(36).substring(2, 10);
   const created = Math.floor(Date.now() / 1000);

   const writeChunk = async (data) => {
      await writer.write(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
   };

   (async () => {
      try {
         let sentRole = false;

         const sendRole = async () => {
            if (sentRole) return;
            sentRole = true;
            await writeChunk({
               id, object: 'chat.completion.chunk', created, model: requestModel,
               choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
            });
         };

         await sendRole();
         const stats = await pumpJimmyTextStream(upstreamResponse, async (text) => {
            if (!text) return;
            await sendRole();
            await writeChunk({
               id, object: 'chat.completion.chunk', created, model: requestModel,
               choices: [{ index: 0, delta: { content: text }, finish_reason: null }]
            });
         });

         await writeChunk({
            id, object: 'chat.completion.chunk', created, model: requestModel,
            choices: [{ index: 0, delta: {}, finish_reason: getOpenAIStopReason(stats) }]
         });

         if (includeUsage && stats) {
            await writeChunk({
               id, object: 'chat.completion.chunk', created, model: requestModel,
               choices: [], usage: buildUsage(stats)
            });
         }

         await writer.write(encoder.encode('data: [DONE]\n\n'));
      } catch (error) {
         await writeChunk({
            id, object: 'chat.completion.chunk', created, model: requestModel,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            error: { message: error.message || 'Streaming error', type: 'api_error', code: 'stream_error' }
         });
         await writer.write(encoder.encode('data: [DONE]\n\n'));
      } finally {
         await writer.close();
      }
   })();

   return new Response(readable, {
      headers: {
         'Content-Type': 'text/event-stream; charset=utf-8',
         'Cache-Control': 'no-cache',
         'Connection': 'keep-alive',
         ...corsHeaders()
      }
   });
}

async function handleOpenAINonStreamingResponse(upstreamResponse, requestModel, hasTools) {
   const raw = await upstreamResponse.text();
   const parsed = parseJimmyResponse(raw);

   const { toolCalls, textContent } = hasTools ? parseToolCalls(parsed.content) : { toolCalls: [], textContent: stripLeakedToolMarkup(parsed.content) || parsed.content };
   const hasToolCalls = toolCalls.length > 0;

   const message = { role: 'assistant', content: textContent || null };
   if (hasToolCalls) {
      message.tool_calls = toolCalls.map((tc, i) => ({
         id: `call_${Math.random().toString(36).substring(2, 11)}`,
         type: 'function',
         function: {
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments)
         }
      }));
   }

   const response = {
      id: 'chatcmpl-' + Math.random().toString(36).substring(2, 10),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: requestModel,
      choices: [{
         index: 0,
         message,
         finish_reason: hasToolCalls ? 'tool_calls' : getOpenAIStopReason(parsed.stats)
      }],
      usage: buildUsage(parsed.stats)
   };

   return json(200, response);
}

function handleAnthropicStreamingResponse(upstreamResponse, requestModel) {
   const { readable, writable } = new TransformStream();
   const writer = writable.getWriter();
   const encoder = new TextEncoder();
   const id = `msg_${Math.random().toString(36).substring(2, 14)}`;

   (async () => {
      try {
         let messageStartSent = false;
         let textBlockStarted = false;

         const writeEvent = async (event, data) => {
            await writer.write(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
         };

         const sendMessageStart = async () => {
            if (messageStartSent) return;
            messageStartSent = true;
            await writeEvent('message_start', {
               type: 'message_start',
               message: {
                  id,
                  type: 'message',
                  role: 'assistant',
                  model: requestModel,
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 0, output_tokens: 0 }
               }
            });
         };

         const startTextBlock = async () => {
            if (textBlockStarted) return;
            textBlockStarted = true;
            await sendMessageStart();
            await writeEvent('content_block_start', {
               type: 'content_block_start',
               index: 0,
               content_block: { type: 'text', text: '' }
            });
         };

         await startTextBlock();
         const stats = await pumpJimmyTextStream(upstreamResponse, async (text) => {
            if (!text) return;
            await startTextBlock();
            await writeEvent('content_block_delta', {
               type: 'content_block_delta',
               index: 0,
               delta: { type: 'text_delta', text }
            });
         });

         await writeEvent('content_block_stop', {
            type: 'content_block_stop',
            index: 0
         });

         await writeEvent('message_delta', {
            type: 'message_delta',
            delta: {
               stop_reason: getAnthropicStopReason(stats),
               stop_sequence: null
            },
            usage: {
               input_tokens: stats?.prefill_tokens || 0,
               output_tokens: stats?.decode_tokens || 0,
               ...buildUsage(stats)
            }
         });

         await writeEvent('message_stop', { type: 'message_stop' });
      } catch (error) {
         const errorResponse = anthropicStreamError(error.message || 'Streaming error');
         await writer.write(encoder.encode(await errorResponse.text()));
      } finally {
         await writer.close();
      }
   })();

   return new Response(readable, {
      headers: {
         'Content-Type': 'text/event-stream; charset=utf-8',
         'Cache-Control': 'no-cache',
         'Connection': 'keep-alive',
         ...corsHeaders()
      }
   });
}

async function handleAnthropicNonStreamingResponse(upstreamResponse, requestModel, hasTools) {
   const raw = await upstreamResponse.text();
   const parsed = parseJimmyResponse(raw);

   const { toolCalls, textContent } = hasTools ? parseToolCalls(parsed.content) : { toolCalls: [], textContent: stripLeakedToolMarkup(parsed.content) || parsed.content };
   const hasToolCalls = toolCalls.length > 0;

   const contentBlocks = [];
   if (textContent) {
      contentBlocks.push({ type: 'text', text: textContent });
   }
   if (hasToolCalls) {
      for (const tc of toolCalls) {
         contentBlocks.push({
            type: 'tool_use',
            id: `toolu_${Math.random().toString(36).substring(2, 14)}`,
            name: tc.name,
            input: typeof tc.arguments === 'string' ? (() => { try { return JSON.parse(tc.arguments); } catch (_) { return {}; } })() : tc.arguments
         });
      }
   }
   if (contentBlocks.length === 0) {
      contentBlocks.push({ type: 'text', text: '' });
   }

   return json(200, {
      id: `msg_${Math.random().toString(36).substring(2, 14)}`,
      type: 'message',
      role: 'assistant',
      model: requestModel,
      content: contentBlocks,
      stop_reason: hasToolCalls ? 'tool_use' : getAnthropicStopReason(parsed.stats),
      stop_sequence: null,
      usage: {
         input_tokens: parsed.stats?.prefill_tokens || 0,
         output_tokens: parsed.stats?.decode_tokens || 0,
         ...buildUsage(parsed.stats)
      }
   });
}

async function handleOpenAIChatCompletions(req, env) {
   const authError = checkAuth(req, env);
   if (authError) return authError;

   let rawBody = '';
   let body = null;

   try {
      const read = await readBodyText(req);
      rawBody = read.text || '';
      if (read.tooLarge) {
         return json(413, {
            error: {
               message: `Request body exceeds ${DEFAULT_MAX_BODY_BYTES} bytes`,
               type: 'invalid_request_error',
               code: 'body_too_large'
            }
         });
      }
      body = rawBody ? JSON.parse(rawBody) : {};
   } catch (error) {
      return json(400, { error: { message: 'Invalid JSON body', type: 'invalid_request_error' } });
   }

   const chatOptions = body?.chatOptions && typeof body.chatOptions === 'object' ? body.chatOptions : {};
   const model = typeof body?.model === 'string' && body.model.trim()
      ? body.model.trim()
      : typeof chatOptions.selectedModel === 'string' && chatOptions.selectedModel.trim()
         ? chatOptions.selectedModel.trim()
         : DEFAULT_MODEL;
   const stream = body?.stream === true;

   const fail = (status, message, code, type) => {
      if (stream) return openAIStreamError(message, model, code, type);
      const e = openAIError(status, message, code, type);
      return json(e.status, e.body);
   };

   try {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'Request body must be a JSON object');
      if (!Array.isArray(body.messages) || body.messages.length === 0) return fail(400, 'messages array is required');
      if (body.stream !== undefined && typeof body.stream !== 'boolean') return fail(400, 'stream must be a boolean');
      const toolContext = buildToolContext(modelVisibleTools(body.tools, forcedToolName(body.tool_choice), body.messages));
      const toolsProvided = toolContext.hasTools;
      const rawToolMessages = JSON.parse(JSON.stringify(body.messages));
      const rawToolChoice = body.tool_choice;
      toolContext.history = toolHistory(rawToolMessages, '');
      const isFirstToolTurn = !hasPriorToolUse(rawToolMessages, toolContext);
      const mode = turnMode(rawToolMessages);
      const autoChoice = rawToolChoice === undefined || rawToolChoice === null || rawToolChoice === 'auto';
      const toolsOn = toolsProvided && rawToolChoice !== 'none' && !(autoChoice && mode !== 'normal');
      const toolState = {
         hasTools: toolsProvided && rawToolChoice !== 'none',
         textOnly: !toolsOn,
         toolContext,
         recentToolHistory: buildRecentToolHistory(rawToolMessages, toolContext, rawToolChoice)
      };
      if (body.temperature !== undefined && (typeof body.temperature !== 'number' || body.temperature < 0 || body.temperature > 2)) return fail(400, 'temperature must be a number between 0 and 2');
      if (body.top_p !== undefined && (typeof body.top_p !== 'number' || body.top_p < 0 || body.top_p > 1)) return fail(400, 'top_p must be a number between 0 and 1');
      if (body.max_tokens !== undefined && (typeof body.max_tokens !== 'number' || body.max_tokens < 1)) return fail(400, 'max_tokens must be a positive integer');

      const topKValue = body.top_k ?? body.topK ?? chatOptions.topK ?? (toolsOn && latestMessageRole(rawToolMessages) === 'tool' ? DEFAULT_TOOL_TOP_K : DEFAULT_TOP_K);
      const parsedTopK = Number.parseInt(String(topKValue), 10);
      if (!Number.isFinite(parsedTopK) || parsedTopK < 1) return fail(400, 'top_k/topK must be a positive integer');

      // Resolve tool names from tool_call_id before messages get modified
      if (toolsProvided && Array.isArray(body.messages)) {
         for (let i = 0; i < body.messages.length; i++) {
            const msg = body.messages[i];
            if (msg?.role === 'tool' && !msg.name && msg.tool_call_id) {
               for (let j = i - 1; j >= 0; j--) {
                  const prev = body.messages[j];
                  if (prev?.role === 'assistant' && Array.isArray(prev.tool_calls)) {
                     const match = prev.tool_calls.find(tc => tc?.id === msg.tool_call_id);
                     if (match) { msg.name = match.function?.name || match.name; break; }
                  }
               }
            }
         }
      }

      const systemPrompts = [];
      let attachment = body.attachment && typeof body.attachment === 'object' ? body.attachment : null;
      const chatMessages = [];

      for (const msg of body.messages) {
         if (!msg || typeof msg !== 'object') continue;

         const role = typeof msg.role === 'string' ? msg.role : 'user';
         let content = '';

         if (typeof msg.content === 'string') {
            content = msg.content;
         } else if (Array.isArray(msg.content)) {
            const textParts = [];
            for (const part of msg.content) {
               if (typeof part === 'string') {
                  textParts.push(part);
               } else if (part && typeof part === 'object') {
                  if (!attachment && role === 'user' && part.type === 'file' && typeof part.name === 'string' && typeof part.content === 'string') {
                     attachment = {
                        name: part.name,
                        size: typeof part.size === 'number' ? part.size : part.content.length,
                        content: part.content
                     };
                  } else if (typeof part.text === 'string') textParts.push(part.text);
                  else if (typeof part.content === 'string') textParts.push(part.content);
                  else if (IMAGE_PART_TYPES.has(part.type)) textParts.push(IMAGE_PLACEHOLDER);
               }
            }
            content = textParts.join('\n');
         } else if (msg.content && typeof msg.content === 'object') {
            if (typeof msg.content.text === 'string') content = msg.content.text;
            else if (typeof msg.content.content === 'string') content = msg.content.content;
         }

         // Convert assistant tool_calls back to text format for the model
         if (role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
            let tcJson;
            try {
               tcJson = msg.tool_calls.map(tc => ({
                  name: getQwenNameForTool(tc.function?.name || tc.name, toolContext),
                  arguments: typeof tc?.function?.arguments === 'string'
                     ? (safeJsonParse(tc.function.arguments).ok ? safeJsonParse(tc.function.arguments).value : {})
                     : (tc?.function?.arguments || tc?.arguments || {})
               }));
            } catch (e) {
               return fail(400, 'Malformed tool_calls entry', 'invalid_tool_call');
            }
            const tcText = renderHistoryCalls(tcJson, toolsOn);
            content = content ? `${content}\n${tcText}` : tcText;
         }

         // Convert tool role messages to user messages with result context
         if (role === 'tool') {
            const toolName = getQwenNameForTool(msg.name || msg.tool_call_id || 'unknown', toolContext);
            // Ensure non-string content (JSON objects) gets serialized
            const toolContent = content || (msg.content && typeof msg.content === 'object' ? JSON.stringify(msg.content) : '');
            chatMessages.push({ role: 'user', content: `Tool "${toolName}" returned:\n${trimNumberedTail(toolContent) || '(empty)'}` });
            continue;
         }

         if (!content) continue;
         if (role === 'system' || role === 'developer') {
            systemPrompts.push(content);
         } else if (role === 'user' || role === 'assistant') {
            chatMessages.push({ role, content });
         } else {
            chatMessages.push({ role: 'user', content: `[${role}] ${content}` });
         }
      }

      if (chatMessages.length === 0) return fail(400, 'no valid non-system messages found');

      const requestSystemPrompt = typeof chatOptions.systemPrompt === 'string' && chatOptions.systemPrompt.trim() ? chatOptions.systemPrompt.trim() : '';
      // Upstream is stateless, so the full tool definitions go out on every turn.
      const toolSystemPrompt = toolsOn ? buildToolSystemPrompt(toolContext) : '';

      // Build tool_choice hint
      let toolChoiceHint = '';
      if (toolsProvided && (toolsOn || rawToolChoice === 'none')) {
         const tc = body.tool_choice;
         if (tc === 'none') {
            toolChoiceHint = '\nDo NOT call any tools. Respond in plain text only.';
         } else if (tc === 'required') {
            toolChoiceHint = '\nYou MUST use at least one tool. Do NOT respond with plain text only.';
         } else if (tc && typeof tc === 'object' && tc.type === 'function' && tc.function?.name) {
            toolChoiceHint = `\nYou MUST call the "${getQwenNameForTool(tc.function.name, toolContext)}" tool.`;
         } else if (isFirstToolTurn) {
            // "auto" lets the model answer in text; a greeting must not force a tool call.
            toolChoiceHint = '\nIf the request needs files, commands or other actions, call the matching tool now. Answer in plain text only when no tool is needed.';
         } else {
            toolChoiceHint = followUpToolHint(rawToolMessages);
         }
      }

      const clientSystemText = [requestSystemPrompt, ...systemPrompts].filter(Boolean).join('\n');
      const clientSystemPrompt = mode === 'summary'
         ? [SUMMARY_SYSTEM, environmentBlock(clientSystemText)].filter(Boolean).join('\n')
         : mode === 'smalltalk' ? smallTalkSystem(clientSystemText) : compactClientSystem(clientSystemText);
      const systemPrompt = [clientSystemPrompt, toolSystemPrompt, toolChoiceHint, mode === 'smalltalk' ? SMALL_TALK_HINT : ''].filter(Boolean).join('\n');
      const upstreamRequest = {
         messages: chatMessages,
         chatOptions: {
            ...chatOptions,
            selectedModel: model,
            systemPrompt,
            topK: parsedTopK
         },
         attachment
      };

      if (typeof body.temperature === 'number') upstreamRequest.chatOptions.temperature = body.temperature;
      if (typeof body.top_p === 'number') upstreamRequest.chatOptions.topP = body.top_p;
      if (typeof body.max_tokens === 'number') upstreamRequest.chatOptions.maxTokens = body.max_tokens;
      if (Array.isArray(body.stop)) upstreamRequest.chatOptions.stopSequences = body.stop.filter(value => typeof value === 'string' && value);
      else if (typeof body.stop === 'string' && body.stop) upstreamRequest.chatOptions.stopSequences = [body.stop];

      const sendUpstream = (requestBody) => sendChat(env, requestBody);
      const upstreamResponse = await sendUpstream(upstreamRequest);

      if (!upstreamResponse.ok) {
         const isJson = upstreamResponse.headers.get('content-type')?.includes('json');
         const rawParsed = isJson ? await upstreamResponse.json().catch(() => null) : await upstreamResponse.text().catch(() => '');
         const message = rawParsed?.error?.message || rawParsed?.message || rawParsed?.error || rawParsed || `Upstream returned ${upstreamResponse.status}`;
         if (upstreamResponse.status === 429) {
            const e = openAIError(429, String(message), 'rate_limit_exceeded', 'rate_limit_error');
            return json(e.status, e.body, rateLimitHeaders(upstreamResponse));
         }
         return fail(upstreamErrorStatus(upstreamResponse.status), String(message), 'upstream_status_error', 'api_error');
      }

      if (toolState.hasTools) {
         const toolResult = await collectToolResultWithRetry(upstreamResponse, upstreamRequest, sendUpstream, toolState);
         if (stream) return createOpenAIToolStream(toolResult, model, body?.stream_options?.include_usage === true);
         return formatOpenAIToolResponse(toolResult, model);
      }

      if (stream) return handleOpenAIStreamingResponse(upstreamResponse, model, body?.stream_options?.include_usage === true);
      return handleOpenAINonStreamingResponse(upstreamResponse, model, false);
   } catch (error) {
      const isTimeout = error?.name === 'AbortError';
      return fail(isTimeout ? 504 : 502, isTimeout ? 'Upstream request timed out' : (error.message || 'Upstream request failed'), isTimeout ? 'upstream_timeout' : 'upstream_error', 'api_error');
   }
}

async function handleAnthropicMessages(req, env) {
   const authError = checkAuth(req, env, 'anthropic');
   if (authError) return authError;

   let rawBody = '';
   let body = null;

   try {
      const read = await readBodyText(req);
      rawBody = read.text || '';
      if (read.tooLarge) {
         const error = anthropicError(413, `Request body exceeds ${DEFAULT_MAX_BODY_BYTES} bytes`);
         return json(error.status, error.body);
      }
      body = rawBody ? JSON.parse(rawBody) : {};
   } catch (error) {
      const badJson = anthropicError(400, 'Invalid JSON body');
      return json(badJson.status, badJson.body);
   }

   try {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
         const invalid = anthropicError(400, 'Request body must be a JSON object');
         return json(invalid.status, invalid.body);
      }

      if (typeof body.model !== 'string' || !body.model.trim()) {
         const invalid = anthropicError(400, 'model is required');
         return json(invalid.status, invalid.body);
      }

      if (typeof body.max_tokens !== 'number' || body.max_tokens < 1) {
         const invalid = anthropicError(400, 'max_tokens must be a positive integer');
         return json(invalid.status, invalid.body);
      }

      if (!Array.isArray(body.messages) || body.messages.length === 0) {
         const invalid = anthropicError(400, 'messages array is required');
         return json(invalid.status, invalid.body);
      }

      if (body.temperature !== undefined && (typeof body.temperature !== 'number' || body.temperature < 0 || body.temperature > 1)) {
         const invalid = anthropicError(400, 'temperature must be a number between 0 and 1');
         return json(invalid.status, invalid.body);
      }

      if (body.top_p !== undefined && (typeof body.top_p !== 'number' || body.top_p < 0 || body.top_p > 1)) {
         const invalid = anthropicError(400, 'top_p must be a number between 0 and 1');
         return json(invalid.status, invalid.body);
      }

      if (body.top_k !== undefined && (typeof body.top_k !== 'number' || body.top_k < 1)) {
         const invalid = anthropicError(400, 'top_k must be a positive integer');
         return json(invalid.status, invalid.body);
      }

      const toolContext = buildToolContext(modelVisibleTools(body.tools, forcedToolName(body.tool_choice), body.messages));
      const toolsProvided = toolContext.hasTools;
      const rawToolChoice = body.tool_choice;
      const toolChoiceNone = isAnthropicNoneToolChoice(rawToolChoice);
      const rawToolMessages = normalizeAnthropicToolMessages(body.messages.filter(m => m && m.role !== 'system'));
      toolContext.history = toolHistory(rawToolMessages, typeof body.system === 'string' ? body.system : getMessageTextContent(body.system));
      const isFirstToolTurn = !hasPriorToolUse(rawToolMessages, toolContext);
      const mode = turnMode(rawToolMessages);
      const autoChoice = !rawToolChoice || rawToolChoice.type === 'auto';
      const toolsOn = toolsProvided && !toolChoiceNone && !(autoChoice && mode !== 'normal');
      const toolState = {
         hasTools: toolsProvided && !toolChoiceNone,
         textOnly: !toolsOn,
         toolContext,
         recentToolHistory: buildRecentToolHistory(rawToolMessages, toolContext, rawToolChoice)
      };

      let systemPrompt = '';
      if (typeof body.system === 'string') {
         systemPrompt = body.system;
      } else if (Array.isArray(body.system)) {
         systemPrompt = body.system
            .filter(block => block && block.type === 'text' && typeof block.text === 'string')
            .map(block => block.text)
            .join('\n');
      }

      // Claude Code also sends environment context as role "system" messages.
      const inlineSystem = body.messages
         .filter(m => m && m.role === 'system')
         .map(m => getMessageTextContent(m.content))
         .filter(Boolean)
         .join('\n');
      if (inlineSystem) systemPrompt = [systemPrompt, inlineSystem].filter(Boolean).join('\n');
      systemPrompt = mode === 'summary'
         ? [SUMMARY_SYSTEM, environmentBlock(systemPrompt)].filter(Boolean).join('\n')
         : mode === 'smalltalk' ? smallTalkSystem(systemPrompt) : compactClientSystem(systemPrompt);

      if (toolsProvided && (toolsOn || toolChoiceNone)) {
         // Upstream is stateless, so the full tool definitions go out on every turn.
         const toolPrompt = toolChoiceNone ? '' : buildToolSystemPrompt(toolContext);

         // Handle tool_choice
         let toolChoiceHint = '';
         const tc = rawToolChoice;
         if (toolChoiceNone) {
            toolChoiceHint = '\nDo NOT call any tools. Respond in plain text only.';
         } else if (tc && typeof tc === 'object' && tc.type === 'any') {
            toolChoiceHint = '\nYou MUST use at least one tool.';
         } else if (tc && typeof tc === 'object' && tc.type === 'tool' && tc.name) {
            toolChoiceHint = `\nYou MUST call the "${getQwenNameForTool(tc.name, toolContext)}" tool.`;
         } else if (tc && typeof tc === 'object' && tc.type === 'auto') {
            toolChoiceHint = isFirstToolTurn
               ? '\nIf the request needs files, commands or other actions, call the matching tool now. Answer in plain text only when no tool is needed.'
               : followUpToolHint(rawToolMessages);
         } else if (isFirstToolTurn) {
            // "auto" lets the model answer in text; a greeting must not force a tool call.
            toolChoiceHint = '\nIf the request needs files, commands or other actions, call the matching tool now. Answer in plain text only when no tool is needed.';
         } else {
            toolChoiceHint = followUpToolHint(rawToolMessages);
         }

         systemPrompt = [systemPrompt, toolPrompt, toolChoiceHint].filter(Boolean).join('\n');
      }
      if (mode === 'smalltalk') systemPrompt = [systemPrompt, SMALL_TALK_HINT].filter(Boolean).join('\n');

      const messages = [];
      for (const msg of body.messages) {
         if (!msg || typeof msg !== 'object') continue;
         if (msg.role !== 'user' && msg.role !== 'assistant') continue;

         let content = '';
         if (typeof msg.content === 'string') {
            content = msg.content;
         } else if (Array.isArray(msg.content)) {
            const parts = [];
            for (const block of msg.content) {
               if (!block || typeof block !== 'object') continue;
               if (block.type === 'text' && typeof block.text === 'string') {
                  parts.push(block.text);
               } else if (block.type === 'tool_use' && msg.role === 'assistant') {
                  let parsedInput = block.input || {};
                  if (typeof block.input === 'string') {
                     try { parsedInput = JSON.parse(block.input); } catch (_) { parsedInput = {}; }
                  }
                  const tcObj = [{ name: getQwenNameForTool(block.name, toolContext), arguments: parsedInput }];
                  parts.push(renderHistoryCalls(tcObj, toolsOn));
               } else if (block.type === 'tool_result' && msg.role === 'user') {
                  let resultContent = '';
                  if (typeof block.content === 'string') {
                     resultContent = block.content;
                  } else if (Array.isArray(block.content)) {
                     resultContent = block.content
                        .filter(b => b && b.type === 'text' && typeof b.text === 'string')
                        .map(b => b.text)
                        .join('\n');
                  }
                  // Resolve actual tool name from tool_use_id
                  let toolName = block.tool_use_id || 'unknown';
                  if (block.tool_use_id) {
                     for (const prevMsg of body.messages) {
                        if (prevMsg?.role !== 'assistant' || !Array.isArray(prevMsg.content)) continue;
                        const match = prevMsg.content.find(b => b?.type === 'tool_use' && b.id === block.tool_use_id);
                        if (match) { toolName = match.name || toolName; break; }
                     }
                  }
                  toolName = getQwenNameForTool(toolName, toolContext);
                  if (block.is_error) {
                     parts.push(`Tool "${toolName}" error:\n${resultContent || 'unknown error'}`);
                  } else {
                     parts.push(`Tool "${toolName}" returned:\n${trimNumberedTail(resultContent) || '(empty)'}`);
                  }
               } else if (block.type === 'image' && msg.role === 'user') {
                  parts.push(IMAGE_PLACEHOLDER);
               }
            }
            content = parts.join('\n');
         }

         if (content) messages.push({ role: msg.role, content });
      }

      if (messages.length === 0) {
         const invalid = anthropicError(400, 'no valid messages found');
         return json(invalid.status, invalid.body);
      }

      const defaultTopK = toolsOn && latestMessageRole(rawToolMessages) === 'tool' ? DEFAULT_TOOL_TOP_K : DEFAULT_TOP_K;
      const topK = Number.parseInt(String(body.top_k ?? defaultTopK), 10);
      const selectedModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : DEFAULT_MODEL;
      const jimmyRequest = {
         messages,
         chatOptions: {
            selectedModel,
            systemPrompt,
            topK: Number.isFinite(topK) && topK > 0 ? topK : defaultTopK
         },
         attachment: null
      };

      if (typeof body.temperature === 'number') jimmyRequest.chatOptions.temperature = body.temperature;
      if (typeof body.top_p === 'number') jimmyRequest.chatOptions.topP = body.top_p;
      if (typeof body.max_tokens === 'number') jimmyRequest.chatOptions.maxTokens = body.max_tokens;
      if (Array.isArray(body.stop_sequences)) jimmyRequest.chatOptions.stopSequences = body.stop_sequences.filter(value => typeof value === 'string' && value);

      const sendUpstream = (requestBody) => sendChat(env, requestBody);
      const upstreamResponse = await sendUpstream(jimmyRequest);

      if (!upstreamResponse.ok) {
         const rawParsed = await upstreamResponse.text().catch(() => '');
         const status = upstreamErrorStatus(upstreamResponse.status);
         const error = anthropicError(status, rawParsed || `Upstream returned ${upstreamResponse.status}`);
         error.body.error.type = status === 429 ? 'rate_limit_error' : 'api_error';
         return json(error.status, error.body, status === 429 ? rateLimitHeaders(upstreamResponse) : undefined);
      }

      if (toolState.hasTools) {
         const toolResult = await collectToolResultWithRetry(upstreamResponse, jimmyRequest, sendUpstream, toolState);
         if (body.stream === true) return createAnthropicToolStream(toolResult, body.model);
         return formatAnthropicToolResponse(toolResult, body.model);
      }

      if (body.stream === true) return handleAnthropicStreamingResponse(upstreamResponse, body.model);
      return await handleAnthropicNonStreamingResponse(upstreamResponse, body.model, false);
   } catch (error) {
      const isTimeout = error?.name === 'AbortError';
      return json(isTimeout ? 504 : 502, {
         type: 'error',
         error: {
            type: 'api_error',
            message: isTimeout ? 'Upstream request timed out' : (error.message || 'Upstream request failed')
         }
      });
   }
}

// OpenAI Responses API (Codex), served through handleOpenAIChatCompletions.

function responsesContentText(content) {
   if (typeof content === 'string') return content;
   if (!Array.isArray(content)) return '';
   return content
      .map(part => {
         if (typeof part === 'string') return part;
         if (part && typeof part.text === 'string') return part.text;
         if (part && typeof part.refusal === 'string') return part.refusal;
         return '';
      })
      .filter(Boolean)
      .join('\n');
}

// Replaces Codex apply_patch with write_file, run as an exec_command heredoc.
const WRITE_FILE_TOOL = {
   type: 'function',
   function: {
      name: 'write_file',
      description: 'Create or overwrite a text file with the given content.',
      parameters: {
         type: 'object',
         properties: { path: { type: 'string' }, content: { type: 'string' } },
         required: ['path', 'content']
      }
   }
};
const HEREDOC_MARK = '__CJ_EOF__';
const HEREDOC_MARK_RE = /^__CJ_EOF__(?:_\d+)?$/;

function shellQuote(value) {
   return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function writeFileCommand(path, content) {
   let text = String(content ?? '');
   const target = shellQuote(path);
   const mkdir = `mkdir -p -- "$(dirname -- ${target})"`;
   if (!text) return `${mkdir} && : > ${target}`;
   if (text.endsWith('\n')) text = text.slice(0, -1);
   let mark = HEREDOC_MARK;
   const lines = new Set(text.split('\n'));
   for (let i = 1; lines.has(mark); i++) mark = `${HEREDOC_MARK}_${i}`;
   return `${mkdir} && cat > ${target} <<'${mark}'\n${text}\n${mark}`;
}

// Inverse of writeFileCommand, so history shows the model its own write_file call.
function parseWriteFileCommand(cmd) {
   if (typeof cmd !== 'string') return null;
   const quoted = "'((?:[^']|'\\\\'')*)'";
   const head = `^mkdir -p -- "\\$\\(dirname -- '(?:[^']|'\\\\'')*'\\)" && `;
   const empty = cmd.match(new RegExp(`${head}: > ${quoted}$`));
   if (empty) return { path: empty[1].replace(/'\\''/g, "'"), content: '' };
   const match = cmd.match(new RegExp(`${head}cat > ${quoted} <<'(__CJ_EOF__(?:_\\d+)?)'\\n([\\s\\S]*)\\n\\2$`));
   if (!match || !HEREDOC_MARK_RE.test(match[2])) return null;
   return { path: match[1].replace(/'\\''/g, "'"), content: match[3] };
}

// Flattens function tools, including those grouped in a namespace tool.
// A namespaced tool keeps its bare name unless another tool already uses it.
function responsesToolList(tools) {
   const list = [];
   for (const t of Array.isArray(tools) ? tools : []) {
      if (!t || typeof t !== 'object') continue;
      if (t.type === 'function' && typeof t.name === 'string') {
         list.push({ name: t.name, namespace: null, tool: t });
      } else if (t.type === 'namespace' && typeof t.name === 'string' && Array.isArray(t.tools)) {
         for (const sub of t.tools) {
            if (sub && sub.type === 'function' && typeof sub.name === 'string') list.push({ name: sub.name, namespace: t.name, tool: sub });
         }
      }
   }
   const counts = new Map();
   for (const entry of list) counts.set(entry.name, (counts.get(entry.name) || 0) + 1);
   for (const entry of list) {
      entry.modelName = entry.namespace && counts.get(entry.name) > 1 ? `${entry.namespace}.${entry.name}` : entry.name;
   }
   return list;
}

// Maps a client tool name (bare, dotted or with a namespace field) to the name the model sees.
function modelToolName(name, namespace, toolList) {
   const full = typeof namespace === 'string' && namespace && !name.startsWith(`${namespace}.`) ? `${namespace}.${name}` : name;
   const hit = toolList.find(e => e.namespace && `${e.namespace}.${e.name}` === full)
      || toolList.find(e => e.modelName === name);
   return hit ? hit.modelName : name;
}

function responsesToChatBody(body) {
   const toolList = responsesToolList(body.tools);
   const messages = [];
   const instructions = typeof body.instructions === 'string' ? [body.instructions]
      : Array.isArray(body.instructions) ? body.instructions.map(item => typeof item === 'string' ? item : responsesContentText(item?.content))
      : [];
   for (const text of instructions) {
      if (typeof text === 'string' && text.trim()) messages.push({ role: 'system', content: text });
   }

   const input = typeof body.input === 'string'
      ? [{ type: 'message', role: 'user', content: body.input }]
      : Array.isArray(body.input) ? body.input : [];

   for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const type = item.type || (item.role ? 'message' : '');
      if (type === 'message') {
         const text = responsesContentText(item.content);
         if (!text) continue;
         const role = item.role === 'developer' || item.role === 'system' ? 'system' : item.role === 'assistant' ? 'assistant' : 'user';
         messages.push({ role, content: text });
      } else if (type === 'function_call') {
         if (typeof item.name !== 'string' || !item.name.trim()) continue;
         let name = modelToolName(item.name, item.namespace, toolList);
         let args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {});
         if (name === 'exec_command') {
            const write = parseWriteFileCommand(normalizeToolArguments(args).cmd);
            if (write) { name = 'write_file'; args = JSON.stringify(write); }
         }
         const call = { id: item.call_id || item.id, type: 'function', function: { name, arguments: args } };
         const last = messages[messages.length - 1];
         if (last && last.role === 'assistant') (last.tool_calls = last.tool_calls || []).push(call);
         else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
      } else if (type === 'function_call_output') {
         const raw = item.output;
         const output = typeof raw === 'string' ? raw
            : Array.isArray(raw) ? responsesContentText(raw)
            : raw === null || raw === undefined ? ''
            : JSON.stringify(raw);
         messages.push({ role: 'tool', tool_call_id: item.call_id || item.id, content: output });
      }
   }

   // Only function tools are kept; namespace tools are flattened.
   const tools = toolList.map(({ modelName, tool }) => ({ type: 'function', function: { name: modelName, description: tool.description || '', parameters: tool.parameters || { type: 'object', properties: {} } } }));

   const names = new Set(tools.map(t => t.function.name));
   if (names.has('exec_command') && !names.has('write_file')) tools.push(WRITE_FILE_TOOL);

   let toolChoice = body.tool_choice;
   if (toolChoice && typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.name) {
      toolChoice = { type: 'function', function: { name: modelToolName(toolChoice.name, toolChoice.namespace, toolList) } };
   } else if (toolChoice !== 'none' && toolChoice !== 'required') {
      toolChoice = undefined;
   }

   const chatBody = { model: body.model, messages, stream: false };
   if (tools.length) chatBody.tools = tools;
   if (toolChoice !== undefined && tools.length) chatBody.tool_choice = toolChoice;
   if (typeof body.max_output_tokens === 'number') chatBody.max_tokens = body.max_output_tokens;
   if (typeof body.temperature === 'number') chatBody.temperature = body.temperature;
   if (typeof body.top_p === 'number') chatBody.top_p = body.top_p;
   return chatBody;
}

function chatResultToResponsesOutput(chat, clientHasWriteFile = true, toolList = []) {
   const message = chat?.choices?.[0]?.message || {};
   const output = [];
   const text = typeof message.content === 'string' && message.content.trim() ? message.content : '';
   if (text) {
      output.push({
         type: 'message',
         id: `msg_${Math.random().toString(36).slice(2, 12)}`,
         status: 'completed',
         role: 'assistant',
         content: [{ type: 'output_text', text, annotations: [] }]
      });
   }
   for (const call of message.tool_calls || []) {
      let name = call.function?.name;
      let args = typeof call.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function?.arguments || {});
      const writeArgs = name === 'write_file' && clientHasWriteFile === false ? normalizeToolArguments(args) : null;
      if (writeArgs && typeof writeArgs.path === 'string' && writeArgs.path.trim()) {
         const { path, content } = writeArgs;
         name = 'exec_command';
         args = JSON.stringify({ cmd: writeFileCommand(path, content) });
      }
      const entry = toolList.find(e => e.modelName === name);
      const item = {
         type: 'function_call',
         id: `fc_${Math.random().toString(36).slice(2, 12)}`,
         call_id: call.id || `call_${Math.random().toString(36).slice(2, 12)}`,
         name: entry ? entry.name : name,
         arguments: args,
         status: 'completed'
      };
      if (entry?.namespace) item.namespace = entry.namespace;
      output.push(item);
   }
   return output;
}

function responsesUsage(chat) {
   const u = chat?.usage || {};
   const input = u.prompt_tokens || 0;
   const out = u.completion_tokens || 0;
   return {
      input_tokens: input,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: out,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: u.total_tokens || input + out
   };
}

function responsesStream(responseObj) {
   const encoder = new TextEncoder();
   let seq = 0;
   const events = [];
   const emit = (type, data) => events.push(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
   const base = { ...responseObj, status: 'in_progress', error: null, incomplete_details: null, output: [], usage: null };

   emit('response.created', { response: base });
   emit('response.in_progress', { response: base });
   responseObj.output.forEach((item, index) => {
      if (item.type === 'message') {
         const text = item.content[0].text;
         emit('response.output_item.added', { output_index: index, item: { ...item, status: 'in_progress', content: [] } });
         emit('response.content_part.added', { item_id: item.id, output_index: index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
         emit('response.output_text.delta', { item_id: item.id, output_index: index, content_index: 0, delta: text, logprobs: [] });
         emit('response.output_text.done', { item_id: item.id, output_index: index, content_index: 0, text, logprobs: [] });
         emit('response.content_part.done', { item_id: item.id, output_index: index, content_index: 0, part: item.content[0] });
      } else {
         emit('response.output_item.added', { output_index: index, item: { ...item, status: 'in_progress', arguments: '' } });
         emit('response.function_call_arguments.delta', { item_id: item.id, output_index: index, delta: item.arguments });
         emit('response.function_call_arguments.done', { item_id: item.id, output_index: index, name: item.name, arguments: item.arguments });
      }
      emit('response.output_item.done', { output_index: index, item });
   });
   const finalEvent = { failed: 'response.failed', incomplete: 'response.incomplete' }[responseObj.status] || 'response.completed';
   emit(finalEvent, { response: responseObj });

   return new Response(encoder.encode(events.join('')), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', ...corsHeaders() }
   });
}

// Streams Chat Completions chunks as Responses events.
async function responsesLiveStream(chatRes, responseObj) {
   const reader = chatRes.body.getReader();
   const decoder = new TextDecoder();
   let buffer = '';
   let ended = false;
   const pending = [];
   const drain = () => {
      let index;
      while ((index = buffer.indexOf('\n\n')) !== -1) {
         const block = buffer.slice(0, index);
         buffer = buffer.slice(index + 2);
         for (const line of block.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') { pending.push({ done: true }); continue; }
            try { pending.push(JSON.parse(data)); } catch (e) { /* skip malformed event */ }
         }
      }
   };
   const next = async () => {
      while (!pending.length && !ended) {
         const { done, value } = await reader.read();
         if (done) {
            ended = true;
            buffer += '\n\n';
         } else {
            buffer += decoder.decode(value, { stream: true });
         }
         drain();
      }
      return pending.shift() || null;
   };

   // An error in the first event is returned as JSON with its status.
   const first = await next();
   if (!first || first.error) {
      await reader.cancel().catch(() => {});
      const error = first?.error || { message: 'Upstream stream was empty', type: 'api_error' };
      const status = error.type === 'invalid_request_error' ? 400 : error.code === 'upstream_timeout' ? 504 : 502;
      return json(status, { error: { message: error.message, type: error.type || 'api_error', code: error.code ?? null } });
   }

   const { readable, writable } = new TransformStream();
   const writer = writable.getWriter();
   const encoder = new TextEncoder();
   let seq = 0;
   const emit = (type, data) => writer.write(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`));

   (async () => {
      try {
         const base = { ...responseObj, status: 'in_progress', error: null, incomplete_details: null, output: [], usage: null };
         await emit('response.created', { response: base });
         await emit('response.in_progress', { response: base });
         const itemId = `msg_${Math.random().toString(36).slice(2, 12)}`;
         let text = '';
         let started = false;
         let finish = null;
         let usage = null;
         let failed = null;
         for (let chunk = first; chunk && !chunk.done; chunk = await next()) {
            if (chunk.error) { failed = chunk.error; break; }
            if (chunk.usage) usage = chunk.usage;
            const choice = chunk.choices?.[0];
            if (choice?.finish_reason) finish = choice.finish_reason;
            const delta = choice?.delta?.content;
            if (!delta) continue;
            if (!started) {
               started = true;
               await emit('response.output_item.added', { output_index: 0, item: { type: 'message', id: itemId, status: 'in_progress', role: 'assistant', content: [] } });
               await emit('response.content_part.added', { item_id: itemId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
            }
            text += delta;
            await emit('response.output_text.delta', { item_id: itemId, output_index: 0, content_index: 0, delta, logprobs: [] });
         }
         const output = [];
         if (started) {
            const part = { type: 'output_text', text, annotations: [] };
            const item = { type: 'message', id: itemId, status: 'completed', role: 'assistant', content: [part] };
            await emit('response.output_text.done', { item_id: itemId, output_index: 0, content_index: 0, text, logprobs: [] });
            await emit('response.content_part.done', { item_id: itemId, output_index: 0, content_index: 0, part });
            await emit('response.output_item.done', { output_index: 0, item });
            output.push(item);
         }
         const final = { ...responseObj, output, usage: responsesUsage({ usage }) };
         if (failed) {
            await emit('response.failed', { response: { ...final, status: 'failed', error: { code: 'server_error', message: failed.message || 'Streaming error' } } });
         } else if (finish === 'length') {
            await emit('response.incomplete', { response: { ...final, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } });
         } else {
            await emit('response.completed', { response: final });
         }
      } catch (error) {
         await emit('response.failed', { response: { ...responseObj, status: 'failed', error: { code: 'server_error', message: error.message || 'Streaming error' } } }).catch(() => {});
      } finally {
         await writer.close().catch(() => {});
      }
   })();

   return new Response(readable, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', ...corsHeaders() }
   });
}

async function handleOpenAIResponses(req, env) {
   const authError = checkAuth(req, env);
   if (authError) return authError;

   let body;
   try {
      const read = await readBodyText(req);
      const rawBody = read.text || '';
      if (read.tooLarge) {
         return json(413, { error: { message: `Request body exceeds ${DEFAULT_MAX_BODY_BYTES} bytes`, type: 'invalid_request_error', code: 'body_too_large' } });
      }
      body = rawBody ? JSON.parse(rawBody) : {};
   } catch (error) {
      return json(400, { error: { message: 'Invalid JSON body', type: 'invalid_request_error' } });
   }
   if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json(400, { error: { message: 'Request body must be a JSON object', type: 'invalid_request_error' } });
   }

   if (body.stream !== undefined && typeof body.stream !== 'boolean') {
      return json(400, { error: { message: 'stream must be a boolean', type: 'invalid_request_error' } });
   }

   const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : DEFAULT_MODEL;
   const chatBody = responsesToChatBody(body);
   const headers = new Headers({ 'content-type': 'application/json' });
   for (const name of ['authorization', 'x-api-key']) {
      const value = req.headers.get(name);
      if (value) headers.set(name, value);
   }
   const responseObj = {
      id: `resp_${Math.random().toString(36).slice(2, 14)}`,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      model,
      status: 'completed',
      error: null,
      incomplete_details: null,
      parallel_tool_calls: false,
      tool_choice: body.tool_choice ?? 'auto',
      tools: Array.isArray(body.tools) ? body.tools : [],
      instructions: body.instructions ?? null,
      metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
      temperature: typeof body.temperature === 'number' ? body.temperature : null,
      top_p: typeof body.top_p === 'number' ? body.top_p : null,
      output: [],
      usage: null
   };

   // Requests with tools are buffered; tool calls need the full answer.
   const live = body.stream === true && !chatBody.tools;
   if (live) {
      chatBody.stream = true;
      chatBody.stream_options = { include_usage: true };
   }
   const chatReq = new Request(new URL('/v1/chat/completions', req.url), { method: 'POST', headers, body: JSON.stringify(chatBody) });
   const chatRes = await handleOpenAIChatCompletions(chatReq, env);
   if (live && chatRes.ok && (chatRes.headers.get('content-type') || '').includes('event-stream')) {
      return responsesLiveStream(chatRes, responseObj);
   }
   const chat = await chatRes.json().catch(() => null);

   if (!chatRes.ok || !chat || chat.error) {
      const message = chat?.error?.message || `Upstream request failed (${chatRes.status})`;
      if (chatRes.status === 429) {
         return json(429, { error: { message, type: 'rate_limit_error', code: 'rate_limit_exceeded' } }, rateLimitHeaders(chatRes));
      }
      // Client errors stay HTTP 4xx so they are not retried as server errors.
      if (body.stream !== true || (chatRes.status >= 400 && chatRes.status < 500)) {
         const status = chatRes.ok ? 502 : chatRes.status;
         const type = chat?.error?.type || (status < 500 ? 'invalid_request_error' : 'api_error');
         return json(status, { error: { message, type, code: chat?.error?.code ?? null } });
      }
      return responsesStream({ ...responseObj, status: 'failed', error: { code: 'server_error', message } });
   }

   const toolList = responsesToolList(body.tools);
   responseObj.output = chatResultToResponsesOutput(chat, toolList.some(e => e.name === 'write_file'), toolList);
   responseObj.usage = responsesUsage(chat);
   if (chat?.choices?.[0]?.finish_reason === 'length') {
      responseObj.status = 'incomplete';
      responseObj.incomplete_details = { reason: 'max_output_tokens' };
   }
   if (body.stream === true) return responsesStream(responseObj);
   const outputText = responseObj.output
      .filter(item => item.type === 'message')
      .map(item => item.content[0].text)
      .join('\n');
   return json(200, { ...responseObj, output_text: outputText });
}

async function handleHealthRequest() {
   try {
      const response = await fetchUpstream(HEALTH_URL, {
         method: 'GET',
         headers: { 'Accept': 'application/json' }
      });

      if (!response.ok) {
         const raw = await response.text().catch(() => '');
         return json(502, {
            error: {
               message: raw || `Upstream returned ${response.status}`,
               type: 'api_error',
               code: 'upstream_status_error'
            }
         });
      }

      return json(200, { proxy: 'ok', upstreamResponse: await response.json() });
   } catch (error) {
      return json(502, {
         error: {
            message: error?.name === 'AbortError' ? 'Upstream request timed out' : (error.message || 'Health request failed'),
            type: 'api_error',
            code: error?.name === 'AbortError' ? 'upstream_timeout' : 'upstream_error'
         }
      });
   }
}

// Clients size their history from these limits; the proxy itself fits every request into CONTEXT_TOKENS.
// Well above any client's system prompt + tools + output, so clients (opencode) never compact on the first turn,
// yet small enough that long histories stay within the Worker's CPU and body limits.
const ADVERTISED_CONTEXT_TOKENS = 32768;
const ADVERTISED_OUTPUT_TOKENS = 4096;
const MODEL_CREATED = 1690000000;

function describeModel(id, ownedBy = 'chatjimmy') {
   const name = id === DEFAULT_MODEL ? 'Llama 3.1 8B (ChatJimmy)' : id;
   return {
      id,
      object: 'model',
      type: 'model',
      created: MODEL_CREATED,
      created_at: new Date(MODEL_CREATED * 1000).toISOString(),
      owned_by: ownedBy,
      name,
      display_name: name,
      description: `Upstream context is ${CONTEXT_TOKENS} tokens. Longer requests are compacted by the proxy: system prompt, tools and newest messages are kept, older turns are summarized.`,
      context_length: ADVERTISED_CONTEXT_TOKENS,
      context_window: ADVERTISED_CONTEXT_TOKENS,
      max_input_tokens: ADVERTISED_CONTEXT_TOKENS,
      max_output_tokens: ADVERTISED_OUTPUT_TOKENS,
      max_tokens: ADVERTISED_OUTPUT_TOKENS,
      inputTokenLimit: ADVERTISED_CONTEXT_TOKENS,
      outputTokenLimit: ADVERTISED_OUTPUT_TOKENS,
      input_token_limit: ADVERTISED_CONTEXT_TOKENS,
      output_token_limit: ADVERTISED_OUTPUT_TOKENS,
      context_window_tokens: ADVERTISED_CONTEXT_TOKENS,
      maximum_output_tokens: ADVERTISED_OUTPUT_TOKENS,
      input_modalities: ['text'],
      output_modalities: ['text'],
      supports_tools: true,
      supports_function_calling: true,
      supports_tool_choice: true,
      supports_vision: false,
      supports_reasoning: false,
      upstream_context_tokens: CONTEXT_TOKENS,
      architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'], tokenizer: 'Llama3' },
      top_provider: { context_length: ADVERTISED_CONTEXT_TOKENS, max_completion_tokens: ADVERTISED_OUTPUT_TOKENS, is_moderated: false },
      pricing: { prompt: '0', completion: '0', request: '0', image: '0' },
      supported_parameters: ['tools', 'tool_choice', 'max_tokens', 'temperature', 'top_p', 'top_k', 'stop', 'stream'],
      capabilities: { streaming: true, tool_calling: true, function_calling: true, vision: false, reasoning: false, json_mode: false }
   };
}

async function listModels() {
   try {
      const response = await fetchUpstream(MODELS_URL, { method: 'GET', headers: { 'Accept': 'application/json' } });
      const payload = response.ok ? await response.json() : null;
      const models = (Array.isArray(payload?.data) ? payload.data : [])
         .filter(item => typeof item?.id === 'string' && item.id)
         .map(item => describeModel(item.id, item.owned_by || 'chatjimmy'));
      if (!models.some(model => model.id === DEFAULT_MODEL)) models.unshift(describeModel(DEFAULT_MODEL));
      return models;
   } catch (e) {
      return [describeModel(DEFAULT_MODEL)];
   }
}

// One body that OpenAI, OpenRouter, LiteLLM-style and Anthropic model-list clients all accept.
async function handleModelsRequest() {
   const data = await listModels();
   return json(200, { object: 'list', data, has_more: false, first_id: data[0]?.id || null, last_id: data[data.length - 1]?.id || null });
}

async function handleModelRequest(id) {
   const model = (await listModels()).find(item => item.id === id || item.id.toLowerCase() === id.toLowerCase());
   if (model) return json(200, model);
   return json(404, { error: { message: `The model '${id}' does not exist`, type: 'invalid_request_error', code: 'model_not_found' } });
}

async function handleChatJimmyRoute(req, env) {
   let path = new URL(req.url).pathname.replace(/\/+$/, '');
   if (!path) path = '/';

   if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(req.headers.get('access-control-request-headers')) });
   }

   if (path === '/' || path === '/api') {
      return json(200, {
         status: 'ok',
         provider: 'chatjimmy',
         endpoints: ['/health', '/v1/models', '/v1/chat/completions', '/v1/messages', '/v1/responses']
      });
   }

   if ((path === '/v1/health' || path === '/health' || path === '/api/health') && req.method === 'GET') {
      return handleHealthRequest();
   }

   // Some clients list models under their own prefix, such as /muse-code/models.
   if ((path === '/v1/models' || /^\/(?:[\w.-]+\/)?models$/.test(path)) && req.method === 'GET') {
      return handleModelsRequest();
   }

   const modelPath = path.match(/^\/(?:v1\/|api\/)?models\/(.+)$/);
   if (modelPath && req.method === 'GET') {
      let id = modelPath[1];
      try { id = decodeURIComponent(id); } catch (e) { /* keep the raw id */ }
      return handleModelRequest(id);
   }

   if ((path === '/v1/chat/completions' || path === '/chat/completions' || path === '/api/chat/completions') && req.method === 'POST') {
      return handleOpenAIChatCompletions(req, env);
   }

   if ((path === '/v1/messages' || path === '/messages' || path === '/api/messages') && req.method === 'POST') {
      return handleAnthropicMessages(req, env);
   }

   if (/^\/(?:v1\/|api\/)?messages\/count_tokens$/.test(path) && req.method === 'POST') {
      return handleCountTokens(req, env);
   }

   if ((path === '/v1/responses' || path === '/responses' || path === '/api/responses') && req.method === 'POST') {
      return handleOpenAIResponses(req, env);
   }

   // API clients get a JSON 404; a browser opening an unknown page is sent to the site.
   if (req.method !== 'GET' || /^\/(?:v1|api)(?:\/|$)/.test(path)) {
      return json(404, { error: { message: `Unknown endpoint: ${req.method} ${path}`, type: 'not_found_error', code: 'not_found' } });
   }
   return new Response(null, { status: 302, headers: { Location: BASE_URL, ...corsHeaders() } });
}

// Anthropic token counting, estimated the same way the context trimming is.
async function handleCountTokens(req, env) {
   const authError = checkAuth(req, env, 'anthropic');
   if (authError) return authError;
   const body = await readBodyText(req);
   if (body.tooLarge) return json(413, { type: 'error', error: { type: 'request_too_large', message: 'Request body too large' } });
   const parsed = safeJsonParse(body.text);
   if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
      return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Invalid JSON body' } });
   }
   const { system, messages, tools } = parsed.value;
   return json(200, { input_tokens: estimateTokens(JSON.stringify({ system, messages, tools })) });
}

export default {
   async fetch(req, env) {
      try {
         return await handleChatJimmyRoute(req, env);
      } catch (error) {
         return json(502, { error: { message: `Upstream request failed: ${error?.message || 'unknown error'}`, type: 'upstream_error', code: 'upstream_error' } });
      }
   }
}
