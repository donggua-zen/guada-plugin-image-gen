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
        "Generation takes ~10-20s per image; do not retry blindly on failure because each attempt is billed. " +
        "Each image is billed separately, so keep count=1 unless the user explicitly wants several.",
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

    // 刻意不注册系统提示词段（registerPrompt）：
    // 那是每轮都注入的常驻内容，只为讲清"怎么用 / 怎么展示"不值得占用上下文。
    // 这些说明改为随工具结果返回（见 generate() 末尾）。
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

    // 存到工作区：既是"给用户取文件"，也是 Markdown 能渲染的前提
    // （插件数据目录不在前端可服务的路径范围内）。
    const workspacePath = ctx?.session?.workspacePath;
    let saved = [];
    if (cfg.saveToWorkspace && workspacePath) {
      try {
        saved = await this.copyToWorkspace(result.files, workspacePath);
      } catch (error) {
        lines.push(`保存到工作区失败：${error.message}`);
      }
    }

    // 展示说明随结果返回，而不是写进常驻系统提示词：只在真正生成后才需要，
    // 平时不占用每轮上下文。
    if (saved.length) {
      lines.push("", "---", "**回复用户时，请用 Markdown 图片语法把这些图展示出来**，一行一张：");
      for (const item of saved) {
        lines.push(`![${this.altText(args.prompt)}](${item.rel})`);
      }
      lines.push(
        "（上面已给出可直接复用的引用格式，把 alt 换成简短的画面描述即可；" +
          "不要只贴文件路径让用户自己去找。）",
      );
    } else if (!cfg.saveToWorkspace) {
      lines.push(
        "",
        "---",
        "注意：未开启「保存到工作区」，图片没有可展示的路径。若用户要看图，",
        "请引导其到 设置 → 插件 → 图片生成 打开该项。",
      );
    } else {
      lines.push("", "---", "当前会话没有工作区，图片未能生成可展示的文件路径。");
    }

    // imageRefs 照常返回：它是宿主把图片挂到本轮工具结果上的载体（供模型查看与前端渲染）。
    // 这里省掉的是"常驻系统提示词段"，不是 imageRefs。
    return { content: lines.join("\n"), imageRefs };
  }

  /** 从 prompt 抽一句短的 alt 文案（Markdown 图片的说明文字） */
  altText(prompt) {
    const text = String(prompt || "").replace(/\s+/g, " ").trim();
    if (!text) return "生成的图片";
    return text.length > 30 ? `${text.slice(0, 30)}…` : text;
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
