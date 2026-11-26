"use strict";

const fs = require("fs");
const path = require("path");
const { z } = require("zod");
const {
  ImageGenError,
  generateImages,
  KNOWN_MODELS,
} = require("./lib/image-provider");
const { loadRefImageAsDataUrl, RefImageError } = require("./lib/ref-image");

const PLUGIN_ID = "image-gen";
const MAX_COUNT = 4;
const MIN_TIMEOUT_SEC = 30;
const MAX_TIMEOUT_SEC = 300;

/**
 * 图片生成插件。
 *
 * 配置存在宿主 settings 的 `plugin:image-gen` 分组（由 manifest.configSchema 生成表单）。
 * 调用链：读配置 → 校验 → 生成（带缓存）→ 落插件数据目录 → 返回 imageRefs。
 */
class ImageGenPlugin {
  constructor(deps = {}) {
    /** 仅供本地测试注入 */
    this._generateImages = deps.generateImages || generateImages;
    this.manifest = {
      id: PLUGIN_ID,
      name: "图片生成",
      version: "0.1.0",
      description: "用 OpenAI 兼容接口生成图片（开箱支持 Agnes Image，可换其它端点）",
      author: "donggua-zen",
      category: "user",
      main: "index.js",
      apiVersion: 4,
      icon: "assets/icon.svg",
      permissions: ["net", "fs"],
    };
  }

  async onLoad(api) {
    this.api = api;

    api.registerTool({
      name: "image_generate",
      description:
        "Generate or edit images with the configured image model " +
        "(OpenAI-compatible /images/generations; Agnes Image by default). " +
        "Text-to-image by default; pass `reference_image` with a file path to do image-to-image " +
        "(keep the subject/composition and restyle it). " +
        "Returns the images as attachments for this conversation. " +
        "Requires an API key configured in the plugin settings — if it reports a missing key, " +
        "tell the user to open 设置 → 插件 → 图片生成 and fill in baseUrl/apiKey/model. " +
        "Generation takes ~10-20s per image; do not retry blindly on failure because each attempt is billed.",
      inputSchema: z.object({
        prompt: z
          .string()
          .trim()
          .min(1)
          .max(2000)
          .describe("What to draw. Be specific about subject, style, composition, lighting. When editing a reference image, describe the intended change."),
        reference_image: z
          .string()
          .optional()
          .describe(
            "Optional path to a reference image for image-to-image. Accepts an absolute path, " +
              "a 'sessions/<id>/images/...' reference, or a path relative to the session workspace. " +
              "Only files inside the current session directory or workspace are allowed. " +
              "Omit for plain text-to-image.",
          ),
        size: z
          .string()
          .optional()
          .describe("Image size as WIDTHxHEIGHT, e.g. '1024x1024' or '1024x1536'. Omit to use the configured default."),
        count: z
          .number()
          .int()
          .min(1)
          .max(MAX_COUNT)
          .optional()
          .describe(`How many images (1-${MAX_COUNT}). Default 1. Each image is billed separately.`),
        model: z
          .string()
          .optional()
          .describe(
            `Override the configured model. Known: ${KNOWN_MODELS.join(", ")}. ` +
              "Omit to use the plugin default.",
          ),
      }),
      execute: async (args, ctx, signal) => this.generate(args, ctx, signal),
      display: {
        text: { executing: "正在生成图片", completed: "图片生成完成" },
        aggregate: { executing: "正在生成图片", completed: "图片生成完成" },
        argsKey: "prompt",
        icon: "vision",
      },
      // 会写盘（生成结果）并产生外部费用，不属于只读操作
      readOnly: false,
    });

    api.registerPrompt({
      frequency: "REGULAR",
      description: "图片生成工具使用说明",
      content: [
        "## 图片生成",
        "- 用户要「画图 / 生成一张图 / 做张配图」时用 `image_generate`，提示词写具体（主体、风格、构图、光线）。",
        "- **改图 / 换风格 / 基于已有图再创作**时传 `reference_image`（文件路径）做图生图：",
        "  路径可以是会话图片路径、`sessions/<id>/images/...` 引用，或相对工作区的路径；",
        "  此时 prompt 应描述**要改成什么样**，而不是从头描述整幅画面。",
        "- 参考图只能读当前会话目录或工作区内的文件，其它路径会被拒绝。",
        "- 每次调用按张计费：`count` 保持 1，除非用户明确要多张或要挑选。",
        "- 单张约 10~20 秒。失败时不要自动重试（会重复计费），如实告诉用户错误信息。",
        "- 生成结果会作为附件出现在会话里；用户要文件时再说明保存路径。",
        "- 若提示未配置 Key，引导用户去 设置 → 插件 → 图片生成 填写 API 地址与 Key。",
      ].join("\n"),
    });
  }

