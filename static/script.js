/**
 * NFCe Web Reader - Frontend JavaScript
 * Gerencia leitura nativa de QR Code, sessão de notas e comunicação com a API.
 */

const SCAN_COOLDOWN_MS = 2500;
const DUPLICATE_WINDOW_MS = 45000;
const DETECTION_INTERVAL_MS = 180;

// Estado da aplicação
const state = {
    isProcessing: false,
    currentData: [],
    isScannerActive: false,
    isFlashOn: false,
    videoTrack: null,
    mediaStream: null,
    barcodeDetector: null,
    scanAnimationId: null,
    lastScanAt: 0,
    lastDetectionAt: 0,
    lastScannedValue: '',
    successfulScans: 0,
    recentScans: new Map()
};

// Elementos do DOM
const elements = {
    alertContainer: document.getElementById('alertContainer'),

    // Scanner
    qrReader: document.getElementById('qr-reader'),
    cameraFallbackInput: document.getElementById('cameraFallbackInput'),
    startScanBtn: document.getElementById('startScanBtn'),
    stopScanBtn: document.getElementById('stopScanBtn'),
    toggleFlashBtn: document.getElementById('toggleFlashBtn'),
    scanResult: document.getElementById('scanResult'),
    scannedUrl: document.getElementById('scannedUrl'),

    // Sessao
    sessionPanel: document.getElementById('sessionPanel'),
    sessionCount: document.getElementById('sessionCount'),
    sessionLastUrl: document.getElementById('sessionLastUrl'),
    finishSessionBtn: document.getElementById('finishSessionBtn'),
    newSessionBtn: document.getElementById('newSessionBtn'),

    // Stats
    statItems: document.getElementById('statItems'),
    statValue: document.getElementById('statValue'),
    statStores: document.getElementById('statStores'),
    statDiscount: document.getElementById('statDiscount'),

    // Modal
    dataModal: document.getElementById('dataModal'),
    modalOverlay: document.getElementById('modalOverlay'),
    closeModal: document.getElementById('closeModal'),
    viewDataBtn: document.getElementById('viewDataBtn'),
    downloadBtn: document.getElementById('downloadBtn'),
    clearDataBtn: document.getElementById('clearDataBtn'),

    // Table
    loadingTable: document.getElementById('loadingTable'),
    emptyState: document.getElementById('emptyState'),
    tableWrapper: document.getElementById('tableWrapper'),
    dataTableBody: document.getElementById('dataTableBody')
};

document.addEventListener('DOMContentLoaded', () => {
    initEventListeners();
    loadStats();
    updateSessionPanel();
});

/**
 * Configurar event listeners
 */
function initEventListeners() {
    elements.startScanBtn?.addEventListener('click', startQRScanner);
    elements.stopScanBtn?.addEventListener('click', stopQRScanner);
    elements.toggleFlashBtn?.addEventListener('click', toggleFlash);
    elements.cameraFallbackInput?.addEventListener('change', processCapturedImage);

    elements.viewDataBtn?.addEventListener('click', openModal);
    elements.closeModal?.addEventListener('click', closeModal);
    elements.modalOverlay?.addEventListener('click', closeModal);

    elements.downloadBtn?.addEventListener('click', handleDownload);
    elements.finishSessionBtn?.addEventListener('click', handleDownload);
    elements.clearDataBtn?.addEventListener('click', handleClearData);
    elements.newSessionBtn?.addEventListener('click', handleNewSession);

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && elements.dataModal?.style.display !== 'none') {
            closeModal();
        }
    });
}

/**
 * Iniciar scanner de QR code usando APIs nativas do navegador.
 */
