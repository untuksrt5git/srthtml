const APP_URL_MATCH = "https://untuksrt5git.github.io/srthtml/*";
const REQUEST_TAB_STORAGE_KEY = "srtLastRequestingAppTabId";
const PENDING_RESULTS_KEY = "srtPendingGeminiResults";
// Reserve most of chrome.storage.local quota for other extension state.
const MAX_PENDING_RESULT_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_RESULTS_BYTES = 6 * 1024 * 1024;
function getUtf8ByteLength(value) {
  return new TextEncoder().encode(String(value)).byteLength;
}
const ACTIVE_TASK_STORAGE_KEY = "srtActiveGeminiTask";
let lastRequestingAppTabId = null;
let pendingResultsWriteQueue = Promise.resolve();
const pendingResultDeliveries = new Map();
const pendingResultDeliveryQueues = new Map();
const pendingResultAckWaiters = new Map();
const activeGeminiTasks = new Map();
// First terminal event wins for the lifetime of this service-worker instance.
const committedTerminalTaskIds = new Set();
function createResultId() {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : "result-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}

function withPendingResultsWriteLock(work) {
  const operation = pendingResultsWriteQueue.then(work, work);
  pendingResultsWriteQueue = operation.catch(() => {});
  return operation;
}

function deliverPendingEntry(tabId, item) {
  if (!Number.isInteger(tabId) || !item?.taskId) return Promise.resolve(false);
  const key = tabId + ":" + item.taskId + ":" + (item.resultId || "legacy");
  const active = pendingResultDeliveries.get(key);
  if (active) return active;
  const operation = deliverToAppTab(tabId, {
    type:"SRT_AUTOMATION_RESULT",taskId:item.taskId,resultId:item.resultId,result:item.result,error:item.error
  }).finally(() => {
    if (pendingResultDeliveries.get(key) === operation) pendingResultDeliveries.delete(key);
  });
  pendingResultDeliveries.set(key, operation);
  return operation;
}

async function readPersistedActiveTask() {
  try {
    const stored = await chrome.storage.local.get(ACTIVE_TASK_STORAGE_KEY);
    const active = stored?.[ACTIVE_TASK_STORAGE_KEY];
    return active && typeof active.taskId === "string" ? active : null;
  } catch (error) {
    console.warn("Could not read persisted active Gemini task", error);
    throw error;
  }
}

async function persistActiveTask(record) {
  return withPendingResultsWriteLock(async () => {
    const stored = await chrome.storage.local.get(ACTIVE_TASK_STORAGE_KEY);
    const current = stored?.[ACTIVE_TASK_STORAGE_KEY];
    if (current?.taskId && current.taskId !== record.taskId) {
      throw new Error("Tugas Gemini lain masih tercatat aktif (" + current.taskId + "). Periksa tab Gemini sebelum melanjutkan.");
    }
    await chrome.storage.local.set({[ACTIVE_TASK_STORAGE_KEY]:record});
  });
}

async function markPersistedActiveTaskCompleted(taskId) {
  if (!taskId) return false;
  return withPendingResultsWriteLock(async () => {
    const stored = await chrome.storage.local.get(ACTIVE_TASK_STORAGE_KEY);
    const current = stored?.[ACTIVE_TASK_STORAGE_KEY];
    if (!current || current.taskId !== taskId) return false;
    await chrome.storage.local.set({[ACTIVE_TASK_STORAGE_KEY]:{...current,phase:"completed"}});
    return true;
  });
}

async function clearPersistedActiveTask(taskId) {
  if (!taskId) return false;
  return withPendingResultsWriteLock(async () => {
    const stored = await chrome.storage.local.get(ACTIVE_TASK_STORAGE_KEY);
    const current = stored?.[ACTIVE_TASK_STORAGE_KEY];
    if (!current || current.taskId !== taskId) return false;
    await chrome.storage.local.remove(ACTIVE_TASK_STORAGE_KEY);
    return true;
  });
}

async function rememberRequestingAppTab(tabId) {
  if (!Number.isInteger(tabId)) return;
  lastRequestingAppTabId = tabId;
  try {
    await chrome.storage.session.set({[REQUEST_TAB_STORAGE_KEY]: tabId});
  } catch (_) {
    // The in-memory value remains available if session storage is unavailable.
  }
}

async function getRequestingAppTabId(message) {
  if (Number.isInteger(message?.returnTabId)) return message.returnTabId;
  if (Number.isInteger(lastRequestingAppTabId)) return lastRequestingAppTabId;
  try {
    const stored = await chrome.storage.session.get(REQUEST_TAB_STORAGE_KEY);
    if (Number.isInteger(stored?.[REQUEST_TAB_STORAGE_KEY])) {
      lastRequestingAppTabId = stored[REQUEST_TAB_STORAGE_KEY];
      return lastRequestingAppTabId;
    }
  } catch (_) {
    // Fall through to a safe single-app fallback below.
  }
  return null;
}

async function findGeminiTab() {
  const tabs = await chrome.tabs.query({url:"https://gemini.google.com/*"});
  return tabs.find(t => t.active) || tabs[0] || null;
}

async function sendToGeminiTab(tabId, task, returnTabId) {
  const routedTask = {...task, returnTabId};
  const sendAndConfirm = async () => {
    const response = await chrome.tabs.sendMessage(tabId, {type:"SRT_GEMINI_RUN",task:routedTask});
    if (!response || response.ok !== true) {
      throw new Error("Tab Gemini tidak mengonfirmasi penerimaan tugas oleh gemini-bridge.js.");
    }
    return response;
  };
  try {
    return await sendAndConfirm();
  } catch (firstError) {
    if (!chrome.scripting || !chrome.scripting.executeScript) {
      throw new Error("Bridge Gemini belum mengonfirmasi penerimaan tugas dan browser tidak menyediakan API untuk memuatnya otomatis. Muat ulang tab Gemini dan extension, lalu coba lagi. Detail: " + (firstError.message || String(firstError)));
    }
    try {
      await chrome.scripting.executeScript({target:{tabId},files:["gemini-bridge.js"]});
      return await sendAndConfirm();
    } catch (retryError) {
      throw new Error("Bridge Gemini tidak dapat dimuat atau tidak mengonfirmasi penerimaan tugas. Periksa izin extension untuk gemini.google.com dan muat ulang tab Gemini. Detail: " + (retryError.message || String(retryError)));
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== "SRT_AUTOMATION_START") return;

  const returnTabId = sender?.tab?.id;
  const task = message.task || {};
  const taskId = task.taskId || null;

  // ACK ini hanya menandakan bahwa extension/background sudah menerima tugas.
  // Jangan menunggu pencarian tab atau respons Gemini sebelum memberi ACK ke Multi.
  sendResponse({ok:true,accepted:true,stage:"extension-received",taskId});

  // Pengiriman ke Gemini berjalan setelah ACK. Kegagalan tahap ini dikembalikan
  // sebagai hasil gagal yang terikat taskId, bukan dibiarkan menjadi timeout ACK.
  void (async () => {
    await rememberRequestingAppTab(returnTabId);
    // A result may have completed while the app page was reloading. Replay it
    // under the same stable taskId instead of submitting the prompt a second time.
    if (await deliverPendingResultForTask(returnTabId, taskId)) return;
    const persistedActive = await readPersistedActiveTask();
    if (persistedActive) {
      if (persistedActive.taskId === taskId && persistedActive.phase === "terminal") {
        throw new Error("[task_terminal_unpersisted] Hasil tugas sebelumnya sudah mencapai status terminal tetapi belum berhasil disimpan. Periksa tab Gemini dan aplikasi sebelum membuat tugas baru.");
      }
      if (persistedActive.taskId === taskId) {
        // The service worker may have restarted while Gemini was processing.
        // Never submit again when the durable record exists but its watcher is gone.
        const stillTracked = activeGeminiTasks.get(persistedActive.tabId);
        if (stillTracked?.taskId === taskId) return;
        const uncertain = {
          taskId,
          returnTabId,
          error:"[task_state_unknown] Extension kehilangan status proses Gemini setelah restart. Prompt tidak dikirim ulang. Periksa percakapan Gemini; mulai ulang hanya setelah memastikan tugas lama tidak lagi berjalan."
        };
        const saved = await savePendingResult(uncertain);
        if (saved) {
          await clearPersistedActiveTask(taskId);
          if (Number.isInteger(returnTabId)) await deliverPendingResults(returnTabId);
        } else if (Number.isInteger(returnTabId)) {
          if (await deliverPendingEntry(returnTabId,uncertain)) await clearPersistedActiveTask(taskId);
        }
        return;
      }
      throw new Error("Tugas Gemini lain masih tercatat aktif (" + persistedActive.taskId + "). Tugas baru ditahan agar tidak berjalan bersamaan.");
    }
    const tab = await findGeminiTab();
    if (!tab || !tab.id) {
      throw new Error("Tab Gemini tidak ditemukan. Buka gemini.google.com terlebih dahulu; proses ini tidak melakukan login otomatis.");
    }
    if (activeGeminiTasks.has(tab.id)) {
      throw new Error("Tab Gemini sudah memiliki tugas aktif yang dipantau. Tugas baru tidak dikirim agar tidak menimpa identitas tugas sebelumnya.");
    }
    // Persist the idempotency marker before the prompt can reach Gemini.
    // If durable storage fails, fail closed rather than send an untracked task.
    await persistActiveTask({tabId:tab.id,taskId,returnTabId,startedAt:Date.now()});
    activeGeminiTasks.set(tab.id,{taskId,returnTabId});
    try {
      await sendToGeminiTab(tab.id, task, returnTabId);
    } catch (error) {
      const active = activeGeminiTasks.get(tab.id);
      if (active?.taskId === taskId) activeGeminiTasks.delete(tab.id);
      await clearPersistedActiveTask(taskId);
      throw error;
    }
  })().catch(async error => {
    const detail = error?.message || String(error);
    const failure = {
      taskId,
      returnTabId,
      error:"[failed] " + detail
    };
    const saved = await savePendingResult(failure);
    if (Number.isInteger(returnTabId)) {
      if (saved) await deliverPendingResults(returnTabId);
      else await deliverPendingEntry(returnTabId,failure);
    } else {
      await forwardToRequestingApp(
        {returnTabId,taskId},
        {type:"SRT_AUTOMATION_RESULT",taskId,error:failure.error}
      );
    }
  });
});

async function deliverToAppTab(tabId, payload) {
  const sendAndConfirm = async () => {
    const response = await chrome.tabs.sendMessage(tabId, payload);
    if (!response || response.ok !== true) {
      throw new Error("Halaman Multi tidak mengonfirmasi penerimaan status/hasil.");
    }
    return true;
  };
  try {
    return await sendAndConfirm();
  } catch (firstError) {
    // Rebind the listener after an extension reload, then retry exactly once.
    if (!chrome.scripting || !chrome.scripting.executeScript) return false;
    try {
      await chrome.scripting.executeScript({target:{tabId},files:["app-bridge.js"]});
      return await sendAndConfirm();
    } catch (retryError) {
      console.warn("Could not deliver Gemini response to SRT app tab", tabId, retryError);
      return false;
    }
  }
}

async function forwardToRequestingApp(message, appMessage) {
  let tabId = await getRequestingAppTabId(message);
  if (Number.isInteger(tabId) && await deliverToAppTab(tabId, appMessage)) return true;

  // Compatibility fallback for older bridge scripts. Prefer the last app tab
  // remembered for this browser session; do not silently pick an unrelated tab.
  const tabs = await chrome.tabs.query({url:APP_URL_MATCH});
  if (tabs.length === 1 && Number.isInteger(tabs[0].id)) {
    return await deliverToAppTab(tabs[0].id, appMessage);
  }
  console.warn("Gemini reply could not be routed: requesting SRT page is unknown.");
  return false;
}

async function savePendingResult(message) {
  if (!message?.taskId) return;
  try {
    await withPendingResultsWriteLock(async () => {
      const stored = await chrome.storage.local.get(PENDING_RESULTS_KEY);
      const pending = Array.isArray(stored?.[PENDING_RESULTS_KEY]) ? stored[PENDING_RESULTS_KEY] : [];
      const index = pending.findIndex(item => item.taskId === message.taskId);
      const entry = {
        taskId:message.taskId,
        resultId:typeof message.resultId === "string" && message.resultId ? message.resultId : createResultId(),
        returnTabId:Number.isInteger(message.returnTabId) ? message.returnTabId : null,
        result:typeof message.result === "string" ? message.result : null,
        error:typeof message.error === "string" ? message.error : null,
        savedAt:Date.now()
      };
      const entryBytes = getUtf8ByteLength(JSON.stringify(entry));
      if (entryBytes > MAX_PENDING_RESULT_BYTES) {
        throw new Error("Pending Gemini result exceeds the 2 MiB per-result safety limit.");
      }
      if (index >= 0) pending[index] = entry;
      else pending.push(entry);
      // Keep every unacknowledged result. Refuse the new write rather than
      // silently evicting an older result when the bounded storage budget is full.
      const pendingBytes = getUtf8ByteLength(JSON.stringify(pending));
      if (pendingBytes > MAX_PENDING_RESULTS_BYTES) {
        throw new Error("Pending Gemini results exceed the 6 MiB storage budget; live delivery will be attempted.");
      }
      await chrome.storage.local.set({[PENDING_RESULTS_KEY]:pending});
    });
    return true;
  } catch (error) {
    console.warn("Could not persist pending Gemini result", error);
    return false;
  }
}

// Serialize the complete terminal decision, pending-result write, and active-marker
// transition. The first valid terminal event wins; later completion/interruption
// events cannot replace it by taskId.
async function commitTerminalResult(message) {
  if (!message?.taskId) return {accepted:false,saved:false,entry:null};
  return withPendingResultsWriteLock(async () => {
    const stored = await chrome.storage.local.get([ACTIVE_TASK_STORAGE_KEY,PENDING_RESULTS_KEY]);
    const active = stored?.[ACTIVE_TASK_STORAGE_KEY];
    const pending = Array.isArray(stored?.[PENDING_RESULTS_KEY]) ? stored[PENDING_RESULTS_KEY] : [];
    const existing = pending.find(item => item.taskId === message.taskId);
    if (existing) {
      committedTerminalTaskIds.add(message.taskId);
      return {accepted:false,saved:true,entry:existing};
    }
    if (!active || active.taskId !== message.taskId) return {accepted:false,saved:false,entry:null};
    const resultId = typeof message.resultId === "string" && message.resultId
      ? message.resultId : (active.phase === "terminal" && active.resultId ? active.resultId : createResultId());
    if (active.phase === "terminal" && active.resultId && active.resultId !== resultId) {
      return {accepted:false,saved:false,entry:null};
    }
    if (committedTerminalTaskIds.has(message.taskId) && active.phase !== "terminal") {
      return {accepted:false,saved:false,entry:null};
    }
    const entry = {
      taskId:message.taskId,
      resultId,
      returnTabId:Number.isInteger(message.returnTabId) ? message.returnTabId :
        (Number.isInteger(active.returnTabId) ? active.returnTabId : null),
      result:typeof message.result === "string" ? message.result : null,
      error:typeof message.error === "string" ? message.error : null,
      savedAt:Date.now()
    };
    committedTerminalTaskIds.add(message.taskId);
    const next = pending.concat(entry);
    try {
      if (getUtf8ByteLength(JSON.stringify(entry)) > MAX_PENDING_RESULT_BYTES ||
          getUtf8ByteLength(JSON.stringify(next)) > MAX_PENDING_RESULTS_BYTES) {
        throw new Error("Pending Gemini result exceeds the configured storage budget.");
      }
      // Store the terminal claim and result together before clearing the active marker.
      await chrome.storage.local.set({
        [PENDING_RESULTS_KEY]:next,
        [ACTIVE_TASK_STORAGE_KEY]:{...active,phase:"terminal",resultId:entry.resultId}
      });
    } catch (error) {
      console.warn("Could not persist terminal Gemini result", error);
      // Preserve a small durable terminal claim where possible, so a later
      // competing terminal event cannot overwrite the first one after restart.
      try {
        await chrome.storage.local.set({
          [ACTIVE_TASK_STORAGE_KEY]:{...active,phase:"terminal",resultId:entry.resultId}
        });
      } catch (markerError) {
        console.warn("Could not persist terminal task claim", markerError);
      }
      return {accepted:true,saved:false,entry};
    }
    try {
      await chrome.storage.local.remove(ACTIVE_TASK_STORAGE_KEY);
    } catch (error) {
      // The result itself is durable. Leave the terminal marker for the matching
      // app ACK to clear; do not make the bridge retry an already-saved result.
      console.warn("Could not clear terminal active marker; awaiting matching ACK", error);
    }
    return {accepted:true,saved:true,entry};
  });
}

function pendingResultDeliveryKey(tabId,item) {
  return tabId + ":" + item.taskId + ":" + (item.resultId || "legacy");
}

function createPendingResultAckWaiter(tabId,item,timeoutMs=30000) {
  const key = pendingResultDeliveryKey(tabId,item);
  const existing = pendingResultAckWaiters.get(key);
  if (existing) return existing;
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  const waiter = {
    promise,
    finish(value) {
      if (pendingResultAckWaiters.get(key) !== waiter) return;
      pendingResultAckWaiters.delete(key);
      clearTimeout(waiter.timer);
      resolve(value);
    },
    timer:setTimeout(() => {
      waiter.finish(false);
    },timeoutMs)
  };
  pendingResultAckWaiters.set(key,waiter);
  return waiter;
}

async function deliverPendingResultsNow(tabId) {
  if (!Number.isInteger(tabId)) return;
  try {
    const stored = await chrome.storage.local.get(PENDING_RESULTS_KEY);
    const pending = Array.isArray(stored?.[PENDING_RESULTS_KEY]) ? stored[PENDING_RESULTS_KEY] : [];
    // Deliver one result at a time. Transport receipt is not durable app ACK:
    // do not advance until the exact resultId has been persisted and ACKed.
    for (const item of pending) {
      if (Number.isInteger(item.returnTabId) && item.returnTabId !== tabId) continue;
      if (!Number.isInteger(item.returnTabId)) continue;
      const waiter = createPendingResultAckWaiter(tabId,item);
      const delivered = await deliverPendingEntry(tabId,item);
      if (!delivered) {
        waiter.finish(false);
        break;
      }
      const acknowledged = await waiter.promise;
      if (!acknowledged) {
        console.warn("Pending Gemini delivery paused until app ACK",item.taskId,item.resultId || "legacy");
        break;
      }
    }
  } catch (error) {
    console.warn("Could not replay pending Gemini results", error);
  }
}

async function deliverPendingResults(tabId) {
  if (!Number.isInteger(tabId)) return;
  const previous = pendingResultDeliveryQueues.get(tabId) || Promise.resolve();
  const operation = previous.then(
    () => deliverPendingResultsNow(tabId),
    () => deliverPendingResultsNow(tabId)
  );
  pendingResultDeliveryQueues.set(tabId,operation);
  try {
    await operation;
  } finally {
    if (pendingResultDeliveryQueues.get(tabId) === operation) pendingResultDeliveryQueues.delete(tabId);
  }
}

async function deliverPendingResultForTask(tabId, taskId) {
  if (!Number.isInteger(tabId) || !taskId) return false;
  try {
    const stored = await chrome.storage.local.get(PENDING_RESULTS_KEY);
    const pending = Array.isArray(stored?.[PENDING_RESULTS_KEY]) ? stored[PENDING_RESULTS_KEY] : [];
    const item = pending.find(entry => entry.taskId === taskId);
    if (!item) return false;
    if (Number.isInteger(item.returnTabId) && item.returnTabId !== tabId) {
      // Browser restart can assign a new tab ID. Reclaim only if the old
      // origin tab no longer exists as this app; never steal from a live app tab.
      try {
        const oldTab = await chrome.tabs.get(item.returnTabId);
        if (oldTab?.url?.startsWith("https://untuksrt5git.github.io/srthtml/")) return false;
      } catch (_) {
        // Old tab ID is gone; matching stable taskId may be claimed by resumed app.
      }
      const claimed = await withPendingResultsWriteLock(async () => {
        const latest = await chrome.storage.local.get(PENDING_RESULTS_KEY);
        const entries = Array.isArray(latest?.[PENDING_RESULTS_KEY]) ? latest[PENDING_RESULTS_KEY] : [];
        const index = entries.findIndex(entry => entry.taskId === taskId);
        if (index < 0) return null;
        if (entries[index].returnTabId !== item.returnTabId) return null;
        entries[index] = {...entries[index],returnTabId:tabId};
        await chrome.storage.local.set({[PENDING_RESULTS_KEY]:entries});
        return entries[index];
      });
      if (!claimed) return false;
      Object.assign(item,claimed);
    }
    await deliverPendingEntry(tabId,item);
    return true;
  } catch (error) {
    console.warn("Could not replay matching Gemini result", error);
    return false;
  }
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== "SRT_APP_RESULT_ACK" || !message.taskId || !Number.isInteger(sender?.tab?.id)) return;
  void withPendingResultsWriteLock(async () => {
    const stored = await chrome.storage.local.get([PENDING_RESULTS_KEY,ACTIVE_TASK_STORAGE_KEY]);
    const pending = Array.isArray(stored?.[PENDING_RESULTS_KEY]) ? stored[PENDING_RESULTS_KEY] : [];
    const active = stored?.[ACTIVE_TASK_STORAGE_KEY];
    const matchesAck = item => item.taskId === message.taskId &&
      item.returnTabId === sender.tab.id &&
      (message.resultId ? item.resultId === message.resultId : !item.resultId);
    const owned = pending.some(matchesAck);
    if (!owned) return;
    const remaining = pending.filter(item => !matchesAck(item));
    await chrome.storage.local.set({[PENDING_RESULTS_KEY]:remaining});
    if (active?.taskId === message.taskId && active.phase === "terminal" &&
        message.resultId && active.resultId === message.resultId) {
      try {
        await chrome.storage.local.remove(ACTIVE_TASK_STORAGE_KEY);
      } catch (error) {
        console.warn("Could not clear acknowledged terminal marker",error);
      }
    }
    const waiter = pendingResultAckWaiters.get(pendingResultDeliveryKey(sender.tab.id,{taskId:message.taskId,resultId:message.resultId}));
    if (waiter) waiter.finish(true);
  }).catch(error => {
    console.warn("Could not acknowledge processed Gemini result", error);
  });
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === "SRT_APP_BRIDGE_READY" && Number.isInteger(sender?.tab?.id)) {
    void deliverPendingResults(sender.tab.id);
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== "SRT_GEMINI_FINISHED" || !message.taskId) return;
  for (const [tabId, active] of activeGeminiTasks) {
    if (active.taskId === message.taskId) activeGeminiTasks.delete(tabId);
  }
  void (async () => {
    const terminal = await commitTerminalResult(message);
    if (!terminal.accepted && !terminal.saved) {
      console.warn("Ignoring duplicate/stale Gemini completion", message.taskId);
      if (sendResponse) sendResponse({ok:false,persisted:false});
      return;
    }
    const tabId = Number.isInteger(terminal.entry.returnTabId)
      ? terminal.entry.returnTabId : await getRequestingAppTabId(message);
    if (Number.isInteger(tabId)) {
      if (terminal.saved) await deliverPendingResults(tabId);
      else await deliverPendingEntry(tabId,terminal.entry);
    }
    if (sendResponse) sendResponse({ok:true,persisted:terminal.saved === true,resultId:terminal.entry?.resultId || null});
  })().catch(error => {
    console.warn("Could not finalize Gemini task result", message.taskId, error);
    if (sendResponse) sendResponse({ok:false,persisted:false,error:error?.message || String(error)});
  });
  return true;
});

