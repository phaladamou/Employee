// Employee Chrome Bridge — Chrome does the work, Employee just asks.
// Connects to Employee on ws://127.0.0.1:17891 and executes requests
// with the chrome.tabs API. It never simulates input and never closes
// or relaunches Chrome.

const BRIDGE_URL = "ws://127.0.0.1:17891";

let socket = null;
let connecting = false;

function tabInfo(tab) {
  return {
    id: tab.id,
    title: tab.title || "",
    url: tab.url || "",
    active: Boolean(tab.active),
    windowId: tab.windowId,
  };
}

async function listTabs() {
  const tabs = await chrome.tabs.query({});
  return tabs.map(tabInfo);
}

// Ranked matching: a URL hit beats a title-only hit (a chat page ABOUT
// Gmail is not Gmail). Several candidates in the best tier = ambiguity:
// Chrome lists them and lets Employee pick by URL, never guesses.
function findCandidates(tabs, query) {
  const q = String(query || "").toLowerCase();
  if (!q) return [];
  const urlHits = tabs.filter((tab) => (tab.url || "").toLowerCase().includes(q));
  if (urlHits.length > 0) return urlHits;
  return tabs.filter((tab) => (tab.title || "").toLowerCase().includes(q));
}

async function activateTab(tab) {
  await chrome.tabs.update(tab.id, { active: true });
  if (typeof tab.windowId === "number") {
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch {
      // Focusing the window is best effort; the tab is active regardless.
    }
  }
  const fresh = await chrome.tabs.get(tab.id);
  return tabInfo(fresh);
}

async function handle(message) {
  const tabs = await listTabs();
  if (message.action === "list_tabs") {
    return { ok: true, tabs };
  }
  if (message.action === "activate") {
    const candidates = findCandidates(tabs, message.query);
    if (candidates.length === 0) return { ok: false, error: "tab_not_found", tabs };
    if (candidates.length > 1) {
      return { ok: false, error: "multiple_matches", tabs: candidates.map(tabInfo) };
    }
    return { ok: true, tabs, tab: await activateTab(candidates[0]) };
  }
  if (message.action === "open") {
    const candidates = message.query ? findCandidates(tabs, message.query) : [];
    if (candidates.length > 1) {
      return { ok: false, error: "multiple_matches", tabs: candidates.map(tabInfo) };
    }
    const hit = candidates[0] || null;
    if (hit) return { ok: true, tabs, tab: await activateTab(hit) };
    const created = await chrome.tabs.create({ url: message.url, active: true });
    return { ok: true, tabs, tab: tabInfo(created) };
  }
  return { ok: false, error: "unknown_action", tabs };
}

function connect() {
  if (connecting || (socket && socket.readyState <= 1)) return;
  connecting = true;
  try {
    socket = new WebSocket(BRIDGE_URL);
  } catch {
    connecting = false;
    scheduleReconnect();
    return;
  }
  socket.onopen = () => {
    connecting = false;
  };
  socket.onmessage = async (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!message || !message.id) return;
    try {
      const reply = await handle(message);
      socket.send(JSON.stringify({ id: message.id, ...reply }));
    } catch (err) {
      try {
        socket.send(
          JSON.stringify({
            id: message.id,
            ok: false,
            error: String((err && err.message) || err),
          }),
        );
      } catch {
        // Socket died while answering; next request reconnects.
      }
    }
  };
  socket.onclose = () => {
    connecting = false;
    socket = null;
    scheduleReconnect();
  };
  socket.onerror = () => {
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  };
}

function scheduleReconnect() {
  setTimeout(connect, 2000);
}

chrome.runtime.onInstalled.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.alarms.create("employee-bridge-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
connect();
