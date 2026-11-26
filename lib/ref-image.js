"use strict";

/**
 * 参考图解析。
 *
 * 模型传的是**路径**（与内置 image_view 的习惯一致），插件负责：
 *   1) 把路径解析成物理文件
 *   2) 做白名单校验（只能读当前会话目录 / 工作区之内）
 *   3) 读字节并校验是不是图片
 *   4) 编码成 data URL（Agnes 的 `image` 字段接受 data URL，无需先传公网）
 *
 * 为什么不改宿主 API：插件与后端同进程，文件系统本来就可读；这里补的是
 * **约束**（白名单）而不是能力。宿主侧零改动，旧客户端也能用。
 */

const fs = require("fs");
const path = require("path");

/** 单张参考图上限：上游要 base64 内联，太大既慢又可能被拒 */
const MAX_REF_BYTES = 10 * 1024 * 1024;

class RefImageError extends Error {
  constructor(message) {
    super(message);
    this.name = "RefImageError";
  }
}

/**
 * 会话数据根目录。
 *
 * 宿主把会话放在 `<USERDATA>/sessions/<id>/`，插件环境里没有 ConfigService，
 * 因此按宿主同一套环境变量优先级解析（与 session-path.util 保持一致）。
 */
function resolveSessionsRoot() {
  const explicit = process.env.SESSION_DATA_DIR;
  const userData = process.env.USERDATA_DIR;
  const uploadRoot = process.env.UPLOAD_ROOT_DIR;

  if (explicit) return path.join(explicit, "sessions");
  if (userData) return path.join(userData, "sessions");
  if (uploadRoot) return path.join(path.dirname(uploadRoot), "sessions");

  // 兜底：与宿主默认一致（~/.guada 或 dev 的 ~/.guada-dev）
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const devHome = path.join(home, ".guada-dev");
  if (home && fs.existsSync(devHome)) return path.join(devHome, "sessions");
  return path.join(home, ".guada", "sessions");
}

/** 判断 child 是否位于 parent 之内（防目录穿越） */
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isImageName(name) {
  return /\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(String(name || ""));
}

function sniffImage(buffer) {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buffer.subarray(0, 3).toString("ascii") === "GIF") return "image/gif";
  if (buffer.subarray(0, 2).toString("ascii") === "BM") return "image/bmp";
  if (
    buffer.subarray(4, 8).toString("ascii") === "ftyp" &&
    ["avif", "avis"].includes(buffer.subarray(8, 12).toString("ascii"))
  ) {
    return "image/avif";
  }
  return null;
}

/**
 * 解析参考图路径 → 物理路径。
 *
 * 支持的写法（与内置 image_view 一致）：
 *   - 绝对路径（工作区内 / 会话目录内）
 *   - `sessions/<sessionId>/images/...` 自包含引用
 *   - 相对路径（相对会话工作区）
 *
 * 白名单：只允许落在「当前会话目录」或「会话工作区」之内。
 *
 * @param {string} input 模型传入的路径
 * @param {{ workspacePath?: string, sessionId?: string }} ctx
 * @returns {string} 物理绝对路径
 */
function resolveRefImagePath(input, ctx = {}) {
  const raw = String(input || "").trim();
  if (!raw) throw new RefImageError("参考图路径为空");

  const workspacePath = ctx.workspacePath ? path.resolve(ctx.workspacePath) : null;
  const sessionsRoot = path.resolve(resolveSessionsRoot());
  const sessionDir = ctx.sessionId
    ? path.join(sessionsRoot, String(ctx.sessionId))
    : null;

  /** 允许的根：会话目录 + 工作区 */
  const allowedRoots = [];
  if (sessionDir) allowedRoots.push(path.resolve(sessionDir));
  if (workspacePath) allowedRoots.push(workspacePath);
  if (!allowedRoots.length) {
    throw new RefImageError("无法确定可读范围（缺少会话目录与工作区）");
  }

  let candidate;
  if (raw.startsWith("sessions/") || raw.startsWith("sessions\\")) {
    // 自包含引用：sessions/<id>/...
    const rel = raw.replace(/\\/g, "/").replace(/^sessions\//, "");
    candidate = path.join(sessionsRoot, rel);
  } else if (path.isAbsolute(raw)) {
    candidate = path.resolve(raw);
  } else if (workspacePath) {
    candidate = path.join(workspacePath, raw.replace(/\\/g, "/"));
  } else {
    throw new RefImageError(`参考图路径是相对路径，但当前会话没有工作区：${raw}`);
  }

  candidate = path.resolve(candidate);

  // 白名单校验
  const inside = allowedRoots.some((root) => isInside(root, candidate) || root === candidate);
  if (!inside) {
    throw new RefImageError(
      `参考图路径不在允许范围内（只允许当前会话目录或工作区）：${raw}`,
    );
  }

  if (!isImageName(candidate)) {
    throw new RefImageError(`参考图不是图片文件：${path.basename(candidate)}`);
  }

  let stat;
  try {
    stat = fs.statSync(candidate);
  } catch {
    throw new RefImageError(`参考图不存在：${raw}`);
  }
  if (!stat.isFile()) throw new RefImageError(`参考图不是文件：${raw}`);
  if (stat.size > MAX_REF_BYTES) {
    throw new RefImageError(
      `参考图过大：${(stat.size / 1024 / 1024).toFixed(1)}MB，上限 ${MAX_REF_BYTES / 1024 / 1024}MB`,
    );
  }

  return candidate;
}

/**
 * 读参考图并编码为 data URL（顺带校验真实图片魔数）。
 *
 * @returns {{ dataUrl: string, mediaType: string, bytes: number, filePath: string }}
 */
function loadRefImageAsDataUrl(input, ctx = {}) {
  const filePath = resolveRefImagePath(input, ctx);
  const buffer = fs.readFileSync(filePath);
  if (!buffer.length) throw new RefImageError(`参考图为空文件：${input}`);

  const mediaType = sniffImage(buffer);
  if (!mediaType) {
    throw new RefImageError(`参考图内容不是有效图片：${path.basename(filePath)}`);
  }

  return {
    dataUrl: `data:${mediaType};base64,${buffer.toString("base64")}`,
    mediaType,
    bytes: buffer.length,
    filePath,
  };
}

module.exports = {
  RefImageError,
  MAX_REF_BYTES,
  resolveSessionsRoot,
  resolveRefImagePath,
  loadRefImageAsDataUrl,
  sniffImage,
  isInside,
};
