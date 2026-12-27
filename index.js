// Never copy untrusted strings into diagnostics, including JSON.parse errors.
const MAX_EVENT = 1024 ** 2;
const MAX_ARGUMENTS = 4 * MAX_EVENT;
const FINISH = new Set(['stop', 'length', 'tool_calls', 'content_filter', 'function_call']);
const TOKENS = ['prompt_tokens', 'completion_tokens', 'total_tokens'];
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const natural = value => Number.isSafeInteger(value) && value >= 0;
const byIndex = (a, b) => a.index - b.index;

class CaptureError extends Error {
  constructor(code, line) {
    super(code);
    this.line = line;
  }
}

// Decode complete lines. CR and LF cannot occur inside a UTF-8 multibyte sequence.
async function* lines(source) {
  const buffer = new Uint8Array(MAX_EVENT);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let offset = 0, cr = false, number = 0;
  function read(terminated) {
    number++;
    let text;
    try {
      text = decoder.decode(buffer.subarray(0, offset));
    } catch {
      throw new CaptureError('invalid_utf8', number);
    }
    if (number === 1) text = text.replace(/^\uFEFF/, '');
    const row = { text, number, bytes: offset, terminated };
    offset = 0;
    return row;
  }
  for await (const chunk of source) {
    if (!(chunk instanceof Uint8Array)) throw new TypeError('Expected byte chunks');
    for (const byte of chunk) {
      const skip = cr && byte === 10;
      cr = byte === 13;
      if (skip) continue;
      if (cr || byte === 10) yield read(true);
      else {
        if (offset === MAX_EVENT) throw new CaptureError('event_too_large', number + 1);
        buffer[offset++] = byte;
      }
    }
  }
  if (offset) yield read(false);
}

async function* events(source) {
  let fields = [], first = 0, size = 0;
  for await (const { text, number, bytes, terminated } of lines(source)) {
    if (!text && terminated) {
      if (fields.length) yield { data: fields.join('\n'), line: first };
      fields = [];
      size = 0;
      continue;
    }
    size += bytes + 1;
    if (size > MAX_EVENT) throw new CaptureError('event_too_large', number);
    if (text !== 'data' && !text.startsWith('data:')) continue;
    if (!fields.length) first = number;
    fields.push(text.slice(5).replace(/^ /, ''));
  }
  // EventSource discards an unfinished event, even if its JSON is already valid.
  if (fields.length) yield { line: first, truncated: true };
}

function usageReport(value) {
  const result = {};
  for (const key of TOKENS) {
    if (!Object.hasOwn(value, key)) continue;
    if (!natural(value[key])) return null;
    result[key] = value[key];
  }
  return Object.keys(result).length ? result : null;
}

function collectTool(choice, item, budget, line, issue) {
  if (!natural(item?.index) || !object(item.function)) return issue('invalid_tool_delta', line);
  if (!choice.tools.has(item.index)) {
    if (++budget.tools > 1024) throw new CaptureError('too_many_tools', line);
    choice.tools.set(item.index, { index: item.index, parts: [], bytes: 0, line });
  }
  const tool = choice.tools.get(item.index);
  const fragment = item.function.arguments;
  if (fragment == null) return;
  if (typeof fragment !== 'string') return issue('invalid_arguments_type', line);
  const bytes = Buffer.byteLength(fragment);
  budget.bytes += bytes;
  if (budget.bytes > MAX_ARGUMENTS || ++budget.fragments > 65536) {
    throw new CaptureError('tool_budget_exceeded', line);
  }
  tool.parts.push(fragment);
  tool.bytes += bytes;
}

function collectChoice(item, choices, budget, line, issue) {
  if (!natural(item?.index) || !object(item.delta)) return issue('invalid_choice', line);
  if (!choices.has(item.index)) {
    if (choices.size >= 256) throw new CaptureError('too_many_choices', line);
    choices.set(item.index, { index: item.index, textBytes: 0, tools: new Map(), finish: null, line });
  }
  const choice = choices.get(item.index);
  if (choice.finish) return issue('choice_after_finish', line);
  const { content, tool_calls: tools } = item.delta;
  if (content != null) {
    if (typeof content !== 'string') issue('invalid_content_type', line);
    else choice.textBytes += Buffer.byteLength(content);
  }
  if (tools != null) {
    if (!Array.isArray(tools)) issue('invalid_tool_delta', line);
    else for (const tool of tools) collectTool(choice, tool, budget, line, issue);
  }
  if (item.finish_reason != null) {
    if (typeof item.finish_reason !== 'string' || !item.finish_reason) {
      issue('invalid_finish', line);
    } else {
      choice.finish = FINISH.has(item.finish_reason) ? item.finish_reason : 'other';
      if (choice.finish === 'tool_calls' && !choice.tools.size) issue('missing_tool_calls', line);
    }
  }
}

function summarize(choice, issue) {
  if (!choice.finish) issue('missing_finish', choice.line);
  const tools = [...choice.tools.values()].sort(byIndex).map(tool => {
    let validJson = false;
    try {
      JSON.parse(tool.parts.join(''));
      validJson = true;
    } catch {
      issue('invalid_tool_arguments', tool.line);
    }
    return { index: tool.index, fragments: tool.parts.length, argumentBytes: tool.bytes, validJson };
  });
  return { index: choice.index, textBytes: choice.textBytes, finish: choice.finish, tools };
}

/** Pass a readable stream or iterable of Uint8Array chunks from one SSE body. */
export async function inspect(source) {
  const choices = new Map();
  const budget = { tools: 0, bytes: 0, fragments: 0 };
  const issues = [];
  let issueCount = 0, dataEvents = 0, done = false, usage = null, aborted = false;
  function issue(code, line = null) {
    issueCount++;
    if (issues.length < 50) issues.push({ code, line });
  }
  try {
    for await (const { data, line, truncated } of events(source)) {
      if (truncated) { issue('truncated_event', line); continue; }
      dataEvents++;
      if (done) { issue('data_after_done', line); continue; }
      if (data === '[DONE]') { done = true; continue; }
      let body;
      try { body = JSON.parse(data); }
      catch { issue('invalid_json', line); continue; }
      if (body?.error != null) { issue('provider_error', line); continue; }
      if (!Array.isArray(body?.choices)) { issue('invalid_chunk', line); continue; }
      if (body.usage != null) {
        const next = object(body.usage) && usageReport(body.usage);
        if (next) usage = next;
        else issue('invalid_usage', line);
      }
      for (const choice of body.choices) collectChoice(choice, choices, budget, line, issue);
    }
  } catch (error) {
    if (!(error instanceof CaptureError)) throw error;
    aborted = true;
    issue(error.message, error.line);
  }
  if (!aborted) {
    if (!done) issue('missing_done');
    if (!choices.size) issue('no_choices');
  }
  const reports = [...choices.values()].sort(byIndex).map(choice => summarize(choice, issue));
  return { ok: !issueCount, aborted, done, dataEvents, choices: reports, usage, issueCount, issues };
}
