/**
 * ui.e2e.js — drives the real web client in headless Chrome (two phones) against a real server.
 * Run: npm run test:ui   (needs Google Chrome/Chromium installed; set CHROME_PATH otherwise)
 *
 * Scenario: register two users (one on JSON-WS, one on LMP) → direct chat both ways →
 * phone B goes offline, A sends 3 messages → B comes back and shows them without a reload →
 * A switches protocol mid-conversation → encrypted chat (server stores ciphertext only) →
 * group chat with sender names.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { startTestServer } from '../helpers/testServer.js';

const CHROME =
  process.env.CHROME_PATH ||
  [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find((p) => fs.existsSync(p));
const SHOTS = process.env.SHOTS_DIR || null;

let ts;
let browser;
let A;
let B;

async function phone(name) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  page.on('pageerror', (e) => console.error(`[${name}] page error:`, e.message));
  page.on('console', (m) => m.type() === 'error' && console.error(`[${name}]`, m.text()));
  await page.goto(`http://127.0.0.1:${ts.ports.http}/`);
  return page;
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

const status = (page) => page.evaluate(() => window.__chat.conn.status);
const waitReady = (page) =>
  page.waitForFunction(() => window.__chat.conn.status === 'ready', { timeout: 10000 });
const bubbles = (page) =>
  page.$$eval('#messages .msg .text', (els) => els.map((e) => e.textContent));

async function register(page, username) {
  await page.waitForFunction(() => window.__chat.conn.isOpen, { timeout: 10000 });
  await page.type('#login-user', username);
  await page.type('#login-pass', 'pass1234');
  await page.click('button[data-mode="register"]');
  await waitReady(page);
}

async function send(page, text) {
  await page.type('#composer-input', text);
  await page.click('#btn-send');
}

before(async () => {
  assert.ok(CHROME, 'Chrome not found — set CHROME_PATH');
  ts = await startTestServer();
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox'],
  });
  A = await phone('A');
  B = await phone('B');
});

after(async () => {
  await browser?.close();
  await ts?.stop();
});

test('register on two phones (JSON-WS and LMP) and chat both ways', async () => {
  await B.click('#login-proto [data-proto="lmp"]');
  await B.waitForFunction(() => window.__chat.conn.protocol === 'lmp' && window.__chat.conn.isOpen);
  await register(A, 'alice_ui');
  await register(B, 'bob_ui');
  assert.equal(await A.$eval('#proto-badge', (e) => e.textContent), 'JSON-WS');
  assert.equal(await B.$eval('#proto-badge', (e) => e.textContent), 'LMP');

  await A.click('#fab-new');
  await A.waitForSelector('#new-users [data-uid]');
  await A.evaluate(() => document.querySelector('#new-users [data-uid]').click());
  await A.waitForSelector('#composer:not([hidden])');
  await send(A, 'hello bob 👋');
  await A.waitForFunction(() =>
    document.querySelector('#messages .msg.mine .tick')?.textContent.includes('✓'),
  );

  await B.waitForSelector('#conv-list .conv .unread');
  await shot(B, '01-list-unread');
  await B.evaluate(() => document.querySelector('#conv-list .conv').click());
  await B.waitForFunction(() =>
    [...document.querySelectorAll('#messages .text')].some((e) => e.textContent === 'hello bob 👋'),
  );
  await send(B, 'hi alice, from LMP');
  await A.waitForFunction(() =>
    [...document.querySelectorAll('#messages .text')].some(
      (e) => e.textContent === 'hi alice, from LMP',
    ),
  );
  // B opened the chat → A's message becomes "read" (blue ticks)
  await A.waitForFunction(() => document.querySelector('#messages .msg.mine .tick.read'), {
    timeout: 5000,
  });
  await shot(A, '02-chat-read');
});

test('phone B offline → A sends 3 → B reconnects and shows them instantly (no reload)', async () => {
  await B.setOfflineMode(true);
  await B.evaluate(() => window.__chat.conn.ws?.close()); // the radio is gone: socket dies
  await B.waitForFunction(() => window.__chat.conn.status !== 'ready');
  for (const t of ['offline 1', 'offline 2', 'offline 3']) await send(A, t);
  await A.waitForFunction(
    () => document.querySelectorAll('#messages .msg.mine:not(.pending)').length >= 4,
  );
  // B queues a message while offline (outbox)
  await send(B, 'sent while offline');
  await B.waitForSelector('#messages .msg.pending');
  await shot(B, '03-offline-queued');
  assert.equal(await B.evaluate(() => window.__chat.outbox.size), 1);

  await B.setOfflineMode(false);
  await B.evaluate(() => window.dispatchEvent(new Event('online')));
  await waitReady(B);
  await B.waitForFunction(
    () =>
      ['offline 1', 'offline 2', 'offline 3'].every((t) =>
        [...document.querySelectorAll('#messages .text')].some((e) => e.textContent === t),
      ),
    { timeout: 10000 },
  );
  await B.waitForFunction(() => window.__chat.outbox.size === 0, { timeout: 10000 });
  await A.waitForFunction(() =>
    [...document.querySelectorAll('#messages .text')].some(
      (e) => e.textContent === 'sent while offline',
    ),
  );
  const texts = await bubbles(B);
  assert.equal(texts.filter((t) => t === 'offline 2').length, 1, 'no duplicates');
  await shot(B, '04-after-reconnect');
});

test('switching protocol mid-conversation keeps chatting', async () => {
  await A.click('#btn-back');
  await A.click('#btn-settings');
  await A.waitForSelector('#set-proto [data-proto="lmp"]');
  await A.click('#set-proto [data-proto="lmp"]');
  await A.waitForFunction(
    () => window.__chat.conn.protocol === 'lmp' && window.__chat.conn.status === 'ready',
    { timeout: 10000 },
  );
  await A.click('#sheet-settings [data-close]');
  assert.equal(await A.$eval('#proto-badge', (e) => e.textContent), 'LMP');
  await A.evaluate(() => document.querySelector('#conv-list .conv').click());
  await send(A, 'now on LMP too');
  await B.waitForFunction(() =>
    [...document.querySelectorAll('#messages .text')].some(
      (e) => e.textContent === 'now on LMP too',
    ),
  );
  const byProto = await fetch(`http://127.0.0.1:${ts.ports.http}/api/metrics`).then((r) =>
    r.json(),
  );
  assert.equal(byProto.connections.byProtocol['lmp-ws'], 2);
});

test('end-to-end encryption: both set the passphrase, server stores only ciphertext', async () => {
  await A.click('#btn-info');
  await A.waitForSelector('#enc-toggle');
  await A.click('#enc-toggle');
  await A.waitForFunction(() => [...window.__chat.state.convs.values()].some((c) => c.encrypted));
  await A.type('#key-pass', 'blue elephant 42');
  await A.click('#key-form button');
  await A.waitForSelector('#key-forget');
  const idA = await A.$eval('#info-body code', (e) => e.textContent);
  await A.click('#sheet-info [data-close]');

  await B.waitForSelector('#enc-bar:not([hidden])');
  await B.type('#enc-pass', 'blue elephant 42');
  await B.click('#enc-bar button');
  await B.waitForSelector('#enc-bar', { hidden: true });
  const idB = await B.evaluate(
    () => window.__chat.conn && document.querySelector('#btn-lock').title,
  );
  assert.match(idB, /key set/);

  await send(A, 'the secret is 1234');
  await B.waitForFunction(() =>
    [...document.querySelectorAll('#messages .text')].some(
      (e) => e.textContent === 'the secret is 1234',
    ),
  );
  await shot(B, '05-encrypted');
  const rows = await fetch(`http://127.0.0.1:${ts.ports.http}/api/debug/messages?limit=5`).then(
    (r) => r.json(),
  );
  const secretRow = rows.find((r) => r.encrypted === 1);
  assert.ok(secretRow && secretRow.body === null && secretRow.ciphertext.length > 10);
  assert.ok(!JSON.stringify(rows).includes('secret is'));
  assert.ok(idA.length === 8);
});

test('group chat: create, sender names shown', async () => {
  const C = await phone('C');
  await register(C, 'carol_ui');
  await A.click('#btn-back');
  await A.click('#fab-new');
  await A.click('#new-tabs [data-tab="group"]');
  await A.type('#group-name', 'UI team');
  await A.$$eval('#group-users input', (els) => els.forEach((e) => e.click()));
  await A.click('#new-group button[type="submit"]');
  await A.waitForFunction(() => document.querySelector('#chat-title')?.textContent === 'UI team');
  await send(A, 'welcome to the group');
  await C.waitForFunction(() =>
    [...document.querySelectorAll('#conv-list .conv-title')].some((e) =>
      e.textContent.includes('UI team'),
    ),
  );
  await C.evaluate(() =>
    [...document.querySelectorAll('#conv-list .conv')]
      .find((e) => e.textContent.includes('UI team'))
      .click(),
  );
  await C.waitForFunction(
    () => document.querySelector('#messages .msg.theirs .sender')?.textContent === 'alice_ui',
  );
  await shot(C, '06-group');
  assert.ok((await status(C)) === 'ready');
});
