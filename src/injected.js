/**
 * GeminiWatcher v2.5.0 MAIN-World Zero-Backpressure Stream Monitor
 * 真实、无背压监听当前会话本身的 Gemini 上游流 (Fetch ReadableStream + XMLHttpRequest)：
 * - Fetch 绝不使用 response.clone() / tee()，仅对 response.body.getReader() 做透明透传包装：
 *   当页面自身读取每个 chunk 时被动统计字节与结束事件，零内存缓冲、零背压、绝不挂死流。
 * - XHR 采用被动事件监听 (progress / loadend / error / abort)。
 * - 携带当前路径 convId，防止切换会话后旧流事件污染新会话。
 * - 区分主对话流 (StreamGenerate / BardFrontendService) 与辅助 RPC (batchexecute)。
 */
(() => {
  if (window.__GEMINI_WATCHER_PROBE_INSTALLED__) return;
  window.__GEMINI_WATCHER_PROBE_INSTALLED__ = true;

  const SOURCE = "GEMINI_WATCHER_NET";
  const activeChatStreams = new Set();

  function getCurrentConvId() {
    try {
      const m = location.pathname.match(/\/app\/([a-zA-Z0-9_-]+)/);
      return m ? m[1] : "";
    } catch (_) {
      return "";
    }
  }

  function isGeminiRpcUrl(url) {
    if (!url || typeof url !== "string") return false;
    return (
      url.includes("StreamGenerate") ||
      url.includes("/_/BardChatUi/") ||
      url.includes("assistant.lamda.BardFrontendService") ||
      url.includes("batchexecute")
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
          convId: getCurrentConvId(),
          activeStreams: activeChatStreams.size,
          ...payload
        },
        "*"
      );
    } catch (_) {}
  }

  // ==================== 1. 被动监听 XMLHttpRequest ====================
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
      const streamConvId = getCurrentConvId();
      const startTs = Date.now();
      let firstByteTs = 0;
      let lastLoaded = 0;
      let lastChunkEmitTs = 0;
      let settled = false;

      if (isChatStream) {
        activeChatStreams.add(reqId);
        emit("UPSTREAM_START", {
          reqId,
          convId: streamConvId,
          transport: "XHR",
          endpoint: "StreamGenerate"
        });
      }

      const finishStream = (eventType, extra = {}) => {
        if (settled) return;
        settled = true;
        if (isChatStream) {
          activeChatStreams.delete(reqId);
          emit(eventType, {
            reqId,
            convId: streamConvId,
            transport: "XHR",
            durationMs: Date.now() - startTs,
            ttfbMs: firstByteTs ? firstByteTs - startTs : Date.now() - startTs,
            totalBytes: lastLoaded,
            isChatStream: true,
            ...extra
          });
        } else if (eventType === "UPSTREAM_END") {
          emit("UPSTREAM_RPC_ACTIVITY", {
            reqId,
            convId: streamConvId,
            transport: "XHR",
            totalBytes: lastLoaded
          });
        }
      };

      this.addEventListener("readystatechange", () => {
        if (this.readyState === 2 && isChatStream) {
          emit("UPSTREAM_HEADERS", {
            reqId,
            convId: streamConvId,
            transport: "XHR",
            status: this.status
          });
        }
      });

      this.addEventListener("progress", (e) => {
        const now = Date.now();
        const loaded =
          typeof e.loaded === "number"
            ? e.loaded
            : this.responseText
            ? this.responseText.length
            : 0;
        const deltaBytes = Math.max(0, loaded - lastLoaded);
        lastLoaded = loaded;

        if (!isChatStream) {
          if (deltaBytes > 0 && now - lastChunkEmitTs >= 800) {
            lastChunkEmitTs = now;
            emit("UPSTREAM_RPC_ACTIVITY", {
              reqId,
              convId: streamConvId,
              transport: "XHR",
              deltaBytes,
              totalBytes: loaded
            });
          }
          return;
        }

        if (!firstByteTs && deltaBytes > 0) firstByteTs = now;
        if (deltaBytes > 0 && (now - lastChunkEmitTs >= 250 || loaded === deltaBytes)) {
          lastChunkEmitTs = now;
          emit("UPSTREAM_CHUNK", {
            reqId,
            convId: streamConvId,
            transport: "XHR",
            status: this.status || 200,
            ttfbMs: firstByteTs ? firstByteTs - startTs : 0,
            totalBytes: loaded,
            deltaBytes
          });
        }
      });

      this.addEventListener("loadend", () => {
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
        finishStream("UPSTREAM_ERROR", {
          status: this.status || 0,
          reason: "XHR Timeout"
        });
      });

      this.addEventListener("abort", () => {
        finishStream("UPSTREAM_ABORT", { status: this.status || 0 });
      });
    }
    return origSend.apply(this, args);
  };

  // ==================== 2. 透明透传监听 window.fetch (零 clone / 零背压) ====================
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
      const streamConvId = getCurrentConvId();
      const reqId = "fetch_" + Math.random().toString(36).slice(2, 9);
      const startTs = Date.now();

      if (!isChatStream) {
        try {
          const res = await origFetch.apply(this, args);
          if (res && res.ok) {
            emit("UPSTREAM_RPC_ACTIVITY", {
              reqId,
              convId: streamConvId,
              transport: "FETCH",
              status: res.status
            });
          }
          return res;
        } catch (err) {
          throw err;
        }
      }

      activeChatStreams.add(reqId);
      emit("UPSTREAM_START", {
        reqId,
        convId: streamConvId,
        transport: "FETCH",
        endpoint: "StreamGenerate"
      });

      let settled = false;
      let firstByteTs = 0;
      let totalBytes = 0;
      let lastChunkEmitTs = 0;

      const finishFetchStream = (eventType, extra = {}) => {
        if (settled) return;
        settled = true;
        activeChatStreams.delete(reqId);
        emit(eventType, {
          reqId,
          convId: streamConvId,
          transport: "FETCH",
          durationMs: Date.now() - startTs,
          ttfbMs: firstByteTs ? firstByteTs - startTs : Date.now() - startTs,
          totalBytes,
          isChatStream: true,
          ...extra
        });
      };

      try {
        const response = await origFetch.apply(this, args);
        const ttfbMs = Date.now() - startTs;
        emit("UPSTREAM_HEADERS", {
          reqId,
          convId: streamConvId,
          transport: "FETCH",
          status: response.status,
          ttfbMs
        });

        if (!response.ok) {
          finishFetchStream("UPSTREAM_ERROR", {
            status: response.status,
            reason: `HTTP ${response.status}`
          });
          return response;
        }

        const body = response.body;
        if (!body || typeof body.getReader !== "function") {
          finishFetchStream("UPSTREAM_END", { status: response.status });
          return response;
        }

        // 仅包装当前 response.body 实例的 getReader()，不创建分流、不缓冲任何字节
        let readerAttached = false;
        try {
          const origGetReader = body.getReader.bind(body);
          body.getReader = function (...rArgs) {
            const reader = origGetReader(...rArgs);
            if (!reader || typeof reader.read !== "function") return reader;
            readerAttached = true;

            const origRead = reader.read.bind(reader);
            reader.read = function () {
              return origRead().then(
                (result) => {
                  if (result && result.done) {
                    finishFetchStream("UPSTREAM_END", { status: response.status });
                  } else if (result && result.value) {
                    const delta =
                      typeof result.value.byteLength === "number"
                        ? result.value.byteLength
                        : typeof result.value.length === "number"
                        ? result.value.length
                        : 1;
                    totalBytes += delta;
                    const now = Date.now();
                    if (!firstByteTs && delta > 0) firstByteTs = now;
                    if (
                      delta > 0 &&
                      (now - lastChunkEmitTs >= 250 || totalBytes === delta)
                    ) {
                      lastChunkEmitTs = now;
                      emit("UPSTREAM_CHUNK", {
                        reqId,
                        convId: streamConvId,
                        transport: "FETCH",
                        status: response.status,
                        ttfbMs: firstByteTs ? firstByteTs - startTs : 0,
                        totalBytes,
                        deltaBytes: delta
                      });
                    }
                  }
                  return result;
                },
                (err) => {
                  const isAbort =
                    err &&
                    (err.name === "AbortError" ||
                      /abort/i.test(String(err.message || "")));
                  finishFetchStream(isAbort ? "UPSTREAM_ABORT" : "UPSTREAM_ERROR", {
                    status: response.status,
                    reason: String(err && err.message ? err.message : err)
                  });
                  throw err;
                }
              );
            };

            if (typeof reader.cancel === "function") {
              const origCancel = reader.cancel.bind(reader);
              reader.cancel = function (...cArgs) {
                finishFetchStream("UPSTREAM_ABORT", { status: response.status });
                return origCancel(...cArgs);
              };
            }

            return reader;
          };

          // 兜底：若页面使用 response.text()/arrayBuffer() 而未调用 getReader()，在消费完成后及时结束计数
          for (const methodName of ["text", "arrayBuffer", "json", "blob"]) {
            if (typeof response[methodName] === "function") {
              const origMethod = response[methodName].bind(response);
              response[methodName] = function (...mArgs) {
                return origMethod(...mArgs).then(
                  (val) => {
                    const len =
                      typeof val === "string"
                        ? val.length
                        : val && typeof val.byteLength === "number"
                        ? val.byteLength
                        : val && typeof val.size === "number"
                        ? val.size
                        : 0;
                    if (len > totalBytes) totalBytes = len;
                    finishFetchStream("UPSTREAM_END", { status: response.status });
                    return val;
                  },
                  (err) => {
                    finishFetchStream("UPSTREAM_ERROR", {
                      status: response.status,
                      reason: String(err && err.message ? err.message : err)
                    });
                    throw err;
                  }
                );
              };
            }
          }

          // 若 15s 后仍未以任何方式读取 body，避免 activeChatStreams 永久泄漏
          setTimeout(() => {
            if (!readerAttached && !settled && !body.locked) {
              finishFetchStream("UPSTREAM_END", {
                status: response.status,
                unreadFallback: true
              });
            }
          }, 15000);
        } catch (_) {
          // 极少数只读属性环境下优雅降级，绝不破坏原始 Response
          finishFetchStream("UPSTREAM_END", { status: response.status });
        }

        return response;
      } catch (err) {
        const isAbort =
          err &&
          (err.name === "AbortError" || /abort/i.test(String(err.message || "")));
        finishFetchStream(isAbort ? "UPSTREAM_ABORT" : "UPSTREAM_ERROR", {
          status: 0,
          reason: String(err && err.message ? err.message : err)
        });
        throw err;
      }
    };
  }
})();
