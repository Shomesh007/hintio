if (!process.windowsStore && require('electron-squirrel-startup')) {
    process.exit(0);
}

require('dotenv').config();

const { app, BrowserWindow, shell, ipcMain, dialog, nativeImage, safeStorage, net } = require('electron');
const { UpdateService } = require('./utils/updates');
const { isStoreDistribution, StoreUpdateService } = require('./utils/distribution');
const { refreshWindowsIcon } = require('./utils/windowsIcon');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const { createWindow } = require('./utils/window');
const { setupProviderRuntimeIpcHandlers, stopMacOSAudioCapture, sendToRenderer, clearRuntimeProviderSecrets } = require('./utils/providerRuntime');
const storage = require('./storage');
const { createUsageAnalytics, forgetInstallId, getInstallId } = require('./utils/usageAnalytics');
const { createPostHog } = require('./utils/posthog');
const posthogConfig = require('./utils/posthogConfig');
const { url: supabaseUrl } = require('./utils/supabaseConfig');
let recordUsage = null;
let posthog = null;
let analyticsFlushedOnQuit = false;
const { initTelegramBot, startPolling, stopPolling } = require('./utils/telegramBot');
const { enforceIpcRateLimit } = require('./utils/abuseProtection');
const { sanitizeText, ensureSafeUrl, ensureFilePath, ensureSafeFilename, ensurePlainObject } = require('./utils/inputValidation');

let updateService = null;

const providerSessionRef = { current: null };
let mainWindow = null;
let telegramPollingActive = false;
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
    });
}

const IPC_RATE_POLICIES = {
    historyRead: {
        windowMs: 60 * 1000,
        max: 45,
        blockDurationMs: 2 * 60 * 1000,
        message: 'Too many history requests. Please slow down.',
    },
    parseDocument: {
        windowMs: 60 * 1000,
        max: 12,
        blockDurationMs: 2 * 60 * 1000,
        message: 'Too many document parse requests. Please slow down.',
    },
    openFileDialog: {
        windowMs: 60 * 1000,
        max: 20,
        blockDurationMs: 60 * 1000,
        message: 'Too many file picker requests. Please slow down.',
    },
};

function createMainWindow() {
    let windowsIcon;
    if (process.platform === 'win32' && app.isPackaged && !isStoreDistribution(app)) {
        try {
            windowsIcon = refreshWindowsIcon({
                executable: app.getPath('exe'),
                desktop: app.getPath('desktop'),
                appData: app.getPath('appData'),
                shell,
            });
            if (windowsIcon) app.setAppUserModelId(windowsIcon.appId);
        } catch (error) {
            console.warn('[Hintio] Windows icon refresh failed:', error.message);
        }
    }
    mainWindow = createWindow(sendToRenderer, providerSessionRef);
    if (windowsIcon) {
        mainWindow.setAppDetails({ appId: windowsIcon.appId, appIconPath: windowsIcon.iconPath, appIconIndex: 0 });
    }
    return mainWindow;
}

const LEGACY_UNINSTALL_KEY_CANDIDATES = ['GSV', 'CheatingDaddy', 'Cheating-Daddy', 'Cheating Daddy', 'cheating-daddy'];
const LEGACY_INSTALL_PATH_PATTERN = /appdata\\local\\(?:gsv|cheatingdaddy|cheating-daddy|cheating daddy)\\update\.exe/i;

function queryWindowsRegistry(args) {
    try {
        return execFileSync('reg', args, {
            encoding: 'utf8',
            windowsHide: true,
        });
    } catch (error) {
        return '';
    }
}

function extractRegistryValue(regQueryOutput, keyName) {
    if (!regQueryOutput) return '';
    const escapedKeyName = keyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matcher = new RegExp(`^\\s*${escapedKeyName}\\s+REG_\\w+\\s+(.+)$`, 'im');
    const match = regQueryOutput.match(matcher);
    return match?.[1]?.trim() || '';
}

