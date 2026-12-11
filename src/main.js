const { app, BrowserWindow, Tray, Menu, shell, nativeImage } = require('electron');
const { autoUpdater } = require('electron-updater');
const http = require('http');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); process.exit(0); }

const SERVER_PORT = 3000;

function startServer() {
  try {
    process.env.PORT = SERVER_PORT;
    require('../server.js');
    console.log('[App] Server started on port', SERVER_PORT);
  } catch(e) { console.error('[App] Server error:', e.message); }
}

function waitForServer(callback, attempts) {
  attempts = attempts || 0;
  if (attempts > 30) { callback(false); return; }
  http.get('http://localhost:' + SERVER_PORT + '/auth/status', function() {
    callback(true);
  }).on('error', function() {
    setTimeout(function() { waitForServer(callback, attempts + 1); }, 300);
  });
}

var displayWin = null;
var editorWin  = null;
var tray       = null;

function createDisplayWindow() {
  displayWin = new BrowserWindow({
    width: 1920, height: 1080,
    title: 'RF Assign — Display',
    backgroundColor: '#0a0a0a',
    webPreferences: { nodeIntegration: false, contextIsolation: true }
  });
  displayWin.loadURL('http://localhost:' + SERVER_PORT + '/display');
  displayWin.on('closed', function() { displayWin = null; });
}

function createEditorWindow() {
  editorWin = new BrowserWindow({
    width: 1400, height: 900,
    title: 'RF Assign — Editor',
    backgroundColor: '#0a0a0a',
    webPreferences: { nodeIntegration: false, contextIsolation: true }
  });
  editorWin.loadURL('http://localhost:' + SERVER_PORT + '/edit');
  editorWin.on('closed', function() { editorWin = null; });
}

// Focus-or-create: these must work whether or not the window is open, so the
// Window menu and tray can always bring Editor/Board back after a close
function openEditorWindow() {
  if (editorWin) { if (editorWin.isMinimized()) editorWin.restore(); editorWin.show(); editorWin.focus(); }
  else createEditorWindow();
}
function openDisplayWindow() {
  if (displayWin) { if (displayWin.isMinimized()) displayWin.restore(); displayWin.show(); displayWin.focus(); }
  else createDisplayWindow();
}

// Application menu: the default Electron Window menu only lists OPEN windows,
// so a closed Editor/Board was unreachable from the menu bar. These entries
// are always there and reopen the window if needed. editMenu also restores
// Cmd+C/V/X in the windows.
function buildAppMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    {
      label: 'Window',
      submenu: [
        { label: 'Editor',        accelerator: 'CmdOrCtrl+1', click: openEditorWindow },
        { label: 'Display Board', accelerator: 'CmdOrCtrl+2', click: openDisplayWindow },
        { type: 'separator' },
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' }
      ]
    }
  ]));
}

function createTray() {
  var icon = nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.setToolTip('RF Assign');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'RF Assign', enabled: false },
    { type: 'separator' },
    { label: 'Open Display', click: openDisplayWindow },
    { label: 'Open Editor',  click: openEditorWindow },
    { type: 'separator' },
    { label: 'Open in Browser', submenu: [
      { label: 'Display', click: function() { shell.openExternal('http://localhost:' + SERVER_PORT + '/display'); } },
      { label: 'Editor',  click: function() { shell.openExternal('http://localhost:' + SERVER_PORT + '/edit'); } }
    ]},
    { type: 'separator' },
    { label: 'Check for Updates', click: function() { safeCheck(); } },
    { type: 'separator' },
    { label: 'Quit', click: function() { app.quit(); } }
  ]));
  tray.on('click', openEditorWindow);
}

function inject(code) {
  var wins = [editorWin, displayWin].filter(Boolean);
  wins.forEach(function(win) {
    win.webContents.executeJavaScript(code).catch(function() {});
  });
}

