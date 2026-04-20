const { ipcRenderer } = require('electron');

class FlashforgeMonitorGUI {
    constructor() {
        this.isMonitoring = false;
        this.isModelOperationInProgress = false;
        this.lastConnectionState = false;
        this._isConnecting = false;
        this.isDeviceDiscoveryInProgress = false;
        this.discoveredDevices = [];
        this._loadedModels = [];
        this.initializeTheme();
        this.initializeEventListeners();
        this.loadSettings();
        this.renderModelList([]);
        this.renderDiscoveredDevices([]);
        this.updateButtonStates();
        this.updateModelControls(false);
    }

    initializeTheme() {
        // Load saved theme or default to dark
        const savedTheme = localStorage.getItem('flashforge-theme') || 'dark';
        this.setTheme(savedTheme);
    }

    setTheme(theme) {
        const root = document.documentElement;
        const normalizedTheme = theme === 'light' ? 'light' : 'dark';

        root.classList.toggle('dark', normalizedTheme === 'dark');
        root.classList.toggle('light', normalizedTheme === 'light');

        localStorage.setItem('flashforge-theme', normalizedTheme);
    }

    toggleTheme() {
        const isDark = document.documentElement.classList.contains('dark');
        this.setTheme(isDark ? 'light' : 'dark');
    }

    initializeEventListeners() {
        // Window controls
        document.getElementById('minimizeBtn').addEventListener('click', () => ipcRenderer.invoke('window-minimize'));
        document.getElementById('maximizeBtn').addEventListener('click', () => ipcRenderer.invoke('window-maximize'));
        document.getElementById('closeBtn').addEventListener('click', () => ipcRenderer.invoke('window-close'));

        // Theme toggle
        document.getElementById('themeToggle').addEventListener('click', () => this.toggleTheme());
        
        // Connection settings
        document.getElementById('testConnectionBtn').addEventListener('click', () => this.testConnection());
        document.getElementById('refreshStatusBtn').addEventListener('click', () => this.refreshStatus());
        document.getElementById('toggleMonitoringBtn').addEventListener('click', () => this.toggleMonitoring());
        document.getElementById('discoverDevicesBtn').addEventListener('click', () => this.discoverDevices());
        document.getElementById('discoveredDevices').addEventListener('click', (event) => this.handleDiscoveredDeviceClick(event));
        document.getElementById('closeDeviceDiscoveryModalBtn').addEventListener('click', () => this.closeDeviceDiscoveryModal());
        document.getElementById('closeDeviceDiscoveryModalFooterBtn').addEventListener('click', () => this.closeDeviceDiscoveryModal());
        document.getElementById('deviceDiscoveryModal').addEventListener('click', (event) => this.handleDiscoveryModalBackdropClick(event));
        document.addEventListener('keydown', (event) => this.handleGlobalKeydown(event));

        // Print control buttons
        document.getElementById('startPrintBtn').addEventListener('click', () => this.sendPrintCommand('M24'));
        document.getElementById('pausePrintBtn').addEventListener('click', () => this.sendPrintCommand('M25'));
        document.getElementById('stopPrintBtn').addEventListener('click', () => this.sendPrintCommand('M26'));

        // Model management buttons
        document.getElementById('refreshModelsBtn').addEventListener('click', () => this.refreshModels());
        document.getElementById('uploadModelBtn').addEventListener('click', () => this.openModelFilePicker());
        document.getElementById('modelFileInput').addEventListener('change', (event) => this.handleModelFileSelected(event));
        document.getElementById('printerModelsList').addEventListener('click', (event) => this.handleModelListClick(event));
        document.getElementById('modelSearchInput').addEventListener('input', () => this.renderModelList(this._loadedModels));

        // Print confirmation modal
        document.getElementById('closePrintConfirmModalBtn').addEventListener('click', () => this.closePrintConfirmModal());
        document.getElementById('printConfirmCancelBtn').addEventListener('click', () => this.closePrintConfirmModal());
        document.getElementById('printConfirmStartBtn').addEventListener('click', () => this.confirmPrint());
        document.getElementById('printConfirmModal').addEventListener('click', (event) => this.handlePrintConfirmBackdropClick(event));

        // Connection error modal
        document.getElementById('closeConnectionErrorModalBtn').addEventListener('click', () => this.closeConnectionErrorModal());
        document.getElementById('connectionErrorDismissBtn').addEventListener('click', () => this.closeConnectionErrorModal());
        document.getElementById('connectionErrorModal').addEventListener('click', (event) => {
            if (event.target === event.currentTarget) this.closeConnectionErrorModal();
        });

        // Save settings when changed
        document.getElementById('printerIp').addEventListener('change', () => this.saveSettings());
        document.getElementById('printerPort').addEventListener('change', () => this.saveSettings());
        document.getElementById('updateInterval').addEventListener('change', () => this.saveSettings());
        document.getElementById('printerCheckCode').addEventListener('change', () => this.saveSettings());

        // Listen for status updates from main process
        ipcRenderer.on('status-update', (event, status) => {
            this.updateStatusDisplay(status);
        });
    }

    getConnectionSettings() {
        return {
            ip: document.getElementById('printerIp').value.trim(),
            port: parseInt(document.getElementById('printerPort').value) || 8899,
            interval: parseInt(document.getElementById('updateInterval').value) || 5,
            checkCode: document.getElementById('printerCheckCode').value.trim()
        };
    }

