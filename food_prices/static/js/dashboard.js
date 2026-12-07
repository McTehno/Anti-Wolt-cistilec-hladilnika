/**
 * Skripta za dinamično krmiljenje nadzorne plošče statističnih cen (Anti-Wolt)
 * 
 * Skrbi za:
 * - Asinhrono pridobivanje podatkov (fetch API) ob nalaganju strani (DOMContentLoaded).
 * - Upodabljanje in posodabljanje interaktivnih grafov s knjižnico Chart.js.
 * - Dinamično filtriranje tabele živil (iskanje, kategorija, leto).
 * - Primerjavo stroškov domače kuhinje napram gostinski ponudbi (Anti-Wolt metrika).
 * - Osvežitev podatkov neposredno iz SiStat / OPSI prek POST klica.
 */

// Globalne reference na primerke grafov (za uničenje in ponovno risanje ob spremembi podatkov)
let chartComparisonInstance = null;
let chartHistoryInstance = null;
let chartInflationInstance = null;

// Shranjeni metapodatki in aktivni SSE povezavi (gRPC stream + RabbitMQ dogodki)
let appMetadata = null;
let activeInflationStream = null;
let activeFridgeEventStream = null;

// Ob zagonu dokumenta (DOMContentLoaded)
document.addEventListener('DOMContentLoaded', async () => {
    console.log("Inicializacija nadzorne plošče Anti-Wolt ...");

    // 1. Naloži začetne metapodatke (leta, kategorije) ter preveri gRPC, Named Pipe in RabbitMQ povezavo
    await Promise.all([
        initMetadataAndFilters(),
        checkGrpcStatus(),
        checkPipeStatus(),
        checkRabbitStatus()
    ]);

    // 2. Dinamično napolni grafe in tabelo ob nalaganju (podatki pridejo prek gRPC)
    const defaultYear = appMetadata && appMetadata.years ? appMetadata.years[appMetadata.years.length - 1] : 2025;

    await Promise.all([
        loadAntiWoltComparison(defaultYear),
        loadInflationLeaders(2018, defaultYear),
        loadProductHistory('Testenine'),
        loadFilteredPrices()
    ]);

    // 3. Poveži poslušalce dogodkov za interaktivno filtriranje in gRPC pretakanje
    setupEventListeners();
});

/**
 * Preveri dosegljivost gRPC strežnika in posodobi značko stanja v glavi strani.
 */
async function checkGrpcStatus() {
    const badge = document.getElementById('grpc-status-badge');
    const dot = document.getElementById('grpc-status-dot');
    const text = document.getElementById('grpc-status-text');
    if (!badge || !dot || !text) return;

    try {
        const resp = await fetch('/api/grpc-status');
        const json = await resp.json();

        if (json.connected) {
            badge.className = 'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-indigo-900/90 text-indigo-100 border border-indigo-400';
            dot.className = 'w-2 h-2 mr-1.5 bg-indigo-300 rounded-full animate-pulse';
            text.textContent = `gRPC (${json.target})`;
        } else {
            badge.className = 'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-rose-900/90 text-rose-100 border border-rose-500';
            dot.className = 'w-2 h-2 mr-1.5 bg-rose-400 rounded-full';
            text.textContent = 'gRPC nedosegljiv';
        }
    } catch (err) {
        console.error("Napaka pri preverjanju gRPC stanja:", err);
        text.textContent = 'gRPC napaka';
    }
}

/**
 * Preveri dosegljivost strežniškega procesa poimenovane cevi (Named Pipe) in posodobi UI značko.
 */
async function checkPipeStatus() {
    const badge = document.getElementById('pipe-status-badge');
    const dot = document.getElementById('pipe-status-dot');
    const text = document.getElementById('pipe-status-text');
    const unavailableBox = document.getElementById('pipe-unavailable-box');
    if (!badge || !dot || !text) return false;

    try {
        const resp = await fetch('/api/pipe-status');
        const json = await resp.json();

        if (json.connected) {
            badge.className = 'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-amber-900/90 text-amber-100 border border-amber-400';
            dot.className = 'w-2 h-2 mr-1.5 bg-amber-300 rounded-full animate-pulse';
            text.textContent = `Named Pipe (PID ${json.server_pid})`;
            if (unavailableBox) unavailableBox.classList.add('hidden');
            return true;
        } else {
            badge.className = 'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-slate-800 text-amber-200 border border-amber-500/70';
            dot.className = 'w-2 h-2 mr-1.5 bg-amber-400 rounded-full';
            text.textContent = 'Named Pipe čaka';
            return false;
        }
    } catch (err) {
        console.error("Napaka pri preverjanju Named Pipe stanja:", err);
        text.textContent = 'Named Pipe napaka';
        return false;
    }
}

/**
 * Preveri dosegljivost posrednika RabbitMQ in posodobi značko v glavi strani.
 */
async function checkRabbitStatus() {
    const badge = document.getElementById('rabbit-status-badge');
    const dot = document.getElementById('rabbit-status-dot');
    const text = document.getElementById('rabbit-status-text');
    const unavailableBox = document.getElementById('rabbit-unavailable-box');
    if (!badge || !dot || !text) return false;

    try {
        const resp = await fetch('/api/rabbit-status');
        const json = await resp.json();

        if (json.connected) {
            badge.className = 'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-orange-900/90 text-orange-100 border border-orange-400';
            dot.className = 'w-2 h-2 mr-1.5 bg-orange-300 rounded-full animate-pulse';
            const pendingText = json.commands_pending > 0 ? ` (${json.commands_pending} v vrsti)` : '';
            text.textContent = `RabbitMQ${pendingText}`;
            if (unavailableBox) unavailableBox.classList.add('hidden');
            return true;
        } else {
            badge.className = 'inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-rose-900/90 text-rose-100 border border-rose-500';
            dot.className = 'w-2 h-2 mr-1.5 bg-rose-400 rounded-full';
            text.textContent = 'RabbitMQ nedosegljiv';
            return false;
        }
    } catch (err) {
        console.error("Napaka pri preverjanju RabbitMQ stanja:", err);
        text.textContent = 'RabbitMQ napaka';
        return false;
    }
}

/**
 * Pridobi metapodatke o tabeli ter inicializira spustne sezname (dropdown-e).
 */
