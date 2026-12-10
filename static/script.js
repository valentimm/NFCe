// Se a sessao de login expirar, qualquer chamada da API devolve 401: volta para a tela de login.
const nativeFetch = window.fetch.bind(window);
window.fetch = async (...args) => {
    const response = await nativeFetch(...args);
    if (response.status === 401) {
        window.location.href = '/login?next=' + encodeURIComponent(window.location.pathname);
    }
    return response;
};

/**
 * NFCe Web Reader - Frontend
 * Scanner nativo (BarcodeDetector) + fallback jsQR, sessao, graficos e exportacao.
 */

const SCAN_COOLDOWN_MS = 1800;
const DUPLICATE_WINDOW_MS = 45000;
const DETECTION_INTERVAL_MS = 160;
const JSQR_INTERVAL_MS = 220;
const CHART_COLORS = ['#4f46e5', '#0ea5e9', '#10b981', '#f59e0b', '#ec4899', '#94a3b8'];

const state = {
    isProcessing: false,
    currentData: [],
    isScannerActive: false,
    isFlashOn: false,
    facingMode: 'environment',
    videoTrack: null,
    mediaStream: null,
    barcodeDetector: null,
    scanAnimationId: null,
    lastScanAt: 0,
    lastDetectionAt: 0,
    lastScannedValue: '',
    successfulScans: 0,
    recentScans: new Map(),
    notes: [],
    scannerEngine: null,
    jsQRReady: null,
    report: null,
    queue: [],
    queueRunning: false,
    resumeOnVisible: false
};

const SESSION_STORAGE_KEY = 'nfce.session.v2';

const elements = {
    alertContainer: document.getElementById('alertContainer'),
    qrReader: document.getElementById('qr-reader'),
    cameraFallbackInput: document.getElementById('cameraFallbackInput'),
    startScanBtn: document.getElementById('startScanBtn'),
    stopScanBtn: document.getElementById('stopScanBtn'),
    toggleFlashBtn: document.getElementById('toggleFlashBtn'),
    switchCameraBtn: document.getElementById('switchCameraBtn'),
    photoScanBtn: document.getElementById('photoScanBtn'),
    scanStatus: document.getElementById('scanStatus'),
    engineBadge: document.getElementById('engineBadge'),
    manualForm: document.getElementById('manualForm'),
    manualUrl: document.getElementById('manualUrl'),
    sessionPanel: document.getElementById('sessionPanel'),
    sessionCount: document.getElementById('sessionCount'),
    sessionCountLabel: document.getElementById('sessionCountLabel'),
    sessionPending: document.getElementById('sessionPending'),
    sessionLastUrl: document.getElementById('sessionLastUrl'),
    finishSessionBtn: document.getElementById('finishSessionBtn'),
    newSessionBtn: document.getElementById('newSessionBtn'),
    noteList: document.getElementById('noteList'),
    noteEmpty: document.getElementById('noteEmpty'),
    exportDropdown: document.getElementById('exportDropdown'),
    downloadBtn: document.getElementById('downloadBtn'),
    exportMenu: document.getElementById('exportMenu'),
    statItems: document.getElementById('statItems'),
    statValue: document.getElementById('statValue'),
    statStores: document.getElementById('statStores'),
    statDiscount: document.getElementById('statDiscount'),
    chartsGrid: document.getElementById('chartsGrid'),
    reportsEmpty: document.getElementById('reportsEmpty'),
    chartStores: document.getElementById('chartStores'),
    chartShare: document.getElementById('chartShare'),
    chartProducts: document.getElementById('chartProducts'),
    chartFrequent: document.getElementById('chartFrequent'),
    chartDiscountNote: document.getElementById('chartDiscountNote'),
    dataModal: document.getElementById('dataModal'),
    modalOverlay: document.getElementById('modalOverlay'),
    closeModal: document.getElementById('closeModal'),
    viewDataBtn: document.getElementById('viewDataBtn'),
    clearDataBtn: document.getElementById('clearDataBtn'),
    loadingTable: document.getElementById('loadingTable'),
    emptyState: document.getElementById('emptyState'),
    tableWrapper: document.getElementById('tableWrapper'),
    dataTableBody: document.getElementById('dataTableBody'),
    tableFilter: document.getElementById('tableFilter'),
    tableSummary: document.getElementById('tableSummary')
};

document.addEventListener('DOMContentLoaded', async () => {
    initEventListeners();
    restoreSession();
    renderNotes();
    const stats = await loadStats();
    // Se o servidor nao tem itens (ex.: dados limpos em outro aparelho), zera a lista local.
    if (stats && stats.total_items === 0 && state.notes.some((note) => note.status === 'ok')) {
        resetSessionState();
    }
    loadReport();
});

document.addEventListener('visibilitychange', () => {
    // Libera a camera quando a aba vai para segundo plano e retoma ao voltar.
    if (document.hidden && state.isScannerActive) {
        state.resumeOnVisible = true;
        stopQRScanner(false);
        setScanStatus('Scanner pausado enquanto a aba está em segundo plano.', '');
    } else if (!document.hidden && state.resumeOnVisible) {
        state.resumeOnVisible = false;
        startQRScanner({ silent: true });
    }
});

