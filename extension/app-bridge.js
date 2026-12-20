
(() => {
  const previous = window.__SRT_APP_BRIDGE_STATE__;
  if (previous) {
    try { window.removeEventListener("message", previous.pageListener); } catch (_) {}
    try { chrome.runtime.onMessage.removeListener(previous.runtimeListener); } catch (_) {}
  }
  const APP_ORIGIN = "https://untuksrt5git.github.io";
  const pageListener = (event) => {
    if (event.source !== window || event.origin !== APP_ORIGIN) return;
    const data = event.data;
    if (!data || data.source !== "srt-batch-app") return;
    if (data.type === "SRT_AUTO_RESULT_ACK" && data.taskId) {
      chrome.runtime.sendMessage({type:"SRT_APP_RESULT_ACK",taskId:data.taskId,resultId:data.resultId || null});
      return;
    }
    if (data.type !== "SRT_GEMINI_SEND") return;
    const taskId = data.task?.taskId || null;
    chrome.runtime.sendMessage({type:"SRT_AUTOMATION_START",task:data.task}, (response) => {
      if (chrome.runtime.lastError) {
        window.postMessage({source:"srt-gemini-extension",type:"SRT_AUTO_ACK",taskId,ok:false,error:chrome.runtime.lastError.message}, APP_ORIGIN);
        return;
      }
      if (response && response.error) {
        window.postMessage({source:"srt-gemini-extension",type:"SRT_AUTO_ACK",taskId,ok:false,error:response.error}, APP_ORIGIN);
      } else {
        window.postMessage({source:"srt-gemini-extension",type:"SRT_AUTO_ACK",taskId,ok:true}, APP_ORIGIN);
      }
    });
  };
  window.addEventListener("message", pageListener);
  const runtimeListener = (message, sender, sendResponse) => {
    if (!message) return;
    if (message.type === "SRT_AUTOMATION_RESULT") {
      window.postMessage({source:"srt-gemini-extension",type:"SRT_AUTO_RESULT",taskId:message.taskId,resultId:message.resultId || null,result:message.result,error:message.error}, APP_ORIGIN);
      if (sendResponse) sendResponse({ok:true,received:true});
    } else if (message.type === "SRT_AUTOMATION_STATUS") {
      window.postMessage({source:"srt-gemini-extension",type:"SRT_AUTO_STATUS",taskId:message.taskId,message:message.message}, APP_ORIGIN);
      if (sendResponse) sendResponse({ok:true,received:true});
    }
  };
  chrome.runtime.onMessage.addListener(runtimeListener);
  window.__SRT_APP_BRIDGE_STATE__ = {pageListener,runtimeListener};
  window.__SRT_APP_BRIDGE_READY__ = true;
  // Beri tahu background bahwa content bridge di halaman Multi sudah aktif.
  chrome.runtime.sendMessage({type:"SRT_APP_BRIDGE_READY"});
})();
