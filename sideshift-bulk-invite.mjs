// SideShift bulk invite bot (Playwright)
//
// RUN
//   node sideshift-bulk-invite.mjs
//
// Opens a visible Chromium window. Log into SideShift, go to Discover >
// Creators, apply your filters and select the "Visibletrader Creator
// Campaign" job. Then start the bot with:
//   touch go
// It sends CHECKPOINT invites and pauses so you can check them in SideShift.
// To let it finish the rest:
//   touch continue
// To stop at any point: touch stop  (or Ctrl+C)
//
// Progress is saved to invited.json, so re-running resumes instead of
// re-inviting. This sends real messages using real invite credits.

import { chromium } from 'playwright';
import fs from 'node:fs';

const TARGET_INVITES = 500; // how many NEW invites to send this run
const CHECKPOINT = 0; // pause after this many sends until `continue` exists (0 = never pause)
const SENDER_NAME = 'Rex';
// Never invite creators whose first name is one of these (Vlad also covers
// Vladimir etc., Nate/Nathan also covers Nathaniel).
const EXCLUDED_FIRST_NAMES = /^(warren|ryker|vlad\w*|nate|nathan\w*)$/i;
const DELAY_MS = 0; // no pause between sends
const here = (f) => new URL(`./${f}`, import.meta.url);
const STATE_FILE = here('invited.json');
// Master do-not-contact list: every creator touched across the campaign's
// history (sent, contacted elsewhere, failed, excluded, etc). Always merged
// in on startup so the bot skips them even if invited.json was reset.
const DO_NOT_CONTACT_FILE = here('SideShift Outreach.csv');

// Names already invited manually, so the bot never re-sends to them.
const SEED_INVITED = [
  'Jake Smith',
  'Arish Adhikari',
  'Logan gilser',
  'michael ayala acosta',
  'Jack gu',
  'Ali Sekka',
  'Owen Giordano',
];

function loadDoNotContact() {
  if (!fs.existsSync(DO_NOT_CONTACT_FILE)) return [];
  const raw = fs.readFileSync(DO_NOT_CONTACT_FILE, 'utf8');
  if (DO_NOT_CONTACT_FILE.pathname.endsWith('.csv')) {
    // Single "Name" column, one name per line (SideShift Outreach sheet export).
    return raw.split(/\r?\n/).slice(1).map(l => l.trim()).filter(Boolean);
  }
  const data = JSON.parse(raw);
  // Flat array of names, e.g. ["Jake Smith", "Arish Adhikari", ...].
  if (Array.isArray(data)) return data.filter(Boolean);
  return (data.creators || []).map(c => c.name).filter(Boolean);
}

function loadInvited() {
  const base = fs.existsSync(STATE_FILE)
    ? new Set(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')))
    : new Set(SEED_INVITED);
  for (const name of loadDoNotContact()) base.add(name);
  return base;
}

function saveInvited(set) {
  fs.writeFileSync(STATE_FILE, JSON.stringify([...set], null, 2));
}

const flag = (f) => fs.existsSync(here(f));

// Every creator the bot touches, one row each: time, name, status.
// status: sent | unconfirmed (clicked Send, no confirmation seen) | failed
//         | skipped-already-messaged
const LOG_FILE = here('invites.csv');
function logInvite(name, status, note = '') {
  if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, 'time,name,status,note\n');
  const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
  fs.appendFileSync(LOG_FILE, [new Date().toISOString(), q(name), status, q(note)].join(',') + '\n');
}

async function waitForFlag(page, f, message) {
  console.log(message);
  while (!flag(f)) {
    if (flag('stop')) return false;
    await page.waitForTimeout(1000);
  }
  return true;
}

// Read names directly from "Invite <name>". Older bare Invite buttons
// fall back to the creator card's "View <name>" button.
const INVITE = { name: /^Invite(?:\s+.+)?$/ };

// Cache normalized membership once, and update it whenever a name is added.
const norm = (n) => n.toLowerCase().replace(/\s+/g, ' ').trim();
const normalizedInvites = new WeakMap();
function invitedNorm(invited) {
  if (!normalizedInvites.has(invited)) {
    normalizedInvites.set(invited, new Set([...invited].map(norm)));
  }
  return normalizedInvites.get(invited);
}
function rememberInvited(invited, name) {
  const normalized = invitedNorm(invited);
  invited.add(name);
  normalized.add(norm(name));
}

