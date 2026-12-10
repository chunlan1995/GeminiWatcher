/**
 * GeminiWatcher v2.0.0 MAIN-World Upstream Telemetry Probe
 * 无侵入监听 Gemini 网页版上游流式接口 (StreamGenerate / batchexecute)，
 * 跟踪活跃并发流计数，避免后台杂项请求干扰主生成流状态判定。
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
    } catch (_) {
      // Ignore postMessage errors
    }
  }

  // 1. 被动监听 XMLHttpRequest (Gemini Web 核心流式通道采用 XHR)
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
      } else {
        emit("RPC_PING", { reqId, transport: "XHR" });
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
          emit("UPSTREAM_HEADERS", {
            reqId,
            status: this.status
          });
        }
      });

      this.addEventListener("progress", (e) => {
        if (!isChatStream) return;
        const now = Date.now();
        if (!firstByteTs) {
          firstByteTs = now;
        }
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

  // 2. 被动监听 window.fetch (兼容新版 Streaming Fetch 通道)
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function (...args) {
      let url = "";
      try {
        const input = args[0];
        url = typeof input === "string" ? input : (input && input.url) || "";
      } catch (_) {}

      if (!isGeminiRpcUrl(url)) {
        return origFetch.apply(this, args);
      }

      const isChatStream = isStreamGenerateUrl(url);
      const reqId = "fetch_" + Math.random().toString(36).slice(2, 9);
      const startTs = Date.now();

      if (isChatStream) {
        activeChatStreams.add(reqId);
        emit("UPSTREAM_START", {
          reqId,
          transport: "FETCH",
          endpoint: "StreamGenerate"
        });
      }

      try {
        const response = await origFetch.apply(this, args);
        if (isChatStream) {
          const firstByteTs = Date.now();
          emit("UPSTREAM_HEADERS", {
            reqId,
            status: response.status,
            ttfbMs: firstByteTs - startTs
          });

          if (!response.ok) {
            activeChatStreams.delete(reqId);
            emit("UPSTREAM_ERROR", {
              reqId,
              status: response.status,
              durationMs: Date.now() - startTs,
              totalBytes: 0,
              isChatStream: true,
              reason: `HTTP ${response.status}`
            });
            return response;
          }

          try {
            const cloned = response.clone();
            if (cloned.body && typeof cloned.body.getReader === "function") {
              (async () => {
                const reader = cloned.body.getReader();
                let totalBytes = 0;
                try {
                  while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const len = value ? value.byteLength : 0;
                    totalBytes += len;
                    emit("UPSTREAM_CHUNK", {
                      reqId,
                      status: response.status,
                      ttfbMs: firstByteTs - startTs,
                      totalBytes,
                      deltaBytes: len
                    });
                  }
                  activeChatStreams.delete(reqId);
                  emit("UPSTREAM_END", {
                    reqId,
                    status: response.status,
                    durationMs: Date.now() - startTs,
                    ttfbMs: firstByteTs - startTs,
                    totalBytes
                  });
                } catch (streamErr) {
                  activeChatStreams.delete(reqId);
                  emit("UPSTREAM_ERROR", {
                    reqId,
                    status: response.status || 0,
                    isChatStream: true,
                    reason: String(
                      streamErr && streamErr.message ? streamErr.message : streamErr
                    )
                  });
                }
              })();
            } else {
              activeChatStreams.delete(reqId);
              emit("UPSTREAM_END", {
                reqId,
                status: response.status,
                durationMs: Date.now() - startTs,
                ttfbMs: firstByteTs - startTs,
                totalBytes: 0
              });
            }
          } catch (_) {
            activeChatStreams.delete(reqId);
            emit("UPSTREAM_END", {
              reqId,
              status: response.status,
              durationMs: Date.now() - startTs
            });
          }
        }
        return response;
      } catch (err) {
        if (isChatStream) activeChatStreams.delete(reqId);
        emit("UPSTREAM_ERROR", {
          reqId,
          status: 0,
          reason: String(err && err.message ? err.message : err),
          isChatStream
        });
        throw err;
      }
    };
  }
})();