async function startQRScanner() {
    clearAlerts();

    if (!isSecureCameraContext()) {
        showAlert('A camera do celular exige HTTPS ou localhost. Acesse a aplicacao por um endereco seguro.', 'error');
        return;
    }

    if (!('BarcodeDetector' in window)) {
        showNativeUnsupportedMessage();
        return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
        showAlert('Seu navegador nao permite acesso direto a camera. Tente capturar uma foto do QR Code.', 'error');
        elements.cameraFallbackInput?.click();
        return;
    }

    try {
        const supportedFormats = await BarcodeDetector.getSupportedFormats();
        if (!supportedFormats.includes('qr_code')) {
            showNativeUnsupportedMessage();
            return;
        }

        state.barcodeDetector = new BarcodeDetector({ formats: ['qr_code'] });
        showAlert('Solicitando acesso a camera traseira do celular...', 'info');

        state.mediaStream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
                facingMode: { ideal: 'environment' },
                width: { ideal: 1920 },
                height: { ideal: 1080 },
                focusMode: { ideal: 'continuous' }
            }
        });

        const [track] = state.mediaStream.getVideoTracks();
        state.videoTrack = track || null;

        const video = renderScannerVideo(state.mediaStream);
        await video.play();

        state.isScannerActive = true;
        state.isProcessing = false;
        state.isFlashOn = false;
        setScannerControls(true);
        setupFlashButton();
        scanNativeFrame(video);

        showAlert('Scanner ativo. Aponte a camera para o QR Code e continue lendo varias notas na mesma sessao.', 'success');
    } catch (err) {
        console.error('Erro ao iniciar scanner:', err);
        stopMediaStream();
        setScannerControls(false);
        showScannerPlaceholder('Erro ao iniciar camera', err.message);
        showAlert(getCameraErrorMessage(err), 'error');
    }
}

/**
 * Loop de deteccao nativa do QR Code no frame da camera.
 */
async function scanNativeFrame(video) {
    if (!state.isScannerActive || !state.barcodeDetector) {
        return;
    }

    try {
        const now = performance.now();

        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && now - state.lastDetectionAt >= DETECTION_INTERVAL_MS) {
            state.lastDetectionAt = now;
            const barcodes = await state.barcodeDetector.detect(video);
            const qrCode = barcodes.find((barcode) => barcode.rawValue);

            if (qrCode) {
                onScanSuccess(qrCode.rawValue);
            }
        }
    } catch (error) {
        console.debug('Frame ignorado pelo detector nativo:', error.message);
    }

    state.scanAnimationId = requestAnimationFrame(() => scanNativeFrame(video));
}

/**
 * Processa uma foto capturada pela camera nativa quando o detector em tempo real nao esta disponivel.
 */
async function processCapturedImage(event) {
    const [file] = event.target.files || [];
    event.target.value = '';

    if (!file) {
        return;
    }

    if (!('BarcodeDetector' in window)) {
        showNativeUnsupportedMessage();
        return;
    }

    try {
        const bitmap = await createImageBitmap(file);
        state.barcodeDetector = state.barcodeDetector || new BarcodeDetector({ formats: ['qr_code'] });
        const barcodes = await state.barcodeDetector.detect(bitmap);
        const qrCode = barcodes.find((barcode) => barcode.rawValue);

        if (!qrCode) {
            showAlert('Nenhum QR Code foi encontrado na imagem. Tente novamente com a nota bem iluminada.', 'error');
            return;
        }

        onScanSuccess(qrCode.rawValue);
    } catch (error) {
        console.error('Erro ao ler imagem capturada:', error);
        showAlert('Nao foi possivel ler o QR Code da imagem capturada.', 'error');
    }
}

/**
 * Parar scanner de QR code
 */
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
    showScannerPlaceholder('Clique em "Iniciar Scanner" para comecar');

    if (showMessage) {
        showAlert('Scanner parado. Gere a planilha quando terminar a sessao.', 'info');
    }
}

/**
 * Toggle flash (ligar/desligar)
 */
async function toggleFlash() {
    if (!state.videoTrack) {
        showAlert('Track de video nao disponivel.', 'error');
        return;
    }

    try {
        const capabilities = state.videoTrack.getCapabilities?.() || {};

        if (!capabilities.torch) {
            showAlert('Flash nao suportado neste dispositivo.', 'error');
            return;
        }

        state.isFlashOn = !state.isFlashOn;

        await state.videoTrack.applyConstraints({
            advanced: [{ torch: state.isFlashOn }]
        });

        elements.toggleFlashBtn.classList.toggle('active', state.isFlashOn);
        showAlert(state.isFlashOn ? 'Flash ligado.' : 'Flash desligado.', state.isFlashOn ? 'success' : 'info');
    } catch (error) {
        console.error('Erro ao alternar flash:', error);
        showAlert('Erro ao controlar flash.', 'error');
    }
}

/**
 * Callback de sucesso do scanner
 */
