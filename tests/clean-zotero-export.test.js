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
import {
  checkZoteroFile,
  findPrivateDetails,
  holdsLocalPath,
} from '../scripts/zotero-privacy.js';

const HOME_FILE = '/home/sample-person/Zotero/storage/AAAA/paper.pdf';
const PRIVATE_VALUE = /sample-person/;
const PLACE = /sample2020|the export settings/;
const COMMAND = /pnpm clean-zotero/;
const UNREADABLE = /Cannot read/;
const NOT_JSON = /not valid JSON/;
const NO_ITEMS = /no items/;
const ONLY_NOTES = /only notes/;
const NOT_WRITTEN = /Nothing written/;
const ONE_FEWER = /1 fewer items/;
const PASSED = /zotero-resources\.json: no private details/;
const FAILED = /holds details that must not be published/;
const UNPARSED = 'zotero-resources.json is missing or is not valid JSON';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const execute = promisify(execFile);
const TAGS = [{ tag: 'technique:example' }, { tag: 'type:tutorial' }];
const NOTE_ITEM = {
  itemType: 'note',
  citationKey: 'sample2020',
  note: 'by sample-person',
};

function cleanData() {
  return {
    config: {
      preferences: { baseAttachmentPath: '' },
      options: { exportNotes: false, keepUpdated: true },
    },
    items: [
      {
        itemType: 'journalArticle',
        citationKey: 'sample2020',
        url: 'https://example.org/home/sample/page',
        tags: [...TAGS],
        attachments: [
          { itemType: 'attachment', title: 'PDF', tags: [], note: '' },
        ],
        notes: [],
      },
    ],
  };
}

function privateData() {
  const data = cleanData();
  const [item] = data.items;
  data.config.preferences.baseAttachmentPath = '/srv/sample-person';
  data.config.options.exportDir = '/home/sample-person/export';
  data.config.options.exportPath = '/home/sample-person/export/file.json';
  item.tags.push({ tag: 'added-by-sample-person' });
  item.notes.push({ note: 'a sample note' });
  item.attachments[0].path = HOME_FILE;
  item.attachments[0].tags.push({ tag: 'added-by-sample-person' });
  data.items.push(
    { itemType: 'attachment', path: HOME_FILE, tags: [] },
    NOTE_ITEM,
    { itemType: 'annotation', annotationText: 'by sample-person' }
  );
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
    assert.deepEqual(result.removed, { paths: 5, tags: 2, notes: 3 });
    assert.equal(result.items, 2);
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
      (item) => Object.assign(item, { extra: '/media/sample-person/a.pdf' }),
      (item) =>
        Object.assign(item, { extra: '/run/media/sample-person/a.pdf' }),
      (item) => Object.assign(item, { extra: 'D:\\Users\\sample-person\\a' }),
      (item) => Object.assign(item, { extra: 'file:///srv/sample-person' }),
      (_, { config }) =>
        Object.assign(config.options, { exportDir: 'sample-person' }),
      (_, { config }) =>
        Object.assign(config.options, { exportPath: 'sample-person' }),
      (_, { config }) =>
        Object.assign(config.preferences, {
          baseAttachmentPath: 'sample-person',
        }),
      (item) => item.notes.push({ note: 'by sample-person' }),
      (item) =>
        Object.assign(item.attachments[0], { note: 'by sample-person' }),
      (_, { items }) => items.push(NOTE_ITEM),
      (_, { items }) =>
        items.push({
          itemType: 'annotation',
          citationKey: 'sample2020',
          annotationText: 'by sample-person',
        }),
    ];
    for (const add of cases) {
      const data = cleanData();
      add(data.items[0], data);
      // biome-ignore lint/nursery/noAwaitInLoop: the cases share one file
      await write(from, data);
      const { ok, message } = await checkZoteroFile(from);
      assert.equal(ok, false, add.toString());
      assert.match(message, PLACE);
      assert.match(message, COMMAND);
      assert.doesNotMatch(message, PRIVATE_VALUE, add.toString());
    }
    assert.deepEqual(findPrivateDetails({ items: [NOTE_ITEM] }), [
      { kind: 'note', where: 'sample2020' },
    ]);
  }));

