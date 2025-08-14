let serverPort = null;
let ws = null;
let results = [];
let progress = { completed: 0, total: 0, remainingTime: 0 };

document.addEventListener('DOMContentLoaded', () => {
    console.log('[Renderer] DOMContentLoaded fired. Document body:', document.body.innerHTML.substring(0, 200));
    console.log('[Renderer] XLSX available:', typeof XLSX !== 'undefined');

    const elements = {
        sourceSelection: document.getElementById('source-selection'),
        trackBtn: document.getElementById('track-btn'),
        cancelBtn: document.getElementById('cancel-btn'),
        exportBtn: document.getElementById('export-btn'),
        excelInput: document.getElementById('excel-input'),
        progressSection: document.getElementById('progress-section'),
        progressBar: document.getElementById('progress-bar'),
        progressText: document.getElementById('progress-text'),
        errorSection: document.getElementById('error-section'),
        resultsSection: document.getElementById('results-section'),
        resultsBody: document.getElementById('results-body')
    };

    for (const [key, element] of Object.entries(elements)) {
        if (!element) {
            console.error(`[Renderer] Element ${key} is missing from DOM`);
            showError(`Không thể tải giao diện: ${key} không tìm thấy`);
            return;
        }
    }

    if (typeof window.electronAPI === 'undefined') {
        console.error('[Renderer] electronAPI is undefined');
        showError('Không thể kết nối với server do lỗi preload');
        return;
    }

    window.electronAPI.getServerPort().then(port => {
        serverPort = port;
        console.log('[Renderer] Received server port:', port);
        initializeWebSocket();
        elements.trackBtn.disabled = false;
    }).catch(err => {
        console.error('[Renderer] Error getting server port:', err);
        showError('Không thể kết nối với server');
    });

    elements.trackBtn.addEventListener('click', () => {
        console.log('[Renderer] Track button clicked');
        handleTrack();
    });
    elements.cancelBtn.addEventListener('click', handleCancel);
    elements.exportBtn.addEventListener('click', handleExportExcel);
});

function initializeWebSocket() {
    console.log('[Renderer] Initializing WebSocket');
    ws = new WebSocket(`ws://localhost:${serverPort}`);
    ws.onopen = () => console.log('[Renderer] WebSocket connected');
    ws.onmessage = (event) => {
        console.log('[Renderer] WebSocket message received:', event.data);
        const message = JSON.parse(event.data);
        if (message.type === 'progress') {
            progress = { completed: message.completed, total: message.total, remainingTime: message.remainingTime };
            updateProgress();
        }
    };
    ws.onerror = (err) => console.error('[Renderer] WebSocket error:', err);
    ws.onclose = () => console.log('[Renderer] WebSocket closed');
}

function updateProgress() {
    console.log('[Renderer] Updating progress:', progress);
    const progressSection = document.getElementById('progress-section');
    const progressBar = document.getElementById('progress-bar');
    const progressText = document.getElementById('progress-text');
    if (!progressSection || !progressBar || !progressText) {
        console.error('[Renderer] Progress elements missing');
        return;
    }
    progressSection.classList.remove('hidden');
    const percentage = progress.total ? (progress.completed / progress.total) * 100 : 0;
    progressBar.style.width = `${percentage}%`;
    progressText.textContent = `Đang xử lý: ${progress.completed}/${progress.total} | Còn lại: ~${progress.remainingTime}s`;
}

function showError(message) {
    console.error('[Renderer] Showing error:', message);
    const errorSection = document.getElementById('error-section');
    if (!errorSection) {
        console.error('[Renderer] error-section missing');
        return;
    }
    errorSection.textContent = `Lỗi: ${message}`;
    errorSection.classList.remove('hidden');
}

