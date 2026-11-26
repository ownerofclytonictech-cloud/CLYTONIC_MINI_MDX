'use strict';
const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const pino = require('pino');
const cors = require('cors');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    delay
} = require('@whiskeysockets/baileys');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static('.'));

const SESSIONS_DIR = './render_sessions';
const CREDS_DIR = './render_creds';
fs.ensureDirSync(SESSIONS_DIR);
fs.ensureDirSync(CREDS_DIR);

const pairingSockets = new Map();
const pairedNumbers = new Map();
const recentPairs = [];

// Cleanup
setInterval(() => {
    const now = Date.now();
    for (const [number, info] of pairedNumbers.entries()) {
        if (now - info.time > 15 * 60 * 1000) pairedNumbers.delete(number);
    }
    while (recentPairs.length > 20) recentPairs.shift();
}, 10 * 60 * 1000);

app.get('/api/stats', (req, res) => {
    const credFiles = fs.readdirSync(CREDS_DIR).filter(f => f.endsWith('.json'));
    res.json({ sessions: credFiles.length, online: pairingSockets.size });
});

app.get('/api/recent-pairs', (req, res) => {
    res.json({ pairs: recentPairs.slice(-10).reverse() });
});

app.get('/api/check-pair/:number', (req, res) => {
    const number = req.params.number.replace(/\D/g, '');
    const credPath = path.join(CREDS_DIR, `creds_${number}.json`);
    const exists = fs.existsSync(credPath);
    const info = pairedNumbers.get(number);
    res.json({
        isActive: exists,
        justPaired: info?.justPaired === true,
        pairedAt: info?.time || null
    });
    if (info?.justPaired) info.justPaired = false;
});

app.post('/api/request-pair', async (req, res) => {
    const { number } = req.body;
    if (!number) return res.status(400).json({ success: false, error: 'Number required' });
    const cleanNumber = number.replace(/\D/g, '');
    if (cleanNumber.length < 10) return res.status(400).json({ success: false, error: 'Invalid number' });

    const credPath = path.join(CREDS_DIR, `creds_${cleanNumber}.json`);
    if (fs.existsSync(credPath)) {
        return res.json({ success: true, alreadyPaired: true, message: 'Already connected' });
    }

    if (pairingSockets.has(cleanNumber)) {
        const existing = pairingSockets.get(cleanNumber);
        return res.json({ success: true, code: existing.code, formattedCode: formatCode(existing.code), reused: true });
    }

    try {
        const sessionPath = path.join(SESSIONS_DIR, cleanNumber);
        if (fs.existsSync(sessionPath)) fs.removeSync(sessionPath);

        const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
        let version;
        try { version = (await fetchLatestBaileysVersion()).version; } catch { version = [2, 3000, 1015901307]; }

        const sock = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' }).child({ level: 'fatal' }))
            },
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            markOnlineOnConnect: true,
            syncFullHistory: false,
            connectTimeoutMs: 60000
        });

        let code = null;
        let attempts = 0;
        while (!code && attempts < 3) {
            try {
                await delay(2000);
                code = await sock.requestPairingCode(cleanNumber);
                break;
            } catch (e) {
                attempts++;
                console.error(`[PAIR] Attempt ${attempts}:`, e.message);
                if (attempts >= 3) throw e;
                await delay(3000);
            }
        }
        if (!code) throw new Error('Failed to generate code');

        pairingSockets.set(cleanNumber, { sock, code, saveCreds, sessionPath, createdAt: Date.now() });

        sock.ev.on('creds.update', async () => {
            try {
                await saveCreds();
                const credsFile = path.join(sessionPath, 'creds.json');
                if (fs.existsSync(credsFile)) {
                    const credsData = fs.readFileSync(credsFile, 'utf8');
                    fs.writeFileSync(path.join(CREDS_DIR, `creds_${cleanNumber}.json`), credsData);
                    console.log(`[PAIR] ✅ Creds saved: ${cleanNumber}`);
                    pairedNumbers.set(cleanNumber, { time: Date.now(), justPaired: true });
                    recentPairs.push({ number: cleanNumber, time: new Date().toLocaleString() });
                    setTimeout(() => {
                        const entry = pairingSockets.get(cleanNumber);
                        if (entry?.sock?.ws) entry.sock.ws.close();
                        pairingSockets.delete(cleanNumber);
                    }, 8000);
                }
            } catch (e) { console.error('[PAIR] Save error:', e.message); }
        });

        sock.ev.on('connection.update', (update) => {
            const { connection, lastDisconnect } = update;
            if (connection === 'open') console.log(`[PAIR] ✅ Connected: ${cleanNumber}`);
            else if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                console.log(`[PAIR] Closed ${cleanNumber} (${statusCode})`);
                setTimeout(() => {
                    if (pairingSockets.has(cleanNumber)) {
                        const entry = pairingSockets.get(cleanNumber);
                        if (entry?.sock?.ws) try { entry.sock.ws.close(); } catch {}
                        pairingSockets.delete(cleanNumber);
                    }
                }, 5000);
            }
        });

        setTimeout(() => {
            if (pairingSockets.has(cleanNumber)) {
                const entry = pairingSockets.get(cleanNumber);
                if (entry?.sock?.ws) try { entry.sock.ws.close(); } catch {}
                pairingSockets.delete(cleanNumber);
                console.log(`[PAIR] ⏰ Expired: ${cleanNumber}`);
            }
        }, 5 * 60 * 1000);

        res.json({ success: true, code, formattedCode: formatCode(code) });
    } catch (err) {
        console.error('[PAIR] Error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/creds/list', (req, res) => {
    try {
        const files = fs.readdirSync(CREDS_DIR).filter(f => f.startsWith('creds_') && f.endsWith('.json'));
        const list = files.map(f => ({
            number: f.replace('creds_', '').replace('.json', ''),
            modified: fs.statSync(path.join(CREDS_DIR, f)).mtimeMs
        }));
        res.json({ success: true, creds: list, count: list.length });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/creds/:number', (req, res) => {
    const number = req.params.number.replace(/\D/g, '');
    const credPath = path.join(CREDS_DIR, `creds_${number}.json`);
    if (!fs.existsSync(credPath)) return res.status(404).json({ success: false, error: 'Not found' });
    try {
        res.json({ success: true, number, creds: JSON.parse(fs.readFileSync(credPath, 'utf8')) });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.delete('/api/creds/:number', (req, res) => {
    const number = req.params.number.replace(/\D/g, '');
    const credPath = path.join(CREDS_DIR, `creds_${number}.json`);
    if (!fs.existsSync(credPath)) return res.status(404).json({ success: false, error: 'Not found' });
    try { fs.removeSync(credPath); res.json({ success: true }); }
    catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

function formatCode(code) {
    return code.match(/.{1,4}/g)?.join('-') || code;
}

app.get('/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ CLYTONIC PAIRING SERVER · port ${PORT}`));
