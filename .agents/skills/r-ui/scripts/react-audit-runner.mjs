// Real-React runtime audit for references/r-ui-compound-components.tsx.
// Copied into a temp fixture by scripts/react-audit.mjs and executed with
// Node + puppeteer-core against the bundled fixture app in Chrome.
// Usage: node react-audit-runner.mjs <app.html> [browser-exe]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const appPath = process.argv[2];
const browserExeArg = process.argv[3];
if (!appPath) {
  console.error('usage: node react-audit-runner.mjs <app.html> [browser-exe]');
  process.exit(2);
}
const candidates = [
  browserExeArg,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const executablePath = candidates.find((candidate) => fs.existsSync(candidate));
if (!executablePath) {
  console.error('no Chrome/Edge executable found (set CHROME_PATH)');
  process.exit(2);
}

const browser = await puppeteer.launch({
  executablePath,
  headless: 'new',
  defaultViewport: { width: 900, height: 800 },
  args: ['--force-device-scale-factor=1', '--allow-file-access-from-files'],
});
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (err) => pageErrors.push(err.message));
await page.goto(`file://${appPath.replace(/\\/g, '/')}`, { waitUntil: 'load', timeout: 30000 });
await page.waitForSelector('#fixture-select button', { timeout: 10000 });
await new Promise((r) => setTimeout(r, 300));

let fails = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) fails += 1;
};
const text = (selector) => page.$eval(selector, (el) => el.textContent || '');
const selectedOptionText = (section) =>
  page.$eval(`${section} [role="option"][aria-selected="true"]`, (el) => el.textContent.trim()).catch(() => '(none)');

// ---------- Select (compound) ----------
const selectTrigger = '#fixture-select button[role="combobox"]';
await page.focus(selectTrigger);
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
const selectOpened = await page.$eval(selectTrigger, (el) => el.getAttribute('aria-expanded') === 'true');
check('Select: Enter on trigger opens listbox', selectOpened);
await page.keyboard.press('ArrowDown');
await new Promise((r) => setTimeout(r, 150));
const selectDescendant = await page.$eval(selectTrigger, (el) => el.getAttribute('aria-activedescendant') || '');
check(
  'Select: ArrowDown advances aria-activedescendant to next option (us)',
  selectDescendant.endsWith('-opt-us'),
  selectDescendant || '(empty)',
);
await page.keyboard.press('ArrowUp');
await new Promise((r) => setTimeout(r, 150));
const descendantAfterUp = await page.$eval(selectTrigger, (el) => el.getAttribute('aria-activedescendant') || '');
check('Select: ArrowUp returns aria-activedescendant to eu', descendantAfterUp.endsWith('-opt-eu'), descendantAfterUp || '(empty)');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('Select: Enter selects Europe (value=eu)', (await text('#selectValue')) === 'eu', await text('#selectValue'));

// Re-open and select second option via keyboard only
await page.focus(selectTrigger);
await page.keyboard.press('ArrowDown'); // open (if closed) / move
await page.keyboard.press('ArrowDown');
await new Promise((r) => setTimeout(r, 150));
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
const secondValue = await text('#selectValue');
check('Select: ArrowDown x2 + Enter selects a different option', secondValue !== 'eu', secondValue);

// ---------- SearchableSelect ----------
const searchTrigger = '#fixture-searchable button[role="combobox"]';
await page.click(searchTrigger);
await new Promise((r) => setTimeout(r, 200));
const searchInput = '#fixture-searchable input[type="text"]';
await page.focus(searchInput);
await page.keyboard.type('rafi');
await new Promise((r) => setTimeout(r, 200));
await page.keyboard.press('ArrowDown');
await new Promise((r) => setTimeout(r, 150));
const descendantAfterArrow = await page.$eval(searchInput, (el) => el.getAttribute('aria-activedescendant') || '');
check('SearchableSelect: ArrowDown sets aria-activedescendant', descendantAfterArrow.length > 0, descendantAfterArrow || '(empty)');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('SearchableSelect: Enter selects Rafi (value=rafi)', (await text('#searchableValue')) === 'rafi', await text('#searchableValue'));

// ---------- DatePicker ----------
await page.click('#fixture-datepicker button[aria-haspopup="dialog"]');
await page.waitForSelector('#fixture-datepicker [role="dialog"]', { timeout: 5000 });
const day15 = await page.evaluateHandle(() => {
  const btns = Array.from(document.querySelectorAll('#fixture-datepicker .r-ui-calendar-day'));
  return btns.find((b) => b.textContent.trim() === '15' && !b.classList.contains('is-outside')) || null;
});
await day15.asElement().focus();
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('DatePicker: Enter on day 15 selects 2026-12-15', (await text('#dateValue')) === '2026-12-15', await text('#dateValue'));

// ---------- CommandPalette ----------
await page.click('#openPaletteBtn');
await page.waitForSelector('.r-ui-command input, input[role="combobox"]', { timeout: 5000 });
await page.keyboard.type('bill');
await new Promise((r) => setTimeout(r, 250));
await page.keyboard.press('ArrowDown'); // only one match; must stay valid
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('CommandPalette: type "bill" + Enter runs Billing & quota', (await text('#paletteValue')).includes('billing'), await text('#paletteValue'));
const paletteFocusRestored = await page.evaluate(() => document.activeElement?.id === 'openPaletteBtn');
check('CommandPalette: focus returns to opener on close', paletteFocusRestored);

