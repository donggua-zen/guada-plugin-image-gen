# 图片生成（Image Generation）插件

给对话加一个「画图」工具：用 **OpenAI 兼容** 的 `/images/generations` 接口生成图片，
结果直接作为附件出现在会话里。

**开箱支持 Agnes Image**（免费额度友好），也可换成 OpenAI 官方、任何 OpenAI 兼容中转站。

## 能力

| 项 | 说明 |
| --- | --- |
| 工具名 | `image_generate` |
| 类型 | **可写**（会落盘、产生外部费用，计划模式下不可用） |
| 网络 | 支持公网与**内网/本机**地址（可连局域网自建生图服务） |
| 缓存 | 同 `prompt+model+size+count` 命中缓存，**不重复计费** |
| 落盘 | 插件数据目录 `generated/`；可选另存到会话工作区 `generated/` |

## 配置（关键）

首次使用需要到 **设置 → 插件 → 图片生成** 填写：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| API 地址 | ✅ | 默认 `https://api.agnes-ai.cn/v1`（国内站，延迟低） |
| API Key | ✅ | 只存本机插件数据目录，不进日志 |
| 生图模型 | ✅ | **手写**模型名，默认 `agnes-image-2.5-flash` |
| 默认尺寸 | — | `1024x1024` / `1024x1536` / `1536x1024` |
| 超时（秒） | — | 默认 120；实测单张约 12~20 秒 |
| 同时保存到工作区 | — | 开启后另存一份到会话工作区 |

### 关于模型名为什么是手写

宿主的插件配置表单目前只支持固定类型的控件（`text` / `password` / `number` /
`select` / `textarea` / `boolean`），**没有「可输入的下拉框」**，SchemaForm 里的
`GdSelect` 也未开 `filterable`/`allow-create`；配置弹窗是通用组件，插件无法插入
「从上游拉取模型列表」的按钮。

所以这里用手写输入（带默认值，改起来只需替换文本）。将来自定义控件能力落地后，
可以升级成「下拉可搜索 + 手写二合一 + 一键从上游获取」。

常用模型名（可直接填，三个都支持文生图与图生图）：

```text
agnes-image-2.5-flash    细节更强（默认）
agnes-image-2.1-flash
agnes-image-2.0-flash
```

### 可以连局域网/本机服务

API 地址支持内网与回环地址，例如：

```text
http://192.168.3.245:8080/v1      局域网自建推理服务
http://127.0.0.1:11434/v1         本机服务
```

**这里刻意不做 SSRF 限制**，与「百度图片搜索」插件不同：

| 插件 | URL 来源 | 可信度 | 处理 |
| --- | --- | --- | --- |
| 图片搜索 | 第三方搜索结果的图片直链 | 不可信 | 必须防 SSRF（拒绝内网/回环） |
| 图片生成 | **用户在插件设置里自己填的** | 可信 | 不拦内网，否则连不了本地服务 |

仍然校验协议（只允许 `http`/`https`），并保留「DNS 解析结果固定到本次连接」的做法，
避免解析与连接之间被换成别的地址。

### Agnes 的两个坑（实测）

1. **国内站/国际站是两套独立 Key**：
   - 国内站 `https://api.agnes-ai.cn/v1`：延迟约 **160ms**（默认）
   - 国际站 `https://apihub.agnes-ai.com/v1`：延迟约 **1100ms**
   
   两个域名的 Key **不通用**，混用会返回 `401 无效的令牌`。插件在 401 时会直接提示
   "换成另一个域名试试"。
2. **返回的是 URL 不是 base64**：`data[0].url` 有值、`b64_json` 是空串。插件据此"先拿 URL
   再下载"，不会因为 base64 为空而失败。

可用模型（`GET /v1/models` 实测）：

```
agnes-image-2.5-flash   ← 默认，细节更强
agnes-image-2.1-flash   ← 支持参考图/多图合成
agnes-image-2.0-flash
```

### 换用其它端点

`baseUrl` 可填任意 OpenAI 兼容地址，例如：

```text
https://api.openai.com/v1        (gpt-image-1)
https://其它中转站/v1
```

