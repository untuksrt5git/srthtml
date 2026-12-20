(() => {
  if (window.__SRT_APP_BRIDGE_READY__) return;
  window.__SRT_APP_BRIDGE_READY__ = true;

  const APP_ORIGIN = "https://untuksrt5git.github.io";
  const postToApp = (payload) => {
    try {
      window.postMessage({source:"srt-gemini-extension", ...payload}, APP_ORIGIN);
    } catch (_) {
      // The app page may already be navigating or closed.
    }
  };

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== APP_ORIGIN) return;
    const data = event.data;
    if (!data || data.source !== "srt-batch-app" || data.type !== "SRT_GEMINI_SEND") return;

    const taskId = data.task?.taskId || null;
    try {
      // Accessing the runtime or sending a message can throw synchronously
      // when this content script belongs to an invalidated extension context.
      if (!chrome.runtime || !chrome.runtime.id) {
        throw new Error("Extension context tidak aktif. Muat ulang halaman Multi setelah me-reload extension.");
      }
      chrome.runtime.sendMessage({type:"SRT_AUTOMATION_START",task:data.task}, (response) => {
        try {
          if (chrome.runtime.lastError) {
            postToApp({type:"SRT_AUTO_ACK",taskId,ok:false,error:chrome.runtime.lastError.message});
            return;
          }
          if (response && response.error) {
            postToApp({type:"SRT_AUTO_ACK",taskId,ok:false,error:response.error});
          } else {
            postToApp({type:"SRT_AUTO_ACK",taskId,ok:true});
          }
        } catch (error) {
          postToApp({type:"SRT_AUTO_ACK",taskId,ok:false,error:error?.message || "Extension context tidak aktif. Muat ulang halaman Multi."});
        }
      });
    } catch (error) {
      postToApp({
        type:"SRT_AUTO_ACK",
        taskId,
        ok:false,
        error:error?.message || "Extension context tidak aktif. Muat ulang halaman Multi setelah me-reload extension."
      });
    }
  });

  try {
    chrome.runtime.onMessage.addListener((message) => {
      if (!message) return;
      if (message.type === "SRT_AUTOMATION_RESULT") {
        postToApp({type:"SRT_AUTO_RESULT",taskId:message.taskId,result:message.result,error:message.error});
      } else if (message.type === "SRT_AUTOMATION_STATUS") {
        postToApp({type:"SRT_AUTO_STATUS",message:message.message});
      }
    });
  } catch (error) {
    console.warn("SRT app bridge could not attach runtime listener:", error);
  }
})();