function initEventListeners() {
    elements.startScanBtn?.addEventListener('click', () => startQRScanner());
    elements.stopScanBtn?.addEventListener('click', () => stopQRScanner(true));
    elements.toggleFlashBtn?.addEventListener('click', toggleFlash);
    elements.switchCameraBtn?.addEventListener('click', switchCamera);
    elements.photoScanBtn?.addEventListener('click', () => elements.cameraFallbackInput?.click());
    elements.cameraFallbackInput?.addEventListener('change', processCapturedImage);

    elements.manualForm?.addEventListener('submit', (event) => {
        event.preventDefault();
        const url = elements.manualUrl.value.trim();
        if (!url) return;
        onScanSuccess(url, { source: 'manual' });
        elements.manualUrl.value = '';
    });

    elements.viewDataBtn?.addEventListener('click', openModal);
    elements.closeModal?.addEventListener('click', closeModal);
    elements.modalOverlay?.addEventListener('click', closeModal);
    elements.clearDataBtn?.addEventListener('click', handleClearData);
    elements.newSessionBtn?.addEventListener('click', handleNewSession);
    elements.tableFilter?.addEventListener('input', () => renderTable(state.currentData));

    elements.downloadBtn?.addEventListener('click', (event) => {
        event.stopPropagation();
        const open = elements.exportMenu.hasAttribute('hidden');
        toggleExportMenu(open);
    });

    document.addEventListener('click', (event) => {
        if (!elements.exportDropdown?.contains(event.target)) {
            toggleExportMenu(false);
        }
    });

    document.querySelectorAll('[data-export]').forEach((button) => {
        button.addEventListener('click', () => {
            toggleExportMenu(false);
            handleDownload(button.dataset.export || 'xlsx');
        });
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            if (!elements.dataModal?.hasAttribute('hidden')) closeModal();
            toggleExportMenu(false);
        }
    });
}

function toggleExportMenu(open) {
    if (!elements.exportMenu || !elements.downloadBtn) return;
    if (open) {
        elements.exportMenu.removeAttribute('hidden');
        elements.downloadBtn.setAttribute('aria-expanded', 'true');
    } else {
        elements.exportMenu.setAttribute('hidden', '');
        elements.downloadBtn.setAttribute('aria-expanded', 'false');
    }
}

async function startQRScanner(options = {}) {
    const { silent = false } = options;
    clearAlerts();

    if (!isSecureCameraContext()) {
        showScannerHelp({
            title: 'Câmera precisa de HTTPS',
            detail: 'Abra a aplicação por um endereço seguro (https://) ou use localhost.',
            showPhoto: true
        });
        showAlert('A câmera exige HTTPS ou localhost.', 'error');
        return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
        showScannerHelp({
            title: 'Câmera indisponível neste navegador',
            detail: 'Você ainda pode ler a nota por foto ou colando o link.',
            showPhoto: true
        });
        showAlert('Seu navegador não permite acesso à câmera. Use "Ler por foto".', 'error');
        return;
    }

    try {
        if (!silent) {
            setScanStatus('Solicitando acesso à câmera...', '');
        }

        await openCameraStream();
        await prepareDetector();

        const video = renderScannerVideo(state.mediaStream);
        await video.play();

        state.isScannerActive = true;
        state.isProcessing = false;
        state.isFlashOn = false;
        setScannerControls(true);
        setupFlashButton();
        setEngineBadge();
        scanFrame(video);

        setScanStatus('Scanner ativo. Enquadre o QR Code na moldura.', 'ok');
    } catch (err) {
        console.error('Erro ao iniciar scanner:', err);
        stopMediaStream();
        setScannerControls(false);
        showScannerHelp({
            title: 'Não foi possível abrir a câmera',
            detail: getCameraErrorMessage(err),
            showPhoto: true,
            showSettings: err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError'
        });
        setScanStatus('', '');
    }
}

async function openCameraStream() {
    stopMediaStream();

    const attempts = [
        {
            audio: false,
            video: {
                facingMode: { ideal: state.facingMode },
                width: { ideal: 1920 },
                height: { ideal: 1080 },
                focusMode: { ideal: 'continuous' }
            }
        },
        {
            audio: false,
            video: {
                facingMode: { ideal: state.facingMode },
                width: { ideal: 1280 },
                height: { ideal: 720 }
            }
        },
        { audio: false, video: { facingMode: state.facingMode } },
        { audio: false, video: true }
    ];

    let lastError = null;
    for (const constraints of attempts) {
        try {
            state.mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
            break;
        } catch (error) {
            lastError = error;
        }
    }

    if (!state.mediaStream) {
        throw lastError || new Error('Não foi possível abrir a câmera.');
    }

    const [track] = state.mediaStream.getVideoTracks();
    state.videoTrack = track || null;

    try {
        await state.videoTrack?.applyConstraints({
            advanced: [{ focusMode: 'continuous' }]
        });
    } catch (_) {
        // Nem todos os aparelhos aceitam foco continuo.
    }
}

async function prepareDetector() {
    if ('BarcodeDetector' in window) {
        try {
            const formats = await BarcodeDetector.getSupportedFormats();
            if (formats.includes('qr_code')) {
                state.barcodeDetector = new BarcodeDetector({ formats: ['qr_code'] });
                state.scannerEngine = 'nativo';
                return;
            }
        } catch (error) {
            console.debug('BarcodeDetector indisponivel:', error.message);
        }
    }

    await ensureJsQR();
    state.barcodeDetector = null;
    state.scannerEngine = 'jsQR';
}

