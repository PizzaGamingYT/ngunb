/*
 * Nol'sGames Unblocker — proxy.js
 * First extraction from GUST.html: standalone proxy URL/list parsing utilities.
 * This module does not initialize or change the proxy transport.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.NGUnblockerProxyUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';
            function normalizeBareUrl(raw) {
                let s = String(raw || '').trim();
                if (!s) return '';
                if (!/^https?:\/\//i.test(s)) return '';
                s = s.replace(/\/v3\/?$/i, '/');
                if (!s.endsWith('/')) s += '/';
                return s;
            }


            function _parseSpeedToMbps(val) {
                if (typeof val === 'number' && Number.isFinite(val)) return val > 10000 ? +(val / 1e6).toFixed(2) : +val.toFixed(2);
                const s = String(val || '').trim();
                if (!s || /^pending$/i.test(s) || s === '-' || s === '—') return 0;
                const m = s.match(/([0-9]+(?:\.[0-9]+)?)\s*(gb|gib|mb|mib|kb|kib|b)\s*\/\s*s/i);
                if (!m) {
                    const n = parseFloat(s);
                    return Number.isFinite(n) ? n : 0;
                }
                const num = parseFloat(m[1]);
                const unit = m[2].toLowerCase();
                if (unit === 'gb') return +(num * 1000).toFixed(2);
                if (unit === 'gib') return +(num * 1073.741824).toFixed(2);
                if (unit === 'mb') return +num.toFixed(2);
                if (unit === 'mib') return +(num * 1.048576).toFixed(2);
                if (unit === 'kb') return +(num / 1000).toFixed(3);
                if (unit === 'kib') return +(num * 1024 / 1e6).toFixed(3);
                if (unit === 'b') return +(num / 1e6).toFixed(4);
                return +num.toFixed(2);
            }

            function _normalizeWispUrl(raw) {
                if (!raw) return '';
                let s = String(raw).trim().replace(/^[`'"\s]+|[`'"\s]+$/g, '');
                if (!/^wss?:\/\//i.test(s)) return '';
                try {
                    const u = new URL(s);
                    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return '';
                    return u.href;
                } catch {
                    return '';
                }
            }

            function _parseCsvLine(line) {
                const out = [];
                let cur = '', inQ = false;
                for (let i = 0; i < line.length; i++) {
                    const ch = line[i];
                    if (inQ) {
                        if (ch === '"') {
                            if (line[i + 1] === '"') { cur += '"'; i++; }
                            else inQ = false;
                        } else {
                            cur += ch;
                        }
                    } else {
                        if (ch === '"') inQ = true;
                        else if (ch === ',') { out.push(cur.trim()); cur = ''; }
                        else cur += ch;
                    }
                }
                out.push(cur.trim());
                return out;
            }

            function parseWispListFile(text, filename = '', skipDown = true) {
                const raw = String(text || '').replace(/^\uFEFF/, '');
                const ext = (filename.split('.').pop() || '').toLowerCase();
                const trimmed = raw.trim();
                const map = new Map();
                const bareMap = new Map();
                let totalParsed = 0;
                let downSkipped = 0;
                let format = 'txt';

                function _isDownStatus(statusRaw) {
                    const st = String(statusRaw || '').trim();
                    return !!(st && (/^down\b/i.test(st) || (st !== '' && !/^up\b/i.test(st) && /fail|err|dead|offline/i.test(st))));
                }

                function addEntry(urlRaw, statusRaw, dlMbps, ulMbps, proto, ver) {
                    const u = _normalizeWispUrl(urlRaw);
                    if (!u) return;
                    totalParsed++;
                    if (skipDown && _isDownStatus(statusRaw)) { downSkipped++; return; }
                    const dl = Number.isFinite(dlMbps) && dlMbps > 0 ? +dlMbps.toFixed(2) : 0;
                    const ul = Number.isFinite(ulMbps) && ulMbps > 0 ? +ulMbps.toFixed(2) : 0;
                    const prev = map.get(u);
                    if (!prev || dl > prev.dl) {
                        map.set(u, { url: u, dl, ul, proto: String(proto || '').trim(), ver: String(ver || '').trim() });
                    }
                }

                function addBareEntry(urlRaw, statusRaw, dlMbps, ulMbps, ver, rl) {
                    const cleaned = String(urlRaw || '').trim().replace(/^[`"']+|[`"']+$/g, '');
                    const u = normalizeBareUrl(cleaned);
                    if (!u) return;
                    totalParsed++;
                    if (skipDown && _isDownStatus(statusRaw)) { downSkipped++; return; }
                    const dl = Number.isFinite(dlMbps) && dlMbps > 0 ? +dlMbps.toFixed(2) : 0;
                    const ul = Number.isFinite(ulMbps) && ulMbps > 0 ? +ulMbps.toFixed(2) : 0;
                    const prev = bareMap.get(u);
                    if (!prev || dl > prev.dl) {
                        bareMap.set(u, { url: u, dl, ul, ver: String(ver || 'v3').trim(), rl: String(rl || '').trim() });
                    }
                }

                // 1. JSON format (wisp_list.json with urls + bare_urls, or plain array)
                if (ext === 'json' || trimmed.startsWith('{') || trimmed.startsWith('[')) {
                    try {
                        const parsed = JSON.parse(trimmed);
                        const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.urls) ? parsed.urls : (Array.isArray(parsed?.servers) ? parsed.servers : null));
                        const bareArr = (!Array.isArray(parsed) && Array.isArray(parsed?.bare_urls)) ? parsed.bare_urls : null;
                        if (arr || bareArr) format = 'json';
                        if (arr) {
                            for (const item of arr) {
                                if (typeof item === 'string') {
                                    if (/^https?:\/\//i.test(item)) addBareEntry(item, 'UP', 0, 0, 'v3', '');
                                    else addEntry(item, 'UP', 0, 0, '', '');
                                } else if (item && typeof item === 'object') {
                                    const dl = item.download_bps != null ? (Number(item.download_bps) / 1e6) : _parseSpeedToMbps(item.download_str || item.download || item.Download);
                                    const ul = item.upload_bps != null ? (Number(item.upload_bps) / 1e6) : _parseSpeedToMbps(item.upload_str || item.upload || item.Upload);
                                    const uStr = item.url || item.URL || item.wisp || '';
                                    if (/^https?:\/\//i.test(uStr)) {
                                        addBareEntry(uStr, item.status || item.Status || '', dl, ul, item.bare_versions || item.version || 'v3', item.ratelimit_info || '');
                                    } else {
                                        addEntry(
                                            uStr,
                                            item.status || item.Status || '',
                                            dl,
                                            ul,
                                            item.protocols_str || item.protocols || item['TCP/UDP'] || '',
                                            item.wisp_version || item.version || item['Wisp Version'] || ''
                                        );
                                    }
                                }
                            }
                        }
                        if (bareArr) {
                            for (const item of bareArr) {
                                if (typeof item === 'string') {
                                    addBareEntry(item, 'UP', 0, 0, 'v3', '');
                                } else if (item && typeof item === 'object') {
                                    const dl = item.download_bps != null ? (Number(item.download_bps) / 1e6) : _parseSpeedToMbps(item.download_str || item.download || item.Download);
                                    const ul = item.upload_bps != null ? (Number(item.upload_bps) / 1e6) : _parseSpeedToMbps(item.upload_str || item.upload || item.Upload);
                                    addBareEntry(
                                        item.url || item.URL || '',
                                        item.status || item.Status || '',
                                        dl,
                                        ul,
                                        item.bare_versions || item.version || item['Bare Versions'] || 'v3',
                                        item.ratelimit_info || item.Ratelimits || ''
                                    );
                                }
                            }
                        }
                    } catch (_) {}
                }

                // 2. Markdown table format (wisp_list.md — supports both WISP and Bare v3 tables)
                if (!map.size && !bareMap.size && !downSkipped && (ext === 'md' || ext === 'markdown' || /^\|\s*URL\s*\|/im.test(raw))) {
                    const lines = raw.split(/\r?\n/);
                    let headerCols = null;
                    let foundTable = false;
                    for (const line of lines) {
                        const t = line.trim();
                        if (!t.startsWith('|')) {
                            if (t.startsWith('#')) headerCols = null;
                            continue;
                        }
                        const cells = t.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
                        if (cells.every(c => /^:?-{2,}:?$/.test(c))) continue;
                        if (cells.some(c => /^url$/i.test(c))) {
                            headerCols = cells.map(c => c.toLowerCase());
                            foundTable = true;
                            continue;
                        }
                        if (headerCols) {
                            const idx = name => headerCols.findIndex(h => h === name || h.includes(name));
                            const uIdx = Math.max(0, idx('url'));
                            const stIdx = idx('status');
                            const dlIdx = idx('download');
                            const ulIdx = idx('upload');
                            const prIdx = idx('tcp');
                            const vrIdx = idx('version');
                            const rlIdx = idx('ratelimit');
                            const uCell = (cells[uIdx] || '').replace(/^[`"']+|[`"']+$/g, '').trim();
                            if (/^https?:\/\//i.test(uCell)) {
                                addBareEntry(
                                    uCell,
                                    stIdx >= 0 ? cells[stIdx] : '',
                                    dlIdx >= 0 ? _parseSpeedToMbps(cells[dlIdx]) : 0,
                                    ulIdx >= 0 ? _parseSpeedToMbps(cells[ulIdx]) : 0,
                                    vrIdx >= 0 ? cells[vrIdx] : 'v3',
                                    rlIdx >= 0 ? cells[rlIdx] : ''
                                );
                            } else {
                                addEntry(
                                    uCell,
                                    stIdx >= 0 ? cells[stIdx] : '',
                                    dlIdx >= 0 ? _parseSpeedToMbps(cells[dlIdx]) : 0,
                                    ulIdx >= 0 ? _parseSpeedToMbps(cells[ulIdx]) : 0,
                                    prIdx >= 0 ? cells[prIdx] : '',
                                    vrIdx >= 0 ? cells[vrIdx] : ''
                                );
                            }
                        }
                    }
                    if (foundTable) format = 'md';
                }

                // 3. CSV format (wisp_list.csv — supports # BARE_URLS section)
                if (!map.size && !bareMap.size && !downSkipped && (ext === 'csv' || /^url\s*,/im.test(trimmed))) {
                    const lines = raw.split(/\r?\n/);
                    let headerCols = null;
                    let inBareSection = false;
                    for (const line of lines) {
                        const lt = line.trim();
                        if (!lt) continue;
                        if (/^"?#\s*BARE/i.test(lt)) {
                            inBareSection = true;
                            headerCols = null;
                            continue;
                        }
                        const cols = _parseCsvLine(line);
                        if (!headerCols && cols.some(c => /^url$/i.test(c))) {
                            headerCols = cols.map(c => c.toLowerCase());
                            format = 'csv';
                            continue;
                        }
                        if (headerCols) {
                            const idx = name => headerCols.findIndex(h => h === name || h.includes(name));
                            const uIdx = Math.max(0, idx('url'));
                            const stIdx = idx('status');
                            const dlIdx = idx('download');
                            const ulIdx = idx('upload');
                            const prIdx = idx('tcp');
                            const vrIdx = idx('version');
                            const rlIdx = idx('ratelimit');
                            const uCell = (cols[uIdx] || '').trim();
                            if (inBareSection || /^https?:\/\//i.test(uCell)) {
                                addBareEntry(
                                    uCell,
                                    stIdx >= 0 ? cols[stIdx] : '',
                                    dlIdx >= 0 ? _parseSpeedToMbps(cols[dlIdx]) : 0,
                                    ulIdx >= 0 ? _parseSpeedToMbps(cols[ulIdx]) : 0,
                                    vrIdx >= 0 ? cols[vrIdx] : 'v3',
                                    rlIdx >= 0 ? cols[rlIdx] : ''
                                );
                            } else {
                                addEntry(
                                    uCell,
                                    stIdx >= 0 ? cols[stIdx] : '',
                                    dlIdx >= 0 ? _parseSpeedToMbps(cols[dlIdx]) : 0,
                                    ulIdx >= 0 ? _parseSpeedToMbps(cols[ulIdx]) : 0,
                                    prIdx >= 0 ? cols[prIdx] : '',
                                    vrIdx >= 0 ? cols[vrIdx] : ''
                                );
                            }
                        } else if (/^wss?:\/\//i.test(cols[0] || '')) {
                            format = 'csv';
                            addEntry(cols[0], cols[1] || '', _parseSpeedToMbps(cols[3]), _parseSpeedToMbps(cols[4]), cols[2] || '', cols[10] || '');
                        } else if (/^https?:\/\//i.test(cols[0] || '')) {
                            format = 'csv';
                            addBareEntry(cols[0], cols[1] || '', _parseSpeedToMbps(cols[3]), _parseSpeedToMbps(cols[4]), cols[2] || 'v3', cols[8] || '');
                        }
                    }
                }

                // 4. Plain text / URL-per-line fallback (wisp_up_urls.txt with optional # BARE_URLS section)
                if (!map.size && !bareMap.size && !downSkipped) {
                    format = 'txt';
                    const lines = raw.split(/\r?\n/);
                    let inBareSection = false;
                    for (const line of lines) {
                        const t = line.trim();
                        if (!t) continue;
                        if (/^#\s*BARE/i.test(t)) { inBareSection = true; continue; }
                        if (t.startsWith('#')) continue;
                        const wm = t.match(/wss?:\/\/[^\s|`'",<>]+/i);
                        if (wm) { addEntry(wm[0], 'UP', 0, 0, '', ''); continue; }
                        const hm = t.match(/https?:\/\/[^\s|`'",<>]+/i);
                        if (hm && (inBareSection || /\/bare\/?$/i.test(hm[0]))) {
                            addBareEntry(hm[0], 'UP', 0, 0, 'v3', '');
                        }
                    }
                }

                const entries = [...map.values()].sort((a, b) => (b.dl || 0) - (a.dl || 0));
                const bareEntries = [...bareMap.values()].sort((a, b) => (b.dl || 0) - (a.dl || 0));
                const totalDownloadMbps = entries.reduce((sum, e) => sum + (e.dl || 0), 0);
                return { entries, bareEntries, totalParsed, upCount: entries.length, bareUpCount: bareEntries.length, downSkipped, totalDownloadMbps, format };
            }

    return { normalizeBareUrl, _parseSpeedToMbps, _normalizeWispUrl, _parseCsvLine, parseWispListFile };
});
