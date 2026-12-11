// Import and export of solve data (pure: no DOM, no storage, no network).
//
//   Export all  -> JSON backup of every live solve: { format: 'cubetimer-export', ... }
//   Export CSV  -> one event's solves for spreadsheets (RFC 4180, formula-safe)
//   Import      -> our JSON export, or a single shard file copied from the sync repository
//
// The sync token is never part of any of this: it lives apart from solves and settings.

import {
  FILE_FORMAT,
  FILE_VERSION,
  NewerFormatError,
  canonicalSolve,
  isTombstone,
  mergeSolves,
  parseShard,
  sortSolves,
  validateSolve,
} from './sync/merge.js';
import { formatSolve } from './util/format.js';
import { getEvent, isEventId } from './events.js';
import { APP_NAME, APP_VERSION } from './config.js';

export const EXPORT_FORMAT = 'cubetimer-export';
export const EXPORT_VERSION = 1;

const FILE_PREFIX = 'cube-timer';
const CSV_HEADER = Object.freeze(['No', 'Result', 'Time (ms)', 'Penalty', 'Session', 'Date', 'Scramble', 'Comment']);

const MSG_EMPTY = 'This file is empty.';
const MSG_NOT_JSON = `This file can't be read: it isn't a JSON file. Choose a .json file made with "Export all times" in ${APP_NAME}.`;
const MSG_NOT_OURS = `This file isn't a ${APP_NAME} export. Choose a .json file made with "Export all times".`;
const MSG_NEWER = `This file was made by a newer version of ${APP_NAME}. Update the timer (tap Update when it offers a new version, or close it completely and open it again), then import the file again.`;
const MSG_NO_SOLVES = 'This file is damaged: its list of solves is missing.';
const MSG_UNKNOWN_EVENT = "This solves file is for an event this timer doesn't know, so it can't be imported.";

// ---- JSON export ------------------------------------------------------------------

/**
 * JSON text of a full backup: every live solve (tombstones are left out) in canonical form,
 * sorted oldest first.
 * @param {object[]} solves solve records, e.g. from store.exportAll()
 * @param {{ exportedAt?: Date|number|string, appVersion?: string }} [meta]
 *        exportedAt defaults to now; it is written as an ISO 8601 UTC string
 * @returns {string}
 */
export function buildExportJson(solves, { exportedAt = new Date(), appVersion = APP_VERSION } = {}) {
  const live = sortSolves(solves.filter((s) => !isTombstone(s))).map(canonicalSolve);
  const header = {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    app: APP_NAME,
    appVersion,
    exportedAt: toIsoString(exportedAt),
  };
  // Header fields are indented, but each solve stays on one line: still easy to read, and
  // a fraction of the size of indenting every field of tens of thousands of solves.
  const head = JSON.stringify(header, null, 2).slice(0, -2); // drop the closing "\n}"
  const lines = live.map((s) => `    ${JSON.stringify(s)}`).join(',\n');
  const list = live.length ? `[\n${lines}\n  ]` : '[]';
  return `${head},\n  "solves": ${list}\n}\n`;
}

function toIsoString(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError(`Invalid export date: ${value}`);
  return date.toISOString();
}

// ---- JSON import ------------------------------------------------------------------

/**
 * Read an import file: our JSON export (format 'cubetimer-export') or one shard file
 * from the sync repository (format 'cubetimer-solves', e.g. solves/333/2026-12.json).
 * Each record is checked with validateSolve(); invalid records are skipped and counted.
 * Duplicate ids inside the file are resolved with the merge rule.
 * @param {string} text file contents
 * @returns {{ solves: object[], skipped: number }}
 * @throws {Error} with a plain-language message when the file cannot be imported
 */