function ensureJsQR() {
    if (typeof window.jsQR === 'function') {
        return Promise.resolve(window.jsQR);
    }
    if (state.jsQRReady) {
        return state.jsQRReady;
    }

    state.jsQRReady = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = window.NFCE_JSQR_URL || '/static/vendor/jsQR.min.js';
        script.async = true;
        script.onload = () => {
            if (typeof window.jsQR === 'function') resolve(window.jsQR);
            else reject(new Error('jsQR nao carregou corretamente.'));
        };
        script.onerror = () => reject(new Error('Falha ao carregar o leitor jsQR.'));
        document.head.appendChild(script);
    });

    return state.jsQRReady;
}

async function scanFrame(video) {
    if (!state.isScannerActive) return;

    try {
        const now = performance.now();
        const interval = state.scannerEngine === 'jsQR' ? JSQR_INTERVAL_MS : DETECTION_INTERVAL_MS;

        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && now - state.lastDetectionAt >= interval) {
            state.lastDetectionAt = now;
            const value = await detectQrFromVideo(video);
            if (value) {
                onScanSuccess(value, { source: 'camera' });
            }
        }
    } catch (error) {
        console.debug('Frame ignorado:', error.message);
    }

    state.scanAnimationId = requestAnimationFrame(() => scanFrame(video));
}

async function detectQrFromVideo(video) {
    if (state.barcodeDetector) {
        const barcodes = await state.barcodeDetector.detect(video);
        return barcodes.find((barcode) => barcode.rawValue)?.rawValue || null;
    }

    const canvas = document.createElement('canvas');
    const width = Math.min(video.videoWidth || 640, 960);
    const height = Math.round(width * ((video.videoHeight || 480) / (video.videoWidth || 640)));
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(video, 0, 0, width, height);

    // Tentativa 1: frame inteiro.
    let result = window.jsQR(context.getImageData(0, 0, width, height).data, width, height, {
        inversionAttempts: 'attemptBoth'
    });
    if (result?.data) return result.data;

    // Tentativa 2: recorte central (ajuda QR pequeno / longe).
    const crop = Math.floor(Math.min(width, height) * 0.62);
    const sx = Math.floor((width - crop) / 2);
    const sy = Math.floor((height - crop) / 2);
    const cropped = context.getImageData(sx, sy, crop, crop);
    result = window.jsQR(cropped.data, crop, crop, { inversionAttempts: 'attemptBoth' });
    return result?.data || null;
}

async function processCapturedImage(event) {
    const [file] = event.target.files || [];
    event.target.value = '';
    if (!file) return;

    try {
        setScanStatus('Lendo QR Code da foto...', '');
        const bitmap = await createImageBitmap(file);
        let value = null;

        if ('BarcodeDetector' in window) {
            try {
                const detector = state.barcodeDetector || new BarcodeDetector({ formats: ['qr_code'] });
                const barcodes = await detector.detect(bitmap);
                value = barcodes.find((barcode) => barcode.rawValue)?.rawValue || null;
            } catch (_) {
                // Cai no jsQR.
            }
        }

        if (!value) {
            await ensureJsQR();
            const canvas = document.createElement('canvas');
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            context.drawImage(bitmap, 0, 0);
            const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
            const result = window.jsQR(imageData.data, canvas.width, canvas.height, {
                inversionAttempts: 'attemptBoth'
            });
            value = result?.data || null;
        }

        if (!value) {
            setScanStatus('Nenhum QR Code encontrado na foto.', 'error');
            showAlert('Nenhum QR Code encontrado. Tire outra foto com a nota bem iluminada e o código preenchendo o quadro.', 'error');
            return;
        }

        onScanSuccess(value, { source: 'photo' });
    } catch (error) {
        console.error('Erro ao ler imagem:', error);
        setScanStatus('Não foi possível ler a foto.', 'error');
        showAlert('Não foi possível ler o QR Code da imagem capturada.', 'error');
    }
}

async function stopQRScanner(showMessage = true) {
    if (state.scanAnimationId) {
        cancelAnimationFrame(state.scanAnimationId);
        state.scanAnimationId = null;
    }

    stopMediaStream();
    state.isScannerActive = false;
    state.isProcessing = false;
    state.isFlashOn = false;
    state.videoTrack = null;
    state.lastDetectionAt = 0;

    setScannerControls(false);
    showScannerPlaceholder('Toque em "Iniciar scanner" para abrir a câmera');
    setScanStatus(showMessage ? 'Scanner parado.' : '', showMessage ? '' : '');
    setEngineBadge(false);

    if (showMessage) {
        showAlert('Scanner parado. Gere a planilha quando terminar a sessão.', 'info');
    }
}

async function switchCamera() {
    if (!state.isScannerActive) return;
    state.facingMode = state.facingMode === 'environment' ? 'user' : 'environment';
    await startQRScanner({ silent: true });
    setScanStatus(
        state.facingMode === 'environment' ? 'Usando a câmera traseira.' : 'Usando a câmera frontal.',
        'ok'
    );
}

