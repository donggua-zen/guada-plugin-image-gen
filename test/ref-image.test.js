'use strict';

/**
 * 参考图解析与白名单单测。
 *
 * 重点不是"能读到文件"，而是**读不到不该读的文件**——
 * 插件与宿主同进程、无沙箱，白名单是唯一防线。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveRefImagePath,
  loadRefImageAsDataUrl,
  resolveSessionsRoot,
  isInside,
  RefImageError,
  MAX_REF_BYTES,
} = require('../lib/ref-image');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ref-test-'));
  const workspace = path.join(root, 'ws');
  const sessionsRoot = path.join(root, 'sessions');
  const sessionId = 'sess-abc';
  const sessionDir = path.join(sessionsRoot, sessionId);

  fs.mkdirSync(path.join(workspace, 'img'), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'images'), { recursive: true });

  // 工作区里的图
  fs.writeFileSync(path.join(workspace, 'img', 'a.png'), PNG);
  // 会话目录里的图
  fs.writeFileSync(path.join(sessionDir, 'images', 'b.png'), PNG);
  // 放一个"外面"的敏感文件，必须读不到
  fs.writeFileSync(path.join(root, 'secret.png'), PNG);

  return { root, workspace, sessionsRoot, sessionId, sessionDir };
}

test('isInside 正确判断包含关系', () => {
  assert.equal(isInside('/a/b', '/a/b/c.png'), true);
  assert.equal(isInside('/a/b', '/a/b'), false, '自身不算"在其中"');
  assert.equal(isInside('/a/b', '/a/c/d.png'), false);
  assert.equal(isInside('/a/b', '/a/b/../c.png'), false, '上跳越界');
});

test('工作区内的相对路径可解析', () => {
  const { workspace, sessionId } = setup();
  const p = resolveRefImagePath('img/a.png', { workspacePath: workspace, sessionId });
  assert.ok(p.endsWith(path.join('img', 'a.png')));
  assert.ok(fs.existsSync(p));
});

test('会话目录的 files/ 自包含引用可解析', () => {
  const { sessionsRoot, sessionId } = setup();
  process.env.SESSION_DATA_DIR = path.dirname(sessionsRoot);
  try {
    const p = resolveRefImagePath(`sessions/${sessionId}/images/b.png`, {
      workspacePath: null,
      sessionId,
    });
    assert.ok(fs.existsSync(p));
  } finally {
    delete process.env.SESSION_DATA_DIR;
  }
});

test('绝对路径在白名单内时可解析', () => {
  const { workspace, sessionId } = setup();
  const abs = path.join(workspace, 'img', 'a.png');
  const p = resolveRefImagePath(abs, { workspacePath: workspace, sessionId });
  assert.equal(p, path.resolve(abs));
});

test('越界路径被拒绝（工作区外的敏感文件）', () => {
  const { root, workspace, sessionId } = setup();
  const outside = path.join(root, 'secret.png');

  assert.throws(
    () => resolveRefImagePath(outside, { workspacePath: workspace, sessionId }),
    (e) => e instanceof RefImageError && /不在允许范围/.test(e.message),
  );
});

test('上跳越界被拒绝（../../secret.png）', () => {
  const { workspace, sessionId } = setup();
  assert.throws(
    () => resolveRefImagePath('../../secret.png', { workspacePath: workspace, sessionId }),
    /不在允许范围/,
  );
});

test('非图片扩展名被拒绝', () => {
  const { workspace, sessionId } = setup();
  fs.writeFileSync(path.join(workspace, 'notes.txt'), Buffer.from('hi'));

  assert.throws(
    () => resolveRefImagePath('notes.txt', { workspacePath: workspace, sessionId }),
    /不是图片文件/,
  );
});

test('文件不存在时报错', () => {
  const { workspace, sessionId } = setup();
  assert.throws(
    () => resolveRefImagePath('img/nope.png', { workspacePath: workspace, sessionId }),
    /参考图不存在/,
  );
});

test('内容不是图片时被拒绝（防止改扩展名绕过）', () => {
  const { workspace, sessionId } = setup();
  fs.writeFileSync(path.join(workspace, 'fake.png'), Buffer.from('<html>not an image</html>'));

  assert.throws(
    () => loadRefImageAsDataUrl('fake.png', { workspacePath: workspace, sessionId }),
    /内容不是有效图片/,
  );
});

test('空文件被拒绝', () => {
  const { workspace, sessionId } = setup();
  fs.writeFileSync(path.join(workspace, 'empty.png'), Buffer.alloc(0));

  assert.throws(
    () => loadRefImageAsDataUrl('empty.png', { workspacePath: workspace, sessionId }),
    /空文件/,
  );
});

test('超限文件被拒绝', () => {
  const { workspace, sessionId } = setup();
  // 造一个超过上限的文件（用稀疏写入避免真的占满磁盘）
  const big = path.join(workspace, 'big.png');
  fs.writeFileSync(big, PNG);
  fs.truncateSync(big, MAX_REF_BYTES + 1024);

  assert.throws(
    () => resolveRefImagePath('big.png', { workspacePath: workspace, sessionId }),
    /参考图过大/,
  );
});

test('成功路径返回正确的 data URL 与媒体类型', () => {
  const { workspace, sessionId } = setup();
  const out = loadRefImageAsDataUrl('img/a.png', { workspacePath: workspace, sessionId });

  assert.match(out.dataUrl, /^data:image\/png;base64,/);
  assert.equal(out.mediaType, 'image/png');
  assert.equal(out.bytes, PNG.length);
  assert.ok(out.filePath.endsWith('a.png'));
});

test('既无工作区也无图片路径时给出明确错误', () => {
  assert.throws(() => resolveRefImagePath('a.png', {}), /无法确定可读范围/);
  assert.throws(
    () => resolveRefImagePath('   ', { workspacePath: '/tmp' }),
    /路径为空/,
  );
});

test('resolveSessionsRoot 遵循宿主的目录约定', () => {
  const saved = {
    SESSION_DATA_DIR: process.env.SESSION_DATA_DIR,
    USERDATA_DIR: process.env.USERDATA_DIR,
    UPLOAD_ROOT_DIR: process.env.UPLOAD_ROOT_DIR,
  };
  try {
    process.env.SESSION_DATA_DIR = '/data/x';
    assert.equal(resolveSessionsRoot(), path.join('/data/x', 'sessions'));

    delete process.env.SESSION_DATA_DIR;
    process.env.USERDATA_DIR = '/data/y';
    assert.equal(resolveSessionsRoot(), path.join('/data/y', 'sessions'));

    delete process.env.USERDATA_DIR;
    process.env.UPLOAD_ROOT_DIR = '/data/z/uploads';
    assert.equal(resolveSessionsRoot(), path.join('/data/z', 'sessions'));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