function setupAutoUpdater() {
  autoUpdater.logger = require('electron-log');
  autoUpdater.logger.transports.file.level = 'info';
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.setFeedURL({
    provider: 'github',
    owner: 'rjeemerick-eng',
    repo: 'show-dashboard'
  });

  // Never start a new check while a download is in flight or an install is
  // staged: a second checkForUpdates() cancels Squirrel's staging proxy
  // mid-install, so "Restart & install" quits with nothing staged and the
  // app does not come back (hit live on 2026-12-10, v1.0.77 -> 1.2.0).
  var updateBusy = false;
  function safeCheck() {
    if (updateBusy) { console.log('[Updater] Check skipped — update in progress'); return; }
    autoUpdater.checkForUpdates();
  }
  safeCheck();
  // Hourly, not every 60s — GitHub rate-limits unauthenticated requests and a
  // once-a-minute check trips it, surfacing as "Error checking for updates".
  setInterval(safeCheck, 60 * 60 * 1000);
  var updateDownloaded = false;
  setInterval(function() {
    if (global.triggerUpdateCheck) {
      global.triggerUpdateCheck = false;
      safeCheck();
    }
    if (global.triggerInstall) {
      global.triggerInstall = false;
      if (updateDownloaded) {
        console.log('[Updater] Installing update now...');
        // A throw here (e.g. verification failed) would otherwise crash the
        // main process mid-service.
        try { autoUpdater.quitAndInstall(); }
        catch (e) { console.error('[Updater] quitAndInstall failed:', e.message); }
      } else {
        // /api/install-update fired before a download finished (or with no
        // update at all) — quitAndInstall here would just error out.
        console.log('[Updater] Install requested but no update downloaded — ignoring');
      }
    }
  }, 2000);

  // Versions come from our own release feed, but they land inside injected
  // JS string literals — strip anything that could terminate the literal.
  function safeVersion(v) {
    return String(v || '').replace(/[^0-9A-Za-z.+-]/g, '');
  }

  autoUpdater.on('checking-for-update', function() {
    console.log('[Updater] Checking for update...');
  });

  autoUpdater.on('update-available', function(info) {
    updateBusy = true;
    console.log('[Updater] Update available:', info.version);
    inject(
      '(function(){' +
      'var box=document.getElementById("update-inline");' +
      'var title=document.getElementById("update-inline-title");' +
      'var pctEl=document.getElementById("update-inline-pct");' +
      'if(box) box.style.display="block";' +
      'if(title) title.textContent="Update v' + safeVersion(info.version) + ' available — downloading";' +
      'if(pctEl) pctEl.textContent="0%";' +
      '})()'
    );
  });

  autoUpdater.on('download-progress', function(progress) {
    var pct = Math.round(progress.percent);
    console.log('[Updater] Download progress:', pct + '%');
    // The inline card's 4s fallback reveals the install button at 100% even
    // if update-downloaded never fires — let that button work too.
    if (pct >= 100) updateDownloaded = true;
    inject(
      '(function(){' +
      'var box=document.getElementById("update-inline");' +
      'if(box) box.style.display="block";' +
      'var bar=document.getElementById("update-inline-bar");' +
      'var barWrap=document.getElementById("update-inline-bar-wrap");' +
      'var pctEl=document.getElementById("update-inline-pct");' +
      'if(barWrap) barWrap.style.display="block";' +
      'if(bar) bar.style.width="' + pct + '%";' +
      'if(pctEl) pctEl.textContent="' + pct + '%";' +
      // At 100%, fallback: reveal install buttons in the inline card after 4s
      (pct >= 100 ?
      'if(!window.__updTimer) window.__updTimer=setTimeout(function(){' +
      'var t=document.getElementById("update-inline-title");' +
      'if(t) t.textContent="Update downloaded — ready to install";' +
      'var p=document.getElementById("update-inline-pct"); if(p) p.textContent="";' +
      'var w=document.getElementById("update-inline-bar-wrap"); if(w) w.style.display="none";' +
      'var a=document.getElementById("update-inline-actions"); if(a) a.style.display="flex";' +
      '},4000);'
      : '') +
      '})()'
    );
  });

  autoUpdater.on('update-downloaded', function(info) {
    console.log('[Updater] Update downloaded:', info.version);
    updateDownloaded = true;
    inject(
      '(function(){' +
      'if(window.__updTimer){clearTimeout(window.__updTimer);window.__updTimer=null;}' +
      'var box=document.getElementById("update-inline");' +
      'if(box) box.style.display="block";' +
      'var t=document.getElementById("update-inline-title");' +
      'if(t) t.textContent="Update v' + safeVersion(info.version) + ' downloaded — ready to install";' +
      'var p=document.getElementById("update-inline-pct"); if(p) p.textContent="";' +
      'var w=document.getElementById("update-inline-bar-wrap"); if(w) w.style.display="none";' +
      'var a=document.getElementById("update-inline-actions"); if(a) a.style.display="flex";' +
      '})()'
    );
    if (tray) {
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: 'Update v' + info.version + ' ready — click to install', click: function() { autoUpdater.quitAndInstall(); } },
        { type: 'separator' },
        { label: 'Open Display', click: openDisplayWindow },
        { label: 'Open Editor',  click: openEditorWindow },
        { type: 'separator' },
        { label: 'Quit', click: function() { app.quit(); } }
      ]));
    }
  });

  autoUpdater.on('update-not-available', function() {
    updateBusy = false;
    console.log('[Updater] Up to date');
  });

  autoUpdater.on('error', function(err) {
    updateBusy = false;
    console.error('[Updater] Error:', err.message);
  });
}

app.whenReady().then(function() {
  buildAppMenu();
  startServer();
  waitForServer(function(ready) {
    if (!ready) { console.error('[App] Server did not start'); return; }
    createEditorWindow();
    createDisplayWindow();
    createTray();
    setupAutoUpdater();
  });
});

app.on('window-all-closed', function(e) { e.preventDefault(); });
app.on('second-instance', openEditorWindow);
app.on('activate', function() { if(!editorWin) createEditorWindow(); });
