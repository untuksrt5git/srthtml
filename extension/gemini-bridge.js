(() => {
  // Lepas listener lama sebelum rebind, misalnya setelah extension di-Reload
  // sementara tab Gemini tetap terbuka.
  const previousListener = window.__SRT_GEMINI_BRIDGE_LISTENER__;
  if (previousListener) {
    try { chrome.runtime.onMessage.removeListener(previousListener); } catch (_) {}
  }

  // Status dibagi lintas injeksi ulang agar tugas aktif tidak terlupakan.
  const runtimeState = window.__SRT_GEMINI_BRIDGE_RUNTIME__ ||
    (window.__SRT_GEMINI_BRIDGE_RUNTIME__ = {
      busy:false,
      activeTaskId:null,
      completedTaskIds:new Set(),
      pendingFinishedByTask:new Map()
    });
  // Older bridge injections may have created runtimeState before this field existed.
  if (!(runtimeState.pendingFinishedByTask instanceof Map)) {
    runtimeState.pendingFinishedByTask = new Map();
  }
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  runtimeState.bridgeVersion = "1.2.7";
  console.info("[SRT Gemini Bridge] version",runtimeState.bridgeVersion);
  const MAX_GEMINI_RESULT_BYTES = 2 * 1024 * 1024;
  const getUtf8ByteLength = value => new TextEncoder().encode(String(value)).byteLength;
  const status = (message,returnTabId) => {
    const taskId = runtimeState.activeTaskId;
    chrome.runtime.sendMessage({
      type:"SRT_GEMINI_PROGRESS",message,returnTabId,taskId
    },response => {
      if (chrome.runtime.lastError) {
        console.warn("Could not deliver Gemini progress status",taskId,chrome.runtime.lastError.message);
      } else if (!response || response.ok !== true || response.taskId !== taskId) {
        console.warn("Gemini progress was not confirmed by the app bridge",taskId,response || null);
      }
    });
  };

  function querySelectorAllIncludingShadow(root, selector) {
    return collectElementsIncludingShadow(root).filter(element =>
      typeof element.matches === "function" && element.matches(selector)
    );
  }

  function findEditor() {
    // Prioritaskan editor composer Gemini, lalu textbox contenteditable,
    // dan terakhir textarea/input biasa. Jangan memilih kandidat tersembunyi,
    // read-only, searchbox, atau memilih secara arbitrer saat ada duplikasi.
    const selectorGroups = [
      ['rich-textarea [contenteditable="true"]'],
      ['[contenteditable="true"][role="textbox"]'],
      ['textarea']
    ];

    for (const selectors of selectorGroups) {
      const candidates = [];
      for (const selector of selectors) {
        for (const element of querySelectorAllIncludingShadow(document,selector)) {
          if (candidates.includes(element)) continue;
          if (!isActuallyVisible(element)) continue;
          if (element.disabled || element.readOnly) continue;
          if (element.getAttribute("aria-disabled") === "true") continue;
          if (element.getAttribute("aria-readonly") === "true") continue;
          if (element.getAttribute("role") === "searchbox") continue;
          if (element.matches('input[type="search"], input[type="hidden"]')) continue;
          if (element.hasAttribute("contenteditable") &&
              element.getAttribute("contenteditable") === "false") continue;
          candidates.push(element);
        }
      }

      if (candidates.length === 1) return candidates[0];
      // Dua kandidat setara berarti editor aktif tidak dapat dipastikan.
      if (candidates.length > 1) return null;
    }
    return null;
  }

  function findSendButton(editor) {
    if (!editor || !editor.isConnected) return null;

    // Periksa kontainer dari yang paling dekat. Hanya terima satu tombol
    // Kirim yang terlihat dan aktif pada lingkup terdekat yang memuat editor.
    const scopes = [];
    const form = editor.closest("form");
    if (form) scopes.push(form);
    let ancestor = editor.parentElement;
    for (let depth = 0; ancestor && depth < 8; depth++, ancestor = ancestor.parentElement) {
      if (!scopes.includes(ancestor)) scopes.push(ancestor);
    }

    for (const scope of scopes) {
      const candidates = [...querySelectorAllIncludingShadow(scope,"button")].filter(button => {
        if (!isActuallyVisible(button) || !isEnabledAction(button)) return false;
        const labels = [
          button.getAttribute("aria-label") || "",
          button.getAttribute("data-tooltip") || "",
          button.getAttribute("title") || "",
          button.innerText || ""
        ].join(" ").replace(/\s+/g, " ").trim();
        return /^(send|send message|kirim|kirim pesan)$/i.test(labels);
      });
      if (candidates.length === 1) return candidates[0];
      if (candidates.length > 1) return null;
    }
    return null;
  }

  function readLastAnswer() {
    // Gunakan satu tingkat selector saja: jangan campur root respons dengan
    // anaknya (message-content/structured-content), karena urutan DOM antara
    // elemen ancestor dan descendant bukan urutan respons yang dapat diandalkan.
    const selectorPriority = [
      "model-response",
      "[data-test-id*='model-response']",
      "message-content",
      ".model-response-text",
      ".response-container",
      ".markdown-main-panel",
      "structured-content"
    ];
    for (const selector of selectorPriority) {
      const nodes = [...querySelectorAllIncludingShadow(document,selector)];
      // querySelectorAll sudah mengikuti urutan dokumen; pilih respons terakhir
      // yang terlihat dan memiliki teks, tanpa comparator ancestor/descendant.
      for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i];
        if (!isActuallyVisible(node)) continue;
        const text = (node.innerText || node.textContent || "").trim();
        if (text) return text;
      }
    }
    return "";
  }

  function isActuallyVisible(element) {
    if (!element || element.hidden || element.getAttribute("aria-hidden") === "true") return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    return element.getClientRects().length > 0;
  }

  function isGenerating() {
    return [...querySelectorAllIncludingShadow(document,"button")].some(button => {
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
      .filter(element => element.matches("button, [role='button'], a"))
      .filter(element =>
        isActuallyVisible(element) &&
        isEnabledAction(element) &&
        getActionLabel(element).some(label => NOT_NOW_PATTERN.test(label))
      );
    // Jangan memilih berdasarkan urutan DOM: lebih dari satu kandidat berarti
    // tujuan klik tidak pasti, sehingga dialog dibiarkan terbuka.
    return candidates.length === 1 ? candidates[0] : null;
  }

  function findSignInDialog() {
    const dialogSelector = "dialog, [role='dialog'], [aria-modal='true'], .modal, .dialog, .signed-out-wall-dialog, sign-in-nudge-dialog";
    const matchingContainers = collectElementsIncludingShadow(document).filter(element =>
      element.matches(dialogSelector) &&
      isActuallyVisible(element) &&
      SIGN_IN_PROMPT_PATTERN.test(getTextIncludingShadow(element))
    );

    if (!matchingContainers.length) return {root:null,ambiguous:false};

    const containersWithAction = matchingContainers.filter(container =>
      findNotNowButton(container)
    );
    const candidates = containersWithAction.length ? containersWithAction : matchingContainers;
    const countDescendants = element => collectElementsIncludingShadow(element).length;
    candidates.sort((a,b) => countDescendants(a) - countDescendants(b));

    // Kontainer terkecil dipilih hanya jika unik. Beberapa dialog login yang
    // terpisah tidak boleh menyebabkan klik pada salah satunya secara arbitrer.
    const smallestCount = countDescendants(candidates[0]);
    const smallest = candidates.filter(element => countDescendants(element) === smallestCount);
    if (smallest.length !== 1) return {root:null,ambiguous:true};
    return {root:smallest[0],ambiguous:false};
  }

  function readEditorText(editor) {
    if (!editor) return "";
    return editor.tagName === "TEXTAREA" || editor.tagName === "INPUT"
      ? editor.value
      : (editor.innerText || editor.textContent || "");
  }

  function writeEditorText(editor, value) {
    if (!editor || !editor.isConnected || !isEditorReady(editor)) return false;
    editor.focus();
    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      const prototype = editor.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(prototype,"value");
      if (!descriptor?.set) return false;
      descriptor.set.call(editor,value);
      editor.dispatchEvent(new InputEvent("input",{
        bubbles:true,inputType:"insertText",data:value
      }));
      return readEditorText(editor) === value;
    }

    // Use the editing command so the browser emits the native input event
    // observed by framework-controlled contenteditable editors. Do not mutate
    // textContent directly: that can change the DOM without updating app state.
    const selection = window.getSelection();
    if (!selection || typeof document.execCommand !== "function") return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection.removeAllRanges();
    selection.addRange(range);
    const inserted = document.execCommand("insertText",false,value);
    selection.removeAllRanges();
    return inserted && readEditorText(editor) === value;
  }

  function isEditorReady(editor = findEditor()) {
    if (!editor || !isActuallyVisible(editor)) return false;
    if (editor.disabled || editor.readOnly || editor.getAttribute("aria-disabled") === "true") return false;
    if (editor.getAttribute("aria-readonly") === "true") return false;
    if (editor.hasAttribute("contenteditable") && editor.getAttribute("contenteditable") === "false") return false;
    return true;
  }

  async function waitForReadyEditor(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    let lastState = "Editor composer belum muncul.";
    while (Date.now() < deadline) {
      const editor = findEditor();
      if (isEditorReady(editor)) return editor;
      if (isGuestChatBlocked()) {
        throw new Error("[guest_access_blocked] Sesi tamu tampaknya dibatasi: editor pesan terlihat tetapi tidak dapat digunakan. Proses dihentikan tanpa mencoba login.");
      }
      const visibleCandidates = getVisibleComposerCandidates();
      if (visibleCandidates.length > 1) {
        lastState = "Beberapa kandidat editor terlihat; composer aktif belum dapat dipastikan.";
      } else if (visibleCandidates.length === 1 && isComposerExplicitlyDisabled(visibleCandidates[0])) {
        lastState = "Composer terlihat tetapi masih dinonaktifkan.";
      } else {
        lastState = "Editor composer belum muncul atau belum terlihat.";
      }
      await sleep(250);
    }
    throw new Error(lastState + " Menunggu composer Gemini siap selama " + Math.round(timeoutMs / 1000) + " detik, lalu berhenti tanpa mengisi atau mengirim prompt.");
  }
  function getVisibleComposerCandidates() {
    const selectors = [
      'rich-textarea [contenteditable="true"]',
      '[contenteditable="true"][role="textbox"]',
      "textarea"
    ];
    const candidates = [];
    for (const selector of selectors) {
      for (const element of querySelectorAllIncludingShadow(document,selector)) {
        if (!candidates.includes(element) && isActuallyVisible(element)) {
          candidates.push(element);
        }
      }
    }
    return candidates;
  }

  function isComposerExplicitlyDisabled(editor) {
    if (!editor) return false;
    return Boolean(
      editor.disabled ||
      editor.readOnly ||
      editor.getAttribute("aria-disabled") === "true" ||
      editor.getAttribute("aria-readonly") === "true" ||
      (editor.hasAttribute("contenteditable") && editor.getAttribute("contenteditable") === "false")
    );
  }

  function isGuestChatBlocked() {
    // Dialog login yang eksplisit atau ambigu selalu menghentikan tugas.
    const dialogState = findSignInDialog();
    if (dialogState.ambiguous || dialogState.root) return true;

    // Jangan menyimpulkan blokir hanya dari banner/teks login.
    if (!hasSignInPromptText()) return false;

    // findEditor() sengaja membuang kandidat disabled. Periksa kandidat composer
    // yang terlihat secara terpisah agar editor terkunci tidak luput terdeteksi.
    const candidates = getVisibleComposerCandidates();
    if (!candidates.length) return false;

    // Jika setidaknya satu composer masih dapat diedit, teks login saja bukan
    // bukti bahwa sesi tamu diblokir. Jika semuanya eksplisit disabled, blokir.
    return candidates.every(isComposerExplicitlyDisabled);
  }

  async function dismissSignInPromptIfPossible(taskState, checkNonDialogBlock = true) {
    const dialogState = findSignInDialog();
    const dialog = dialogState.root;

    // Hanya dialog teridentifikasi yang boleh memicu pencarian/klik Not now.
    // Teks ajakan login di header/banner tidak otomatis dianggap sebagai dialog.
    if (dialogState.ambiguous) {
      return {detected:true,dismissed:false,reason:"Beberapa dialog permintaan login cocok sekaligus. Tidak ada tombol yang diklik karena dialog aktif tidak dapat dipastikan."};
    }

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
      if (!currentDialog.ambiguous && !currentDialog.root && isEditorReady()) {
        return {detected:true,dismissed:true,reason:""};
      }
    }

    const remainingDialog = findSignInDialog();
    if (remainingDialog.ambiguous || remainingDialog.root) {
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
    let latestMatchingArray = null;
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
              const parsed = JSON.parse(candidate);
              if (Array.isArray(parsed) && parsed.length && parsed.every(entry =>
                entry && typeof entry === "object" && !Array.isArray(entry) &&
                ((Object.keys(entry).length === 2 && Object.prototype.hasOwnProperty.call(entry,"i") &&
                  Object.prototype.hasOwnProperty.call(entry,"t")) ||
                 (Object.keys(entry).length === 2 && Object.prototype.hasOwnProperty.call(entry,"id") &&
                  Object.prototype.hasOwnProperty.call(entry,"text")))
              )) latestMatchingArray = candidate;
            } catch (_) { break; }
          }
        }
      }
    }
    // If Gemini includes an input/example array before its actual answer,
    // use the last complete array matching the strict translation item schema.
    return latestMatchingArray;
  }

  function looksLikeCompleteJsonArray(text) {
    return extractCompleteJsonArray(text) !== null;
  }

  // Treat a policy refusal as a terminal answer, not a partial batch to split.
  function isGeminiPolicyRefusal(text) {
    const value = String(text || "").replace(/\\s+/g," ").trim();
    if (!value || extractCompleteJsonArray(value)) return false;

    // Gemini dapat memakai redaksi penolakan yang berbeda. Deteksi hanya
    // pernyataan ketidakmampuan/penolakan yang berdekatan dengan konteks
    // kebijakan atau konten dewasa; jangan menganggap teks kebijakan biasa
    // sebagai refusal, dan jangan memblokir array JSON terstruktur.
    const refusal = /(?:saya (?:tidak bisa|tidak dapat|nggak bisa|tak bisa)|maaf[, ]+(?:saya )?(?:tidak bisa|tidak dapat)|tidak dapat membantu|tidak bisa membantu|i(?:'m| am) (?:sorry[, ]+)?(?:unable|not able|cannot|can't)|i cannot help|i can't help|i cannot comply|i can't comply|i’m unable)/i;
    const policyContext = /(?:konten|materi|permintaan|teks|adegan|seksual|dewasa|eksplisit|pornografi|ketelanjangan|kebijakan|pedoman|aturan|sexual(?:ly)? explicit|adult content|nudity|pornograph(?:ic|y)|policy|safety guidelines|content guidelines)/i;
    return refusal.test(value) && policyContext.test(value);
  }

  function normalizeAnswerText(text) {
    // JSON fences and surrounding prose are tolerated; otherwise keep raw text.
    return extractCompleteJsonArray(text) || text;
  }

  async function waitForSendAccepted(editor, prompt, previous, expectedUrl=location.href, timeoutMs=12000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (location.href !== expectedUrl) return false;
      // These are independent signals that the single click was consumed:
      // Gemini began generating, the editor was cleared/replaced, or a new
      // response appeared. Never click Send a second time when state is unclear.
      if (isGenerating()) return true;
      const currentAnswer = readLastAnswer();
      if (currentAnswer && currentAnswer !== previous) return true;
      const currentEditor = findEditor();
      if (!currentEditor || !currentEditor.isConnected || currentEditor !== editor) return true;
      const currentText = currentEditor.tagName === "TEXTAREA"
        ? currentEditor.value
        : currentEditor.textContent;
      if (!String(currentText || "").trim()) return true;
      await sleep(300);
    }
    return false;
  }

  async function waitForAnswer(previous, timeoutMs=240000, taskState={notNowClicked:false}, expectedUrl=location.href) {
    const start = Date.now();
    let stable = 0, last = "";
    while (Date.now()-start < timeoutMs) {
      await sleep(900);
      // Jangan kaitkan jawaban percakapan lain dengan tugas ini.
      // Navigasi SPA dapat mengganti percakapan tanpa reload penuh.
      if (location.href !== expectedUrl) {
        throw new Error("[conversation_changed] Percakapan Gemini berubah ketika tugas masih berjalan. Respons dari percakapan lain tidak akan digunakan; periksa tab Gemini sebelum melanjutkan.");
      }
      const generating = isGenerating();
      // Selama Gemini sedang menghasilkan jawaban, editor dapat berubah status.
      // Dialog login tetap ditangani, tetapi status editor non-dialog tidak dipakai
      // untuk menyimpulkan sesi tamu terblokir di tengah generasi.
      await ensureGuestAccess(taskState,!generating);
      const text = readLastAnswer();

      if (text && text !== previous) {
        if (text === last) stable++; else stable = 0;
        last = text;
        // JSON yang tampak lengkap saat tombol stop masih aktif belum tentu
        // final: Gemini dapat melanjutkan atau menambahkan isi setelahnya.
        // Tunggu indikator generasi berhenti sebelum meneruskan hasil apa pun.
        if (stable >= 3 && !generating) {
          // Teks stabil saja belum membuktikan bahwa node tersebut adalah hasil
          // terjemahan tugas aktif. Terus tunggu kecuali isinya memenuhi skema
          // JSON keluaran atau merupakan penolakan kebijakan yang dikenali.
          if (looksLikeCompleteJsonArray(text) || isGeminiPolicyRefusal(text)) return text;
          stable = 0;
        }
      }
    }
    // Jangan pernah mengirim teks terakhir sebagai hasil hanya karena timeout.
    // Jawaban yang berubah tetapi masih berupa JSON terpotong / teks streaming
    // harus gagal dengan aman; halaman utama hanya menerima JSON lengkap atau
    // penolakan kebijakan yang dikenali secara eksplisit.
    throw new Error("Waktu tunggu jawaban Gemini habis. Tidak ditemukan jawaban JSON lengkap yang stabil; kemungkinan respons masih parsial atau terpotong. Periksa tab Gemini. Tidak ada hasil parsial yang diteruskan.");
  }

  async function sendFinished(payload, taskId, recordCompleted=true) {
    let safePayload = {...(payload || {}),resultId:payload?.resultId || (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : "result-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2))};
    if (typeof payload?.result === "string" &&
        getUtf8ByteLength(payload.result) > MAX_GEMINI_RESULT_BYTES) {
      safePayload = {
        error:"[result_too_large] Hasil Gemini melebihi batas aman 2 MiB dan tidak diteruskan ke penyimpanan. Kurangi jumlah dialog per Sub-Batch, lalu jalankan ulang tugas setelah memeriksa percakapan Gemini.",
        status:"failed",
        returnTabId:payload.returnTabId,
        resultId:safePayload.resultId
      };
    }
    const message = {type:"SRT_GEMINI_FINISHED",...safePayload,taskId:taskId||null};
    // Retain the exact terminal payload until the runtime confirms that the
    // background listener received it. A repeated task dispatch can then retry
    // delivery without submitting the prompt to Gemini a second time.
    if (taskId) runtimeState.pendingFinishedByTask.set(taskId,{payload:safePayload,recordCompleted});
    await new Promise((resolve,reject) => {
      chrome.runtime.sendMessage(message,(response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error("Background tidak menerima hasil Gemini: " + error.message));
          return;
        }
        if (!response || response.ok !== true || response.persisted !== true) {
          reject(new Error("Background belum mengonfirmasi penyimpanan durable hasil Gemini. Payload terminal dipertahankan untuk percobaan ulang tanpa mengirim ulang prompt."));
          return;
        }
        resolve();
      });
    });
    if (taskId) {
      runtimeState.pendingFinishedByTask.delete(taskId);
      if (recordCompleted) {
        runtimeState.completedTaskIds.add(taskId);
        if (runtimeState.completedTaskIds.size > 30) {
          runtimeState.completedTaskIds.delete(runtimeState.completedTaskIds.values().next().value);
        }
      }
    }
    return true;
  }

  async function run(task) {
    const taskId = task?.taskId || null;
    if (taskId && runtimeState.completedTaskIds.has(taskId)) return;
    if (taskId && runtimeState.pendingFinishedByTask.has(taskId)) {
      const pending = runtimeState.pendingFinishedByTask.get(taskId);
      await sendFinished(pending.payload,taskId,pending.recordCompleted);
      return;
    }
    if (runtimeState.busy) {
      // Pengiriman ulang taskId yang sama biasanya terjadi ketika ACK pertama
      // terlambat. Jangan kirim hasil [busy] untuk task aktif yang sama karena
      // itu dapat menggagalkan antrean sebelum respons aslinya tiba.
      if (taskId && taskId === runtimeState.activeTaskId) return;
      // Tugas berbeda ditolak tanpa mengganggu tugas yang sedang berjalan.
      await sendFinished({
        error:"[busy] Bridge Gemini sedang memproses tugas lain; permintaan ini ditolak tanpa retry otomatis.",
        status:"failed",
        returnTabId:task?.returnTabId
      },taskId,taskId !== runtimeState.activeTaskId);
      return;
    }
    if (!task || !Array.isArray(task.items) || !task.items.length) {
      await sendFinished({error:"[failed] Data tugas kosong atau tidak valid.",status:"failed",returnTabId:task?.returnTabId},taskId);
      return;
    }

    runtimeState.busy = true;
    runtimeState.activeTaskId = taskId;
    try {
      const signInState = {notNowClicked:false};
      status("Memeriksa akses tamu dan menyiapkan prompt…",task.returnTabId);
      await ensureGuestAccess(signInState);
      // Simpan identitas navigasi sebelum menyentuh composer. Snapshot yang sama
      // wajib bertahan sampai jawaban selesai; jangan mengambil baseline baru
      // setelah Send karena itu dapat mengadopsi percakapan yang sudah berubah.
      const conversationUrl = location.href;
      if (isGenerating()) {
        throw new Error("[conversation_busy] Gemini masih menghasilkan respons sebelum tugas baru dimulai. Pengiriman dibatalkan agar respons lama tidak dianggap sebagai hasil tugas ini.");
      }
      const previous = readLastAnswer();
      // Gemini memuat composer secara asinkron pada navigasi SPA. Tunggu sampai
      // satu editor yang terlihat dan dapat diedit benar-benar tersedia; jangan
      // langsung menggagalkan tugas pada pemeriksaan DOM pertama.
      const editor = await waitForReadyEditor(20000);
      if (location.href !== conversationUrl) {
        throw new Error("[conversation_changed] URL percakapan berubah ketika menunggu editor Gemini. Pengiriman dibatalkan.");
      }
      const prompt = task.prompt + "\n\nDATA JSON (" + task.items.length + " dialog):\n" + JSON.stringify(task.items,null,2);
      const inserted = writeEditorText(editor,prompt);
      await sleep(700);
      // Status sesi tamu dapat berubah ketika prompt sedang dimasukkan.
      // Periksa ulang sebelum mengambil tombol Kirim atau melakukan klik.
      await ensureGuestAccess(signInState);
      const currentEditorText = readEditorText(editor);
      if (!inserted || findEditor() !== editor || !editor.isConnected ||
          !isEditorReady(editor) || currentEditorText !== prompt) {
        throw new Error("Kolom pesan berubah atau tidak lagi memuat prompt tugas ini. Pengiriman dibatalkan untuk mencegah prompt salah terkirim.");
      }
      if (location.href !== conversationUrl) {
        throw new Error("[conversation_changed] URL percakapan berubah ketika prompt disiapkan. Pengiriman dibatalkan.");
      }
      if (isGenerating()) {
        throw new Error("[conversation_busy] Gemini mulai menghasilkan respons lain ketika prompt disiapkan. Pengiriman dibatalkan agar respons tersebut tidak tertukar dengan tugas ini.");
      }
      const send = findSendButton(editor);
      if (!send) throw new Error("Tombol Kirim yang terkait langsung dengan kolom pesan tidak ditemukan atau ambigu. Tidak ada tombol lain di halaman yang diklik.");
      if (!send.isConnected || !isActuallyVisible(send) || !isEnabledAction(send) ||
          findEditor() !== editor || !isEditorReady(editor) ||
          location.href !== conversationUrl || isGenerating()) {
        throw new Error("Kolom pesan, navigasi percakapan, atau status generasi berubah sebelum diklik. Pengiriman dibatalkan.");
      }
      send.click();
      const accepted = await waitForSendAccepted(editor,prompt,previous,conversationUrl);
      if (!accepted) {
        throw new Error("[send_state_unknown] Tombol Kirim diklik satu kali, tetapi tidak ada bukti editor dikosongkan/diganti atau Gemini mulai merespons. Prompt tidak diklik ulang otomatis untuk menghindari duplikasi; periksa percakapan Gemini.");
      }
      status("Pengiriman diterima. Menunggu jawaban Gemini…",task.returnTabId);
      const rawResult = await waitForAnswer(previous,240000,signInState,conversationUrl);
      if (isGeminiPolicyRefusal(rawResult)) {
        await sendFinished({
          error:"[gemini_refusal] Gemini menolak memproses prompt karena terdeteksi konten seksual eksplisit. Antrean dijeda; prompt tidak dipecah atau dikirim ulang otomatis.",
          status:"blocked",
          returnTabId:task.returnTabId
        },taskId);
        return;
      }
      const result = normalizeAnswerText(rawResult);
      await sendFinished({result,status:"completed",returnTabId:task.returnTabId},taskId);
    } catch (error) {
      const message = error.message || String(error);
      const timedOut = /waktu tunggu jawaban Gemini habis/i.test(message);
      const failure = timedOut
        ? "[timed_out] " + message + " Tidak ada pengiriman ulang otomatis; periksa tab Gemini sebelum memutuskan pemulihan."
        : "[failed] " + message;
      status(timedOut ? "Tugas timed_out; tidak dikirim ulang otomatis." : "Tugas gagal: " + message,task?.returnTabId);
      // If terminal-result delivery itself failed, preserve that original
      // payload for a later retry; do not replace a successful translation
      // with a synthetic transport failure for the same taskId.
      if (!taskId || !runtimeState.pendingFinishedByTask.has(taskId)) {
        await sendFinished({error:failure,status:timedOut ? "timed_out" : "failed",returnTabId:task?.returnTabId},taskId);
      }
    } finally {
      // Hanya pemilik lock aktif yang boleh melepasnya. Run lama yang
      // terlambat selesai tidak boleh membuka lock milik tugas yang lebih baru.
      if (runtimeState.activeTaskId === taskId) {
        runtimeState.activeTaskId = null;
        runtimeState.busy = false;
      }
    }
  }

  const geminiMessageListener = (message, sender, sendResponse) => {
    if (message?.type !== "SRT_GEMINI_RUN") return;
    const taskId = message.task?.taskId || null;
    // Confirm receipt synchronously; execution reports progress/results separately.
    sendResponse({ok:true,accepted:true,taskId});
    void run(message.task);
  };
  chrome.runtime.onMessage.addListener(geminiMessageListener);
  window.__SRT_GEMINI_BRIDGE_LISTENER__ = geminiMessageListener;
  window.__SRT_GEMINI_BRIDGE_READY__ = true;
})();