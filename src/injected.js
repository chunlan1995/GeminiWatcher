/**
 * GeminiWatcher MAIN-World Upstream Telemetry Probe
 * 无侵入监听 Gemini 网页版上游流式接口 (StreamGenerate / batchexecute)，
 * 实时向 Content Script 汇报上游连接状态、HTTP 状态码、TTFB 首包延迟与接收字节数。
 */
(() => {
  if (window.__GEMINI_WATCHER_PROBE_INSTALLED__) return;
  window.__GEMINI_WATCHER_PROBE_INSTALLED__ = true;

  const SOURCE = "GEMINI_WATCHER_NET";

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

      if (isChatStream) {
        emit("UPSTREAM_START", {
          reqId,
          transport: "XHR",
          endpoint: "StreamGenerate"
        });
      } else {
        emit("RPC_PING", { reqId, transport: "XHR" });
      }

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
        const loaded = typeof e.loaded === "number" ? e.loaded : (this.responseText ? this.responseText.length : 0);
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
        const durationMs = Date.now() - startTs;
        const ok = this.status >= 200 && this.status < 400;
        emit(ok ? "UPSTREAM_END" : "UPSTREAM_ERROR", {
          reqId,
          status: this.status,
          durationMs,
          ttfbMs: firstByteTs ? firstByteTs - startTs : durationMs,
          totalBytes: lastLoaded
        });
      });

      this.addEventListener("error", () => {
        emit("UPSTREAM_ERROR", {
          reqId,
          status: this.status || 0,
          durationMs: Date.now() - startTs,
          totalBytes: lastLoaded,
          reason: "XHR Network Error",
          isChatStream
        });
      });

      this.addEventListener("abort", () => {
        if (isChatStream) {
          emit("UPSTREAM_ABORT", {
            reqId,
            durationMs: Date.now() - startTs,
            totalBytes: lastLoaded
          });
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

          // Clone 旁路读取字节数，绝不阻塞或消费原始响应流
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
                  emit("UPSTREAM_END", {
                    reqId,
                    status: response.status,
                    durationMs: Date.now() - startTs,
                    ttfbMs: firstByteTs - startTs,
                    totalBytes
                  });
                } catch (streamErr) {
                  emit("UPSTREAM_ERROR", {
                    reqId,
                    status: response.status || 0,
                    reason: String(streamErr && streamErr.message ? streamErr.message : streamErr)
                  });
                }
              })();
            } else {
              emit("UPSTREAM_END", {
                reqId,
                status: response.status,
                durationMs: Date.now() - startTs,
                ttfbMs: firstByteTs - startTs,
                totalBytes: 0
              });
            }
          } catch (_) {
            emit("UPSTREAM_END", {
              reqId,
              status: response.status,
              durationMs: Date.now() - startTs
            });
          }
        }
        return response;
      } catch (err) {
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