async function findNextUninvited(page, invited) {
  const buttons = page.getByRole('button', INVITE);
  // One browser round trip for the whole grid, rather than two per card.
  // Return locator indexes so clicks still use Playwright's actionability checks.
  const cards = await buttons.evaluateAll(elements => elements.flatMap((el, index) => {
    const style = getComputedStyle(el);
    if (!el.getClientRects().length || style.visibility === 'hidden' || style.visibility === 'collapse') return [];
    const label = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
    const namedInvite = /^Invite\s+(.+)$/.exec(label);
    if (namedInvite) {
      const name = namedInvite[1];
      const card = el.closest('[data-creator-card]');
      const messaged = card ? [...card.querySelectorAll('[aria-label]')]
        .some(b => b.getAttribute('aria-label').trim() === `Message ${name}`) : false;
      return [{ index, name, messaged }];
    }
    let node = el.parentElement;
    while (node && node !== document.body) {
      const labels = [...node.querySelectorAll('button, [role="button"], a')]
        .map(b => (b.getAttribute('aria-label') || b.textContent || '').trim());
      const view = labels.find(l => l.startsWith('View '));
      if (view) {
        if (labels.filter(l => /^Invite(?:\s+.+)?$/.test(l)).length !== 1) break;
        const name = view.slice(5).trim();
        return name ? [{ index, name, messaged: labels.includes(`Message ${name}`) }] : [];
      }
      node = node.parentElement;
    }
    return [{ index, name: null, label }];
  }));
  const unidentified = cards.filter(info => !info.name);
  if (unidentified.length) {
    throw new Error(`Cannot identify ${unidentified.length} Invite button(s); stopping instead of scrolling past them. Labels: ${unidentified.map(info => info.label).join(', ')}`);
  }
  const known = invitedNorm(invited);
  for (const info of cards) {
    // Processed cards need no further browser calls or repeated name-set builds.
    if (known.has(norm(info.name))) continue;
    if (info.messaged) {
      logInvite(info.name, 'skipped-already-messaged');
      rememberInvited(invited, info.name);
      continue;
    }
    if (EXCLUDED_FIRST_NAMES.test(info.name.split(/\s+/)[0])) {
      logInvite(info.name, 'skipped-excluded-name');
      console.log(`SKIPPED ${info.name} (excluded name)`);
      rememberInvited(invited, info.name);
      saveInvited(invited);
      continue;
    }
    return { button: buttons.nth(info.index), name: info.name };
  }
  console.log(`SCAN: ${cards.length} invite cards checked; all are already recorded, messaged, or excluded. Loading more...`);
  return null;
}

async function handleNamePromptIfPresent(page) {
  const nameDialog = page.getByRole('heading', { name: 'Add your name' });
  if (await nameDialog.count() && await nameDialog.isVisible().catch(() => false)) {
    await page.getByPlaceholder('Your personal name').fill(SENDER_NAME);
    await page.getByRole('button', { name: 'Save & continue' }).click();
    await page.waitForTimeout(1000);
  }
}

// Returns once no dialog (or its fading backdrop) is left covering the page,
// so the next Invite click lands on the card instead of the old overlay.
async function waitForNoDialog(page) {
  // Only count things actually on screen: SideShift can leave a closed,
  // invisible dialog in the page, which made this wait out its full timeout.
  await page.waitForFunction(() => {
    const shown = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05; };
    return ![...document.querySelectorAll('[role="dialog"]')].some(shown) &&
      ![...document.querySelectorAll('div.fixed.inset-0[aria-hidden="true"]')].some(e => e.className.includes('bg-black') && shown(e));
  }, null, { timeout: 10000, polling: 100 }).catch(() => {});
}

// Debug: save a screenshot plus a text dump of every pop-up on the page
// (including ones hidden behind another pop-up) to ./debug/.
const DEBUG_DIR = here('debug/');
let debugCount = 0;
async function debugSnapshot(page, label) {
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const base = `${String(++debugCount).padStart(3, '0')}-${label.replace(/[^\w-]+/g, '_').slice(0, 60)}`;
    await page.screenshot({ path: new URL(`${base}.png`, DEBUG_DIR).pathname }).catch(() => {});
    const dump = await page.evaluate(() => {
      const shown = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05; };
      const els = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [data-sonner-toast], [role="status"], [role="alert"]')];
      return {
        url: location.href,
        popups: els.map(e => ({
          role: e.getAttribute('role'),
          shown: shown(e),
          ariaHidden: e.getAttribute('aria-hidden'),
          state: e.getAttribute('data-state'),
          heading: (e.querySelector('h1,h2,h3')?.innerText || '').trim(),
          buttons: [...e.querySelectorAll('button')].map(b => (b.getAttribute('aria-label') || b.innerText || '').trim()).filter(Boolean).slice(0, 15),
          text: e.innerText.replace(/\s+/g, ' ').trim().slice(0, 400),
        })),
        overlays: [...document.querySelectorAll('div.fixed.inset-0')].filter(shown).map(e => e.className.slice(0, 120)),
      };
    });
    fs.writeFileSync(new URL(`${base}.json`, DEBUG_DIR), JSON.stringify(dump, null, 2));
    console.log(`DEBUG saved debug/${base}.png/.json (${dump.popups.filter(p => p.shown).length} pop-up(s) on screen)`);
  } catch (e) {
    console.log(`DEBUG snapshot failed: ${e.message.split('\n')[0]}`);
  }
}