function cleanupLegacyWindowsUninstallEntries() {
    if (process.platform !== 'win32') return;

    const uninstallRoot = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';

    for (const keyName of LEGACY_UNINSTALL_KEY_CANDIDATES) {
        const keyPath = `${uninstallRoot}\\${keyName}`;
        const keyDetails = queryWindowsRegistry(['query', keyPath]);
        if (!keyDetails) continue;

        const displayName = extractRegistryValue(queryWindowsRegistry(['query', keyPath, '/v', 'DisplayName']), 'DisplayName');
        const publisher = extractRegistryValue(queryWindowsRegistry(['query', keyPath, '/v', 'Publisher']), 'Publisher');
        const uninstallString = extractRegistryValue(queryWindowsRegistry(['query', keyPath, '/v', 'UninstallString']), 'UninstallString');
        const isKnownLegacyPublisher = /sohzm/i.test(publisher);
        const isKnownLegacyName = /(gsv|cheating\s*daddy|cheating-daddy|cheatingdaddy)/i.test(displayName || keyName);
        const isKnownLegacyInstallPath = LEGACY_INSTALL_PATH_PATTERN.test(uninstallString);

        if (!isKnownLegacyPublisher && !isKnownLegacyName && !isKnownLegacyInstallPath) {
            continue;
        }

        const deleteResult = queryWindowsRegistry(['delete', keyPath, '/f']);
        if (deleteResult) {
            console.log(`Removed legacy uninstall entry: ${keyPath}`);
        }
    }
}

function setupUpdateNotices() {
    const Service = isStoreDistribution(app) ? StoreUpdateService : UpdateService;
    updateService = new Service({
        app,
        cachePath: path.join(app.getPath('userData'), 'updates', 'policy-cache.json'),
        minimumVersion: require('../update-policy.json').minimumSupportedVersion,
        includePreviews: require('../package.json').hintioUpdateChannel === 'preview',
        notify: state => sendToRenderer('updates:state', state),
        openExternal: url => shell.openExternal(url),
    });
    ipcMain.handle('updates:get-state', () => updateService.getState());
    ipcMain.handle('updates:check', () => updateService.check());
    ipcMain.handle('updates:open-installer', () => updateService.openInstaller());
    const checkTimer = setTimeout(() => updateService.check(), 1000);
    checkTimer.unref();
    const periodicCheck = setInterval(() => updateService.check(), 60 * 60 * 1000);
    periodicCheck.unref();
}