async function initMetadataAndFilters() {
    try {
        const response = await fetch('/api/metadata');
        const json = await response.json();

        if (json.status !== 'success') {
            throw new Error(json.message || "Neuspešen klic metapodatkov");
        }

        appMetadata = json.data;

        // Posodobi KPI kartice
        document.getElementById('kpi-products-count').textContent = `${appMetadata.distinct_products} izdelkov`;
        if (appMetadata.years && appMetadata.years.length > 0) {
            const minYear = appMetadata.years[0];
            const maxYear = appMetadata.years[appMetadata.years.length - 1];
            document.getElementById('kpi-years-range').textContent = `${minYear} – ${maxYear}`;
        }

        // Napolni izbirnik let za primerjalnik, tabelo in realnočasovni gRPC stream
        const yearSelectComp = document.getElementById('comparison-year-select');
        const yearSelectFilter = document.getElementById('filter-year');
        const streamStartYear = document.getElementById('stream-start-year');
        const streamEndYear = document.getElementById('stream-end-year');
        yearSelectComp.innerHTML = '';
        yearSelectFilter.innerHTML = '';
        if (streamStartYear) streamStartYear.innerHTML = '';
        if (streamEndYear) streamEndYear.innerHTML = '';

        appMetadata.years.slice().reverse().forEach(y => {
            yearSelectComp.add(new Option(y, y));
            yearSelectFilter.add(new Option(y, y));
            if (streamEndYear) streamEndYear.add(new Option(y, y));
        });

        appMetadata.years.forEach(y => {
            if (streamStartYear) streamStartYear.add(new Option(y, y));
        });

        // Napolni izbirnik kategorij za tabelo in za gRPC stream
        const catSelect = document.getElementById('filter-category');
        const streamCatSelect = document.getElementById('stream-category');
        catSelect.innerHTML = '<option value="Vse">Vse prehranske kategorije</option>';
        if (streamCatSelect) {
            streamCatSelect.innerHTML = '<option value="Vse">Vse prehranske kategorije</option>';
        }
        appMetadata.food_categories.forEach(cat => {
            catSelect.add(new Option(cat, cat));
            if (streamCatSelect) {
                streamCatSelect.add(new Option(cat, cat));
            }
        });

        // Napolni začetni nabor izdelkov za zgodovino
        initProductHistoryDropdown();

    } catch (err) {
        console.error("Napaka pri nalaganju metapodatkov:", err);
    }
}

/**
 * Napolni spustni meni z najbolj priljubljenimi živili za časovni trend.
 */
function initProductHistoryDropdown() {
    const historySelect = document.getElementById('product-history-select');
    historySelect.innerHTML = '';

    const popularProducts = [
        'Testenine',
        'Riž, beli',
        'Kruh (bel, polbel, črn)',
        'Moka, pšenična, razen polnozrnata',
        'Mleko, trajno, polnomastno',
        'Sir',
        'Jajca',
        'Meso, piščančje brez kosti',
        'Meso, goveje brez kosti',
        'Maslo',
        'Kava, klasična',
        'Jabolka',
        'Paradižnik, sveži',
        'Pica, velika',
        'Meni, kosilo'
    ];

    popularProducts.forEach(prod => {
        const opt = new Option(prod, prod);
        historySelect.add(opt);
    });
}

/**
 * Naloži in izriše Anti-Wolt primerjalni graf med domačim kuhanjem in gostinstvom.
 */
async function loadAntiWoltComparison(year) {
    const container = document.getElementById('comparison-cards-container');
    try {
        const response = await fetch(`/api/comparison?year=${year}`);
        const res = await response.json();

        if (res.status !== 'success') return;
        const data = res.data;

        // Posodobi povprečni prihranek v KPI kartici
        document.getElementById('kpi-avg-savings').textContent = `~${data.average_savings_pct} %`;

        // Priprava podatkov za Chart.js
        const labels = data.comparisons.map(c => c.meal);
        const homeCosts = data.comparisons.map(c => c.home_cost);
        const restCosts = data.comparisons.map(c => c.restaurant_cost);

        renderComparisonChart(labels, homeCosts, restCosts, year);

        // Dinamično ustvari informativne kartice s prihranki
        container.innerHTML = '';
        data.comparisons.forEach(c => {
            const card = document.createElement('div');
            card.className = 'bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs flex justify-between items-center hover:bg-emerald-50 transition';
            card.innerHTML = `
                <div>
                    <p class="font-bold text-slate-800">${c.meal}</p>
                    <p class="text-slate-500 text-[11px]">${c.home_title}</p>
                    <div class="mt-1 flex items-center space-x-2">
                        <span class="inline-block px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold font-mono">Doma: ${c.home_cost.toFixed(2)} €</span>
                        <span class="text-slate-400">vs</span>
                        <span class="inline-block px-1.5 py-0.5 rounded bg-rose-100 text-rose-800 font-semibold font-mono">Gostinstvo: ${c.restaurant_cost.toFixed(2)} €</span>
                    </div>
                </div>
                <div class="text-right pl-3">
                    <p class="text-base font-extrabold text-emerald-600 font-mono">-${c.savings_pct}%</p>
                    <p class="text-[11px] text-slate-500 font-medium font-mono">Prihranek ${c.savings_eur.toFixed(2)} €</p>
                </div>
            `;
            container.appendChild(card);
        });

    } catch (err) {
        console.error("Napaka pri nalaganju Anti-Wolt primerjave:", err);
    }
}

/**
 * Izris stolpčnega grafa Anti-Wolt primerjave z uporabo Chart.js.
 */
