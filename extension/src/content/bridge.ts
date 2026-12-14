/**
 * Content Script Bridge
 *
 * Injected into Star Cineplex / Ki Chole booking pages to:
 * 1. Automate seat clicking on the live seat map for the selected continuous block.
 * 2. Advance to the checkout/payment step automatically.
 * 3. Provide user-assisted handoff for secure payment (bKash, Nagad, cards).
 */

import { detectBookingState } from './utils';

console.log(`[Movie Assistant] Content script active on ${window.location.hostname}${window.location.pathname}`);

// Check for any pending reservation stored in chrome.storage on page load
// Check for any pending reservation stored in chrome.storage on page load
checkForPendingReservation();
checkSniperStateAndRenderHud();

// Listen for runtime commands from the extension
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    chrome.runtime?.id &&
    sender?.id &&
    sender.id !== chrome.runtime.id
  ) {
    return false;
  }
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
    sendResponse({ error: 'Invalid message format' });
    return false;
  }
  const { type, payload } = message;

  switch (type) {
    case 'PING':
      sendResponse({ pong: true, url: window.location.href });
      return true;

    case 'DETECT_BOOKING_STATE':
      sendResponse(detectBookingState(window.location.href, document.body?.innerText ?? ''));
      return true;

    case 'SELECT_AND_RESERVE':
      handleSeatSelectionAndReservation(payload)
        .then(sendResponse)
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'SNIPER_STATE_CHANGED':
      renderOrUpdateSniperHud(payload);
      sendResponse({ ok: true });
      return true;

    default:
      sendResponse({ error: `Unknown message type: ${type}` });
      return true;
  }
});

/**
 * Check if the user initiated an auto-booking and page just loaded
 */
async function checkForPendingReservation() {
  if (!window.location.pathname.includes('/seats')) return;

  const showMatch = window.location.pathname.match(/\/shows\/([^/]+)\/seats/);
  const currentShowId = showMatch ? showMatch[1] : null;

  try {
    const data = await chrome.storage.local.get(['pendingReservations', 'pendingReservation']);
    let targetReservation: any = null;

    if (currentShowId && data.pendingReservations && data.pendingReservations[currentShowId]) {
      targetReservation = data.pendingReservations[currentShowId];
      // Remove this reservation from storage to avoid re-triggering, while preserving others
      const updatedMap = { ...data.pendingReservations };
      delete updatedMap[currentShowId];
      await chrome.storage.local.set({ pendingReservations: updatedMap });
    } else if (
      data.pendingReservation &&
      (!currentShowId || data.pendingReservation.showId === currentShowId)
    ) {
      targetReservation = data.pendingReservation;
      await chrome.storage.local.remove('pendingReservation');
    }

    if (targetReservation && Array.isArray(targetReservation.seatLabels) && targetReservation.seatLabels.length > 0) {
      if (Date.now() - (targetReservation.timestamp || 0) < 60000) {
        console.log('[Movie Assistant] Found active pending reservation for seats:', targetReservation.seatLabels);
        await handleSeatSelectionAndReservation({
          seatLabels: targetReservation.seatLabels,
          requiredSeats: targetReservation.requiredSeats || targetReservation.seatLabels.length,
          autoProceed: true,
          allowedRows: targetReservation.allowedRows || ['B', 'C', 'D', 'E', 'F'],
        });
      }
    }
  } catch (err) {
    console.warn('[Movie Assistant] Storage check error:', err);
  }
}

/**
 * Dispatch realistic user mouse click sequence for modern React DOM
 */
function dispatchHumanClick(el: HTMLElement) {
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window }));
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
  el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
  el.click();
}

let activeSelectionPromise: Promise<{ success: boolean; clickedSeats: string[]; proceedClicked: boolean }> | null = null;
let lastCompletedSelection: { timestamp: number; seatLabels: string[] } | null = null;

/**
 * Check if a seat element is already selected in DOM
 */