    openDeviceDiscoveryModal() {
        const modal = document.getElementById('deviceDiscoveryModal');
        if (!modal) {
            return;
        }

        modal.classList.remove('hidden');
        modal.classList.add('flex');
        document.body.classList.add('overflow-hidden');
    }

    closeDeviceDiscoveryModal() {
        const modal = document.getElementById('deviceDiscoveryModal');
        if (!modal) {
            return;
        }

        modal.classList.add('hidden');
        modal.classList.remove('flex');
        document.body.classList.remove('overflow-hidden');
    }

    handleDiscoveryModalBackdropClick(event) {
        if (event.target && event.target.id === 'deviceDiscoveryModal') {
            this.closeDeviceDiscoveryModal();
        }
    }

    handleGlobalKeydown(event) {
        if (event.key !== 'Escape') {
            return;
        }

        const printModal = document.getElementById('printConfirmModal');
        if (printModal && !printModal.classList.contains('hidden')) {
            this.closePrintConfirmModal();
            return;
        }

        const modal = document.getElementById('deviceDiscoveryModal');
        if (!modal || modal.classList.contains('hidden')) {
            return;
        }

        this.closeDeviceDiscoveryModal();
    }

    setDeviceDiscoveryState(isSearching) {
        this.isDeviceDiscoveryInProgress = isSearching;

        const button = document.getElementById('discoverDevicesBtn');
        const status = document.getElementById('deviceDiscoveryStatus');

        if (!button || !status) {
            return;
        }

        button.disabled = isSearching;

        if (isSearching) {
            button.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Searching...';
            status.textContent = 'Scanning network for reachable printer endpoints...';
            return;
        }

        button.innerHTML = '<i class="fas fa-magnifying-glass"></i> Search Devices';

        if (!Array.isArray(this.discoveredDevices) || this.discoveredDevices.length === 0) {
            status.textContent = 'Search LAN/WAN targets and click a device to fill IP and port.';
        }
    }

    async discoverDevices() {
        if (this.isDeviceDiscoveryInProgress) {
            this.openDeviceDiscoveryModal();
            return;
        }

        this.openDeviceDiscoveryModal();
        const settings = this.getConnectionSettings();
        this.setDeviceDiscoveryState(true);
        this.addToLog('🔎 Searching for Flashforge devices...');

        try {
            const result = await ipcRenderer.invoke('discover-devices', {
                ip: settings.ip,
                port: settings.port
            });

            if (!result || !result.success) {
                this.discoveredDevices = [];
                this.renderDiscoveredDevices([]);
                this.addToLog(`❌ Device discovery failed: ${result && result.error ? result.error : 'Unknown error'}`);
                return;
            }

            const devices = Array.isArray(result.data) ? result.data : [];
            this.discoveredDevices = devices;
            this.renderDiscoveredDevices(devices);

            const onlineCount = devices.filter((device) => device.state === 'online').length;
            const reachableCount = devices.filter((device) => device.state === 'reachable').length;
            const autoDevice = devices.find((device) => device.state === 'online') || devices.find((device) => device.state === 'reachable');

            if (autoDevice) {
                this.applyDiscoveredDevice(autoDevice, true);
            }

            if (devices.length === 0) {
                this.addToLog('⚠️ Discovery finished with no reachable device targets');
            } else {
                this.addToLog(`✅ Discovery found ${devices.length} target(s) (${onlineCount} online, ${reachableCount} reachable)`);
            }
        } catch (error) {
            this.discoveredDevices = [];
            this.renderDiscoveredDevices([]);
            this.addToLog(`❌ Device discovery failed: ${error.message}`);
        } finally {
            this.setDeviceDiscoveryState(false);
        }
    }

    renderDiscoveredDevices(devices) {
        const listElement = document.getElementById('discoveredDevices');
        const statusElement = document.getElementById('deviceDiscoveryStatus');

        if (!listElement || !statusElement) {
            return;
        }

        if (!Array.isArray(devices) || devices.length === 0) {
            listElement.innerHTML = '';

            if (!this.isDeviceDiscoveryInProgress) {
                statusElement.textContent = 'Search LAN/WAN targets and click a device to fill IP and port.';
            }

            return;
        }

        statusElement.textContent = `${devices.length} device target(s) found. Click one to auto-fill the connection fields.`;

        listElement.innerHTML = devices.map((device, index) => {
            const machineName = this.escapeHtml(device.machine_name || device.machine_type || 'Flashforge Device');
            const endpoint = this.escapeHtml(`${device.ip}:${device.port}`);
            const mode = this.escapeHtml((device.mode || 'LAN').toUpperCase());
            const state = this.escapeHtml((device.state || 'unknown').toUpperCase());

            let stateClasses = 'text-slate-600 bg-slate-100 dark:text-slate-300 dark:bg-slate-700/70';
            if (device.state === 'online') {
                stateClasses = 'text-emerald-700 bg-emerald-100 dark:text-emerald-300 dark:bg-emerald-900/30';
            } else if (device.state === 'reachable') {
                stateClasses = 'text-amber-700 bg-amber-100 dark:text-amber-300 dark:bg-amber-900/30';
            } else if (device.state === 'offline') {
                stateClasses = 'text-rose-700 bg-rose-100 dark:text-rose-300 dark:bg-rose-900/30';
            }

            return `
                <button data-device-index="${index}" class="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/40 hover:bg-slate-100 dark:hover:bg-slate-800 text-left p-3 transition-colors">
                    <div class="flex items-center justify-between gap-3">
                        <p class="text-sm font-semibold text-slate-800 dark:text-slate-200 min-w-0 truncate">${machineName}</p>
                        <div class="flex items-center gap-1.5 shrink-0">
                            <span class="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300">${mode}</span>
                            <span class="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full ${stateClasses}">${state}</span>
                        </div>
                    </div>
                    <p class="mt-1 text-xs font-mono text-slate-600 dark:text-slate-300">${endpoint}</p>
                </button>
            `;
        }).join('');
    }

