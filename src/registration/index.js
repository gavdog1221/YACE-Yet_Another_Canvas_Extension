// index_2.js

import { getRegistrationData } from '../shared/registration-storage.js';
import { waitForElement, setInputValue } from './dom-utils.js';
import { computeTimeConflicts, scheduleLabel } from '../shared/schedule-conflicts.js';

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const STATUS_ID = 'yace-reg-status';

function showStatus(text, tone = 'info') {
  let el = document.getElementById(STATUS_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = STATUS_ID;
    (document.body || document.documentElement).appendChild(el);
  }
  const cls = `yace-reg-status yace-reg-status-${tone}`;
  // Only touch the DOM when something changed, so our own status updates never
  // look like page changes to the MutationObserver.
  if (el.className !== cls) el.className = cls;
  if (el.textContent !== text) el.textContent = text;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let termSelectionHandled = false;
let lastRacEl = null;

function normTermText(s) {
  return String(s || '').toLowerCase().replace(/\(view only\)/g, '').replace(/\s+/g, ' ').trim();
}

// Fill the RAC / alternate PIN box if it is on screen right now. Never blocks,
// and never depends on whether we typed the term ourselves: Banner only renders
// this field AFTER a term is picked, so it has to be retried on later ticks.
function fillRacIfPresent(data) {
  if (!data.racCode) return false;
  const racInput = document.getElementById('input_alt_pin');
  if (!racInput || racInput === lastRacEl || racInput.value) return false;
  lastRacEl = racInput;
  setInputValue(racInput, data.racCode);
  showStatus('Filled RAC code. Click Continue when ready.', 'ok');
  return true;
}

let continueClicked = false;

function termLooksSelected(data) {
  if (!data.term) return true;
  const combo = document.getElementById('term-search-combobox');
  return !!combo && normTermText(combo.textContent).includes(normTermText(data.term));
}

// Click Continue (#term-go) to move on to the page where CRNs are entered.
// Only once per page load, and only when the saved term is showing as selected
// and the RAC box holds the saved RAC code, so a wrong or half-filled form is
// never submitted and a bad RAC is never retried in a loop.
async function maybeClickContinue(data) {
  if (continueClicked || !data.racCode) return false;
  const racInput = document.getElementById('input_alt_pin');
  const goBtn = document.getElementById('term-go');
  if (!racInput || !goBtn || goBtn.disabled) return false;
  if (racInput.value !== data.racCode || !termLooksSelected(data)) return false;
  continueClicked = true;
  showStatus('Term and RAC code filled. Continuing to registration...', 'ok');
  await sleep(600); // let Banner register the new values first
  goBtn.click();
  return true;
}

// Click the dropdown entry whose text matches the saved term (e.g. "Spring 2027").
async function clickTermOption(term) {
  const want = normTermText(term);
  const opt = await waitForElement(() => {
    const cands = document.querySelectorAll(
      '.select2-results li, .select2-result-label, [role="option"], ul[role="listbox"] li',
    );
    for (const el of cands) {
      if (normTermText(el.textContent) === want) return el;
    }
    return null;
  }, { timeout: 4000, interval: 150 });
  if (!opt) return false;
  for (const type of ['mouseover', 'mousedown', 'mouseup', 'click']) {
    opt.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  }
  return true;
}

// PAGE 1: Initial Term & RAC Code Selection Page (Before hitting Continue)
async function handleInitialTermPage(data) {
  // RAC first: instant, and covers the case where the term is already chosen
  // (by you or by an earlier tick) and the PIN field has just appeared.
  fillRacIfPresent(data);
  if (await maybeClickContinue(data)) return true;

  if (termSelectionHandled) return true;

  // The combobox dropdown ONLY exists on the initial term selection screen
  const comboContainer = document.getElementById('term-search-combobox');
  if (!comboContainer) return false;

  // If the saved term is already showing as the selection, nothing to do.
  if (data.term && normTermText(comboContainer.textContent).includes(normTermText(data.term))) {
    termSelectionHandled = true;
    return true;
  }

  showStatus('Initial Term Screen: Click the Term dropdown to select your semester.', 'info');

  // Short wait only. A long wait here blocks every later tick, which is what
  // used to stop the RAC code from being filled after the term was picked.
  const searchInput = await waitForElement(() => {
    const activeEl = document.activeElement;
    if (activeEl && activeEl.tagName === 'INPUT' && activeEl.type !== 'hidden') {
      return activeEl;
    }
    return comboContainer.querySelector('input:not([type="hidden"])');
  }, { timeout: 1500, interval: 200 });

  if (searchInput && data.term && !searchInput.value) {
    showStatus(`Typing "${data.term}" and selecting...`, 'info');
    setInputValue(searchInput, data.term);

    // Prefer clicking the matching dropdown entry; fall back to Enter.
    const clicked = await clickTermOption(data.term);
    if (!clicked) {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', keyCode: 13, bubbles: true }));
    }
    termSelectionHandled = true;
  }

  // The PIN field shows up shortly after the term is applied. Give it a moment
  // here; later ticks (DOM changes + the poll below) keep retrying anyway.
  if (data.racCode) {
    await waitForElement(() => (fillRacIfPresent(data) || lastRacEl) ? true : null, { timeout: 6000, interval: 250 });
    await maybeClickContinue(data);
  }

  return true;
}

// PAGE 2: Main Registration Hub (After hitting Continue)
let crnsDone = false;
let crnFillPasses = 0;

function getCrnInputs() {
  const container = document.getElementById('crns');
  return container ? Array.from(container.querySelectorAll('input[id^="txt_crn"]')) : [];
}

// Make sure the "Enter CRNs" tab is showing and Banner has rendered the CRN rows.
// Banner builds the rows when the tab is activated, and its tab widget may not be
// initialised yet on the first attempt, so retry the click a few times.
async function ensureEnterCrnTabActive() {
  if (getCrnInputs().length > 0) return true;
  const tabLink = document.getElementById('enterCRNs-tab');
  if (!tabLink) return false;
  for (let attempt = 0; attempt < 5 && getCrnInputs().length === 0; attempt++) {
    tabLink.click();
    await waitForElement(() => (getCrnInputs().length > 0 ? true : null), { timeout: 1500, interval: 100 });
  }
  return getCrnInputs().length > 0;
}

// Click "+ Add Another CRN" until there are enough rows. Banner re-renders the
// rows after each click, so pause briefly before re-reading them.
async function ensureCrnRowCount(count) {
  let inputs = getCrnInputs();
  for (let attempts = 0; inputs.length < count && attempts < count + 3; attempts++) {
    const addBtn = document.getElementById('addAnotherCRN');
    if (!addBtn) break;
    const before = inputs.length;
    addBtn.click();
    await waitForElement(() => (getCrnInputs().length > before ? true : null), { timeout: 3000 });
    await sleep(150);
    inputs = getCrnInputs();
  }
  return inputs;
}

function fillCrnInputs(crns) {
  const inputs = getCrnInputs(); // always re-read: rows may have been re-rendered
  crns.forEach((crn, i) => {
    const el = inputs[i];
    if (!el) return;
    el.removeAttribute('disabled');
    el.removeAttribute('readonly');
    if (el.value !== crn) setInputValue(el, crn);
  });
}

function crnsAllFilled(crns) {
  const inputs = getCrnInputs();
  return crns.every((crn, i) => inputs[i] && inputs[i].value === crn);
}

async function fillCrns(data) {
  if (crnsDone) return true;

  const crns = (data.crns || []).map(c => String(c).trim()).filter(Boolean);
  if (!crns.length) {
    showStatus('No saved CRNs found in storage.', 'warn');
    return true;
  }

  // 1. Open the "Enter CRNs" tab and wait for Banner to render the rows
  const tabReady = await ensureEnterCrnTabActive();
  if (!tabReady) {
    crnFillPasses++;
    if (crnFillPasses >= 4) {
      crnsDone = true;
      showStatus('Could not open the "Enter CRNs" tab. Click it yourself and reload the page.', 'warn');
    } else {
      showStatus('Waiting for the CRN fields to appear...', 'info');
    }
    return false;
  }

  // 2. Add rows until there is one per CRN
  showStatus(`Filling ${crns.length} CRN(s)...`, 'info');
  await ensureCrnRowCount(crns.length);

  // 3. Fill, wait, verify. Banner can re-render the rows right after they are
  //    filled (which wipes the values), so check again and refill if needed.
  let ok = false;
  for (let attempt = 0; attempt < 4 && !ok; attempt++) {
    fillCrnInputs(crns);
    await sleep(700);
    ok = crnsAllFilled(crns);
    if (!ok) await ensureCrnRowCount(crns.length);
  }

  if (!ok) {
    crnFillPasses++;
    if (crnFillPasses >= 3) {
      crnsDone = true;
      showStatus('Could not fill all CRN boxes automatically. Enter them by hand.', 'warn');
    } else {
      showStatus('CRN boxes did not keep their values, retrying...', 'info');
    }
    return false;
  }

  crnsDone = true;
  showCrnPreview(data); // fire-and-forget preview (never blocks autofill)

  // 4. Click "Add to Summary". That only loads the CRNs into the Summary panel.
  //    It does NOT register anything: the person still has to click Submit
  //    themselves, so Submit (#saveButton) is deliberately never touched here.
  await sleep(300);
  if (!crnsAllFilled(crns)) fillCrnInputs(crns);
  const addBtn = document.getElementById('addCRNbutton');
  if (addBtn && !addBtn.disabled) {
    addBtn.click();
    showStatus(`Added ${crns.length} CRN(s) to the Summary. Review them, then click Submit to register.`, 'ok');
  } else {
    showStatus(`Filled ${crns.length} CRN(s). Click Add to Summary, then Submit.`, 'ok');
  }
  return true;
}

// --- CRN preview panel (course info + time conflicts, advisory only) ---

const PREVIEW_ID = 'yace-crn-preview';
let previewShown = false;

function getPreviewPanel() {
  let panel = document.getElementById(PREVIEW_ID);
  if (!panel) {
    panel = document.createElement('div');
    panel.id = PREVIEW_ID;
    panel.className = 'yace-crn-preview';
    panel.innerHTML = `
      <div class="yace-pv-head">
        <span>🔎 CRN preview</span>
        <button type="button" class="yace-pv-close" aria-label="Dismiss">&times;</button>
      </div>
      <div class="yace-pv-body"></div>
      <div class="yace-pv-conflicts"></div>
    `;
    panel.querySelector('.yace-pv-close').addEventListener('click', () => {
      panel.classList.add('yace-pv-hidden');
    });
    (document.body || document.documentElement).appendChild(panel);
  }
  return panel;
}

function renderSectionRow(section) {
  if (section.error) {
    return `
      <div class="yace-pv-row yace-pv-error">
        <div class="yace-pv-code">CRN ${esc(section.crn)}</div>
        <div class="yace-pv-meta">${esc(section.error)}</div>
      </div>
    `;
  }
  const online = !(section.days && section.days.length) && !section.start && !section.end
    && /online/i.test(section.title || '');
  const sched = scheduleLabel(section, { online });
  const place = [section.building, section.room].filter(Boolean).join(' ');
  const metaBits = [sched, place, section.credits ? `${section.credits} cr` : ''].filter(Boolean);
  const size = section.classSize ? `Class size: ${section.classSize}` : '';
  const reqs = [
    section.prereqs ? `Prereq: ${section.prereqs}` : '',
    section.coreqs ? `Coreq: ${section.coreqs}` : '',
    section.equivalents ? `Equivalent: ${section.equivalents}` : '',
  ].filter(Boolean);
  return `
    <div class="yace-pv-row">
      <div class="yace-pv-code">${esc(section.code || ('CRN ' + section.crn))} <span class="yace-pv-crn">CRN ${esc(section.crn)}</span></div>
      <div class="yace-pv-title">${esc(section.title)}</div>
      <div class="yace-pv-meta">${esc(metaBits.join(' · '))}${section.instructor ? ' · ' + esc(section.instructor) : ''}</div>
      ${size ? `<div class="yace-pv-seats">${esc(size)}</div>` : ''}
      ${reqs.length ? `<div class="yace-pv-reqs">${reqs.map(r => esc(r)).join('<br>')}</div>` : ''}
    </div>
  `;
}

function renderPreviewConflicts(panel, sections) {
  const box = panel.querySelector('.yace-pv-conflicts');
  const found = sections.filter(s => !s.error);
  const schedulable = found.filter(s => s.days && s.days.length && s.start && s.end);
  box.innerHTML = '';
  if (schedulable.length < 2) return;

  const conflicts = computeTimeConflicts(schedulable);
  if (conflicts.length) {
    box.innerHTML = conflicts.map(c => {
      return `
        <div class="yace-pv-conflict">
          ⚠ <strong>${esc(c.a.code || ('CRN ' + c.a.crn))}</strong> (${esc(scheduleLabel(c.a))})
          × <strong>${esc(c.b.code || ('CRN ' + c.b.crn))}</strong> (${esc(scheduleLabel(c.b))})
          — overlaps on ${esc(c.dayLabel)}
        </div>
      `;
    }).join('');
    box.classList.add('yace-pv-conflicts-on');
  } else {
    box.innerHTML = '<div class="yace-pv-ok">No time conflicts among these CRNs.</div>';
  }
}

async function showCrnPreview(data) {
  if (previewShown) return;
  const crns = (data.crns || []).map((c) => c.trim()).filter(Boolean);
  if (!crns.length) return;
  previewShown = true;

  const panel = getPreviewPanel();
  panel.classList.remove('yace-pv-hidden');
  panel.querySelector('.yace-pv-body').innerHTML = '<div class="yace-pv-note">Looking up CRNs…</div>';
  panel.querySelector('.yace-pv-conflicts').innerHTML = '';

  // Resolved in the background from the public course catalog
  // (courses.unh.edu) — no WebCat session or tab required.
  let msg;
  try {
    msg = await browser.runtime.sendMessage({ type: 'FETCH_WEBCAT_CRN', crns, term: data.term });
  } catch (e) {
    msg = { success: false, error: String((e && e.message) || e) };
  }
  if (!msg || !msg.success) {
    panel.querySelector('.yace-pv-body').innerHTML =
      `<div class="yace-pv-note yace-pv-error">${esc((msg && msg.error) || 'Lookup failed.')}</div>`;
    return;
  }

  const sections = msg.sections || [];
  panel.querySelector('.yace-pv-body').innerHTML = sections.map(renderSectionRow).join('');
  renderPreviewConflicts(panel, sections);
}

function pageState() {
  return {
    onPage2: !!(document.getElementById('enterCRNs-tab') || document.getElementById('tabs-classSearch')),
    onPage1: !!(document.getElementById('term-search-combobox') || document.getElementById('input_alt_pin')),
  };
}

async function tick() {
  const { onPage1, onPage2 } = pageState();
  if (!onPage1 && !onPage2) return;
  if (onPage2 && crnsDone) return;

  const data = await getRegistrationData();
  if (!data.term && !data.racCode && !(data.crns || []).some(Boolean)) {
    return;
  }

  // PAGE 2 (Class Search / CRN tabs are present)
  if (onPage2) {
    // Let the page and Banner's own scripts finish loading first.
    if (document.readyState !== 'complete') return;
    await fillCrns(data);
    return;
  }

  // PAGE 1 (Initial Term / RAC selection screen)
  await handleInitialTermPage(data);
}

let ticking = false;
async function safeTick() {
  if (ticking) return;
  ticking = true;
  try {
    await tick();
  } catch (e) {
    console.warn('[YACE Registration] autofill error:', e);
  } finally {
    ticking = false;
  }
}

// This content script runs at document_start, when document.body does not exist
// yet. Observe documentElement (it always exists) and also poll lightly: tick()
// is a cheap DOM check until one of the WebCat pages is actually on screen.
safeTick();
setInterval(safeTick, 1500);

let debounceTimer = null;
const observer = new MutationObserver((mutations) => {
  // Ignore changes inside our own status/preview widgets.
  const foreign = mutations.some((m) => {
    const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
    return !(el && el.closest && el.closest('#yace-reg-status, #yace-crn-preview'));
  });
  if (!foreign) return;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(safeTick, 300);
});
observer.observe(document.documentElement, { childList: true, subtree: true });