async function toggleFlash() {
    if (!state.videoTrack) {
        showAlert('Track de vídeo não disponível.', 'error');
        return;
    }

    try {
        const capabilities = state.videoTrack.getCapabilities?.() || {};
        if (!capabilities.torch) {
            showAlert('Flash não suportado neste dispositivo.', 'error');
            return;
        }

        state.isFlashOn = !state.isFlashOn;
        await state.videoTrack.applyConstraints({ advanced: [{ torch: state.isFlashOn }] });
        elements.toggleFlashBtn.classList.toggle('active', state.isFlashOn);
        elements.toggleFlashBtn.setAttribute('aria-pressed', String(state.isFlashOn));
        setScanStatus(state.isFlashOn ? 'Flash ligado.' : 'Flash desligado.', '');
    } catch (error) {
        console.error('Erro ao alternar flash:', error);
        showAlert('Erro ao controlar o flash.', 'error');
    }
}

function onScanSuccess(decodedText, { source = 'camera' } = {}) {
    const normalizedValue = normalizeQrValue(decodedText);
    const now = Date.now();
    if (!normalizedValue) return;

    const key = getNoteKey(normalizedValue);

    // Mesmo QR ainda na frente da camera: ignora em silencio durante o cooldown.
    if (key === state.lastScannedValue && now - state.lastScanAt < SCAN_COOLDOWN_MS) {
        return;
    }

    if (!/^https?:\/\//i.test(normalizedValue)) {
        if (now - state.lastScanAt > SCAN_COOLDOWN_MS) {
            flashScannerState('duplicate');
            setScanStatus('Este QR Code não é o link de uma NFC-e.', 'warn');
            if (source !== 'camera') showAlert('Este QR Code não é o link de uma NFC-e.', 'error');
        }
        state.lastScanAt = now;
        state.lastScannedValue = key;
        return;
    }

    const alreadyInSession = state.notes.some((note) => note.key === key && note.status !== 'error');
    if (alreadyInSession || isRecentDuplicate(key, now)) {
        if (key !== state.lastScannedValue || now - state.lastScanAt > 4000) {
            flashScannerState('duplicate');
            setScanStatus('Esta NFC-e já foi lida nesta sessão. Aponte para outra nota.', 'warn');
            if (source !== 'camera') showAlert('Esta NFC-e já foi lida nesta sessão.', 'info');
        }
        state.lastScanAt = now;
        state.lastScannedValue = key;
        return;
    }

    state.lastScanAt = now;
    state.lastScannedValue = key;
    rememberScan(key, now);
    flashScannerState('detected');
    playFeedback();

    const noteId = addNote({
        key,
        url: normalizedValue,
        status: 'processing',
        store: 'Na fila...',
        meta: 'Aguardando leitura no portal da Sefaz'
    });
    state.queue.push(noteId);
    setScanStatus(
        source === 'manual'
            ? 'Link adicionado. Processando...'
            : 'QR detectado! A nota entrou na fila, já pode apontar para a próxima.',
        'ok'
    );
    runQueue();
}

async function runQueue() {
    if (state.queueRunning) return;
    state.queueRunning = true;
    state.isProcessing = true;
    try {
        while (state.queue.length) {
            const noteId = state.queue.shift();
            await processNFCe(noteId);
        }
    } finally {
        state.queueRunning = false;
        state.isProcessing = false;
    }
}

function retryNote(noteId) {
    const note = state.notes.find((item) => item.id === noteId);
    if (!note || note.status !== 'error') return;
    updateNote(noteId, { status: 'processing', store: 'Na fila...', meta: 'Tentando novamente' });
    rememberScan(note.key, Date.now());
    state.queue.push(noteId);
    runQueue();
}

async function processNFCe(noteId) {
    const note = state.notes.find((item) => item.id === noteId);
    if (!note) return;
    const url = note.url;
    updateNote(noteId, { store: 'Lendo nota...', meta: 'Consultando o portal da Sefaz' });

    try {
        const response = await fetch('/api/process', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url })
        });
        const data = await response.json().catch(() => ({}));

        if (response.status === 409 && data.duplicate) {
            // O servidor ja tem esta nota (lida em outra aba ou aparelho).
            state.notes = state.notes.filter((item) => item.id !== noteId);
            renderNotes();
            flashScannerState('duplicate');
            setScanStatus(data.message, 'warn');
            showAlert(data.message, 'info');
            return;
        }

        if (!response.ok || !data.success) {
            throw new Error(data.message || data.error || 'Erro ao processar NFC-e');
        }

        state.successfulScans += 1;
        updateNote(noteId, {
            status: 'ok',
            store: data.store || 'Nota lida',
            meta: `${data.items_added || 0} itens`,
            total: data.total || 0
        });
        await Promise.all([loadStats(), loadReport()]);

        setScanStatus('Nota adicionada. Pode apontar para a próxima.', 'ok');
        showAlert(
            data.store
                ? `${data.store}: ${data.items_added} itens adicionados.`
                : 'NFC-e adicionada à sessão.',
            'success'
        );
    } catch (error) {
        forgetScan(note.key);
        const message = error instanceof TypeError
            ? 'Sem conexão com o servidor. Verifique a internet e toque em Tentar de novo.'
            : error.message;
        updateNote(noteId, { status: 'error', store: 'Falha ao ler', meta: message });
        setScanStatus(message, 'error');
        showAlert(message, 'error');
    }
}