  /** 读取配置（带默认值） */
  async readConfig() {
    const raw = (await this.api.getData()) || {};
    const timeoutSec = clampInt(raw.timeoutSec, 120, MIN_TIMEOUT_SEC, MAX_TIMEOUT_SEC);
    return {
      baseUrl: String(raw.baseUrl || "").trim(),
      apiKey: String(raw.apiKey || "").trim(),
      model: String(raw.model || KNOWN_MODELS[0]).trim(),
      defaultSize: String(raw.defaultSize || "1024x1024").trim(),
      timeoutSec,
      saveToWorkspace: raw.saveToWorkspace === true,
    };
  }

  async generate(args, ctx, signal) {
    const cfg = await this.readConfig();

    // 配置缺失时给出可执行的指引，而不是让用户对着 401 猜
    if (!cfg.apiKey) {
      throw new Error(
        "图片生成尚未配置 API Key。请到 设置 → 插件 → 图片生成 填写 API 地址、API Key 与模型名。",
      );
    }
    if (!cfg.baseUrl) {
      throw new Error(
        "图片生成尚未配置 API 地址。请到 设置 → 插件 → 图片生成 填写，例如 https://api.agnes-ai.cn/v1",
      );
    }

    const prompt = String(args.prompt || "").trim();
    if (!prompt) throw new Error("prompt 不能为空");

    const model = String(args.model || cfg.model).trim();
    const size = String(args.size || cfg.defaultSize).trim();
    const count = clampInt(args.count, 1, 1, MAX_COUNT);

    // 图生图：解析参考图（路径 → data URL），白名单只允许会话目录/工作区
    let imageDataUrl;
    let refInfo = null;
    const refInput = String(args.reference_image || "").trim();
    if (refInput) {
      try {
        const ref = loadRefImageAsDataUrl(refInput, {
          workspacePath: ctx?.session?.workspacePath,
          sessionId: ctx?.session?.sessionId,
        });
        imageDataUrl = ref.dataUrl;
        refInfo = { bytes: ref.bytes, mediaType: ref.mediaType };
      } catch (error) {
        if (error instanceof RefImageError) {
          // 路径/格式问题属于用户可修正的输入错误，直接给出可执行提示
          throw new Error(`参考图不可用：${error.message}`);
        }
        throw error;
      }
    }

    const dataDir = this.api.getDataDir();
    const result = await this._generateImages({
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      model,
      prompt,
      size,
      count,
      imageDataUrl,
      timeoutMs: cfg.timeoutSec * 1000,
      dataDir,
      signal,
    });

    const imageRefs = result.files.map((file) => ({
      url: file.path,
      refType: "local",
      media_type: file.mediaType,
      bytes: file.bytes,
      name: file.name,
    }));

    const lines = [
      result.cached
        ? `复用同一提示词已生成的图片（未重复计费）：${result.files.length} 张`
        : `已生成 ${result.files.length} 张图片（${model}${size ? `，${size}` : ""}${
            refInfo ? "，基于参考图" : ""
          }）`,
    ];
    if (refInfo) {
      lines.push(
        `参考图：${(refInfo.bytes / 1024).toFixed(0)}KB ${refInfo.mediaType}`,
      );
    }
    if (result.revisedPrompt) {
      lines.push(`上游改写后的提示词：${result.revisedPrompt}`);
    }
    if (result.partialFailures?.length) {
      lines.push(`有 ${result.partialFailures.length} 张未成功：${result.partialFailures.join("；")}`);
    }

    // 可选：另存到会话工作区，方便用户直接取文件
    if (cfg.saveToWorkspace) {
      const workspacePath = ctx?.session?.workspacePath;
      if (workspacePath) {
        try {
          const saved = await this.copyToWorkspace(result.files, workspacePath);
          if (saved.length) {
            lines.push(`已复制到工作区：${saved.map((s) => s.rel).join("、")}`);
          }
        } catch (error) {
          lines.push(`复制到工作区失败：${error.message}`);
        }
      } else {
        lines.push("当前会话没有工作区，未复制文件。");
      }
    }

    return { content: lines.join("\n"), imageRefs };
  }

  /** 复制到工作区 generated/ 下；同名不覆盖，加序号 */
  async copyToWorkspace(files, workspacePath) {
    const dir = path.join(workspacePath, "generated");
    await fs.promises.mkdir(dir, { recursive: true });
    const saved = [];
    for (const file of files) {
      let name = file.name;
      let target = path.join(dir, name);
      let index = 1;
      while (fs.existsSync(target)) {
        const ext = path.extname(name);
        const base = path.basename(name, ext);
        target = path.join(dir, `${base}-${index}${ext}`);
        index += 1;
      }
      await fs.promises.copyFile(file.path, target);
      saved.push({ rel: path.relative(workspacePath, target).replace(/\\/g, "/") });
    }
    return saved;
  }
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

module.exports = ImageGenPlugin;
module.exports.default = ImageGenPlugin;
module.exports.ImageGenError = ImageGenError;
