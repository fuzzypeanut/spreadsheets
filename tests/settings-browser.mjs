import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';

// Exercise the real native bundle in independent contexts, with settings transport simulated.
const legacy = ["fp-sheets:theme", "dark"], choice = "dark";
const key = 'org.fuzzypeanut.spreadsheets.theme';
const snapshot = {revision:0, values:{}};
const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM, args:['--no-sandbox']});
async function open() {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route('https://fixture.test/**', route => route.request().url().endsWith('main.js')
    ? route.fulfill({path:'/dist/main.js',contentType:'text/javascript'})
    : route.fulfill({contentType:'text/html',body:'<main></main>'}));
  await page.exposeFunction('settings', (path, body) => {
    if (path === '/settings/effective') {
      return {values:Object.fromEntries(Object.entries(snapshot.values).map(([k,value]) => [k,{value,source:'personal'}]))};
    }
    assert.equal(path, '/settings/personal');
    if (body) {
      const update = JSON.parse(body);
      assert.equal(update.revision, snapshot.revision);
      assert.deepEqual(update.values, {[key]: choice});
      Object.assign(snapshot.values, update.values);
      snapshot.revision++;
    }
    return snapshot;
  });
  await page.goto('https://fixture.test/');
  return page;
}
async function mount(page, offline = false, actorId = 'one') {
  await page.evaluate(async ({offline,actorId}) => {
    await window.instance?.unmount();
    const {mount} = await import('/main.js');
    window.instance = await mount(document.querySelector('main'), {
      organization:'example', location:'/', user:{actorId}, navigate:()=>false,
      async request(path, options) {
        if (!path.startsWith('/settings/')) return {items:[],nextCursor:null};
        if (offline) throw new Error('offline');
        return window.settings(path,options?.body);
      },
    });
  }, {offline,actorId});
}
const read = page => page.locator(".fp-sheets").getAttribute("data-theme", {timeout:5000});
try {
  const first = await open();
  await first.evaluate(([key,value]) => localStorage.setItem(key,value), legacy);
  await mount(first);
  assert.equal(snapshot.revision, 1);
  assert.equal(await first.evaluate(k => localStorage.getItem(k), legacy[0]), null);
  const second = await open();
  await second.evaluate(([key,value]) => localStorage.setItem(key,value), ["fp-sheets:theme", "light"]);
  await mount(second);
  assert.equal(snapshot.revision, 1);
  assert.equal(await read(second), "dark");
  assert.equal(await second.evaluate(k => localStorage.getItem(k), legacy[0]), null);
  await mount(second, true);
  assert.equal(await read(second), "dark");
  assert.equal(await second.getByText(/Settings could not be loaded/).isVisible(),true);
  await mount(second, true, 'two');
  assert.notEqual(await read(second), "dark");
  console.log('PASS migration once, cross-browser preferences, offline warning and cache isolation');
} finally { await browser.close(); }
