'use strict';

/**
 * 真实图生图联调：从参考图路径出发，走完整插件链路。
 * Key 从 dev provider yaml 读取，不回显。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('D:/AI/ai_chat/backend-ts/node_modules/sharp');
const Plugin = require('D:/AI/guada_plugins/guada-plugin-image-gen/index.js');

const PROVIDER = path.join(
  process.env.USERPROFILE || process.env.HOME,
  '.guada-dev/providers/cmqstbf8t0008f8kz63r54ya1.yaml',
);

const readKey = () =>
  fs.readFileSync(PROVIDER, 'utf8').match(/^\s*apiKey:\s*(.+)$/m)[1].trim().replace(/^["']|["']$/g, '');

/** 参考图：蓝底黄圆的 512px 方图 */
async function makeRef(file) {
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">
       <rect width="512" height="512" fill="#2E86FF"/>
       <circle cx="256" cy="256" r="120" fill="#FFD93D"/>
     </svg>`,
  );
  fs.writeFileSync(file, await sharp(svg).png().toBuffer());
}

async function avgColor(file) {
  const { data, info } = await sharp(file)
    .resize(32, 32, { fit: 'inside' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  let r = 0, g = 0, b = 0;
  const px = info.width * info.height;
  for (let i = 0; i < data.length; i += info.channels) {
    r += data[i]; g += data[i + 1]; b += data[i + 2];
  }
  return { r: Math.round(r / px), g: Math.round(g / px), b: Math.round(b / px) };
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'i2i-live-'));
  const workspace = path.join(root, 'ws');
  fs.mkdirSync(path.join(workspace, 'img'), { recursive: true });

  const refFile = path.join(workspace, 'img', 'ref.png');
  await makeRef(refFile);
  const refColor = await avgColor(refFile);
  console.log(`参考图 rgb(${refColor.r},${refColor.g},${refColor.b})`);

  const plugin = new Plugin();
  plugin.api = {
    getData: async () => ({
      baseUrl: 'https://apihub.agnes-ai.com/v1',
      apiKey: readKey(),
      model: 'agnes-image-2.1-flash',
      defaultSize: '1024x1024',
      timeoutSec: 180,
      saveToWorkspace: false,
    }),
    getDataDir: () => path.join(root, 'data'),
  };
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });

  const ctx = { session: { workspacePath: workspace, sessionId: 'sess-live' } };

  // 1) 图生图：传参考图
  console.log('\n=== 图生图（带 reference_image）');
  let t = Date.now();
  const r1 = await plugin.generate(
    { prompt: '保持构图，把整体色调改为红色', reference_image: 'img/ref.png', count: 1 },
    ctx,
  );
  console.log(`  耗时 ${((Date.now() - t) / 1000).toFixed(1)}s`);
  console.log('  ', r1.content.split('\n')[0]);
  console.log('  ', r1.content.split('\n')[1] || '');

  if (r1.imageRefs?.[0]) {
    const c = await avgColor(r1.imageRefs[0].url);
    console.log(`  输出 rgb(${c.r},${c.g},${c.b}) 偏红=${c.r > c.g && c.r > c.b}`);
  }

  // 2) 缓存：同图同 prompt 再调一次
  console.log('\n=== 再次调用（应命中缓存）');
  t = Date.now();
  const r2 = await plugin.generate(
    { prompt: '保持构图，把整体色调改为红色', reference_image: 'img/ref.png', count: 1 },
    ctx,
  );
  console.log(`  ${Date.now() - t}ms | ${r2.content.split('\n')[0]}`);

  // 3) 换参考图 → 缓存应失效
  console.log('\n=== 换参考图（缓存键应不同）');
  const ref2 = path.join(workspace, 'img', 'ref2.png');
  const svg2 = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">
       <rect width="512" height="512" fill="#33AA55"/>
       <circle cx="256" cy="256" r="120" fill="#FFFFFF"/>
     </svg>`,
  );
  fs.writeFileSync(ref2, await sharp(svg2).png().toBuffer());
  t = Date.now();
  const r3 = await plugin.generate(
    { prompt: '保持构图，把整体色调改为红色', reference_image: 'img/ref2.png', count: 1 },
    ctx,
  );
  console.log(`  ${((Date.now() - t) / 1000).toFixed(1)}s | ${r3.content.split('\n')[0]}`);
  console.log(`  未命中缓存=${!r3.content.includes('未重复计费')}`);

  // 4) 越界路径应被拒绝（不发请求、不计费）
  console.log('\n=== 越界路径（应立即拒绝，不消耗额度）');
  t = Date.now();
  try {
    await plugin.generate(
      { prompt: 'x', reference_image: '../../secret.png', count: 1 },
      ctx,
    );
    console.log('  未拒绝（异常！）');
  } catch (e) {
    console.log(`  ${Date.now() - t}ms 已拒绝: ${e.message}`);
  }

  fs.rmSync(root, { recursive: true, force: true });
})().catch((e) => {
  console.error('联调失败:', e.message);
  process.exit(1);
});