function isSeatElementSelected(el: HTMLElement): boolean {
  if (
    el.classList.contains('selected') ||
    el.classList.contains('is-selected') ||
    el.classList.contains('active') ||
    el.getAttribute('aria-selected') === 'true' ||
    el.getAttribute('aria-checked') === 'true' ||
    el.getAttribute('data-selected') === 'true'
  ) {
    return true;
  }
  return false;
}

/**
 * Automate selecting target seats with concurrency protection against duplicate runs
 */
async function handleSeatSelectionAndReservation(payload: {
  seatLabels: string[];
  requiredSeats?: number;
  autoProceed?: boolean;
  allowedRows?: string[];
}): Promise<{ success: boolean; clickedSeats: string[]; proceedClicked: boolean }> {
  // If an identical selection just completed in the last 15 seconds, return cached result
  if (
    lastCompletedSelection &&
    Date.now() - lastCompletedSelection.timestamp < 15000 &&
    payload.seatLabels.every(l => lastCompletedSelection!.seatLabels.includes(l))
  ) {
    console.log('[Movie Assistant] Seat selection already completed recently. Skipping duplicate.');
    return {
      success: true,
      clickedSeats: lastCompletedSelection.seatLabels,
      proceedClicked: true,
    };
  }

  // If already running, await the existing execution
  if (activeSelectionPromise) {
    console.log('[Movie Assistant] Seat selection already in progress, awaiting existing run...');
    return activeSelectionPromise;
  }

  activeSelectionPromise = executeSeatSelection(payload);
  try {
    const result = await activeSelectionPromise;
    if (result.success) {
      lastCompletedSelection = {
        timestamp: Date.now(),
        seatLabels: result.clickedSeats,
      };
    }
    return result;
  } finally {
    activeSelectionPromise = null;
  }
}

/**
 * Core seat selection execution logic
 */
async function executeSeatSelection(payload: {
  seatLabels: string[];
  requiredSeats?: number;
  autoProceed?: boolean;
  allowedRows?: string[];
}): Promise<{ success: boolean; clickedSeats: string[]; proceedClicked: boolean }> {
  const { seatLabels, autoProceed = true } = payload;
  const targetCount = payload.requiredSeats || seatLabels.length;
  const allowedRows = payload.allowedRows || ['B', 'C', 'D', 'E', 'F'];
  const clickedSeats: string[] = [];

  console.log(`[Movie Assistant] Attempting automated seat selection for ${targetCount} seats:`, seatLabels);

  // Check if online sales for this show are closed
  if (
    document.body.innerText.includes('Online sales for this show closed') ||
    document.body.innerText.includes('Contact counter for tickets')
  ) {
    showCounterClosedNotice();
    return {
      success: false,
      clickedSeats: [],
      proceedClicked: false,
    };
  }

  // Wait for seat map elements or SVG to appear in DOM
  await waitForSeatElements(12000);

  // Phase 1: Click the designated target seats
  for (const label of seatLabels) {
    if (clickedSeats.length >= targetCount) break;
    const el = findSeatElement(label);
    if (el) {
      if (isSeatElementSelected(el)) {
        console.log(`[Movie Assistant] Seat ${label} is already selected in DOM.`);
        clickedSeats.push(label);
      } else {
        dispatchHumanClick(el);
        clickedSeats.push(label);
        console.log(`[Movie Assistant] Clicked seat: ${label} (${clickedSeats.length}/${targetCount})`);
        await new Promise(r => setTimeout(r, 180));
      }
    } else {
      console.warn(`[Movie Assistant] Could not find seat element for label: ${label}`);
    }
  }

  // Helper function to click available seats from candidate elements
  const clickAvailableFromList = async (elements: HTMLElement[], filterRows?: string[]) => {
    for (const el of elements) {
      if (clickedSeats.length >= targetCount) break;

      // Skip non-interactive or occupied elements
      if (
        el.hasAttribute('disabled') ||
        el.getAttribute('aria-disabled') === 'true' ||
        el.classList.contains('occupied') ||
        el.classList.contains('booked') ||
        el.classList.contains('sold') ||
        el.classList.contains('unavailable')
      ) {
        continue;
      }

      const seatInfo = extractSeatInfoFromElement(el);
      if (!seatInfo) continue;

      if (filterRows && filterRows.length > 0 && !filterRows.includes(seatInfo.row)) {
        continue;
      }

      if (clickedSeats.includes(seatInfo.label)) {
        continue;
      }

      if (isSeatElementSelected(el)) {
        clickedSeats.push(seatInfo.label);
      } else {
        dispatchHumanClick(el);
        clickedSeats.push(seatInfo.label);
        console.log(`[Movie Assistant] Fallback selected seat: ${seatInfo.label} (${clickedSeats.length}/${targetCount})`);
        await new Promise(r => setTimeout(r, 180));
      }
    }
  };

  // Phase 2: Live DOM fallback within allowed rows (e.g. B, C, D, E, F)
  if (clickedSeats.length < targetCount) {
    console.log(`[Movie Assistant] Need ${targetCount - clickedSeats.length} more seat(s) in rows ${allowedRows.join(', ')}...`);
    const allSeatElements = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-seat-id], [role="gridcell"], [data-seat-label], [data-testid*="seat"], button[aria-label*="seat"], button[aria-label*="Seat"]'
      )
    );
    await clickAvailableFromList(allSeatElements, allowedRows);
  }

  // Phase 3: Live DOM fallback across ALL available rows in the hall to guarantee requiredSeats!
  if (clickedSeats.length < targetCount) {
    console.log(`[Movie Assistant] Still need ${targetCount - clickedSeats.length} seat(s). Expanding to ALL rows in hall to fulfill required ${targetCount} seats...`);
    const allSeatElements = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-seat-id], [role="gridcell"], [data-seat-label], [data-testid*="seat"], button[aria-label*="seat"], button[aria-label*="Seat"]'
      )
    );
    await clickAvailableFromList(allSeatElements, undefined);
  }

  console.log(`[Movie Assistant] Total seats selected: ${clickedSeats.length}/${targetCount}`);

  let proceedClicked = false;
  if (autoProceed && clickedSeats.length > 0) {
    console.log('[Movie Assistant] Seats clicked. Polling for Continue / Checkout button...');
    proceedClicked = await clickProceedWithRetry(20, 300);
    console.log('[Movie Assistant] Proceed button clicked:', proceedClicked);
  }

  return {
    success: clickedSeats.length > 0,
    clickedSeats,
    proceedClicked,
  };
}

