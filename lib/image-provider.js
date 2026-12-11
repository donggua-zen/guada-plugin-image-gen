"use strict";

/**
 * 生图适配器（OpenAI 兼容 /images/generations）。
 *
 * 实测要点（2026-11，agnes-image-2.5-flash @ apihub.agnes-ai.com/v1）：
 * - 返回 `data[0].url`，`b64_json` 是**空串** —— 所以必须"拿 URL 再下载"，
 *   不能假设有 base64。
 * - 单张约 12 秒，排队时更久；超时必须可配。
 * - 响应里带 `task_id`，报错时透传给用户便于找上游排查。
 *
 * 刻意不做自动重试：生图按张计费，重试会重复扣费。失败如实抛出。
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
// 整体持有模块而非解构：单测需要替换 postPublicJson 时不联网，
// 解构会把函数绑定在引入时刻，替换模块属性无效。
const http = require("./http");
const { HttpError } = http;

/** 单张图下载上限：4K PNG 也在 30MB 内 */
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
/** 允许的尺寸：上游是 WxH 字符串；超范围交给上游报错，这里只挡明显异常 */
const SIZE_PATTERN = /^\d{2,5}x\d{2,5}$/;
/** 可选模型：不在清单里也允许（换端点后用户可能自填） */
const KNOWN_MODELS = [
  "agnes-image-2.5-flash",
  "agnes-image-2.1-flash",
  "agnes-image-2.0-flash",
];

class ImageGenError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = "ImageGenError";
    this.detail = detail;
  }
}

/** 去掉 baseUrl 末尾斜杠，兼容用户填 `.../v1` 或 `.../v1/` */
function normalizeBaseUrl(baseUrl) {
  const value = String(baseUrl || "").trim();
  if (!value) {
    throw new ImageGenError("未配置 API 地址，请到 插件设置 → 图片生成 填写 baseUrl");
  }
  return value.replace(/\/+$/, "");
}

/** /images/generations 的完整地址：baseUrl 没带 /v1 时自动补上 */
function imagesEndpoint(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  return /\/v1$/i.test(base)
    ? `${base}/images/generations`
    : `${base}/v1/images/generations`;
}

/** 用户可能把整段 "Bearer sk-..." 粘进来 */
function normalizeToken(apiKey) {
  return String(apiKey || "").trim().replace(/^Bearer\s+/i, "").trim();
}

function sniffImage(buffer) {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
    return { mime: "image/png", ext: "png" };
  }
  if (buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
      buffer.subarray(8, 12).toString("ascii") === "WEBP") {
    return { mime: "image/webp", ext: "webp" };
  }
  if (buffer.subarray(0, 3).toString("ascii") === "GIF") {
    return { mime: "image/gif", ext: "gif" };
  }
  if (buffer.subarray(4, 8).toString("ascii") === "ftyp" &&
      ["avif", "avis"].includes(buffer.subarray(8, 12).toString("ascii"))) {
    return { mime: "image/avif", ext: "avif" };
  }
  return null;
}

/**
 * 调用生图接口，返回图片 URL 或 base64。
 *
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {string} opts.apiKey
 * @param {string} opts.model
 * @param {string} opts.prompt
 * @param {string} [opts.size]
 * @param {number} [opts.count]
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ urls: string[], b64: string[], revisedPrompt?: string, taskId?: string }>}
 */
