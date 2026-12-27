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
// The real editor: an unset theme follows the workspace, a choice is saved, and a failed read is announced in view.
async function editor() {
  const page = await open();
  await page.setViewportSize({width:1280, height:800});
  await page.evaluate(key => {
    const id = crypto.randomUUID();
    const meta = {merges:[], condFormats:[], validations:[], charts:[], comments:[], rowSizes:[], colSizes:[],
      hiddenRows:[], hiddenCols:[], gridlines:true, dims:{rows:100, cols:10}, frozen:{rows:0, cols:0}};
    const content = {format:'fuzzypeanut-sheets', version:1, title:'Existing', names:[],
      sheets:[{id:'sheet', name:'Ledger', meta, cells:[]}]};
    // Shell keeps 5rem for its own header above the editor.
    const header = document.createElement('header');
    header.style.height = '5rem';
    document.body.style.margin = 0;
    document.body.prepend(header);
    window.writes = [];
    window.start = async offline => {
      const {mount} = await import('/main.js');
      await window.instance?.unmount();
      window.instance = await mount(document.querySelector('main'), {
        organization:'example', location:'/workbook/' + id, user:{actorId:'one'}, navigate:()=>true,
        async request(path, options) {
          const last = window.writes.at(-1)?.values[key];
          if (path.startsWith('/settings/') && offline) throw new Error('offline');
          if (path === '/settings/effective') return {values:{[key]:last ? {value:last, source:'personal'} : null}};
          if (path === '/settings/personal') {
            if (options?.body) window.writes.push(JSON.parse(options.body));
            const saved = window.writes.at(-1)?.values ?? {};
            return {revision:window.writes.length, values:saved};
          }
          if (path.startsWith('/draft-key/')) return {key:'A'.repeat(43)};
          if (path.startsWith('/workbooks?')) return {id, revision:1, title:'Existing', content, role:'owner',
            starred:false, preview:[], updatedAt:'2026-01-01T00:00:00Z', items:[], entries:[]};
          return {items:[], entries:[]};
        },
      });
    };
    return window.start(false);
  }, key);
  const shown = expected => page.waitForFunction(value => document.querySelector('.fp-sheets').dataset.theme === value, expected);
  const toggle = page.getByTestId('theme-toggle');
  const workspace = theme => page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
  await shown('light');
  await workspace('dark');
  await shown('dark');
  await page.locator('[data-testid=theme-toggle][title="Light theme"]').waitFor();
  assert.equal(await page.evaluate(() => window.writes.length), 0);
  await toggle.click();
  await shown('light');
  await page.waitForFunction(() => window.writes.length === 1);
  await workspace('light');
  await workspace('dark');
  await shown('light');
  const menu = async label => {
    await page.getByText('View', {exact:true}).first().click();
    await page.getByText('Theme', {exact:true}).first().hover();
    await page.getByText(label, {exact:true}).first().click();
  };
  await menu('Match workspace');
  await shown('dark');
  await page.waitForFunction(() => window.writes.length === 2);
  assert.deepEqual(await page.evaluate(() => window.writes.map(write => Object.values(write.values)[0])), ['light', 'system']);
  await menu('Light');
  await page.waitForFunction(() => window.writes.length === 3);
  await page.evaluate(() => window.start(true));
  await shown('light');
  await page.getByTestId('grid-canvas').waitFor();
  const notice = await page.getByText(/Settings could not be loaded/).boundingBox();
  assert.ok(notice && notice.y >= 0 && notice.y + notice.height <= 800, 'The warning is outside the window: ' + JSON.stringify(notice));
  if (process.env.FP_TEST_SCREENSHOT) await page.screenshot({path:process.env.FP_TEST_SCREENSHOT});
  console.log('PASS workspace theme, saved choice, return to the workspace theme and a visible offline warning in the editor');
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
  await editor();
  console.log('PASS migration once, cross-browser preferences, offline warning and cache isolation');
} finally { await browser.close(); }
