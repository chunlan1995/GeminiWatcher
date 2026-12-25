/**
 * GeminiWatcher v3.0.0 MAIN-World Zero-Backpressure Stream & Route Monitor
 * - 零 clone / 零 tee / 零内存缓冲，完整覆盖 Fetch ReadableStream 全消费路径：
 *   getReader() / values() / [Symbol.asyncIterator]() / pipeThrough() / pipeTo() / text() / arrayBuffer() / json() / blob()
 * - 仅向当前 location.origin 派发 postMessage（不再使用 "*"）
 * - 监听 history.pushState / replaceState / popstate 瞬时广播 ROUTE_CHANGE，消除轮询 pathname
 * - 识别 /app/<id>、/agent、/tasks、/customize、/skills 路由，非聊天页不误记会话流
 */
(() => {
  if (window.__GEMINI_WATCHER_PROBE_INSTALLED__) return;
  window.__GEMINI_WATCHER_PROBE_INSTALLED__ = true;

  const SOURCE = "GEMINI_WATCHER_NET";
  const TARGET_ORIGIN =
    location.origin && location.origin !== "null" ? location.origin : "https://gemini.google.com";
  const activeChatStreams = new Set();

  function parseRoute(pathname) {
    const clean = String(pathname || "/").split("?")[0].split("#")[0];
    const appMatch = clean.match(/^\/app\/([a-zA-Z0-9_-]+)/);
    if (appMatch) return { kind: "chat", convId: appMatch[1], isChat: true };
    if (clean === "/" || clean === "/app" || clean === "/app/") {
      return { kind: "draft", convId: "", isChat: true };
    }
    if (/^\/(?:customize|skills|gems|settings|extensions|plugins|apps)(?:\/|$)/i.test(clean)) {
      return { kind: "settings", convId: "", isChat: false };
    }
    const agentMatch = clean.match(/^\/(agent|tasks)(?:\/([a-zA-Z0-9_-]+))?/i);
    if (agentMatch) {
      return { kind: agentMatch[1].toLowerCase(), convId: agentMatch[2] || "", isChat: false };
    }
    return { kind: "other", convId: "", isChat: false };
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
    return url.includes("StreamGenerate") || url.includes("BardFrontendService");
  }

  function emit(type, payload = {}) {
    const route = parseRoute(location.pathname);
    try {
      window.postMessage(
        {
          source: SOURCE,
          type,
          ts: Date.now(),
          convId: route.convId,
          routeKind: route.kind,
          isChatRoute: route.isChat,
          activeStreams: activeChatStreams.size,
          ...payload
        },
        TARGET_ORIGIN
      );
    } catch (_) {}
  }

  // ==================== 1. SPA 路由变更瞬时通知 ====================
  let lastPath = location.pathname;
  function notifyRouteIfChanged() {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    emit("ROUTE_CHANGE", { pathname: lastPath });
  }
  for (const method of ["pushState", "replaceState"]) {
    const orig = history[method];
    if (typeof orig === "function") {
      history[method] = function (...args) {
        const ret = orig.apply(this, args);
        notifyRouteIfChanged();
        return ret;
      };
    }
  }
  window.addEventListener("popstate", notifyRouteIfChanged, { passive: true });

  // ==================== 2. 被动监听 XMLHttpRequest ====================
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__gw_url = typeof url === "string" ? url : String(url || "");
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    const url = this.__gw_url || "";
    if (isGeminiRpcUrl(url)) {
      const route = parseRoute(location.pathname);
      const isChatStream = isStreamGenerateUrl(url) && route.isChat;
      const reqId = "xhr_" + Math.random().toString(36).slice(2, 9);
      const streamConvId = route.convId;
      const startTs = Date.now();
      let firstByteTs = 0;
      let lastLoaded = 0;
      let lastChunkEmitTs = 0;
      let settled = false;

      if (isChatStream) {
        activeChatStreams.add(reqId);
        emit("UPSTREAM_START", { reqId, convId: streamConvId, transport: "XHR" });
      }

      const finish = (eventType, extra = {}) => {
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
        } else if (eventType === "UPSTREAM_END" && route.isChat) {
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
        const loaded = typeof e.loaded === "number" ? e.loaded : 0;
        const deltaBytes = Math.max(0, loaded - lastLoaded);
        lastLoaded = loaded;
        if (!deltaBytes) return;

        if (!isChatStream) {
          if (route.isChat && now - lastChunkEmitTs >= 1000) {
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

        if (!firstByteTs) firstByteTs = now;
        if (now - lastChunkEmitTs >= 300 || loaded === deltaBytes) {
          lastChunkEmitTs = now;
          emit("UPSTREAM_CHUNK", {
            reqId,
            convId: streamConvId,
            transport: "XHR",
            status: this.status || 200,
            ttfbMs: firstByteTs - startTs,
            totalBytes: loaded,
            deltaBytes
          });
        }
      });

      this.addEventListener("loadend", () => {
        const ok = this.status >= 200 && this.status < 400;
        finish(ok ? "UPSTREAM_END" : "UPSTREAM_ERROR", { status: this.status });
      });
      this.addEventListener("error", () =>
        finish("UPSTREAM_ERROR", { status: this.status || 0, reason: "XHR Network Error" })
      );
      this.addEventListener("timeout", () =>
        finish("UPSTREAM_ERROR", { status: this.status || 0, reason: "XHR Timeout" })
      );
      this.addEventListener("abort", () =>
        finish("UPSTREAM_ABORT", { status: this.status || 0 })
      );
    }
    return origSend.apply(this, args);
  };

  // ==================== 3. 全路径透明透传 window.fetch ====================
  const origFetch = window.fetch;
  if (typeof origFetch !== "function") return;

  function estimateChunkBytes(value) {
    if (!value) return 0;
    if (typeof value.byteLength === "number") return value.byteLength;
    if (typeof value.length === "number") return value.length;
    return 1;
  }

  window.fetch = async function (...args) {
    let url = "";
    try {
      const input = args[0];
      url = typeof input === "string" ? input : (input && input.url) || "";
    } catch (_) {}

    if (!isGeminiRpcUrl(url)) {
      return origFetch.apply(this, args);
    }

    const route = parseRoute(location.pathname);
    const isChatStream = isStreamGenerateUrl(url) && route.isChat;
    const reqId = "fetch_" + Math.random().toString(36).slice(2, 9);
    const streamConvId = route.convId;
    const startTs = Date.now();

    if (!isChatStream) {
      const res = await origFetch.apply(this, args);
      if (res && res.ok && route.isChat) {
        emit("UPSTREAM_RPC_ACTIVITY", {
          reqId,
          convId: streamConvId,
          transport: "FETCH",
          status: res.status
        });
      }
      return res;
    }

    activeChatStreams.add(reqId);
    emit("UPSTREAM_START", { reqId, convId: streamConvId, transport: "FETCH" });

    let settled = false;
    let firstByteTs = 0;
    let totalBytes = 0;
    let lastChunkEmitTs = 0;
    let consumerAttached = false;
    let unreadTimer = null;

    const clearUnreadTimer = () => {
      if (unreadTimer) {
        clearTimeout(unreadTimer);
        unreadTimer = null;
      }
    };

    const finish = (eventType, extra = {}) => {
      if (settled) return;
      settled = true;
      clearUnreadTimer();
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

    const recordChunk = (val, status) => {
      const delta = estimateChunkBytes(val);
      if (!delta) return;
      totalBytes += delta;
      const now = Date.now();
      if (!firstByteTs) firstByteTs = now;
      if (now - lastChunkEmitTs >= 300 || totalBytes === delta) {
        lastChunkEmitTs = now;
        emit("UPSTREAM_CHUNK", {
          reqId,
          convId: streamConvId,
          transport: "FETCH",
          status,
          ttfbMs: firstByteTs - startTs,
          totalBytes,
          deltaBytes: delta
        });
      }
    };

    const handleReadError = (err, status) => {
      const isAbort =
        err && (err.name === "AbortError" || /abort/i.test(String(err.message || "")));
      finish(isAbort ? "UPSTREAM_ABORT" : "UPSTREAM_ERROR", {
        status,
        reason: String(err && err.message ? err.message : err)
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
        finish("UPSTREAM_ERROR", { status: response.status, reason: `HTTP ${response.status}` });
        return response;
      }

      const body = response.body;
      if (!body || typeof body.getReader !== "function") {
        finish("UPSTREAM_END", { status: response.status });
        return response;
      }

      try {
        // A. 透传 getReader()
        const origGetReader = body.getReader.bind(body);
        body.getReader = function (...rArgs) {
          const reader = origGetReader(...rArgs);
          if (!reader || typeof reader.read !== "function") return reader;
          consumerAttached = true;
          clearUnreadTimer();

          const origRead = reader.read.bind(reader);
          reader.read = function () {
            return origRead().then(
              (result) => {
                if (result && result.done) finish("UPSTREAM_END", { status: response.status });
                else if (result && result.value) recordChunk(result.value, response.status);
                return result;
              },
              (err) => {
                handleReadError(err, response.status);
                throw err;
              }
            );
          };

          if (typeof reader.cancel === "function") {
            const origCancel = reader.cancel.bind(reader);
            reader.cancel = function (...cArgs) {
              finish("UPSTREAM_ABORT", { status: response.status });
              return origCancel(...cArgs);
            };
          }
          return reader;
        };

        // B. 透传 values() 与 [Symbol.asyncIterator]()（适配 for-await-of 消费路径）
        const wrapAsyncIterator = (origIterFn) =>
          function (...iArgs) {
            consumerAttached = true;
            clearUnreadTimer();
            const iter = origIterFn.apply(this, iArgs);
            if (!iter || typeof iter.next !== "function") return iter;
            const origNext = iter.next.bind(iter);
            iter.next = function (...nArgs) {
              return origNext(...nArgs).then(
                (res) => {
                  if (res && res.done) finish("UPSTREAM_END", { status: response.status });
                  else if (res && res.value) recordChunk(res.value, response.status);
                  return res;
                },
                (err) => {
                  handleReadError(err, response.status);
                  throw err;
                }
              );
            };
            return iter;
          };

        if (typeof body.values === "function") {
          body.values = wrapAsyncIterator(body.values.bind(body));
        }
        if (typeof Symbol !== "undefined" && typeof body[Symbol.asyncIterator] === "function") {
          body[Symbol.asyncIterator] = wrapAsyncIterator(body[Symbol.asyncIterator].bind(body));
        }

        // C. 透传 pipeThrough() / pipeTo()（防止 TransformStream 绕过 getReader 触发 15s 误结束）
        if (typeof body.pipeThrough === "function") {
          const origPipeThrough = body.pipeThrough.bind(body);
          body.pipeThrough = function (...pArgs) {
            consumerAttached = true;
            clearUnreadTimer();
            const piped = origPipeThrough(...pArgs);
            if (piped && typeof piped.getReader === "function") {
              const origPipedReader = piped.getReader.bind(piped);
              piped.getReader = function (...rpArgs) {
                const reader = origPipedReader(...rpArgs);
                if (!reader || typeof reader.read !== "function") return reader;
                const origRead = reader.read.bind(reader);
                reader.read = function () {
                  return origRead().then(
                    (res) => {
                      if (res && res.done) finish("UPSTREAM_END", { status: response.status });
                      else if (res && res.value) recordChunk(res.value, response.status);
                      return res;
                    },
                    (err) => {
                      handleReadError(err, response.status);
                      throw err;
                    }
                  );
                };
                return reader;
              };
            }
            return piped;
          };
        }

        if (typeof body.pipeTo === "function") {
          const origPipeTo = body.pipeTo.bind(body);
          body.pipeTo = function (...pArgs) {
            consumerAttached = true;
            clearUnreadTimer();
            return origPipeTo(...pArgs).then(
              (val) => {
                finish("UPSTREAM_END", { status: response.status });
                return val;
              },
              (err) => {
                handleReadError(err, response.status);
                throw err;
              }
            );
          };
        }

        // D. 兜底 text() / arrayBuffer() / json() / blob()
        for (const methodName of ["text", "arrayBuffer", "json", "blob"]) {
          if (typeof response[methodName] !== "function") continue;
          const origMethod = response[methodName].bind(response);
          response[methodName] = function (...mArgs) {
            consumerAttached = true;
            clearUnreadTimer();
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
                finish("UPSTREAM_END", { status: response.status });
                return val;
              },
              (err) => {
                handleReadError(err, response.status);
                throw err;
              }
            );
          };
        }

        unreadTimer = setTimeout(() => {
          if (!consumerAttached && !settled && !body.locked) {
            finish("UPSTREAM_END", { status: response.status, unreadFallback: true });
          }
        }, 15000);
      } catch (_) {
        finish("UPSTREAM_END", { status: response.status });
      }

      return response;
    } catch (err) {
      handleReadError(err, 0);
      throw err;
    }
  };
})();
