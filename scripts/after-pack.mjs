// 打包后把 standalone 的 node_modules 补齐到 Resources/standalone。
//
// 为什么需要这个 hook:electron-builder 的 createFilter(app-builder-lib/out/util/filter.js)
// 对根 node_modules 目录有硬编码拒绝(relative === "node_modules" → false),
// 任何 extraResources 的 filter 都无法放行;所以 extraResources 复制 standalone 时会
// 缺 node_modules。hook 在 pack 之后执行,与 extraResources 写的是不相交的路径,顺序无关。
//
// 为什么手写递归复制:pnpm 布局用相对 symlink(293 个,如 @libsql/client ⇒ ../.pnpm/...)。
// Node fs.cp 会把相对 symlink 改写为源机器的绝对路径(仅本机可用,分发即坏);
// dereference:true 又会因 pruned store 的 dangling link 报错。手写复制按 readlink 原样
// 重建 symlink,相对目标在复制后的树内仍有效;源树里已失效的(.pnpm/node_modules
// 别名,运行时无人解析)跳过,否则 electron-builder 签名遍历 stat 时会 ENOENT 中止。
import { existsSync, readFileSync, readdirSync } from 'fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readlink, realpath, symlink } from 'fs/promises';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Windows 上的链接处理(process.platform === 'win32'):
// pnpm 对 node_modules 的目录链接用的是 junction,而 junction 存的是【绝对路径】
// (指向 CI workspace 内的 .next/standalone/node_modules/.pnpm/...)。打包后整棵树
// 被搬到用户的 Resources/standalone,绝对路径必然失效——重建 junction 等于生成
// 一串坏链接;普通 Windows symlink 创建则需要 Developer Mode/管理员权限,
// CI runner 上会直接 EPERM。所以 Windows 上唯一正确且无特权的做法是【物化复制】:
// 按 realpath 解析链接链后把目标内容整体复制到 dest(等价 dereference)。
// 代价是 .pnpm 中被多份引用的包会重复落盘,但功能等价、无需任何特权。
// 目标不存在(dangling link,运行时无人解析,见上方文件头注释)时建空目录兜底,
// 不让个别 dangling 链接拖垮整个打包。mac/Linux 不经过此分支,保持原样。
async function copyTree(src, dest) {
  const st = await lstat(src);
  if (st.isSymbolicLink()) {
    const target = await readlink(src);
    if (process.platform === 'win32') {
      const absTarget = path.resolve(path.dirname(src), target);
      let resolved = null;
      try {
        resolved = await realpath(absTarget); // 解析链接链(含 junction)
      } catch (err) {
        // 仅 dangling link(ENOENT/ELOOP)降级为空目录兜底,其余错误抛出,
        // 让真实问题(权限、路径非法等)暴露为打包失败而不是静默吞掉。
        if (err.code !== 'ENOENT' && err.code !== 'ELOOP') throw err;
      }
      if (resolved) {
        const resolvedSt = await lstat(resolved);
        if (resolvedSt.isDirectory()) return copyTree(resolved, dest);
        if (resolvedSt.isFile()) return copyFile(resolved, dest);
      }
      await mkdir(dest, { recursive: true }); // dangling 或未知类型:空目录兜底
      return;
    }
    // mac/Linux:pnpm 相对 symlink(如 ../.pnpm/...),readlink 原样重建,
    // 相对目标在复制后的树内仍有效,搬移不影响。
    if (!existsSync(path.resolve(path.dirname(src), target))) return;
    await symlink(target, dest);
    return;
  }
  if (st.isDirectory()) {
    await mkdir(dest, { recursive: true });
    const entries = await readdir(src, { withFileTypes: true });
    await Promise.all(entries.map((e) => copyTree(path.join(src, e.name), path.join(dest, e.name))));
    return;
  }
  await copyFile(src, dest);
}

/**
 * mac 双架构构建补全 @libsql 原生绑定。
 *
 * 背景:libsql@0.5.x 的 index.js 用模板字符串 require(`@libsql/${target}`)(无回退),
 * 动态 require 不在构建器追踪范围:webpack 的 standalone 不带任何绑定,
 * turbopack 只带宿主绑定;pnpm install 同样只装宿主架构。
 * CI(macos-latest = arm64 runner)一次 install + 一次 build 产出 x64+arm64 两个
 * 产物,arm64 runner 上装的 @libsql/darwin-arm64 会被照抄进 x64 产物 → Intel Mac
 * 上 child server require('@libsql/darwin-x64') → MODULE_NOT_FOUND → 崩溃重启
 * 5 次 → onGiveUp 静默退出。
 *
 * 这里按 electron-builder 目标架构补全绑定(宿主架构取本地 node_modules,
 * 跨架构从 registry 拉取),并按 pnpm 布局落位:
 * 真实目录 .pnpm/@libsql+darwin-<arch>@<ver>/node_modules/@libsql/darwin-<arch>
 * + libsql 依赖目录下相对 symlink(require 从 libsql 的真实路径解析,只放顶层
 * node_modules 是找不到的)。仅 darwin 需要:win/linux 产物与 runner 同架构,自然命中。
 */
// 绑定版本与 libsql 本体一致;用本体 package.json 推导,宿主/跨架构都不必先有绑定目录。
function libsqlVersionFrom(pnpmDir) {
  if (!existsSync(pnpmDir)) return null;
  for (const name of readdirSync(pnpmDir)) {
    if (!name.startsWith('libsql@')) continue;
    const pkgJson = path.join(pnpmDir, name, 'node_modules', 'libsql', 'package.json');
    if (!existsSync(pkgJson)) continue;
    try {
      return JSON.parse(readFileSync(pkgJson, 'utf8')).version;
    } catch {
      // 损坏的 package.json 跳过,继续找下一个
    }
  }
  return null;
}