async function loadStats() {
    try {
        const response = await fetch('/api/stats');
        const data = await response.json();
        if (!data.success) return;

        const stats = data.stats;
        animateNumber(elements.statItems, stats.total_items);
        animateNumber(elements.statValue, stats.total_value, true);
        animateNumber(elements.statStores, stats.store_count ?? stats.stores.length);
        animateNumber(elements.statDiscount, stats.total_discount, true);
        return stats;
    } catch (error) {
        console.error('Erro ao carregar estatísticas:', error);
        return null;
    }
}

async function loadReport() {
    try {
        const response = await fetch('/api/report?top=8');
        const data = await response.json();
        if (!data.success) return;
        state.report = data.report;
        renderCharts(data.report);
    } catch (error) {
        console.error('Erro ao carregar relatório:', error);
    }
}

function renderCharts(report) {
    const hasData = report?.totals?.items > 0;
    elements.reportsEmpty.hidden = hasData;
    elements.chartsGrid.hidden = !hasData;
    if (!hasData) return;

    renderBarChart(elements.chartStores, report.stores.map((store) => ({
        label: store.name,
        value: store.total,
        hint: `${store.items} itens`
    })));

    renderDonut(elements.chartShare, report.stores.map((store) => ({
        label: store.name,
        value: store.total,
        share: store.share
    })), report.totals.value);

    renderBarChart(elements.chartProducts, report.top_products.map((product) => ({
        label: product.name,
        value: product.total,
        hint: product.occurrences > 1 ? `${product.occurrences}x` : ''
    })), { alt: true });

    elements.chartFrequent.innerHTML = '';
    report.frequent_products.forEach((product) => {
        const li = document.createElement('li');
        li.innerHTML = `
            <div>
                <div class="rank-name">${escapeHtml(product.name)}</div>
                <div class="rank-meta">${escapeHtml(formatCurrency(product.total))}</div>
            </div>
            <div class="rank-count">${product.occurrences}x</div>
        `;
        elements.chartFrequent.appendChild(li);
    });

    const discount = report.totals.discount || 0;
    elements.chartDiscountNote.textContent = discount > 0
        ? `${report.totals.items_with_discount} itens com desconto · total de ${formatCurrency(discount)}`
        : 'Nenhum desconto registrado nesta sessão.';
}

function renderBarChart(container, entries, { alt = false } = {}) {
    if (!container) return;
    container.classList.toggle('alt', alt);
    container.innerHTML = '';
    if (!entries.length) {
        container.innerHTML = '<p class="chart-footnote">Sem dados suficientes.</p>';
        return;
    }

    const max = Math.max(...entries.map((entry) => entry.value), 0.01);
    entries.forEach((entry) => {
        const row = document.createElement('div');
        row.className = 'bar-row';
        row.innerHTML = `
            <div class="bar-label" title="${escapeHtml(entry.label)}">${escapeHtml(entry.label)}</div>
            <div class="bar-value">${escapeHtml(formatCurrency(entry.value))}${entry.hint ? `<small>${escapeHtml(entry.hint)}</small>` : ''}</div>
            <div class="bar-track"><div class="bar-fill" style="width:0%"></div></div>
        `;
        container.appendChild(row);
        requestAnimationFrame(() => {
            const fill = row.querySelector('.bar-fill');
            if (fill) fill.style.width = `${Math.max(4, (entry.value / max) * 100)}%`;
        });
    });
}

function renderDonut(container, entries, total) {
    if (!container) return;
    if (!entries.length || !total) {
        container.innerHTML = '<p class="chart-footnote">Sem dados suficientes.</p>';
        return;
    }

    const radius = 54;
    const circumference = 2 * Math.PI * radius;
    let offset = 0;
    const slices = entries.map((entry, index) => {
        const length = (entry.value / total) * circumference;
        const color = CHART_COLORS[index % CHART_COLORS.length];
        const slice = `<circle cx="90" cy="90" r="${radius}" fill="transparent" stroke="${color}" stroke-width="22"
            stroke-dasharray="${length.toFixed(2)} ${(circumference - length).toFixed(2)}"
            stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 90 90)"></circle>`;
        offset += length;
        return { ...entry, color, slice };
    });

    container.innerHTML = `
        <svg viewBox="0 0 180 180" role="img" aria-label="Participação no total">
            <circle cx="90" cy="90" r="${radius}" fill="transparent" stroke="#e2e8f0" stroke-width="22"></circle>
            ${slices.map((slice) => slice.slice).join('')}
            <text class="donut-center-value" x="90" y="88" text-anchor="middle">${escapeHtml(formatCurrency(total))}</text>
            <text class="donut-center-label" x="90" y="104" text-anchor="middle">total</text>
        </svg>
        <ul class="donut-legend">
            ${slices.map((slice) => `
                <li>
                    <span class="legend-dot" style="background:${slice.color}"></span>
                    <span class="legend-name" title="${escapeHtml(slice.label)}">${escapeHtml(slice.label)}</span>
                    <span class="legend-share">${slice.share.toFixed(1).replace('.', ',')}%</span>
                </li>
            `).join('')}
        </ul>
    `;
}