// Reads SideShift's "N invites left today" / "Left today N" counter. Each
// real send lowers it by 1, so it is the ground truth for "did it send?".
const invitesLeft = (page) => page.evaluate(() => {
  const t = document.body.innerText;
  const m = t.match(/Left today\s*(\d[\d,]*)/i) || t.match(/(\d[\d,]*)\s+invites? left today/i);
  return m ? Number(m[1].replace(/,/g, '')) : null;
}).catch(() => null);

// State of the invite pop-up, read straight from the page. (SideShift
// sometimes marks its own pop-up aria-hidden for a moment, which fooled the
// role-based checks into thinking it had closed.)
const inviteDialogState = (page) => page.evaluate(() => {
  const shown = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05; };
  const d = [...document.querySelectorAll('[role="dialog"]')].find(e =>
    shown(e) && (e.querySelector('[aria-label="Message template"]') || /Invite Creator|Send \d+ invitation/.test(e.querySelector('h1,h2,h3')?.innerText || '')));
  if (!d) return 'closed';
  const labels = [...d.querySelectorAll('button')].map(b => (b.innerText || '').trim());
  if (labels.some(t => /^Sending/i.test(t))) return 'sending';
  if (labels.some(t => /^Send (message|invitation)$/.test(t))) return 'ready';
  return 'other';
}).catch(() => 'unknown');

async function clickSend(page) {
  // CSS locator (not role-based) so it still finds the button while the
  // pop-up is briefly marked aria-hidden.
  await page.locator('[role="dialog"] button').filter({ hasText: /^\s*Send (message|invitation)\s*$/ }).first()
    .click({ timeout: 5000 }).catch(() => {});
}

async function inviteCreator(page, inviteButton, name) {
  await waitForNoDialog(page);
  await inviteButton.click({ timeout: 8000 });

  // Wait for the pop-up with its Send button.
  const deadline = Date.now() + 10000;
  while ((await inviteDialogState(page)) !== 'ready') {
    if (Date.now() > deadline) throw new Error('Invite pop-up did not open');
    await page.waitForTimeout(200);
  }
  // No template check: send whatever template is loaded. Just wait for the
  // template list to finish loading so the message box isn't empty.
  await page.locator('[role="dialog"] [aria-label="Loading templates"]').waitFor({ state: 'hidden', timeout: 15000 }).catch(() => {});

  const before = await invitesLeft(page);
  const sentByCounter = async () => {
    const now = await invitesLeft(page);
    return before != null && now != null && now < before;
  };

  // Click Send, then watch for up to 4s. If the counter drops, it sent. If
  // the button still says "Send invitation" and the counter hasn't moved,
  // the click didn't register: click again (up to 3 tries).
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) console.log(`RETRY ${name}: Send click didn't register (attempt ${attempt})`);
    await clickSend(page);
    await handleNamePromptIfPresent(page);
    let state = 'ready';
    const until = Date.now() + 4000;
    while (Date.now() < until) {
      await page.waitForTimeout(300);
      if (await sentByCounter()) { await waitForNoDialog(page); return 'sent'; }
      state = await inviteDialogState(page);
      if (state !== 'ready') break; // sending, closed or something else
    }
    if (state === 'ready') continue; // nothing happened: retry the click

    // It's sending or closed: give the counter time to drop.
    const until2 = Date.now() + 15000;
    while (Date.now() < until2) {
      if (await sentByCounter()) { await waitForNoDialog(page); return 'sent'; }
      state = await inviteDialogState(page);
      if (state === 'ready') break; // pop-up back to Send: retry
      await page.waitForTimeout(300);
    }
    if (state === 'ready') continue;
    // Pop-up really closed (checked on the page, not via aria) after Send,
    // even if the counter on the page didn't refresh: count it as sent.
    if (state === 'closed') return 'sent';
    break;
  }

  // Never confirmed: close the pop-up so the page isn't left blocked.
  await page.keyboard.press('Escape').catch(() => {});
  await waitForNoDialog(page);
  return 'unconfirmed';
}