async function handleTrack() {
    console.log('[Renderer] Starting track process');
    const trackBtn = document.getElementById('track-btn');
    const cancelBtn = document.getElementById('cancel-btn');
    const excelInput = document.getElementById('excel-input');
    const resultsSection = document.getElementById('results-section');
    if (!trackBtn || !cancelBtn || !excelInput || !resultsSection) {
        console.error('[Renderer] Track elements missing');
        showError('Không thể thực hiện tra cứu do lỗi giao diện');
        return;
    }
    if (!serverPort) {
        console.error('[Renderer] Server port not ready');
        showError('Server chưa sẵn sàng, vui lòng thử lại.');
        return;
    }
    if (typeof XLSX === 'undefined') {
        console.error('[Renderer] XLSX library not loaded');
        showError('Thư viện XLSX không tải được, vui lòng kiểm tra kết nối.');
        return;
    }

    const source = document.querySelector('input[name="source"]:checked')?.value;
    if (!source) {
        console.error('[Renderer] No source selected');
        showError('Vui lòng chọn nguồn (Maersk hoặc ONE).');
        return;
    }

    document.getElementById('error-section').classList.add('hidden');
    resultsSection.classList.add('hidden');
    document.getElementById('export-btn').disabled = true;
    trackBtn.disabled = true;
    trackBtn.textContent = 'Đang tra cứu...';
    cancelBtn.classList.remove('hidden');
    updateProgress();

    const file = excelInput.files[0];
    if (!file) {
        console.error('[Renderer] No Excel file selected');
        showError('Vui lòng upload file Excel.');
        resetButtons();
        return;
    }

    try {
        console.log('[Renderer] Reading Excel file');
        const arrayBuffer = await file.arrayBuffer();
        const workbook = XLSX.read(arrayBuffer, { type: 'array' });
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        const data = XLSX.utils.sheet_to_json(sheet, { header: 1 });

        const items = [];
        for (let i = 1; i < data.length; i++) {
            const row = data[i];
            if (row.length >= 2 && row[0] && row[1]) {
                items.push({ company: row[0].trim(), trackingId: row[1].toString().trim() });
            }
        }
        console.log('[Renderer] Excel data:', items);

        if (items.length === 0) {
            console.error('[Renderer] Excel file contains no valid data');
            showError('File Excel không chứa dữ liệu hợp lệ.');
            resetButtons();
            return;
        }

        console.log(`[Renderer] Sending POST /track request for source: ${source}`);
        const response = await fetch(`http://localhost:${serverPort}/track`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items, source })
        });
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }
        results = await response.json();
        console.log('[Renderer] Received tracking results:', results);
        renderResults();
        document.getElementById('export-btn').disabled = false;
    } catch (err) {
        console.error('[Renderer] Error processing track:', err);
        showError('Lỗi khi xử lý file hoặc lấy dữ liệu: ' + err.message);
    } finally {
        resetButtons();
    }

    function resetButtons() {
        console.log('[Renderer] Resetting buttons');
        trackBtn.disabled = false;
        trackBtn.textContent = 'Tra cứu';
        cancelBtn.classList.add('hidden');
        document.getElementById('progress-section').classList.add('hidden');
        progress = { completed: 0, total: 0, remainingTime: 0 };
    }
}

function handleCancel() {
    console.log('[Renderer] Cancel button clicked');
    const trackBtn = document.getElementById('track-btn');
    const cancelBtn = document.getElementById('cancel-btn');
    if (!trackBtn || !cancelBtn) {
        console.error('[Renderer] Cancel elements missing');
        return;
    }
    fetch(`http://localhost:${serverPort}/cancel`, {
        method: 'POST'
    })
        .then(() => {
            console.log('[Renderer] Tracking request cancelled');
            showError('Yêu cầu tra cứu đã bị hủy');
            trackBtn.disabled = false;
            trackBtn.textContent = 'Tra cứu';
            cancelBtn.classList.add('hidden');
            document.getElementById('progress-section').classList.add('hidden');
        })
        .catch(err => {
            console.error('[Renderer] Error cancelling request:', err);
            showError('Lỗi khi hủy yêu cầu: ' + err.message);
        });
}