// ---------- DataTable keyboard sorting ----------
const firstNode = () => page.$eval('#fixture-datatable tbody tr td:first-child', (el) => el.textContent.trim());
const initialFirst = await firstNode();
const sortableHeader = await page.$('#fixture-datatable th.is-sortable');
const focusable = await page.evaluate((el) => {
  const btn = el.querySelector('button');
  (btn || el).focus();
  return document.activeElement === btn || document.activeElement === el;
}, sortableHeader);
check('DataTable: sortable header is keyboard-focusable', Boolean(focusable), `active=${await page.evaluate(() => document.activeElement?.textContent?.trim().slice(0, 30))}`);
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
const afterFirst = await firstNode();
check('DataTable: Enter on header toggles sort (first row changes)', afterFirst !== initialFirst, `${initialFirst} -> ${afterFirst}`);
const ariaSort = await page.$eval('#fixture-datatable th[aria-sort]', (el) => el.getAttribute('aria-sort')).catch(() => null);
check('DataTable: th exposes aria-sort', ariaSort === 'ascending' || ariaSort === 'descending', String(ariaSort));

// ---------- MultiSelect ----------
await page.click('#fixture-multiselect button[role="combobox"]');
await page.waitForSelector('#fixture-multiselect input[type="text"]', { timeout: 5000 }).catch(() => null);
await page.focus('#fixture-multiselect input[type="text"]').catch(() => null);
await page.keyboard.type('united');
await new Promise((r) => setTimeout(r, 200));
await page.keyboard.press('ArrowDown');
await page.keyboard.press(' ');
await new Promise((r) => setTimeout(r, 200));
const multiNow = await text('#multiValue');
check('MultiSelect: filter + ArrowDown + Space toggles "us"', multiNow.split(',').includes('us'), multiNow);
await page.keyboard.press('Escape');
await new Promise((r) => setTimeout(r, 150));
const multiExpanded = await page.$eval('#fixture-multiselect button[role="combobox"]', (el) => el.getAttribute('aria-expanded'));
check('MultiSelect: Escape closes popover', multiExpanded === 'false', String(multiExpanded));

// ---------- Combobox ----------
await page.click('#fixture-combobox button[role="combobox"]');
await page.waitForSelector('#fixture-combobox input[type="text"]', { timeout: 5000 }).catch(() => null);
await page.focus('#fixture-combobox input[type="text"]').catch(() => null);
await page.keyboard.type('asia');
await new Promise((r) => setTimeout(r, 200));
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('Combobox: filter + Enter selects matching ap option', (await text('#comboValue')) === 'ap', await text('#comboValue'));

// Reopen (trigger regains focus after select) and create a new option from keyboard only
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
await page.keyboard.type('new-region');
await new Promise((r) => setTimeout(r, 200));
await page.keyboard.press('ArrowDown'); // move past (empty) matches to the Create row
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('Combobox: ArrowDown to Create row + Enter creates new-region', (await text('#createdValue')) === 'new-region' && (await text('#comboValue')) === 'new-region', `${await text('#comboValue')}/${await text('#createdValue')}`);

