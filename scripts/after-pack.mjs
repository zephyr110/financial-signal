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
 * 补全 @libsql 原生绑定(electron-builder 目标平台/架构)。
 *
 * 背景:libsql@0.5.x 的 index.js 用模板字符串 require(`@libsql/${target}`)(无回退),
 * 动态 require 不在构建器追踪范围:webpack 的 standalone 一个绑定都不带,
 * turbopack 只带宿主绑定;pnpm install 同样只装宿主架构。所以 win/linux 产物
 * 不会自然命中,和 mac 一样必须显式补。
 * CI(macos-latest = arm64 runner)一次 install + 一次 build 产出 x64+arm64 两个
 * 产物,arm64 runner 上装的 @libsql/darwin-arm64 会被照抄进 x64 产物 → Intel Mac
 * 上 child server require('@libsql/darwin-x64') → MODULE_NOT_FOUND → 崩溃重启
 * 5 次 → onGiveUp 静默退出;win/linux 缺绑定时同理。
 *
 * 落位按 pnpm 布局:真实目录 .pnpm/@libsql+<binding>@<ver>/node_modules/@libsql/<binding>
 * + 建在 libsql 依赖目录下的引用(require 从 libsql 的真实路径解析,只放顶层
 * node_modules 是找不到的)。宿主架构取本地 node_modules,跨架构从 registry 拉取。
 */

// libsql index.js 的 requireNative 目标名;linux 发行目标是 glibc,win32 固定 msvc
// 后缀,32 位 arm 的包名是 arm-gnueabihf(不是 armv7l-gnu)。
export function libsqlBindingName(platform, arch) {
  if (platform === 'darwin') return `darwin-${arch}`;
  if (platform === 'win32') return `win32-${arch}-msvc`;
  if (platform === 'linux') return arch === 'armv7l' ? 'linux-arm-gnueabihf' : `linux-${arch}-gnu`;
  return null;
}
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

export async function ensureLibsqlBindingForArch(dest, targetArch, {
  platform = process.platform,
  hostArch = process.arch,
} = {}) {
  // electron-builder 26.x 的 context.arch 是 Arch 枚举数字(0=ia32,1=x64,2=armv7l,3=arm64,4=universal),
  // 不是字符串;直接 String() 会得到 "1" → 拼出 @libsql/darwin-1 → npm 404。
  const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };
  const target = ARCH_NAMES[targetArch] ?? String(targetArch);
  if (target === 'universal') {
    console.warn('[after-pack] universal 产物未补 @libsql 绑定(当前构建不使用 universal)');
    return;
  }
  const targetBinding = libsqlBindingName(platform, target);
  if (!targetBinding) {
    throw new Error(`[after-pack] 不支持的平台 ${platform},无法补全 @libsql 绑定`);
  }
  const pnpmDir = path.join(dest, '.pnpm');
  if (!existsSync(pnpmDir)) {
    throw new Error(`[after-pack] standalone 缺少 .pnpm 目录(${pnpmDir}),无法补全 @libsql 绑定`);
  }
  const version = libsqlVersionFrom(pnpmDir) ?? libsqlVersionFrom(path.join(ROOT, 'node_modules', '.pnpm'));
  if (!version) {
    console.warn('[after-pack] 未找到 libsql 版本,跳过 @libsql 绑定补全');
    return;
  }
  const targetDir = `@libsql+${targetBinding}@${version}`;
  const realDir = path.join(pnpmDir, targetDir, 'node_modules', '@libsql', targetBinding);
  if (!existsSync(realDir)) {
    const local = path.join(ROOT, 'node_modules', '.pnpm', targetDir, 'node_modules', '@libsql', targetBinding);
    if (target === hostArch && existsSync(local)) {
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
        // win32 的 npm 是 npm.cmd;execFileSync 不经 shell,必须显式给全名。
        execFileSync(platform === 'win32' ? 'npm.cmd' : 'npm', [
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
  // libsql 依赖目录下补引用(require 从 libsql 真实路径解析);
  // 目录已存在时也要补,重复打包或复制中断都可能缺这一条。
  const libsqlDirs = readdirSync(pnpmDir).filter((n) => /^libsql@/.test(n));
  for (const dir of libsqlDirs) {
    // webpack 的 standalone 里 libsql 自己的 node_modules 只有依赖包、没有 @libsql
    // 作用域目录;必须先建出来,否则 require(`@libsql/${target}`) 解析不到。
    const libsqlScope = path.join(pnpmDir, dir, 'node_modules', '@libsql');
    await mkdir(libsqlScope, { recursive: true });
    const link = path.join(libsqlScope, targetBinding);
    if (!existsSync(link)) {
      if (platform === 'win32') {
        // win32 无特权建不了 symlink,整包物化复制一份;绑定包约 8MB,可接受。
        await copyTree(realDir, link);
      } else {
        await symlink(`../../../${targetDir}/node_modules/@libsql/${targetBinding}`, link);
      }
    }
  }
  // 兜底自检:任何一步没把绑定落到位都直接失败,绝不产出装了就崩的安装包。
  const linked = libsqlDirs.some((dir) =>
    existsSync(path.join(pnpmDir, dir, 'node_modules', '@libsql', targetBinding, 'package.json')));
  if (!linked) {
    throw new Error(`[after-pack] @libsql/${targetBinding} 未落到 libsql 作用域(${pnpmDir}),中止构建`);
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