function handleExportExcel() {
    console.log('[Renderer] Export Excel button clicked');
    const workbook = XLSX.utils.book_new();
    const sheetData = results.map(result => {
        const row = {
            'Company': result.company,
            'Tracking ID': result.trackingId,
            'Status': result.error ? 'Error' : 'Success'
        };
        if (result.error) {
            row.Error = result.error;
        } else {
            Object.entries(result.data.summary).forEach(([key, value]) => {
                row[`Summary_${key}`] = value;
            });
            if (result.data.container.Containers) {
                result.data.container.Containers.forEach((container, i) => {
                    Object.entries(container).forEach(([key, value]) => {
                        row[`Container${i + 1}_${key}`] = value;
                    });
                });
            } else {
                Object.entries(result.data.container).forEach(([key, value]) => {
                    row[`Container_${key}`] = value;
                });
            }
            result.data.milestones.forEach((m, i) => {
                row[`Milestone${i + 1}_Location`] = m.location;
                row[`Milestone${i + 1}_Event`] = m.event;
                row[`Milestone${i + 1}_Date`] = m.date;
                row[`Milestone${i + 1}_Details`] = m.details;
            });
        }
        return row;
    });
    const sheet = XLSX.utils.json_to_sheet(sheetData);
    XLSX.utils.book_append_sheet(workbook, sheet, 'Tracking Results');
    XLSX.writeFile(workbook, `tracking_${Date.now()}.xlsx`);
    console.log('[Renderer] Excel file exported successfully');
}

function renderResults() {
    console.log('[Renderer] Rendering tracking results');
    const tbody = document.getElementById('results-body');
    if (!tbody) {
        console.error('[Renderer] results-body missing');
        showError('Không thể hiển thị kết quả do lỗi giao diện');
        return;
    }
    tbody.innerHTML = '';
    results.forEach((result, index) => {
        const row = document.createElement('tr');
        row.className = 'border-b';
        row.innerHTML = `
            <td class="p-2">${result.company}</td>
            <td class="p-2">${result.trackingId}</td>
            <td class="p-2">${result.error ? 'Error' : 'Success'}</td>
            <td class="p-2">${result.data?.summary['Bill of Lading Number'] || 'N/A'}</td>
            <td class="p-2">${result.data?.container['Current Location'] || (result.data?.container.Containers ? result.data.container.Containers[0]['Current Location'] : 'N/A')}</td>
            <td class="p-2">
                <button class="detail-btn text-blue-600 hover:underline" data-id="${result.trackingId}">
                    ${result.error ? 'Hide' : 'Show'}
                </button>
            </td>
        `;
        tbody.appendChild(row);

        if (!result.error) {
            const detailRow = document.createElement('tr');
            detailRow.id = `detail-${result.trackingId}`;
            detailRow.className = 'hidden';
            let containerHtml = '';
            if (result.data.container.Containers) {
                containerHtml = result.data.container.Containers.map((container, i) => `
                    <div>
                        <h4 class="font-semibold">Container ${i + 1}</h4>
                        ${Object.entries(container).map(([key, value]) => `
                            <p><strong>${key}:</strong> ${value}</p>
                        `).join('')}
                    </div>
                `).join('');
            } else {
                containerHtml = `
                    <div>
                        <h4 class="font-semibold">Container</h4>
                        ${Object.entries(result.data.container).map(([key, value]) => `
                            <p><strong>${key}:</strong> ${value}</p>
                        `).join('')}
                    </div>
                `;
            }
            detailRow.innerHTML = `
                <td colspan="6" class="p-4 bg-gray-50">
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div>
                            <h4 class="font-semibold">Summary</h4>
                            ${Object.entries(result.data.summary).map(([key, value]) => `
                                <p><strong>${key}:</strong> ${value}</p>
                            `).join('')}
                        </div>
                        ${containerHtml}
                        <div>
                            <h4 class="font-semibold">Milestones</h4>
                            ${result.data.milestones.map((m, i) => `
                                <div class="mb-2">
                                    <p><strong>Location:</strong> ${m.location}</p>
                                    <p><strong>Event:</strong> ${m.event}</p>
                                    <p><strong>Date:</strong> ${m.date}</p>
                                    <p><strong>Details:</strong> ${m.details}</p>
                                </div>
                            `).join('')}
                        </div>
                    </div>
                </td>
            `;
            tbody.appendChild(detailRow);
        }
    });

    document.querySelectorAll('.detail-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            console.log('[Renderer] Detail button clicked:', btn.dataset.id);
            const id = btn.dataset.id;
            const detailRow = document.getElementById(`detail-${id}`);
            if (detailRow) {
                detailRow.classList.toggle('hidden');
                btn.textContent = detailRow.classList.contains('hidden') ? 'Show' : 'Hide';
            }
        });
    });

    document.getElementById('results-section').classList.remove('hidden');
    console.log('[Renderer] Results rendered');
}