// New creators only appear a few seconds after you scroll to the end of the
// grid, so scroll the last card into view, nudge past it, and keep checking
// for up to LOAD_WAIT_MS before calling it a miss.
const LOAD_WAIT_MS = 10000;
async function scrollToLoadMore(page) {
  const viewButtons = page.getByRole('button', { name: /^View / });
  const names = async () => new Set(await viewButtons.evaluateAll(els => els.map(e => (e.getAttribute('aria-label') || e.textContent || '').trim())));
  const before = await names();
  await viewButtons.last().scrollIntoViewIfNeeded().catch(() => {});
  await page.mouse.move(700, 500);
  await page.mouse.wheel(0, 3000);
  const deadline = Date.now() + LOAD_WAIT_MS;
  while (Date.now() < deadline) {
    await page.waitForTimeout(500);
    const after = await names();
    if ([...after].some(n => !before.has(n))) {
      await page.waitForTimeout(800); // let the new cards finish rendering
      return true;
    }
  }
  return false;
}

async function main() {
  for (const f of ['go', 'continue', 'stop']) fs.rmSync(here(f), { force: true });

  // Persistent profile so the SideShift login survives between runs.
  const browser = await chromium.launchPersistentContext(new URL('./browser-profile', import.meta.url).pathname, { headless: false, viewport: null });
  const page = browser.pages()[0] ?? await browser.newPage();
  await page.goto('https://app.sideshift.app/discover');

  // Wait for `go`. If the Invite buttons aren't labeled the way we expect,
  // print what is there and wait for another `go` (browser stays open).
  for (;;) {
    if (!(await waitForFlag(page, 'go', 'Waiting: log in, open Discover > Creators, set filters + job, then `touch go`.'))) {
      return browser.close();
    }
    fs.rmSync(here('go'), { force: true });
    if (await page.getByRole('button', INVITE).count() > 0) break;
    const names = await page.getByRole('button').evaluateAll(els => els.map(e => (e.getAttribute('aria-label') || e.innerText || '').trim().replace(/\s+/g, ' ')).filter(Boolean));
    console.log('NO_INVITE_BUTTONS. url=' + page.url() + '\nButtons on page:\n' + [...new Set(names)].slice(0, 80).join('\n'));
    const inviteish = await page.locator('text=/invite/i').evaluateAll(els => els.slice(0, 15).map(e => e.outerHTML.slice(0, 300)));
    console.log('Elements mentioning "invite":\n' + inviteish.join('\n') + '\nEND_DUMP');
  }

  const invited = loadInvited();
  let sentThisRun = 0;
  let noNewCreatorStreak = 0;
  let failStreak = 0;

  while (sentThisRun < TARGET_INVITES) {
    if (flag('stop')) { console.log('Stop requested.'); break; }

    // A leftover invite pop-up hides every card from the bot; close it.
    if ((await inviteDialogState(page)) !== 'closed') {
      await page.keyboard.press('Escape').catch(() => {});
      await waitForNoDialog(page);
    }
    const next = await findNextUninvited(page, invited);
    if (!next) {
      if (!(await scrollToLoadMore(page))) {
        if (++noNewCreatorStreak >= 3) { console.log('No new creators after several scrolls. Stopping.'); break; }
        console.log(`No new creators yet (${noNewCreatorStreak}/3), scrolling again...`);
        await debugSnapshot(page, 'no-creators');
      } else {
        noNewCreatorStreak = 0;
      }
      continue;
    }

    try {
      const status = await inviteCreator(page, next.button, next.name);
      rememberInvited(invited, next.name);
      saveInvited(invited);
      logInvite(next.name, status);
      if (status === 'sent') {
        sentThisRun++;
        failStreak = 0;
        console.log(`[${sentThisRun}/${TARGET_INVITES}] Invited ${next.name}`);
      } else {
        console.log(`UNCONFIRMED ${next.name} (clicked Send, no confirmation; check manually)`);
        await debugSnapshot(page, `unconfirmed-${next.name}`);
        if (++failStreak >= 3) { console.log('3 problems in a row. Stopping so you can check.'); break; }
      }
    } catch (err) {
      console.error(`FAILED ${next.name}: ${err.message.split('\n')[0]}`);
      await debugSnapshot(page, `failed-${next.name}`);
      rememberInvited(invited, next.name); // don't get stuck retrying a broken card forever
      saveInvited(invited);
      logInvite(next.name, 'failed', err.message.split('\n')[0]);
      await page.keyboard.press('Escape').catch(() => {});
      if (++failStreak >= 3) { console.log('3 failures in a row. Stopping so you can check.'); break; }
    }

    if (CHECKPOINT > 0 && sentThisRun === CHECKPOINT && !flag('continue')) {
      if (!(await waitForFlag(page, 'continue', `CHECKPOINT: sent ${CHECKPOINT}. Check them in SideShift, then \`touch continue\` (or \`touch stop\`).`))) break;
    }

    await page.waitForTimeout(DELAY_MS);
  }

  console.log(`\nDone. Sent ${sentThisRun} invites this run. Total invited (all-time): ${invited.size}.`);
  await browser.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