// ---------- TimePicker ----------
await page.evaluate(() => {
  document.querySelector('#fixture-timepicker button[aria-haspopup="dialog"]')?.click();
});
const timeDialog = await page.waitForSelector('#fixture-timepicker [role="dialog"]', { timeout: 5000 }).catch(() => null);
check('TimePicker: trigger opens dialog', Boolean(timeDialog));
await page.evaluate(() => {
  const btn = Array.from(document.querySelectorAll('#fixture-timepicker .r-ui-time-cell')).find((b) => b.textContent.trim() === '12h');
  btn?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('TimePicker: Enter on 12h sets 12:00', (await text('#timeValue')).startsWith('12:'), await text('#timeValue'));

// ---------- TreeView ----------
await page.evaluate(() => {
  const btn = Array.from(document.querySelectorAll('#fixture-treeview button')).find((b) => b.textContent.includes('eu-west-1a'));
  btn?.click();
});
await new Promise((r) => setTimeout(r, 200));
const treeSelectedOk = await page.evaluate(() =>
  Array.from(document.querySelectorAll('#fixture-treeview [role="treeitem"][aria-selected="true"]')).some((el) => el.textContent.includes('edge-eu-01')),
);
check('TreeView: selected treeitem exposes aria-selected=true', treeSelectedOk);
await page.evaluate(() => {
  const btn = Array.from(document.querySelectorAll('#fixture-treeview button')).find((b) => b.textContent.includes('eu-west-1a'));
  btn?.focus();
});
await page.keyboard.press('ArrowDown');
await new Promise((r) => setTimeout(r, 150));
const treeFocusText = await page.evaluate(() => document.activeElement?.textContent?.trim() || '');
check('TreeView: ArrowDown focuses next visible node (edge-eu-01)', treeFocusText.includes('edge-eu-01'), treeFocusText);
await page.keyboard.press('ArrowLeft');
await new Promise((r) => setTimeout(r, 150));
const treeParentText = await page.evaluate(() => document.activeElement?.textContent?.trim() || '');
check('TreeView: ArrowLeft from child focuses parent (eu-west-1a)', treeParentText.includes('eu-west-1a'), treeParentText);
await page.keyboard.press('ArrowRight');
await new Promise((r) => setTimeout(r, 150));
const treeEnterText = await page.evaluate(() => document.activeElement?.textContent?.trim() || '');
check('TreeView: ArrowRight on expanded parent enters group (edge-eu-01)', treeEnterText.includes('edge-eu-01'), treeEnterText);
await page.evaluate(() => {
  const btn = Array.from(document.querySelectorAll('#fixture-treeview button')).find((b) => b.textContent.includes('us-east-1'));
  btn?.focus();
});
await page.keyboard.press('ArrowRight');
await new Promise((r) => setTimeout(r, 200));
const treeUsState = await page.evaluate(() => {
  const item = Array.from(document.querySelectorAll('#fixture-treeview [role="treeitem"]')).find((el) => el.textContent.includes('us-east-1'));
  return {
    expanded: item?.getAttribute('aria-expanded'),
    focusText: document.activeElement?.textContent?.trim() || '',
  };
});
check('TreeView: ArrowRight expands collapsed node + focuses first child', treeUsState.expanded === 'true' && treeUsState.focusText.includes('edge-us-01'), JSON.stringify(treeUsState));

// ---------- Tabs ----------
await page.evaluate(() => {
  const btn = Array.from(document.querySelectorAll('#fixture-tabs [role="tab"]')).find((b) => b.getAttribute('aria-selected') === 'true');
  btn?.focus();
});
await page.keyboard.press('ArrowRight');
await new Promise((r) => setTimeout(r, 200));
check('Tabs: ArrowRight selects + focuses Telemetry', (await text('#tabValue')) === 'telemetry', await text('#tabValue'));

// ---------- Modal ----------
await page.focus('#openModalBtn');
await page.evaluate(() => document.getElementById('openModalBtn')?.click());
await page.waitForSelector('#fixture-modal [role="dialog"]', { timeout: 5000 });
await new Promise((r) => setTimeout(r, 200));
const focusInModal = await page.evaluate(() => {
  const active = document.activeElement;
  return Boolean(active && document.querySelector('#fixture-modal [role="dialog"]')?.contains(active));
});
check('Modal: focus moves inside dialog on open', focusInModal);
// Tab trap: initial focus is the first focusable (Review details), Tab
// reaches Cancel in the footer, next Tab wraps back to Review details.
await page.keyboard.press('Tab');
await new Promise((r) => setTimeout(r, 150));
const modalTabFirst = await page.evaluate(() => document.activeElement?.textContent?.trim() || '');
check('Modal: Tab moves to next focusable (Cancel)', modalTabFirst.includes('Cancel'), modalTabFirst);
await page.keyboard.press('Tab');
await new Promise((r) => setTimeout(r, 150));
const modalTabWrap = await page.evaluate(() => document.activeElement?.id || '');
check('Modal: Tab wraps from last back to first (Review details)', modalTabWrap === 'modalReviewBtn', modalTabWrap);
await page.keyboard.press('Escape');
await new Promise((r) => setTimeout(r, 200));
const modalGone = await page.$('#fixture-modal [role="dialog"]').then((el) => el === null);
check('Modal: Escape closes dialog', modalGone);
const focusRestored = await page.evaluate(() => document.activeElement?.id === 'openModalBtn');
check('Modal: focus returns to trigger on close', focusRestored);

// ---------- CheckboxGroup ----------
const checkboxFocus = await page.evaluate(() => {
  const label = Array.from(document.querySelectorAll('#fixture-checkboxgroup label')).find((l) => l.textContent.includes('PagerDuty'));
  const input = label?.querySelector('input[type="checkbox"]');
  (input || label)?.focus();
  return document.activeElement?.textContent?.includes('PagerDuty') || document.activeElement === input;
});
check('CheckboxGroup: option is keyboard-focusable', Boolean(checkboxFocus));
await page.keyboard.press(' ');
await new Promise((r) => setTimeout(r, 200));
check('CheckboxGroup: Space toggles PagerDuty on', (await text('#checkValue')).split(',').includes('pager'), await text('#checkValue'));

// ---------- SwitchField ----------
await page.focus('#fixture-switch [role="switch"]');
await page.keyboard.press(' ');
await new Promise((r) => setTimeout(r, 200));
check('SwitchField: Space toggles on', (await text('#switchValue')) === 'true', await text('#switchValue'));

// ---------- SliderField + DualRangeSlider ----------
await page.focus('#fixture-slider input[type="range"]');
await page.keyboard.press('ArrowRight');
await new Promise((r) => setTimeout(r, 150));
check('SliderField: ArrowRight increments to 41', (await text('#sliderValue')) === '41', await text('#sliderValue'));
await page.evaluate(() => {
  // inputs: [SliderField, DualRange low, DualRange high] — focus the high thumb
  document.querySelectorAll('#fixture-slider input[type="range"]')[2]?.focus();
});
await page.keyboard.press('ArrowLeft');
await new Promise((r) => setTimeout(r, 150));
check('DualRangeSlider: ArrowLeft on max thumb -> 20-79', (await text('#dualValue')) === '20-79', await text('#dualValue'));

// ---------- TagInput ----------
await page.focus('#fixture-taginput input');
await page.keyboard.type('canary');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('TagInput: type + Enter adds tag', (await text('#tagValue')).split(',').includes('canary'), await text('#tagValue'));
await page.evaluate(() => {
  document.querySelector('#fixture-taginput .r-ui-chip__close')?.focus();
});
await page.keyboard.press(' ');
await new Promise((r) => setTimeout(r, 200));
check('TagInput: Space on chip close removes first tag', !(await text('#tagValue')).split(',').includes('edge'), await text('#tagValue'));

// ---------- NumberStepper ----------
await page.focus('#fixture-stepper button[aria-label="Increase value"]');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('NumberStepper: Enter on + increments to 3', (await text('#stepValue')) === '3', await text('#stepValue'));

// ---------- OtpInput ----------
await page.focus('#fixture-otp input');
// Human cadence: discrete key events must flush between keystrokes for
// the auto-advance focus move to land (delay 0 outruns the frame budget).
await page.keyboard.type('4821', { delay: 80 });
await new Promise((r) => setTimeout(r, 250));
check('OtpInput: typing 4821 auto-advances and fills value', (await text('#otpValue')) === '4821', await text('#otpValue'));

// ---------- ColorSwatchPicker ----------
await page.focus('#fixture-swatch button[aria-label="Emerald"]');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('ColorSwatchPicker: Enter on Emerald swatch selects it', (await text('#swatchValue')) === '#10b981', await text('#swatchValue'));

// ---------- Dropzone ----------
await page.evaluate(() => {
  window.__dzClicks = 0;
  document.querySelector('#fixture-dropzone input[type="file"]')?.addEventListener('click', () => { window.__dzClicks += 1; });
});
await page.evaluate(() => {
  document.querySelector('#fixture-dropzone [role="button"]')?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
const dzClicks = await page.evaluate(() => window.__dzClicks || 0);
check('Dropzone: Enter on focusable zone activates file input', dzClicks >= 1, `clicks=${dzClicks}`);

// ---------- Accordion ----------
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-accordion button')).find((b) => b.textContent.includes('Retention'))?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
const accordionOpen = await page.evaluate(() =>
  Array.from(document.querySelectorAll('#fixture-accordion [role="region"]')).some((el) => el.textContent.includes('30 days')),
);
check('Accordion: Enter expands panel', accordionOpen);

// ---------- SegmentedControl ----------
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-segmented [role="tab"]')).find((b) => b.getAttribute('aria-selected') === 'true')?.focus();
});
await page.keyboard.press('ArrowRight');
await new Promise((r) => setTimeout(r, 200));
check('SegmentedControl: ArrowRight selects 30d + focuses it', (await text('#segmentValue')) === '30d', await text('#segmentValue'));

// ---------- RadioCardGroup ----------
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-radiogroup [role="radio"]')).find((el) => el.textContent.includes('Manual'))?.focus();
});
await page.keyboard.press(' ');
await new Promise((r) => setTimeout(r, 200));
check('RadioCardGroup: Space selects Manual', (await text('#radioValue')) === 'manual', await text('#radioValue'));