/**
 * Extract row and seat label from a seat element
 */
function extractSeatInfoFromElement(el: HTMLElement): { row: string; label: string } | null {
  const dataId = (el.getAttribute('data-seat-id') || el.getAttribute('data-seat-label') || '').trim().toUpperCase();
  if (dataId) {
    const match = dataId.match(/^([A-Z]+)(\d+)$/);
    if (match) return { row: match[1], label: dataId };
  }

  const aria = (el.getAttribute('aria-label') || '').toUpperCase();
  const rowMatch = aria.match(/ROW:?\s*([A-Z]+)/);
  const seatMatch = aria.match(/SEAT:?\s*([A-Z0-9]+)/);
  if (rowMatch && seatMatch) {
    const row = rowMatch[1];
    const sNum = seatMatch[1].replace(/^[A-Z]+/, '');
    return { row, label: `${row}${sNum}` };
  }

  const text = (el.textContent || '').trim().toUpperCase();
  const textMatch = text.match(/^([A-Z]+)(\d+)$/);
  if (textMatch) {
    return { row: textMatch[1], label: text };
  }

  return null;
}

/**
 * Wait for seat elements or SVG to be rendered in the DOM
 */
function waitForSeatElements(timeoutMs = 12000): Promise<void> {
  return new Promise(resolve => {
    const start = Date.now();
    const interval = setInterval(() => {
      const seats = document.querySelectorAll(
        '[data-seat-id], [role="gridcell"], [data-seat-label], [data-testid*="seat"], button[aria-label*="seat"], button[aria-label*="Seat"]'
      );
      if (seats.length > 0 || Date.now() - start > timeoutMs) {
        clearInterval(interval);
        resolve();
      }
    }, 250);
  });
}

