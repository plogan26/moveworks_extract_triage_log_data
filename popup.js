'use strict';

const termsBox = document.getElementById('terms');
const partialBox = document.getElementById('partial');
const startButton = document.getElementById('start');
const message = document.getElementById('message');

termsBox.value = localStorage.getItem('terms') || '';
partialBox.checked = localStorage.getItem('partial') === 'true';

function remember() {
  localStorage.setItem('terms', termsBox.value);
  localStorage.setItem('partial', String(partialBox.checked));
}
termsBox.addEventListener('input', remember);
partialBox.addEventListener('change', remember);

function isMoveworks(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && hostname.endsWith('.moveworks.com');
  } catch {
    return false;
  }
}

async function startExport() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !isMoveworks(tab.url)) {
    throw new Error('This tab is not a Moveworks page. Open Built-in Plugin Logs on your moveworks.com site first.');
  }
  const target = { tabId: tab.id };
  await chrome.scripting.executeScript({
    target, world: 'MAIN', files: ['xlsx.full.min.js', 'scraper.js'],
  });
  const terms = termsBox.value.split(/\r?\n/).map((t) => t.trim()).filter(Boolean);
  // start() returns immediately (true = started); the export carries on in the page.
  const [{ result: started }] = await chrome.scripting.executeScript({
    target, world: 'MAIN',
    func: (options) => window.__mwLogExporter.start(options),
    args: [{ terms, partial: partialBox.checked }],
  });
  if (!started) throw new Error('An export is already running in this tab. See the NTLT panel at the bottom right.');
}

startButton.addEventListener('click', async () => {
  remember();
  message.textContent = '';
  startButton.disabled = true;
  try {
    await startExport();
    window.close();
  } catch (error) {
    message.textContent = error.message || String(error);
    startButton.disabled = false;
  }
});
