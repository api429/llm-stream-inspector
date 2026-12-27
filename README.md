# LLM Stream Inspector

[Русский быстрый старт](README.ru.md) · Node.js 22+ · MIT · Zero dependencies

Your chat client stopped halfway through a tool call. Did the server send broken JSON, did the capture end before a blank line, or did your client mix up two tools?

Inspect one saved OpenAI-compatible **Chat Completions** event stream offline. The CLI shows how the stream ended, which choice finished, and whether each tool's arguments fit together. It never runs the tools or makes network requests.

## Try it in 30 seconds

```sh
git clone https://github.com/api429/llm-stream-inspector.git
cd llm-stream-inspector
node cli.js samples/tools.sse
```

The [synthetic recording](samples/tools.sse) starts two calls and finishes them in reverse order. A parser that concatenates all arguments in arrival order gets invalid JSON. Grouping by choice and tool index gives this report.

```text
PASS | 6 events | [DONE] seen | 0 issues
Choice 0: 0 text bytes, finish=tool_calls
  Tool 0: 2 fragments, 17 argument bytes, JSON valid
  Tool 1: 2 fragments, 2 argument bytes, JSON valid
Usage: {"prompt_tokens":21,"completion_tokens":15,"total_tokens":36}
```

Now try an interrupted capture. This command intentionally exits with code 1.

```sh
node cli.js < samples/cut.sse
```

```text
FAIL | 1 events | [DONE] not seen | 3 issues
Choice 0: 5 text bytes, finish=missing
Line 3: truncated_event
missing_done
Line 1: missing_finish
```

The first event carried five bytes of text. The second started on line 3 and never reached a blank separator. The capture alone cannot tell you whether the server, network, proxy or recorder closed the stream.

## Use your own capture

Save the decoded HTTP **response body** as bytes, preserving blank lines. Leave out the request, HTTP headers, terminal output, compression, and HTTP chunk framing. Each SSE event can span multiple `data:` lines. A terminal `data: [DONE]` also needs a blank line. See the [SSE parsing rules](https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream).

For example, the [API429 Chat Completions reference](https://api429.com/en/docs/api-reference/chat-completions) documents `POST https://gateway.api429.com/v1/chat/completions` with `"stream": true`. If you have a response recorded from that endpoint, pipe its body into the inspector. No API key is needed to analyze it. The bundled files are synthetic and work with no account.

```sh
node cli.js --json < samples/text.sse
# Or use an existing local file
node cli.js --json ./captures/chat.sse
```

| Exit | Meaning |
| --- | --- |
| 0 | At least one choice, finish reasons, a final sentinel and no detected defects |
| 1 | Capture problem or inspection limit. Read `issues` and `aborted` |
| 2 | CLI usage or input read failure |

The report arrives **at EOF** so it can detect data after the sentinel. In shell pipelines, check the producing command's exit status too. For Bash, use `set -o pipefail`.

## Read a report

| Finding | Next check |
| --- | --- |
| `truncated_event` | Inspect the final separator. An empty line must survive saving and replaying |
| `invalid_json` | The complete event failed parsing. Check multiline framing before investigating individual network packets |
| `invalid_tool_arguments` | Check the fragments for the reported tool. The inspector joins them once, in arrival order for that index |
| `missing_finish` | The choice never received a finish reason. The line points to its first appearance |
| `missing_done` | Check your provider's termination convention and the recorder's shutdown handling |
| `provider_error` | An error object arrived in the stream. Inspect the original locally if you have permission |
| `data_after_done` | Check for concatenated captures or a duplicate sentinel |
| `invalid_utf8` | Check decoding and incomplete characters at EOF |

`dataEvents` counts complete data events including the sentinel and malformed payloads. `textBytes` sums UTF-8 lengths of individual decoded content fragments. Tool argument byte counts use the same rule. These are neither wire lengths nor token estimates. `usage` holds the last recognized token counters or `null`. A finish reason of `length` or `content_filter` can pass framing checks even when the answer is incomplete.

## Library

```js
import { createReadStream } from 'node:fs';
import { inspect } from './index.js';

const report = await inspect(createReadStream('samples/tools.sse'));
if (!report.ok) process.exitCode = 1;
console.log(report.choices[0]?.tools);
```

Pass a synchronous or asynchronous iterable of Uint8Array chunks, including Node Buffers. For an in-memory Buffer use `inspect([buffer])`. Stream read errors reject the promise. Reported line numbers are one-based and refer to the first data line of an event or to the offending input line.

## Scope and privacy

- One Chat Completions stream per invocation. Requires numeric choice and tool indices and a final `[DONE]`. Responses API, raw NDJSON, legacy function argument assembly, audio and custom tools are outside this profile.
- Checks JSON syntax for assembled function arguments. Never validates their business meaning, permissions or schema. Do not execute a call based on this report.
- The inspector emits counts, indices, known finish labels, fixed diagnostic codes and line numbers. Unrecognized finish labels become `other`. It omits content, IDs, names, arguments, error text and filenames. Usage counts can still be sensitive. Keep raw captures private. The library passes through errors raised by your own input stream.
- Limits per scan: 256 choices, 1,024 tools and 65,536 argument fragments totaling at most 4 MiB. Each event has a 1 MiB budget including field names, comments and one byte per line ending. Invalid UTF-8 or hitting a limit sets `aborted`. Only the first 50 issues are shown. Check `issueCount` for the total.
- Run `node --test` for the offline suite. It splits a UTF-8 capture at every byte boundary, tests interrupted streams and checks that sensitive strings stay out of CLI output.
