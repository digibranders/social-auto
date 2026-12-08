import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EMPTY_USAGE, hourKey, dayKey, parseUsageFile, takeHttp, takeRows, DEFAULT_SHEETS_DAILY_CAP, sheetsDailyCap, HTTP_HOURLY_CAP } from './whatsapp-connector-usage.ts';

const T = Date.parse('2026-12-04T10:15:00Z');

test('web requests are counted per hour and stop at the hourly limit', () => {
  let file = EMPTY_USAGE;
  for (let i = 0; i < HTTP_HOURLY_CAP; i++) {
    const taken = takeHttp(file, T);
    assert.equal(taken.allowed, true);
    file = taken.file;
  }
  assert.equal(takeHttp(file, T).allowed, false, 'the 301st request in the hour is refused');
  assert.equal(takeHttp(file, T).file, file, 'a refused one is not counted');
  assert.equal(takeHttp(file, T + 3_600_000).allowed, true, 'the next hour starts again');
  assert.equal(hourKey(T), '2026-12-04T10');
});

test('sheet rows are counted per day against the cap', () => {
  const first = takeRows(EMPTY_USAGE, 5, T, 10);
  assert.equal(first.allowed, true);
  assert.equal(takeRows(first.file, 6, T, 10).allowed, false, 'five plus six is more than ten');
  assert.equal(takeRows(first.file, 5, T, 10).allowed, true);
  assert.equal(takeRows(first.file, 6, T + 86_400_000, 10).allowed, true, 'the next day starts again');
});

test('the usage file is read strictly and the cap comes from the environment', () => {
  assert.deepEqual(parseUsageFile({}), EMPTY_USAGE);
  assert.deepEqual(parseUsageFile({ http: { hour: 'x', count: -4 }, rows: { day: dayKey(T), count: 'many' } }), EMPTY_USAGE);
  assert.throws(() => parseUsageFile(7), /object/);
  assert.equal(sheetsDailyCap({}), DEFAULT_SHEETS_DAILY_CAP);
  assert.equal(sheetsDailyCap({ WHATSAPP_SHEETS_DAILY_CAP: '50' }), 50);
  assert.equal(sheetsDailyCap({ WHATSAPP_SHEETS_DAILY_CAP: 'zero' }), DEFAULT_SHEETS_DAILY_CAP);
  assert.equal(sheetsDailyCap({ WHATSAPP_SHEETS_DAILY_CAP: '-3' }), DEFAULT_SHEETS_DAILY_CAP);
});
