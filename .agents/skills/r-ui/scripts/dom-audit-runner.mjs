// DOM runtime audit for references/examples/r-ui-showcase.html.
// Copied into a temp fixture by scripts/dom-audit.mjs and executed with
// Node + jsdom. Usage: node runner.mjs <absolute-path-to-showcase.html>
import { JSDOM, VirtualConsole } from 'jsdom';

const showcasePath = process.argv[2];
if (!showcasePath) {
  console.error('usage: node dom-audit-runner.mjs <showcase.html path>');
  process.exit(2);
}

const errors = [];
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', (e) => errors.push(`jsdomError: ${e.detail?.message || e.message}`));
virtualConsole.on('error', (msg) => errors.push(`console.error: ${msg}`));

const dom = await JSDOM.fromFile(showcasePath, {
  resources: 'usable',
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  virtualConsole,
});
const { window } = dom;
const { document } = window;
await new Promise((resolve) => {
  if (document.readyState === 'complete') resolve();
  else window.addEventListener('load', resolve);
});
await new Promise((r) => setTimeout(r, 300));

let fails = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) fails += 1;
};
const $ = (id) => document.getElementById(id);
const key = (el, k) => el.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const rowNode = (i) => document.querySelectorAll('#showcaseTableBody tr')[i]?.textContent || '';

check('page loads without JS errors', errors.length === 0, errors.slice(0, 3).join(' | '));

// ---- DataTable ----
const tbody = $('showcaseTableBody');
check('DataTable initial render: 4 rows, first edge-eu-01', tbody.children.length === 4 && rowNode(0).includes('edge-eu-01'), `rows=${tbody.children.length}`);
const sortBtn = document.querySelector('[data-sort-btn="p95"]');
sortBtn.click();
check('DataTable sort p95 asc -> edge-us-01 first (96ms)', rowNode(0).includes('edge-us-01'));
check('DataTable aria-sort ascending on p95 th', sortBtn.closest('th').getAttribute('aria-sort') === 'ascending');
sortBtn.click();
check('DataTable sort p95 desc -> batch-runner-03 first (320ms)', rowNode(0).includes('batch-runner-03'));
check('DataTable aria-sort descending', sortBtn.closest('th').getAttribute('aria-sort') === 'descending');
$('showcasePageNext').click();
check('DataTable pagination -> Page 2 of 2', $('showcasePageLabel').textContent === 'Page 2 of 2', $('showcasePageLabel').textContent);
$('showcasePagePrev').click();
check('DataTable pagination back -> Page 1 of 2', $('showcasePageLabel').textContent === 'Page 1 of 2');
document.querySelector('[data-table-filter="Degraded"]').click();
check('DataTable filter Degraded -> 2 rows', tbody.children.length === 2, `rows=${tbody.children.length}`);
const search = $('showcaseTableSearch');
search.value = 'zzz';
search.dispatchEvent(new window.Event('input', { bubbles: true }));
check('DataTable empty state visible on no match', !$('showcaseTableEmpty').hidden && tbody.children.length === 0);
$('showcaseTableReset').click();
check('DataTable reset restores 4 rows + clears search', tbody.children.length === 4 && search.value === '');
document.querySelector('#showcaseTableBody [data-node]')?.click();
check('DataTable bulk bar shows on selection', $('showcaseBulkBar').classList.contains('is-visible') && $('showcaseBulkCount').textContent === '1 selected', $('showcaseBulkCount').textContent);
$('showcaseBulkClear').click();
check('DataTable bulk clear hides bar', !$('showcaseBulkBar').classList.contains('is-visible'));

// ---- SearchableSelect ----
const trigger = $('showcaseSearchableTrigger');
const panel = $('showcaseSearchablePanel');
const sSearch = $('showcaseSearchableSearch');
trigger.click();
check('SearchableSelect opens + focuses search', panel.classList.contains('is-open') && document.activeElement === sSearch);
sSearch.value = 'rafi';
sSearch.dispatchEvent(new window.Event('input', { bubbles: true }));
const visiblePeople = Array.from(document.querySelectorAll('[data-person]')).filter((o) => o.style.display !== 'none');
check('SearchableSelect filter "rafi" -> 1 visible', visiblePeople.length === 1, `visible=${visiblePeople.length}`);
sSearch.value = '';
sSearch.dispatchEvent(new window.Event('input', { bubbles: true }));
key(sSearch, 'ArrowDown');
check('SearchableSelect ArrowDown -> activedescendant searchable-opt-1', sSearch.getAttribute('aria-activedescendant') === 'searchable-opt-1', sSearch.getAttribute('aria-activedescendant') || 'none');
key(sSearch, 'Enter');
check('SearchableSelect Enter selects Rafi + closes + refocuses trigger', $('showcaseSearchableTriggerLabel').textContent.includes('Rafi') && !panel.classList.contains('is-open') && document.activeElement === trigger, $('showcaseSearchableTriggerLabel').textContent);

