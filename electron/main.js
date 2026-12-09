'use strict';
const { app, BrowserWindow, shell, dialog, powerSaveBlocker, powerMonitor } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { createClient } = require('./libsql-client');
const { createServerManager, devUrl } = require('./server');
const {
  createScheduler, fetchLlmConfigured,
  MIN_INTERVAL_MS: MIN_SCHEDULER_INTERVAL_MS, DEFAULT_INTERVAL_MS: DEFAULT_SCHEDULER_INTERVAL_MS,
} = require('./scheduler');
const { createTray } = require('./tray');
const { registerIpc } = require('./ipc');
const { notifyNewHighSignals } = require('./notifier');
const { initUpdater } = require('./updater');
const { dbConfigPathFor, readDbConfig, isRemoteDbConfig } = require('./db-config');
const { loadConfig, saveConfig } = require('./store');
const { normalizeUiRefreshConfig, applyUiRefreshPatch } = require('./ui-refresh-core');

// Windows 通知依赖 AppUserModelID(与 electron-builder appId 一致,缺失则托盘通知
// 静默不显示)。须在 whenReady 之前调用;mac/Linux 上是 no-op,安全。
app.setAppUserModelId('com.zephyr.financial-signal');

let mainWindow = null;
let serverUrl = null;
let scheduler = null;
let serverManager = null;
let tray = null;
// will-quit 后置位:阻止导入链在退出过程中重新拉起 server(幽灵子进程)。
let appQuitting = false;
// 调度器运行期间持有的电源断言(0 是合法 id,用 null 判断未持有)。
let schedulerPowerBlockerId = null;

const isDev = !app.isPackaged;
if (isDev) {
  // next dev 会读 .env.local；主进程也读同一份，否则后端/库路径判断会与服务端分裂。
  try {
    process.loadEnvFile(path.join(process.cwd(), '.env.local'));
  } catch {
    // 没有 .env.local 是常态
  }
}
const userData = app.getPath('userData');
// dev 下 next dev 的 server 落在仓库根 news_archive.db(lib/db.ts 无
// NEWS_DB_PATH 时的 fallback);主进程也指向同一文件,避免 dev 双库分裂
// (设置写仓库库、调度器读 userData 库 → LLM 配置永远"未配置")。
const dbPath = isDev
  ? (process.env.NEWS_DB_PATH || path.join(process.cwd(), 'news_archive.db'))
  : path.join(userData, 'news_archive.db');
const configFile = path.join(userData, 'config.json');
// 与 lib/db-config.ts 同路径：数据库后端选择必须先于连库生效
const dbConfigPath = dbConfigPathFor({ dev: isDev, dbPath });

function isRemoteDb() {
  // 打包版 server 子进程被剥离 DB_BACKEND / VERCEL（见 server-utils 白名单），
  // 主进程若认宿主环境变量会与服务端判断相反；dev 两端共享 .env.local。
  return isRemoteDbConfig(isDev ? process.env : {}, readDbConfig(dbConfigPath));
}

/** 本地库有没有可用的库文件；远端库由设置文件决定，不依赖本地文件。 */
function dbAvailable() {
  return isRemoteDb() || fs.existsSync(dbPath);
}

function readSchedulerConfig() {
  const cfg = loadConfig(configFile, {});
  const raw = Number(cfg.intervalMs);
  return {
    enabled: cfg.schedulerEnabled !== false,
    intervalMs: Math.max(
      MIN_SCHEDULER_INTERVAL_MS,
      Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SCHEDULER_INTERVAL_MS,
    ),
  };
}

function readUiRefreshConfig() {
  return normalizeUiRefreshConfig(loadConfig(configFile, {}));
}

/** 界面刷新只影响渲染层读取节拍，落盘即可，不重启调度器。 */
function updateUiRefreshConfig(patch = {}) {
  const next = applyUiRefreshPatch(loadConfig(configFile, {}), patch);
  saveConfig(configFile, next);
  return readUiRefreshConfig();
}

