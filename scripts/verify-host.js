'use strict';

/**
 * 宿主真实契约验收：
 * 1) manifest 能被 validateManifest 接受
 * 2) configSchema 能被 normalizeConfigSchema 正确解析
 * 3) 工具注册进真实 PluginRegistry（含 schema 形状）
 */

const path = require('path');
const Module = require('module');
const fs = require('fs');

const BACKEND = 'D:/AI/ai_chat/backend-ts';
const PLUGIN = 'D:/AI/guada_plugins/guada-plugin-image-gen';

require(path.join(BACKEND, 'node_modules/reflect-metadata'));

const { ExternalPluginLoader } = require(
  path.join(BACKEND, 'dist/modules/plugins/external/external-plugin-loader'),
);
const { normalizeConfigSchema } = require(
  path.join(BACKEND, 'dist/modules/plugins/config-schema.util'),
);
const { PluginApiImpl } = require(path.join(BACKEND, 'dist/modules/plugins/api/plugin-api'));
const { PluginRegistry } = require(
  path.join(BACKEND, 'dist/modules/plugins/registry/plugin-registry'),
);

(async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'manifest.json'), 'utf8'));

  // 1) manifest 校验
  try {
    ExternalPluginLoader.prototype.validateManifest.call({}, manifest);
    console.log('[manifest] OK', manifest.id, 'apiVersion', manifest.apiVersion);
  } catch (e) {
    console.error('[manifest] FAILED:', e.message);
    process.exit(1);
  }

  // 2) configSchema 解析
  const schema = normalizeConfigSchema(manifest.configSchema);
  console.log('[config] 字段数:', schema.fields.length);
  for (const f of schema.fields) {
    const opt = f.options ? ` options=${f.options.length}` : '';
    console.log(`   - ${f.key}: ${f.type}${opt} default=${JSON.stringify(f.default)}`);
  }

  // 3) require + 注册
  const fallback = [
    ...(process.env.NODE_PATH || '').split(path.delimiter).filter(Boolean),
    path.resolve(BACKEND, 'node_modules'),
  ];
  const original = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    try {
      return original.call(this, request, parent, isMain, options);
    } catch {
      return original.call(
        this,
        request,
        { ...parent, paths: [...(parent?.paths || []), ...fallback] },
        isMain,
        options,
      );
    }
  };
  let PluginClass;
  try {
    PluginClass = require(path.join(PLUGIN, 'index.js'));
  } finally {
    Module._resolveFilename = original;
  }

  const instance = new PluginClass();
  const api = new PluginApiImpl(
    manifest.id,
    manifest.name,
    undefined,
    undefined,
    'user',
    undefined,
    { pluginDir: PLUGIN, dataDir: require('os').tmpdir() },
  );
  await instance.onLoad(api);
  api.flush();

  const tools = PluginRegistry.getTools(manifest.id);
  const sections = PluginRegistry.getPromptSections(manifest.id);
  console.log('\n[register] 工具:', tools.map((t) => t.name).join(','));
  console.log('[register] 提示词段:', sections.map((s) => s.name).join(',') || '(经 registerPrompt 折算)');
  const tool = tools[0];
  if (tool) {
    console.log('[schema] 参数:', Object.keys(tool.parameters.properties).join(','));
    console.log('[schema] required:', JSON.stringify(tool.parameters.required));
    console.log('[meta] readOnly:', tool.readOnly, '| icon:', tool.icon);
  }
  PluginRegistry.clearPlugin(manifest.id);

  if (!tool) {
    console.error('FAILED: 工具未注册');
    process.exit(1);
  }
  console.log('\nOK');
})().catch((e) => {
  console.error('验收失败:', e);
  process.exit(1);
});