// ---- TreeView ----
const tree = document.querySelector('.r-ui-tree[role="tree"]');
const euToggle = tree.querySelector('[data-tree-toggle]');
const usToggle = tree.querySelectorAll('[data-tree-toggle]')[1];
check('TreeView us-east-1 starts collapsed', usToggle.getAttribute('aria-expanded') === 'false' && usToggle.nextElementSibling.hidden === true);
usToggle.click();
check('TreeView click expands us-east-1 group', usToggle.getAttribute('aria-expanded') === 'true' && usToggle.nextElementSibling.hidden === false);
euToggle.focus();
key(euToggle, 'ArrowDown');
check('TreeView ArrowDown focuses edge-eu-01', document.activeElement?.textContent.includes('edge-eu-01'), `active=${document.activeElement?.textContent}`);
key(document.activeElement, 'ArrowLeft');
check('TreeView ArrowLeft from child focuses parent eu-west-1a', document.activeElement?.textContent.includes('eu-west-1a'), `active=${document.activeElement?.textContent}`);
key(document.activeElement, 'ArrowRight');
check('TreeView ArrowRight enters expanded group', document.activeElement?.textContent.includes('edge-eu-01'), `active=${document.activeElement?.textContent}`);

// ---- CommandPalette ----
const cmdInput = $('showcaseCommandInput');
cmdInput.focus();
key(cmdInput, 'ArrowDown');
check('CommandPalette ArrowDown -> activedescendant cmd-opt-1', cmdInput.getAttribute('aria-activedescendant') === 'cmd-opt-1', cmdInput.getAttribute('aria-activedescendant') || 'none');

// ---- Tabs arrow navigation ----
const tabs = Array.from(document.querySelectorAll('.r-ui-tab-btn[data-tab]'));
tabs[0].focus();
key(tabs[0], 'ArrowRight');
check('Tabs ArrowRight activates Telemetry + focuses it', document.activeElement === tabs[1] && tabs[1].getAttribute('aria-selected') === 'true' && $('showcaseTabPanel').textContent.includes('p95'), $('showcaseTabPanel').textContent.slice(0, 40));

// ---- Drawer focus return ----
$('showcaseDrawerBtn').click();
check('Drawer opens', $('showcaseDrawer').classList.contains('is-open'));
$('showcaseDrawerClose').click();
check('Drawer closes + focus returns to trigger', !$('showcaseDrawer').classList.contains('is-open') && document.activeElement === $('showcaseDrawerBtn'));

// ---- Gateway form validation + toast ----
const form = $('showcaseGatewayForm');
const submitForm = () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
$('gwName').value = '';
$('gwToken').value = 'short';
submitForm();
check('Gateway form invalid -> FormErrorSummary visible', !$('gwErrorSummary').hidden);
$('gwName').value = 'edge-eu-03';
$('gwToken').value = 'token-12345';
const toastsBefore = $('toastContainer').children.length;
submitForm();
check('Gateway form valid -> summary hidden + ToastItem pushed', $('gwErrorSummary').hidden && $('toastContainer').children.length > toastsBefore, `toasts=${$('toastContainer').children.length}`);

// ---- Dropzone Space ----
const dz = $('showcaseDropzone');
const filesBefore = $('showcaseDropzoneFiles').children.length;
dz.focus();
key(dz, ' ');
check('Dropzone Space adds a file entry', $('showcaseDropzoneFiles').children.length === filesBefore + 1, `files=${$('showcaseDropzoneFiles').children.length}`);

// ---- TV D-Pad still works when focus is inside the TV grid ----
const tvBoxes = Array.from(document.querySelectorAll('.r-ui-tv-box'));
tvBoxes[0].focus();
key(tvBoxes[0], 'ArrowRight');
check('TV D-Pad ArrowRight moves within TV grid', document.activeElement === tvBoxes[1], `active=${document.activeElement?.textContent?.trim()}`);

console.log(`\nDOM audit failures: ${fails}`);
window.close();
process.exit(fails ? 1 : 0);
