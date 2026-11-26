'use strict';

/**
 * 网络层契约：**允许内网地址**。
 *
 * 为什么这条要钉住：插件曾照搬图片搜索插件的 SSRF 防护，把 192.168.x.x /
 * 127.0.0.1 一律拒绝，导致"配置局域网生图服务"这一常见用法直接报
 * `refusing to fetch non-public address`。
 *
 * 两者输入可信度不同：
 *   - 图片搜索：URL 来自第三方搜索结果 → 不可信 → 必须防 SSRF
 *   - 生图：URL 来自用户在插件设置里的填写 → 可信 → 不应拦
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('../lib/http');

test('内网地址不再被拦截（判断函数恒为 false）', () => {
  for (const addr of [
    '192.168.3.245',
    '10.0.0.5',
    '172.16.0.1',
    '127.0.0.1',
    '169.254.1.1',
    '::1',
    'fd00::1',
    'fe80::1',
  ]) {
    assert.equal(http.isPrivateAddress(addr), false, `${addr} 不应被判定为禁用`);
  }
});

test('localhost 也能正常解析（不再直接抛错）', async () => {
  const host = await http.resolveHost('localhost');
  assert.ok(host.address, '应返回一个地址');
  assert.ok([4, 6].includes(host.family));
});

test('域名解析失败仍如实报错（不静默）', async () => {
  await assert.rejects(
    () => http.resolveHost('this-host-does-not-exist.invalid'),
    /DNS lookup failed/,
  );
});

test('空 hostname 报错', async () => {
  await assert.rejects(() => http.resolveHost(''), /no hostname/);
});

test('postPublicJson 对内网地址不再抛"拒绝内网"，而是走到连接层', async () => {
  // 用一个必然连不上的内网端口：报错应是连接错误，而不是 SSRF 拦截
  try {
    await http.postPublicJson('http://127.0.0.1:1/v1/test', {
      body: {},
      timeoutMs: 1500,
      maxBytes: 1024,
    });
    assert.fail('应当连接失败');
  } catch (error) {
    assert.doesNotMatch(String(error.message), /refusing|non-public/);
  }
});

test('协议白名单仍然生效（只允许 http/https）', async () => {
  await assert.rejects(
    () => http.postPublicJson('file:///etc/passwd', { body: {}, timeoutMs: 1000 }),
    /unsupported protocol/,
  );
  await assert.rejects(
    () => http.getPublicUrl('ftp://127.0.0.1/x', { timeoutMs: 1000 }),
    /unsupported protocol/,
  );
});