function renderComparisonChart(labels, homeCosts, restCosts, year) {
    const ctx = document.getElementById('chartComparison').getContext('2d');

    if (chartComparisonInstance) {
        chartComparisonInstance.destroy();
    }

    chartComparisonInstance = new Chart(ctx, {
        type: 'bar',
        data: {
            labels: labels,
            datasets: [
                {
                    label: 'Domača priprava (ocene surovin)',
                    data: homeCosts,
                    backgroundColor: 'rgba(16, 185, 129, 0.85)', // Emerald
                    borderColor: 'rgb(16, 185, 129)',
                    borderWidth: 1,
                    borderRadius: 6
                },
                {
                    label: 'Gostinska porcija / dostava',
                    data: restCosts,
                    backgroundColor: 'rgba(239, 68, 68, 0.85)', // Rdeča
                    borderColor: 'rgb(239, 68, 68)',
                    borderWidth: 1,
                    borderRadius: 6
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: {
                    position: 'top',
                    labels: { boxWidth: 14, font: { size: 11, family: 'sans-serif' } }
                },
                tooltip: {
                    callbacks: {
                        label: function (context) {
                            return ` ${context.dataset.label}: ${context.parsed.y.toFixed(2)} €`;
                        }
                    }
                }
            },
            scales: {
                y: {
                    beginAtZero: true,
                    ticks: {
                        callback: val => `${val} €`,
                        font: { size: 10 }
                    },
                    grid: { color: 'rgba(226, 232, 240, 0.6)' }
                },
                x: {
                    ticks: { font: { size: 11, weight: 'bold' } },
                    grid: { display: false }
                }
            }
        }
    });
}

/**
 * Naloži časovni trend cen za izbrani izdelek.
 */
async function loadProductHistory(productName) {
    try {
        const response = await fetch(`/api/history?product=${encodeURIComponent(productName)}`);
        const res = await response.json();

        if (res.status !== 'success' || !res.data.found) {
            console.warn("Izdelek ni bil najden:", productName);
            return;
        }

        const data = res.data;

        // Posodobi informativno vrstico
        document.getElementById('history-prod-name').textContent = data.product_name;
        document.getElementById('history-prod-unit').textContent = `(${data.unit})`;

        const sign = data.diff_eur >= 0 ? '+' : '';
        const changeSpan = document.getElementById('history-prod-change');
        changeSpan.textContent = `${sign}${data.diff_eur.toFixed(2)} € (${sign}${data.diff_pct.toFixed(1)} %)`;

        if (data.diff_eur > 0) {
            changeSpan.className = 'font-bold text-rose-600 ml-1 font-mono';
        } else {
            changeSpan.className = 'font-bold text-emerald-600 ml-1 font-mono';
        }

        renderHistoryChart(data.years, data.prices, data.product_name, data.unit);

    } catch (err) {
        console.error("Napaka pri nalaganju zgodovine izdelka:", err);
    }
}

/**
 * Izris linijskega grafa časovnega trenda s Chart.js.
 */
function renderHistoryChart(years, prices, productName, unit) {
    const ctx = document.getElementById('chartHistory').getContext('2d');

    if (chartHistoryInstance) {
        chartHistoryInstance.destroy();
    }

    chartHistoryInstance = new Chart(ctx, {
        type: 'line',
        data: {
            labels: years,
            datasets: [{
                label: `Cena v EUR (${unit})`,
                data: prices,
                borderColor: 'rgb(37, 99, 235)', // Modra
                backgroundColor: 'rgba(37, 99, 235, 0.1)',
                borderWidth: 2.5,
                fill: true,
                tension: 0.3,
                pointBackgroundColor: 'rgb(37, 99, 235)',
                pointRadius: 4,
                pointHoverRadius: 6
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { display: false },
                tooltip: {
                    callbacks: {
                        label: ctx => ` Cena: ${ctx.parsed.y.toFixed(2)} € / ${unit}`
                    }
                }
            },
            scales: {
                y: {
                    beginAtZero: false,
                    ticks: {
                        callback: val => `${val.toFixed(2)} €`,
                        font: { size: 10 }
                    },
                    grid: { color: 'rgba(226, 232, 240, 0.6)' }
                },
                x: {
                    grid: { display: false },
                    ticks: { font: { size: 10 } }
                }
            }
        }
    });
}

/**
 * Naloži rekorderje podražitev (inflacijo) in izriše vodoravni stolpčni graf.
 */
async function loadInflationLeaders(startYear = 2018, endYear = 2025) {
    try {
        const response = await fetch(`/api/inflation?start_year=${startYear}&end_year=${endYear}&limit=7`);
        const res = await response.json();

        if (res.status !== 'success') return;
        const items = res.data;

        const labels = items.map(i => i.product_name);
        const pctValues = items.map(i => i.diff_pct);

        const ctx = document.getElementById('chartInflation').getContext('2d');
        if (chartInflationInstance) {
            chartInflationInstance.destroy();
        }

        chartInflationInstance = new Chart(ctx, {
            type: 'bar',
            data: {
                labels: labels,
                datasets: [{
                    label: `Podražitev v % (${startYear} → ${endYear})`,
                    data: pctValues,
                    backgroundColor: 'rgba(225, 29, 72, 0.8)', // Rose
                    borderColor: 'rgb(225, 29, 72)',
                    borderWidth: 1,
                    borderRadius: 4
                }]
            },
            options: {
                indexAxis: 'y', // Vodoravni stolpci
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                    legend: { display: false },
                    tooltip: {
                        callbacks: {
                            label: function (ctx) {
                                const item = items[ctx.dataIndex];
                                return ` Rast: +${ctx.parsed.x.toFixed(1)}% (${item.start_price.toFixed(2)}€ → ${item.end_price.toFixed(2)}€)`;
                            }
                        }
                    }
                },
                scales: {
                    x: {
                        beginAtZero: true,
                        ticks: {
                            callback: val => `+${val}%`,
                            font: { size: 10 }
                        },
                        grid: { color: 'rgba(226, 232, 240, 0.6)' }
                    },
                    y: {
                        ticks: { font: { size: 10 } },
                        grid: { display: false }
                    }
                }
            }
        });

    } catch (err) {
        console.error("Napaka pri nalaganju rekorderjev inflacije:", err);
    }
}

/**
 * Dinamično naloži in prikaže tabelo s cenami glede na izbrane filtre.
 */
async function loadFilteredPrices() {
    const year = document.getElementById('filter-year').value;
    const category = document.getElementById('filter-category').value;
    const search = document.getElementById('filter-search').value.trim();

    const tbody = document.getElementById('prices-table-body');
    tbody.innerHTML = `
        <tr>
            <td colspan="6" class="text-center py-6 text-slate-400">
                <i class="fa-solid fa-spinner fa-spin text-lg"></i>
                <p class="mt-1">Nalagam podatke o cenah ...</p>
            </td>
        </tr>
    `;

    try {
        let url = `/api/prices?year=${year}`;
        if (category && category !== 'Vse') {
            url += `&category=${encodeURIComponent(category)}`;
        }
        if (search) {
            url += `&search=${encodeURIComponent(search)}`;
        }

        const response = await fetch(url);
        const res = await response.json();

        if (res.status !== 'success') {
            tbody.innerHTML = `<tr><td colspan="6" class="text-center text-rose-500 py-4">${escapeHtml(res.message || 'Napaka pri pridobivanju podatkov.')}</td></tr>`;
            return;
        }

        const rows = res.data;
        document.getElementById('table-results-count').textContent = `Prikazujem ${rows.length} rezultatov`;

        if (rows.length === 0) {
            tbody.innerHTML = `<tr><td colspan="6" class="text-center py-6 text-slate-400">Ni zadetkov za izbrane filtre.</td></tr>`;
            return;
        }

        tbody.innerHTML = '';
        rows.forEach(item => {
            const tr = document.createElement('tr');
            tr.className = 'border-b border-slate-100 hover:bg-slate-50 transition';
            tr.innerHTML = `
                <td class="px-4 py-2.5 font-medium text-slate-800">${item.product_name}</td>
                <td class="px-4 py-2.5 text-slate-500 font-mono">${item.unit}</td>
                <td class="px-4 py-2.5 text-slate-500 text-[11px]">${item.category}</td>
                <td class="px-4 py-2.5 text-slate-600 font-mono">${item.year}</td>
                <td class="px-4 py-2.5 text-right font-bold text-slate-800 font-mono">${item.price_eur.toFixed(2)} €</td>
                <td class="px-4 py-2.5 text-center">
                    <button class="btn-show-trend inline-flex items-center px-2 py-1 rounded bg-blue-50 hover:bg-blue-100 text-blue-700 text-[11px] font-medium transition"
                            data-product="${item.product_name}">
                        <i class="fa-solid fa-chart-line mr-1"></i> Trend
                    </button>
                </td>
            `;
            tbody.appendChild(tr);
        });

        // Dodaj dogodke za gumbe 'Trend' v tabeli
        document.querySelectorAll('.btn-show-trend').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const prod = e.currentTarget.getAttribute('data-product');
                // Posodobi izbirnik in naloži graf
                document.getElementById('product-history-select').value = prod;
                loadProductHistory(prod);
                // Pomakni se do grafa
                document.getElementById('chartHistory').scrollIntoView({ behavior: 'smooth', block: 'center' });
            });
        });

    } catch (err) {
        console.error("Napaka pri filtriranju tabele:", err);
        tbody.innerHTML = `<tr><td colspan="6" class="text-center text-rose-500 py-4">Prišlo je do napake pri prenosu podatkov.</td></tr>`;
    }
}