export function parseImportJson(text) {
  if (typeof text !== 'string' || text.trim() === '') throw new Error(MSG_EMPTY);
  // Some editors save JSON with a byte order mark, which JSON.parse rejects.
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let data;
  try {
    data = JSON.parse(clean);
  } catch (err) {
    throw new Error(MSG_NOT_JSON, { cause: err });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(MSG_NOT_OURS);
  if (data.format === EXPORT_FORMAT) return readExport(data);
  if (data.format === FILE_FORMAT) return readShardFile(data, clean);
  throw new Error(MSG_NOT_OURS);
}

function readExport(data) {
  if (Number.isInteger(data.version) && data.version > EXPORT_VERSION) throw new Error(MSG_NEWER);
  if (!Array.isArray(data.solves)) throw new Error(MSG_NO_SOLVES);
  const valid = [];
  let skipped = 0;
  for (const solve of data.solves) {
    if (validateSolve(solve)) valid.push(solve);
    else skipped++;
  }
  return { solves: mergeSolves(valid, []), skipped };
}

function readShardFile(data, text) {
  if (Number.isInteger(data.version) && data.version > FILE_VERSION) throw new Error(MSG_NEWER);
  if (!Array.isArray(data.solves)) throw new Error(MSG_NO_SOLVES);
  if (!isEventId(data.event)) throw new Error(MSG_UNKNOWN_EVENT);
  try {
    const { solves, dropped } = parseShard(text);
    return { solves, skipped: dropped };
  } catch (err) {
    if (err instanceof NewerFormatError) throw new Error(MSG_NEWER, { cause: err });
    throw new Error(MSG_NOT_OURS, { cause: err });
  }
}

// ---- CSV export -------------------------------------------------------------------

/**
 * CSV text of one event's solves, oldest first (RFC 4180: CRLF line endings, fields with
 * commas, quotes or line breaks quoted). Columns:
 *   No, Result, Time (ms), Penalty, Session, Date, Scramble, Comment
 * Fewest Moves names the third column "Moves"; Multi-Blind adds Solved, Attempted.
 * Free-text cells that a spreadsheet could run as a formula (starting with = + - @, tab or
 * CR) get a leading single quote.
 * @param {object[]} solves live solves of one event
 * @param {object|string} ev event metadata from js/events.js, or an event id
 * @param {{ decimals?: number }} [opts] decimals for the Result column (2 or 3)
 * @returns {string}
 */
export function buildCsv(solves, ev, { decimals = 2 } = {}) {
  const event = typeof ev === 'string' ? getEvent(ev) : ev;
  const mbld = event.kind === 'mbld';
  const header = [...CSV_HEADER];
  if (event.kind === 'fmc') header[2] = 'Moves';
  if (mbld) header.push('Solved', 'Attempted');
  const rows = [header];
  sortSolves(solves.filter((s) => !isTombstone(s))).forEach((solve, i) => {
    const row = [
      String(i + 1),
      textCell(formatSolve(solve, event, decimals)),
      String(solve.t),
      penaltyText(solve.p),
      String(solve.s),
      new Date(solve.d).toISOString(),
      textCell(solve.sc ?? ''),
      textCell(solve.c ?? ''),
    ];
    if (mbld) row.push(String(solve.mb?.[0] ?? ''), String(solve.mb?.[1] ?? ''));
    rows.push(row);
  });
  return `${rows.map((row) => row.map(csvField).join(',')).join('\r\n')}\r\n`;
}

/** "" for no penalty, "+2" (or "+4", ... for several), "DNF". */
function penaltyText(p) {
  if (p === -1) return 'DNF';
  return p > 0 ? `+${p / 1000}` : '';
}

/** Neutralize text a spreadsheet would otherwise evaluate (CSV/formula injection). */
function textCell(value) {
  const text = String(value);
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

function csvField(value) {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

// ---- file names -------------------------------------------------------------------

/**
 * Download file name using the local calendar date, e.g. "cube-timer-2026-12-01.json"
 * or, with an event id, "cube-timer-333-2026-12-01.csv".
 * @param {'json'|'csv'} kind file type (extension)
 * @param {string|null} [eventId] event id to include, or null
 * @param {Date|number} [date] defaults to now
 * @returns {string}
 */
export function exportFileName(kind, eventId = null, date = new Date()) {
  if (kind !== 'json' && kind !== 'csv') throw new TypeError(`Unknown export file kind: ${kind}`);
  const d = date instanceof Date ? date : new Date(date);
  const day = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const event = eventId ? String(eventId).toLowerCase().replace(/[^0-9a-z]+/g, '') : '';
  return `${FILE_PREFIX}${event ? `-${event}` : ''}-${day}.${kind}`;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}