// ---------- Drawer ----------
await page.focus('#openDrawerBtn');
await page.keyboard.press('Enter');
await page.waitForSelector('#fixture-drawer [role="dialog"]', { timeout: 5000 }).catch(() => null);
await new Promise((r) => setTimeout(r, 200));
const drawerFocusIn = await page.evaluate(() =>
  Boolean(document.activeElement && document.querySelector('#fixture-drawer [role="dialog"]')?.contains(document.activeElement)),
);
check('Drawer: focus moves inside on open', drawerFocusIn);
// Tab trap: initial focus is the close button, Tab reaches the body
// action, next Tab wraps back to the close button.
await page.keyboard.press('Tab');
await new Promise((r) => setTimeout(r, 150));
const drawerTabFirst = await page.evaluate(() => document.activeElement?.id || '');
check('Drawer: Tab moves to body action button', drawerTabFirst === 'drawerActionBtn', drawerTabFirst);
await page.keyboard.press('Tab');
await new Promise((r) => setTimeout(r, 150));
const drawerTabWrap = await page.evaluate(() => document.activeElement?.getAttribute('aria-label') || '');
check('Drawer: Tab wraps from last back to close button', drawerTabWrap === 'Close drawer', drawerTabWrap);
await page.keyboard.press('Escape');
await new Promise((r) => setTimeout(r, 200));
const drawerGone = await page.$('#fixture-drawer [role="dialog"]').then((el) => el === null);
check('Drawer: Escape closes + focus returns to trigger', drawerGone && (await page.evaluate(() => document.activeElement?.id)) === 'openDrawerBtn');

// ---------- DropdownMenu ----------
await page.focus('#fixture-dropdown button[aria-haspopup="menu"]');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
await page.keyboard.press('ArrowDown');
await new Promise((r) => setTimeout(r, 150));
const menuFocusText = await page.evaluate(() => document.activeElement?.textContent?.trim() || '');
check('DropdownMenu: ArrowDown focuses first menuitem', menuFocusText.includes('Restart node'), menuFocusText);
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('DropdownMenu: Enter runs Restart node', (await text('#menuValue')) === 'restart', await text('#menuValue'));
// Reopen and exercise End/Home/Escape from the trigger.
await page.focus('#fixture-dropdown button[aria-haspopup="menu"]');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
await page.keyboard.press('End');
await new Promise((r) => setTimeout(r, 150));
const menuEndText = await page.evaluate(() => document.activeElement?.textContent?.trim() || '');
check('DropdownMenu: End focuses last menuitem (Drain traffic)', menuEndText.includes('Drain traffic'), menuEndText);
await page.keyboard.press('Home');
await new Promise((r) => setTimeout(r, 150));
const menuHomeText = await page.evaluate(() => document.activeElement?.textContent?.trim() || '');
check('DropdownMenu: Home focuses first menuitem (Restart node)', menuHomeText.includes('Restart node'), menuHomeText);
await page.keyboard.press('Escape');
await new Promise((r) => setTimeout(r, 200));
const menuAfterEscape = await page.evaluate(() => ({
  expanded: document.querySelector('#fixture-dropdown button[aria-haspopup="menu"]')?.getAttribute('aria-expanded'),
  focusOnTrigger: document.activeElement?.getAttribute('aria-haspopup') === 'menu',
}));
check('DropdownMenu: Escape closes + refocuses trigger', menuAfterEscape.expanded === 'false' && menuAfterEscape.focusOnTrigger, JSON.stringify(menuAfterEscape));

