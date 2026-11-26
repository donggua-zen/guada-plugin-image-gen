'use strict';

/**
 * 真实联调：用实际 Agnes Key 跑一次生图，验证整条链路。
 * Key 从 dev 的 provider yaml 读取，不落盘、不回显。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Plugin = require('D:/AI/guada_plugins/guada-plugin-image-gen/index.js');

const PROVIDER = path.join(
  process.env.USERPROFILE || process.env.HOME,
  '.guada-dev/providers/cmqstbf8t0008f8kz63r54ya1.yaml',
);

function readKey() {
  const text = fs.readFileSync(PROVIDER, 'utf8');
  const m = text.match(/^\s*apiKey:\s*(.+)$/m);
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
}

(async () => {
  const apiKey = readKey();
  if (!apiKey) {
    console.error('未能从 provider 配置读到 Key');
    process.exit(1);
  }
  console.log('Key 已读取（长度 %d），开始生成…', apiKey.length);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imggen-'));
  const plugin = new Plugin();

  const config = {
    baseUrl: 'https://apihub.agnes-ai.com/v1',
    apiKey,
    model: 'agnes-image-2.5-flash',
    defaultSize: '1024x1024',
    timeoutSec: 120,
    saveToWorkspace: false,
  };

  // 用假 api 注入配置
  plugin.api = {
    getData: async () => config,
    getDataDir: () => dataDir,
  };

  const started = Date.now();
  try {
    const res = await plugin.generate(
      { prompt: '一只橘猫坐在窗台上，阳光洒进来，写实摄影风格', count: 1 },
      { session: { workspacePath: null } },
      undefined,
    );
    const elapsed = Date.now() - started;
    console.log(`\n耗时 ${(elapsed / 1000).toFixed(1)}s`);
    console.log('content:', res.content);
    console.log('imageRefs:', (res.imageRefs || []).length);
    for (const ref of res.imageRefs || []) {
      const exists = fs.existsSync(ref.url);
      const size = exists ? fs.statSync(ref.url).size : 0;
      console.log(`  ${ref.media_type} ${(size / 1024).toFixed(0)}KB exists=${exists} ${path.basename(ref.url)}`);
      // 校验是不是真图片
      const head = fs.readFileSync(ref.url).subarray(0, 8);
      console.log(`  魔数: ${head.toString('hex')}`);
    }
  } catch (e) {
    console.log('失败:', e.message);
    if (e.detail) console.log('detail:', JSON.stringify(e.detail));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
})();