async function requestGeneration(opts) {
  const baseUrl = normalizeBaseUrl(opts.baseUrl);
  const token = normalizeToken(opts.apiKey);
  if (!token) {
    throw new ImageGenError("未配置 API Key，请到 插件设置 → 图片生成 填写");
  }
  const prompt = String(opts.prompt || "").trim();
  if (!prompt) throw new ImageGenError("prompt 不能为空");

  const model = String(opts.model || "").trim();
  if (!model) throw new ImageGenError("未配置生图模型");

  const size = String(opts.size || "").trim();
  if (size && !SIZE_PATTERN.test(size)) {
    throw new ImageGenError(`尺寸格式不对：${size}，应为「宽x高」，如 1024x1024`);
  }

  const body = { model, prompt, n: Math.max(1, Math.min(4, Number(opts.count) || 1)) };
  if (size) body.size = size;
  // 图生图：`image` 字段接受 data URL（实测，见 README）。
  // 上游据此切到 i2i 队列，响应 URL 会带 /images/i2i/。
  if (opts.imageDataUrl) {
    body.image = opts.imageDataUrl;
  }

  const url = imagesEndpoint(baseUrl);
  let res;
  try {
    res = await http.postPublicJson(url, {
      headers: {
        ...(opts.headers || {}),
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body,
      timeoutMs: opts.timeoutMs || 120000,
      maxBytes: 16 * 1024 * 1024,
      signal: opts.signal,
    });
  } catch (error) {
    if (error instanceof HttpError) {
      throw new ImageGenError(`请求生图接口失败：${error.message}`);
    }
    throw error;
  }

  const text = res.body.toString("utf8");
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    // 有些网关在鉴权失败时返回 HTML
    throw new ImageGenError(
      `生图接口返回非 JSON（HTTP ${res.statusCode}）：${text.slice(0, 200)}`,
    );
  }

  if (res.statusCode < 200 || res.statusCode >= 300) {
    const message =
      payload?.error?.message || payload?.message || text.slice(0, 300) || "unknown error";

    // 401/403 几乎总是"Key 与域名不匹配"：Agnes 国内站(api.agnes-ai.cn)与国际站
    // (apihub.agnes-ai.com) 是两套独立 Key，混用必然 401。直接指路，免得住配置页猜。
    if (res.statusCode === 401 || res.statusCode === 403) {
      const host = normalizeBaseUrl(baseUrl);
      const other = /agnes-ai\.cn/i.test(host)
        ? "https://apihub.agnes-ai.com/v1"
        : /agnes-ai\.com/i.test(host)
          ? "https://api.agnes-ai.cn/v1"
          : null;
      throw new ImageGenError(
        `鉴权失败（HTTP ${res.statusCode}）：${message}` +
          (other
            ? `\n提示：Agnes 国内站与国际站是两套独立 Key。当前用的是 ${host}，` +
              `如果这个 Key 属于另一家，请把 API 地址换成 ${other} 再试。`
            : "\n提示：请检查 API Key 是否正确、是否属于当前 API 地址对应的服务。"),
        { status: res.statusCode, taskId: payload?.task_id },
      );
    }

    throw new ImageGenError(`生图失败（HTTP ${res.statusCode}）：${message}`, {
      status: res.statusCode,
      taskId: payload?.task_id,
    });
  }

  const items = Array.isArray(payload.data) ? payload.data : [];
  if (!items.length) {
    throw new ImageGenError("生图接口没有返回图片", { taskId: payload?.task_id });
  }

  const urls = [];
  const b64 = [];
  let revisedPrompt;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    // Agnes 返回 url（b64_json 为空串）；别家可能反过来。两者都收。
    if (typeof item.url === "string" && /^https?:\/\//i.test(item.url)) {
      urls.push(item.url);
    } else if (typeof item.b64_json === "string" && item.b64_json.trim().length > 0) {
      // 不按下限过滤：极小图片（图标/纯色）也是有效结果，
      // 曾用 length > 64 判断"非空占位"，会把小图误判成空结果。
      b64.push(item.b64_json.trim());
    }
    if (!revisedPrompt && typeof item.revised_prompt === "string" && item.revised_prompt) {
      revisedPrompt = item.revised_prompt;
    }
  }

  if (!urls.length && !b64.length) {
    throw new ImageGenError(
      "生图接口返回了空结果：既没有 url 也没有 b64_json（上游可能只回了 task_id）",
      { taskId: payload?.task_id },
    );
  }

  return { urls, b64, revisedPrompt, taskId: payload?.task_id };
}

/** 由 URL 或 b64 得到图片字节 */
async function fetchImageBytes(source, options = {}) {
  if (source.kind === "b64") {
    return { buffer: Buffer.from(source.value, "base64"), fromUrl: false };
  }
  const res = await http.getPublicUrl(source.value, {
    headers: {
      // 输出域名不校验 Referer，但带上更稳
      Accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8",
      ...(options.headers || {}),
    },
    timeoutMs: options.timeoutMs || 60000,
    maxBytes: MAX_DOWNLOAD_BYTES,
    signal: options.signal,
  });
  if (res.statusCode !== 200) {
    throw new ImageGenError(`下载生成图失败：HTTP ${res.statusCode}`);
  }
  return { buffer: res.body, fromUrl: true };
}

/**
 * 缓存键：同 prompt + model + size + n + 参考图 不重复计费。
 *
 * 参考图用**内容哈希**而不是路径：同一张图换个路径/复制一份后仍应命中缓存，
 * 而换了图必须重算（否则会拿旧图糊弄用户）。
 */