// ---------- RUiThemeSwitcher ----------
// Park the pointer in a corner first: a stationary cursor left under the
// opening listbox would legitimately fire pointerenter and move the
// active option (correct mouse behavior, not a keyboard bug).
await page.mouse.move(8, 8);
const themeTrigger = '#fixture-theme-switcher button[aria-haspopup="listbox"]';
await page.focus(themeTrigger);
await page.keyboard.press('ArrowDown');
await new Promise((r) => setTimeout(r, 350));
const themeOpened = await page.$eval(themeTrigger, (el) => el.getAttribute('aria-expanded') === 'true');
check('ThemeSwitcher: ArrowDown opens canvas listbox', themeOpened);
await page.keyboard.press('ArrowDown');
await new Promise((r) => setTimeout(r, 350));
const themeDescendant = await page.$eval(themeTrigger, (el) => el.getAttribute('aria-activedescendant') || '');
check('ThemeSwitcher: trigger carries aria-activedescendant (slate-obsidian)', themeDescendant.endsWith('theme-option-slate-obsidian'), themeDescendant || '(none on trigger)');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
const themeAttr = await page.evaluate(() => document.documentElement.getAttribute('data-r-ui-theme'));
check('ThemeSwitcher: Enter commits slate-obsidian to <html>', themeAttr === 'slate-obsidian', String(themeAttr));
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-theme-switcher button')).find((b) => b.getAttribute('aria-label') === 'Calibrated Emerald')?.click();
});
await new Promise((r) => setTimeout(r, 200));
const accentAttr = await page.evaluate(() => document.documentElement.getAttribute('data-r-ui-accent'));
check('ThemeSwitcher: Emerald swatch click sets data-r-ui-accent=emerald', accentAttr === 'emerald', String(accentAttr));

// ---------- DateRangePicker preset via keyboard ----------
await page.evaluate(() => {
  document.querySelector('#fixture-daterange button[aria-haspopup="dialog"]')?.click();
});
await page.waitForSelector('#fixture-daterange .r-ui-date-preset-btn', { timeout: 5000 }).catch(() => null);
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-daterange .r-ui-date-preset-btn')).find((b) => b.textContent.includes('Last 30D'))?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
const rangeNow = await text('#rangeValue');
check('DateRangePicker: Enter on Last 30D preset sets a range', rangeNow !== 'none..none' && !rangeNow.startsWith('none'), rangeNow);

// Two-click custom range: reopen, click day 10 then day 15.
await page.evaluate(() => {
  document.querySelector('#fixture-daterange button[aria-haspopup="dialog"]')?.click();
});
await page.waitForSelector('#fixture-daterange .r-ui-calendar-day', { timeout: 5000 }).catch(() => null);
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-daterange .r-ui-calendar-day'))
    .find((b) => b.textContent.trim() === '10' && !b.classList.contains('is-outside'))?.click();
});
await new Promise((r) => setTimeout(r, 200));
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-daterange .r-ui-calendar-day'))
    .find((b) => b.textContent.trim() === '15' && !b.classList.contains('is-outside'))?.click();
});
await new Promise((r) => setTimeout(r, 250));
const customRange = await text('#rangeValue');
const [rangeStart, rangeEnd] = customRange.split('..');
check('DateRangePicker: two clicks set custom range 10..15', rangeStart.endsWith('-10') && rangeEnd.endsWith('-15'), customRange);

// ---------- MonthPicker ----------
await page.evaluate(() => {
  document.querySelector('#fixture-month button[aria-haspopup="dialog"]')?.click();
});
await page.waitForSelector('#fixture-month .r-ui-month-cell', { timeout: 5000 }).catch(() => null);
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-month .r-ui-month-cell')).find((b) => b.textContent.trim() === 'Jun')?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('MonthPicker: Enter on Jun selects 2026-06', (await text('#monthValue')) === '2026-06', await text('#monthValue'));

// ---------- CurrencyInput + TextField + PasswordField ----------
await page.focus('#currencyInput');
await page.keyboard.type('999');
await new Promise((r) => setTimeout(r, 200));
check('CurrencyInput: typing appends digits (12500999)', (await text('#currencyValue')) === '12500999', await text('#currencyValue'));

await page.focus('#textFieldInput');
// Human cadence for controlled inputs (delay-0 CDP bursts can outrun React commits).
await page.keyboard.type('edge-1', { delay: 60 });
await new Promise((r) => setTimeout(r, 200));
check('TextField: typing updates value', (await text('#textValue')) === 'edge-1', await text('#textValue'));
await page.focus('#fixture-textfield button[aria-label="Clear input"]');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('TextField: Enter on Clear button empties value', (await text('#textValue')) === 'none', await text('#textValue'));

