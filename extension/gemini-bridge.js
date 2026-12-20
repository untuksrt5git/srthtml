(() => {
  // Hindari memasang listener ganda jika skrip pernah diinjeksi sebelumnya.
  if (window.__SRT_GEMINI_BRIDGE_READY__) return;
  window.__SRT_GEMINI_BRIDGE_READY__ = true;

  let busy = false;
  let activeTaskId = null;
  let activeTaskState = null;
  const completedTaskIds = new Set();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  // Extension dapat di-reload ketika tab Gemini masih terbuka. Dalam kondisi itu
  // runtime lama sudah invalid; abaikan pesan status/hasil tanpa unhandled rejection.
  function safeRuntimeSendMessage(message) {
    try {
      if (!chrome?.runtime?.id || typeof chrome.runtime.sendMessage !== "function") {
        return Promise.resolve(null);
      }
      return Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => null);
    } catch (_) {
      return Promise.resolve(null);
    }
  }

  const status = (message,returnTabId) =>
    safeRuntimeSendMessage({type:"SRT_GEMINI_PROGRESS",message,returnTabId});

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

  function readLastAnswerSnapshot() {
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
    const node = ordered[ordered.length - 1] || null;
    return {node,text:node ? (node.innerText || node.textContent || "").trim() : ""};
  }

  function readLastAnswer() {
    return readLastAnswerSnapshot().text;
  }

  function isActuallyVisible(element) {
    if (!element || element.hidden || element.getAttribute("aria-hidden") === "true") return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    return element.getClientRects().length > 0;
  }

  const STOP_GENERATING_PATTERN = /(stop generating|stop response|stop generation|berhenti membuat|hentikan pembuatan|hentikan respons|menghentikan respons)/i;

  function findStopGeneratingButton() {
    return [...document.querySelectorAll("button, [role='button']")].find(button => {
      if (!isActuallyVisible(button) || isControlDisabled(button)) return false;
      const label = [
        button.getAttribute("aria-label") || "",
        button.getAttribute("data-tooltip") || "",
        button.getAttribute("title") || "",
        button.innerText || ""
      ].join(" ");
      return STOP_GENERATING_PATTERN.test(label);
    }) || null;
  }

  function isGenerating() {
    return Boolean(findStopGeneratingButton());
  }

  function cancelActiveTask(taskId) {
    if (!taskId || !busy || !activeTaskId || taskId !== activeTaskId || !activeTaskState) return false;
    activeTaskState.cancelled = true;
    const stopButton = findStopGeneratingButton();
    if (stopButton) {
      try { stopButton.click(); } catch (_) {}
    }
    return true;
  }

  function throwIfCancelled(taskState) {
    if (taskState?.cancelled) throw new Error("[cancelled] Tugas dihentikan melalui Reset Proyek.");
  }

  function hasSignInPromptText() {
    const bodyText = (document.body?.innerText || "").replace(/\s+/g, " ").trim();
    return SIGN_IN_PROMPT_PATTERN.test(bodyText);
  }

  const SIGN_IN_PROMPT_PATTERN = /sign in to keep chatting|sign in to continue chatting|masuk untuk melanjutkan chat|masuk untuk terus mengobrol/i;
  const NOT_NOW_PATTERN = /^(not now|nanti saja|lain kali|tidak sekarang)$/i;

  function isControlDisabled(element) {
    if (!element) return true;
    if (element.disabled || element.getAttribute("aria-disabled") === "true") return true;
    if (typeof element.matches === "function" && element.matches(":disabled")) return true;
    const classValue = typeof element.className === "string"
      ? element.className
      : (element.getAttribute("class") || "");
    return /\b(disabled|is-disabled|mat-mdc-button-disabled)\b/i.test(classValue);
  }

  // Menjelajahi elemen di dalam root, termasuk Shadow DOM yang terbuka.
  // Pencarian tombol tetap dibatasi pada kontainer dialog yang sudah dikenali.
  function collectElementsIncludingShadow(root) {
    const elements = [];
    const visitedRoots = new Set();
    const visit = currentRoot => {
      if (!currentRoot || typeof currentRoot.querySelectorAll !== "function" || visitedRoots.has(currentRoot)) return;
      visitedRoots.add(currentRoot);
      for (const element of currentRoot.querySelectorAll("*")) {
        elements.push(element);
        if (element.shadowRoot) visit(element.shadowRoot);
      }
    };
    visit(root);
    return elements;
  }

  function getTextIncludingShadow(element) {
    if (!element) return "";
    const parts = [element.innerText || element.textContent || ""];
    for (const child of collectElementsIncludingShadow(element)) {
      if (child.shadowRoot) {
        parts.push(child.shadowRoot.innerText || child.shadowRoot.textContent || "");
      }
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }

  function getActionLabel(element) {
    return [
      element.innerText || "",
      element.textContent || "",
      element.getAttribute("aria-label") || "",
      element.getAttribute("data-tooltip") || "",
      element.getAttribute("title") || ""
    ]
      .map(value => value.replace(/\s+/g, " ").trim())
      .filter(Boolean);
  }

  function isEnabledAction(element) {
    return Boolean(element && !isControlDisabled(element));
  }

  function findNotNowButton(dialogRoot) {
    if (!dialogRoot || typeof dialogRoot.querySelectorAll !== "function") return null;
    const candidates = collectElementsIncludingShadow(dialogRoot)
      .filter(element => element.matches("button, [role='button'], a"));
    return candidates.find(element =>
      isActuallyVisible(element) &&
      isEnabledAction(element) &&
      getActionLabel(element).some(label => NOT_NOW_PATTERN.test(label))
    ) || null;
  }

  function findSignInDialog() {
    const dialogSelector = "dialog, [role='dialog'], [aria-modal='true'], .modal, .dialog, .signed-out-wall-dialog, sign-in-nudge-dialog";
    const matchingContainers = collectElementsIncludingShadow(document).filter(element =>
      element.matches(dialogSelector) &&
      isActuallyVisible(element) &&
      SIGN_IN_PROMPT_PATTERN.test(getTextIncludingShadow(element))
    );

    if (!matchingContainers.length) return null;

    // Utamakan kontainer terkecil yang tetap mencakup teks login dan tombol Not now.
    // Jika tombolnya tidak ada, kembalikan kontainer dialog terluar yang cocok
    // agar kegagalan dapat dilaporkan tanpa mencari tombol di luar dialog.
    const containersWithAction = matchingContainers.filter(container => findNotNowButton(container));
    const countDescendants = element => collectElementsIncludingShadow(element).length;
    if (containersWithAction.length) {
      containersWithAction.sort((a, b) => countDescendants(a) - countDescendants(b));
      return containersWithAction[0];
    }
    matchingContainers.sort((a, b) => countDescendants(b) - countDescendants(a));
    return matchingContainers[0];
  }

  function isEditorReady(editor = findEditor()) {
    if (!editor || !isActuallyVisible(editor)) return false;
    if (editor.disabled || editor.readOnly || editor.getAttribute("aria-disabled") === "true") return false;
    if (editor.getAttribute("aria-readonly") === "true") return false;
    if (editor.hasAttribute("contenteditable") && editor.getAttribute("contenteditable") === "false") return false;
    return true;
  }

  function isGuestChatBlocked() {
    // Dialog yang terdeteksi secara eksplisit adalah penghalang yang pasti.
    if (findSignInDialog()) return true;

    const editor = findEditor();
    // Teks ajakan login yang menetap di halaman bukan bukti blokir
    // apabila editor masih terlihat dan siap menerima pesan.
    if (!editor || !isActuallyVisible(editor) || isEditorReady(editor)) return false;
    if (!hasSignInPromptText()) return false;

    // Tanpa dialog, anggap terblokir hanya jika editor yang terlihat
    // secara eksplisit dinonaktifkan/tidak dapat diedit.
    return Boolean(
      editor.disabled ||
      editor.readOnly ||
      editor.getAttribute("aria-disabled") === "true" ||
      editor.getAttribute("aria-readonly") === "true" ||
      (editor.hasAttribute("contenteditable") && editor.getAttribute("contenteditable") === "false")
    );
  }

  async function dismissSignInPromptIfPossible(taskState, checkNonDialogBlock = true) {
    const dialog = findSignInDialog();

    // Hanya dialog teridentifikasi yang boleh memicu pencarian/klik Not now.
    // Teks ajakan login di header/banner tidak otomatis dianggap sebagai dialog.
    if (!dialog) {
      if (checkNonDialogBlock && isGuestChatBlocked()) {
        return {
          detected:true,
          dismissed:false,
          reason:"Editor pesan terlihat tetapi dinonaktifkan bersamaan dengan teks pembatasan sesi tamu. Tidak ada tombol di luar dialog yang diklik."
        };
      }
      return {detected:false,dismissed:false,reason:""};
    }

    if (taskState.notNowClicked) {
      return {
        detected:true,
        dismissed:false,
        reason:"Tombol Not now sudah pernah diklik untuk tugas ini, tetapi dialog permintaan login masih terlihat."
      };
    }

    const button = findNotNowButton(dialog);
    if (!button) {
      return {
        detected:true,
        dismissed:false,
        reason:"Dialog permintaan login ditemukan, tetapi tombol Not now yang terlihat dan aktif tidak ditemukan di dalam dialog."
      };
    }

    // Tandai sebelum klik agar satu tugas tidak pernah mengulang klik pada tombol ini.
    taskState.notNowClicked = true;
    try {
      button.click();
    } catch (error) {
      return {
        detected:true,
        dismissed:false,
        reason:"Klik Not now gagal dijalankan: " + (error?.message || String(error))
      };
    }

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(250);
      const currentDialog = findSignInDialog();
      if (!currentDialog && isEditorReady()) {
        return {detected:true,dismissed:true,reason:""};
      }
    }

    if (findSignInDialog()) {
      return {
        detected:true,
        dismissed:false,
        reason:"Dialog permintaan login tetap terlihat setelah tombol Not now diklik satu kali."
      };
    }
    return {
      detected:true,
      dismissed:false,
      reason:"Dialog sudah tidak terlihat, tetapi editor pesan Gemini belum siap menerima input."
    };
  }

  async function ensureGuestAccess(taskState, checkNonDialogBlock = true) {
    const result = await dismissSignInPromptIfPossible(taskState,checkNonDialogBlock);
    if (result.detected && !result.dismissed) {
      throw new Error("[guest_access_blocked] " + result.reason + " Proses dihentikan tanpa mencoba login atau menekan tombol lain.");
    }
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

  // Terima hanya objek yang memiliki ID dari tugas aktif dan teks terjemahan.
  // Array parsial diperbolehkan; Multi menangani ID yang masih hilang.
  function hasExpectedResponseIds(text, expectedItems) {
    const json = extractCompleteJsonArray(text);
    if (!json) return false;
    try {
      const parsed = JSON.parse(json);
      if (!Array.isArray(parsed) || !parsed.length) return false;
      const expected = new Set((expectedItems || []).map(item => Number(item.i ?? item.id)));
      return parsed.every(item => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return false;
        const id = Number(item.i ?? item.id ?? item.ID);
        const value = item.t ?? item.text ?? item.translation;
        return Number.isInteger(id) && expected.has(id) &&
          typeof value === "string" && value.trim().length > 0;
      });
    } catch (_) {
      return false;
    }
  }

  // Kenali penolakan kebijakan sebagai jawaban terminal, bukan menunggu JSON sampai timeout.
  function isGeminiPolicyRefusal(text) {
    return /(?:saya tidak dapat|i(?:'m| am) unable to)\s+(?:menerjemahkan|memproses|translate|process)[\s\S]{0,240}(?:konten seksual eksplisit|sexual(?:ly)? explicit content)/i.test(String(text || ""));
  }

  function normalizeAnswerText(text) {
    // JSON fences and surrounding prose are tolerated; otherwise keep raw text.
    return extractCompleteJsonArray(text) || text;
  }

  async function waitForAnswer(previousSnapshot, expectedItems, timeoutMs=45000, taskState={notNowClicked:false}) {
    const start = Date.now();
    let stable = 0, last = "";
    while (Date.now()-start < timeoutMs) {
      throwIfCancelled(taskState);
      await sleep(900);
      throwIfCancelled(taskState);
      const generating = isGenerating();
      const snapshot = readLastAnswerSnapshot();
      const text = snapshot.text;
      const isNewAnswer = !!text && (
        text !== previousSnapshot?.text ||
        (!!snapshot.node && snapshot.node !== previousSnapshot?.node)
      );

      if (isNewAnswer) {
        // Penolakan adalah jawaban terminal. Identitas node ikut diperiksa
        // agar penolakan berulang dengan teks identik tetap terdeteksi.
        if (isGeminiPolicyRefusal(text)) return text;
        if (text === last) stable++; else stable = 0;
        last = text;
        const hasExpectedIds = hasExpectedResponseIds(text, expectedItems);
        if (stable >= 2 && (hasExpectedIds || !generating)) return text;
      }

      await ensureGuestAccess(taskState,!generating);
    }
    const latest = readLastAnswerSnapshot();
    const isNewLatest = !!latest.text && (
      latest.text !== previousSnapshot?.text ||
      (!!latest.node && latest.node !== previousSnapshot?.node)
    );
    if (isNewLatest && !isGenerating()) return latest.text;
    throw new Error("Waktu tunggu jawaban Gemini habis setelah 45 detik. Jawaban belum selesai atau belum dapat dibaca; periksa tab Gemini.");
  }

  function sendFinished(payload, taskId, recordCompleted=true) {
    if (taskId && recordCompleted) {
      completedTaskIds.add(taskId);
      if (completedTaskIds.size > 30) completedTaskIds.delete(completedTaskIds.values().next().value);
    }
    safeRuntimeSendMessage({type:"SRT_GEMINI_FINISHED",...payload,taskId:taskId||null});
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
    const taskState = {notNowClicked:false,cancelled:false};
    activeTaskState = taskState;
    try {
      const signInState = taskState;
      status("Memeriksa akses tamu dan menyiapkan prompt…",task.returnTabId);
      await ensureGuestAccess(signInState);
      throwIfCancelled(taskState);
      const previous = readLastAnswerSnapshot();
      const editor = findEditor();
      if (!isEditorReady(editor)) {
        if (isGuestChatBlocked()) {
          throw new Error("[guest_access_blocked] Sesi tamu tampaknya dibatasi: editor pesan tidak dapat digunakan. Proses dihentikan tanpa mencoba login.");
        }
        throw new Error("Editor pesan Gemini belum terlihat atau belum siap menerima input.");
      }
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
      throwIfCancelled(taskState);
      const send = findSendButton();
      if (!send) throw new Error("Tombol Kirim Gemini tidak ditemukan. Periksa kolom pesan.");
      throwIfCancelled(taskState);
      send.click();
      status("Prompt terkirim. Menunggu jawaban Gemini…",task.returnTabId);
      const rawResult = await waitForAnswer(previous,task.items,45000,signInState);
      throwIfCancelled(taskState);
      if (isGeminiPolicyRefusal(rawResult)) {
        sendFinished({
          error:"[gemini_refusal] Gemini menolak memproses prompt.",
          status:"blocked",
          returnTabId:task.returnTabId
        },taskId);
        return;
      }
      if (!hasExpectedResponseIds(rawResult,task.items)) {
        sendFinished({
          error:"[gemini_invalid_response] Gemini memberikan jawaban, tetapi JSON tidak memiliki ID dialog yang cocok dengan tugas aktif.",
          status:"invalid_response",
          returnTabId:task.returnTabId
        },taskId);
        return;
      }
      const result = normalizeAnswerText(rawResult);
      sendFinished({result,status:"completed",returnTabId:task.returnTabId},taskId);
    } catch (error) {
      if (taskState.cancelled) return;
      const message = error.message || String(error);
      const timedOut = /waktu tunggu jawaban Gemini habis/i.test(message);
      const failure = timedOut
        ? "[timed_out] " + message + " Tidak ada pengiriman ulang otomatis; periksa tab Gemini sebelum memutuskan pemulihan."
        : "[failed] " + message;
      status(timedOut ? "Tugas timed_out; tidak dikirim ulang otomatis." : "Tugas gagal: " + message,task?.returnTabId);
      sendFinished({error:failure,status:timedOut ? "timed_out" : "failed",returnTabId:task?.returnTabId},taskId);
    } finally {
      if (activeTaskId === taskId) {
        activeTaskId = null;
        activeTaskState = null;
      }
      busy = false;
    }
  }

  chrome.runtime.onMessage.addListener(message => {
    if (message?.type === "SRT_GEMINI_CANCEL") {
      cancelActiveTask(message.taskId);
      return;
    }
    if (message?.type === "SRT_GEMINI_RUN") run(message.task);
  });
})();