/**
 * Povezava poslušalcev dogodkov (event listeners) za interaktivnost.
 */
function setupEventListeners() {
    // 1. Sprememba leta pri Anti-Wolt primerjalniku
    document.getElementById('comparison-year-select').addEventListener('change', (e) => {
        loadAntiWoltComparison(e.target.value);
    });

    // 2. Sprememba izbranega živila za zgodovino
    document.getElementById('product-history-select').addEventListener('change', (e) => {
        loadProductHistory(e.target.value);
    });

    // 3. Filtri tabele
    document.getElementById('filter-year').addEventListener('change', loadFilteredPrices);
    document.getElementById('filter-category').addEventListener('change', loadFilteredPrices);

    // Iskalno polje z zakasnitvijo (debounce)
    let searchTimeout = null;
    document.getElementById('filter-search').addEventListener('input', () => {
        clearTimeout(searchTimeout);
        searchTimeout = setTimeout(loadFilteredPrices, 300);
    });

    // 4. Gumb za prisilno osvežitev podatkov iz OPSI / SiStat
    const btnRefresh = document.getElementById('btn-refresh');
    const refreshIcon = document.getElementById('btn-refresh-icon');

    btnRefresh.addEventListener('click', async () => {
        btnRefresh.disabled = true;
        refreshIcon.classList.add('spinning');

        try {
            const resp = await fetch('/api/refresh', { method: 'POST' });
            const json = await resp.json();

            if (json.status === 'success') {
                alert("Uspešno osveženo! Preneseni so sveži podatki iz SiStat (0411005S.px).");
                // Ponovno naloži vse poglede
                await initMetadataAndFilters();
                const defaultYear = appMetadata.years[appMetadata.years.length - 1];
                await Promise.all([
                    loadAntiWoltComparison(defaultYear),
                    loadInflationLeaders(2018, defaultYear),
                    loadProductHistory(document.getElementById('product-history-select').value || 'Testenine'),
                    loadFilteredPrices()
                ]);
            } else {
                alert(`Napaka pri osveževanju: ${json.message}`);
            }
        } catch (err) {
            console.error("Napaka pri klicu osvežitve:", err);
            alert("Napaka pri povezavi s strežnikom.");
        } finally {
            btnRefresh.disabled = false;
            refreshIcon.classList.remove('spinning');
        }
    });

    // 5. Inicializacija in povezava AI Kulinaričnega asistenta (LLM)
    initAiAdvisor();

    // 6. Povezava realnočasovnega gRPC streaming pregleda podražitev (SSE / EventSource)
    initInflationStream();

    // 7. Povezava lokalnega iskalnika receptov prek poimenovane cevi (Named Pipe)
    initNamedPipeMatcher();

    // 8. Povezava pametnega hladilnika v živo prek dogodkovnega vodila RabbitMQ + SSE
    initRabbitFridge();
}

/**
 * Pridobi opis trenutnega lokalnega časa in dneva v brskalniku za kontekstualno
 * obogatitev dinamičnega LLM prompta.
 * 
 * Ta funkcija izpolnjuje zahtevo po zbiranju spreminjajočih se kontekstualnih podatkov
 * (čas v brskalniku), kar modelu omogoča, da npr. zjutraj predlaga zajtrk, opoldne kosilo ipd.
 */
function getClientTimeContext() {
    const now = new Date();
    const days = ['Nedelja', 'Ponedeljek', 'Torek', 'Sreda', 'Četrtek', 'Petek', 'Sobota'];
    const dayName = days[now.getDay()];
    const hours = now.getHours().toString().padStart(2, '0');
    const mins = now.getMinutes().toString().padStart(2, '0');

    let period = 'popoldan';
    const h = now.getHours();
    if (h < 10) period = 'zgodaj zjutraj';
    else if (h < 12) period = 'dopoldan';
    else if (h < 15) period = 'čas kosila';
    else if (h < 18) period = 'popoldan';
    else if (h < 22) period = 'večer';
    else period = 'pozna noč';

    return `${dayName}, ${hours}:${mins} (${period})`;
}

/**
 * Nastavi poslušalce in logiko za interaktivni odsek Anti-Wolt AI Chef.
 */