app.whenReady().then(async () => {
    if (!hasSingleInstanceLock) return;

    if (!isStoreDistribution(app)) cleanupLegacyWindowsUninstallEntries();
    else {
        const directory = path.join(app.getPath('userData'), 'hintio-config');
        storage.configureStorageRoot(directory);
        try {
            storage.configureProtection(await require('./utils/protectedStorage').openProtectedStorage(directory, safeStorage));
        } catch {
            dialog.showErrorBox(
                'Hintio data protection',
                'Local records could not be unlocked. Existing data was left unchanged. Contact admin@builtbygsv.in.'
            );
            app.quit();
            return;
        }
    }

    // Initialize storage (checks version, resets if needed)
    try {
        storage.initializeStorage();
    } catch {
        dialog.showErrorBox(
            'Hintio local data',
            'Local records could not be opened safely. Existing data was left unchanged. Contact admin@builtbygsv.in.'
        );
        app.quit();
        return;
    }

    // Initialize Telegram bot if credentials are available
    const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
    const telegramUserId = process.env.TELEGRAM_USER_ID ? parseInt(process.env.TELEGRAM_USER_ID, 10) : null;
    if (telegramToken) {
        const botInitialized = initTelegramBot(telegramToken, telegramUserId, sendToRenderer);
        if (botInitialized) {
            startPolling(
                2000,
                (base64, caption, metadata) => {
                    if (mainWindow) {
                        mainWindow.webContents.send('telegram-image-received', {
                            base64: base64,
                            caption: caption,
                            metadata: metadata,
                        });
                    }
                },
                (text, metadata) => {
                    if (mainWindow) {
                        mainWindow.webContents.send('telegram-text-received', {
                            text: text,
                            metadata: metadata,
                        });
                    }
                }
            );
            telegramPollingActive = true;
            console.log('[Telegram] Integration initialized and polling started');
        }
    } else {
        console.log('[Telegram] No bot token configured, Telegram integration disabled');
    }

    // Trigger screen recording permission prompt on macOS if not already granted
    if (process.platform === 'darwin') {
        const { desktopCapturer } = require('electron');
        desktopCapturer.getSources({ types: ['screen'] }).catch(() => {});
    }

    recordUsage = createUsageAnalytics({
        storage,
        endpoint: app.isPackaged ? `${supabaseUrl.replace(/\/$/, '')}/functions/v1/product-analytics` : process.env.HINTIO_ANALYTICS_URL,
        version: app.getVersion(),
        distribution: isStoreDistribution(app) ? 'store' : 'installer',
        linkInstallId: Boolean(posthogConfig.key),
    });
    posthog = createPostHog({
        apiKey: posthogConfig.key,
        host: posthogConfig.host,
        isEnabled: () => storage.getPreferences().usageAnalytics === true,
        getDistinctId: () => {
            const id = getInstallId(storage.getConfigDir());
            return id ? `install_${id}` : null;
        },
        version: app.getVersion(),
        distribution: isStoreDistribution(app) ? 'store' : 'installer',
        // Chromium's network stack: uses system proxy settings and connects faster than Node's fetch here.
        fetchImpl: (url, init) => net.fetch(url, init),
    });
    const fromMainWindow = event => event.sender === mainWindow?.webContents && event.senderFrame === event.sender.mainFrame;
    ipcMain.handle('analytics:record', (event, name, value) => {
        if (!fromMainWindow(event)) return;
        void recordUsage(name, value);
        if (name === 'session_started') posthog.capture(name, { audio_mode: storage.getPreferences().audioMode });
        else posthog.capture(name, typeof value === 'string' ? { value } : {});
    });
    // Journey events with short labels and numbers only (see utils/posthog.js).
    ipcMain.handle('analytics:track', (event, name, properties) => {
        if (fromMainWindow(event)) posthog.capture(name, properties);
    });
    ipcMain.on('view-changed', (event, view) => {
        if (fromMainWindow(event) && typeof view === 'string') posthog.capture('$screen', { $screen_name: view });
    });
    const firstLaunch = !fs.existsSync(path.join(storage.getConfigDir(), 'usage-analytics-id'));
    void recordUsage('app_launched');
    posthog.capture('app_opened', { first_launch: firstLaunch });

    createMainWindow();
    setupUpdateNotices();
    setupProviderRuntimeIpcHandlers(providerSessionRef, {
        assertSessionAllowed: async () => {
            await updateService.assertSessionAllowed();
            if (!storage.getConfig().cloudConsent)
                throw new Error('Cloud processing consent is required. Complete the privacy step before starting a session.');
        },
    });
    setupStorageIpcHandlers();
    setupGeneralIpcHandlers();
});

app.on('window-all-closed', () => {
    stopMacOSAudioCapture();
    if (process.platform !== 'darwin') {
        app.quit();
    }
});

app.on('before-quit', event => {
    // Send the exit and anything still queued before the app closes (at most 4 seconds).
    if (posthog && !analyticsFlushedOnQuit) {
        analyticsFlushedOnQuit = true;
        event.preventDefault();
        posthog.shutdown('quit').finally(() => app.quit());
        return;
    }
    stopMacOSAudioCapture();
    if (telegramPollingActive) {
        stopPolling();
        telegramPollingActive = false;
    }
    clearRuntimeProviderSecrets();
    try {
        const creds = storage.getCredentials();
        if ((creds.cloudToken || '').trim()) {
            storage.clearProviderSecrets();
        }
    } catch (error) {
        console.error('Failed to clear provider secrets on quit:', error);
    }
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
    }
});

