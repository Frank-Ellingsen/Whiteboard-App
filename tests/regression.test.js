/**
 * Browser regression tests for data persistence and schedule/EVM figures.
 * Requires Node 18+ and Playwright with Chromium. Run from the repo root:
 *   node --test tests/regression.test.js
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};
let server, browser, base;

before(async () => {
  server = http.createServer((req, res) => {
    const file = path.join(
      ROOT,
      decodeURIComponent(new URL(req.url, 'http://x').pathname)
    );
    fs.readFile(file, (err, data) => {
      if (err) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || '' });
      res.end(data);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.close();
});

// Opens the desktop app; fails the test on page errors or unexpected dialogs.
async function withPage(fn) {
  const context = await browser.newContext({ timezoneId: 'Europe/Oslo' });
  const problems = [];
  try {
    await context.route(/googleapis|gstatic/, (route) => route.abort());
    const page = await context.newPage();
    page.on('pageerror', (e) => problems.push(e.message));
    page.on('dialog', (d) => {
      problems.push(d.message());
      d.accept();
    });
    await page.goto(`${base}/index.html`);
    await fn(page);
    assert.deepEqual(problems, []);
  } finally {
    await context.close();
  }
}

const board = (stickyNotes, dependencies = []) => ({
  projectName: 'Test',
  activeTemplate: 'blank',
  ganttStartDate: '2026-10-20',
  ganttStatusDate: '2026-10-30',
  strokes: [],
  stickyNotes,
  dependencies,
});

const loadSample = (page, name) =>
  page.evaluate(async (file) => {
    const res = await fetch(`samples/${file}`);
    applyBoardState(await res.json(), file);
  }, name);

const content = (page) =>
  page.evaluate(() => {
    const { savedAt, ...rest } = getBoardStateSnapshot();
    return rest;
  });

test('1: repeated reloads keep links, properties and name', () =>
  withPage(async (page) => {
    await loadSample(page, 'Patrol Vessel Hull Fabrication.json');
    const original = await content(page);
    assert.equal(original.dependencies.length, 25);
    for (let i = 0; i < 3; i++) {
      await page.reload();
      assert.deepEqual(await content(page), original);
    }
  }));

test('2: edits to New Garden Shed survive a reload', () =>
  withPage(async (page) => {
    await loadSample(page, 'New Garden Shed.json');
    await page.evaluate(() => createStickyNote(5, 5, '#1e293b', 'Mine'));
    await page.reload();
    const state = await content(page);
    assert.equal(state.projectName, 'New Garden Shed');
    assert.ok(state.stickyNotes.some((n) => n.text === 'Mine'));
  }));

test('3: opening the mobile page keeps the project name', () =>
  withPage(async (page) => {
    await loadSample(page, 'Patrol Vessel Hull Fabrication.json');
    const { projectName } = await content(page);
    await page.goto(`${base}/mobile.html`);
    assert.equal(await page.inputValue('#project-name-header'), projectName);
    await page.goto(`${base}/index.html`);
    assert.equal((await content(page)).projectName, projectName);
  }));

test('4: empty boards work (clear, undo, delete last, open file)', () =>
  withPage(async (page) => {
    await page.click('#btn-tab-gantt');
    await page.click('#btn-clear');
    assert.equal(await page.evaluate(() => activeView), 'canvas');
    assert.equal(await page.locator('.gantt-task-code').count(), 0);
    assert.equal(await page.innerText('#sidebar-roles-count'), '0');
    await page.click('#btn-tab-swimlane');
    await page
      .locator('#swimlane-diagram-viewport', { hasText: 'No tasks found' })
      .waitFor();
    await page.evaluate(() => executeUndo());
    assert.equal((await content(page)).stickyNotes.length, 18);

    await page.evaluate((s) => applyBoardState(s), board([{ id: 'a' }]));
    await page.evaluate(() => deleteStickyNote('a'));
    await page.setInputFiles('#project-file-input', {
      name: 'empty.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ ...board([]), projectName: 'E' })),
    });
    await page.waitForFunction(() => projectNameInput.value === 'E');
  }));

test('5: decimal commas and thousands separators', () =>
  withPage(async (page) => {
    const cases = {
      '1234,50': 1234.5,
      '1 234,50': 1234.5,
      '1\u00a0234,50': 1234.5,
      '1.234,50': 1234.5,
      '1,234.50': 1234.5,
      '7,5': 7.5,
      '7.5': 7.5,
      '0,125': 0.125,
      '1,234': 1234,
      '1,234,567': 1234567,
      '1.234.567': 1234567,
      850000: 850000,
      '-5': 0,
      abc: 0,
    };
    for (const [input, expected] of Object.entries(cases)) {
      const actual = await page.evaluate((v) => parseFormattedNumber(v), input);
      assert.equal(actual, expected, input);
    }
    await page.click('#btn-tab-gantt');
    const hours = page.locator('.gantt-acthours-input').first();
    await hours.fill('7,5');
    await hours.press('Enter');
    assert.equal(await hours.inputValue(), '7.5');
  }));

for (const [season, start, expected] of [
  ['autumn', '2026-10-20', ['2026-10-29', '2026-10-30', '2026-11-01']],
  ['spring', '2026-03-25', ['2026-04-03', '2026-04-04', '2026-04-06']],
]) {
  test(`6: schedule dates across the ${season} clock change`, () =>
    withPage(async (page) => {
      const state = board(
        [
          { id: 'a', x: 0, text: 'A', duration: 10, plannedCost: 100 },
          { id: 'b', x: 300, text: 'B', duration: 3, plannedCost: 100 },
        ],
        [{ from: 'a', to: 'b' }]
      );
      state.ganttStartDate = start;
      const result = await page.evaluate((s) => {
        applyBoardState(s);
        const days = computeEVMData().dailyTimeline.map((d) =>
          formatScheduleDate(d.date)
        );
        const [a, b] = computedScheduleData;
        return {
          dates: [a.end, b.start, b.end].map(formatScheduleDate),
          floats: [a.float, b.float],
          uniqueDays: new Set(days).size === days.length,
        };
      }, state);
      assert.deepEqual(result, {
        dates: expected,
        floats: [0, 0],
        uniqueDays: true,
      });
    }));
}

test('7: CSV export keeps all rows when a title contains #', () =>
  withPage(async (page) => {
    await page.evaluate(
      (s) => applyBoardState(s),
      board([
        { id: 'a', x: 0, text: 'Weld frame #12 100%' },
        { id: 'b', x: 300, text: 'Sjøprøve' },
      ])
    );
    await page.click('#btn-tab-gantt');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#btn-export-csv-view'),
    ]);
    const lines = fs
      .readFileSync(await download.path(), 'utf8')
      .trimEnd()
      .split('\r\n');
    assert.equal(lines.length, 3);
    assert.ok(lines[1].startsWith('T10;"Weld frame #12 100%";'));
    assert.ok(lines[2].startsWith('T20;"Sjøprøve";'));
  }));

test('8: S-curve ends at the KPI totals', () =>
  withPage(async (page) => {
    await loadSample(page, 'Patrol Vessel Hull Fabrication.json');
    const r = await page.evaluate(() => {
      const evm = computeEVMData();
      const last = evm.dailyTimeline.filter((d) => d.ev !== null).pop();
      return { ev: last.ev, ac: last.ac, kpiEV: evm.totalEV, kpiAC: evm.totalAC };
    });
    assert.ok(r.kpiAC > 0);
    assert.ok(Math.abs(r.ev - r.kpiEV) < 0.01, JSON.stringify(r));
    assert.ok(Math.abs(r.ac - r.kpiAC) < 0.01, JSON.stringify(r));
  }));

test('reload keeps start and status date changes', () =>
  withPage(async (page) => {
    await page.click('#btn-tab-gantt');
    await page.fill('#gantt-start-date', '2027-02-01');
    await page.locator('#gantt-start-date').blur();
    await page.fill('#gantt-status-date', '2027-03-03');
    await page.locator('#gantt-status-date').blur();
    await page.reload();
    const state = await content(page);
    assert.equal(state.ganttStartDate, '2027-02-01');
    assert.equal(state.ganttStatusDate, '2027-03-03');
  }));

test('reload keeps a board that only has drawings', () =>
  withPage(async (page) => {
    await page.click('#btn-clear');
    await page.click('#tool-rect');
    await page.mouse.move(400, 300);
    await page.mouse.down();
    await page.mouse.move(600, 400);
    await page.mouse.up();
    const original = await content(page);
    assert.equal(original.strokes.length, 1);
    await page.reload();
    assert.deepEqual(await content(page), original);
  }));

test('reload keeps a cleared board empty', () =>
  withPage(async (page) => {
    await page.click('#btn-clear');
    await page.reload();
    const state = await content(page);
    assert.equal(state.stickyNotes.length, 0);
    assert.equal(state.projectName, 'Untitled Project');
  }));