test('a file that cannot be parsed fails the check without quoting it', () =>
  withDir(async ({ from }) => {
    const failed = { ok: false, message: UNPARSED };
    assert.deepEqual(await checkZoteroFile(from), failed);
    await fs.writeFile(from, '{"a": sample-person}');
    assert.deepEqual(await checkZoteroFile(from), failed);
  }));

test('validate runs the check when the public export is the file named', async () => {
  const { stdout } = await execute(
    process.execPath,
    ['scripts/validate-data.js', 'public/data/zotero-resources.json'],
    { cwd: ROOT }
  );
  assert.match(stdout, PASSED);
});

// The validator reads fixed paths beside itself, so it runs here from a copy
// with empty data, leaving the repository's own public files alone.
test('validate with no file named fails on a private detail', () =>
  withDir(async ({ dir }) => {
    for (const part of [
      'package.json',
      'schemas',
      'scripts/validate-data.js',
      'scripts/zotero-privacy.js',
    ]) {
      // biome-ignore lint/nursery/noAwaitInLoop: a handful of small copies
      await fs.cp(path.join(ROOT, part), path.join(dir, part), {
        recursive: true,
      });
    }
    await fs.symlink(
      path.join(ROOT, 'node_modules'),
      path.join(dir, 'node_modules')
    );
    const data = path.join(dir, 'public', 'data');
    await fs.mkdir(path.join(data, 'techniques'), { recursive: true });
    await fs.mkdir(path.join(dir, 'lib', 'data'), { recursive: true });
    await fs.writeFile(path.join(dir, 'lib/data/tag-definitions.ts'), '');
    for (const name of ['techniques', 'assurance-goals', 'tags']) {
      // biome-ignore lint/nursery/noAwaitInLoop: three small files
      await write(path.join(data, `${name}.json`), []);
    }
    const zotero = path.join(data, 'zotero-resources.json');
    const validate = () =>
      execute(process.execPath, ['scripts/validate-data.js'], { cwd: dir });

    await write(zotero, cleanData());
    assert.match((await validate()).stdout, PASSED);
    await write(zotero, privateData());
    await assert.rejects(validate(), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stdout, FAILED);
      assert.doesNotMatch(error.stdout + error.stderr, PRIVATE_VALUE);
      return true;
    });
  }));

test('web addresses and maths are not taken for local paths', () => {
  for (const text of [
    'https://example.org/home/sample/page',
    'See http://example.org/Users/a/b.',
    'https://example.org/view?dir=/home/sample/page',
    'www.example.org/home/sample/page',
    '$f:\\mathbb{R}^d \\to \\mathbb{R}$',
    'f:\\{0,1\\}',
    'Q:/A:',
  ]) {
    assert.equal(holdsLocalPath(text), false, text);
  }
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
    // Short enough that the parser's own message would quote all of it.
    const inputs = [
      ['{"a": sample-person}', NOT_JSON],
      ['{}', NO_ITEMS],
      ['{"items": []}', NO_ITEMS],
      [JSON.stringify({ items: [NOTE_ITEM] }), ONLY_NOTES],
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

test('a failed rename leaves no temporary file behind', () =>
  withDir(async ({ dir, from, to }) => {
    await write(from, cleanData());
    // A folder in the target's place cannot be renamed over.
    await fs.mkdir(to);
    await assert.rejects(cleanZoteroExport({ from, to }), {
      syscall: 'rename',
    });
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
    const withNote = cleanData();
    withNote.items.push(NOTE_ITEM);
    await write(from, withNote);
    const result = await cleanZoteroExport({ from, to });
    assert.match(summarise(result), ONE_FEWER);
    assert.equal(JSON.parse(await fs.readFile(to, 'utf8')).items.length, 1);
  }));
