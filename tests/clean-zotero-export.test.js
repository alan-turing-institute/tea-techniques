import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  cleanZoteroExport,
  summarise,
} from '../scripts/clean-zotero-export.js';
import { checkZoteroFile, holdsLocalPath } from '../scripts/zotero-privacy.js';

const HOME_FILE = '/home/sample-person/Zotero/storage/AAAA/paper.pdf';
const PRIVATE_VALUE = /sample-person/;
const CITATION_KEY = /sample2020/;
const COMMAND = /pnpm clean-zotero/;
const UNREADABLE = /Cannot read/;
const NOT_JSON = /not valid JSON/;
const NO_ITEMS = /no items/;
const NOT_WRITTEN = /Nothing written/;
const ONE_FEWER = /1 fewer items/;
const PASSED = /zotero-resources\.json: no private details/;
const execute = promisify(execFile);
const TAGS = [{ tag: 'technique:example' }, { tag: 'type:tutorial' }];

function cleanData() {
  return {
    config: { options: { exportNotes: false, keepUpdated: true } },
    items: [
      {
        itemType: 'journalArticle',
        citationKey: 'sample2020',
        url: 'https://example.org/home/sample/page',
        tags: [...TAGS],
        attachments: [{ itemType: 'attachment', title: 'PDF', tags: [] }],
        notes: [],
      },
    ],
  };
}

function privateData() {
  const data = cleanData();
  const [item] = data.items;
  data.config.options.exportDir = '/home/sample-person/export';
  data.config.options.exportPath = '/home/sample-person/export/file.json';
  item.tags.push({ tag: 'added-by-sample-person' });
  item.notes.push({ note: 'a sample note' });
  item.attachments[0].path = HOME_FILE;
  item.attachments[0].tags.push({ tag: 'added-by-sample-person' });
  data.items.push({ itemType: 'attachment', path: HOME_FILE, tags: [] });
  return data;
}

async function withDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zotero-test-'));
  try {
    const from = path.join(dir, 'export.json');
    const to = path.join(dir, 'public.json');
    await run({ dir, from, to });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const write = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2));

test('cleaning removes each private detail and keeps everything else in place', () =>
  withDir(async ({ from, to }) => {
    await write(from, privateData());
    const result = await cleanZoteroExport({ from, to });
    assert.deepEqual(result.removed, { paths: 4, tags: 2, notes: 1 });
    const expected = cleanData();
    expected.items.push({ itemType: 'attachment', tags: [] });
    assert.equal(
      await fs.readFile(to, 'utf8'),
      JSON.stringify(expected, null, 2)
    );
    assert.equal((await checkZoteroFile(to)).ok, true);
  }));

test('each private detail on its own fails the check without being printed', () =>
  withDir(async ({ from }) => {
    const cases = [
      (item) => item.tags.push({ tag: 'added-by-sample-person' }),
      (item) => item.attachments[0].tags.push('added-by-sample-person'),
      (item) => Object.assign(item.attachments[0], { path: 'sample-person' }),
      (item) => Object.assign(item, { extra: `see ${HOME_FILE}` }),
      (item) => Object.assign(item, { extra: '/Users/sample-person/a.pdf' }),
      (item) => Object.assign(item, { extra: 'D:\\sample-person\\a.pdf' }),
      (item) => Object.assign(item, { extra: 'file:///srv/sample-person' }),
      (item) => Object.assign(item, { exportDir: 'sample-person' }),
      (item) => Object.assign(item, { exportPath: 'sample-person' }),
      (item) => item.notes.push({ note: 'by sample-person' }),
    ];
    for (const add of cases) {
      const data = cleanData();
      add(data.items[0]);
      // biome-ignore lint/nursery/noAwaitInLoop: the cases share one file
      await write(from, data);
      const { ok, message } = await checkZoteroFile(from);
      assert.equal(ok, false, add.toString());
      assert.match(message, CITATION_KEY);
      assert.match(message, COMMAND);
      assert.doesNotMatch(message, PRIVATE_VALUE, add.toString());
    }
  }));

test('validate runs the check when the public export is the file named', async () => {
  const { stdout } = await execute(
    process.execPath,
    ['scripts/validate-data.js', 'public/data/zotero-resources.json'],
    { cwd: fileURLToPath(new URL('..', import.meta.url)) }
  );
  assert.match(stdout, PASSED);
});

test('web addresses containing /home/ are not local paths', () => {
  assert.equal(holdsLocalPath('https://example.org/home/sample/page'), false);
  assert.equal(holdsLocalPath('See http://example.org/Users/a/b.'), false);
  assert.equal(holdsLocalPath('www.example.org/home/sample/page'), false);
  assert.equal(holdsLocalPath(`https://example.org/ and ${HOME_FILE}`), true);
});

test('a second run changes nothing and the final newline is kept', () =>
  withDir(async ({ from, to }) => {
    await fs.writeFile(from, `${JSON.stringify(privateData(), null, 2)}\n`);
    await cleanZoteroExport({ from, to });
    const first = await fs.readFile(to, 'utf8');
    assert.ok(first.endsWith('}\n'));
    await cleanZoteroExport({ from: to, to });
    assert.equal(await fs.readFile(to, 'utf8'), first);
  }));

test('a bad input is refused and leaves the public file untouched', () =>
  withDir(async ({ dir, from, to }) => {
    await fs.writeFile(to, 'as before');
    await assert.rejects(cleanZoteroExport({ from, to }), UNREADABLE);
    const stillPrivate = cleanData();
    stillPrivate.items[0].abstractNote = HOME_FILE;
    const inputs = [
      [`{"a": ${HOME_FILE}`, NOT_JSON],
      ['{}', NO_ITEMS],
      ['{"items": []}', NO_ITEMS],
      [JSON.stringify(stillPrivate), NOT_WRITTEN],
    ];
    for (const [content, expected] of inputs) {
      // biome-ignore lint/nursery/noAwaitInLoop: the cases share one file
      await fs.writeFile(from, content);
      await assert.rejects(cleanZoteroExport({ from, to }), (error) => {
        assert.match(error.message, expected);
        assert.doesNotMatch(error.message, PRIVATE_VALUE);
        return true;
      });
    }
    assert.equal(await fs.readFile(to, 'utf8'), 'as before');
    assert.deepEqual((await fs.readdir(dir)).sort(), [
      'export.json',
      'public.json',
    ]);
  }));

test('a drop in the number of items is reported but not refused', () =>
  withDir(async ({ from, to }) => {
    const larger = cleanData();
    larger.items.push(larger.items[0]);
    await write(to, larger);
    await write(from, cleanData());
    const result = await cleanZoteroExport({ from, to });
    assert.match(summarise(result), ONE_FEWER);
    assert.equal(JSON.parse(await fs.readFile(to, 'utf8')).items.length, 1);
  }));
