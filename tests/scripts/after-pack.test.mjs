import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ensureLibsqlBindingForArch, libsqlBindingName } from '../../scripts/after-pack.mjs';

const VERSION = '0.5.29';
const tmpDirs = [];

// 造一棵与 webpack standalone 同形的 .pnpm 树:libsql 本体在、绑定真实目录在。
// 绑定真实目录先建好,避免测试走到 registry 拉取分支(网络)。
function makeStandalone({ platform, arch }) {
  const root = mkdtempSync(path.join(tmpdir(), 'after-pack-test-'));
  tmpDirs.push(root);
  const pnpm = path.join(root, '.pnpm');
  const libsqlPkg = path.join(pnpm, `libsql@${VERSION}`, 'node_modules', 'libsql');
  mkdirSync(libsqlPkg, { recursive: true });
  writeFileSync(path.join(libsqlPkg, 'package.json'), JSON.stringify({ name: 'libsql', version: VERSION }));

  const binding = libsqlBindingName(platform, arch);
  const realDir = path.join(pnpm, `@libsql+${binding}@${VERSION}`, 'node_modules', '@libsql', binding);
  mkdirSync(realDir, { recursive: true });
  writeFileSync(path.join(realDir, 'package.json'), JSON.stringify({ name: `@libsql/${binding}`, version: VERSION }));
  writeFileSync(path.join(realDir, 'index.node'), '');
  return root;
}

function scopePath(dest, binding) {
  return path.join(dest, '.pnpm', `libsql@${VERSION}`, 'node_modules', '@libsql', binding);
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('libsqlBindingName', () => {
  it('maps platform/arch to libsql native package names', () => {
    expect(libsqlBindingName('darwin', 'arm64')).toBe('darwin-arm64');
    expect(libsqlBindingName('darwin', 'x64')).toBe('darwin-x64');
    expect(libsqlBindingName('win32', 'x64')).toBe('win32-x64-msvc');
    expect(libsqlBindingName('linux', 'x64')).toBe('linux-x64-gnu');
    expect(libsqlBindingName('linux', 'arm64')).toBe('linux-arm64-gnu');
    expect(libsqlBindingName('linux', 'armv7l')).toBe('linux-arm-gnueabihf');
    expect(libsqlBindingName('freebsd', 'x64')).toBeNull();
  });
});

describe('ensureLibsqlBindingForArch', () => {
  it.skipIf(process.platform === 'win32')('links the binding into the libsql scope (linux)', async () => {
    const dest = makeStandalone({ platform: 'linux', arch: 'x64' });
    await ensureLibsqlBindingForArch(dest, 1, { platform: 'linux', hostArch: 'x64' });
    const scope = scopePath(dest, 'linux-x64-gnu');
    expect(lstatSync(scope).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(scope, 'package.json'))).toBe(true);
  });

  it('materializes instead of symlinking on win32 (no privilege needed)', async () => {
    const dest = makeStandalone({ platform: 'win32', arch: 'x64' });
    await ensureLibsqlBindingForArch(dest, 1, { platform: 'win32', hostArch: 'x64' });
    const scope = scopePath(dest, 'win32-x64-msvc');
    expect(lstatSync(scope).isDirectory()).toBe(true);
    expect(lstatSync(scope).isSymbolicLink()).toBe(false);
    expect(existsSync(path.join(scope, 'package.json'))).toBe(true);
    expect(existsSync(path.join(scope, 'index.node'))).toBe(true);
  });

  it('fails the build when the binding did not land in the libsql scope', async () => {
    const dest = makeStandalone({ platform: 'linux', arch: 'x64' });
    // 空目录会被 existsSync 误判为“已就位”,自检必须抓住这种情况。
    mkdirSync(scopePath(dest, 'linux-x64-gnu'), { recursive: true });
    await expect(ensureLibsqlBindingForArch(dest, 1, { platform: 'linux', hostArch: 'x64' }))
      .rejects.toThrow(/未落到/);
  });

  it('rejects unknown platforms instead of shipping without a binding', async () => {
    const dest = makeStandalone({ platform: 'linux', arch: 'x64' });
    await expect(ensureLibsqlBindingForArch(dest, 1, { platform: 'freebsd', hostArch: 'x64' }))
      .rejects.toThrow(/不支持的平台/);
  });
});