function animateNumber(element, targetValue, isCurrency = false) {
    if (!element) return;
    const duration = 700;
    const start = parseFloat(String(element.textContent).replace(/[^\d,.-]/g, '').replace(',', '.')) || 0;
    const end = Number(targetValue) || 0;
    const startTime = performance.now();

    function update(currentTime) {
        const progress = Math.min((currentTime - startTime) / duration, 1);
        const ease = 1 - Math.pow(1 - progress, 3);
        const current = start + (end - start) * ease;
        element.textContent = isCurrency ? formatCurrency(current) : Math.round(current).toString();
        if (progress < 1) requestAnimationFrame(update);
    }

    requestAnimationFrame(update);
}

function formatCurrency(value) {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value || 0);
}

async function openModal() {
    elements.dataModal.removeAttribute('hidden');
    document.body.style.overflow = 'hidden';
    elements.loadingTable.hidden = false;
    elements.emptyState.hidden = true;
    elements.tableWrapper.hidden = true;
    if (elements.tableFilter) elements.tableFilter.value = '';

    try {
        const response = await fetch('/api/data');
        const result = await response.json();
        if (!result.success) throw new Error(result.message || 'Erro ao carregar dados');

        state.currentData = result.data || [];
        elements.loadingTable.hidden = true;
        if (!state.currentData.length) {
            elements.emptyState.hidden = false;
        } else {
            renderTable(state.currentData);
            elements.tableWrapper.hidden = false;
        }
    } catch (error) {
        console.error(error);
        showAlert(error.message || 'Erro ao carregar dados do servidor.', 'error');
        closeModal();
    }
}

