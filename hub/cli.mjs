#!/usr/bin/env node
// Innventure EPOS site hub: command line.
//   node cli.mjs enrol <CODE> [--dir <folder>]
//   node cli.mjs [--dir <folder>] [--log]
import { configure, enrol, run } from './hub.mjs';

const args = process.argv.slice(2);
const positional = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--dir');
try {
  configure(args);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
if (positional[0] === 'enrol' && positional[1]) await enrol(positional[1].toUpperCase());
else if (positional.length === 0) await run();
else { console.error('Usage: node cli.mjs [enrol <CODE>] [--dir <folder>] [--log]'); process.exit(1); }