/** 改配置后立即重启调度器；返回落盘后的完整配置。 */
function updateSchedulerConfig(patch = {}) {
  const next = loadConfig(configFile, {});
  if (typeof patch.enabled === 'boolean') next.schedulerEnabled = patch.enabled;
  if (patch.intervalMinutes != null) {
    const minutes = Number(patch.intervalMinutes);
    const minMinutes = MIN_SCHEDULER_INTERVAL_MS / 60_000;
    if (!Number.isFinite(minutes) || minutes < minMinutes || minutes > 24 * 60) {
      throw new Error(`调度间隔需在 ${minMinutes} 分钟到 24 小时之间`);
    }
    next.intervalMs = Math.round(minutes) * 60_000;
  }
  saveConfig(configFile, next);
  if (!isDev) {
    stopScheduler();
    if (readSchedulerConfig().enabled && dbAvailable()) startScheduler();
  }
  return readSchedulerConfig();
}

/**
 * 调度器启用期间阻止 macOS App Nap/空闲睡眠:后台时 Electron 会被整体挂起,
 * setInterval 整段丢失(桌面端出现过数小时抓取空洞,而同时 dev 的 Node 进程
 * 在 Maintenance Wake 里照常跑)。屏幕仍可熄灭;合盖强制睡眠无法阻止,
 * 由唤醒后的 runIfOverdue 补跑。
 */
function acquireSchedulerPowerBlocker() {
  if (schedulerPowerBlockerId != null && powerSaveBlocker.isStarted(schedulerPowerBlockerId)) return;
  schedulerPowerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
}

function releaseSchedulerPowerBlocker() {
  if (schedulerPowerBlockerId == null) return;
  try {
    if (powerSaveBlocker.isStarted(schedulerPowerBlockerId)) powerSaveBlocker.stop(schedulerPowerBlockerId);
  } catch (err) {
    console.error('[scheduler] release power blocker failed:', err.message);
  }
  schedulerPowerBlockerId = null;
}

/** 停掉并丢弃调度器(3 处共用:启动替换、换库重启、崩溃后重建)。 */
function stopScheduler() {
  releaseSchedulerPowerBlocker();
  if (scheduler) {
    scheduler.stop();
    scheduler = null;
  }
}

/**
 * 应用自身页面判定:仅信任内置 server 的 baseUrl(dev 固定 3010 / prod 随机端口),
 * 其余 URL(外站、file:、同机其他本地服务)一律视为外部。
 * 用前缀匹配而非主机名,防止窗口被导航到 localhost 上其他恶意本地服务。
 */
function isAppUrl(url) {
  const base = serverUrl || devUrl();
  if (!base || typeof url !== 'string') return false;
  return (
    url === base ||
    url.startsWith(base + '/') ||
    url.startsWith(base + '?') ||
    url.startsWith(base + '#')
  );
}