function escapeCssAttr(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/(["\\\]])/g, '\\$1');
}

/**
 * Find seat element in DOM matching label (e.g. "L01", "L1", "K4")
 */
function findSeatElement(label: string): HTMLElement | null {
  const cleanLabel = label.trim().toUpperCase();
  const strippedNumber = cleanLabel.replace(/0+(\d+)$/, '$1'); // e.g. L01 -> L1
  const rowMatch = cleanLabel.match(/^([A-Z]+)(\d+)$/);
  const rowLetter = rowMatch ? rowMatch[1] : '';
  const numVal = rowMatch ? parseInt(rowMatch[2], 10) : null;
  const paddedNumber = rowLetter && numVal !== null ? `${rowLetter}${String(numVal).padStart(2, '0')}` : cleanLabel; // e.g. L1 -> L01
  const spacedLabel = rowLetter && numVal !== null ? `${rowLetter} ${numVal}` : cleanLabel;
  const spacedPaddedLabel = rowLetter && numVal !== null ? `${rowLetter} ${String(numVal).padStart(2, '0')}` : cleanLabel;
  const dashedLabel = rowLetter && numVal !== null ? `${rowLetter}-${numVal}` : cleanLabel;
  const dashedPaddedLabel = rowLetter && numVal !== null ? `${rowLetter}-${String(numVal).padStart(2, '0')}` : cleanLabel;

  const escClean = escapeCssAttr(cleanLabel);
  const escStripped = escapeCssAttr(strippedNumber);
  const escPadded = escapeCssAttr(paddedNumber);
  const escRow = escapeCssAttr(rowLetter);

  // 1. Direct attribute match (Ki Chole / Star Cineplex uses data-seat-id, data-seat-label, id)
  const selectors = [
    `[data-seat-id="${escClean}"]`,
    `[data-seat-id="${escStripped}"]`,
    `[data-seat-id="${escPadded}"]`,
    `[data-seat-label="${escClean}"]`,
    `[data-seat-label="${escStripped}"]`,
    `[data-seat-label="${escPadded}"]`,
    `[id="${escClean}"]`,
    `[id="${escStripped}"]`,
    `[id="${escPadded}"]`,
    `[data-testid*="${escClean}"]`,
    `[data-testid*="${escStripped}"]`,
  ];
  for (const sel of selectors) {
    try {
      const el = document.querySelector<HTMLElement>(sel);
      if (el) return el;
    } catch {
      // Ignore invalid selector edge cases
    }
  }

  // 2. Ki Chole aria-label matching: e.g. "Row L seat L01", "Row L seat 1", "Row L seat 01"
  if (rowLetter && numVal !== null) {
    const allSeats = Array.from(document.querySelectorAll<HTMLElement>('[role="gridcell"], [data-seat-id], button, [data-seat-label]'));
    for (const el of allSeats) {
      const aria = (el.getAttribute('aria-label') || '').toUpperCase();
      if (
        (aria.includes(`ROW ${rowLetter}`) || aria.includes(`ROW: ${rowLetter}`)) &&
        (aria.includes(`SEAT ${cleanLabel}`) ||
         aria.includes(`SEAT ${strippedNumber}`) ||
         aria.includes(`SEAT ${paddedNumber}`) ||
         aria.includes(`SEAT ${numVal}`) ||
         aria.includes(`SEAT ${String(numVal).padStart(2, '0')}`))
      ) {
        return el;
      }
    }
  }

  // 3. Fallback: aria-label contains cleanLabel, strippedNumber, or paddedNumber
  try {
    const byAria = document.querySelector<HTMLElement>(
      `[aria-label*="${escClean}"], [aria-label*="${escStripped}"], [aria-label*="${escPadded}"]`
    );
    if (byAria) return byAria;
  } catch {
    // Ignore invalid selector edge cases
  }

  // 4. By inner text
  const candidates = Array.from(document.querySelectorAll<HTMLElement>('[role="gridcell"], button, div[role="button"], svg text, span'));
  for (const b of candidates) {
    const text = b.textContent?.trim().toUpperCase();
    if (
      text === cleanLabel ||
      text === strippedNumber ||
      text === paddedNumber ||
      text === spacedLabel ||
      text === spacedPaddedLabel ||
      text === dashedLabel ||
      text === dashedPaddedLabel ||
      (numVal !== null && text === String(numVal) && b.closest(`[data-row="${escRow}"], [aria-label*="ROW ${escRow}"]`))
    ) {
      return b;
    }
  }

  return null;
}

/**
 * Poll for Continue / Proceed button until rendered, then click
 */
async function clickProceedWithRetry(maxAttempts = 20, intervalMs = 300): Promise<boolean> {
  for (let i = 0; i < maxAttempts; i++) {
    if (attemptClickProceedButton()) {
      return true;
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

/**
 * Find and click the Proceed/Continue/Buy button
 */
function attemptClickProceedButton(): boolean {
  // 1. Check Ki Chole specific aria-label: "Proceed to checkout with X seats..."
  const byAria = document.querySelector<HTMLElement>(
    'button[aria-label*="Proceed to checkout"], button[aria-label*="checkout"], button[aria-label*="Continue"]'
  );
  if (byAria && !byAria.hasAttribute('disabled')) {
    byAria.click();
    return true;
  }

  // 2. Find any button or link containing Proceed / Continue
  const candidateButtons = Array.from(
    document.querySelectorAll<HTMLElement>('button, a[role="button"], input[type="submit"]')
  );

  const proceedTexts = ['CONTINUE', 'PROCEED', 'BUY TICKETS', 'PROCEED TO CHECKOUT', 'BOOK NOW', 'NEXT', 'CONFIRM'];

  for (const btn of candidateButtons) {
    const text = btn.textContent?.trim().toUpperCase() || '';
    if (proceedTexts.some(p => text.includes(p)) && !btn.hasAttribute('disabled')) {
      btn.click();
      return true;
    }
  }

  return false;
}

/**
 * On checkout/payment page, show an assistant banner indicating seats are held
 */
if (
  window.location.pathname.includes('/checkout') ||
  window.location.pathname.includes('/payment')
) {
  showCheckoutAssistantBanner();
}

function showCheckoutAssistantBanner() {
  if (document.getElementById('movie-assistant-checkout-banner')) return;

  const banner = document.createElement('div');
  banner.id = 'movie-assistant-checkout-banner';
  banner.style.cssText = `
    position: fixed;
    top: 16px;
    right: 16px;
    z-index: 999999;
    background: #1c1917;
    color: #ffffff;
    border: 1px solid #dc2626;
    border-radius: 8px;
    padding: 12px 16px;
    box-shadow: 0 10px 25px rgba(0,0,0,0.4);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    max-width: 360px;
    font-size: 13px;
    line-height: 1.4;
  `;

  banner.innerHTML = `
    <div style="display: flex; align-items: center; gap: 8px; font-weight: 600; color: #ef4444; margin-bottom: 4px;">
      <span>🎬</span>
      <span>Movie Assistant: Seats Reserved</span>
    </div>
    <div style="color: #d6d3d1;">
      Your continuous seats have been selected! Please enter your phone number and complete payment (bKash / Nagad / Card) below.
    </div>
  `;

  document.body.appendChild(banner);
}

function showCounterClosedNotice() {
  if (document.getElementById('movie-assistant-closed-banner')) return;

  const banner = document.createElement('div');
  banner.id = 'movie-assistant-closed-banner';
  banner.style.cssText = `
    position: fixed;
    top: 16px;
    right: 16px;
    z-index: 999999;
    background: #450a0a;
    color: #fecaca;
    border: 1px solid #dc2626;
    border-radius: 8px;
    padding: 12px 16px;
    box-shadow: 0 10px 25px rgba(0,0,0,0.5);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    max-width: 360px;
    font-size: 13px;
    line-height: 1.4;
  `;

  banner.innerHTML = `
    <div style="display: flex; align-items: center; gap: 8px; font-weight: 600; color: #ef4444; margin-bottom: 4px;">
      <span>⚠️</span>
      <span>Online Booking Closed</span>
    </div>
    <div style="color: #fca5a5;">
      Online sales for this show closed (starts in &lt;60 minutes). Please open the extension and select the next available showtime.
    </div>
  `;

  document.body.appendChild(banner);
}

/**
 * Check if the Seat Drop Sniper is active and display the floating HUD
 */
async function checkSniperStateAndRenderHud() {
  try {
    const data = await chrome.storage.local.get('sniperState');
    if (data?.sniperState) {
      renderOrUpdateSniperHud(data.sniperState);
    }
  } catch (err) {
    console.warn('[Movie Assistant] Failed to check sniper state for HUD:', err);
  }
}

let keepAlivePort: chrome.runtime.Port | null = null;
let heartbeatInterval: any = null;

function ensureKeepAlive(isActive: boolean) {
  if (isActive) {
    if (!keepAlivePort && typeof chrome !== 'undefined' && chrome.runtime?.connect) {
      try {
        keepAlivePort = chrome.runtime.connect({ name: 'sniper-keepalive' });
        keepAlivePort.onDisconnect.addListener(() => {
          keepAlivePort = null;
          // Reconnect if still active
          setTimeout(() => {
            if (typeof chrome !== 'undefined' && chrome.storage?.local) {
              chrome.storage.local.get('sniperState').then(d => {
                if (d?.sniperState?.config?.active) ensureKeepAlive(true);
              }).catch(() => {});
            }
          }, 1000);
        });
      } catch (e) {}
    }

    if (!heartbeatInterval) {
      heartbeatInterval = setInterval(() => {
        if (typeof chrome !== 'undefined' && chrome.storage?.local) {
          chrome.storage.local.get('sniperState').then(d => {
            if (d?.sniperState?.config?.active) {
              chrome.runtime.sendMessage({ type: 'SNIPER_HEARTBEAT' }).then(res => {
                if (res?.state) renderOrUpdateSniperHud(res.state);
              }).catch(() => {});
            } else {
              ensureKeepAlive(false);
            }
          }).catch(() => {});
        }
      }, 2500);
    }
  } else {
    if (keepAlivePort) {
      try { keepAlivePort.disconnect(); } catch (e) {}
      keepAlivePort = null;
    }
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
  }
}

interface SniperHudNodes {
  root: HTMLDivElement;
  titleWrap: HTMLDivElement;
  dot: HTMLSpanElement;
  titleText: HTMLSpanElement;
  stopBtn: HTMLButtonElement;
  movieVal: HTMLElement;
  dateVal: HTMLElement;
  seatsVal: HTMLElement;
  refreshVal: HTMLElement;
  footer: HTMLDivElement;
}

let sniperHudNodes: SniperHudNodes | null = null;

function ensureSniperHudNodes(): SniperHudNodes {
  if (sniperHudNodes && document.body.contains(sniperHudNodes.root)) {
    return sniperHudNodes;
  }

  const existing = document.getElementById('movie-assistant-sniper-hud');
  if (existing) existing.remove();

  const root = document.createElement('div');
  root.id = 'movie-assistant-sniper-hud';
  root.style.cssText = `
    position: fixed;
    top: 14px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 9999999;
    background: #0c0a09;
    color: #fafaf9;
    border: 1px solid #dc2626;
    border-radius: 10px;
    padding: 10px 16px;
    box-shadow: 0 12px 30px rgba(0,0,0,0.6);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    min-width: 320px;
    max-width: 480px;
    font-size: 12px;
    line-height: 1.4;
    display: flex;
    flex-direction: column;
    gap: 6px;
    transition: all 0.2s ease;
  `;

  const header = document.createElement('div');
  header.style.cssText =
    'display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid #292524; padding-bottom: 6px;';

  const titleWrap = document.createElement('div');
  titleWrap.style.cssText = 'display: flex; align-items: center; gap: 6px; font-weight: 700;';

  const dot = document.createElement('span');
  dot.style.cssText = 'display: inline-block; width: 8px; height: 8px; border-radius: 50%;';

  const titleText = document.createElement('span');
  titleWrap.append(dot, titleText);

  const stopBtn = document.createElement('button');
  stopBtn.id = 'movie-assistant-stop-sniper-btn';
  stopBtn.type = 'button';
  stopBtn.style.cssText =
    'background: none; border: 1px solid #44403c; border-radius: 4px; color: #a8a29e; font-size: 11px; padding: 2px 6px; cursor: pointer;';
  stopBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'STOP_SNIPER', reason: 'User closed from page HUD' }, () => {
      removeSniperHud();
    });
  });

  header.append(titleWrap, stopBtn);

  const grid = document.createElement('div');
  grid.style.cssText =
    'display: grid; grid-template-columns: 1fr 1fr; gap: 4px; font-size: 11px; color: #d6d3d1;';

  const makeRow = (prefix: string, highlightColor?: string) => {
    const cell = document.createElement('div');
    cell.append(document.createTextNode(prefix));
    const strong = document.createElement('strong');
    if (highlightColor) strong.style.color = highlightColor;
    cell.append(strong);
    grid.append(cell);
    return strong;
  };

  const movieVal = makeRow('🎬 ');
  const dateVal = makeRow('📅 Target: ', '#ef4444');
  const seatsVal = makeRow('💺 Required: ');
  const refreshVal = makeRow('🔄 Refreshes: ');

  const footer = document.createElement('div');
  footer.style.cssText = 'font-size: 11px; margin-top: 2px;';

  root.append(header, grid, footer);
  document.body.appendChild(root);

  sniperHudNodes = {
    root,
    titleWrap,
    dot,
    titleText,
    stopBtn,
    movieVal,
    dateVal,
    seatsVal,
    refreshVal,
    footer,
  };
  return sniperHudNodes;
}

/**
 * Render or update in-page floating status HUD for the Sniper using safe DOM APIs
 */
function renderOrUpdateSniperHud(state: any) {
  if (!state || !state.config || (!state.config.active && state.status !== 'booked')) {
    removeSniperHud();
    return;
  }

  ensureKeepAlive(state.config.active);

  const { config, status, refreshCount = 0, bookedSeats } = state;
  const nodes = ensureSniperHudNodes();

  const isBooked = status === 'booked';
  const isWaiting = status === 'waiting_schedule';
  const accent = isBooked ? '#22c55e' : '#ef4444';

  nodes.titleWrap.style.color = accent;
  nodes.dot.style.background = accent;
  nodes.titleText.textContent = isBooked
    ? '🎉 Seats Secured!'
    : isWaiting
    ? '⏳ Sniper Scheduled'
    : '🎯 Seat Drop Sniper Active';
  nodes.stopBtn.textContent = isBooked ? 'Close ✖' : 'Stop Sniper ✖';

  nodes.movieVal.textContent = String(config.movieName ?? '');
  nodes.dateVal.textContent = String(config.targetDate ?? '');
  nodes.seatsVal.textContent = `${Number(config.requiredSeats) || 0} seats`;
  nodes.refreshVal.textContent = String(Number(refreshCount) || 0);

  nodes.footer.style.color = isBooked ? '#86efac' : '#a8a29e';
  nodes.footer.textContent = '';
  if (isBooked) {
    nodes.footer.append(document.createTextNode('Selected continuous seats: '));
    const seatsStrong = document.createElement('strong');
    seatsStrong.textContent = Array.isArray(bookedSeats) ? bookedSeats.join(', ') : '';
    nodes.footer.append(seatsStrong, document.createTextNode('. Ready for payment!'));
  } else if (isWaiting) {
    nodes.footer.textContent = 'Waiting for scheduled drop countdown...';
  } else {
    nodes.footer.textContent = `Auto-refreshing & scanning for newly opened seats every ${Number(config.intervalSeconds) || 2}s...`;
  }
}

function removeSniperHud() {
  ensureKeepAlive(false);
  sniperHudNodes = null;
  const hud = document.getElementById('movie-assistant-sniper-hud');
  if (hud) {
    hud.remove();
  }
}