async function reportInterruptedGeminiTask(tabId, reason) {
  let active = activeGeminiTasks.get(tabId);
  if (!active) {
    try {
      const persisted = await readPersistedActiveTask();
      if (persisted?.tabId === tabId && persisted.phase !== "completed") active = persisted;
    } catch (_) {
      return;
    }
  }
  if (!active) return;
  activeGeminiTasks.delete(tabId);
  const message = {
    taskId:active.taskId,
    returnTabId:active.returnTabId,
    error:"[gemini_tab_interrupted] " + reason + " Tugas tidak dikirim ulang otomatis; periksa percakapan Gemini sebelum melanjutkan.",
    status:"interrupted"
  };
  const terminal = await commitTerminalResult(message);
  if (!terminal.accepted) return;
  const targetTabId = Number.isInteger(terminal.entry.returnTabId) ? terminal.entry.returnTabId : active.returnTabId;
  if (Number.isInteger(targetTabId)) {
    if (terminal.saved) await deliverPendingResults(targetTabId);
    else await deliverPendingEntry(targetTabId,terminal.entry);
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo?.status === "loading") {
    void reportInterruptedGeminiTask(tabId,"Tab Gemini dimuat ulang atau berpindah halaman ketika tugas masih berjalan.");
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void reportInterruptedGeminiTask(tabId,"Tab Gemini ditutup ketika tugas masih berjalan.");
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== "SRT_GEMINI_PROGRESS") return;
  if (typeof message.taskId !== "string" || !message.taskId) {
    console.warn("Ignoring Gemini progress without task identity.");
    sendResponse({ok:false,delivered:false,error:"Missing taskId"});
    return;
  }

  // Keep the MV3 service worker event alive until the direct status relay has
  // reached app-bridge.js. The status path is deliberately separate from the
  // durable pending-result + app-ACK path used for terminal results.
  void forwardToRequestingApp(
    message,
    {type:"SRT_AUTOMATION_STATUS",taskId:message.taskId,message:message.message}
  ).then(delivered => {
    if (sendResponse) sendResponse({ok:delivered === true,delivered:delivered === true,taskId:message.taskId});
  }).catch(error => {
    console.warn("Could not forward Gemini progress status",message.taskId,error);
    if (sendResponse) sendResponse({ok:false,delivered:false,taskId:message.taskId,error:error?.message || String(error)});
  });
  return true;
});