    handleDiscoveredDeviceClick(event) {
        const button = event.target.closest('button[data-device-index]');
        if (!button) {
            return;
        }

        const index = Number.parseInt(button.getAttribute('data-device-index'), 10);
        if (Number.isNaN(index) || !this.discoveredDevices[index]) {
            return;
        }

        this.applyDiscoveredDevice(this.discoveredDevices[index], false);
    }

    applyDiscoveredDevice(device, autoSelected = false) {
        if (!device || !device.ip || !device.port) {
            return;
        }

        document.getElementById('printerIp').value = device.ip;
        document.getElementById('printerPort').value = device.port;
        this.saveSettings();

        const mode = (device.mode || 'LAN').toUpperCase();
        const label = autoSelected ? 'Auto-selected' : 'Selected';
        this.addToLog(`📌 ${label} ${device.ip}:${device.port} (${mode}, ${device.state || 'unknown'})`);

        if (!autoSelected) {
            this.closeDeviceDiscoveryModal();
        }
    }

    async testConnection() {
        const settings = this.getConnectionSettings();
        
        if (!settings.ip) {
            this.addToLog('⚠️ Please enter a printer IP address');
            return;
        }

        this._isConnecting = true;
        this.updateButtonStates();

        this.addToLog(`🔍 Testing connection to ${settings.ip}:${settings.port}...`);
        
        try {
            const connected = await ipcRenderer.invoke('test-connection', settings);
            
            if (connected) {
                this.addToLog(`✅ Successfully connected to printer at ${settings.ip}:${settings.port}`);
                this.updateConnectionStatus(true);
                this.lastConnectionState = true;
                this.updateModelControls(true);
            } else {
                this.addToLog(`❌ Failed to connect to printer at ${settings.ip}:${settings.port}`);
                this.showConnectionErrorModal(`Could not connect to ${settings.ip}:${settings.port}`);
                this.updateConnectionStatus(false);
                this.lastConnectionState = false;
                this.updateModelControls(false);
            }
        } catch (error) {
            this.addToLog(`❌ Connection test failed: ${error.message}`);
            this.showConnectionErrorModal(error.message);
            this.updateConnectionStatus(false);
            this.lastConnectionState = false;
            this.updateModelControls(false);
        } finally {
            this._isConnecting = false;
            this.updateButtonStates();
        }
    }

    async refreshStatus() {
        const settings = this.getConnectionSettings();
        
        if (!settings.ip) {
            this.addToLog('⚠️ Please enter a printer IP address');
            return;
        }

        this.addToLog(`🔄 Refreshing printer status...`);
        
        try {
            const status = await ipcRenderer.invoke('get-status', settings);
            this.updateStatusDisplay(status);
            
            if (status.connected) {
                this.addToLog(`📊 Status updated successfully`);
            } else {
                this.addToLog(`❌ Could not retrieve status - printer not connected`);
            }
        } catch (error) {
            this.addToLog(`❌ Failed to get status: ${error.message}`);
        }
    }

    async toggleMonitoring() {
        const settings = this.getConnectionSettings();
        const button = document.getElementById('toggleMonitoringBtn');
        const icon = button.querySelector('i');
        
        if (!settings.ip) {
            this.addToLog('⚠️ Please enter a printer IP address');
            return;
        }

        if (this.isMonitoring) {
            // Stop monitoring
            try {
                await ipcRenderer.invoke('stop-monitoring');
                this.isMonitoring = false;
                button.innerHTML = '<i class="fas fa-play text-brand-100 mr-2"></i>Monitor';
                button.className = 'flex-1 bg-brand-600 hover:bg-brand-500 text-white font-semibold py-2.5 px-4 rounded-xl transition-all shadow-md shadow-brand-500/25 flex items-center justify-center gap-2';
                this.updateButtonStates();
                this.addToLog('⏹️ Continuous monitoring stopped');
            } catch (error) {
                this.addToLog(`❌ Failed to stop monitoring: ${error.message}`);
            }
        } else {
            // Start monitoring
            try {
                await ipcRenderer.invoke('start-monitoring', settings);
                this.isMonitoring = true;
                button.innerHTML = '<i class="fas fa-stop text-brand-100 mr-2"></i>Stop Monitor';
                button.className = 'flex-1 bg-red-600 hover:bg-red-500 text-white font-semibold py-2.5 px-4 rounded-xl transition-all shadow-md shadow-red-500/25 flex items-center justify-center gap-2';
                this.updateButtonStates();
                this.addToLog(`🚀 Started continuous monitoring (${settings.interval}s interval)`);
            } catch (error) {
                this.addToLog(`❌ Failed to start monitoring: ${error.message}`);
            }
        }

        // Update button states based on monitoring
        this.updateButtonStates();
    }

