#!/usr/bin/env node

/**
 * Writes the public copy of a Zotero export.
 *
 * Zotero (Better BibTeX, "BetterBibTeX JSON") exports to
 * tmp/zotero-resources.json, which git ignores. This script removes what must
 * not be published (see zotero-privacy.js) and writes
 * public/data/zotero-resources.json. Everything else is kept as it was.
 *
 * Usage:
 *   pnpm clean-zotero [--from <input>] [--to <output>]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  describeFindings,
  findPrivateDetails,
  removePrivateDetails,
} from './zotero-privacy.js';

const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
const DEFAULT_FROM = path.join(rootDir, 'tmp', 'zotero-resources.json');
const DEFAULT_TO = path.join(
  rootDir,
  'public',
  'data',
  'zotero-resources.json'
);

function shown(filePath) {
  const relative = path.relative(rootDir, filePath);
  return relative.startsWith('..') ? filePath : relative;
}

async function readExport(from) {
  let raw;
  try {
    raw = await fs.readFile(from, 'utf-8');
  } catch (error) {
    throw new Error(
      `Cannot read ${shown(from)} (${error.code}). Export the library from Zotero to tmp/zotero-resources.json, or name another file with --from.`
    );
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    // The parser's own message quotes the file, so it is not passed on.
    throw new Error(
      `${shown(from)} is not valid JSON. Zotero may still be writing it: export again, then rerun.`
    );
  }
  if (!Array.isArray(data?.items) || data.items.length === 0) {
    throw new Error(
      `${shown(from)} has no items. Check that the export is of the whole library with "Items" ticked, then export again.`
    );
  }
  return { raw, data };
}

async function countItems(filePath) {
  try {
    const { items } = JSON.parse(await fs.readFile(filePath, 'utf-8'));
    return Array.isArray(items) ? items.length : 0;
  } catch {
    return 0;
  }
}

// Written beside the target and renamed over it, so the target is never partial.
async function replaceFile(filePath, content) {
  const temporary = `${filePath}.${process.pid}.tmp`;
  try {
    await fs.writeFile(temporary, content);
    await fs.rename(temporary, filePath);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export async function cleanZoteroExport({
  from = DEFAULT_FROM,
  to = DEFAULT_TO,
} = {}) {
  const { raw, data } = await readExport(from);
  const removed = removePrivateDetails(data);
  if (data.items.length === 0) {
    throw new Error(
      `Nothing written: ${shown(from)} holds only notes and annotations. Check that the export is of the whole library with "Items" ticked, then export again.`
    );
  }
  const left = findPrivateDetails(data);
  if (left.length > 0) {
    throw new Error(
      `Nothing written: private details remain that this script does not remove.\n${describeFindings(left)}\nAnything still reported has to be corrected in Zotero (then export again and rerun), or in the rules in scripts/zotero-privacy.js if it is a false alarm.`
    );
  }
  const items = data.items.length;
  const previousItems = await countItems(to);
  // Better BibTeX writes two-space JSON; the input's final newline is kept.
  const ending = raw.endsWith('\n') ? '\n' : '';
  await replaceFile(to, `${JSON.stringify(data, null, 2)}${ending}`);
  return { to, items, previousItems, removed };
}

export function summarise({ to, items, previousItems, removed }) {
  const lines = [
    `Wrote ${items} items to ${shown(to)}; removed paths: ${removed.paths}, tags: ${removed.tags}, notes: ${removed.notes}.`,
  ];
  if (items < previousItems) {
    lines.push(
      `Note: that is ${previousItems - items} fewer items than the file it replaced (${previousItems}).`
    );
  }
  return lines.join('\n');
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== '--'),
    options: { from: { type: 'string' }, to: { type: 'string' } },
  });
  const result = await cleanZoteroExport({
    from: values.from && path.resolve(values.from),
    to: values.to && path.resolve(values.to),
  });
  // biome-ignore lint/suspicious/noConsole: CLI tool needs console output
  console.log(summarise(result));
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    // biome-ignore lint/suspicious/noConsole: CLI tool needs console output
    console.error(error.message);
    process.exitCode = 1;
  });
}