function onScanSuccess(decodedText) {
    const normalizedValue = normalizeQrValue(decodedText);
    const now = Date.now();

    if (!normalizedValue) {
        return;
    }

    if (state.isProcessing || now - state.lastScanAt < SCAN_COOLDOWN_MS) {
        return;
    }

    if (isRecentDuplicate(normalizedValue, now)) {
        showAlert('Esta NFCe ja foi lida nesta sessao. Aponte para outra nota.', 'info');
        state.lastScanAt = now;
        return;
    }

    state.isProcessing = true;
    state.lastScanAt = now;
    state.lastScannedValue = normalizedValue;
    rememberScan(normalizedValue, now);

    elements.scanResult.style.display = 'block';
    elements.scanResult.style.animation = 'pulse 0.5s ease';
    elements.scannedUrl.textContent = shortenText(normalizedValue, 80);

    playFeedback();
    processNFCe(normalizedValue);
}

/**
 * Processar NFCe usando Scrapy Spider
 */
async function processNFCe(url) {
    clearAlerts();
    showAlert('Processando NFCe. Voce pode manter a camera apontada para a proxima nota.', 'info');

    try {
        const response = await fetch('/api/process', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ url })
        });

        const data = await response.json();

        if (!response.ok || !data.success) {
            throw new Error(data.message || data.error || 'Erro ao processar NFCe');
        }

        state.successfulScans += 1;
        updateSessionPanel(url);
        await loadStats();

        showAlert('NFCe adicionada a sessao. Continue lendo outras notas ou gere a planilha.', 'success');
    } catch (error) {
        forgetScan(url);
        console.error('Erro ao processar NFCe:', error);
        showAlert(error.message, 'error');
    } finally {
        setTimeout(() => {
            state.isProcessing = false;
            elements.scanResult.style.display = 'none';
        }, SCAN_COOLDOWN_MS);
    }
}

/**
 * Carregar estatísticas
 */
async function loadStats() {
    try {
        const response = await fetch('/api/stats');
        const data = await response.json();

        if (data.success) {
            const stats = data.stats;

            animateNumber(elements.statItems, stats.total_items);
            animateNumber(elements.statValue, stats.total_value, true);
            animateNumber(elements.statStores, stats.stores.length);
            animateNumber(elements.statDiscount, stats.total_discount, true);

            if (state.successfulScans === 0 && stats.total_items > 0) {
                updateSessionPanel();
            }
        }
    } catch (error) {
        console.error('Erro ao carregar estatisticas:', error);
    }
}

/**
 * Animar números
 */
function animateNumber(element, targetValue, isCurrency = false) {
    if (!element) {
        return;
    }

    const duration = 1000;
    const start = parseFloat(element.textContent.replace(/[^\d,.-]/g, '').replace(',', '.')) || 0;
    const end = targetValue;
    const startTime = performance.now();

    function update(currentTime) {
        const elapsed = currentTime - startTime;
        const progress = Math.min(elapsed / duration, 1);
        const easeProgress = 1 - Math.pow(1 - progress, 3);
        const current = start + (end - start) * easeProgress;

        element.textContent = isCurrency ? formatCurrency(current) : Math.round(current).toString();

        if (progress < 1) {
            requestAnimationFrame(update);
        }
    }

    requestAnimationFrame(update);
}

/**
 * Formatar valor monetário
 */
function formatCurrency(value) {
    return new Intl.NumberFormat('pt-BR', {
        style: 'currency',
        currency: 'BRL'
    }).format(value);
}

/**
 * Abrir modal com dados
 */
async function openModal() {
    elements.dataModal.style.display = 'flex';
    document.body.style.overflow = 'hidden';

    elements.loadingTable.style.display = 'flex';
    elements.emptyState.style.display = 'none';
    elements.tableWrapper.style.display = 'none';

    try {
        const response = await fetch('/api/data');
        const result = await response.json();

        if (result.success) {
            state.currentData = result.data;

            if (result.data.length === 0) {
                elements.loadingTable.style.display = 'none';
                elements.emptyState.style.display = 'flex';
            } else {
                renderTable(result.data);
                elements.loadingTable.style.display = 'none';
                elements.tableWrapper.style.display = 'block';
            }
        } else {
            showAlert(`Erro ao carregar dados: ${result.message}`, 'error');
            closeModal();
        }
    } catch (error) {
        console.error('Erro ao carregar dados:', error);
        showAlert('Erro ao carregar dados do servidor.', 'error');
        closeModal();
    }
}