    updateButtonStates() {
        const refreshBtn = document.getElementById('refreshStatusBtn');
        refreshBtn.disabled = this.isMonitoring;

        // Connect button: only enabled when disconnected and not already connecting
        const connectBtn = document.getElementById('testConnectionBtn');
        if (connectBtn) {
            connectBtn.disabled = this.lastConnectionState || this.isMonitoring || this._isConnecting;
        }

        // Disable connection inputs when connected or monitoring
        const locked = this.lastConnectionState || this.isMonitoring || this._isConnecting;
        const connectionInputs = ['printerIp', 'printerPort', 'printerCheckCode'];
        connectionInputs.forEach(id => {
            const el = document.getElementById(id);
            if (el) el.disabled = locked;
        });

        // Disable Search Devices when connected or monitoring
        const discoverBtn = document.getElementById('discoverDevicesBtn');
        if (discoverBtn) discoverBtn.disabled = locked;
    }

    setModelOperationState(isBusy) {
        this.isModelOperationInProgress = isBusy;
        this.updateModelControls(this.lastConnectionState);
    }

    updateModelControls(connected) {
        const shouldDisable = !connected || this.isModelOperationInProgress;
        const topLevelButtons = ['refreshModelsBtn', 'uploadModelBtn'];

        topLevelButtons.forEach((buttonId) => {
            const button = document.getElementById(buttonId);
            if (button) {
                button.disabled = shouldDisable;
            }
        });

        document.querySelectorAll('.model-action-btn').forEach((button) => {
            button.disabled = shouldDisable;
        });
    }

    async sendPrintCommand(command) {
        const settings = this.getConnectionSettings();
        
        if (!settings.ip) {
            this.addToLog('⚠️ Please enter a printer IP address');
            return;
        }

        let commandName = '';
        switch (command) {
            case 'M24':
                commandName = 'Start Print';
                break;
            case 'M25':
                commandName = 'Pause Print';
                break;
            case 'M26':
                commandName = 'Stop Print';
                break;
            default:
                commandName = command;
        }

        this.addToLog(`📤 Sending command: ${commandName}`);
        
        try {
            const result = await ipcRenderer.invoke('send-print-command', { ...settings, command });
            
            if (result.success) {
                this.addToLog(`✅ Command executed successfully: ${commandName}`);
                // Refresh status after command
                setTimeout(() => this.refreshStatus(), 1000);
            } else {
                this.addToLog(`❌ Command failed: ${result.error}`);
            }
        } catch (error) {
            this.addToLog(`❌ Failed to send command: ${error.message}`);
        }
    }

    async getMachineInfo() {
        const settings = this.getConnectionSettings();
        
        if (!settings.ip) {
            this.addToLog('⚠️ Please enter a printer IP address');
            return;
        }

        this.addToLog(`📋 Getting machine info from ${settings.ip}:${settings.port}...`);
        
        try {
            const result = await ipcRenderer.invoke('get-machine-info', settings);
            
            if (result.success) {
                this.addToLog(`✅ Machine info retrieved successfully`);
                this.updateMachineInfo(result.data);
            } else {
                this.addToLog(`❌ Failed to get machine info: ${result.error}`);
            }
        } catch (error) {
            this.addToLog(`❌ Failed to get machine info: ${error.message}`);
        }
    }

    async getDetailedStatus() {
        const settings = this.getConnectionSettings();
        
        if (!settings.ip) {
            this.addToLog('⚠️ Please enter a printer IP address');
            return;
        }

        this.addToLog(`🔍 Getting detailed status from ${settings.ip}:${settings.port}...`);
        
        try {
            const result = await ipcRenderer.invoke('get-detailed-status', settings);
            
            if (result.success) {
                this.addToLog(`✅ Detailed status retrieved successfully`);
                this.updateDetailedStatus(result.data);
            } else {
                this.addToLog(`❌ Failed to get detailed status: ${result.error}`);
            }
        } catch (error) {
            this.addToLog(`❌ Failed to get detailed status: ${error.message}`);
        }
    }

    showModelListLoader() {
        const container = document.getElementById('printerModelsList');
        container.innerHTML = `
            <div class="flex flex-col items-center justify-center p-10 text-center">
                <svg class="h-10 w-10 mb-4" viewBox="0 0 50 50">
                    <circle cx="25" cy="25" r="20" fill="none" stroke="currentColor" stroke-width="4" class="text-slate-200 dark:text-slate-700"></circle>
                    <circle cx="25" cy="25" r="20" fill="none" stroke="currentColor" stroke-width="4" stroke-dasharray="80, 200" stroke-linecap="round" class="text-brand-500">
                        <animateTransform attributeName="transform" type="rotate" from="0 25 25" to="360 25 25" dur="1s" repeatCount="indefinite"/>
                    </circle>
                </svg>
                <p class="text-sm font-semibold text-slate-600 dark:text-slate-400">Loading models...</p>
                <p class="text-xs text-slate-400 dark:text-slate-500 mt-1">Fetching file list and thumbnails from printer</p>
            </div>
        `;
    }

    async refreshModels(silent = false) {
        const settings = this.getConnectionSettings();

        if (!settings.ip) {
            if (!silent) {
                this.addToLog('⚠️ Please enter a printer IP address');
            }
            return;
        }

        const loadBtn = document.getElementById('refreshModelsBtn');
        if (loadBtn) loadBtn.disabled = true;

        this.showModelListLoader();

        if (!silent) {
            this.addToLog('📂 Loading models from printer storage...');
        }

        try {
            const result = await ipcRenderer.invoke('list-models', settings);
            if (result.success) {
                const models = Array.isArray(result.data) ? result.data : [];
                this.renderModelList(models);
                if (!silent) {
                    const thumbnailCount = models.filter((model) => Boolean(model.thumbnail_data_url)).length;
                    this.addToLog(`✅ Loaded ${models.length} model(s) from printer (${thumbnailCount} with thumbnail)`);
                }
            } else {
                this.renderModelList([]);
                if (!silent) {
                    this.addToLog(`❌ Failed to load models: ${result.error}`);
                }
            }
        } catch (error) {
            this.renderModelList([]);
            if (!silent) {
                this.addToLog(`❌ Failed to load models: ${error.message}`);
            }
        }

        this.updateModelControls(this.lastConnectionState);
    }

