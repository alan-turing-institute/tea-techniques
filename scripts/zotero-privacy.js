/**
 * What must not be published from a Zotero export, shared by the cleaning
 * script (clean-zotero-export.js) and by `pnpm validate`:
 *
 *   - tags starting `added-by-`, which record who added a source;
 *   - `path` keys;
 *   - any text holding a home or removable-media folder (under /home, /Users,
 *     /media or /run/media), a Windows `Users` folder or a file:// address;
 *   - the export's own `exportDir`, `exportPath` and `baseAttachmentPath`;
 *   - notes: the content of `notes` lists and `note` keys, and items that are
 *     themselves a note or an annotation.
 *
 * Nothing here returns or prints a private value: findings carry only their
 * kind and the citation key of the item that holds them.
 */

import fs from 'node:fs/promises';

const PRIVATE_TAG = /^added-by-/i;
const EXPORT_LOCATION_KEYS = new Set(['exportDir', 'exportPath']);
// Zotero's base folder for linked files; an empty string when unset.
const BASE_FOLDER_KEY = 'baseAttachmentPath';
const NOTE_ITEM_TYPES = new Set(['note', 'annotation']);
// Web addresses are removed from a string before it is searched, so that a
// page under /home/ on a website is not mistaken for a home folder.
const WEB_ADDRESS = /\bhttps?:\/\/[^\s"'<>]+/gi;
const LOCAL_PATHS = [
  // Home and removable-media folders on Linux and macOS. A preceding word
  // character or dot means the text is part of a longer address, such as a
  // domain without a scheme.
  /(?<![\w.-])\/(?:home|Users|media|run\/media)\/[^/\s]/,
  // Windows user folders. Any drive letter and colon would also match maths.
  /(?<![A-Za-z0-9_])[A-Za-z]:[\\/]+Users[\\/]/i,
  /(?<![A-Za-z])file:\/\//i,
];
const KINDS = {
  tag: 'added-by- tag(s)',
  path: 'local path(s)',
  export: 'export location setting(s)',
  note: 'note(s)',
};
const EXAMPLES_SHOWN = 5;

export function holdsLocalPath(text) {
  const rest = text.replace(WEB_ADDRESS, ' ');
  return LOCAL_PATHS.some((pattern) => pattern.test(rest));
}

function isPrivateTag(entry) {
  const name = typeof entry === 'string' ? entry : entry?.tag;
  return typeof name === 'string' && PRIVATE_TAG.test(name);
}

function isNoteItem(item) {
  return NOTE_ITEM_TYPES.has(item?.itemType);
}

function hasContent(value) {
  if (value && typeof value === 'object') {
    return Object.keys(value).length > 0;
  }
  return Boolean(value);
}

/** The kind of detail a key is by itself, whatever text its value holds. */
function privateKeyKind(key, value) {
  if (key === 'path') {
    return 'path';
  }
  if (EXPORT_LOCATION_KEYS.has(key)) {
    return 'export';
  }
  if (key === BASE_FOLDER_KEY && hasContent(value)) {
    return 'export';
  }
  return key === 'note' && hasContent(value) ? 'note' : null;
}

function scanEntry(key, value, where, found) {
  if (holdsLocalPath(key)) {
    found.push({ kind: 'path', where });
  }
  const kind = privateKeyKind(key, value);
  if (kind) {
    found.push({ kind, where });
  } else if (key === 'notes' && Array.isArray(value)) {
    found.push(...value.map(() => ({ kind: 'note', where })));
  } else if (key === 'tags' && Array.isArray(value)) {
    for (const entry of value) {
      if (isPrivateTag(entry)) {
        found.push({ kind: 'tag', where });
      } else {
        scan(entry, where, found);
      }
    }
  } else {
    scan(value, where, found);
  }
}

function scan(value, where, found) {
  if (typeof value === 'string') {
    if (holdsLocalPath(value)) {
      found.push({ kind: 'path', where });
    }
  } else if (Array.isArray(value)) {
    for (const element of value) {
      scan(element, where, found);
    }
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      scanEntry(key, child, where, found);
    }
  }
}

