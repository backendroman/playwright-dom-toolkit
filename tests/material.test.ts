import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DomToolkitError,
  assertNoUnfilledRequiredFields,
  detectDateFormat,
  fillDate,
  fillVerified,
  filterValidOptions,
  findDialOptions,
  formatDate,
  isPlaceholderOption,
  matchDialCode,
  matchOptions,
  parseIsoDate,
  parseKeywords,
  pickAutocomplete,
  pickMatSelect,
  readMatErrors,
  readMatSelectOptions,
  valuesMatch,
  type OptionInfo,
} from '../src/index.js';
import { launchTestBrowser } from './helpers/browser.js';

const opts = (texts: string[], disabled: string[] = []): OptionInfo[] =>
  texts.map((text) => ({ text, disabled: disabled.includes(text) }));

describe('pure option, normalization, and date helpers', () => {
  it('parses CSV keywords and matches options in strict/first modes', () => {
    expect(parseKeywords(' Pro , ,Enterprise ')).toEqual(['Pro', 'Enterprise']);
    expect(matchOptions(opts(['Starter Plan', 'Enterprise Plan']), 'nothing, ENTERPRISE')).toEqual({
      kind: 'chosen',
      index: 1,
      candidates: ['Enterprise Plan'],
    });
    expect(matchOptions(opts(['Admin', 'Member', 'Viewer']), 'Member', 'strict')).toMatchObject({
      kind: 'chosen',
      index: 1,
    });
    expect(
      matchOptions(opts(['Cloud Pro', 'Cloud Pro - Annual', 'Team Starter']), 'cloud'),
    ).toEqual({
      kind: 'ambiguous',
      candidates: ['Cloud Pro', 'Cloud Pro - Annual'],
    });
    expect(
      matchOptions(opts(['Cloud Pro', 'Cloud Pro - Annual', 'Team Starter']), 'Cloud Pro', 'strict'),
    ).toMatchObject({ kind: 'chosen', index: 0 });
    expect(
      matchOptions(opts(['Cloud Pro', 'Cloud Pro - Annual']), 'cloud', 'first'),
    ).toMatchObject({ kind: 'chosen', index: 0 });
    expect(matchOptions(opts(['Legacy (closed)'], ['Legacy (closed)']), 'closed').kind).toBe('none');
  });

  it('filters placeholders, disabled, and excluded options', () => {
    expect(isPlaceholderOption('')).toBe(true);
    expect(isPlaceholderOption('--Select--')).toBe(true);
    expect(isPlaceholderOption('Select your hub')).toBe(true);
    expect(isPlaceholderOption('Choose your plan')).toBe(true);
    expect(isPlaceholderOption('Amsterdam Hub')).toBe(false);

    const list = opts(
      ['', '--Select--', 'Select your hub', 'Amsterdam', 'Berlin', 'Closed Hub'],
      ['Closed Hub'],
    );
    expect(filterValidOptions(list).map((o) => o.text)).toEqual(['Amsterdam', 'Berlin']);
    expect(filterValidOptions(list, 'ber').map((o) => o.text)).toEqual(['Berlin']);
    expect(filterValidOptions(list, '', new Set(['Amsterdam'])).map((o) => o.text)).toEqual(['Berlin']);
  });

  it('finds dial codes from +974, 974, and "Qatar (+974)"', () => {
    const list = opts(['Bahrain (+973)', 'Qatar (+974)', 'Canada (+1)', 'United States (+1)', '+31']);
    expect(findDialOptions(list, '+974')).toEqual([1]);
    expect(findDialOptions(list, '974')).toEqual([1]);
    expect(findDialOptions(list, 'Qatar (+974)')).toEqual([1]);
    expect(findDialOptions(list, '+1')).toEqual([2, 3]);
    expect(findDialOptions(list, '31')).toEqual([4]);
    expect(findDialOptions(list, '97')).toEqual([]);
  });

  it('normalizes values and parses/formats strict ISO dates', () => {
    expect(valuesMatch(' ab12 ', 'ab12')).toBe(true);
    expect(valuesMatch('AB 123', 'ab123', 'upper')).toBe(true);
    expect(valuesMatch('5555 1234', '55551234', 'digits')).toBe(true);
    expect(valuesMatch('USER@X.COM', 'user@x.com', 'lower')).toBe(true);
    expect(valuesMatch('a-b', 'ab', (v) => v.replace(/-/g, ''))).toBe(true);

    expect(detectDateFormat('DD/MM/YYYY')?.pattern).toBe('DD/MM/YYYY');
    expect(detectDateFormat('Arrival YYYY-MM-DD')?.pattern).toBe('YYYY-MM-DD');
    expect(detectDateFormat('DD/DD/YYYY')).toBeNull();
    expect(detectDateFormat(null)).toBeNull();

    expect(parseIsoDate('2024-02-30')).toBeNull();
    expect(parseIsoDate('17/05/1990')).toBeNull();
    const parts = parseIsoDate('1990-05-07');
    expect(parts).toEqual({ year: 1990, month: 5, day: 7 });
    expect(
      formatDate(parts!, { order: ['MM', 'DD', 'YYYY'], separator: '/', pattern: 'MM/DD/YYYY' }),
    ).toBe('05/07/1990');
  });
});

