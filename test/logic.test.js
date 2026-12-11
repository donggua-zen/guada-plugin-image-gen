'use strict';

/**
 * 离线单测（node:test，零依赖）
 *
 *   node --test test/*.test.js
 *
 * 不联网：只验证解析、校验、缓存键、错误映射这些确定性逻辑。
 * 真实出图见 scripts/live-test.js（会消耗额度）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Plugin = require('../index');
const {
  normalizeBaseUrl,
  imagesEndpoint,
  normalizeToken,
  sniffImage,
  cacheKey,
  requestGeneration,
  ImageGenError,
} = require('../lib/image-provider');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);

/** 造一个只返回预设配置与临时目录的假 api */
function makeApi(config, dataDir) {
  return {
    getData: async () => config,
    getDataDir: () => dataDir,
  };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'imggen-test-'));
}

// ── 基础工具 ──

test('normalizeBaseUrl 去掉末尾斜杠，空值报错', () => {
  assert.equal(normalizeBaseUrl('https://a.test/v1/'), 'https://a.test/v1');
  assert.equal(normalizeBaseUrl('https://a.test/v1'), 'https://a.test/v1');
  assert.throws(() => normalizeBaseUrl(''), /未配置 API 地址/);
  assert.throws(() => normalizeBaseUrl('   '), /未配置 API 地址/);
});

test('imagesEndpoint 在 baseUrl 缺少 /v1 时自动补上', () => {
  assert.equal(
    imagesEndpoint('https://a.test/v1'),
    'https://a.test/v1/images/generations',
  );
  assert.equal(
    imagesEndpoint('https://a.test/v1/'),
    'https://a.test/v1/images/generations',
  );
  assert.equal(
    imagesEndpoint('https://a.test'),
    'https://a.test/v1/images/generations',
  );
});

test('normalizeToken 去掉误粘的 Bearer 前缀', () => {
  assert.equal(normalizeToken('sk-abc'), 'sk-abc');
  assert.equal(normalizeToken('Bearer sk-abc'), 'sk-abc');
  assert.equal(normalizeToken('  bearer   sk-abc '), 'sk-abc');
});

test('sniffImage 只认真实图片魔数', () => {
  assert.equal(sniffImage(PNG).mime, 'image/png');
  assert.equal(sniffImage(JPEG).mime, 'image/jpeg');
  assert.equal(sniffImage(WEBP).mime, 'image/webp');
  assert.equal(sniffImage(Buffer.from('<html>oops</html>')), null);
  // RIFF 但不是 WEBP（wav）不算图片
  const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]);
  assert.equal(sniffImage(wav), null);
});

test('cacheKey 同参数一致、参数不同则不同', () => {
  const base = { prompt: '猫', model: 'm', size: '1024x1024', count: 1 };
  assert.equal(cacheKey(base), cacheKey({ ...base }));
  assert.notEqual(cacheKey(base), cacheKey({ ...base, prompt: '狗' }));
  assert.notEqual(cacheKey(base), cacheKey({ ...base, size: '1024x1536' }));
  assert.notEqual(cacheKey(base), cacheKey({ ...base, model: 'm2' }));
});

// ── 配置校验（配置缺失要给出可执行指引） ──