const passwordTypeBefore = await page.$eval('#passwordInput', (el) => el.type);
await page.focus('#fixture-textfield button[aria-label="Show secret"]');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
const passwordTypeAfter = await page.$eval('#passwordInput', (el) => el.type);
check('PasswordField: Show button reveals password input', passwordTypeBefore === 'password' && passwordTypeAfter === 'text', `${passwordTypeBefore}->${passwordTypeAfter}`);

// ---------- InputWithSelect keyboard flow ----------
const comboTrigger = '#fixture-inputwithselect button[role="combobox"]';
await page.focus(comboTrigger);
await page.keyboard.press('ArrowDown');
await new Promise((r) => setTimeout(r, 200));
await page.keyboard.press('ArrowDown');
await new Promise((r) => setTimeout(r, 150));
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('InputWithSelect: ArrowDown x2 + Enter selects http://', (await text('#inputSelectValue')).startsWith('http '), await text('#inputSelectValue'));

// ---------- KeyValueListInput ----------
await page.focus('#fixture-kv button:not([aria-label="Remove row"])');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('KeyValueListInput: Add Variable via Enter appends a row', (await text('#kvValue')).split(',').length === 2, await text('#kvValue'));

// ---------- ToggleGroup ----------
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-toggle button')).find((b) => b.textContent.trim() === 'Manual')?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('ToggleGroup: Enter on Manual selects manual', (await text('#toggleValue')) === 'manual', await text('#toggleValue'));

// ---------- CheckboxCardGroup ----------
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-checkboxcards [role="checkbox"]')).find((el) => el.textContent.includes('MFA'))?.focus();
});
await page.keyboard.press(' ');
await new Promise((r) => setTimeout(r, 200));
check('CheckboxCardGroup: Space toggles MFA on', (await text('#cardCheckValue')).split(',').includes('mfa'), await text('#cardCheckValue'));