function initAiAdvisor() {
    // 1. Zaznaj in prikaži trenutni časovni kontekst
    const contextDisplay = document.getElementById('ai-context-display');
    if (contextDisplay) {
        contextDisplay.textContent = getClientTimeContext();
    }

    // 2. Poslušalci za hitre značke sestavin (Quick pills)
    const quickButtons = document.querySelectorAll('.btn-quick-ing');
    const ingredientsTextarea = document.getElementById('ai-input-ingredients');

    quickButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            const ingredient = btn.getAttribute('data-ingredient');
            if (!ingredient) return;

            let currentText = ingredientsTextarea.value.trim();
            if (currentText.length > 0) {
                // Če sestavina še ni vpisana, jo dodamo z vejico
                if (!currentText.toLowerCase().includes(ingredient.toLowerCase())) {
                    ingredientsTextarea.value = `${currentText}, ${ingredient}`;
                }
            } else {
                ingredientsTextarea.value = ingredient;
            }
            ingredientsTextarea.focus();
        });
    });

    // 3. Poslušalec za oddajo obrazca za generiranje recepta z AI
    const form = document.getElementById('ai-recipe-form');
    if (!form) return;

    form.addEventListener('submit', async (e) => {
        // Preprečimo privzeto ponovno nalaganje strani
        e.preventDefault();

        const ingredients = ingredientsTextarea.value.trim();
        if (!ingredients) {
            alert("Prosimo, vnesite vsaj eno sestavino, ki jo imate na voljo v hladilniku.");
            ingredientsTextarea.focus();
            return;
        }

        const maxTime = document.getElementById('ai-select-time').value;
        const servings = document.getElementById('ai-select-servings').value;
        const mealType = document.getElementById('ai-select-meal').value;
        const diet = document.getElementById('ai-select-diet').value;
        const clientContext = getClientTimeContext();

        // Elementi uporabniškega vmesnika za preklop stanj
        const placeholderCard = document.getElementById('ai-placeholder-card');
        const loadingCard = document.getElementById('ai-loading-card');
        const contentCard = document.getElementById('ai-card-content');
        const submitBtn = document.getElementById('btn-submit-ai');
        const btnText = document.getElementById('btn-ai-text');
        const btnIcon = document.getElementById('btn-ai-icon');

        // Preklop v stanje nalaganja
        placeholderCard.classList.add('hidden');
        contentCard.classList.add('hidden');
        loadingCard.classList.remove('hidden');

        submitBtn.disabled = true;
        btnText.textContent = "AI razmišlja ...";
        btnIcon.className = "fa-solid fa-spinner fa-spin mr-2 text-sm";

        try {
            // Sestavimo dinamično JSON telo za POST zahtevek
            const payload = {
                ingredients: ingredients,
                max_time: maxTime,
                servings: servings,
                meal_type: mealType,
                diet: diet,
                client_context: clientContext
            };

            const response = await fetch('/api/ai-recipe', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            });

            const result = await response.json();

            if (result.status !== 'success') {
                throw new Error(result.message || "Prišlo je do napake pri generiranju recepta.");
            }

            // Podatki so uspešno deserializirani v razred AiRecipeRecommendation na backendu
            const recipe = result.data;

            // Napolnimo HTML elemente z vsebino
            document.getElementById('ai-recipe-title').textContent = recipe.ime_jedi;
            document.getElementById('ai-recipe-desc').textContent = recipe.kratek_opis;
            document.getElementById('ai-recipe-difficulty').textContent = recipe.zahtevnost;
            document.getElementById('ai-recipe-portions').textContent = `${recipe.porcije} ${recipe.porcije === 1 ? 'porcija' : recipe.porcije === 2 ? 'porciji' : 'porcije'}`;
            document.getElementById('ai-recipe-time').textContent = `${recipe.cas_priprave_min} min`;
            document.getElementById('ai-recipe-cost').textContent = `~${recipe.ocena_stroska_doma_eur.toFixed(2)} €`;

            // Prikaz prihranka s plusom in zeleno barvo
            const savingsElem = document.getElementById('ai-recipe-savings');
            savingsElem.textContent = `+${recipe.ocena_prihranka_napram_dostavi_eur.toFixed(2)} €`;

            // Porabljene sestavine iz hladilnika (zelene kljukice)
            const usedList = document.getElementById('ai-recipe-used-ingredients');
            usedList.innerHTML = '';
            if (recipe.uporabljene_sestavine && recipe.uporabljene_sestavine.length > 0) {
                recipe.uporabljene_sestavine.forEach(item => {
                    const li = document.createElement('li');
                    li.className = 'flex items-start';
                    li.innerHTML = `<i class="fa-solid fa-circle-check text-emerald-600 mt-0.5 mr-2 text-xs flex-shrink-0"></i><span>${escapeHtml(item)}</span>`;
                    usedList.appendChild(li);
                });
            } else {
                usedList.innerHTML = '<li class="text-slate-400 italic">Vse navedene sestavine</li>';
            }

            // Dodatne sestavine / iz shrambe
            const extraList = document.getElementById('ai-recipe-extra-ingredients');
            extraList.innerHTML = '';
            if (recipe.dodatne_sestavine && recipe.dodatne_sestavine.length > 0) {
                recipe.dodatne_sestavine.forEach(item => {
                    const li = document.createElement('li');
                    li.className = 'flex items-start';
                    li.innerHTML = `<i class="fa-solid fa-plus text-amber-500 mt-0.5 mr-2 text-xs flex-shrink-0"></i><span>${escapeHtml(item)}</span>`;
                    extraList.appendChild(li);
                });
            } else {
                extraList.innerHTML = '<li class="text-slate-400 italic">Ni potrebnih dodatnih sestavin</li>';
            }

            // Zero waste nasvet
            document.getElementById('ai-recipe-zerowaste-text').textContent = recipe.nasvet_zero_waste || "Hrano porabite pravočasno za zmanjšanje odpadkov.";

            // Postopek priprave po korakih
            const stepsList = document.getElementById('ai-recipe-steps');
            stepsList.innerHTML = '';
            if (recipe.postopek && recipe.postopek.length > 0) {
                recipe.postopek.forEach((step, idx) => {
                    // Očistimo morebitno številko na začetku koraka (npr. "1. Narežite..." -> "Narežite...")
                    const cleanStep = step.replace(/^\d+[\.\)]\s*/, '');
                    const li = document.createElement('li');
                    li.className = 'flex items-start space-x-2.5';
                    li.innerHTML = `
                        <span class="flex-shrink-0 w-5 h-5 rounded-full bg-emerald-100 text-emerald-700 font-bold text-[11px] flex items-center justify-center border border-emerald-300">
                            ${idx + 1}
                        </span>
                        <span class="text-slate-800 leading-relaxed text-xs">${escapeHtml(cleanStep)}</span>
                    `;
                    stepsList.appendChild(li);
                });
            }

            // Časovna značka generiranja
            const timeElem = document.getElementById('ai-recipe-timestamp');
            if (timeElem) {
                timeElem.textContent = `Ustvarjeno: ${recipe.cas_generiranja || new Date().toLocaleTimeString()}`;
            }

            // Pokaži kartico z receptom
            loadingCard.classList.add('hidden');
            contentCard.classList.remove('hidden');

            // Pomakni pogled do rezultata
            contentCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

        } catch (err) {
            console.error("Napaka pri klicu AI svetovalca:", err);
            alert(`Napaka pri generiranju AI recepta:\n${err.message}`);
            loadingCard.classList.add('hidden');
            placeholderCard.classList.remove('hidden');
        } finally {
            submitBtn.disabled = false;
            btnText.textContent = "Generiraj recept z AI";
            btnIcon.className = "fa-solid fa-wand-magic-sparkles mr-2 text-sm";
        }
    });
}

/**
 * Pomožna funkcija za varno ubežanje nevarnih znakov v HTML (preprečitev XSS).
 */
function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/**
 * Inicializira gumb za realnočasovno pretakanje podražitev po kategoriji prek
 * gRPC Server-Side Streaming (Flask SSE most + brskalniški EventSource).
 */