const FIXTURE = path.resolve(import.meta.dirname, '..', 'fixtures', 'material-form.html');

describe('Angular Material form helpers (E2E against fixtures/material-form.html)', () => {
  let browser: Browser;
  let server: http.Server;
  let baseUrl = '';
  const contexts: BrowserContext[] = [];

  beforeAll(async () => {
    browser = await launchTestBrowser();
    const html = fs.readFileSync(FIXTURE, 'utf8');
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    for (const ctx of contexts.splice(0)) await ctx.close().catch(() => undefined);
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function openPage(): Promise<Page> {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    contexts.push(context);
    const page = await context.newPage();
    await page.goto(`${baseUrl}/form`);
    return page;
  }

  it('fills inputs with normalization, retries flaky inputs, and reads mat-error messages', async () => {
    const page = await openPage();

    const taxInput = page.locator('input[formcontrolname="taxId"]');
    await fillVerified(page, taxInput, 'eu98765', { normalize: 'upper', label: 'taxId' });
    expect(await taxInput.inputValue()).toBe('EU98765');

    const phoneInput = page.locator('input[formcontrolname="contactNumber"]');
    await fillVerified(page, phoneInput, '55551234', { normalize: 'digits', label: 'phone' });
    expect(await phoneInput.inputValue()).toBe('5555 1234');

    const warn = vi.fn();
    await fillVerified(page, page.locator('#flaky'), 'Recovered', {
      label: 'flaky',
      log: { warn },
    });
    expect(await page.locator('#flaky').inputValue()).toBe('Recovered');
    expect(warn).toHaveBeenCalled();

    await expect(
      fillVerified(page, page.locator('#broken'), 'too-long', { label: 'broken' }),
    ).rejects.toMatchObject({ name: 'DomToolkitError', code: 'VALIDATION' });

    const firstName = page.locator('input[formcontrolname="firstName"]');
    await firstName.focus();
    await firstName.blur();
    expect(await readMatErrors(page)).toContain('First name is required');
  });

  it('selects mat-select and native select options (strict, first, random, skipIfAlreadySelected)', async () => {
    const page = await openPage();

    const hub = await pickMatSelect(page, 'mat-select[formcontrolname="hubCode"]', 'Amsterdam', {
      label: 'hub',
    });
    expect(hub).toBe('EU West Hub - Amsterdam');

    // skipIfAlreadySelected skips opening the overlay when value already satisfies pattern
    const skipped = await pickMatSelect(page, 'mat-select[formcontrolname="hubCode"]', 'Amsterdam', {
      label: 'hub',
      skipIfAlreadySelected: true,
    });
    expect(skipped).toBe('EU West Hub - Amsterdam');

    const info = await readMatSelectOptions(page, '#with-disabled', { label: 'tiers' });
    expect(info.found).toBe(true);
    expect(info.disabled).toBe(false);
    expect(info.validOptions).toEqual(['Standard Tier']);

    await expect(
      pickMatSelect(page, '#ambiguous', 'cloud', { matchMode: 'strict', label: 'ambiguous' }),
    ).rejects.toMatchObject({ name: 'DomToolkitError', code: 'AMBIGUOUS' });

    const pickedFirst = await pickMatSelect(page, '#ambiguous', 'cloud', {
      matchMode: 'first',
      label: 'ambiguous',
    });
    expect(pickedFirst).toBe('Cloud Pro');

    const randomBilling = await pickMatSelect(page, 'mat-select[formcontrolname="billingCycle"]', '', {
      matchMode: 'random',
      excludeTexts: new Set(['Monthly Billing']),
      label: 'billing',
    });
    expect(randomBilling).toBe('Annual Billing (Save 20%)');

    const nativePicked = await pickMatSelect(page, '#native-select', 'Engineering', { label: 'dept' });
    expect(nativePicked).toBe('Engineering');
  });

  it('handles searchable mat-select autocomplete, matAutocomplete inputs, and dial codes', async () => {
    const page = await openPage();

    const country = await pickAutocomplete(page, 'mat-select[formcontrolname="country"]', 'Germany', {
      label: 'country',
    });
    expect(country).toBe('Germany');

    const auto = await pickAutocomplete(page, '#auto-input', 'New Zealand', { label: 'auto' });
    expect(auto).toBe('New Zealand');
    expect(await page.locator('#auto-input').inputValue()).toBe('New Zealand');

    const dial = await matchDialCode(page, 'mat-select[formcontrolname="dialCode"]', '+974', {
      label: 'dialCode',
    });
    expect(dial).toBe('Qatar (+974)');
  });

  it('fills readonly datepickers via calendar drill-down and editable date inputs with model verification', async () => {
    const page = await openPage();

    await fillDate(page, 'Start Date', '1995-07-14', { label: 'startDate' });
    expect(await page.locator('input[formcontrolname="startDate"]').inputValue()).toBe('14/07/1995');

    await fillDate(page, 'input[formcontrolname="contractExpiry"]', '2030-09-21', {
      label: 'contractExpiry',
    });
    expect(await page.locator('input[formcontrolname="contractExpiry"]').inputValue()).toBe('21/09/2030');

    await fillDate(page, '#us-date', '2026-11-30');
    expect(await page.locator('#us-date').inputValue()).toBe('11/30/2026');

    await expect(
      fillDate(page, '#bounded-date', '2020-05-01', { label: 'bounded' }),
    ).rejects.toBeInstanceOf(DomToolkitError);
  });

  it('reports unfilled visible required fields while ignoring hidden conditional ones', async () => {
    const page = await openPage();

    await expect(assertNoUnfilledRequiredFields(page, { scope: '#member' })).rejects.toMatchObject({
      name: 'DomToolkitError',
      code: 'VALIDATION',
    });

    await fillVerified(page, page.locator('input[formcontrolname="firstName"]'), 'Alice');
    await fillVerified(page, page.locator('input[formcontrolname="lastName"]'), 'Smith');
    await pickMatSelect(page, 'mat-select[formcontrolname="role"]', 'Admin');
    await fillDate(page, 'Start Date', '2026-01-15');
    await pickAutocomplete(page, 'mat-select[formcontrolname="country"]', 'Netherlands');
    await fillVerified(page, page.locator('input[formcontrolname="taxId"]'), 'NL12345', {
      normalize: 'upper',
    });
    await fillDate(page, 'input[formcontrolname="contractExpiry"]', '2029-12-31');
    await matchDialCode(page, 'mat-select[formcontrolname="dialCode"]', '+31');
    await fillVerified(page, page.locator('input[formcontrolname="contactNumber"]'), '61234567', {
      normalize: 'digits',
    });
    await fillVerified(page, page.locator('input[formcontrolname="email"]'), 'alice@acme.example');

    // Hidden `billingContact` must be ignored
    await expect(assertNoUnfilledRequiredFields(page, { scope: '#member' })).resolves.toBeUndefined();
  });
});
