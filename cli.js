#!/usr/bin/env node
import { createReadStream } from 'node:fs';
import { inspect } from './index.js';

const help = 'Usage: llm-stream-inspector [--json] [FILE|-]';
function format(report) {
  const lines = [
    [report.ok ? 'PASS' : 'FAIL', report.dataEvents + ' events',
      report.done ? '[DONE] seen' : '[DONE] not seen', report.issueCount + ' issues'].join(' | '),
  ];
  for (const c of report.choices) {
    lines.push('Choice ' + c.index + ': ' + c.textBytes + ' text bytes, finish=' + (c.finish ?? 'missing'));
    for (const t of c.tools) {
      lines.push('  Tool ' + t.index + ': ' + t.fragments + ' fragments, ' +
        t.argumentBytes + ' argument bytes, JSON ' + (t.validJson ? 'valid' : 'invalid'));
    }
  }
  if (report.usage) lines.push('Usage: ' + JSON.stringify(report.usage));
  for (const i of report.issues) lines.push((i.line ? 'Line ' + i.line + ': ' : '') + i.code);
  return lines.join('\n');
}

async function main(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(help);
    return 0;
  }
  const json = args.includes('--json');
  const files = args.filter(a => a !== '--json');
  const file = files[0] ?? '-';
  if (files.length > 1 || (file !== '-' && file.startsWith('-')) ||
      (file === '-' && process.stdin.isTTY)) {
    console.error(help);
    return 2;
  }
  try {
    const report = await inspect(file === '-' ? process.stdin : createReadStream(file));
    console.log(json ? JSON.stringify(report) : format(report));
    return report.ok ? 0 : 1;
  } catch {
    console.error('Unable to read capture.');
    return 2;
  }
}

process.stdout.on('error', () => process.exit(2));
process.exitCode = await main(process.argv.slice(2));