test('未配置 API Key 时报错并指引到设置页', async () => {
  const dir = tmpDir();
  const plugin = new Plugin();
  plugin.api = makeApi({ baseUrl: 'https://a.test/v1' }, dir);

  await assert.rejects(
    () => plugin.generate({ prompt: '猫' }, {}),
    /尚未配置 API Key.*插件.*图片生成/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('未配置 baseUrl 时报错并给出示例', async () => {
  const dir = tmpDir();
  const plugin = new Plugin();
  plugin.api = makeApi({ apiKey: 'sk-x' }, dir);

  await assert.rejects(
    () => plugin.generate({ prompt: '猫' }, {}),
    /尚未配置 API 地址/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('provider 模式复用供应商凭据与地址', async () => {
  const dir = tmpDir();
  let captured = null;
  const plugin = new Plugin({
    generateImages: async (opts) => {
      captured = opts;
      return { files: [], cached: false };
    },
  });
  plugin.api = {
    getData: async () => ({
      credentialMode: 'provider',
      providerId: 'p1',
      model: 'm',
      defaultSize: '1024x1024',
    }),
    getDataDir: () => dir,
    getProviderCredentials: (id) =>
      id === 'p1'
        ? {
            id: 'p1',
            name: 'Relay',
            type: 'openai',
            protocol: 'openai',
            apiUrl: 'https://relay.test/v1/',
            apiKey: 'sk-provider',
          }
        : null,
  };

  await plugin.generate({ prompt: '猫' }, {});
  assert.equal(captured.baseUrl, 'https://relay.test/v1');
  assert.equal(captured.apiKey, 'sk-provider');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('provider 模式非 OpenAI 协议只取 origin（请求层补 /v1）', async () => {
  const dir = tmpDir();
  let captured = null;
  const plugin = new Plugin({
    generateImages: async (opts) => {
      captured = opts;
      return { files: [], cached: false };
    },
  });
  plugin.api = {
    getData: async () => ({
      credentialMode: 'provider',
      providerId: 'p2',
      model: 'm',
      defaultSize: '1024x1024',
    }),
    getDataDir: () => dir,
    getProviderCredentials: () => ({
      id: 'p2',
      name: 'Relay',
      type: 'custom',
      protocol: 'anthropic',
      apiUrl: 'https://relay.test/api/anthropic/v1',
      apiKey: 'sk-relay',
    }),
  };

  await plugin.generate({ prompt: '猫' }, {});
  assert.equal(captured.baseUrl, 'https://relay.test');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('provider 模式手填 API 地址可覆盖供应商推导', async () => {
  const dir = tmpDir();
  let captured = null;
  const plugin = new Plugin({
    generateImages: async (opts) => {
      captured = opts;
      return { files: [], cached: false };
    },
  });
  plugin.api = {
    getData: async () => ({
      credentialMode: 'provider',
      providerId: 'p1',
      providerBaseUrl: 'https://override.test/openai/v1',
      model: 'm',
      defaultSize: '1024x1024',
    }),
    getDataDir: () => dir,
    getProviderCredentials: () => ({
      id: 'p1',
      name: 'Relay',
      type: 'openai',
      protocol: 'openai',
      apiUrl: 'https://relay.test/v1',
      apiKey: 'sk-provider',
    }),
  };

  await plugin.generate({ prompt: '猫' }, {});
  assert.equal(captured.baseUrl, 'https://override.test/openai/v1');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('provider 模式供应商不可用时报错并给出指引', async () => {
  const dir = tmpDir();
  const plugin = new Plugin();
  plugin.api = {
    getData: async () => ({
      credentialMode: 'provider',
      providerId: 'missing',
      model: 'm',
    }),
    getDataDir: () => dir,
    getProviderCredentials: () => null,
  };

  await assert.rejects(
    () => plugin.generate({ prompt: '猫' }, {}),
    /所选供应商不可用.*手动 Key/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('空 prompt 被拒绝', async () => {
  const dir = tmpDir();
  const plugin = new Plugin();
  plugin.api = makeApi({ baseUrl: 'https://a.test/v1', apiKey: 'sk-x' }, dir);

  await assert.rejects(() => plugin.generate({ prompt: '   ' }, {}), /prompt 不能为空/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('尺寸格式非法时上游调用前就被拦下', async () => {
  const dir = tmpDir();
  const plugin = new Plugin();
  plugin.api = makeApi(
    { baseUrl: 'https://a.test/v1', apiKey: 'sk-x', model: 'm', defaultSize: 'huge' },
    dir,
  );

  await assert.rejects(() => plugin.generate({ prompt: '猫' }, {}), /尺寸格式不对/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 结果映射 ──

test('生成结果映射为 imageRefs（local + 真实 mime）', async () => {
  const dir = tmpDir();
  const filePath = path.join(dir, 'a.png');
  fs.writeFileSync(filePath, PNG);

  const plugin = new Plugin({
    generateImages: async () => ({
      files: [{ path: filePath, bytes: PNG.length, name: 'a.png', mediaType: 'image/png' }],
      cached: false,
    }),
  });
  plugin.api = makeApi(
    { baseUrl: 'https://a.test/v1', apiKey: 'sk-x', model: 'm', defaultSize: '1024x1024' },
    dir,
  );

  const res = await plugin.generate({ prompt: '猫' }, { session: {} });

  assert.equal(res.imageRefs.length, 1);
  assert.deepEqual(res.imageRefs[0], {
    url: filePath,
    refType: 'local',
    media_type: 'image/png',
    bytes: PNG.length,
    name: 'a.png',
  });
  assert.match(res.content, /已生成 1 张图片/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('缓存命中时文案说明未重复计费', async () => {
  const dir = tmpDir();
  const filePath = path.join(dir, 'a.png');
  fs.writeFileSync(filePath, PNG);

  const plugin = new Plugin({
    generateImages: async () => ({
      files: [{ path: filePath, bytes: PNG.length, name: 'a.png', mediaType: 'image/png' }],
      cached: true,
    }),
  });
  plugin.api = makeApi({ baseUrl: 'https://a.test/v1', apiKey: 'sk-x', model: 'm' }, dir);

  const res = await plugin.generate({ prompt: '猫' }, {});
  assert.match(res.content, /未重复计费/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('部分图片失败时如实报告，成功的仍然返回', async () => {
  const dir = tmpDir();
  const ok = path.join(dir, 'ok.png');
  fs.writeFileSync(ok, PNG);

  const plugin = new Plugin({
    generateImages: async () => ({
      files: [{ path: ok, bytes: PNG.length, name: 'ok.png', mediaType: 'image/png' }],
      cached: false,
      partialFailures: ['第 2 张：HTTP 403'],
    }),
  });
  plugin.api = makeApi({ baseUrl: 'https://a.test/v1', apiKey: 'sk-x', model: 'm' }, dir);

  const res = await plugin.generate({ prompt: '猫', count: 2 }, {});
  assert.equal(res.imageRefs.length, 1);
  assert.match(res.content, /有 1 张未成功.*HTTP 403/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('上游改写提示词时一并告知', async () => {
  const dir = tmpDir();
  const f = path.join(dir, 'a.png');
  fs.writeFileSync(f, PNG);

  const plugin = new Plugin({
    generateImages: async () => ({
      files: [{ path: f, bytes: PNG.length, name: 'a.png', mediaType: 'image/png' }],
      cached: false,
      revisedPrompt: '一只更具体的橘猫',
    }),
  });
  plugin.api = makeApi({ baseUrl: 'https://a.test/v1', apiKey: 'sk-x', model: 'm' }, dir);

  const res = await plugin.generate({ prompt: '猫' }, {});
  assert.match(res.content, /上游改写后的提示词：一只更具体的橘猫/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 工作区保存 ──

test('saveToWorkspace 开启时复制到工作区 generated/', async () => {
  const dir = tmpDir();
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const src = path.join(dir, 'a.png');
  fs.writeFileSync(src, PNG);

  const plugin = new Plugin({
    generateImages: async () => ({
      files: [{ path: src, bytes: PNG.length, name: 'a.png', mediaType: 'image/png' }],
      cached: false,
    }),
  });
  plugin.api = makeApi(
    { baseUrl: 'https://a.test/v1', apiKey: 'sk-x', model: 'm', saveToWorkspace: true },
    dir,
  );

  const res = await plugin.generate({ prompt: '猫' }, { session: { workspacePath: workspace } });

  assert.ok(fs.existsSync(path.join(workspace, 'generated', 'a.png')));
  // 展示说明随结果返回（不再用常驻系统提示词段）
  assert.match(res.content, /Markdown 图片语法/);
  assert.match(res.content, /!\[猫\]\(generated\/a\.png\)/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('工作区已存在同名文件时不覆盖，自动加序号', async () => {
  const dir = tmpDir();
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(path.join(workspace, 'generated'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'generated', 'a.png'), Buffer.from('old'));
  const src = path.join(dir, 'a.png');
  fs.writeFileSync(src, PNG);

  const plugin = new Plugin({
    generateImages: async () => ({
      files: [{ path: src, bytes: PNG.length, name: 'a.png', mediaType: 'image/png' }],
      cached: false,
    }),
  });
  plugin.api = makeApi(
    { baseUrl: 'https://a.test/v1', apiKey: 'sk-x', model: 'm', saveToWorkspace: true },
    dir,
  );

  const res = await plugin.generate({ prompt: '猫' }, { session: { workspacePath: workspace } });

  assert.ok(fs.existsSync(path.join(workspace, 'generated', 'a-1.png')));
  // 原文件未被覆盖
  assert.equal(fs.readFileSync(path.join(workspace, 'generated', 'a.png'), 'utf8'), 'old');
  assert.match(res.content, /generated\/a-1\.png/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('saveToWorkspace 开启但会话无工作区时给出提示', async () => {
  const dir = tmpDir();
  const f = path.join(dir, 'a.png');
  fs.writeFileSync(f, PNG);

  const plugin = new Plugin({
    generateImages: async () => ({
      files: [{ path: f, bytes: PNG.length, name: 'a.png', mediaType: 'image/png' }],
      cached: false,
    }),
  });
  plugin.api = makeApi(
    { baseUrl: 'https://a.test/v1', apiKey: 'sk-x', model: 'm', saveToWorkspace: true },
    dir,
  );

  const res = await plugin.generate({ prompt: '猫' }, { session: {} });
  assert.match(res.content, /没有工作区/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 注册契约 ──

test('注册工具；不注册常驻提示词段（展示说明随结果返回）', async () => {
  const plugin = new Plugin();
  let tool = null;
  let promptCount = 0;
  const api = {
    getDataDir: () => tmpDir(),
    registerTool: (d) => (tool = d),
    registerPrompt: () => (promptCount += 1),
    getData: async () => ({}),
  };

  await plugin.onLoad(api);

  assert.equal(tool.name, 'image_generate');
  assert.equal(tool.readOnly, false, '会写盘并计费，不能声明只读');
  assert.equal(promptCount, 0, '不应注册常驻系统提示词段（避免每轮占用上下文）');
  assert.deepEqual(Object.keys(tool.inputSchema.shape).sort(), [
    'count',
    'prompt',
    'reference_image',
    'size',
  ]);

  const parsed = tool.inputSchema.safeParse({});
  assert.equal(parsed.success, false, 'prompt 必填');
  assert.equal(tool.inputSchema.safeParse({ prompt: '猫' }).success, true);
  assert.equal(
    tool.inputSchema.safeParse({ prompt: '猫', reference_image: 'a.png' }).success,
    true,
  );
  assert.equal(tool.inputSchema.safeParse({ prompt: '猫', count: 99 }).success, false);

  // 用法与计费提醒写在工具描述里（模型选工具时就能看到）
  assert.match(tool.description, /billed/);
  assert.match(tool.description, /reference_image/);
});

// ── 上游响应形态 ──

test('响应形态：url 优先、b64 兜底、两者皆空报错且带 task_id', async () => {
  // 直接替换 image-provider 内部持有的 http 模块方法（它用 require 整体持有，
  // 因此替换模块属性即可生效，不会触发真实网络）
  const httpMod = require('../lib/http');
  const originalPost = httpMod.postPublicJson;

  const b64Png = PNG.toString('base64');
  const call = () =>
    requestGeneration({
      baseUrl: 'https://a.test/v1',
      apiKey: 'sk-x',
      model: 'm',
      prompt: '猫',
    });

  try {
    // 1) 只回 url（Agnes 的实际形态）
    httpMod.postPublicJson = async () => ({
      statusCode: 200,
      headers: {},
      body: Buffer.from(
        JSON.stringify({ data: [{ url: 'https://cdn.test/a.png', b64_json: '' }], task_id: 't1' }),
      ),
    });
    let out = await call();
    assert.deepEqual(out.urls, ['https://cdn.test/a.png']);
    assert.equal(out.b64.length, 0);
    assert.equal(out.taskId, 't1');

    // 2) 只回 b64（部分网关）
    httpMod.postPublicJson = async () => ({
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ data: [{ b64_json: b64Png }] })),
    });
    out = await call();
    assert.equal(out.urls.length, 0);
    assert.equal(out.b64.length, 1);

    // 3) 两者皆空 → 明确报错并带 task_id
    httpMod.postPublicJson = async () => ({
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify({ data: [{ url: '', b64_json: '' }], task_id: 't9' })),
    });
    await assert.rejects(call, (err) => {
      assert.equal(err.name, 'ImageGenError');
      assert.match(err.message, /空结果/);
      assert.equal(err.detail.taskId, 't9');
      return true;
    });

    // 4) HTTP 4xx 透传上游错误信息
    httpMod.postPublicJson = async () => ({
      statusCode: 401,
      headers: {},
      body: Buffer.from(JSON.stringify({ error: { message: '无效的令牌' } })),
    });
    await assert.rejects(call, /HTTP 401.*无效的令牌/);

    // 5) 返回非 JSON（网关鉴权失败常回 HTML）
    httpMod.postPublicJson = async () => ({
      statusCode: 502,
      headers: {},
      body: Buffer.from('<html>Bad Gateway</html>'),
    });
    await assert.rejects(call, /返回非 JSON/);
  } finally {
    httpMod.postPublicJson = originalPost;
  }
});

test('401 时提示国内站/国际站是两套 Key，并给出可切换的域名', async () => {
  const httpMod = require('../lib/http');
  const originalPost = httpMod.postPublicJson;
  const unauthorized = {
    statusCode: 401,
    headers: {},
    body: Buffer.from(JSON.stringify({ error: { message: '无效的令牌' } })),
  };
  httpMod.postPublicJson = async () => unauthorized;

  try {
    // 用国内站 → 应建议切到国际站
    await assert.rejects(
      () =>
        requestGeneration({
          baseUrl: 'https://api.agnes-ai.cn/v1',
          apiKey: 'bad',
          model: 'm',
          prompt: '猫',
        }),
      (err) => {
        assert.match(err.message, /鉴权失败.*无效的令牌/);
        assert.match(err.message, /两套独立 Key/);
        assert.match(err.message, /apihub\.agnes-ai\.com/);
        return true;
      },
    );

    // 用国际站 → 应建议切到国内站
    await assert.rejects(
      () =>
        requestGeneration({
          baseUrl: 'https://apihub.agnes-ai.com/v1',
          apiKey: 'bad',
          model: 'm',
          prompt: '猫',
        }),
      /api\.agnes-ai\.cn/,
    );

    // 非 Agnes 域名 → 只给通用提示，不误导
    await assert.rejects(
      () =>
        requestGeneration({
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'bad',
          model: 'm',
          prompt: '猫',
        }),
      (err) => {
        assert.match(err.message, /检查 API Key/);
        assert.doesNotMatch(err.message, /agnes-ai/);
        return true;
      },
    );
  } finally {
    httpMod.postPublicJson = originalPost;
  }
});
