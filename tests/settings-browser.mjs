import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

// Exercise the real native bundle in independent contexts, with settings transport simulated.
const legacy = ["fp-sheets:theme", "dark"], choice = "dark";
const key = 'org.fuzzypeanut.spreadsheets.theme';
const snapshot = {revision:0, values:{}};
// SHELL_CSP of components/gateway/src/browser.rs in the platform. In Chromium it empties the style attributes of parsed HTML.
const policy = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM, args:['--no-sandbox']});
async function open() {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route('https://fixture.test/**', route => route.request().url().endsWith('main.js')
    ? route.fulfill({path:'/dist/main.js',contentType:'text/javascript'})
    : route.fulfill({contentType:'text/html',body:'<main></main>',headers:{'Content-Security-Policy':policy}}));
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
          if (window.down) throw Object.assign(new Error('unavailable'), {status:503});
          if (path.includes('operation=draft-key')) return {key:'A'.repeat(43)};
          if (path === '/settings/effective') return {values:{[key]:last ? {value:last, source:'personal'} : null}};
          if (path === '/settings/personal') {
            if (options?.body) window.writes.push(JSON.parse(options.body));
            const saved = window.writes.at(-1)?.values ?? {};
            return {revision:window.writes.length, values:saved};
          }
          if (path.includes('history=true')) {
            const entry = revision => ({revision, changedAt:'2026-01-01T00:00:00Z', actor:'one'});
            return path.includes('before=8') ? {items:[entry(1)], before:null, paused:true} : {items:[9, 8].map(entry), before:8, paused:!!window.crowded};
          }
          if (path.startsWith('/workbooks?')) return {id, revision:1, title:'Existing', content, role:window.role ?? 'owner',
            starred:false, preview:[], updatedAt:'2026-01-01T00:00:00Z', items:[], entries:[], peers:[], edits:[]};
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
  // "System" is the setting of the computer, also when it changes while the workbook is open.
  await workspace('system');
  const paper = () => page.getByTestId('grid-canvas').evaluate(grid => grid.getContext('2d').getImageData(grid.width / 2, grid.height / 2, 1, 1).data[0]);
  for (const colorScheme of ['dark', 'light']) {
    await page.emulateMedia({colorScheme});
    await shown(colorScheme);
    await page.waitForTimeout(200);
    assert.equal(await paper() > 128, colorScheme === 'light');
  }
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
  // The colors of the Shell follow the member's own choice.
  await page.locator('.fp-sheets.fp-theme-preview[data-theme=light]').waitFor();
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
  await draftOnClose(page);
  // Members who may not edit do not get the version history, also when the role changes while the panel is open.
  const history = page.getByRole('button', {name:'Version history'});
  await history.click();
  const versions = page.getByRole('complementary', {name:'Version history'});
  await versions.getByText('Revision 8').waitFor();
  assert.equal(await versions.getByText(/not always kept/).count(), 0);
  await page.evaluate(() => { window.crowded = true; });
  await history.click();
  await history.click();
  await versions.getByRole('status').getByText(/version before a large change is not always kept/).waitFor();
  await versions.getByRole('button', {name:'Show older versions'}).click();
  await versions.getByText('Revision 1').waitFor();
  assert.deepEqual(await versions.getByText(/^Revision /).allTextContents(), ['Revision 9', 'Revision 8', 'Revision 1']);
  assert.equal(await versions.getByRole('button', {name:'Show older versions'}).count(), 0);
  console.log('PASS the version history shows older pages, and says when it has no space before large changes');
  await page.evaluate(() => { window.role = 'viewer'; });
  await page.getByRole('complementary', {name:'Version history'}).waitFor({state:'detached'});
  assert.equal(await history.count(), 0);
  await page.evaluate(() => { window.role = 'editor'; });
  await history.waitFor();
  await page.evaluate(() => { window.role = undefined; });
  console.log('PASS only the owner and editors get the version history');
  console.log('PASS workspace theme, saved choice, return to the workspace theme and a visible offline warning in the editor');
}
// The Shell unmounts the editor before it reloads the page. The newest edit must be in the draft when that is done,
// however slow the browser is.
const slowDrafts = page => page.evaluate(() => {
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  crypto.subtle.encrypt = async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 300));
    return encrypt(...args);
  };
});
const closeEditor = page => page.evaluate(async () => {
  await window.instance.unmount();
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('fp.spreadsheets.encrypted-drafts', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const all = db.transaction('drafts').objectStore('drafts').getAll();
  await new Promise(resolve => { all.onsuccess = resolve; });
  db.close();
  return all.result.length;
});
async function draftOnClose(page) {
  await page.evaluate(() => { window.down = true; });
  await slowDrafts(page);
  const grid = await page.getByTestId('grid-canvas').boundingBox();
  await page.mouse.click(grid.x + 96, grid.y + 34);
  await page.keyboard.type('42');
  await page.keyboard.press('Enter');
  await page.keyboard.type('77'); // The cell editor stays open.
  assert.equal(await closeEditor(page), 1, 'the editor closed before its draft was written');
  await page.evaluate(() => { window.down = false; return window.start(false); });
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', {name:'Download draft'}).click()]);
  const draft = await readFile(await download.path(), 'utf8');
  for (const cell of [/"v":42/, /"v":77/]) assert.match(draft, cell);
  console.log('PASS an edit made just before the editor closes is in the local draft, with the text of an open cell editor');
}
// A page that is still open writes on in its draft. Another page of the same member does not offer that draft, and where
// the browser cannot tell that the page is open, restoring what was offered keeps the newer edits.
async function draftOfOpenPage() {
  const first = await open();
  const second = await first.context().newPage();
  await second.route('https://fixture.test/**', route => route.request().url().endsWith('main.js')
    ? route.fulfill({path:'/dist/main.js',contentType:'text/javascript'})
    : route.fulfill({contentType:'text/html',body:'<main></main>'}));
  await second.goto('https://fixture.test/');
  const start = (page, down) => page.evaluate(async down => {
    window.down = down;
    await window.instance?.unmount();
    const {mount} = await import('/main.js');
    const id = '6f0c1c52-7f0e-4a53-9d0c-0f6f4f1d2b11';
    window.instance = await mount(document.querySelector('main'), {
      organization:'example', location:'/workbook/' + id, user:{actorId:'one'}, navigate:()=>true,
      async request(path, options) {
        if (path.startsWith('/settings/')) return {revision:0, values:{}};
        if (window.down && options?.method === 'PUT') throw Object.assign(new Error('unavailable'), {status:503});
        const content = {format:'fuzzypeanut-sheets', version:1, title:'Existing', names:[], sheets:[{id:'sheet', name:'Ledger', cells:[],
          meta:{merges:[], condFormats:[], validations:[], charts:[], comments:[], rowSizes:[], colSizes:[], hiddenRows:[], hiddenCols:[],
            gridlines:true, dims:{rows:100, cols:10}, frozen:{rows:0, cols:0}}}]};
        return {id, revision:1, title:'Existing', content, role:'owner', key:'A'.repeat(43), items:[], entries:[], peers:[], edits:[]};
      },
    });
  }, down);
  const written = () => second.evaluate(async () => {
    const db = await new Promise(done => { indexedDB.open('fp.spreadsheets.encrypted-drafts', 1).onsuccess = event => done(event.target.result); });
    const all = db.transaction('drafts').objectStore('drafts').getAll();
    await new Promise(done => { all.onsuccess = done; });
    db.close();
    return all.result.map(entry => entry.iv.join()).join(' ');
  });
  const changed = async before => {
    for (let tries = 0; tries < 50; tries++) {
      const now = await written();
      if (now && now !== before) return now;
      await first.waitForTimeout(100);
    }
    throw new Error('the draft was not written');
  };
  await start(first, true);
  const grid = await first.getByTestId('grid-canvas').boundingBox();
  await first.mouse.click(grid.x + 96, grid.y + 34);
  await first.keyboard.type('42');
  await first.keyboard.press('Enter');
  const offered = await changed('');
  const restore = second.getByRole('button', {name:'Restore draft'});
  await start(second, false);
  await second.getByTestId('grid-canvas').waitFor();
  await second.waitForTimeout(1500);
  assert.equal(await restore.count(), 0, 'a page offers the draft of another page that is still open');
  await second.evaluate(() => Object.defineProperty(navigator, 'locks', {value:undefined}));
  await start(second, false);
  await restore.waitFor();
  await first.keyboard.type('77');
  await first.keyboard.press('Enter');
  const newer = await changed(offered);
  await restore.click();
  await second.waitForTimeout(3000);
  assert.ok((await written()).includes(newer), 'restoring an older draft deleted the newer edits of a page that is still open');
  const [download] = await Promise.all([second.waitForEvent('download'), second.getByRole('button', {name:'Download draft'}).click()]);
  assert.match(await readFile(await download.path(), 'utf8'), /"v":77/);
  await second.getByRole('button', {name:'Discard draft'}).click();
  await second.getByRole('button', {name:'Discard draft'}).waitFor({state:'detached'});
  assert.equal(await written(), '', 'the member discarded the draft, and it is still there');
  console.log('PASS the draft of an open page is not offered, restoring an older draft keeps newer edits, and a discarded draft is gone');
}
// A stored workbook that cannot be read ends with a message. No blank workbook takes its place, and nothing is written.
async function malformed() {
  for (const content of [null, {format:'fuzzypeanut-sheets', version:1, title:'Existing', names:[], sheets:null}]) {
    const page = await open();
    await page.evaluate(async content => {
      const {mount} = await import('/main.js');
      const id = crypto.randomUUID();
      window.writes = [];
      window.instance = await mount(document.querySelector('main'), {
        organization:'example', location:'/workbook/' + id, user:{actorId:'one'}, navigate:()=>true,
        async request(path, options) {
          if (path.startsWith('/settings/')) return {revision:0, values:{}};
          if (options?.method && options.method !== 'GET') window.writes.push(options.method + ' ' + path);
          return {id, revision:1, title:'Existing', content, role:'owner', items:[], entries:[]};
        },
      });
    }, content);
    await page.getByRole('alert').getByText('This workbook could not be read. The stored workbook was not changed.').waitFor({timeout:5000});
    assert.equal(await page.getByTestId('grid-canvas').count(), 0);
    await page.waitForTimeout(1500);
    assert.deepEqual(await page.evaluate(() => window.writes), []);
  }
  console.log('PASS a stored workbook that cannot be read ends with a message and is not written');
}
// While the service is away the page says so, and the member does not have to wait for the next attempt.
async function unavailable() {
  const page = await open();
  await page.evaluate(async () => {
    const {mount} = await import('/main.js');
    const id = crypto.randomUUID();
    window.down = true;
    window.instance = await mount(document.querySelector('main'), {
      organization:'example', location:'/workbook/' + id, user:{actorId:'one'}, navigate:()=>true,
      async request(path) {
        if (path.startsWith('/settings/')) return {revision:0, values:{}};
        while (window.down === 'wait') await new Promise(done => setTimeout(done, 50));
        if (window.down) throw Object.assign(new Error('unavailable'), {status:503});
        const content = {format:'fuzzypeanut-sheets', version:1, title:'Existing', names:[], sheets:[{id:'sheet', name:'Ledger', cells:[],
          meta:{merges:[], condFormats:[], validations:[], charts:[], comments:[], rowSizes:[], colSizes:[], hiddenRows:[], hiddenCols:[],
            gridlines:true, dims:{rows:100, cols:10}, frozen:{rows:0, cols:0}}}]};
        return {id, revision:1, title:'Existing', content, role:'owner', key:'A'.repeat(43), items:[], entries:[], peers:[], edits:[]};
      },
    });
  });
  await page.getByRole('status').getByText('The workbook could not be loaded yet.').waitFor({timeout:5000});
  // Three attempts later the next one would start by itself only after eight seconds.
  await page.waitForTimeout(8000);
  // A click shows that an attempt runs. When it fails too, the page says so, and the button keeps the focus.
  const again = page.getByRole('button', {name:'Try again'});
  await page.evaluate(() => { window.down = 'wait'; });
  await again.click();
  await page.getByRole('status').getByText('Loading workbook…').waitFor({timeout:1000});
  assert.equal(await again.getAttribute('aria-disabled'), 'true');
  await page.evaluate(() => { window.down = true; });
  await page.getByRole('status').getByText('The workbook still could not be loaded.').waitFor({timeout:1000});
  assert.equal(await again.getAttribute('aria-disabled'), 'false');
  assert.equal(await again.evaluate(button => button.getRootNode().activeElement === button), true);
  await page.evaluate(() => { window.down = false; });
  await again.click();
  await page.getByTestId('grid-canvas').waitFor({timeout:2000});
  assert.equal(await page.getByRole('button', {name:'Try again'}).count(), 0);
  console.log('PASS a workbook that does not load says so and can be tried again at once');
}
// A text that the service refuses is not entered, and stays in the cell editor. Delete removes the content of a chosen cell, not a chart.
async function limits() {
  const page = await open();
  await page.setViewportSize({width:1280, height:800});
  await page.evaluate(async () => {
    const meta = {merges:[], condFormats:[], validations:[], comments:[], rowSizes:[], colSizes:[], hiddenRows:[], hiddenCols:[], gridlines:true,
      charts:[{id:'chart', type:'column', range:'A1:B2', title:'', headers:true, labels:true, legend:'bottom', x:400, y:150, w:300, h:200}],
      dims:{rows:100, cols:10}, frozen:{rows:0, cols:0}};
    const content = {format:'fuzzypeanut-sheets', version:1, title:'Limits', names:[], sheets:[{id:'sheet', name:'First', meta, cells:[[0, 1, {v:'Sum'}], [1, 0, {v:'Tea'}], [1, 1, {v:3}]]}]};
    const {mount} = await import('/main.js');
    await mount(document.querySelector('main'), {
      organization:'example', location:'/workbook/' + crypto.randomUUID(), user:{actorId:'one'}, navigate:()=>true,
      async request(path, options) {
        if (options?.body) (window.sent ??= []).push(options.body);
        if (path.includes('operation=draft-key')) return {key:'A'.repeat(43)};
        if (path.startsWith('/workbooks?')) return {id:'book', revision:1, title:'Limits', content, role:'owner', starred:false, preview:[], updatedAt:'2026-01-01T00:00:00Z', items:[], entries:[], peers:[], edits:[]};
        return {items:[], entries:[], values:{}};
      },
    });
  });
  const canvas = page.getByTestId('grid-canvas');
  await canvas.waitFor();
  const name = page.getByRole('textbox', {name:'Name box'}), bar = page.getByRole('textbox', {name:'Formula bar'});
  const go = async cell => { await name.fill(cell); await name.press('Enter'); };
  const refused = async pattern => {
    const dialog = page.getByRole('dialog', {name:'Not changed'});
    await dialog.getByText(pattern).waitFor({timeout:5000});
    await dialog.getByRole('button', {name:'OK'}).click();
    await dialog.waitFor({state:'detached'});
  };
  await go('A5');
  const formula = '=1' + '+1'.repeat(2100);
  await page.keyboard.insertText(formula);
  await page.keyboard.press('Enter');
  await refused(/at most 4,096 bytes/);
  assert.equal(await bar.inputValue(), formula);
  await page.keyboard.press('Escape');
  const paste = (text, html = '') => page.evaluate(([text, html]) => {
    let target = document.activeElement;
    while (target.shadowRoot?.activeElement) target = target.shadowRoot.activeElement;
    const data = new DataTransfer();
    data.setData('text/plain', text);
    if (html) data.setData('text/html', html);
    target.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true, composed:true}));
  }, [text, html]);
  await go('A6');
  await paste('x'.repeat(33_000));
  await refused(/at most 32,768 bytes, and this text has 33,000/);
  assert.equal(await bar.inputValue(), '');
  await paste('a\0b');
  assert.equal(await bar.inputValue(), 'ab');
  // Cells from another workbook or a page keep their colors under the policy. Firefox gives the names of colors.
  await go('A7');
  await page.evaluate(() => { window.sent = []; });
  await paste('one\ttwo', '<table><tr><td style="color:red;background:var(--x)">one</td><td style="color:oklch(0.5 0.2 200);background-color:Yellow">two</td></tr></table>');
  await page.waitForFunction(() => window.sent.some(body => body.includes('two')), undefined, {timeout:10_000});
  assert.deepEqual((await page.evaluate(() => window.sent.join())).match(/"(?:color|fill)":"[^"]*"/g), ['"color":"#ff0000"', '"fill":"#ffff00"']);
  // The service refuses an empty color, which a new rule had for the middle of its color scale.
  await page.evaluate(() => { window.sent = []; });
  await page.getByRole('menuitem', {name:'Format'}).or(page.getByRole('button', {name:'Format', exact:true})).first().click();
  await page.getByText('Conditional formatting', {exact:false}).first().click();
  await page.getByTestId('cf-add').click();
  await page.getByTestId('cf-value-0').fill('10');
  await page.getByTestId('cf-save').click();
  await page.waitForFunction(() => window.sent.some(body => body.includes('"gt"')), undefined, {timeout:10_000});
  assert.doesNotMatch(await page.evaluate(() => window.sent.join()), /"scale"/);
  await page.getByRole('button', {name:/close/i}).first().click();

  const box = await canvas.boundingBox();
  await page.mouse.click(box.x + 560, box.y + 260);
  const chart = page.locator('.selected').first();
  await chart.waitFor({timeout:5000});
  await go('B2');
  await page.keyboard.press('Delete');
  assert.equal(await bar.inputValue(), '');
  for (const key of ['Tab', 'Enter']) {
    await go('A1:B2');
    await page.mouse.click(box.x + 560, box.y + 260);
    await chart.waitFor({timeout:5000});
    await page.keyboard.press(key);
    await chart.waitFor({state:'detached', timeout:5000});
  }
  await page.mouse.click(box.x + 560, box.y + 260);
  await chart.waitFor({timeout:5000});
  await page.keyboard.press('Delete');
  await chart.waitFor({state:'detached'});
  console.log('PASS a text over the limit stays in the cell editor with a message, and Delete clears the chosen cell instead of a chart');
}
async function fills() {
  const page = await open();
  await page.setViewportSize({width:1280, height:800});
  await page.evaluate(async () => {
    document.documentElement.dataset.theme = 'dark';
    const meta = {merges:[], condFormats:[{id:'cf', ranges:[{r1:10, c1:2, r2:10, c2:2}], type:'gt', values:['1'], style:{fill:'#c0ffee'}}], validations:[], comments:[], charts:[],
      rowSizes:[], colSizes:[], hiddenRows:[], hiddenCols:[], gridlines:true, dims:{rows:100, cols:10}, frozen:{rows:0, cols:0}};
    const s = {bold:true, size:14};
    const cells = [[2, 2, {v:'MMMM', s:{...s, fill:'#ffff00'}}], [4, 2, {v:'MMMM', s:{...s, fill:'#1f2937'}}],
      [12, 2, {v:'MMMM', s:{...s, fill:'#434343'}}], [14, 2, {v:'MMMM', s:{...s, fill:'#1f4e79'}}], [16, 2, {v:'MMMM', s:{...s, fill:'#fc0'}}],
      // This text runs over the next cell, which is empty.
      [18, 2, {v:'M'.repeat(16), s:{...s, fill:'#ffe100'}}],
      [6, 2, {v:'MMMM', s:{...s, fill:'#ffeedd', color:'#cc0000'}}], [8, 2, {f:'=1/0', s:{...s, fill:'#ddffdd'}}], [10, 2, {v:8888, s}]];
    const {mount} = await import('/main.js');
    await mount(document.querySelector('main'), {
      organization:'example', location:'/workbook/' + crypto.randomUUID(), user:{actorId:'one'}, navigate:()=>true,
      async request(path) {
        if (path.includes('operation=draft-key')) return {key:'A'.repeat(43)};
        if (path.startsWith('/workbooks?')) return {id:'book', revision:1, title:'Fills', content:{format:'fuzzypeanut-sheets', version:1, title:'Fills', names:[], sheets:[{id:'sheet', name:'First', meta, cells}]},
          role:'owner', starred:false, preview:[], updatedAt:'2026-01-01T00:00:00Z', items:[], entries:[], peers:[], edits:[]};
        return {items:[], entries:[], values:{}};
      },
    });
  });
  await page.waitForFunction(() => document.querySelector('.fp-sheets')?.dataset.theme === 'dark');
  // The color furthest from the fill inside each filled cell is the color of its text.
  const text = (fill, beside = false) => page.getByTestId('grid-canvas').evaluate((canvas, [fill, beside]) => {
    const {data, width} = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height), found = [];
    const wanted = [1, 3, 5].map(i => parseInt(fill.slice(i, i + 2), 16));
    for (let i = 0; i < data.length; i += 4) if (wanted.every((v, k) => data[i + k] === v)) found.push([i / 4 % width, Math.floor(i / 4 / width)]);
    const [x1, y1, x2, y2] = [Math.min(...found.map(p => p[0])), Math.min(...found.map(p => p[1])), Math.max(...found.map(p => p[0])), Math.max(...found.map(p => p[1]))];
    const from = beside ? x2 + 4 : x1 + 2, to = beside ? x2 + 60 : x2 - 2, back = beside ? [31, 31, 31] : wanted;
    let best = [], far = -1;
    for (let y = y1 + 2; y < y2 - 2; y++) for (let x = from; x < to; x++) {
      const at = [...data.slice((y * width + x) * 4, (y * width + x) * 4 + 3)], distance = at.reduce((sum, v, k) => sum + Math.abs(v - back[k]), 0);
      if (distance > far) [best, far] = [at, distance];
    }
    return best.map(v => Math.round(v / 51) * 51).join();
  }, [fill, beside]);
  await page.getByTestId('grid-canvas').waitFor();
  await page.waitForTimeout(500);
  const shown = {};
  for (const fill of ['#ffff00', '#1f2937', '#434343', '#1f4e79', '#ffcc00', '#ffeedd', '#ddffdd', '#c0ffee', '#ffe100']) shown[fill] = await text(fill);
  // On dark fills the light text of the theme stays.
  const light = '255,255,255', black = '0,0,0';
  assert.deepEqual(shown, {'#ffff00':black, '#1f2937':light, '#434343':light, '#1f4e79':light, '#ffcc00':black, '#ffeedd':'204,0,0', '#ddffdd':black, '#c0ffee':black, '#ffe100':black});
  assert.equal(await text('#ffe100', true), light);
  const name = page.getByRole('textbox', {name:'Name box'});
  for (const [cell, color] of [['C3', 'rgb(0, 0, 0)'], ['C5', 'rgb(232, 234, 237)'], ['C7', 'rgb(204, 0, 0)'], ['A1', 'rgb(232, 234, 237)']]) {
    await name.fill(cell);
    await name.press('Enter');
    await page.keyboard.press('F2');
    assert.equal(await page.getByTestId('cell-editor').evaluate(input => getComputedStyle(input).color), color, cell);
    await page.keyboard.press('Escape');
  }
  console.log('PASS text without a color of its own can be read on filled cells in the dark theme');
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
  await draftOfOpenPage();
  await malformed();
  await limits();
  await fills();
  await unavailable();
  console.log('PASS migration once, cross-browser preferences, offline warning and cache isolation');
} finally { await browser.close(); }