/**
 * Renderizar tabela de dados
 */
function renderTable(data) {
    elements.dataTableBody.innerHTML = '';

    data.forEach((row, index) => {
        const tr = document.createElement('tr');
        tr.style.animationDelay = `${index * 0.02}s`;

        tr.innerHTML = `
            <td><strong>${escapeHtml(row.Estabelecimento || 'N/A')}</strong></td>
            <td>${escapeHtml(row.Produto || 'N/A')}</td>
            <td>${escapeHtml(row.Quantidade || 'N/A')}</td>
            <td>${escapeHtml(row.Unidade || 'N/A')}</td>
            <td><strong>${escapeHtml(row.Valor_Total || 'N/A')}</strong></td>
            <td style="color: ${row.Desconto ? 'var(--success)' : 'var(--gray-400)'}">
                ${escapeHtml(row.Desconto || '-')}
            </td>
        `;

        elements.dataTableBody.appendChild(tr);
    });
}

/**
 * Fechar modal
 */
function closeModal() {
    elements.dataModal.style.display = 'none';
    document.body.style.overflow = '';
}

/**
 * Download CSV
 */
async function handleDownload() {
    try {
        const response = await fetch('/api/download');

        if (response.ok) {
            const blob = await response.blob();
            const url = window.URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `nfce_sessao_${new Date().toISOString().slice(0, 10)}.csv`;
            document.body.appendChild(a);
            a.click();
            window.URL.revokeObjectURL(url);
            document.body.removeChild(a);

            showAlert('Planilha da sessao gerada com sucesso.', 'success');
        } else {
            const data = await response.json();
            showAlert(data.message || 'Nenhum dado disponivel para gerar a planilha.', 'error');
        }
    } catch (error) {
        console.error('Erro ao fazer download:', error);
        showAlert('Erro ao gerar a planilha.', 'error');
    }
}

/**
 * Iniciar nova sessao de leitura
 */
async function handleNewSession() {
    if (!confirm('Iniciar uma nova sessao? Os dados ja lidos nesta sessao serao removidos.')) {
        return;
    }

    await stopQRScanner(false);
    await clearServerData('Nova sessao iniciada. Leia os QRs das proximas notas.');
    resetSessionState();
}

/**
 * Limpar dados
 */
async function handleClearData() {
    if (!confirm('Tem certeza que deseja limpar TODOS os dados? Esta acao nao pode ser desfeita.')) {
        return;
    }

    await stopQRScanner(false);
    await clearServerData('Dados limpos com sucesso.');
    resetSessionState();
    closeModal();
}

async function clearServerData(successMessage) {
    try {
        const response = await fetch('/api/clear', {
            method: 'POST'
        });

        const data = await response.json();

        if (data.success) {
            showAlert(successMessage, 'success');
            await loadStats();
        } else {
            showAlert(data.message || 'Erro ao limpar dados.', 'error');
        }
    } catch (error) {
        console.error('Erro ao limpar dados:', error);
        showAlert('Erro ao limpar dados.', 'error');
    }
}

function renderScannerVideo(stream) {
    elements.qrReader.innerHTML = '';

    const video = document.createElement('video');
    video.className = 'scan-video';
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');
    video.autoplay = true;
    video.srcObject = stream;

    elements.qrReader.appendChild(video);
    return video;
}

function setScannerControls(isActive) {
    elements.startScanBtn.style.display = isActive ? 'none' : 'inline-flex';
    elements.stopScanBtn.style.display = isActive ? 'inline-flex' : 'none';
    elements.toggleFlashBtn.style.display = isActive ? 'inline-flex' : 'none';
    elements.toggleFlashBtn.classList.remove('active');
}

function setupFlashButton() {
    const capabilities = state.videoTrack?.getCapabilities?.() || {};
    elements.toggleFlashBtn.disabled = !capabilities.torch;
    elements.toggleFlashBtn.title = capabilities.torch ? 'Ligar/desligar flash' : 'Flash indisponivel neste dispositivo';
}

function stopMediaStream() {
    if (state.mediaStream) {
        state.mediaStream.getTracks().forEach((track) => track.stop());
        state.mediaStream = null;
    }
}