    openModelFilePicker() {
        const settings = this.getConnectionSettings();
        if (!settings.ip) {
            this.addToLog('⚠️ Please enter a printer IP address');
            return;
        }

        const fileInput = document.getElementById('modelFileInput');
        fileInput.value = '';
        fileInput.click();
    }

    async handleModelFileSelected(event) {
        const selectedFile = event.target.files && event.target.files[0];
        if (!selectedFile) {
            return;
        }

        const filePath = selectedFile.path;
        if (!filePath) {
            this.addToLog('❌ Could not access the selected file path');
            return;
        }

        event.target.value = '';
        await this._doUpload(filePath, selectedFile.name);
    }

    async _doUpload(filePath, fileName) {
        const settings = this.getConnectionSettings();

        this.setModelOperationState(true);
        this.addToLog(`📤 Upload: ${fileName}`);

        try {
            const result = await ipcRenderer.invoke('upload-model', {
                ...settings,
                filePath,
                printAfterUpload: false
            });

            if (result.success) {
                this.addToLog(`✅ Uploaded ${result.model_name} (${result.bytes_uploaded} bytes)`);
                await this.refreshModels(true);
            } else {
                this.addToLog(`❌ Upload failed: ${result.error}`);
            }
        } catch (error) {
            this.addToLog(`❌ Upload failed: ${error.message}`);
        } finally {
            this.setModelOperationState(false);
        }
    }

    async _doUploadAndPrint(filePath, fileName, levelBeforePrint = false) {
        const settings = this.getConnectionSettings();

        this.setModelOperationState(true);
        this.addToLog(`📤 Upload & Print: ${fileName}`);

        try {
            const result = await ipcRenderer.invoke('upload-model', {
                ...settings,
                filePath,
                printAfterUpload: true,
                levelBeforePrint
            });

            if (result.success) {
                this.addToLog(`✅ Uploaded ${result.model_name} (${result.bytes_uploaded} bytes)`);
                this.addToLog(`🖨️ Print started for ${result.model_name}`);
                await this.refreshModels(true);
                setTimeout(() => this.refreshStatus(), 1000);
            } else {
                const partialMessage = result.uploaded ? ' (file uploaded, print not started)' : '';
                this.addToLog(`❌ Upload & Print failed: ${result.error}${partialMessage}`);
            }
        } catch (error) {
            this.addToLog(`❌ Upload & Print failed: ${error.message}`);
        } finally {
            this.setModelOperationState(false);
        }
    }

