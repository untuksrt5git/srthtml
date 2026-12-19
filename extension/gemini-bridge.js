(() => {
  // Hindari memasang listener ganda jika skrip pernah diinjeksi sebelumnya.
  if (window.__SRT_GEMINI_BRIDGE_READY__) return;
  window.__SRT_GEMINI_BRIDGE_READY__ = true;

  let busy = false;
  let activeTaskId = null;
  const completedTaskIds = new Set();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const status = (message,returnTabId) => chrome.runtime.sendMessage({type:"SRT_GEMINI_PROGRESS",message,returnTabId});

  function findEditor() {
    return document.querySelector('rich-textarea [contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"][role="textbox"]') ||
      document.querySelector('textarea');
  }

  function findSendButton() {
    const buttons = [...document.querySelectorAll("button")];
    return buttons.find(b =>
      /send|kirim/i.test((b.getAttribute("aria-label")||"") + " " + (b.getAttribute("data-tooltip")||"")) && !b.disabled
    ) || document.querySelector('button[aria-label*="Send"],button[aria-label*="Kirim"]');
  }

  function readLastAnswer() {
    const selectors = [
      "model-response",
      "message-content",
      "[data-test-id*='model-response']",
      ".model-response-text",
      ".response-container",
      ".markdown-main-panel",
      "structured-content"
    ];
    const candidates = new Set();
    for (const selector of selectors) {
      for (const node of document.querySelectorAll(selector)) {
        if (!isActuallyVisible(node)) continue;
        const text = (node.innerText || node.textContent || "").trim();
        if (text) candidates.add(node);
      }
    }
    const ordered = [...candidates].sort((a, b) => {
      if (a === b) return 0;
      const relation = a.compareDocumentPosition(b);
      if (relation & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (relation & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });
    const last = ordered[ordered.length - 1];
    return last ? (last.innerText || last.textContent || "").trim() : "";
  }

  function isActuallyVisible(element) {
    if (!element || element.hidden || element.getAttribute("aria-hidden") === "true") return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    return element.getClientRects().length > 0;
  }

  function isGenerating() {
    return [...document.querySelectorAll("button")].some(button => {
      if (!isActuallyVisible(button)) return false;
      const label = [
        button.getAttribute("aria-label") || "",
        button.getAttribute("data-tooltip") || "",
        button.getAttribute("title") || "",
        button.innerText || ""
      ].join(" ");
      // Jangan gunakan kata "stop" secara umum: tombol audio/fitur lain
      // bisa tetap ada setelah jawaban selesai dan membuat antrean menunggu selamanya.
      return /(stop generating|stop response|stop generation|berhenti membuat|hentikan pembuatan|hentikan respons|menghentikan respons)/i.test(label);
    });
  }

  function signInRequired() {
    const bodyText = (document.body?.innerText || "").replace(/\\s+/g, " ").trim();
    return /sign in to keep chatting|sign in to continue chatting|masuk untuk melanjutkan chat|masuk untuk terus mengobrol/i.test(bodyText);
  }

  function extractCompleteJsonArray(text) {
    if (typeof text !== "string" || !text) return null;
    for (let start = 0; start < text.length; start++) {
      if (text[start] !== "[") continue;
      let depth = 0, inString = false, escaped = false;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === "[") depth++;
        else if (ch === "]") {
          depth--;
          if (depth === 0) {
            const candidate = text.slice(start, i + 1);
            try {
              if (Array.isArray(JSON.parse(candidate))) return candidate;
            } catch (_) { break; }
          }
        }
      }
    }
    return null;
  }

  function looksLikeCompleteJsonArray(text) {
    return extractCompleteJsonArray(text) !== null;
  }

  function normalizeAnswerText(text) {
    // JSON fences and surrounding prose are tolerated; otherwise keep raw text.
    return extractCompleteJsonArray(text) || text;
  }

  async function waitForAnswer(previous, timeoutMs=240000) {
    const start = Date.now();
    let stable = 0, last = "";
    while (Date.now()-start < timeoutMs) {
      await sleep(900);
      if (signInRequired()) {
        throw new Error("[sign_in_required] Gemini meminta login sebelum percakapan dapat dilanjutkan. Masuk secara manual di tab Gemini, lalu jalankan ulang tugas.");
      }
      const text = readLastAnswer();
      const generating = isGenerating();

      if (text && text !== previous) {
        if (text === last) stable++; else stable = 0;
        last = text;
        // Terima jawaban yang stabil setelah tombol stop hilang.
        // Jika isi sudah berupa JSON array lengkap dan valid, jangan tertahan
        // hanya karena indikator/tombol Gemini salah terbaca masih generating.
        if (stable >= 3 && (!generating || looksLikeCompleteJsonArray(text))) return text;
      }
    }
    const latest = readLastAnswer();
    if (latest && latest !== previous && !isGenerating()) return latest;
    throw new Error("Waktu tunggu jawaban Gemini habis. Jawaban belum berhasil dibaca otomatis; periksa tab Gemini.");
  }

  function sendFinished(payload, taskId, recordCompleted=true) {
    if (taskId && recordCompleted) {
      completedTaskIds.add(taskId);
      if (completedTaskIds.size > 30) completedTaskIds.delete(completedTaskIds.values().next().value);
    }
    chrome.runtime.sendMessage({type:"SRT_GEMINI_FINISHED",...payload,taskId:taskId||null});
  }

  async function run(task) {
    const taskId = task?.taskId || null;
    if (taskId && completedTaskIds.has(taskId)) return;
    if (busy) {
      // Reject only this incoming task; leave the active task untouched.
      sendFinished({
        error:"[busy] Bridge Gemini sedang memproses tugas lain; permintaan ini ditolak tanpa retry otomatis.",
        status:"failed",
        returnTabId:task?.returnTabId
      },taskId,taskId !== activeTaskId);
      return;
    }
    if (!task || !Array.isArray(task.items) || !task.items.length) {
      sendFinished({error:"[failed] Data tugas kosong atau tidak valid.",status:"failed",returnTabId:task?.returnTabId},taskId);
      return;
    }

    busy = true;
    activeTaskId = taskId;
    try {
      status("Menyiapkan prompt dan JSON…",task.returnTabId);
      if (signInRequired()) {
        throw new Error("[sign_in_required] Gemini meminta login sebelum percakapan dapat dilanjutkan. Masuk secara manual di tab Gemini, lalu jalankan ulang tugas.");
      }
      const previous = readLastAnswer();
      const editor = findEditor();
      if (!editor) throw new Error("Kolom pesan Gemini tidak ditemukan. Pastikan halaman Gemini selesai dimuat.");
      const prompt = task.prompt + "\n\nDATA JSON (" + task.items.length + " dialog):\n" + JSON.stringify(task.items,null,2);
      editor.focus();
      if (editor.tagName === "TEXTAREA") {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set;
        setter.call(editor,prompt);
        editor.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertText",data:prompt}));
      } else {
        editor.textContent = prompt;
        editor.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertText",data:prompt}));
      }
      await sleep(700);
      const send = findSendButton();
      if (!send) throw new Error("Tombol Kirim Gemini tidak ditemukan. Periksa kolom pesan.");
      send.click();
      status("Prompt terkirim. Menunggu jawaban Gemini…",task.returnTabId);
      const rawResult = await waitForAnswer(previous);
      const result = normalizeAnswerText(rawResult);
      sendFinished({result,status:"completed",returnTabId:task.returnTabId},taskId);
    } catch (error) {
      const message = error.message || String(error);
      const timedOut = /waktu tunggu jawaban Gemini habis/i.test(message);
      const failure = timedOut
        ? "[timed_out] " + message + " Tidak ada pengiriman ulang otomatis; periksa tab Gemini sebelum memutuskan pemulihan."
        : "[failed] " + message;
      status(timedOut ? "Tugas timed_out; tidak dikirim ulang otomatis." : "Tugas gagal: " + message,task?.returnTabId);
      sendFinished({error:failure,status:timedOut ? "timed_out" : "failed",returnTabId:task?.returnTabId},taskId);
    } finally {
      if (activeTaskId === taskId) activeTaskId = null;
      busy = false;
    }
  }

  chrome.runtime.onMessage.addListener(message => {
    if (message?.type === "SRT_GEMINI_RUN") run(message.task);
  });
})();