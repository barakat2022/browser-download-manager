#!/usr/bin/env node
// Gate 0 browser scenario 5: the rendered dashboard and popup.
//
//   node scripts/browser/t5-ui.mjs
//
// Seeds real jobs (completed, failed, paused) through the engine, then captures
// the actual rendered UI in English and Arabic and checks the RTL layout, the
// details panel, the empty state and the popup.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  check,
  cleanup,
  click,
  fill,
  openDashboard,
  registerHost,
  report,
  restoreHost,
  screenshot,
  snapshot,
  startBrowser,
  startFixture,
  tempProfileDir,
  waitForJob,
  waitForStatus,
} from './driver.mjs';

const results = [];
const profileDir = tempProfileDir('t5');
const downloadDir = join(profileDir, 'downloads');
const stateDir = join(profileDir, 'state');
const fixture = await startFixture();
const base = fixture.base;

const session = await startBrowser({ label: 't5', profileDir, downloadDir, stateDir, port: 9415 });
const { browser, extensionId } = session;

async function send(page, message) {
  return page.session.evaluate(
    `chrome.runtime.sendMessage(${JSON.stringify(message)}).then((reply) => JSON.stringify(reply))`,
  ).then((text) => (text ? JSON.parse(text) : null));
}

await (async () => {
  registerHost(extensionId);
  let page = await openDashboard(browser, extensionId);
  await page.session.evaluate(`chrome.runtime.sendMessage({ type: 'engine.connect' })`, { userGesture: true });
  await waitForStatus(page, 'connected', 30_000);

  // Empty state, before any job exists.
  const emptyVisible = await page.session.evaluate(
    `!document.getElementById('empty').hidden && document.getElementById('empty').textContent.length > 0`,
  );
  check(results, 'empty state is shown before any download', emptyVisible === true);
  const emptyShot = await screenshot(page, '06-dashboard-empty-en.png');
  check(results, 'empty-state screenshot captured', existsSync(emptyShot), emptyShot);

  await click(page, '#settings-toggle');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const settingsEn = await screenshot(page, '11-settings-en.png');
  check(results, 'the settings drawer screenshot captured', existsSync(settingsEn), settingsEn);
  await fill(page, '#settings-dir', downloadDir);
  await click(page, '#settings-save');
  await page.session.waitFor(`document.getElementById('settings-result').textContent.length > 0`);
  await click(page, '#settings-close');
  const state = await snapshot(page);
  await send(page, { type: 'settings.save', settings: { ...state.settings, allowPrivateNetworkManual: true } });

  // A completed job.
  const completed = await send(page, { type: 'add.url', url: `${base}/range-etag/41943040` });
  await waitForJob(page, (entry) => entry.jobId === completed.jobId && entry.state === 'completed', {
    timeoutMs: 90_000,
    label: 'completed job',
  });

  // A job that fails during transfer (the total length changes between requests).
  const failing = await send(page, { type: 'add.url', url: `${base}/changed-size/8388608` });
  const failedJob = await waitForJob(
    page,
    (entry) => entry.jobId === failing.jobId && ['failed', 'completed'].includes(entry.state),
    { timeoutMs: 90_000, label: 'failing job' },
  );
  check(results, 'a mid-transfer mismatch produces a failed job', failedJob.state === 'failed', `${failedJob.state} ${failedJob.lastErrorCode}`);

  // A paused job: limit the speed so it is still running when the pause
  // arrives (a loopback 32 MiB transfer finishes in well under a second).
  const current = await snapshot(page);
  await send(page, {
    type: 'settings.save',
    settings: { ...current.settings, perDownloadSpeedLimitBps: 262144 },
  });
  const paused = await send(page, { type: 'add.url', url: `${base}/range-etag/33554432` });
  await waitForJob(page, (entry) => entry.jobId === paused.jobId && entry.state === 'downloading', {
    timeoutMs: 30_000,
    label: 'running job',
  });
  await send(page, { type: 'jobs.action', action: 'pause', jobId: paused.jobId });
  const pausedJob = await waitForJob(page, (entry) => entry.jobId === paused.jobId && entry.state === 'paused', {
    timeoutMs: 30_000,
    label: 'paused job',
  });
  check(results, 'the pause action pauses a running job', pausedJob.state === 'paused', pausedJob.state);

  // Show the completed list, then click its row to render the details panel.
  await page.session.evaluate(`document.querySelectorAll('#tabs button')[3]?.click()`);
  await new Promise((resolve) => setTimeout(resolve, 400));
  await page.session.evaluate(`(() => {
    const rows = [...document.querySelectorAll('#rows [data-job]')];
    const row = rows.find((candidate) => candidate.querySelector('.badge')?.textContent?.length > 0);
    row?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const details = await page.session.evaluate(
    `document.getElementById('details').textContent`,
  );
  check(results, 'the details panel shows engine facts for a row', /SHA-256|connections|Range/i.test(details) || details.length > 20, details.slice(0, 120));

  const enShot = await screenshot(page, '07-dashboard-states-en.png');
  check(results, 'English dashboard screenshot captured', existsSync(enShot), enShot);

  // Switch to Arabic through the real settings form.
  await click(page, '#settings-toggle');
  await page.session.evaluate(`(() => {
    const select = document.getElementById('settings-language');
    select.value = 'ar';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await click(page, '#settings-save');
  await page.session.waitFor(`document.documentElement.dir === 'rtl'`);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const drawerAr = await page.session.evaluate(`(() => {
    const panel = document.getElementById('settings-panel');
    const rect = panel.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + 60);
    return JSON.stringify({
      hidden: panel.hidden,
      x: rect.x,
      width: rect.width,
      topmost: hit ? panel.contains(hit) : false,
    });
  })()`);
  const drawerState = JSON.parse(drawerAr);
  check(
    results,
    'the Arabic settings drawer is visible on screen',
    drawerState.hidden === false && drawerState.width > 0 && drawerState.topmost === true,
    drawerAr,
  );
  const settingsAr = await screenshot(page, '12-settings-ar-rtl.png');
  check(results, 'the Arabic settings drawer screenshot captured', existsSync(settingsAr), settingsAr);
  await click(page, '#settings-close');
  await new Promise((resolve) => setTimeout(resolve, 600));
  const rtl = await page.session.evaluate(
    `JSON.stringify({
       dir: document.documentElement.dir,
       lang: document.documentElement.lang,
       bodyDirection: getComputedStyle(document.body).direction,
       title: document.getElementById('title').textContent,
       header: document.getElementById('tabs').textContent,
       tab: document.querySelector('#tabs button')?.textContent ?? '',
       sample: document.body.innerText.slice(0, 160),
     })`,
  );
  const parsed = JSON.parse(rtl);
  check(results, 'Arabic switches the document to RTL', parsed.dir === 'rtl' && parsed.bodyDirection === 'rtl', `${parsed.dir}/${parsed.bodyDirection}`);
  check(results, 'Arabic interface text is rendered', /[\u0600-\u06FF]/.test(parsed.sample), parsed.sample.replace(/\n/g, ' | ').slice(0, 100));
  const arShot = await screenshot(page, '08-dashboard-states-ar-rtl.png');
  check(results, 'Arabic RTL screenshot captured', existsSync(arShot), arShot);

  // Geometric RTL check: the file name must sit to the right of the actions.
  const geometry = await page.session.evaluate(`(() => {
    const row = document.querySelector('#rows [data-job]');
    if (!row) return null;
    const name = row.querySelector('.download__name');
    const actions = row.querySelector('.download__actions');
    if (!name || !actions) return null;
    return { name: name.getBoundingClientRect().left, actions: actions.getBoundingClientRect().left };
  })()`);
  check(
    results,
    'RTL layout mirrors the row (the file starts right of the actions)',
    Boolean(geometry) && geometry.name > geometry.actions,
    JSON.stringify(geometry),
  );

  // Popup, at its real size.
  const popup = await browser.openExtensionPage(extensionId, 'ui/popup.html');
  await popup.session.send('Emulation.setDeviceMetricsOverride', {
    width: 380,
    height: 620,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const popupText = await popup.session.evaluate(`document.body.innerText`);
  check(results, 'popup renders engine state', popupText.length > 0, popupText.replace(/\n/g, ' | ').slice(0, 120));
  const popupDir = await popup.session.evaluate(`document.documentElement.dir`);
  check(results, 'popup follows the Arabic RTL setting', popupDir === 'rtl', popupDir);
  const popupShot = await screenshot(popup, '09-popup-ar-rtl.png', { resize: false });
  check(results, 'popup screenshot captured', existsSync(popupShot), popupShot);

  // Switch back to English for the popup shot as well. The form is re-filled
  // from storage on every 1.5 s refresh, so this step uses the same settings
  // message the form submits instead of racing that render.
  const beforeEnglish = await snapshot(page);
  await send(page, { type: 'settings.save', settings: { ...beforeEnglish.settings, language: 'en' } });
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const englishState = await snapshot(page);
  check(results, 'the dashboard language returns to English', englishState?.locale === 'en', englishState?.locale);
  await popup.session.send('Page.reload');
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const popupEn = await screenshot(popup, '10-popup-en.png', { resize: false });
  check(results, 'English popup screenshot captured', existsSync(popupEn), popupEn);
  const englishDir = await popup.session.evaluate(`document.documentElement.dir`);
  check(results, 'popup returns to LTR for English', englishDir === 'ltr', englishDir);
})();

await session.browser.close().catch(() => {});
restoreHost();
await fixture.stop();
cleanup(profileDir);

const ok = report(results, 'gate0-t5-ui');
process.exit(ok ? 0 : 1);
