/**
 * GeminiWatcher v2.3.0 MAIN-World Zero-Interference Upstream Telemetry Probe
 * 无侵入监听 Gemini 网页版上游流式接口 (StreamGenerate / batchexecute)：
 * - XHR 采用被动事件监听
 * - Fetch 绝不调用 response.clone() 分流/消费响应体，彻底避免造成流背压或「点点点」卡死
 */
(() => {
  if (window.__GEMINI_WATCHER_PROBE_INSTALLED__) return;
  window.__GEMINI_WATCHER_PROBE_INSTALLED__ = true;

  const SOURCE = "GEMINI_WATCHER_NET";
  const activeChatStreams = new Set();

  function isGeminiRpcUrl(url) {
    if (!url || typeof url !== "string") return false;
    return (
      url.includes("StreamGenerate") ||
      url.includes("/_/BardChatUi/") ||
      url.includes("assistant.lamda.BardFrontendService")
    );
  }

  function isStreamGenerateUrl(url) {
    if (!url || typeof url !== "string") return false;
    return (
      url.includes("StreamGenerate") ||
      url.includes("BardFrontendService")
    );
  }

  function emit(type, payload = {}) {
    try {
      window.postMessage(
        {
          source: SOURCE,
          type,
          ts: Date.now(),
          activeStreams: activeChatStreams.size,
          ...payload
        },
        "*"
      );
    } catch (_) {}
  }

  // 1. 被动监听 XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__gw_url = typeof url === "string" ? url : String(url || "");
    this.__gw_method = method;
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    const url = this.__gw_url || "";
    if (isGeminiRpcUrl(url)) {
      const reqId = "xhr_" + Math.random().toString(36).slice(2, 9);
      const isChatStream = isStreamGenerateUrl(url);
      const startTs = Date.now();
      let firstByteTs = 0;
      let lastLoaded = 0;
      let settled = false;

      if (isChatStream) {
        activeChatStreams.add(reqId);
        emit("UPSTREAM_START", {
          reqId,
          transport: "XHR",
          endpoint: "StreamGenerate"
        });
      }

      const finishStream = (eventType, extra = {}) => {
        if (settled) return;
        settled = true;
        if (isChatStream) activeChatStreams.delete(reqId);
        emit(eventType, {
          reqId,
          durationMs: Date.now() - startTs,
          ttfbMs: firstByteTs ? firstByteTs - startTs : Date.now() - startTs,
          totalBytes: lastLoaded,
          isChatStream,
          ...extra
        });
      };

      this.addEventListener("readystatechange", () => {
        if (this.readyState === 2 && isChatStream) {
          emit("UPSTREAM_HEADERS", { reqId, status: this.status });
        }
      });

      this.addEventListener("progress", (e) => {
        if (!isChatStream) return;
        const now = Date.now();
        if (!firstByteTs) firstByteTs = now;
        const loaded =
          typeof e.loaded === "number"
            ? e.loaded
            : this.responseText
            ? this.responseText.length
            : 0;
        const deltaBytes = Math.max(0, loaded - lastLoaded);
        lastLoaded = loaded;

        emit("UPSTREAM_CHUNK", {
          reqId,
          status: this.status || 200,
          ttfbMs: firstByteTs - startTs,
          totalBytes: loaded,
          deltaBytes
        });
      });

      this.addEventListener("loadend", () => {
        if (!isChatStream) return;
        const ok = this.status >= 200 && this.status < 400;
        finishStream(ok ? "UPSTREAM_END" : "UPSTREAM_ERROR", {
          status: this.status
        });
      });

      this.addEventListener("error", () => {
        finishStream("UPSTREAM_ERROR", {
          status: this.status || 0,
          reason: "XHR Network Error"
        });
      });

      this.addEventListener("timeout", () => {
        if (isChatStream) {
          finishStream("UPSTREAM_ERROR", {
            status: this.status || 0,
            reason: "XHR Timeout"
          });
        }
      });

      this.addEventListener("abort", () => {
        if (isChatStream) {
          finishStream("UPSTREAM_ABORT", { status: this.status || 0 });
        }
      });
    }
    return origSend.apply(this, args);
  };

  // 2. 零侵入监听 window.fetch（绝不 clone/tee 流，避免对 Gemini Streaming Fetch 造成背压卡死）
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function (...args) {
      let url = "";
      try {
        const input = args[0];
        url = typeof input === "string" ? input : (input && input.url) || "";
      } catch (_) {}

      if (!isGeminiRpcUrl(url) || !isStreamGenerateUrl(url)) {
        return origFetch.apply(this, args);
      }

      const reqId = "fetch_" + Math.random().toString(36).slice(2, 9);
      const startTs = Date.now();
      activeChatStreams.add(reqId);
      emit("UPSTREAM_START", {
        reqId,
        transport: "FETCH",
        endpoint: "StreamGenerate"
      });

      try {
        const response = await origFetch.apply(this, args);
        const ttfbMs = Date.now() - startTs;
        emit("UPSTREAM_HEADERS", {
          reqId,
          status: response.status,
          ttfbMs
        });
        activeChatStreams.delete(reqId);
        if (!response.ok) {
          emit("UPSTREAM_ERROR", {
            reqId,
            status: response.status,
            durationMs: ttfbMs,
            isChatStream: true,
            reason: `HTTP ${response.status}`
          });
        }
        return response;
      } catch (err) {
        activeChatStreams.delete(reqId);
        emit("UPSTREAM_ERROR", {
          reqId,
          status: 0,
          isChatStream: true,
          reason: String(err && err.message ? err.message : err)
        });
        throw err;
      }
    };
  }
})();