function cacheKey(parts) {
  return crypto
    .createHash("sha1")
    .update(
      [
        parts.prompt,
        parts.model,
        parts.size || "",
        parts.count,
        parts.imageDigest || "no-ref",
      ].join("|"),
    )
    .digest("hex")
    .slice(0, 20);
}

/** 参考图 data URL → 内容摘要（用于缓存键与日志脱敏） */
function digestOfDataUrl(dataUrl) {
  if (!dataUrl) return "no-ref";
  const comma = String(dataUrl).indexOf(",");
  const payload = comma >= 0 ? String(dataUrl).slice(comma + 1) : String(dataUrl);
  return crypto.createHash("sha1").update(payload).digest("hex").slice(0, 16);
}

function cacheDir(dataDir) {
  return path.join(dataDir, "generated");
}

/** 查缓存：命中则返回已有文件（按 <key>.{ext} 前缀匹配） */
async function findCached(dir, key) {
  let names;
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return null;
  }
  const match = names.find((n) => n.startsWith(`${key}.`) && !n.endsWith(".part"));
  if (!match) return null;
  const filePath = path.join(dir, match);
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size === 0) return null;
    const ext = path.extname(match).slice(1);
    return {
      path: filePath,
      bytes: stat.size,
      name: match,
      mediaType: mimeForExt(ext),
    };
  } catch {
    return null;
  }
}

function mimeForExt(ext) {
  const map = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
    avif: "image/avif",
  };
  return map[ext] || "image/png";
}

/**
 * 生成图片并落盘。
 *
 * @returns {Promise<{ files: Array<{path:string,bytes:number,name:string,mediaType:string}>, cached: boolean, revisedPrompt?: string }>}
 */
async function generateImages(opts) {
  const dataDir = opts.dataDir;
  if (!dataDir) throw new ImageGenError("插件数据目录不可用");

  const dir = cacheDir(dataDir);
  await fs.promises.mkdir(dir, { recursive: true });

  const key = cacheKey({
    prompt: opts.prompt,
    model: opts.model,
    size: opts.size,
    count: opts.count || 1,
    imageDigest: digestOfDataUrl(opts.imageDataUrl),
  });

  // 命中缓存：同参数不重复计费
  if (opts.count === 1) {
    const hit = await findCached(dir, key);
    if (hit) return { files: [hit], cached: true };
  }

  const result = await requestGeneration(opts);

  const sources = [
    ...result.urls.map((u) => ({ kind: "url", value: u })),
    ...result.b64.map((b) => ({ kind: "b64", value: b })),
  ];

  const files = [];
  const failures = [];
  for (const [index, source] of sources.entries()) {
    if (opts.signal?.aborted) throw new ImageGenError("已取消");
    try {
      const { buffer } = await fetchImageBytes(source, {
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
      });
      const sniffed = sniffImage(buffer);
      if (!sniffed) {
        throw new ImageGenError("下载到的内容不是图片");
      }
      const name = sources.length === 1 ? `${key}.${sniffed.ext}` : `${key}-${index}.${sniffed.ext}`;
      const filePath = path.join(dir, name);
      // 原子落盘：先写 .part 再 rename，避免宿主读到半截文件
      const tmp = `${filePath}.part`;
      await fs.promises.writeFile(tmp, buffer);
      await fs.promises.rename(tmp, filePath);
      files.push({
        path: filePath,
        bytes: buffer.length,
        name,
        mediaType: sniffed.mime,
      });
    } catch (error) {
      failures.push(`第 ${index + 1} 张：${error.message}`);
    }
  }

  if (!files.length) {
    throw new ImageGenError(
      `图片生成成功但全部下载失败：${failures.join("；")}`,
      { taskId: result.taskId },
    );
  }

  return {
    files,
    cached: false,
    revisedPrompt: result.revisedPrompt,
    partialFailures: failures,
    /** 是否走了图生图（上游 i2i 队列） */
    usedReference: Boolean(opts.imageDataUrl),
    taskId: result.taskId,
  };
}

module.exports = {
  ImageGenError,
  generateImages,
  requestGeneration,
  normalizeBaseUrl,
  imagesEndpoint,
  normalizeToken,
  sniffImage,
  cacheKey,
  digestOfDataUrl,
  KNOWN_MODELS,
};