此时把「生图模型」用工具参数临时指定即可（下拉里没有的模型名也能用）。

## 使用

```
帮我画一只橘猫坐在窗台上，阳光洒进来，写实摄影风格
```

```
生成一张赛博朋克风格的城市夜景，横版
```

模型会自动调用 `image_generate`。要指定数量：

```
生成 3 张不同风格的图标草稿，我来挑
```

## 参数

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | 必填 | 画面描述，1–2000 字符 |
| `reference_image` | string | — | 参考图路径，传了就做**图生图** |
| `size` | string | 配置值 | `宽x高`，如 `1024x1024` |
| `count` | int | 1 | 1–4，**每张单独计费** |
| `model` | string | 配置值 | 临时换模型 |

## 图生图（参考图）

传 `reference_image` 即可基于已有图片改造（换风格、调色调、保持构图再创作）。

**路径写法**（与内置 `image_view` 一致）：

```text
img/ref.png                       相对会话工作区
sessions/<id>/images/20261126/x.png   会话图片的自包含引用
D:/work/asset.png                 绝对路径（须在工作区内）
```

**白名单**：只允许读**当前会话目录**或**会话工作区**之内的文件，其它一律拒绝
（插件与宿主同进程、无沙箱，这是唯一防线）。同时校验：扩展名是图片、真实内容
的魔数也是图片、非空、不超过 10MB。

**实测确认的上游行为**（Agnes）：

| 项 | 结果 |
| --- | --- |
| 字段名 | `image`（放在 `/images/generations` 的 JSON body 里） |
| 接受格式 | **data URL**（`data:image/png;base64,...`），无需先传公网 |
| 识别标志 | 响应 URL 从 `/images/t2i/` 变为 `/images/i2i/`（走图生图队列） |
| 实际生效 | 同 prompt 下平均色差异显著（不带参考 rgb(96,10,4) → 带参考 rgb(214,38,9)） |
| 耗时 | 约 13~14 秒 |

`/images/edits`（multipart）和 `image_base64` 字段都**不可用**，前者返回 503、
后者明确报 `image_base64 is not supported by text image queue`。

**缓存**：键包含参考图的**内容哈希**，所以换图必然重算；同一张图换个路径仍命中缓存。

## 计费与重试

- **不自动重试**：生图按张计费，失败重试会重复扣费。插件如实抛出上游错误。
- **缓存**：同一 `prompt+model+size+count` 再次调用直接复用，文案会提示"未重复计费"。
- 想重新生成同提示词的图，改一下 prompt（哪怕加个标点）即可。

## 返回形态

```js
{
  content: "已生成 1 张图片（agnes-image-2.5-flash，1024x1024）",
  imageRefs: [{ url: "/abs/path/xxx.png", refType: "local", media_type: "image/png", bytes, name }]
}
```

宿主会把 `imageRefs` 物化进会话图片目录并转码，插件不做 base64 内联。

## 开发

```bash
npm run check     # 语法检查
npm test          # 17 项离线单测（不联网、不消耗额度）
npm run live      # 真实文生图（会消耗额度）
npm run live:i2i  # 真实图生图（会消耗额度）
```

`scripts/live-test.js` 从 `~/.guada-dev/providers/*.yaml` 读取已配置的 Key，
不回显、不落盘。

## 已知限制

- 图生图只支持**单张**参考图（多图合成未测通，`2.1-flash` 描述里提到但接口形态未确认）。
- 不读取「模型」页已配置的 provider，需要在插件设置里单独填一次 Key
  （复用需宿主新增 `getProviderCredentials`，见 v2 计划）。
- 尺寸以 `宽x高` 字符串透传，具体档位由上游决定；上游报错时原样返回。
- 免费额度与政策由上游决定，插件不做承诺。
- 图生图已实测：`2.5-flash` / `2.1-flash` / `2.0-flash` 三个模型均走 i2i 队列。

## 后续可加

- 多图合成（多张参考图）
- 复用「模型」页已配 provider，免二次填 Key
- 结果卡片渲染（在会话里直接显示图片网格）
- DashScope 通义万相 / Gemini Imagen 适配