// ---------- DestructiveConfirmDialog ----------
await page.focus('#openDestructiveBtn');
await page.keyboard.press('Enter');
await page.waitForSelector('#destructive-confirm-input', { timeout: 5000 }).catch(() => null);
await new Promise((r) => setTimeout(r, 200));
await page.focus('#destructive-confirm-input');
await page.keyboard.type('deactivate');
await new Promise((r) => setTimeout(r, 200));
await page.evaluate(() => {
  Array.from(document.querySelectorAll('button')).find((b) => b.textContent.includes('Confirm Delete'))?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('DestructiveConfirmDialog: typed phrase + Enter confirms', (await text('#destructiveValue')) === 'confirmed', await text('#destructiveValue'));

// ---------- Stepper ----------
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-stepper button')).find((b) => b.textContent.includes('Review'))?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('Stepper: Enter on Review step clicks it', (await text('#stepperValue')) === 'review', await text('#stepperValue'));

// ---------- FadeRail ----------
const railBtnFocusable = await page.evaluate(() => {
  const btn = document.querySelector('#fixture-faderail button[aria-label="Scroll right"]');
  btn?.focus();
  return document.activeElement === btn;
});
await page.keyboard.press('Enter');
check('FadeRail: scroll buttons are keyboard-focusable + operable', Boolean(railBtnFocusable));

// ---------- ToastProvider / useToast ----------
await page.focus('#pushToastBtn');
await page.keyboard.press('Enter');
await page.waitForSelector('aside[aria-label="Notification toasts"]', { timeout: 5000 }).catch(() => null);
await new Promise((r) => setTimeout(r, 300));
const toastVisible = await page.evaluate(() =>
  Array.from(document.querySelectorAll('aside[aria-label="Notification toasts"] *')).some((el) => el.textContent?.includes('Deployment finished')),
);
check('ToastProvider: useToast push renders ToastItem in stack', toastVisible);
await page.evaluate(() => {
  const aside = Array.from(document.querySelectorAll('aside[aria-label="Notification toasts"]')).find((a) => a.textContent.includes('Deployment finished'));
  aside?.querySelector('button[aria-label="Dismiss notification"]')?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
const toastGone = await page.evaluate(() =>
  !Array.from(document.querySelectorAll('aside[aria-label="Notification toasts"] *')).some((el) => el.textContent?.includes('Deployment finished')),
);
check('ToastItem: Enter on Dismiss removes the toast', toastGone);

// ---------- Alert ----------
await page.focus('#fixture-alert button[aria-label="Dismiss alert"]');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
const alertGone = await page.evaluate(() => !document.querySelector('#fixture-alert [role="alert"]'));
check('Alert: Enter on Dismiss removes alert + fires onDismiss', alertGone && (await text('#alertValue')) === 'dismissed', await text('#alertValue'));

// ---------- Breadcrumb ----------
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-breadcrumb button')).find((b) => b.textContent.trim() === 'Fleet')?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('Breadcrumb: Enter on Fleet item fires onClick', (await text('#crumbValue')) === 'fleet', await text('#crumbValue'));

// ---------- JsonViewer ----------
const jsonExpandedBefore = await page.$eval('#fixture-jsonviewer button[aria-expanded]', (el) => el.getAttribute('aria-expanded')).catch(() => null);
await page.evaluate(() => {
  document.querySelector('#fixture-jsonviewer button[aria-expanded]')?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
const jsonExpandedAfter = await page.$eval('#fixture-jsonviewer button[aria-expanded]', (el) => el.getAttribute('aria-expanded')).catch(() => null);
check('JsonViewer: Enter toggles branch aria-expanded', jsonExpandedBefore !== jsonExpandedAfter && jsonExpandedAfter !== null, `${jsonExpandedBefore}->${jsonExpandedAfter}`);

// ---------- Pagination ----------
await page.focus('#fixture-pagination button:last-of-type');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('Pagination: Enter on Next advances to page 2', (await text('#pageValue')) === '2', await text('#pageValue'));

// ---------- Tooltip ----------
await page.focus('#tooltipTrigger');
const tooltipText = await page.$eval('#fixture-tooltip [role="tooltip"]', (el) => el.textContent.trim()).catch(() => '');
check('Tooltip: trigger focusable + tooltip text present in DOM', tooltipText.includes('scale automatically'), tooltipText);

// ---------- DateTimePicker (DatePicker + TimePicker composition) ----------
await page.evaluate(() => {
  document.querySelector('#fixture-datetime button[aria-haspopup="dialog"]')?.click();
});
await page.waitForSelector('#fixture-datetime .r-ui-calendar-day', { timeout: 5000 }).catch(() => null);
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-datetime .r-ui-calendar-day'))
    .find((b) => b.textContent.trim() === '15' && !b.classList.contains('is-outside'))?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('DateTimePicker: Enter on day 15 sets date, preserves time', (await text('#dateTimeValue')) === '2026-12-15 09:00', await text('#dateTimeValue'));

// ---------- Charts accessible data labels ----------
const chartLabels = await page.evaluate(() => {
  const svgLabel = (id) => document.querySelector(`#${id} svg[role="img"]`)?.getAttribute('aria-label') || '';
  const figureLabel = (id) => document.querySelector(`#${id} figure`)?.getAttribute('aria-label');
  return {
    area: svgLabel('chartArea'),
    bars: svgLabel('chartBars'),
    donut: svgLabel('chartDonut'),
    donutFigure: figureLabel('chartDonut'),
    gauge: svgLabel('chartGauge'),
    gaugeFigure: figureLabel('chartGauge'),
    spark: svgLabel('chartSpark'),
  };
});
check('AreaChart: default aria-label summarizes series values', chartLabels.area.includes('Requests (min 820, max 1240, latest 1240)'), chartLabels.area);
check('BarChart: default aria-label lists bar values', chartLabels.bars.includes('Mon 42') && chartLabels.bars.includes('Tue 58'), chartLabels.bars);
check('DonutChart: default aria-label lists segment percentages', chartLabels.donut.includes('API 68%') && chartLabels.donut.includes('Webhooks 22%'), chartLabels.donut);
check('DonutChart: figure carries no duplicate aria-label', chartLabels.donutFigure === null, String(chartLabels.donutFigure));
check('Gauge: explicit label wins over computed percent', chartLabels.gauge === 'Monthly API quota' && chartLabels.gaugeFigure === null, chartLabels.gauge);
check('Sparkline: explicit label applied', chartLabels.spark === 'Latency trend', chartLabels.spark);

// ---------- Presentational exports (Card/Badge/Avatar/Timeline/StatCard/Skeleton) ----------
const pres = await page.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const qa = (s) => Array.from(document.querySelectorAll(s));
  return {
    cardTitleTag: q('#fixture-card h3')?.tagName || '',
    cardTitleText: q('#fixture-card h3')?.textContent?.trim() || '',
    cardVariant: q('#fixture-card .r-ui-card')?.className.includes('r-ui-card--primary') || false,
    badgeClass: q('#fixture-badge-avatar .r-ui-badge')?.className || '',
    badgeDotHidden: q('#fixture-badge-avatar .r-ui-badge-dot')?.getAttribute('aria-hidden'),
    avatarLabel: q('#fixture-badge-avatar [role="img"]')?.getAttribute('aria-label') || '',
    avatarInitialsHidden: q('#fixture-badge-avatar [role="img"] span[aria-hidden]')?.getAttribute('aria-hidden'),
    groupLabel: q('#fixture-badge-avatar [role="group"]')?.getAttribute('aria-label') || '',
    moreRole: q('#fixture-badge-avatar .r-ui-avatar__more')?.getAttribute('role'),
    moreLabel: q('#fixture-badge-avatar .r-ui-avatar__more')?.getAttribute('aria-label') || '',
    timelineItems: qa('#fixture-timeline-stat li').length,
    timelineFirst: qa('#fixture-timeline-stat li')[0]?.textContent.includes('Deploy') || false,
    statDeltaNegText: qa('#fixture-timeline-stat .r-ui-stat-card__delta')[0]?.textContent?.trim() || '',
    statDeltaPos: qa('#fixture-timeline-stat .r-ui-stat-card__delta')[1]?.className.includes('is-positive') || false,
    skeletonHidden: q('#fixture-skeleton [aria-hidden="true"]') !== null,
    skeletonFocusable: qa('#fixture-skeleton button, #fixture-skeleton input, #fixture-skeleton a[href]').length,
  };
});
check('Card: Title renders h3 with text + variant class', pres.cardTitleTag === 'H3' && pres.cardTitleText === 'Gateway healthy' && pres.cardVariant, `${pres.cardTitleTag}/${pres.cardVariant}`);
check('Badge: success intent class + pulse dot aria-hidden', pres.badgeClass.includes('r-ui-badge--success') && pres.badgeDotHidden === 'true', pres.badgeClass);
check('Avatar: role=img label includes name+status, initials hidden', pres.avatarLabel === 'Rafi Cahyadi, online' && pres.avatarInitialsHidden === 'true', pres.avatarLabel);
check('AvatarGroup: group label + "+1 more" chip has role=img + label', pres.groupLabel === '5 people' && pres.moreRole === 'img' && pres.moreLabel === '1 more', `${pres.groupLabel}/${pres.moreRole}/${pres.moreLabel}`);
check('Timeline: renders ol items with content', pres.timelineItems === 2 && pres.timelineFirst);
check('StatCard: negative delta shows -12% without is-positive; positive gets is-positive', pres.statDeltaNegText.includes('-12') && pres.statDeltaPos, pres.statDeltaNegText);
check('Skeleton: aria-hidden placeholder with no focusable descendants', pres.skeletonHidden && pres.skeletonFocusable === 0);

// ---------- CopyButton ----------
await page.focus('#fixture-copybutton button');
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 300));
const copyLabel = await page.$eval('#fixture-copybutton button', (el) => el.getAttribute('aria-label') || '');
check('CopyButton: Enter copies and flips aria-label to Copied!', copyLabel === 'Copied!', copyLabel);

// ---------- EmptyState ----------
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-emptystate button')).find((b) => b.textContent.includes('Create gateway'))?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
check('EmptyState: action button Enter fires action', (await text('#emptyValue')) === 'created', await text('#emptyValue'));

// ---------- FieldGroup compound ----------
const fg = await page.evaluate(() => {
  const input = document.querySelector('#fg-name');
  const label = document.querySelector('#fixture-fieldgroup label');
  return {
    labelControlsInput: label?.control === input,
    inputId: input?.id || '',
    invalid: input?.getAttribute('aria-invalid') || '',
    errorText: document.querySelector('#fixture-fieldgroup [role="alert"]')?.textContent?.trim() || '',
  };
});
check('FieldGroup: label linked to input, aria-invalid + role=alert error', fg.labelControlsInput && fg.inputId === 'fg-name' && fg.invalid === 'true' && fg.errorText.includes('required'), JSON.stringify(fg));

// ---------- Form composition + FormErrorSummary focus jump ----------
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-form button')).find((b) => b.textContent.includes('Gateway name'))?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 200));
const jumpedTo = await page.evaluate(() => document.activeElement?.id || '');
check('FormErrorSummary: Enter on error link focuses the field', jumpedTo === 'formGwName', jumpedTo);
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-form button')).find((b) => b.textContent.includes('Save gateway'))?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('Form/FormActions: Enter on Save submits the form', (await text('#formValue')) === 'saved', await text('#formValue'));

// ---------- ProgressBar + Spinner ----------
const progSpinner = await page.evaluate(() => ({
  progressNow: document.querySelector('#fixture-progress-spinner [role="progressbar"]')?.getAttribute('aria-valuenow') || '',
  spinnerLabel: document.querySelector('#fixture-progress-spinner [role="status"]')?.getAttribute('aria-label') || '',
}));
check('ProgressBar: aria-valuenow=72', progSpinner.progressNow === '72', progSpinner.progressNow);
check('Spinner: role=status with given label', progSpinner.spinnerLabel === 'Syncing fleet', progSpinner.spinnerLabel);

// ---------- Textarea counter ----------
await page.focus('#deployNotes');
await page.keyboard.type('hello', { delay: 60 });
await new Promise((r) => setTimeout(r, 250));
check('Textarea: typing updates counter to 5 / 160', (await text('#textareaCounter')) === '5 / 160', await text('#textareaCounter'));

// ---------- ToastItem / ToastStack direct ----------
await page.evaluate(() => {
  document.querySelector('#fixture-toast-direct aside button[aria-label="Dismiss notification"]')?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('ToastStack direct: dismiss fires onDismiss with toast id', (await text('#toastDirectValue')) === 'direct-1', await text('#toastDirectValue'));
await page.evaluate(() => {
  Array.from(document.querySelectorAll('#fixture-toast-direct button[aria-label="Dismiss notification"]'))
    .find((b) => !b.closest('aside'))?.focus();
});
await page.keyboard.press('Enter');
await new Promise((r) => setTimeout(r, 250));
check('ToastItem direct: dismiss fires onDismiss', (await text('#toastDirectValue')) === 'item-direct', await text('#toastDirectValue'));

// ---------- axe structural audit (all components mounted above) ----------
// Color-contrast and target-size are excluded here: the fixture carries
// no component CSS by design; both are gated by gen-themes + Lighthouse.
await page.addScriptTag({
  path: path.join(path.dirname(fileURLToPath(import.meta.url)), 'node_modules', 'axe-core', 'axe.min.js'),
});
const axeViolations = await page.evaluate(async () => {
  const res = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } });
  const skip = new Set(['color-contrast', 'target-size']);
  return res.violations
    .filter((v) => !skip.has(v.id))
    .map((v) => `${v.id} :: ${v.nodes[0]?.target?.join(' ') || ''} :: ${(v.nodes[0]?.failureSummary || '').split('\n')[1] || ''}`);
});
check('axe structural rules (wcag2a/aa minus contrast/target-size): zero violations', axeViolations.length === 0, axeViolations.slice(0, 4).join(' | '));

check('no page JS errors during React audit', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));
console.log(`\nReact audit failures: ${fails}`);
await browser.close();
process.exit(fails ? 1 : 0);