/** Every private detail anywhere in a parsed export. */
export function findPrivateDetails(data) {
  const found = [];
  const { items, ...rest } = data ?? {};
  scan(rest, 'the export settings', found);
  if (Array.isArray(items)) {
    for (const [index, item] of items.entries()) {
      const where = item?.citationKey || `item ${index + 1} (no citation key)`;
      if (isNoteItem(item)) {
        // Reported once for its type, so its own `note` is not counted again.
        const { note: _note, ...others } = item;
        found.push({ kind: 'note', where });
        scan(others, where, found);
      } else {
        scan(item, where, found);
      }
    }
  } else {
    scan(items, 'the item list', found);
  }
  return found;
}

/** Counts by kind, with a few of the places, and no private values. */
export function describeFindings(found) {
  return Object.entries(KINDS)
    .map(([kind, label]) => {
      const places = found.filter((f) => f.kind === kind).map((f) => f.where);
      if (places.length === 0) {
        return null;
      }
      const distinct = [...new Set(places)];
      const more = distinct.length > EXAMPLES_SHOWN ? ', …' : '';
      return `  ${places.length} ${label}, in: ${distinct.slice(0, EXAMPLES_SHOWN).join(', ')}${more}`;
    })
    .filter(Boolean)
    .join('\n');
}

function cleanRecord(record, isAttachment, removed) {
  if (Array.isArray(record.tags)) {
    const kept = record.tags.filter((entry) => !isPrivateTag(entry));
    removed.tags += record.tags.length - kept.length;
    record.tags = kept;
  }
  if (Array.isArray(record.notes)) {
    removed.notes += record.notes.length;
    record.notes = [];
  }
  if (isAttachment && 'path' in record) {
    Reflect.deleteProperty(record, 'path');
    removed.paths += 1;
  }
}

/**
 * Removes the private details that have a known place in an export, changing
 * `data` itself, and returns how many of each were removed. Anything private
 * elsewhere stays, for findPrivateDetails to report.
 */
export function removePrivateDetails(data) {
  const removed = { paths: 0, tags: 0, notes: 0 };
  const kept = data.items.filter((item) => !isNoteItem(item));
  removed.notes += data.items.length - kept.length;
  data.items = kept;
  for (const item of data.items) {
    cleanRecord(item, item.itemType === 'attachment', removed);
    for (const attachment of item.attachments ?? []) {
      cleanRecord(attachment, true, removed);
    }
  }
  const options = data.config?.options;
  for (const key of EXPORT_LOCATION_KEYS) {
    if (options && key in options) {
      Reflect.deleteProperty(options, key);
      removed.paths += 1;
    }
  }
  const preferences = data.config?.preferences;
  if (hasContent(preferences?.[BASE_FOLDER_KEY])) {
    preferences[BASE_FOLDER_KEY] = '';
    removed.paths += 1;
  }
  return removed;
}

/** The check run by `pnpm validate` on the public export. */
export async function checkZoteroFile(filePath) {
  let data;
  try {
    data = JSON.parse(await fs.readFile(filePath, 'utf-8'));
  } catch {
    // The parser's own message quotes the file, so it is not passed on.
    return {
      ok: false,
      message: 'zotero-resources.json is missing or is not valid JSON',
    };
  }
  const found = findPrivateDetails(data);
  if (found.length === 0) {
    return {
      ok: true,
      message: 'zotero-resources.json: no private details',
    };
  }
  return {
    ok: false,
    message: [
      'zotero-resources.json holds details that must not be published:',
      describeFindings(found),
      'Run `pnpm clean-zotero` to write a clean copy of the Zotero export (add',
      '`--from public/data/zotero-resources.json` to clean this file as it is).',
      'Anything still reported after that has to be corrected in Zotero, or in',
      'the rules in `scripts/zotero-privacy.js` if it is a false alarm.',
    ].join('\n'),
  };
}