function initInflationStream() {
    const btnStart = document.getElementById('btn-start-stream');
    const btnStop = document.getElementById('btn-stop-stream');
    const btnIcon = document.getElementById('btn-stream-icon');
    const btnText = document.getElementById('btn-stream-text');
    const catSelect = document.getElementById('stream-category');
    const startSelect = document.getElementById('stream-start-year');
    const endSelect = document.getElementById('stream-end-year');
    const progressLabel = document.getElementById('stream-progress-label');
    const progressBar = document.getElementById('stream-progress-bar');
    const runningAvgEl = document.getElementById('stream-running-avg');
    const topNameEl = document.getElementById('stream-top-name');
    const topPctEl = document.getElementById('stream-top-pct');
    const errorBox = document.getElementById('stream-error-box');
    const errorText = document.getElementById('stream-error-text');
    const tbody = document.getElementById('stream-table-body');

    if (!btnStart || !btnStop || !tbody) return;

    function setStreamingUi(isRunning) {
        btnStart.disabled = isRunning;
        btnStop.disabled = !isRunning;
        if (isRunning) {
            btnIcon.className = 'fa-solid fa-spinner fa-spin mr-1.5';
            btnText.textContent = 'Pretakanje ...';
        } else {
            btnIcon.className = 'fa-solid fa-play mr-1.5';
            btnText.textContent = 'Zaženi gRPC Stream';
        }
    }

    function stopActiveStream(statusLabel) {
        if (activeInflationStream) {
            activeInflationStream.close();
            activeInflationStream = null;
        }
        setStreamingUi(false);
        if (statusLabel) {
            progressLabel.textContent = statusLabel;
        }
    }

    function showStreamError(message) {
        errorText.textContent = message;
        errorBox.classList.remove('hidden');
    }

    btnStop.addEventListener('click', () => {
        stopActiveStream('Ustavljeno s strani uporabnika');
    });

    btnStart.addEventListener('click', () => {
        // Če je prejšnji tok še odprt, ga najprej varno zapremo
        stopActiveStream();

        const category = catSelect.value;
        const startYear = parseInt(startSelect.value, 10);
        const endYear = parseInt(endSelect.value, 10);

        errorBox.classList.add('hidden');
        if (startYear >= endYear) {
            showStreamError('Začetno leto mora biti manjše od končnega leta.');
            return;
        }

        // Ponastavimo UI stanje pred prihodom prvih paketov
        tbody.innerHTML = '';
        progressBar.style.width = '0%';
        progressLabel.textContent = 'Povezujem z gRPC ...';
        runningAvgEl.textContent = '— %';
        topNameEl.textContent = 'Čakam na prvi paket...';
        topPctEl.textContent = '— %';
        setStreamingUi(true);

        let bestItem = null;
        let receivedAny = false;

        const url = `/api/stream/category-inflation?category=${encodeURIComponent(category)}&start_year=${startYear}&end_year=${endYear}&delay_ms=110`;
        const source = new EventSource(url);
        activeInflationStream = source;

        source.onmessage = (event) => {
            receivedAny = true;
            const payload = JSON.parse(event.data);
            const item = payload.item;
            const processed = payload.processed_count;
            const total = payload.total_count;
            const pctDone = total > 0 ? Math.round((processed / total) * 100) : 100;

            progressBar.style.width = `${pctDone}%`;
            progressLabel.textContent = `${processed} / ${total} (${pctDone} %)`;

            const avgSign = payload.running_avg_pct >= 0 ? '+' : '';
            runningAvgEl.textContent = `${avgSign}${payload.running_avg_pct.toFixed(1)} %`;

            if (!bestItem || item.diff_pct > bestItem.diff_pct) {
                bestItem = item;
                topNameEl.textContent = item.product_name;
                const bestSign = item.diff_pct >= 0 ? '+' : '';
                topPctEl.textContent = `${bestSign}${item.diff_pct.toFixed(1)} %`;
            }

            const sign = item.diff_pct >= 0 ? '+' : '';
            const badgeColor = item.diff_pct >= 0
                ? 'bg-rose-100 text-rose-700'
                : 'bg-emerald-100 text-emerald-700';

            const tr = document.createElement('tr');
            tr.className = 'hover:bg-indigo-50/50 transition';
            tr.innerHTML = `
                <td class="px-3 py-2 font-mono text-slate-400">${processed}</td>
                <td class="px-3 py-2 font-medium text-slate-800">${escapeHtml(item.product_name)}</td>
                <td class="px-3 py-2 font-mono text-slate-500">${escapeHtml(item.unit)}</td>
                <td class="px-3 py-2 text-right font-mono text-slate-600">${item.start_price.toFixed(2)} €</td>
                <td class="px-3 py-2 text-right font-mono font-semibold text-slate-800">${item.end_price.toFixed(2)} €</td>
                <td class="px-3 py-2 text-right font-mono text-slate-700">${sign}${item.diff_eur.toFixed(2)} €</td>
                <td class="px-3 py-2 text-right">
                    <span class="inline-block px-2 py-0.5 rounded font-mono font-bold ${badgeColor}">
                        ${sign}${item.diff_pct.toFixed(1)} %
                    </span>
                </td>
            `;
            tbody.appendChild(tr);
        };

        source.addEventListener('done', () => {
            if (!receivedAny) {
                tbody.innerHTML = `<tr><td colspan="7" class="text-center py-6 text-slate-400">Za izbrano kombinacijo kategorije in letnic ni podatkov.</td></tr>`;
                progressLabel.textContent = '0 zapisov';
            } else {
                progressBar.style.width = '100%';
            }
            stopActiveStream();
        });

        source.addEventListener('stream_error', (event) => {
            let msg = 'Napaka pri gRPC pretakanju podatkov.';
            try {
                const errData = JSON.parse(event.data);
                if (errData.message) msg = errData.message;
            } catch (_) {
                // Uporabi privzeto sporočilo
            }
            showStreamError(msg);
            stopActiveStream('Napaka');
        });

        source.onerror = () => {
            // Če se EventSource nepričakovano prekine (npr. strežnik ugasnjen), ustavimo samodejni ponovni poskus
            if (activeInflationStream === source) {
                showStreamError('Povezava s strežnikom SSE/gRPC je bila prekinjena. Preverite, ali tečeta oba strežnika.');
                stopActiveStream('Prekinjeno');
            }
        };
    });
}


/**
 * Inicializira obrazec in tiho spremljanje stanja za komunikacijo prek Windows poimenovane cevi.
 */