function renderTable(data) {
    const query = (elements.tableFilter?.value || '').trim().toLowerCase();
    const filtered = query
        ? data.filter((row) => `${row.Estabelecimento} ${row.Produto}`.toLowerCase().includes(query))
        : data;

    elements.dataTableBody.innerHTML = '';
    filtered.forEach((row) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td><strong>${escapeHtml(row.Estabelecimento || 'N/A')}</strong></td>
            <td>${escapeHtml(row.Produto || 'N/A')}</td>
            <td class="num">${escapeHtml(row.Quantidade || '-')}</td>
            <td>${escapeHtml(row.Unidade || '-')}</td>
            <td class="num"><strong>${escapeHtml(row.Valor_Total || '-')}</strong></td>
            <td class="num ${row.Desconto ? 'discount' : 'muted'}">${escapeHtml(row.Desconto || '-')}</td>
        `;
        elements.dataTableBody.appendChild(tr);
    });

    if (elements.tableSummary) {
        elements.tableSummary.textContent = query
            ? `${filtered.length} de ${data.length} itens`
            : `${data.length} itens`;
    }
}

function closeModal() {
    elements.dataModal.setAttribute('hidden', '');
    document.body.style.overflow = '';
}

async function handleDownload(format = 'xlsx') {
    try {
        const response = await fetch(`/api/download/${format}`);
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            showAlert(data.message || 'Nenhum dado disponível para gerar a planilha.', 'error');
            return;
        }

        const blob = await response.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        const stamp = new Date().toISOString().slice(0, 10);
        a.href = url;
        a.download = `nfce_sessao_${stamp}.${format}`;
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        a.remove();

        const labels = { xlsx: 'Excel', pdf: 'PDF', csv: 'CSV' };
        showAlert(`Arquivo ${labels[format] || format} gerado com sucesso.`, 'success');
    } catch (error) {
        console.error('Erro ao exportar:', error);
        showAlert('Erro ao gerar o arquivo.', 'error');
    }
}

async function handleNewSession() {
    if (!confirm('Iniciar uma nova sessão? As notas desta sessão saem da tela, mas continuam guardadas na sua conta.')) return;
    await stopQRScanner(false);
    await clearServerData('Nova sessão iniciada. Leia os QRs das próximas notas.', '/api/session/new');
    resetSessionState();
}

async function handleClearData() {
    if (!confirm('Tem certeza que deseja apagar TODAS as suas notas, inclusive o histórico? Esta ação não pode ser desfeita.')) return;
    await stopQRScanner(false);
    await clearServerData('Dados limpos com sucesso.');
    resetSessionState();
    closeModal();
}

async function clearServerData(successMessage, endpoint = '/api/clear') {
    try {
        const response = await fetch(endpoint, { method: 'POST' });
        const data = await response.json();
        if (!data.success) throw new Error(data.message || 'Erro ao limpar dados.');
        showAlert(successMessage, 'success');
        await Promise.all([loadStats(), loadReport()]);
    } catch (error) {
        console.error(error);
        showAlert(error.message || 'Erro ao limpar dados.', 'error');
    }
}

function addNote(note) {
    const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    state.notes.unshift({ id, ...note, at: Date.now() });
    renderNotes();
    return id;
}

function updateNote(id, patch) {
    const note = state.notes.find((item) => item.id === id);
    if (!note) return;
    Object.assign(note, patch);
    renderNotes();
}

function renderNotes() {
    if (!elements.noteList || !elements.noteEmpty) return;
    elements.noteList.innerHTML = '';
    elements.noteEmpty.hidden = state.notes.length > 0;

    state.notes.forEach((note) => {
        const li = document.createElement('li');
        li.className = `note-item is-${note.status}`;
        const icon = note.status === 'ok' ? '✅' : note.status === 'error' ? '❌' : '';
        li.innerHTML = `
            <div class="note-icon">${icon}</div>
            <div class="note-main">
                <div class="note-title">${escapeHtml(note.store || 'Nota')}</div>
                <div class="note-meta">${escapeHtml(note.meta || shortenText(note.url, 70))}</div>
            </div>
            <div class="note-side">${note.status === 'ok'
                ? escapeHtml(formatCurrency(note.total || 0))
                : note.status === 'error'
                    ? '<button type="button" class="btn btn-outline btn-sm" data-retry>Tentar de novo</button>'
                    : ''}</div>
        `;
        li.querySelector('[data-retry]')?.addEventListener('click', () => retryNote(note.id));
        elements.noteList.appendChild(li);
    });

    updateSessionMeta();
    persistSession();
}

function updateSessionMeta() {
    const okCount = state.notes.filter((note) => note.status === 'ok').length;
    const pending = state.notes.filter((note) => note.status === 'processing').length;
    elements.sessionCount.textContent = String(okCount || state.successfulScans);
    if (elements.sessionCountLabel) {
        elements.sessionCountLabel.textContent = (okCount || state.successfulScans) === 1 ? 'nota lida' : 'notas lidas';
    }
    if (elements.sessionPending) {
        elements.sessionPending.textContent = pending ? ` · ${pending} em andamento` : '';
    }
    if (elements.sessionLastUrl && !state.notes.length) {
        elements.sessionLastUrl.textContent = 'As notas aparecem aqui conforme você escaneia.';
    }
}

function persistSession() {
    try {
        const notes = state.notes
            .filter((note) => note.status !== 'processing')
            .slice(0, 100);
        sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(notes));
    } catch (_) {
        // Armazenamento indisponivel (modo privado): segue so em memoria.
    }
}

function restoreSession() {
    try {
        const saved = JSON.parse(sessionStorage.getItem(SESSION_STORAGE_KEY) || '[]');
        if (Array.isArray(saved)) {
            state.notes = saved.filter((note) => note && note.key && note.status !== 'processing');
            state.successfulScans = state.notes.filter((note) => note.status === 'ok').length;
        }
    } catch (_) {
        state.notes = [];
    }
}

function getNoteKey(value) {
    // A chave de acesso (44 digitos) identifica a nota mesmo com URLs diferentes.
    const match = String(value).match(/\d{44}/);
    return match ? match[0] : String(value).trim();
}

function resetSessionState() {
    state.successfulScans = 0;
    state.lastScanAt = 0;
    state.lastScannedValue = '';
    state.recentScans.clear();
    state.notes = [];
    state.queue = [];
    renderNotes();
}

function renderScannerVideo(stream) {
    elements.qrReader.innerHTML = '';
    elements.qrReader.dataset.state = 'scanning';

    const video = document.createElement('video');
    video.className = 'scan-video';
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');
    video.muted = true;
    video.autoplay = true;
    video.srcObject = stream;

    const overlay = document.createElement('div');
    overlay.className = 'scan-overlay';
    overlay.innerHTML = `
        <div class="scan-frame" aria-hidden="true"><span></span><div class="scan-line"></div></div>
        <div class="scan-hint">Enquadre o QR Code</div>
    `;

    elements.qrReader.appendChild(video);
    elements.qrReader.appendChild(overlay);
    return video;
}

function setScannerControls(isActive) {
    elements.startScanBtn.hidden = isActive;
    elements.stopScanBtn.hidden = !isActive;
    elements.toggleFlashBtn.hidden = !isActive;
    elements.switchCameraBtn.hidden = !isActive;
    elements.toggleFlashBtn.classList.remove('active');
    elements.toggleFlashBtn.setAttribute('aria-pressed', 'false');
}

function setupFlashButton() {
    const capabilities = state.videoTrack?.getCapabilities?.() || {};
    elements.toggleFlashBtn.disabled = !capabilities.torch;
    elements.toggleFlashBtn.title = capabilities.torch
        ? 'Ligar/desligar flash'
        : 'Flash indisponível neste dispositivo';
}

function setEngineBadge(show = true) {
    if (!elements.engineBadge) return;
    if (!show || !state.scannerEngine) {
        elements.engineBadge.hidden = true;
        return;
    }
    elements.engineBadge.hidden = false;
    elements.engineBadge.textContent = state.scannerEngine === 'nativo'
        ? 'Leitor nativo'
        : 'Leitor jsQR';
}

function stopMediaStream() {
    if (state.mediaStream) {
        state.mediaStream.getTracks().forEach((track) => track.stop());
        state.mediaStream = null;
    }
}

function showScannerPlaceholder(title, detail = '') {
    const detailHtml = detail ? `<small>${escapeHtml(detail)}</small>` : '';
    elements.qrReader.dataset.state = 'idle';
    elements.qrReader.innerHTML = `
        <div class="qr-reader-placeholder">
            <div class="camera-icon">📷</div>
            <p>${escapeHtml(title)}</p>
            ${detailHtml}
        </div>
    `;
}

function showScannerHelp({ title, detail, showPhoto = false, showSettings = false }) {
    elements.qrReader.dataset.state = 'idle';
    elements.qrReader.innerHTML = `
        <div class="qr-reader-placeholder">
            <div class="camera-icon">📷</div>
            <p>${escapeHtml(title)}</p>
            ${detail ? `<small>${escapeHtml(detail)}</small>` : ''}
            ${showSettings ? '<ol class="help-steps"><li>Toque no ícone do cadeado/câmera na barra do navegador</li><li>Permita o acesso à câmera</li><li>Toque em Iniciar scanner de novo</li></ol>' : ''}
            ${showPhoto ? '<div class="help-actions"><button type="button" class="btn btn-outline btn-sm" data-help="photo">Ler por foto</button></div>' : ''}
        </div>
    `;

    elements.qrReader.querySelector('[data-help="photo"]')?.addEventListener('click', () => {
        elements.cameraFallbackInput?.click();
    });
}

function flashScannerState(stateName) {
    if (!state.isScannerActive) return;
    elements.qrReader.dataset.state = stateName;
    setTimeout(() => {
        if (state.isScannerActive && elements.qrReader.dataset.state === stateName) {
            elements.qrReader.dataset.state = 'scanning';
        }
    }, 900);
}

function setScanStatus(message, tone = '') {
    if (!elements.scanStatus) return;
    elements.scanStatus.textContent = message || '';
    elements.scanStatus.className = `scan-status${tone ? ` is-${tone}` : ''}`;
}

function isSecureCameraContext() {
    return window.isSecureContext || ['localhost', '127.0.0.1'].includes(window.location.hostname);
}

function getCameraErrorMessage(err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        return 'Permissão negada. Toque no ícone da câmera no navegador e permita o acesso.';
    }
    if (err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError') {
        return 'Nenhuma câmera foi encontrada neste dispositivo.';
    }
    if (err?.name === 'NotReadableError' || err?.name === 'TrackStartError') {
        return 'A câmera está em uso por outro aplicativo. Feche outros apps e tente novamente.';
    }
    if (err?.name === 'OverconstrainedError') {
        return 'Não foi possível usar a câmera pedida. Tente trocar de câmera.';
    }
    if (err?.name === 'NotSupportedError' || err?.name === 'SecurityError') {
        return 'Acesso à câmera requer HTTPS ou localhost.';
    }
    return err?.message || 'Erro desconhecido ao acessar a câmera.';
}

function rememberScan(value, timestamp) {
    state.recentScans.set(value, timestamp);
    for (const [scanValue, scanTimestamp] of state.recentScans.entries()) {
        if (timestamp - scanTimestamp > DUPLICATE_WINDOW_MS) {
            state.recentScans.delete(scanValue);
        }
    }
}

function forgetScan(value) {
    state.recentScans.delete(value);
}

function isRecentDuplicate(value, timestamp) {
    const lastSeenAt = state.recentScans.get(value);
    return Boolean(lastSeenAt && timestamp - lastSeenAt < DUPLICATE_WINDOW_MS);
}

function normalizeQrValue(value) {
    return (value || '').trim();
}

function shortenText(text, maxLength) {
    if (!text || text.length <= maxLength) return text || '';
    return `${text.slice(0, maxLength - 3)}...`;
}

function playFeedback() {
    if ('vibrate' in navigator) {
        navigator.vibrate([100, 60, 100]);
    }

    try {
        const audioContext = new (window.AudioContext || window.webkitAudioContext)();
        const oscillator = audioContext.createOscillator();
        const gainNode = audioContext.createGain();
        oscillator.connect(gainNode);
        gainNode.connect(audioContext.destination);
        oscillator.frequency.value = 880;
        oscillator.type = 'sine';
        gainNode.gain.setValueAtTime(0.2, audioContext.currentTime);
        gainNode.gain.exponentialRampToValueAtTime(0.001, audioContext.currentTime + 0.12);
        oscillator.start(audioContext.currentTime);
        oscillator.stop(audioContext.currentTime + 0.12);
        setTimeout(() => audioContext.close(), 250);
    } catch (error) {
        console.debug('Feedback sonoro indisponível:', error.message);
    }
}

function showAlert(message, type = 'success') {
    const alert = document.createElement('div');
    alert.className = `alert alert-${type}`;
    alert.setAttribute('role', 'alert');
    const icons = { success: '✅', error: '❌', info: 'ℹ️', warning: '⚠️' };
    alert.innerHTML = `
        <span class="alert-icon">${icons[type] || icons.success}</span>
        <span>${escapeHtml(message)}</span>
        <button class="alert-close" aria-label="Fechar alerta">×</button>
    `;
    alert.querySelector('.alert-close').addEventListener('click', () => alert.remove());
    // Mantem no maximo 2 avisos na tela para nao cobrir o scanner.
    while (elements.alertContainer.children.length >= 2) {
        elements.alertContainer.firstElementChild.remove();
    }
    elements.alertContainer.appendChild(alert);
    setTimeout(() => {
        if (alert.parentElement) {
            alert.style.opacity = '0';
            setTimeout(() => alert.remove(), 300);
        }
    }, 5000);
}

function clearAlerts() {
    if (elements.alertContainer) elements.alertContainer.innerHTML = '';
}

function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, (char) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
    }[char]));
}
