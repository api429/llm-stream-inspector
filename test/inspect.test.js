import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { inspect } from '../index.js';

const sample = name => readFileSync(new URL('../samples/' + name + '.sse', import.meta.url));
const frame = data => 'data: ' + JSON.stringify(data) + '\n\n';
const done = 'data: [DONE]\n\n';
const choice = (index, content, finish = 'stop') => ({ index, delta: { content }, finish_reason: finish });
const ok = frame({ choices: [choice(0, '🌍')] });
const check = text => inspect([Buffer.from(text)]);
const codes = result => result.issues.map(i => i.code);
const cli = (args, input = '') => spawnSync(process.execPath, ['cli.js', ...args],
  { cwd: new URL('..', import.meta.url), encoding: 'utf8', input });

test('all byte splits of a BOM-prefixed CRLF capture yield the same result', async () => {
  const bytes = Buffer.from('\ufeff' + (ok + done).replaceAll('\n', '\r\n'));
  const reference = await check(ok + done);
  assert.equal(reference.ok, true);
  assert.equal(reference.choices[0].textBytes, 4);
  for (let i = 0; i <= bytes.length; i++) {
    assert.deepEqual(await inspect([bytes.subarray(0, i), bytes.subarray(i)]), reference);
  }
  async function* bytesOneAtATime() {
    for (const b of bytes) yield Uint8Array.of(b);
  }
  assert.deepEqual(await inspect(bytesOneAtATime()), reference);
});

test('CR-only lines, comments, event names and multiline JSON', async () => {
  const event = ': keepalive\revent: message\rid: a\rdata:{"choices":\rdata: [{"index":0,"delta":{},"finish_reason":"length"}]}\r\r';
  const report = await check(event + done + ': trailing comment');
  assert.equal(report.ok, true);
  assert.equal(report.dataEvents, 2);
  assert.equal(report.choices[0].finish, 'length');
  assert.equal(report.usage, null);
});

test('interleaved tools keep their own arguments and the final usage chunk', async () => {
  const report = await check(sample('tools'));
  assert.deepEqual(report, {
    ok: true, aborted: false, done: true, dataEvents: 6,
    choices: [{ index: 0, finish: 'tool_calls', textBytes: 0, tools: [
      { index: 0, fragments: 2, argumentBytes: 17, validJson: true },
      { index: 1, fragments: 2, argumentBytes: 2, validJson: true },
    ] }],
    usage: { prompt_tokens: 21, completion_tokens: 15, total_tokens: 36 },
    issues: [], issueCount: 0,
  });
});

test('same tool index in different choices is independent', async () => {
  const entry = (index, args, finish_reason) => ({
    index, finish_reason, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] },
  });
  const result = await check(frame({ choices: [entry(2, '{'), entry(0, '[')] }) +
    frame({ choices: [entry(0, ']', 'tool_calls'), entry(2, '}', 'tool_calls')] }) + done);
  assert.equal(result.ok, true);
  assert.deepEqual(result.choices.map(c => c.index), [0, 2]);
});

test('finish_reason on one choice does not finish other choices', async () => {
  const stream = frame({ choices: [choice(0, 'x'), choice(2, 'y', null)] }) + done;
  assert.deepEqual(codes(await check(stream)), ['missing_finish']);
  assert.deepEqual(codes(await check(ok + ok + done)), ['choice_after_finish']);
});

test('valid final JSON without a blank line is never committed', async () => {
  for (const ending of ['', '\n', '\r', '\r\n']) {
    const result = await check(ok + 'data: [DONE]' + ending);
    assert.deepEqual(codes(result), ['truncated_event', 'missing_done']);
    assert.equal(result.done, false);
    assert.equal(result.issues[0].line, 3);
  }
});

test('missing sentinel, doubled sentinel and empty capture', async () => {
  assert.deepEqual(codes(await check(ok)), ['missing_done']);
  assert.deepEqual(codes(await check(ok + done + done)), ['data_after_done']);
  assert.deepEqual(codes(await check('')), ['missing_done', 'no_choices']);
  assert.deepEqual(codes(await check(done)), ['no_choices']);
});

test('unfinished function arguments are detected even with a sentinel', async () => {
  const stream = frame({ choices: [{ index: 0, delta: {
    tool_calls: [{ index: 2, function: { arguments: '{"k":' } }],
  }, finish_reason: 'tool_calls' }] }) + done;
  const result = await check(stream);
  assert.deepEqual(codes(result), ['invalid_tool_arguments']);
  assert.equal(result.choices[0].tools[0].validJson, false);
  assert.equal(result.done, true);
});

test('malformed payloads become fixed error codes without throwing', async () => {
  const cases = [
    [null, 'invalid_chunk'], [{ choices: {} }, 'invalid_chunk'],
    [{ error: { message: 'bad' } }, 'provider_error'],
    [{ choices: [choice(-1, 'hi')] }, 'invalid_choice'],
    [{ choices: [null] }, 'invalid_choice'],
    [{ choices: [{ index: 0, delta: null }] }, 'invalid_choice'],
    [{ choices: [choice(0, {})] }, 'invalid_content_type'],
    [{ choices: [choice(0, 'hi', 'tool_calls')] }, 'missing_tool_calls'],
    [{ choices: [choice(0, 'hi', 3)] }, 'invalid_finish'],
    [{ choices: [], usage: { total_tokens: -2 } }, 'invalid_usage'],
    [{ choices: [], usage: { prompt_tokens: '10' } }, 'invalid_usage'],
    [{ choices: [{ index: 0, delta: { tool_calls: [null] } }] }, 'invalid_tool_delta'],
  ];
  for (const [value, expected] of cases) {
    assert.equal(codes(await check(frame(value) + done))[0], expected);
  }
});