function initNamedPipeMatcher() {
    const form = document.getElementById('pipe-match-form');
    const inputEl = document.getElementById('pipe-ingredients-input');
    const categoryEl = document.getElementById('pipe-category-select');
    const fridgeEl = document.getElementById('pipe-include-fridge');
    const btnSearch = document.getElementById('btn-pipe-search');
    const btnIcon = document.getElementById('btn-pipe-icon');
    const btnText = document.getElementById('btn-pipe-text');
    const btnRetry = document.getElementById('btn-pipe-retry');
    const unavailableBox = document.getElementById('pipe-unavailable-box');
    const unavailableMsg = document.getElementById('pipe-unavailable-msg');
    const resultsContainer = document.getElementById('pipe-results-container');
    const metaBadge = document.getElementById('pipe-meta-badge');
    const metaPid = document.getElementById('pipe-meta-pid');
    const metaTime = document.getElementById('pipe-meta-time');

    if (!form || !resultsContainer) return;

    async function runPipeQuery() {
        btnSearch.disabled = true;
        btnIcon.className = 'fa-solid fa-spinner fa-spin mr-1.5';
        btnText.textContent = 'Pošiljam ...';

        try {
            const resp = await fetch('/api/pipe/match-recipes', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ingredients: inputEl.value,
                    category: categoryEl.value,
                    include_fridge: fridgeEl.checked,
                    limit: 6
                })
            });
            const json = await resp.json();

            if (!resp.ok || json.status !== 'success') {
                if (resp.status === 503 || json.unavailable) {
                    unavailableMsg.textContent = json.message || 'Strežnik poimenovane cevi trenutno ni na voljo.';
                    unavailableBox.classList.remove('hidden');
                    await checkPipeStatus();
                } else {
                    resultsContainer.innerHTML = `
                        <div class="col-span-full bg-rose-50 border border-rose-200 rounded-lg p-4 text-xs text-rose-700">
                            ${escapeHtml(json.message || 'Napaka pri iskanju receptov.')}
                        </div>`;
                }
                return;
            }

            unavailableBox.classList.add('hidden');
            const data = json.data;
            if (metaBadge && metaPid && metaTime) {
                metaPid.textContent = data.server_pid;
                metaTime.textContent = `${data.processing_ms} ms`;
                metaBadge.classList.remove('hidden');
            }
            await checkPipeStatus();

            const matches = data.matches || [];
            if (matches.length === 0) {
                resultsContainer.innerHTML = `
                    <div class="col-span-full bg-white rounded-lg border border-slate-200 p-6 text-center text-xs text-slate-500">
                        Za izbrano kombinacijo sestavin in kategorije ni bilo najdenih ujemajočih receptov.
                    </div>`;
                return;
            }

            resultsContainer.innerHTML = '';
            matches.forEach(item => {
                const usedTags = (item.used_ingredients || [])
                    .map(ing => `<span class="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px]">${escapeHtml(ing)}</span>`)
                    .join(' ');
                const missedTags = (item.missed_ingredients || [])
                    .map(ing => `<span class="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200 text-[10px]">${escapeHtml(ing)}</span>`)
                    .join(' ');
                const xmlBadge = item.uses_fridge_xml
                    ? `<span class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-semibold">Zero-Waste XML</span>`
                    : '';

                const card = document.createElement('div');
                card.className = 'bg-white rounded-lg border border-slate-200 p-4 shadow-sm flex flex-col justify-between space-y-3';
                card.innerHTML = `
                    <div>
                        <div class="flex items-center justify-between gap-2 mb-1.5">
                            <span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[11px] font-bold">
                                ${item.match_percent.toFixed(0)} % ujemanje
                            </span>
                            ${xmlBadge}
                            <span class="text-[11px] text-slate-400 font-mono">${escapeHtml(item.prep_time)}</span>
                        </div>
                        <h3 class="text-sm font-bold text-slate-800 leading-snug">
                            <a href="${escapeHtml(item.url)}" target="_blank" class="hover:text-amber-700 transition">
                                ${escapeHtml(item.title)}
                            </a>
                        </h3>
                        <p class="text-[11px] text-slate-500 mt-1">
                            Porabljeno: <strong class="text-emerald-700">${item.used_count}</strong> |
                            Manjka: <strong class="text-slate-700">${item.missed_count}</strong>
                        </p>
                        <div class="mt-2 flex flex-wrap gap-1">${usedTags}</div>
                        ${missedTags ? `<div class="mt-1.5 flex flex-wrap gap-1">${missedTags}</div>` : ''}
                    </div>
                    <div class="pt-2.5 border-t border-slate-100 flex items-center justify-between text-xs">
                        <span class="text-slate-500">Prihranek proti dostavi:</span>
                        <span class="font-bold text-emerald-600">+${item.savings_eur.toFixed(2)} €</span>
                    </div>
                `;
                resultsContainer.appendChild(card);
            });
        } catch (err) {
            console.error('Napaka pri Named Pipe poizvedbi:', err);
            unavailableMsg.textContent = 'Povezava s strežnikom ni uspela. Preverite, ali tečeta aplikacija in pipe strežnik.';
            unavailableBox.classList.remove('hidden');
        } finally {
            btnSearch.disabled = false;
            btnIcon.className = 'fa-solid fa-paper-plane mr-1.5';
            btnText.textContent = 'Poišči prek Cevi';
        }
    }

    form.addEventListener('submit', (e) => {
        e.preventDefault();
        runPipeQuery();
    });

    if (btnRetry) {
        btnRetry.addEventListener('click', runPipeQuery);
    }

    // Tiho preverjanje stanja cevi na 5 sekund, da se značka samodejno osveži ob naknadnem zagonu procesa
    setInterval(checkPipeStatus, 5000);
}

/**
 * Izriše seznam živil v tabeli pametnega hladilnika (`data/zivila.xml`).
 */
function renderFridgeTable(items) {
    const tbody = document.getElementById('fridge-items-tbody');
    const countBadge = document.getElementById('fridge-count-badge');
    const urgentBadge = document.getElementById('fridge-urgent-badge');
    if (!tbody) return;

    const list = Array.isArray(items) ? items : [];
    const urgentCount = list.filter(item => item.urgent).length;

    if (countBadge) countBadge.textContent = `${list.length} živil`;
    if (urgentBadge) urgentBadge.textContent = `${urgentCount} nujnih`;

    if (list.length === 0) {
        tbody.innerHTML = `
            <tr>
                <td colspan="5" class="px-3 py-6 text-center text-slate-400">Hladilnik je prazen. Dodajte novo živilo zgoraj.</td>
            </tr>`;
        return;
    }

    tbody.innerHTML = '';
    list.forEach(item => {
        const tr = document.createElement('tr');
        tr.className = item.urgent ? 'bg-rose-50/40 hover:bg-rose-50 transition' : 'hover:bg-slate-50 transition';

        const urgentTag = item.urgent
            ? `<span class="ml-1.5 px-1.5 py-0.5 rounded bg-rose-100 text-rose-700 text-[10px] font-bold">Nujno</span>`
            : '';
        const noteHtml = item.opomba
            ? `<div class="text-[10px] text-slate-400">${escapeHtml(item.opomba)}</div>`
            : '';

        tr.innerHTML = `
            <td class="px-3 py-2 font-medium text-slate-800">
                <div>${escapeHtml(item.naziv)}${urgentTag}</div>
                ${noteHtml}
            </td>
            <td class="px-3 py-2 text-slate-500">${escapeHtml(item.kategorija_naziv)}</td>
            <td class="px-3 py-2 text-right font-mono font-semibold text-slate-700">${item.kolicina} ${escapeHtml(item.enota)}</td>
            <td class="px-3 py-2 text-center font-mono ${item.urgent ? 'text-rose-700 font-semibold' : 'text-slate-500'}">
                ${escapeHtml(item.rok_uporabe || '-')}
            </td>
            <td class="px-3 py-2 text-right whitespace-nowrap space-x-1">
                <button type="button" class="btn-fridge-consume px-2 py-1 rounded bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-[11px] font-semibold transition"
                        data-id="${escapeHtml(item.id)}" title="Porabi 1 enoto">
                    Porabi
                </button>
                <button type="button" class="btn-fridge-delete px-2 py-1 rounded bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-semibold transition"
                        data-id="${escapeHtml(item.id)}" title="Izbriši živilo">
                    Izbriši
                </button>
            </td>
        `;
        tbody.appendChild(tr);
    });
}

/**
 * Doda prejeto RabbitMQ obvestilo na vrh dnevnika v živo (brez osveževanja strani).
 */
