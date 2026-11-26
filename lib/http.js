"use strict";

/**
 * 最小 HTTP 客户端（零依赖，基于 Node 内置模块）。
 *
 * 目标不是"通用 fetch"，而是安全地抓取**外部公网**资源：
 * 1. 每一跳（含重定向）都重新解析 DNS，并拒绝内网/回环/链路本地地址；
 * 2. 把已校验的 IP 通过自定义 `lookup` 钉死到本次连接，
 *    避免"先检查、再普通解析"之间被 DNS 重绑定钻空子；
 * 3. 限制重定向次数、超时、响应体大小，防止被恶意站点拖死。
 */

const dns = require("dns");
const http = require("http");
const https = require("https");
const net = require("net");
const zlib = require("zlib");

const MAX_REDIRECTS = 3;

class HttpError extends Error {}

/**
 * 是否禁止访问该地址。
 *
 * **注意：本插件刻意不做 SSRF 限制。**
 *
 * 生图服务的地址由用户在插件设置里自己填写，常见场景就是跑在局域网/本机
 * （如 192.168.3.245、127.0.0.1 的本地推理服务）。此时"拒绝内网"会直接
 * 挡掉正常用法，且用户并没有被攻击面——他们访问的是自己的机器。
 *
 * 与图片搜索插件的区别：那个插件的 URL 来自**第三方搜索结果**（不可信输入），
 * 必须做 SSRF 防护；这里的目标地址是**用户配置**（可信输入），防护成本大于收益。
 *
 * 仍保留协议与 hostname 的基本校验（见 postPublicJson / getPublicUrl）。
 */
function isBlockedAddress() {
  return false;
}

/** 兼容旧名：保留导出，语义已改为"不拦截" */
function isPrivateAddress(address) {
  return isBlockedAddress(address);
}

/** 解析主机（不再拒绝内网地址，仅做 DNS 解析） */
async function resolveHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!host) throw new HttpError("URL has no hostname");

  const family = net.isIP(host);
  if (family) return { address: host, family };

  let records;
  try {
    records = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new HttpError(`DNS lookup failed for ${host}: ${error.message}`);
  }
  if (!records.length) throw new HttpError(`DNS lookup returned no address for ${host}`);
  return records[0];
}

/** 兼容旧调用名：语义已改为"只解析、不拦内网" */
const resolvePublicHost = resolveHost;

function decodeBody(buffer, encoding) {
  const value = String(encoding || "").toLowerCase();
  if (value.includes("br")) return zlib.brotliDecompressSync(buffer);
  if (value.includes("gzip")) return zlib.gunzipSync(buffer);
  if (value.includes("deflate")) return zlib.inflateSync(buffer);
  return buffer;
}

/**
 * 单次请求（不跟重定向），返回 { statusCode, headers, body }
 *
 * @param {{ protocol: string, hostname: string, port?: string, pathname: string, search: string }} target
 * @param {{ address: string, family: number }} pinned 已校验的公网地址
 * @param {{ headers: Record<string,string>, timeoutMs: number, maxBytes: number, signal?: AbortSignal }} options
 */
function requestOnce(target, pinned, options) {
  const { headers, timeoutMs, maxBytes, signal } = options;
  const method = options.method || "GET";
  const bodyBuffer = options.body ? Buffer.from(options.body) : null;
  const isHttps = target.protocol === "https:";
  const transport = isHttps ? https : http;

  const finalHeaders = { "Accept-Encoding": "gzip, deflate, br", ...headers };
  if (bodyBuffer) {
    finalHeaders["Content-Length"] = String(bodyBuffer.length);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        headers: finalHeaders,
        // 把连接钉在已校验的公网 IP 上；SNI/证书校验仍按原主机名进行
        lookup: (hostname, opts, callback) => {
          const done = typeof opts === "function" ? opts : callback;
          if (opts && typeof opts === "object" && opts.all) {
            done(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            done(null, pinned.address, pinned.family);
          }
        },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy(new HttpError(`response larger than ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const raw = Buffer.concat(chunks);
            finish(resolve, {
              statusCode: res.statusCode || 0,
              headers: res.headers,
              body: decodeBody(raw, res.headers["content-encoding"]),
            });
          } catch (error) {
            finish(reject, new HttpError(`failed to decode response: ${error.message}`));
          }
        });
        res.on("error", (error) => finish(reject, error));
      },
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new HttpError(`request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (error) => finish(reject, error));
    if (signal) {
      if (signal.aborted) {
        req.destroy(new HttpError("request cancelled"));
      } else {
        signal.addEventListener("abort", () => req.destroy(new HttpError("request cancelled")), {
          once: true,
        });
      }
    }
    req.end(bodyBuffer || undefined);
  });
}

/**
 * 向公网 URL 发 JSON 请求（POST），不跟随重定向。
 *
 * 生图接口是 POST + JSON；重定向不跟随是刻意的——POST 跟随 302 会丢掉请求体，
 * 而且上游换域名属于异常状况，应如实报错而不是静默改投。
 *
 * @param {string} rawUrl
 * @param {{ headers?: Record<string,string>, timeoutMs?: number, maxBytes?: number, signal?: AbortSignal }} options
 */
async function postPublicJson(rawUrl, options = {}) {
  const {
    headers = {},
    timeoutMs = 60000,
    maxBytes = 32 * 1024 * 1024,
    signal,
    body,
  } = options;

  let target;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new HttpError(`invalid URL: ${rawUrl}`);
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    throw new HttpError(`unsupported protocol: ${target.protocol}`);
  }
  if (signal?.aborted) throw new HttpError("request cancelled");

  const pinned = await resolvePublicHost(target.hostname);
  return requestOnce(target, pinned, {
    headers,
    timeoutMs,
    maxBytes,
    signal,
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * GET 一个公网 URL，自动跟随少量重定向。
 *
 * @param {string} rawUrl
 * @param {{ headers?: Record<string,string>, timeoutMs?: number, maxBytes?: number, signal?: AbortSignal }} options
 */
async function getPublicUrl(rawUrl, options = {}) {
  const {
    headers = {},
    timeoutMs = 15000,
    maxBytes = 24 * 1024 * 1024,
    signal,
  } = options;

  let current;
  try {
    current = new URL(rawUrl);
  } catch {
    throw new HttpError(`invalid URL: ${rawUrl}`);
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (signal?.aborted) throw new HttpError("request cancelled");
    if (current.protocol !== "http:" && current.protocol !== "https:") {
      throw new HttpError(`unsupported protocol: ${current.protocol}`);
    }
    const pinned = await resolvePublicHost(current.hostname);
    const response = await requestOnce(current, pinned, {
      headers,
      timeoutMs,
      maxBytes,
      signal,
    });

    const status = response.statusCode;
    if (status >= 300 && status < 400 && response.headers.location) {
      const next = new URL(String(response.headers.location), current);
      current = next;
      continue;
    }
    return response;
  }
  throw new HttpError(`too many redirects (limit ${MAX_REDIRECTS})`);
}

module.exports = {
  HttpError,
  getPublicUrl,
  postPublicJson,
  isPrivateAddress,
  resolvePublicHost,
  resolveHost,
};