test('a complete malformed event does not swallow the next valid one', async () => {
  const result = await check('data: {\n\n' + ok + done);
  assert.deepEqual(codes(result), ['invalid_json']);
  assert.equal(result.done, true);
});

test('invalid UTF-8 and partial multibyte input stop the scan', async () => {
  for (const bytes of [[0xff, 10], [0xf0, 0x9f]]) {
    const result = await inspect([Buffer.from(ok), Uint8Array.from(bytes)]);
    assert.equal(result.aborted, true);
    assert.deepEqual(codes(result), ['invalid_utf8']);
    assert.equal(result.issues[0].line, 3);
  }
});

test('event, tool, argument and diagnostic limits', async () => {
  for (const [raw, code] of [
    ['x'.repeat(1024 ** 2 + 1), 'event_too_large'],
    [('data: ' + 'x'.repeat(1024) + '\n').repeat(1024), 'event_too_large'],
    [frame({ choices: Array.from({ length: 257 }, (_, i) => choice(i, '')) }), 'too_many_choices'],
    [frame({ choices: [{ index: 0, delta: { tool_calls: Array.from({ length: 1025 },
      (_, index) => ({ index, function: {} })) } }] }), 'too_many_tools'],
    [frame({ choices: [{ index: 0, delta: { tool_calls: [
      { index: 0, function: { arguments: 'a'.repeat(900000) } },
    ] } }] }).repeat(5), 'tool_budget_exceeded'],
  ]) {
    const report = await check(raw);
    assert.equal(report.aborted, true);
    assert.equal(report.issues[0].code, code);
  }
  const report = await check('data: bad\n\n'.repeat(80) + ok + done);
  assert.equal(report.issueCount, 80);
  assert.equal(report.issues.length, 50);
});

test('untrusted strings never reach human or JSON reports', async () => {
  const marker = 'DO_NOT_EMIT_ME';
  const raw = 'data: ' + marker + '\n\n' + frame({ error: { message: marker } }) +
    frame({ id: marker, model: marker, choices: [{
      index: 1, finish_reason: marker,
      delta: { content: marker, tool_calls: [{ index: 2, id: marker,
        function: { name: marker, arguments: marker } }] },
    }], usage: { prompt_tokens: 7, detail: marker } }) + done;
  const result = await check(raw);
  assert.equal(result.choices[0].finish, 'other');
  assert.deepEqual(result.usage, { prompt_tokens: 7 });
  assert.ok(!JSON.stringify(result).includes(marker));
  for (const args of [[], ['--json', '-']]) {
    const out = cli(args, raw);
    assert.equal(out.status, 1);
    assert.ok(!(out.stdout + out.stderr).includes(marker));
  }
});

test('CLI exit codes and file / pipe parity', () => {
  const file = cli(['--json', 'samples/text.sse']);
  assert.equal(file.status, 0);
  assert.equal(file.stdout, cli(['--json'], sample('text')).stdout);
  assert.equal(JSON.parse(file.stdout).choices[0].textBytes, 14);
  const cut = cli(['samples/cut.sse']);
  assert.equal(cut.status, 1);
  assert.match(cut.stdout, /Line 3: truncated_event/);
  for (const args of [['missing-private-file'], ['--typo'], ['private-file-a', 'private-file-b']]) {
    const result = cli(args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(args[0]));
  }
});

test('I/O errors propagate to the library caller', async () => {
  async function* failed() { yield Buffer.from(ok); throw new Error('reader failed'); }
  await assert.rejects(inspect(failed()), /reader failed/);
  await assert.rejects(inspect(['string']), TypeError);
});

test('README transcripts remain reproducible with the checked-in captures', () => {
  const guide = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  for (const sampleName of ['tools', 'cut']) {
    const result = cli(['samples/' + sampleName + '.sse']);
    assert.ok(guide.includes('\x60\x60\x60text\n' + result.stdout + '\x60\x60\x60'));
  }
});

test('empty tool inputs and stream envelope variants keep a stable error vocabulary', async () => {
  const tools = [{ index: 0, function: { arguments: '' } },
    { index: 1, function: { arguments: { ignored: true } } }];
  const stream = frame({ choices: [{ index: 0, delta: { tool_calls: tools }, finish_reason: 'tool_calls' }] }) + done;
  const report = await check(stream);
  assert.deepEqual(codes(report), ['invalid_arguments_type', 'invalid_tool_arguments', 'invalid_tool_arguments']);
  assert.deepEqual(codes(await check('data\n\n' + ok + done)), ['invalid_json']);
});

test('the last recognized usage chunk wins without accumulating reported totals', async () => {
  const usage = total_tokens => frame({ choices: [], usage: { total_tokens, hidden: 'ignored' } });
  const report = await check(ok + usage(5) + usage(9) + done);
  assert.deepEqual(report.usage, { total_tokens: 9 });
  assert.equal(report.ok, true);
});