function setupStorageIpcHandlers() {
    // ============ CONFIG ============
    ipcMain.handle('storage:get-config', async () => {
        try {
            return { success: true, data: storage.getConfig() };
        } catch (error) {
            console.error('Error getting config:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:set-config', async (event, config) => {
        try {
            storage.setConfig(config);
            return { success: true };
        } catch (error) {
            console.error('Error setting config:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:update-config', async (event, key, value) => {
        try {
            storage.updateConfig(key, value);
            return { success: true };
        } catch (error) {
            console.error('Error updating config:', error);
            return { success: false, error: error.message };
        }
    });

    // ============ CREDENTIALS ============
    ipcMain.handle('storage:get-credentials', async () => {
        try {
            return { success: true, data: storage.getCredentials() };
        } catch (error) {
            console.error('Error getting credentials:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:set-credentials', async (event, credentials) => {
        try {
            storage.setCredentials(credentials);
            return { success: true };
        } catch (error) {
            console.error('Error setting credentials:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:clear-provider-secrets', async () => {
        try {
            storage.clearProviderSecrets();
            return { success: true };
        } catch (error) {
            console.error('Error clearing provider secrets:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:get-api-key', async () => {
        try {
            return { success: true, data: storage.getApiKey() };
        } catch (error) {
            console.error('Error getting API key:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:set-api-key', async (event, apiKey) => {
        try {
            storage.setApiKey(apiKey);
            return { success: true };
        } catch (error) {
            console.error('Error setting API key:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:get-groq-api-key', async () => {
        try {
            return { success: true, data: storage.getGroqApiKey() };
        } catch (error) {
            console.error('Error getting Groq API key:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:set-groq-api-key', async (event, groqApiKey) => {
        try {
            storage.setGroqApiKey(groqApiKey);
            return { success: true };
        } catch (error) {
            console.error('Error setting Groq API key:', error);
            return { success: false, error: error.message };
        }
    });

    // ============ AZURE SPEECH (STT) + GEMINI MODEL ============
    ipcMain.handle('storage:get-azure-api-key', async () => {
        try {
            return { success: true, data: storage.getAzureApiKey() };
        } catch (error) {
            console.error('Error getting Azure API key:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:set-azure-api-key', async (event, azureApiKey) => {
        try {
            storage.setAzureApiKey(azureApiKey);
            return { success: true };
        } catch (error) {
            console.error('Error setting Azure API key:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:get-azure-endpoint', async () => {
        try {
            return { success: true, data: storage.getAzureEndpoint() };
        } catch (error) {
            console.error('Error getting Azure endpoint:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:set-azure-endpoint', async (event, azureEndpoint) => {
        try {
            storage.setAzureEndpoint(azureEndpoint);
            return { success: true };
        } catch (error) {
            console.error('Error setting Azure endpoint:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:get-gemini-model', async () => {
        try {
            return { success: true, data: storage.getGeminiModel() };
        } catch (error) {
            console.error('Error getting Gemini model:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:set-gemini-model', async (event, geminiModel) => {
        try {
            storage.setGeminiModel(geminiModel);
            return { success: true };
        } catch (error) {
            console.error('Error setting Gemini model:', error);
            return { success: false, error: error.message };
        }
    });

    // ============ PREFERENCES ============
    ipcMain.handle('storage:get-preferences', async () => {
        try {
            return { success: true, data: storage.getPreferences() };
        } catch (error) {
            console.error('Error getting preferences:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:set-preferences', async (event, preferences) => {
        try {
            storage.setPreferences(preferences);
            if (process.platform === 'win32' && typeof preferences.hideFromTaskbar === 'boolean') {
                mainWindow?.setSkipTaskbar(preferences.hideFromTaskbar);
            }
            return { success: true };
        } catch (error) {
            console.error('Error setting preferences:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:update-preference', async (event, key, value) => {
        try {
            storage.updatePreference(key, value);
            if (key === 'usageAnalytics' && value === false) {
                posthog?.discard();
                forgetInstallId(storage.getConfigDir());
            }
            if (process.platform === 'win32' && key === 'hideFromTaskbar') {
                mainWindow?.setSkipTaskbar(value);
            }
            return { success: true };
        } catch (error) {
            console.error('Error updating preference:', error);
            return { success: false, error: error.message };
        }
    });

    // ============ KEYBINDS ============
    ipcMain.handle('storage:get-keybinds', async () => {
        try {
            return { success: true, data: storage.getKeybinds() };
        } catch (error) {
            console.error('Error getting keybinds:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:set-keybinds', async (event, keybinds) => {
        try {
            storage.setKeybinds(keybinds);
            return { success: true };
        } catch (error) {
            console.error('Error setting keybinds:', error);
            return { success: false, error: error.message };
        }
    });

    // ============ HISTORY ============
    ipcMain.handle('storage:get-all-sessions', async event => {
        try {
            enforceIpcRateLimit(event, 'storage.get-all-sessions', IPC_RATE_POLICIES.historyRead);
            return { success: true, data: storage.getAllSessions() };
        } catch (error) {
            console.error('Error getting sessions:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:get-session', async (event, sessionId) => {
        try {
            enforceIpcRateLimit(event, 'storage.get-session', IPC_RATE_POLICIES.historyRead);
            return { success: true, data: storage.getSession(sessionId) };
        } catch (error) {
            console.error('Error getting session:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:save-session', async (event, sessionId, data) => {
        try {
            storage.saveSession(sessionId, data);
            return { success: true };
        } catch (error) {
            console.error('Error saving session:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:delete-session', async (event, sessionId) => {
        try {
            storage.deleteSession(sessionId);
            return { success: true };
        } catch (error) {
            console.error('Error deleting session:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:delete-all-sessions', async () => {
        try {
            storage.deleteAllSessions();
            return { success: true };
        } catch (error) {
            console.error('Error deleting all sessions:', error);
            return { success: false, error: error.message };
        }
    });

    // ============ LIMITS ============
    ipcMain.handle('storage:get-today-limits', async () => {
        try {
            return { success: true, data: storage.getTodayLimits() };
        } catch (error) {
            console.error('Error getting today limits:', error);
            return { success: false, error: error.message };
        }
    });

    // ============ VOICE PROFILE ============
    ipcMain.handle('storage:get-voice-profile', async () => {
        try {
            return { success: true, data: storage.getVoiceProfile() };
        } catch (error) {
            console.error('Error getting voice profile:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:save-voice-profile', async (event, profile) => {
        try {
            storage.saveVoiceProfile(profile);
            return { success: true };
        } catch (error) {
            console.error('Error saving voice profile:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('storage:delete-voice-profile', async () => {
        try {
            storage.deleteVoiceProfile();
            return { success: true };
        } catch (error) {
            console.error('Error deleting voice profile:', error);
            return { success: false, error: error.message };
        }
    });

    // ============ CLEAR ALL ============
    ipcMain.handle('storage:clear-all', async () => {
        try {
            storage.clearAllData();
            return { success: true };
        } catch (error) {
            console.error('Error clearing all data:', error);
            return { success: false, error: error.message };
        }
    });
}

function setupGeneralIpcHandlers() {
    ipcMain.handle('get-app-version', async () => {
        return app.getVersion();
    });

    ipcMain.handle('quit-application', async event => {
        try {
            stopMacOSAudioCapture();
            app.quit();
            return { success: true };
        } catch (error) {
            console.error('Error quitting application:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('open-external', async (event, url) => {
        try {
            const safeUrl = ensureSafeUrl(url, {
                fieldName: 'external URL',
                protocols: ['https:', 'http:', 'mailto:'],
                allowLocalhost: false,
            });
            await shell.openExternal(recordUsage ? recordUsage.linkUrl(safeUrl) : safeUrl);
            return { success: true };
        } catch (error) {
            console.error('Error opening external URL:', error);
            return { success: false, error: error.message };
        }
    });

    // Debug logging from renderer
    ipcMain.on('log-message', (event, msg) => {
        const safeMessage = sanitizeText(String(msg || ''), {
            fieldName: 'log message',
            maxLength: 3000,
            allowEmpty: true,
        });
        console.log(safeMessage);
    });

    // Open a native file picker filtered to PDF / DOCX
    ipcMain.handle('open-file-dialog', async (event, options) => {
        enforceIpcRateLimit(event, 'system.open-file-dialog', IPC_RATE_POLICIES.openFileDialog);
        const safeOptions = {
            title: 'Select Document',
            filters: [{ name: 'Documents', extensions: ['pdf', 'docx'] }],
            properties: ['openFile'],
        };
        if (options && typeof options.title === 'string' && options.title.trim()) {
            safeOptions.title = sanitizeText(options.title, { fieldName: 'dialog title', maxLength: 80, multiline: false });
        }

        const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, safeOptions);
        if (canceled || filePaths.length === 0) return null;
        return filePaths[0];
    });

    // Parse PDF or DOCX and return raw text
    ipcMain.handle('parse-document', async (event, filePath) => {
        enforceIpcRateLimit(event, 'system.parse-document', IPC_RATE_POLICIES.parseDocument);
        return require('./utils/documentImport').parseDocument(filePath);
    });

    ipcMain.handle('save-text-file', async (event, payload = {}) => {
        try {
            ensurePlainObject(payload, 'save-text-file payload');
            const text = sanitizeText(String(payload.text || ''), { fieldName: 'export text', maxLength: 2 * 1024 * 1024, allowEmpty: true });
            const defaultName = ensureSafeFilename(payload.defaultName, 'session-export.txt');

            const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
                title: 'Save Session Export',
                defaultPath: defaultName,
                filters: [
                    { name: 'Text Files', extensions: ['txt'] },
                    { name: 'All Files', extensions: ['*'] },
                ],
                properties: ['createDirectory', 'showOverwriteConfirmation'],
            });

            if (canceled || !filePath) {
                return { success: false, canceled: true };
            }

            fs.writeFileSync(filePath, text, 'utf8');
            return { success: true, filePath };
        } catch (error) {
            console.error('Error saving text file:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('send-telegram-image', async (event, payload = {}) => {
        try {
            ensurePlainObject(payload, 'send-telegram-image payload');

            const base64Image = String(payload.base64 || '').trim();
            if (!base64Image) {
                return { success: false, error: 'Missing image data' };
            }

            const caption = sanitizeText(String(payload.caption || 'Telegram image analysis'), {
                fieldName: 'image caption',
                maxLength: 500,
                multiline: true,
            });

            const buffer = Buffer.from(base64Image, 'base64');
            if (!buffer || buffer.length < 500) {
                return { success: false, error: 'Invalid image data' };
            }

            // Use the standard image analysis pipeline via providerRuntime
            // This will leverage existing send-image-content handler
            if (mainWindow && mainWindow.webContents) {
                // Forward to renderer to use existing image analysis
                mainWindow.webContents.send('telegram-image-received', {
                    base64: base64Image,
                    caption: caption,
                    metadata: payload.metadata || {},
                });
                return { success: true, message: 'Image forwarded for analysis' };
            }

            return { success: false, error: 'Main window not available' };
        } catch (error) {
            console.error('Error handling telegram image:', error);
            return { success: false, error: error.message };
        }
    });
}