function showScannerPlaceholder(title, detail = '') {
    const detailHtml = detail ? `<small>${escapeHtml(detail)}</small>` : '';
    elements.qrReader.innerHTML = `
        <div class="qr-reader-placeholder">
            <div class="camera-icon">📷</div>
            <p>${escapeHtml(title)}</p>
            ${detailHtml}
        </div>
    `;
}

function showNativeUnsupportedMessage() {
    showScannerPlaceholder('Leitor nativo indisponivel neste navegador');
    showAlert('Este navegador nao oferece leitura nativa de QR Code. Use Chrome/Edge no Android ou atualize o navegador do celular.', 'error');
}

function isSecureCameraContext() {
    return window.isSecureContext || ['localhost', '127.0.0.1'].includes(window.location.hostname);
}

function getCameraErrorMessage(err) {
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        return 'Permissao negada. Toque no icone da camera no navegador e permita o acesso.';
    }

    if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
        return 'Nenhuma camera foi encontrada neste dispositivo.';
    }

    if (err.name === 'NotReadableError' || err.name === 'TrackStartError') {
        return 'A camera esta em uso por outro aplicativo. Feche outros apps de camera e tente novamente.';
    }

    if (err.name === 'NotSupportedError' || err.name === 'SecurityError') {
        return 'Acesso a camera requer HTTPS ou localhost.';
    }

    return err.message || 'Erro desconhecido ao acessar a camera.';
}

function updateSessionPanel(lastUrl = '') {
    if (!elements.sessionPanel) {
        return;
    }

    elements.sessionPanel.style.display = 'block';
    elements.sessionCount.textContent = state.successfulScans.toString();

    if (lastUrl) {
        elements.sessionLastUrl.textContent = shortenText(lastUrl, 90);
    } else if (state.successfulScans === 0) {
        elements.sessionLastUrl.textContent = 'Nenhuma nota lida ainda.';
    }
}

function resetSessionState() {
    state.successfulScans = 0;
    state.lastScanAt = 0;
    state.lastScannedValue = '';
    state.recentScans.clear();
    elements.scanResult.style.display = 'none';
    updateSessionPanel();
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
    if (!text || text.length <= maxLength) {
        return text;
    }

    return `${text.slice(0, maxLength - 3)}...`;
}

function playFeedback() {
    if ('vibrate' in navigator) {
        navigator.vibrate([120, 80, 120]);
    }

    try {
        const audioContext = new AudioContext();
        const oscillator = audioContext.createOscillator();
        const gainNode = audioContext.createGain();
        oscillator.connect(gainNode);
        gainNode.connect(audioContext.destination);
        oscillator.frequency.value = 880;
        oscillator.type = 'sine';
        gainNode.gain.setValueAtTime(0.25, audioContext.currentTime);
        oscillator.start(audioContext.currentTime);
        oscillator.stop(audioContext.currentTime + 0.08);
    } catch (error) {
        console.debug('Feedback sonoro indisponivel:', error.message);
    }
}

/**
 * Mostrar alerta
 */
function showAlert(message, type = 'success') {
    const alert = document.createElement('div');
    alert.className = `alert alert-${type}`;
    alert.setAttribute('role', 'alert');

    const icons = {
        success: '✅',
        error: '❌',
        info: 'ℹ️'
    };

    alert.innerHTML = `
        <span class="alert-icon">${icons[type] || icons.success}</span>
        <span>${escapeHtml(message)}</span>
        <button class="alert-close" aria-label="Fechar alerta">×</button>
    `;

    const closeBtn = alert.querySelector('.alert-close');
    closeBtn.addEventListener('click', () => {
        alert.remove();
    });

    elements.alertContainer.appendChild(alert);

    setTimeout(() => {
        if (alert.parentElement) {
            alert.style.opacity = '0';
            setTimeout(() => alert.remove(), 300);
        }
    }, 5000);
}

/**
 * Limpar todos os alertas
 */
function clearAlerts() {
    elements.alertContainer.innerHTML = '';
}

/**
 * Escape HTML para prevenir XSS
 */
function escapeHtml(text) {
    const map = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    };
    return String(text).replace(/[&<>"']/g, (m) => map[m]);
}

if ('serviceWorker' in navigator) {
    console.log('Service Worker suportado - PWA futuro disponivel');
}