    _formatFileSize(bytes) {
        if (!bytes || bytes <= 0) return '--';
        const units = ['B', 'KB', 'MB', 'GB'];
        let i = 0;
        let size = bytes;
        while (size >= 1024 && i < units.length - 1) { size /= 1024; i++; }
        return `${size.toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
    }

    handleModelListClick(event) {
        const actionButton = event.target.closest('button[data-model-action]');
        if (!actionButton) {
            return;
        }

        const action = actionButton.getAttribute('data-model-action');
        const modelName = actionButton.getAttribute('data-model-name');

        if (!modelName) {
            return;
        }

        if (action === 'print') {
            const thumbnail = actionButton.getAttribute('data-model-thumbnail') || '';
            const size = actionButton.getAttribute('data-model-size') || '--';
            this.openPrintConfirmModal({
                name: modelName,
                display_name: modelName.replace(/^\/data\//, ''),
                size,
                thumbnail_data_url: thumbnail,
                source: 'printer'
            });
        }

        if (action === 'delete') {
            this.deleteModel(modelName);
        }
    }

    // ── Print Confirmation Modal ──────────────────────────────────────────

    openPrintConfirmModal(modelInfo) {
        this._pendingPrintModel = modelInfo;
        const modal = document.getElementById('printConfirmModal');

        // Thumbnail
        const thumbContainer = document.getElementById('printConfirmThumbnail');
        if (modelInfo.thumbnail_data_url) {
            thumbContainer.innerHTML = `<img src="${this.escapeHtmlAttribute(modelInfo.thumbnail_data_url)}" alt="thumbnail" class="h-full w-full object-cover">`;
        } else {
            thumbContainer.innerHTML = `<i class="fas fa-cube text-2xl text-slate-400"></i>`;
        }

        // Name & size
        document.getElementById('printConfirmName').textContent = modelInfo.display_name || modelInfo.name || '--';
        const sizeEl = document.getElementById('printConfirmSize');
        sizeEl.querySelector('span').textContent = modelInfo.size || '--';

        // Restore leveling checkbox state from localStorage
        const levelingCheckbox = document.getElementById('printLevelingCheckbox');
        levelingCheckbox.checked = localStorage.getItem('flashforge-leveling-before-print') === 'true';

        modal.classList.remove('hidden');
        modal.classList.add('flex');
        document.body.classList.add('overflow-hidden');
    }

    closePrintConfirmModal() {
        const modal = document.getElementById('printConfirmModal');
        modal.classList.add('hidden');
        modal.classList.remove('flex');
        document.body.classList.remove('overflow-hidden');
        this._pendingPrintModel = null;
    }

    showConnectionErrorModal(message) {
        document.getElementById('connectionErrorMessage').textContent = message;
        const modal = document.getElementById('connectionErrorModal');
        modal.classList.remove('hidden');
        modal.classList.add('flex');
        document.body.classList.add('overflow-hidden');
    }

    closeConnectionErrorModal() {
        const modal = document.getElementById('connectionErrorModal');
        modal.classList.add('hidden');
        modal.classList.remove('flex');
        document.body.classList.remove('overflow-hidden');
    }

    handlePrintConfirmBackdropClick(event) {
        if (event.target === event.currentTarget) {
            this.closePrintConfirmModal();
        }
    }

    async confirmPrint() {
        const modelInfo = this._pendingPrintModel;
        if (!modelInfo) return;

        const levelingCheckbox = document.getElementById('printLevelingCheckbox');
        const levelBeforePrint = levelingCheckbox.checked;
        localStorage.setItem('flashforge-leveling-before-print', String(levelBeforePrint));

        this.closePrintConfirmModal();

        if (modelInfo.source === 'upload') {
            await this._doUploadAndPrint(modelInfo.filePath, modelInfo.fileName, levelBeforePrint);
        } else {
            await this._doPrintModel(modelInfo.name, levelBeforePrint);
        }
    }

    async _doPrintModel(modelName, levelBeforePrint = false) {
        const settings = this.getConnectionSettings();

        if (!settings.ip) {
            this.addToLog('⚠️ Please enter a printer IP address');
            return;
        }

        this.setModelOperationState(true);
        this.addToLog(`🖨️ Starting print for ${modelName}...`);

        try {
            const result = await ipcRenderer.invoke('print-model', {
                ...settings,
                modelName,
                levelBeforePrint
            });

            if (result.success) {
                this.addToLog(`✅ Print started for ${modelName}`);
                setTimeout(() => this.refreshStatus(), 1000);
            } else {
                this.addToLog(`❌ Could not start print for ${modelName}: ${result.error}`);
            }
        } catch (error) {
            this.addToLog(`❌ Could not start print for ${modelName}: ${error.message}`);
        } finally {
            this.setModelOperationState(false);
        }
    }

    async deleteModel(modelName) {
        const settings = this.getConnectionSettings();

        if (!settings.ip) {
            this.addToLog('⚠️ Please enter a printer IP address');
            return;
        }

        const confirmed = window.confirm(`Delete model "${modelName}" from printer storage?`);
        if (!confirmed) {
            return;
        }

        this.setModelOperationState(true);
        this.addToLog(`🗑️ Deleting ${modelName} from printer...`);

        try {
            const result = await ipcRenderer.invoke('delete-model', {
                ...settings,
                modelName
            });

            if (result.success) {
                this.addToLog(`✅ Deleted ${modelName}`);
                await this.refreshModels(true);
            } else {
                this.addToLog(`❌ Could not delete ${modelName}: ${result.error}`);
            }
        } catch (error) {
            this.addToLog(`❌ Could not delete ${modelName}: ${error.message}`);
        } finally {
            this.setModelOperationState(false);
        }
    }

    renderModelList(models) {
        this._loadedModels = models;
        const searchWrapper = document.getElementById('modelSearchWrapper');
        const searchInput = document.getElementById('modelSearchInput');
        const hasModels = Array.isArray(models) && models.length > 0;

        if (searchWrapper) {
            searchWrapper.classList.toggle('hidden', !hasModels);
        }
        if (searchInput && !hasModels) {
            searchInput.value = '';
        }

        const filter = searchInput ? searchInput.value.trim().toLowerCase() : '';
        const filtered = hasModels && filter
            ? models.filter(m => (m.display_name || m.name || '').toLowerCase().includes(filter))
            : models;

        this._renderFilteredModels(filtered, hasModels ? models.length : 0);
    }

    _renderFilteredModels(models, totalCount) {
        const listElement = document.getElementById('printerModelsList');
        if (!listElement) {
            return;
        }

        if (!Array.isArray(models) || models.length === 0) {
            const isEmpty = totalCount === 0;
            listElement.innerHTML = `
                <div class="flex flex-col items-center justify-center p-10 text-center bg-slate-50 dark:bg-slate-800/20 rounded-2xl border border-dashed border-slate-200 dark:border-slate-700">
                    <div class="h-16 w-16 rounded-full bg-slate-100 dark:bg-slate-800 flex items-center justify-center mb-4 text-slate-400">
                        <i class="fas fa-${isEmpty ? 'ghost' : 'search'} text-2xl"></i>
                    </div>
                    <p class="text-sm font-bold text-slate-700 dark:text-slate-300">${isEmpty ? 'Storage Empty' : 'No matches'}</p>
                    <p class="text-xs text-slate-500 mt-1 max-w-xs">${isEmpty ? 'No models found on printer storage.' : 'No models match your search.'}</p>
                </div>
            `;
            this.updateModelControls(this.lastConnectionState);
            return;
        }

        listElement.innerHTML = models.map((model) => {
            const rawModelName = model.name || '';
            const modelName = this.escapeHtml(model.display_name || model.name || '--');
            const modelNameAttr = this.escapeHtmlAttribute(rawModelName);
            const modelSize = this.escapeHtml(model.size || '--');
            const modelThumbnail = model.thumbnail_data_url ? this.escapeHtmlAttribute(model.thumbnail_data_url) : '';
            const modelPreview = modelThumbnail
                ? `<img src="${modelThumbnail}" alt="${modelName} thumbnail" class="h-12 w-12 shrink-0 rounded-lg object-cover border border-slate-200 dark:border-slate-600 shadow-sm">`
                : `<div class="h-12 w-12 shrink-0 bg-white dark:bg-slate-700 text-brand-500 rounded-lg flex items-center justify-center shadow-sm border border-slate-100 dark:border-slate-600"><i class="fas fa-cube text-lg"></i></div>`;

            return `
                <div class="model-row rounded-xl p-4 flex flex-col md:flex-row md:items-start md:justify-between gap-4 mb-2 bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700/50 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors">
                    <div class="min-w-0 flex items-center gap-3">
                        ${modelPreview}
                        <div>
                            <p class="model-name font-semibold whitespace-normal break-words leading-snug text-sm md:text-base text-slate-800 dark:text-slate-200">${modelName}</p>
                            <p class="model-size text-xs text-slate-500 mt-0.5"><i class="fas fa-hdd mr-1 opacity-50"></i>${modelSize}</p>
                        </div>
                    </div>
                    <div class="flex items-center gap-2 shrink-0">
                        <button data-model-action="print" data-model-name="${modelNameAttr}" data-model-thumbnail="${modelThumbnail}" data-model-size="${modelSize}"
                                class="btn bg-brand-600 hover:bg-brand-500 text-white text-sm px-4 py-2 rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center shadow-sm hover:shadow-md">
                            <i class="fas fa-play mr-2 text-[10px]"></i>
                            Print
                        </button>
                    </div>
                </div>
            `;
        }).join('');

        this.updateModelControls(this.lastConnectionState);
    }

    escapeHtml(text) {
        return String(text).replace(/[&<>"']/g, (char) => {
            const map = {
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;'
            };

            return map[char] || char;
        });
    }

    escapeHtmlAttribute(text) {
        return this.escapeHtml(text);
    }

    parseTemperatureValue(rawTemperature) {
        if (rawTemperature === null || rawTemperature === undefined) {
            return null;
        }

        const match = String(rawTemperature).match(/-?\d+(?:\.\d+)?/);
        if (!match) {
            return null;
        }

        const parsed = Number.parseFloat(match[0]);
        return Number.isFinite(parsed) ? parsed : null;
    }

    parseProgressValue(rawProgress) {
        if (rawProgress === null || rawProgress === undefined) {
            return null;
        }

        const match = String(rawProgress).match(/-?\d+(?:\.\d+)?/);
        if (!match) {
            return null;
        }

        const parsed = Number.parseFloat(match[0]);
        return Number.isFinite(parsed) ? parsed : null;
    }

    clamp(value, min, max) {
        return Math.min(Math.max(value, min), max);
    }

    interpolateColor(fromRgb, toRgb, ratio) {
        const clampedRatio = this.clamp(ratio, 0, 1);
        const channels = fromRgb.map((fromChannel, index) => {
            const toChannel = toRgb[index];
            return Math.round(fromChannel + (toChannel - fromChannel) * clampedRatio);
        });

        return `rgb(${channels[0]}, ${channels[1]}, ${channels[2]})`;
    }

    toRgba(rgb, alpha) {
        return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
    }

    buildTemperatureTheme(temperatureValue, kind) {
        const profile = kind === 'bed'
            ? {
                spread: 14,
                colorStops: [
                    { at: 20, color: [22, 163, 74] },
                    { at: 45, color: [250, 204, 21] },
                    { at: 70, color: [249, 115, 22] },
                    { at: 100, color: [239, 68, 68] },
                    { at: 130, color: [185, 28, 28] }
                ]
            }
            : {
                spread: 18,
                colorStops: [
                    { at: 30, color: [22, 163, 74] },
                    { at: 55, color: [250, 204, 21] },
                    { at: 75, color: [249, 115, 22] },
                    { at: 95, color: [249, 75, 34] },
                    { at: 100, color: [239, 68, 68] },
                    { at: 140, color: [185, 28, 28] },
                    { at: 280, color: [127, 29, 29] }
                ]
            };

        const colorStops = profile.colorStops;

        const colorAtTemperature = (temperature) => {
            const minTemperature = colorStops[0].at;
            const maxTemperature = colorStops[colorStops.length - 1].at;
            const clampedTemperature = this.clamp(temperature, minTemperature, maxTemperature);

            for (let stopIndex = 1; stopIndex < colorStops.length; stopIndex += 1) {
                const left = colorStops[stopIndex - 1];
                const right = colorStops[stopIndex];

                if (clampedTemperature <= right.at) {
                    const localRatio = this.clamp((clampedTemperature - left.at) / (right.at - left.at), 0, 1);
                    return this.interpolateColor(left.color, right.color, localRatio);
                }
            }

            const lastStop = colorStops[colorStops.length - 1];
            return this.interpolateColor(lastStop.color, lastStop.color, 1);
        };

        const startColor = colorAtTemperature(temperatureValue - profile.spread);
        const midColor = colorAtTemperature(temperatureValue);
        const endColor = colorAtTemperature(temperatureValue + profile.spread);

        const shadowColorHex = colorAtTemperature(temperatureValue + profile.spread * 0.6)
            .replace('rgb(', '')
            .replace(')', '')
            .split(',')
            .map((channel) => Number.parseInt(channel.trim(), 10));

        return {
            background: `linear-gradient(135deg, ${startColor} 0%, ${midColor} 55%, ${endColor} 100%)`,
            shadow: `0 16px 28px ${this.toRgba(shadowColorHex, 0.32)}`
        };
    }

    updateTemperatureCard(cardId, valueElementId, rawTemperature, kind) {
        const cardElement = document.getElementById(cardId);
        const valueElement = document.getElementById(valueElementId);

        if (!cardElement || !valueElement) {
            return;
        }

        const temperatureValue = this.parseTemperatureValue(rawTemperature);
        if (temperatureValue === null) {
            valueElement.textContent = '--';
            cardElement.style.removeProperty('background');
            cardElement.style.removeProperty('box-shadow');
            return;
        }

        valueElement.textContent = `${Math.round(temperatureValue)}`;

        const theme = this.buildTemperatureTheme(temperatureValue, kind);
        cardElement.style.background = theme.background;
        cardElement.style.boxShadow = theme.shadow;
    }

    updateStatusDisplay(status) {
        const wasConnected = this.lastConnectionState;

        // Update temperature displays
        this.updateTemperatureCard('bedTempCard', 'bedTemp', status.bed_temp, 'bed');
        this.updateTemperatureCard('nozzleTempCard', 'nozzleTemp', status.nozzle_temp, 'nozzle');
        const progressValue = this.parseProgressValue(status.progress);
        document.getElementById('printProgress').textContent = progressValue === null ? '--' : progressValue.toFixed(1);
        const layersEl = document.getElementById('printLayers');
        if (status.current_layer != null && status.total_layers != null) {
            layersEl.textContent = `Layer: ${status.current_layer}/${status.total_layers}`;
        } else {
            layersEl.textContent = 'Layer: --/--';
        }
        document.getElementById('lastUpdated').textContent = status.timestamp;

        // Update machine info (M115 data)
        if (status.machine_type) document.getElementById('machineType').textContent = status.machine_type;
        if (status.machine_name) document.getElementById('machineName').textContent = status.machine_name;
        if (status.firmware) document.getElementById('firmware').textContent = status.firmware;
        if (status.build_area) document.getElementById('buildArea').textContent = status.build_area;

        // Update detailed status (M119 data)
        if (status.machine_status) document.getElementById('machineStatus').textContent = status.machine_status;
        if (status.move_mode) document.getElementById('moveMode').textContent = status.move_mode;
        if (status.current_file) document.getElementById('currentFile').textContent = status.current_file;
        if (status.led_status) document.getElementById('ledStatus').textContent = status.led_status;
        if (status.endstops) document.getElementById('endstops').textContent = status.endstops;

        // Update connection status
        this.updateConnectionStatus(status.connected);

        // Enable/disable print control buttons based on connection
        const printButtons = ['startPrintBtn', 'pausePrintBtn', 'stopPrintBtn'];
        printButtons.forEach(buttonId => {
            const button = document.getElementById(buttonId);
            button.disabled = !status.connected;
        });

        this.lastConnectionState = Boolean(status.connected);
        this.updateModelControls(this.lastConnectionState);
        this.updateButtonStates();
    }

    updateConnectionStatus(connected) {
        const border = document.getElementById('connectionStatus');
        const text = border.querySelector('.connection-text');

        if (connected) {
            border.classList.add('connected');
            border.classList.remove('bg-red-50', 'dark:bg-red-900/20', 'border-red-100', 'dark:border-red-800/50');
            text.textContent = 'Online';
        } else {
            border.classList.remove('connected');
            border.classList.add('bg-red-50', 'dark:bg-red-900/20', 'border-red-100', 'dark:border-red-800/50');
            text.textContent = 'Offline';
        }
    }

    updateMachineInfo(data) {
        document.getElementById('machineType').textContent = data.machine_type || '--';
        document.getElementById('machineName').textContent = data.machine_name || '--';
        document.getElementById('firmware').textContent = data.firmware || '--';
        document.getElementById('buildArea').textContent = data.build_area || '--';
    }

    updateDetailedStatus(data) {
        document.getElementById('machineStatus').textContent = data.machine_status || '--';
        document.getElementById('moveMode').textContent = data.move_mode || '--';
        document.getElementById('currentFile').textContent = data.current_file || '--';
        document.getElementById('ledStatus').textContent = data.led_status || '--';
        document.getElementById('endstops').textContent = data.endstops || '--';
    }

    addToLog(message) {
        const logElement = document.getElementById('statusLog');
        if (!logElement) {
            return;
        }

        const timestamp = new Date().toLocaleTimeString();

        const entry = document.createElement('div');
        entry.className = 'status-log-entry';
        entry.textContent = `[${timestamp}] ${message}`;

        logElement.appendChild(entry);

        // Keep only last 100 log entries
        while (logElement.childElementCount > 100) {
            if (!logElement.firstElementChild) {
                break;
            }

            logElement.removeChild(logElement.firstElementChild);
        }

        logElement.scrollTop = logElement.scrollHeight;
    }

    saveSettings() {
        const settings = this.getConnectionSettings();
        const settingsPath = ipcRenderer.sendSync('save-settings', settings);
        console.log(`Settings saved to: ${settingsPath}`);
    }

    loadSettings() {
        try {
            const { settings, path: settingsPath } = ipcRenderer.sendSync('load-settings');
            if (settings) {
                document.getElementById('printerIp').value = settings.ip || '';
                document.getElementById('printerPort').value = settings.port || 8899;
                document.getElementById('updateInterval').value = settings.interval || 5;
                document.getElementById('printerCheckCode').value = settings.checkCode || '';
                console.log(`Settings loaded from: ${settingsPath}`);
            }
        } catch (error) {
            console.log('Failed to load settings:', error);
        }
    }
}

// Initialize the application when DOM is loaded
document.addEventListener('DOMContentLoaded', () => {
    new FlashforgeMonitorGUI();
});