function prependFridgeEventCard(evt) {
    const feed = document.getElementById('fridge-events-feed');
    if (!feed || !evt) return;

    // Odstranimo začetni namig, ko prispe prvi pravi dogodek
    const placeholder = feed.querySelector('.italic');
    if (placeholder) placeholder.remove();

    const actionLabels = {
        add: { label: 'DODANO', cls: 'bg-emerald-100 text-emerald-800' },
        consume: { label: 'PORABLJENO', cls: 'bg-blue-100 text-blue-800' },
        delete: { label: 'IZBRISANO', cls: 'bg-rose-100 text-rose-800' },
    };
    const meta = actionLabels[evt.action] || { label: String(evt.action || 'DOGODKI').toUpperCase(), cls: 'bg-slate-100 text-slate-700' };

    const alertHtml = evt.alert
        ? `<div class="mt-1.5 px-2 py-1 rounded bg-rose-50 border border-rose-200 text-[11px] text-rose-700 font-semibold">${escapeHtml(evt.alert)}</div>`
        : '';

    const card = document.createElement('div');
    card.className = 'p-2.5 rounded-lg border border-slate-200 bg-slate-50/70 space-y-1';
    card.innerHTML = `
        <div class="flex items-center justify-between gap-2">
            <span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${meta.cls}">${meta.label}</span>
            <span class="text-[10px] text-slate-400 font-mono">PID ${escapeHtml(evt.worker_pid)} • ${escapeHtml(evt.timestamp)}</span>
        </div>
        <p class="text-[11px] text-slate-700 font-medium">${escapeHtml(evt.message)}</p>
        ${alertHtml}
    `;

    feed.prepend(card);
    while (feed.children.length > 10) {
        feed.removeChild(feed.lastElementChild);
    }
}

/**
 * Inicializira obrazec hladilnika, pošiljanje ukazov v RabbitMQ in SSE tok za posodobitve v živo.
 */
function initRabbitFridge() {
    const addForm = document.getElementById('fridge-add-form');
    const tbody = document.getElementById('fridge-items-tbody');
    const catSelect = document.getElementById('fridge-select-category');
    const expiryInput = document.getElementById('fridge-input-expiry');
    const feedbackBox = document.getElementById('fridge-queue-feedback');
    const unavailableBox = document.getElementById('rabbit-unavailable-box');
    const unavailableMsg = document.getElementById('rabbit-unavailable-msg');
    if (!addForm || !tbody) return;

    // Privzeti rok uporabe nastavimo na čez 5 dni za hitro testiranje
    if (expiryInput && !expiryInput.value) {
        const d = new Date();
        d.setDate(d.getDate() + 5);
        expiryInput.value = d.toISOString().split('T')[0];
    }

    function showQueueFeedback(text) {
        if (!feedbackBox) return;
        feedbackBox.textContent = text;
        feedbackBox.classList.remove('hidden');
    }

    function showRabbitError(msg) {
        if (unavailableMsg) unavailableMsg.textContent = msg;
        if (unavailableBox) unavailableBox.classList.remove('hidden');
    }

    async function loadInitialFridge() {
        try {
            const resp = await fetch('/api/fridge');
            const json = await resp.json();
            if (json.status !== 'success') return;

            if (catSelect && json.categories) {
                catSelect.innerHTML = '';
                Object.entries(json.categories).forEach(([id, name]) => {
                    const opt = document.createElement('option');
                    opt.value = id;
                    opt.textContent = name;
                    catSelect.appendChild(opt);
                });
            }

            renderFridgeTable(json.items || []);

            const recent = (json.recent_events || []).slice().reverse();
            recent.forEach(prependFridgeEventCard);
        } catch (err) {
            console.error("Napaka pri nalaganju hladilnika:", err);
        }
    }

    // Vzpostavitev SSE povezave za prejemanje obdelanih obvestil iz RabbitMQ brez osveževanja strani
    if (activeFridgeEventStream) {
        activeFridgeEventStream.close();
    }
    activeFridgeEventStream = new EventSource('/api/stream/fridge-events');
    activeFridgeEventStream.onmessage = (event) => {
        try {
            const data = JSON.parse(event.data);
            if (Array.isArray(data.items)) {
                renderFridgeTable(data.items);
            }
            prependFridgeEventCard(data);
            if (feedbackBox) feedbackBox.classList.add('hidden');
            checkRabbitStatus();
        } catch (err) {
            console.error("Napaka pri branju SSE obvestila RabbitMQ:", err);
        }
    };

    // Ob kliku 'Dodaj' pošljemo ukaz v RabbitMQ (stran se ne osveži)
    addForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const nameInput = document.getElementById('fridge-input-name');
        const qtyInput = document.getElementById('fridge-input-qty');
        const unitSelect = document.getElementById('fridge-select-unit');
        const noteInput = document.getElementById('fridge-input-note');

        const payload = {
            naziv: nameInput.value.trim(),
            kategorija_id: catSelect ? catSelect.value : 'kat-01',
            kolicina: parseFloat(qtyInput.value || '1'),
            enota: unitSelect ? unitSelect.value : 'kos',
            rok_uporabe: expiryInput ? expiryInput.value : '',
            opomba: noteInput ? noteInput.value.trim() : '',
        };

        try {
            const resp = await fetch('/api/fridge/add', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const json = await resp.json();

            if (!resp.ok) {
                if (resp.status === 503 || json.unavailable) {
                    showRabbitError(json.message);
                    await checkRabbitStatus();
                } else {
                    alert(json.message || 'Napaka pri pošiljanju v RabbitMQ.');
                }
                return;
            }

            if (unavailableBox) unavailableBox.classList.add('hidden');
            showQueueFeedback(`${json.message} Čakam na delavca ...`);
            nameInput.value = '';
            if (noteInput) noteInput.value = '';
            await checkRabbitStatus();
        } catch (err) {
            console.error('Napaka pri dodajanju prek RabbitMQ:', err);
            showRabbitError('Povezava s strežnikom Flask ni uspela.');
        }
    });

    // Delegirani kliki na gumba 'Porabi' in 'Izbriši' v tabeli hladilnika
    tbody.addEventListener('click', async (e) => {
        const btn = e.target.closest('.btn-fridge-consume, .btn-fridge-delete');
        if (!btn) return;

        const itemId = btn.getAttribute('data-id');
        const action = btn.classList.contains('btn-fridge-consume') ? 'consume' : 'delete';

        try {
            const resp = await fetch('/api/fridge/action', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: itemId, action: action }),
            });
            const json = await resp.json();

            if (!resp.ok) {
                if (resp.status === 503 || json.unavailable) {
                    showRabbitError(json.message);
                    await checkRabbitStatus();
                } else {
                    alert(json.message || 'Napaka pri pošiljanju akcije v RabbitMQ.');
                }
                return;
            }

            if (unavailableBox) unavailableBox.classList.add('hidden');
            showQueueFeedback(`${json.message} Čakam na delavca ...`);
            await checkRabbitStatus();
        } catch (err) {
            console.error('Napaka pri akciji hladilnika prek RabbitMQ:', err);
            showRabbitError('Povezava s strežnikom Flask ni uspela.');
        }
    });

    loadInitialFridge();
    setInterval(checkRabbitStatus, 5000);
}