async function ensureLibsqlBindingForArch(dest, targetArch) {
  // electron-builder 26.x 的 context.arch 是 Arch 枚举数字(0=ia32,1=x64,2=armv7l,3=arm64,4=universal),
  // 不是字符串;直接 String() 会得到 "1" → 拼出 @libsql/darwin-1 → npm 404。
  const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };
  const target = ARCH_NAMES[targetArch] ?? String(targetArch);
  if (process.platform !== 'darwin') {
    if (target !== process.arch) {
      console.warn(`[after-pack] 非 darwin 跨架构产物(${process.arch}→${target})未补 @libsql 绑定`);
    }
    return;
  }
  if (target === 'universal') {
    console.warn('[after-pack] universal 产物未补 @libsql 绑定(当前构建不使用 universal)');
    return;
  }
  const pnpmDir = path.join(dest, '.pnpm');
  if (!existsSync(pnpmDir)) return;
  const version = libsqlVersionFrom(pnpmDir) ?? libsqlVersionFrom(path.join(ROOT, 'node_modules', '.pnpm'));
  if (!version) {
    console.warn('[after-pack] 未找到 libsql 版本,跳过 @libsql 绑定补全');
    return;
  }
  const targetBinding = `darwin-${target}`;
  const targetDir = `@libsql+${targetBinding}@${version}`;
  const realDir = path.join(pnpmDir, targetDir, 'node_modules', '@libsql', targetBinding);
  if (!existsSync(realDir)) {
    const local = path.join(ROOT, 'node_modules', '.pnpm', targetDir, 'node_modules', '@libsql', targetBinding);
    if (target === process.arch && existsSync(local)) {
      // webpack 的 standalone 追踪不到动态 require 的原生绑定;宿主架构直接取本地那份。
      await copyTree(local, realDir);
      console.log(`[after-pack] 已从本地 node_modules 补全 @libsql/${targetBinding}@${version}`);
    } else {
      // 从 registry 拉取目标绑定(CI 有网络;失败必须中止——宁可构建失败,不产坏包)。
      // 必须 --force:npm 会按包内 os/cpu 字段拒绝跨架构安装(EBADPLATFORM,
      // arm64 runner 拉 darwin-x64 / x64 主机拉 darwin-arm64 都会触发);
      // 该包是固定的纯绑定包,force 跳过平台校验无副作用。
      const tmp = await mkdtemp(path.join(tmpdir(), 'libsql-binding-'));
      try {
        execFileSync('npm', [
          'install', '--prefix', tmp, '--no-save', '--ignore-scripts', '--no-audit', '--no-fund',
          '--force',
          `@libsql/${targetBinding}@${version}`,
        ], { stdio: 'pipe' });
      } catch (err) {
        throw new Error(`[after-pack] 拉取 @libsql/${targetBinding}@${version} 失败(${err.message}),中止 ${target} 产物构建`);
      }
      const srcPkg = path.join(tmp, 'node_modules', '@libsql', targetBinding);
      if (!existsSync(srcPkg)) {
        throw new Error(`[after-pack] @libsql/${targetBinding} 安装后缺失,中止构建`);
      }
      await mkdir(path.dirname(realDir), { recursive: true });
      await copyTree(srcPkg, realDir);
      console.log(`[after-pack] 已为 ${target} 产物补全 @libsql/${targetBinding}@${version}`);
    }
  }
  // libsql 依赖目录下补 symlink(require 从 libsql 真实路径解析);
  // 目录已存在时也要补,重复打包或复制中断都可能缺这一条。
  for (const dir of readdirSync(pnpmDir).filter((n) => /^libsql@/.test(n))) {
    // webpack 的 standalone 里 libsql 自己的 node_modules 只有依赖包、没有 @libsql
    // 作用域目录;必须先建出来,否则 require('@libsql/darwin-<arch>') 解析不到。
    const libsqlScope = path.join(pnpmDir, dir, 'node_modules', '@libsql');
    await mkdir(libsqlScope, { recursive: true });
    const link = path.join(libsqlScope, targetBinding);
    if (!existsSync(link)) {
      await symlink(`../../../${targetDir}/node_modules/@libsql/${targetBinding}`, link);
    }
  }
}

export async function afterPack(context) {
  const { appOutDir, packager, arch } = context;
  // mac:appOutDir 是父目录(如 dist/mac),.app bundle 在其下,extraResources 落在
  // <bundle>/Contents/Resources;
  // win/linux:appOutDir 即 app 目录,extraResources 落在 <appOutDir>/resources
  // (不是 appOutDir 本身!旧代码回退到 appOutDir 会把 node_modules 复制到
  // 错误位置,打包后的 Windows/Linux 应用缺 server 依赖 → MODULE_NOT_FOUND
  // → 崩溃重启 5 次 → onGiveUp 直接退出)。
  const appBundle = path.join(appOutDir, `${packager.appInfo.productFilename}.app`);
  const resourcesDir = existsSync(path.join(appBundle, 'Contents'))
    ? path.join(appBundle, 'Contents', 'Resources')
    : path.join(appOutDir, 'resources');
  const src = path.join(ROOT, '.next', 'standalone', 'node_modules');
  await lstat(src).catch((err) => {
    if (err.code === 'ENOENT') console.warn('[after-pack] standalone node_modules 不存在,跳过:', src);
    throw err;
  });
  const dest = path.join(resourcesDir, 'standalone', 'node_modules');
  await copyTree(src, dest);
  await ensureLibsqlBindingForArch(dest, arch);
  console.log('[after-pack] standalone node_modules →', dest);
}