/** 外部链接交系统浏览器打开(仅 http/https);其余 scheme 直接拒绝。 */
function openExternal(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      shell.openExternal(url);
    }
  } catch {
    // 非法 URL:忽略
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    title: '财经信号',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  // 安全:渲染层 target="_blank"/window.open 一律不再开子窗口(Electron 子窗口会
  // 继承 webPreferences 并注入 preload → 外部站点可拿到 window.desktop 全部 IPC
  // 通道,烧 LLM 额度/泄露 db 路径)。外部链接交给系统浏览器。
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  // 主窗口自身永不离开应用 origin:导航到外部 URL 一律拦截并转系统浏览器。
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) {
      event.preventDefault();
      openExternal(url);
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

/** 唤起主窗口:不存在则重建;最小化先 restore;统一 4 处唤起逻辑。 */
function showMainWindow() {
  if (!mainWindow) {
    createWindow();
    navigate();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function navigate() {
  if (!mainWindow) return;
  mainWindow.loadURL(serverUrl || devUrl()).catch(() => {
    setTimeout(navigate, 500);
  });
}

/** 保证调度器存在(dev 下仅按需 runOnce,不 start 定时轮询)。 */
function ensureScheduler() {
  if (scheduler) return scheduler;
  // 后端切换要重启才生效；本轮调度器固定用创建时的判断，
  // 避免保存 Turso 未重启的窗口内通知/LLM 探测提前切到尚未连接的库。
  const remoteDb = isRemoteDb();
  scheduler = createScheduler({
    baseUrl: serverUrl || devUrl(),
    dbPath,
    configFile,
    isDbAvailable: dbAvailable,
    // Turso 模式下设置存在远端，本地 app_settings 不可用
    ...(remoteDb
      ? { getLlmConfigured: () => fetchLlmConfigured(serverUrl || devUrl()) }
      : {}),
    onRunStart: (sequence) => console.log(`[scheduler] run: ${sequence.join(' → ')}`),
    onRunEnd: () => {
      // 桌面通知按本地 news 表增量查询；Turso 模式下本地库不更新，跳过避免误报
      if (remoteDb) return;
      // 通知失败不能打断调度循环,吞掉错误只记日志
      notifyNewHighSignals({
        dbPath,
        configFile,
        onActivate: showMainWindow,
      }).catch((err) => console.error('[notifier] notify failed:', err.message));
    },
  });
  return scheduler;
}

async function startScheduler() {
  if (!serverUrl) return;
  if (!readSchedulerConfig().enabled || !dbAvailable()) {
    stopScheduler();
    return;
  }
  // 幂等:已存在则先停再建(崩溃重启后端口变化,调度器必须绑新 URL)
  stopScheduler();
  ensureScheduler();
  scheduler.start();
  acquireSchedulerPowerBlocker();
}

/** 首次启动尚无 db 时不要启动调度器(管线会因缺表失败);真正防止建库的是
 * /api/health 在文件缺失时不触发 getDb(见 pages/api/health.ts)。用户做出
 * 选择后 restartAfterDbChange 内会无条件 startScheduler()(此时 db 必已存在)。 */
function maybeStartScheduler() {
  if (!isDev && dbAvailable()) startScheduler();
}

/** 手动抓取:prod 走调度器 runOnce;dev 无调度器轮询,也建实例按需跑一轮。 */
async function runFetchNow() {
  const r = await ensureScheduler().runOnce({ forceNews: true });
  if (r === 'running') console.log('[main] fetch now skipped: 上一轮仍在运行');
}

/** db 变更(导入/全新创建)后:旧 server 的 db 句柄失效,必须重启 server 与调度器。 */
async function restartAfterDbChange() {
  if (appQuitting) {
    console.log('[main] quitting, skip server restart');
    return;
  }
  stopScheduler();
  if (serverManager) {
    try {
      serverManager.stop();
    } catch (err) {
      console.error('[main] stop server failed:', err.message);
    }
    serverUrl = null;
    try {
      serverUrl = await serverManager.start();
    } catch (err) {
      // 重启失败要抛给调用方(ipc.js enqueueRestart 会转成 {ok:false} 响应给渲染层),
      // 否则导入/全新创建 handler 会误报成功;app.quit 行为保留
      console.error('[main] failed to restart server after db change:', err.message);
      app.quit();
      throw err;
    }
  }
  navigate();
  if (!isDev) startScheduler();
}

/** db 导入成功后重启内置 server(旧句柄指向被原子替换前的 inode)。 */
async function onImported() {
  await restartAfterDbChange();
}

/** 全新开始:userData 下创建空 db 文件(表结构由 server 启动时 lib/db.ts initSchema 补齐)。 */
async function createFreshDb() {
  if (appQuitting) return { ok: false, error: '应用正在退出' };
  try {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const client = createClient({ url: `file:${dbPath}` });
    try {
      await client.execute('SELECT 1'); // 触建文件
    } finally {
      await client.close();
    }
  } catch (err) {
    return { ok: false, error: `创建数据库失败: ${err.message}` };
  }
  await restartAfterDbChange();
  return { ok: true };
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // 崩溃兜底:主进程未捕获异常/拒绝不再静默闪退——记录上下文后继续
  // (单条 handler 抛错不应杀死整个应用;退出路径由 will-quit 统一清理)。
  process.on('uncaughtException', (err) => {
    console.error('[main] uncaughtException:', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[main] unhandledRejection:', reason);
  });

  app.on('second-instance', () => {
    // 单实例锁在 whenReady 之前生效,极早期(win 双击启动时)可能先于 ready
    // 收到 second-instance → 此时建窗口抛 "Cannot create BrowserWindow
    // before app is ready" → 未捕获异常杀死正在启动的主进程。
    if (!app.isReady()) return;
    showMainWindow();
  });

  app.whenReady().then(async () => {
    try {
      if (!isDev) {
        // 仅打包版自动更新:启动静默检查一次(托盘手动检查在 createTray 里接上)
        initUpdater();
        serverManager = createServerManager({
          spawn,
          dbPath,
          // 崩溃重启后端口变化:更新 serverUrl、重新导航、重建调度器(绑新端口)
          onCrash: (nextUrl) => {
            serverUrl = nextUrl;
            navigate();
            maybeStartScheduler();
          },
          // 重启 5 次仍无法恢复:standalone 不可用,弹窗说明后退出,
          // 而不是无提示闪退(用户无从得知原因/数据目录)
          onGiveUp: () => {
            console.error('[app] standalone server failed to recover, quitting');
            dialog.showMessageBoxSync({
              type: 'error',
              title: '服务启动失败',
              message: '内置服务多次启动失败,应用将退出。\n\n可尝试:检查数据目录,或重新安装应用。',
            });
            app.quit();
          },
        });
      }
      createWindow(); // 先出窗口壳:server 启动(2-5s)期间不阻塞首帧渲染
      const url = isDev ? devUrl() : await serverManager.start();
      serverUrl = url;
      navigate();
      // 首次启动尚无 db 时不启动调度器(管线会因缺表失败);欢迎页门控由
      // /api/health 在 db 缺失时不触发 getDb 保证——服务端抢先建库的根源
      // 已被切断(见 pages/api/health.ts)。用户做出选择(导入/全新开始)后
      // restartAfterDbChange 内会无条件 startScheduler()(此时 db 必已存在)。
      maybeStartScheduler();
      // 睡眠期间定时器不累积:唤醒/解锁后按墙钟补跑一轮(是否够时长由调度器判定)。
      // 监听器只注册一次,scheduler 被重建时仍取当前实例。
      const catchUpAfterWake = () => {
        if (isDev || !scheduler) return;
        scheduler.runIfOverdue().catch((err) => {
          console.error('[scheduler] wake catch-up failed:', err.message);
        });
      };
      powerMonitor.on('resume', catchUpAfterWake);
      powerMonitor.on('unlock-screen', catchUpAfterWake);
      registerIpc({
        getDbPath: () => dbPath,
        onImported,
        onFreshDb: createFreshDb,
        onFetchNow: runFetchNow,
        isRemoteDb,
        getSchedulerConfig: readSchedulerConfig,
        setSchedulerConfig: updateSchedulerConfig,
        getUiRefreshConfig: readUiRefreshConfig,
        setUiRefreshConfig: updateUiRefreshConfig,
      });
      try {
        tray = createTray({
          onOpen: showMainWindow,
          onFetchNow: runFetchNow,
          onOpenDataDir: () => {
            fs.mkdirSync(path.dirname(dbPath), { recursive: true });
            shell.openPath(path.dirname(dbPath));
          },
          onCheckUpdate: () => initUpdater({ manual: true }),
          onQuit: () => {
            app.quit();
          },
        });
      } catch (err) {
        // 托盘失败(图标缺失等)不应阻止应用运行
        console.error('[main] failed to create tray:', err.message);
      }
    } catch (err) {
      console.error('[main] failed to start server:', err.message);
      dialog.showMessageBoxSync({
        type: 'error',
        title: '启动失败',
        message: `内置服务启动失败: ${err.message}`,
      });
      app.quit();
    }
    app.on('activate', () => {
      showMainWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // 退出前停掉 standalone 子进程、销毁托盘(避免残留 node 进程/常驻图标)
  app.on('will-quit', () => {
    appQuitting = true;
    stopScheduler(); // 释放电源断言并停掉定时器
    if (serverManager) serverManager.stop();
    if (tray) {
      try {
        tray.destroy();
      } catch (err) {
        // Linux 上 destroy 有已知问题,失败不应阻止退出
        console.error('[main] failed to destroy tray:', err.message);
      }
    }
  });
}
