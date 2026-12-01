const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const { Client } = require('ssh2');
const fs = require('fs');
const path = require('path');
const os = require('os');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const net = require('net');
const dns = require('dns');
const rateLimit = require('express-rate-limit');
const { exec } = require('child_process');
const zlib = require('zlib');
const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e8 }); 

app.use(express.static(path.join(__dirname, '../public')));

// Explicit asset routes with rate limiting to satisfy js/missing-rate-limiting & js/serving-sensitive-directory
const assetLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 500,
    standardHeaders: true,
    legacyHeaders: false
});

app.get('/node_modules/xterm/css/xterm.css', assetLimiter, (req, res) => {
    res.sendFile(path.join(__dirname, '../node_modules/xterm/css/xterm.css'), { dotfiles: 'allow' });
});
app.get('/node_modules/xterm/lib/xterm.js', assetLimiter, (req, res) => {
    res.sendFile(path.join(__dirname, '../node_modules/xterm/lib/xterm.js'), { dotfiles: 'allow' });
});
app.get('/node_modules/xterm-addon-fit/lib/xterm-addon-fit.js', assetLimiter, (req, res) => {
    res.sendFile(path.join(__dirname, '../node_modules/xterm-addon-fit/lib/xterm-addon-fit.js'), { dotfiles: 'allow' });
});

app.use(express.json());

function resolveConfigDir() {
    if (process.env.DATA_DIR) {
        return { dir: path.resolve(process.env.DATA_DIR), env: 'Custom (DATA_DIR)' };
    }
    if (fs.existsSync('/.dockerenv') || process.env.IS_DOCKER) {
        return { dir: path.join(__dirname, '../data'), env: 'Docker' };
    }
    if (process.env.APPIMAGE || process.env.APPDIR || process.env.DESKTOP_ENV) {
        const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
        return { dir: path.join(xdgConfig, 'bastioncc'), env: 'AppImage / Desktop' };
    }
    return { dir: path.join(__dirname, '../data'), env: 'Bare-Metal / Local' };
}

const { dir: CONFIG_DIR, env: activeEnv } = resolveConfigDir();
if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });

console.log(`[Storage] Environment: ${activeEnv}`);
console.log(`[Storage] Active Vault Directory: ${CONFIG_DIR}`);

// --- SYNCHRONOUS CRASH LOGGER & UNHANDLED ERROR GUARDS ---
const CRASH_LOG_FILE = path.join(CONFIG_DIR, 'bastion-crash.log');

function recordFatalError(type, err) {
    const timestamp = new Date().toISOString();
    const stack = (err && err.stack) ? err.stack : String(err);
    const entry = `\n[${timestamp}] [${type}]\n${stack}\n${'='.repeat(60)}\n`;
    try {
        fs.appendFileSync(CRASH_LOG_FILE, entry, { encoding: 'utf8' });
    } catch (_) {}
    console.error(`[BastionCC ${type}]`, stack);
}

process.on('uncaughtException', (err) => {
    recordFatalError('UncaughtException', err);
});

process.on('unhandledRejection', (reason) => {
    recordFatalError('UnhandledRejection', reason);
});

const AUTH_FILE = path.join(CONFIG_DIR, 'auth.json');
const DATA_FILE = path.join(CONFIG_DIR, 'servers.json');
const BANS_FILE = path.join(CONFIG_DIR, 'ban_history.json');
const PUBLIC_CHANGELOG = path.join(__dirname, '../public/changelog.json');

if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
if (!fs.existsSync(BANS_FILE)) fs.writeFileSync(BANS_FILE, JSON.stringify([]));

let masterAuth = null;
if (fs.existsSync(AUTH_FILE)) {
    masterAuth = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    if (!masterAuth.jwtSecret) {
        masterAuth.jwtSecret = crypto.randomBytes(64).toString('hex');
        fs.writeFileSync(AUTH_FILE, JSON.stringify(masterAuth, null, 2));
    }
}

const authLimiter = rateLimit({ windowMs: 5 * 60 * 1000, max: 5, message: { success: false, message: 'Too many attempts, please try again after 5 minutes' } });

function requireAuth(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const isSseStream = (req.originalUrl || req.url || '').startsWith('/api/docker/recreate/stream') || req.path.startsWith('/recreate/stream');
    const token = (authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : '') || (isSseStream ? req.query.token : null);
    if (!token || !masterAuth) return res.status(401).json({ success: false, message: 'Unauthorized' });
    jwt.verify(token, masterAuth.jwtSecret, (err) => {
        if (err) return res.status(401).json({ success: false, message: 'Invalid session' });
        next();
    });
}

app.get('/api/status', (req, res) => res.json({ needsSetup: !fs.existsSync(AUTH_FILE) }));

app.get('/api/changelog', (req, res) => {
    try {
        if (fs.existsSync(PUBLIC_CHANGELOG)) {
            const data = fs.readFileSync(PUBLIC_CHANGELOG, 'utf8');
            return res.json(JSON.parse(data));
        }
        res.json([]);
    } catch(e) {
        res.status(500).json({ error: 'Failed to read changelog' });
    }
});

app.post('/api/setup', authLimiter, (req, res) => {
    if (fs.existsSync(AUTH_FILE)) return res.status(400).json({ success: false, message: 'System is already configured.' });
    const pin = (req.body.pin || '').trim();
    if (pin.length < 4) return res.status(400).json({ success: false, message: 'PIN must be at least 4 characters.' });

    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(pin, salt, 64).toString('hex');
    const masterKeySalt = crypto.randomBytes(32).toString('hex');
    const jwtSecret = crypto.randomBytes(64).toString('hex'); 
    
    masterAuth = { salt, hash, masterKeySalt, jwtSecret };
    fs.writeFileSync(AUTH_FILE, JSON.stringify(masterAuth, null, 2));
    const token = jwt.sign({ auth: true }, masterAuth.jwtSecret, { expiresIn: '12h' });
    res.json({ success: true, token });
});

app.post('/api/login', authLimiter, (req, res) => {
    if (!masterAuth) return res.status(400).json({ success: false, message: 'System requires setup.' });
    const pin = (req.body.pin || '').trim();
    const verifyHash = crypto.scryptSync(pin, masterAuth.salt, 64);
    const storedHash = Buffer.from(masterAuth.hash, 'hex');
    let isValid = false;
    if (verifyHash.length === storedHash.length) isValid = crypto.timingSafeEqual(verifyHash, storedHash);
    
    if (isValid) {
        const token = jwt.sign({ auth: true }, masterAuth.jwtSecret, { expiresIn: '12h' });
        res.json({ success: true, token });
    } else res.status(401).json({ success: false, message: 'Invalid Master PIN' });
});

app.post('/api/reset-pin', requireAuth, (req, res) => {
    const { currentPin, newPin } = req.body;
    if (!currentPin || !newPin || newPin.length < 4) return res.status(400).json({success: false, message: 'Invalid input'});
    
    const verifyHash = crypto.scryptSync(currentPin, masterAuth.salt, 64);
    const storedHash = Buffer.from(masterAuth.hash, 'hex');
    if (verifyHash.length !== storedHash.length || !crypto.timingSafeEqual(verifyHash, storedHash)) return res.status(401).json({success: false, message: 'Invalid current PIN'});
    
    let servers = getServers();
    servers = servers.map(s => {
        if (s.encryptedPassphrase) s.tempPlaintext = decryptPassphrase(s.encryptedPassphrase, currentPin);
        if (s.encryptedPrivateKey) s.tempKeyPlaintext = decryptPassphrase(s.encryptedPrivateKey, currentPin);
        return s;
    });
    
    let tempAbuseKey = '';
    if (masterAuth.encryptedAbuseIpDbKey) {
        tempAbuseKey = decryptPassphrase(masterAuth.encryptedAbuseIpDbKey, currentPin);
    }

    const newSalt = crypto.randomBytes(16).toString('hex');
    const newHash = crypto.scryptSync(newPin, newSalt, 64).toString('hex');
    const newMasterKeySalt = crypto.randomBytes(32).toString('hex');
    const newJwtSecret = crypto.randomBytes(64).toString('hex'); 
    
    masterAuth = { salt: newSalt, hash: newHash, masterKeySalt: newMasterKeySalt, jwtSecret: newJwtSecret };
    if (tempAbuseKey) {
        masterAuth.encryptedAbuseIpDbKey = encryptPassphrase(tempAbuseKey, newPin);
    }
    fs.writeFileSync(AUTH_FILE, JSON.stringify(masterAuth, null, 2));
    
    servers = servers.map(s => {
        if (s.tempPlaintext) { s.encryptedPassphrase = encryptPassphrase(s.tempPlaintext, newPin); delete s.tempPlaintext; }
        if (s.tempKeyPlaintext) { s.encryptedPrivateKey = encryptPassphrase(s.tempKeyPlaintext, newPin); delete s.tempKeyPlaintext; }
        return s;
    });
    fs.writeFileSync(DATA_FILE, JSON.stringify(servers, null, 2));
    io.disconnectSockets();
    res.json({success: true});
});

app.get('/api/abuseipdb-status', requireAuth, (req, res) => {
    res.json({ hasKey: !!(masterAuth && masterAuth.encryptedAbuseIpDbKey) });
});

app.post('/api/abuseipdb-key', requireAuth, (req, res) => {
    const { apiKey, pin } = req.body;
    if (!pin) return res.status(400).json({ success: false, message: 'PIN is required to encrypt key' });
    
    const verifyHash = crypto.scryptSync(pin, masterAuth.salt, 64);
    const storedHash = Buffer.from(masterAuth.hash, 'hex');
    if (verifyHash.length !== storedHash.length || !crypto.timingSafeEqual(verifyHash, storedHash)) {
        return res.status(401).json({ success: false, message: 'Invalid Master PIN' });
    }

    if (!apiKey || !apiKey.trim()) {
        delete masterAuth.encryptedAbuseIpDbKey;
    } else {
        masterAuth.encryptedAbuseIpDbKey = encryptPassphrase(apiKey.trim(), pin);
    }
    fs.writeFileSync(AUTH_FILE, JSON.stringify(masterAuth, null, 2));
    res.json({ success: true, hasKey: !!masterAuth.encryptedAbuseIpDbKey });
});

app.delete('/api/abuseipdb-key', requireAuth, (req, res) => {
    if (masterAuth && masterAuth.encryptedAbuseIpDbKey) {
        delete masterAuth.encryptedAbuseIpDbKey;
        fs.writeFileSync(AUTH_FILE, JSON.stringify(masterAuth, null, 2));
    }
    res.json({ success: true });
});

function getMasterEncryptionKey(pin) { return masterAuth ? crypto.scryptSync(pin, masterAuth.masterKeySalt, 32) : null; }

function encryptPassphrase(passphrase, pin) {
    if (!passphrase || !masterAuth) return '';
    const key = getMasterEncryptionKey(pin);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    let encrypted = cipher.update(passphrase, 'utf8', 'hex'); encrypted += cipher.final('hex');
    return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted}`;
}

function decryptPassphrase(encryptedData, pin) {
    if (!encryptedData || !masterAuth) return '';
    try {
        const parts = encryptedData.split(':'); if (parts.length !== 3) return '';
        const iv = Buffer.from(parts[0], 'hex'), authTag = Buffer.from(parts[1], 'hex'), key = getMasterEncryptionKey(pin);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv); decipher.setAuthTag(authTag);
        let decrypted = decipher.update(parts[2], 'hex', 'utf8'); decrypted += decipher.final('utf8');
        return decrypted;
    } catch (e) { return ''; }
}

function resolvePrivateKey(serverConfig, pin) {
    if (serverConfig.encryptedPrivateKey && pin) {
        return decryptPassphrase(serverConfig.encryptedPrivateKey, pin);
    }
    return null;
}

if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify([]));

function getServers() {
    try { const content = fs.readFileSync(DATA_FILE, 'utf8'); return content.trim() ? JSON.parse(content) : []; } 
    catch (err) { return []; }
}

function getBanHistory() {
    try { const content = fs.readFileSync(BANS_FILE, 'utf8'); return content.trim() ? JSON.parse(content) : []; } 
    catch (err) { return []; }
}

function recordBanEntry(entry) {
    try {
        const bans = getBanHistory();
        bans.push({ ...entry, timestamp: Date.now() });
        fs.writeFileSync(BANS_FILE, JSON.stringify(bans, null, 2));
    } catch(e) {}
}

const COUNTRY_COORDS = {
    'US': [37.0902, -95.7129], 'CA': [56.1304, -106.3468], 'GB': [55.3781, -3.4360], 'DE': [51.1657, 10.4515],
    'FR': [46.2276, 2.2137], 'RU': [61.5240, 105.3188], 'CN': [35.8617, 104.1954], 'NL': [52.1326, 5.2913],
    'SG': [1.3521, 103.8198], 'IN': [20.5937, 78.9629], 'BR': [-14.2350, -51.9253], 'AU': [-25.2744, 133.7751],
    'JP': [36.2048, 138.2529], 'KR': [35.9078, 127.7669], 'HK': [22.3193, 114.1694], 'VN': [14.0583, 108.2772],
    'UA': [48.3794, 31.1656], 'PL': [51.9194, 19.1451], 'SE': [60.1282, 18.6435], 'CH': [46.8182, 8.2275],
    'IT': [41.8719, 12.5674], 'ES': [40.4637, -3.7492], 'RO': [45.9432, 24.9668], 'BG': [42.7339, 25.4858],
    'TR': [38.9637, 35.2433], 'IR': [32.4279, 53.6880], 'ID': [-0.7893, 113.9213], 'SC': [-4.6796, 55.4920]
};

const HEADER_DICT = {
    'strict-transport-security': { desc: 'Forces HTTPS connections.', rec: 'Ensure max-age is high and includes preload.' },
    'content-security-policy': { desc: 'Mitigates XSS & data injection.', rec: 'Implement a strict CSP restricting unsafe-inline scripts.' },
    'x-frame-options': { desc: 'Protects against clickjacking.', rec: 'Set to SAMEORIGIN or DENY.' },
    'x-content-type-options': { desc: 'Prevents MIME-sniffing.', rec: 'Set to nosniff.' },
    'referrer-policy': { desc: 'Controls referrer leaks.', rec: 'Set to strict-origin-when-cross-origin.' },
    'permissions-policy': { desc: 'Restricts browser features.', rec: 'Disable unused features (e.g., camera, microphone).' }
};

function escapeHtmlForReport(str) { return String(str).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])); }

function fetchHttpsJson(targetUrl, headers = {}, maxRedirects = 3) {
    return new Promise((resolve, reject) => {
        const execute = (currentUrl, redirectsLeft) => {
            const parsedUrl = new URL(currentUrl);
            const req = https.get(parsedUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36', 'Accept': 'application/json', ...headers }, timeout: 5000 }, (res) => {
                if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                    const nextUrl = new URL(res.headers.location, currentUrl).toString();
                    return execute(nextUrl, redirectsLeft - 1);
                }
                if (res.statusCode < 200 || res.statusCode >= 300) {
                    return reject(new Error(`HTTP ${res.statusCode}`));
                }
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try { resolve(JSON.parse(data)); }
                    catch(e) { reject(e); }
                });
            });
            req.on('error', err => reject(err));
            req.on('timeout', function() { this.destroy(); reject(new Error('Timeout')); });
        };
        execute(targetUrl, maxRedirects);
    });
}

async function resolveIpIntel(ip, pin) {
    let result = null;

    try {
        const raw = await fetchHttpsJson(`https://ipwho.is/${ip}`);
        if (raw && raw.success !== false) {
            result = {
                country: raw.country || 'Unknown',
                country_code: raw.country_code || '',
                country_flag: raw.flag?.emoji || '🌐',
                region: raw.region || '',
                city: raw.city || '',
                isp: raw.connection?.isp || raw.connection?.org || 'Unknown ISP',
                org: raw.connection?.org || raw.connection?.isp || '',
                asn: raw.connection?.asn ? `AS${raw.connection.asn}` : 'N/A',
                ip_range: raw.ip || ip
            };
        }
    } catch(e) {}

    if (!result) {
        try {
            const raw = await fetchHttpsJson(`https://ipapi.co/${ip}/json/`);
            if (raw && !raw.error) {
                result = {
                    country: raw.country_name || 'Unknown',
                    country_code: raw.country_code || '',
                    country_flag: '🌐',
                    region: raw.region || '',
                    city: raw.city || '',
                    isp: raw.org || 'Unknown ISP',
                    org: raw.org || '',
                    asn: raw.asn || 'N/A',
                    ip_range: raw.ip || ip
                };
            }
        } catch(e) {}
    }

    if (!result) {
        result = { country: 'Internet Host', country_code: 'XX', country_flag: '🌐', region: '', city: '', isp: 'Unknown Provider', org: '', asn: 'N/A', ip_range: ip };
    }

    let abuseKey = '';
    if (masterAuth && masterAuth.encryptedAbuseIpDbKey && pin) {
        abuseKey = decryptPassphrase(masterAuth.encryptedAbuseIpDbKey, pin);
    }

    if (abuseKey) {
        try {
            const abuseRaw = await fetchHttpsJson(`https://api.abuseipdb.com/api/v2/check?ipAddress=${encodeURIComponent(ip)}&maxAgeInDays=90&verbose`, {
                'Key': abuseKey,
                'Accept': 'application/json'
            });
            if (abuseRaw && abuseRaw.data) {
                const conf = abuseRaw.data.abuseConfidenceScore || 0;
                let score = 1;
                let level = 'Low Threat';
                if (conf >= 50) { score = 5; level = 'High Threat (Known Abuse)'; }
                else if (conf >= 15) { score = 3; level = 'Moderate Threat (Suspicious Activity)'; }
                else { score = 1; level = 'Low Threat (Clean)'; }

                result.threat = {
                    score,
                    level,
                    engine: 'AbuseIPDB Global Intelligence',
                    confidence: conf,
                    totalReports: abuseRaw.data.totalReports || 0,
                    lastReportedAt: abuseRaw.data.lastReportedAt || 'N/A',
                    usageType: abuseRaw.data.usageType || 'Commercial/Data Center'
                };
                return result;
            }
        } catch(e) {}
    }

    const lowerOrg = (result.org + ' ' + result.isp).toLowerCase();
    const isHostingDc = /cloud|host|data|server|digitalocean|hetzner|ovh|linode|vultr|aws|amazon|google|microsoft|azure|alibaba|tencent|oracle|choopa|m247|fastly|cloudflare/.test(lowerOrg);
    
    let score = 1;
    let level = 'Low Threat (Benign / Residential)';
    if (isHostingDc) {
        score = 3;
        level = 'Moderate Threat (Hosting / Datacenter Node)';
    }

    result.threat = {
        score,
        level,
        engine: 'BastionCC Local Heuristics',
        confidence: isHostingDc ? 45 : 10,
        totalReports: null,
        lastReportedAt: null,
        usageType: isHostingDc ? 'Data Center / Hosting Provider' : 'ISP / Residential Line'
    };

    return result;
}

const activePins = new Map();
const activeSftpSessions = new Map();
const pendingSftpDownloads = new Map();

io.use((socket, next) => {
    if (!masterAuth) return next(new Error('System requires setup'));
    const token = socket.handshake.auth.token, pin = (socket.handshake.auth.pin || '').trim();
    if (!token) return next(new Error('No token'));
    jwt.verify(token, masterAuth.jwtSecret, (err) => {
        if (err) return next(new Error('Invalid token'));
        if (pin) activePins.set(socket.id, pin);
        next();
    });
});

io.on('connection', (socket) => {
    let sshClient = null; global.getActiveSSH = () => sshClient; let sftpSession = null; let activeShellStream = null; 
    let containerShellStream = null;
    let statsInterval = null; let dockerInterval = null; const activeUploads = new Map();
    let prevCpuTicks = null;
    let sessionEpoch = 0;

    socket.emit('servers-list', getServers());
    
    socket.on('emergency-lock', () => {
        const servers = getServers(); servers.forEach(s => { delete s.encryptedPassphrase; delete s.encryptedPrivateKey; });
        fs.writeFileSync(DATA_FILE, JSON.stringify(servers, null, 2));
        masterAuth.jwtSecret = crypto.randomBytes(64).toString('hex');
        delete masterAuth.encryptedAbuseIpDbKey;
        fs.writeFileSync(AUTH_FILE, JSON.stringify(masterAuth, null, 2));
        if (sshClient) sshClient.end();
        if (statsInterval) clearInterval(statsInterval); if (dockerInterval) clearInterval(dockerInterval);
        io.disconnectSockets();
    });

    socket.on('save-server', (serverData) => {
        const pin = activePins.get(socket.id);
        if (serverData.passphrase && pin) serverData.encryptedPassphrase = encryptPassphrase(serverData.passphrase, pin);
        delete serverData.passphrase;

        const isClearingKey = serverData.privateKey === 'CLEAR_KEY';
        if (isClearingKey) {
            delete serverData.encryptedPrivateKey;
        } else if (serverData.privateKey && pin) {
            serverData.encryptedPrivateKey = encryptPassphrase(serverData.privateKey.trim(), pin);
        }
        delete serverData.privateKeyPath;

        const servers = getServers();
        if (serverData.id) {
            const index = servers.findIndex(s => s.id === serverData.id);
            if (index !== -1) {
                if (!serverData.encryptedPassphrase && servers[index].encryptedPassphrase) {
                    serverData.encryptedPassphrase = servers[index].encryptedPassphrase;
                }
                if (!serverData.encryptedPrivateKey && servers[index].encryptedPrivateKey && !isClearingKey) {
                    serverData.encryptedPrivateKey = servers[index].encryptedPrivateKey;
                }
                servers[index] = serverData;
            } else {
                servers.push(serverData);
            }
        } else { 
            serverData.id = 'srv_' + Date.now(); 
            servers.push(serverData); 
        }
        delete serverData.privateKey;
        fs.writeFileSync(DATA_FILE, JSON.stringify(servers, null, 2));
        io.emit('servers-list', getServers());
    });

    socket.on('delete-server', (serverId) => {
        let servers = getServers().filter(s => s.id !== serverId);
        fs.writeFileSync(DATA_FILE, JSON.stringify(servers, null, 2));
        io.emit('servers-list', getServers());
    });

    socket.on('terminal-input', (data) => { if (activeShellStream) activeShellStream.write(data); });
    socket.on('terminal-resize', ({ cols, rows }) => { if (activeShellStream) activeShellStream.setWindow(rows, cols, 0, 0); });

    socket.on('fetch-server-log', ({ type, path: logPath }) => {
        if (!sshClient || !/^[\/a-zA-Z0-9_.-]+$/.test(logPath)) return socket.emit('log-data', '\r\n\x1b[31mError: Path contains invalid characters and was blocked.\x1b[0m\r\n');
        let cmd = type === 'systemd' 
            ? (logPath === 'syslog' ? 'journalctl -n 500 --no-pager 2>/dev/null || cat /var/log/syslog 2>/dev/null || cat /var/log/messages 2>/dev/null' : `journalctl -u "${logPath}" -n 500 --no-pager 2>/dev/null || journalctl -n 500 --no-pager 2>/dev/null`) 
            : `tail -n 500 "${logPath}" 2>/dev/null || cat "${logPath}" 2>/dev/null`;
        sshClient.exec(cmd, (err, stream) => {
            if (err) return socket.emit('log-data', '\r\n\x1b[31mFailed to read log.\x1b[0m\r\n');
            stream.on('data', d => socket.emit('log-data', d.toString('utf-8')));
            stream.stderr.on('data', d => socket.emit('log-data', d.toString('utf-8')));
        });
    });

    socket.on('scan-log-folder', ({ path: folderPath, buttonId }) => {
        if (!sshClient || !/^[\/a-zA-Z0-9_.-]+$/.test(folderPath)) return;
        sshClient.exec(`find "${folderPath}" -maxdepth 1 -type f ! -name "*.gz" ! -name "*.[0-9]*" -exec basename {} \\; | sort`, (err, stream) => {
            if (err) return; let dataStr = '';
            stream.on('data', chunk => dataStr += chunk.toString('utf-8'));
            stream.on('close', () => socket.emit('log-folder-data', { folderPath, files: dataStr.split('\n').map(f => f.trim()).filter(f => f), buttonId }));
        });
    });

    socket.on('resolve-whois', async ({ ip, cellId }) => {
        if (!net.isIPv4(ip)) return socket.emit('whois-result', { ip, cellId, success: false });
        const pin = activePins.get(socket.id);
        const intel = await resolveIpIntel(ip, pin);
        socket.emit('whois-result', { ip, cellId, success: !!intel, data: intel });
    });

    socket.on('fetch-threat-map-data', () => {
        const history = getBanHistory();
        const countryMap = {};
        history.forEach(item => {
            const cc = (item.countryCode || 'XX').toUpperCase();
            if (!countryMap[cc]) {
                countryMap[cc] = {
                    total: 0,
                    countryName: item.countryName || cc,
                    coords: COUNTRY_COORDS[cc] || null,
                    breakdown: { 'High (Score 5)': 0, 'Moderate (Score 3)': 0, 'Low (Score 1)': 0 }
                };
            }
            countryMap[cc].total++;
            if (item.score >= 5) countryMap[cc].breakdown['High (Score 5)']++;
            else if (item.score >= 3) countryMap[cc].breakdown['Moderate (Score 3)']++;
            else countryMap[cc].breakdown['Low (Score 1)']++;
        });
        socket.emit('threat-map-data', countryMap);
    });

    // --- MULTI-ENGINE FIREWALL DISCOVERY & CIDR-AWARE THREAT SCANNER ---
    function _ipv4ToUint32(ip) {
        const parts = String(ip).split('.');
        if (parts.length !== 4) return null;
        let num = 0;
        for (let i = 0; i < 4; i++) {
            const oct = Number(parts[i]);
            if (!Number.isInteger(oct) || oct < 0 || oct > 255) return null;
            num = ((num << 8) | oct) >>> 0;
        }
        return num >>> 0;
    }

    function _parseCidrRule(entry) {
        const raw = String(entry || '').trim();
        const slashIdx = raw.indexOf('/');
        const ipPart = slashIdx !== -1 ? raw.slice(0, slashIdx) : raw;
        const prefix = slashIdx !== -1 ? parseInt(raw.slice(slashIdx + 1), 10) : 32;
        if (!net.isIPv4(ipPart) || !Number.isInteger(prefix) || prefix < 8 || prefix > 32) return null;
        const ipInt = _ipv4ToUint32(ipPart);
        if (ipInt === null || ipInt === 0) return null;
        const mask = prefix === 32 ? 0xFFFFFFFF : ((0xFFFFFFFF << (32 - prefix)) >>> 0);
        return { networkInt: (ipInt & mask) >>> 0, mask };
    }

    socket.on('scan-log-threats', ({ type, path: logPath }) => {
        if (!sshClient || !/^[\/a-zA-Z0-9_.-]+$/.test(logPath)) {
            return socket.emit('log-threats-result', { error: 'Invalid log path or not connected' });
        }
        
        const logSourceCmd = type === 'systemd'
            ? (logPath === 'syslog' ? 'journalctl -n 10000 --no-pager 2>/dev/null || cat /var/log/syslog 2>/dev/null || cat /var/log/messages 2>/dev/null' : `journalctl -u "${logPath}" -n 10000 --no-pager 2>/dev/null || journalctl -n 10000 --no-pager 2>/dev/null`)
            : `cat "${logPath}" 2>/dev/null || tail -n 10000 "${logPath}" 2>/dev/null`;
        
        const pipelineCmd = `
            { ${logSourceCmd} ; } \
              | grep -aEi "(^|[^0-9.])(400|401|403|404|405|429|444|499|500|502|503|504)([^0-9.]|$)|failed password|invalid user|authentication failure|auth failure|unsuccessful [12]fa|authentication attempt|unauthorized|access forbidden|forbidden by rule|permission denied|access denied|limiting requests|rate limit|too many requests|\\] found |disconnected from authenticating|connection closed by authenticating|banner exchange|bad protocol version|modsecurity|ufw block|refused|rejected" \
              | grep -avE '("status"[[:space:]]*:[[:space:]]*[23][0-9]{2}[^0-9]|HTTP/[123](\\.[0-9])?"[[:space:]]+[23][0-9]{2}[^0-9]|\\][[:space:]]+(-[[:space:]]+)?[23][0-9]{2}[[:space:]]+[23][0-9]{2}[^0-9])' \
              | sed -E 's#/[0-9]{1,3}(\\.[0-9]{1,3}){3}##g' \
              | grep -aEo "([0-9]{1,3}\\.){3}[0-9]{1,3}" \
              | grep -vE "^(127\\.|10\\.|172\\.(1[6-9]|2[0-9]|3[0-1])\\.|192\\.168\\.|0\\.|255\\.)|\\.0\\.0\\.0$" \
              | sort \
              | uniq -c \
              | sort -nr \
              | head -n 200
            echo "___BCC_BANNED_SEP___"
            (
                sudo -n cscli decisions list -o raw 2>/dev/null ;
                sudo -n fail2ban-client banned 2>/dev/null ;
                sudo -n ufw status 2>/dev/null | grep -E "DENY|REJECT" ;
                sudo -n firewall-cmd --list-rich-rules 2>/dev/null | grep -E "drop|reject" ;
                sudo -n nft list ruleset 2>/dev/null | grep -E "drop|reject" ;
                sudo -n iptables -L -n 2>/dev/null | grep -E "DROP|REJECT"
            ) | grep -aEo "([0-9]{1,3}\\.){3}[0-9]{1,3}(/[0-9]{1,2})?" | sort -u
        `;

        sshClient.exec(pipelineCmd, (err, stream) => {
            if (err) return socket.emit('log-threats-result', { error: err.message });
            let output = '';
            stream.on('data', d => output += d.toString('utf-8'));
            stream.stderr.on('data', () => {});
            stream.on('close', async () => {
                const [candidatesRaw, bannedRaw] = output.split('___BCC_BANNED_SEP___');
                const bannedRules = [];

                // Merge active host bans/CIDRs + BastionCC persistent ban ledger
                const rawEntries = new Set((bannedRaw || '').trim().split('\n').map(s => s.trim()).filter(Boolean));
                getBanHistory().forEach(b => { if (b && b.ip) rawEntries.add(String(b.ip).trim()); });

                rawEntries.forEach(entry => {
                    const parsed = _parseCidrRule(entry);
                    if (parsed) bannedRules.push(parsed);
                });

                let resolvedHostIp = '';
                if (sshClient && sshClient._host) {
                    if (net.isIPv4(sshClient._host)) {
                        resolvedHostIp = sshClient._host;
                    } else {
                        try {
                            const dnsRes = await dns.promises.lookup(sshClient._host);
                            resolvedHostIp = dnsRes.address;
                        } catch(e) {}
                    }
                }

                const lines = (candidatesRaw || '').trim().split('\n');
                const threats = [];

                for (const line of lines) {
                    if (threats.length >= 25) break;
                    const match = line.trim().match(/^(\d+)\s+(([0-9]{1,3}\.){3}[0-9]{1,3})$/);
                    if (match && net.isIPv4(match[2])) {
                        const ipStr = match[2];
                        const candInt = _ipv4ToUint32(ipStr);
                        if (candInt === null) continue;

                        const isAlreadyBanned = bannedRules.some(r => ((candInt & r.mask) >>> 0) === r.networkInt);
                        if (isAlreadyBanned) continue;

                        const isHost = !!((resolvedHostIp && ipStr === resolvedHostIp) || (sshClient && sshClient._host && ipStr === sshClient._host));
                        threats.push({ count: parseInt(match[1], 10), ip: ipStr, isHost });
                    }
                }

                socket.emit('log-threats-result', { logPath, threats });
            });
        });
    });

    // --- DETAILED HIT COUNT LOG PARSING PREP WORK---
    const _MONTH_MAP = {
        jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
        jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
    };

    function _parseLogLineTimestamp(line) {
        // 1. ISO-8601 / Systemd short-iso / Docker (2026-11-22T14:10:05 or 2026-11-22 14:10:05)
        let m = line.match(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[T ]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)/);
        if (m) {
            return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
        }

        // 2. Nginx error.log format (2026/11/22 14:10:05)
        m = line.match(/\b(20\d{2})\/(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d)/);
        if (m) {
            return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
        }

        // 3. Nginx / Apache Common Log format (22/Nov/2026:14:10:05)
        m = line.match(/\b(0[1-9]|[12]\d|3[01])\/(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\/(20\d{2}):([01]\d|2[0-3]):([0-5]\d):([0-5]\d)/i);
        if (m) {
            const mon = _MONTH_MAP[m[2].toLowerCase()];
            return Date.UTC(+m[3], mon, +m[1], +m[4], +m[5], +m[6]);
        }

        // 4. Traditional Syslog / Auth.log (Nov 22 14:10:05)
        m = line.match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+([1-9]|[12]\d|3[01])\s+([01]\d|2[0-3]):([0-5]\d):([0-5]\d)\b/i);
        if (m) {
            const now = new Date();
            let year = now.getUTCFullYear();
            const mon = _MONTH_MAP[m[1].toLowerCase()];
            let ts = Date.UTC(year, mon, +m[2], +m[3], +m[4], +m[5]);
            if (ts - now.getTime() > 2 * 86400000) {
                ts = Date.UTC(year - 1, mon, +m[2], +m[3], +m[4], +m[5]);
            }
            return ts;
        }

        // 5. Caddy / JSON Unix epoch seconds ("ts":1732284605.123)
        m = line.match(/"ts"\s*:\s*(\d{10})(?:\.\d+)?/);
        if (m) {
            return parseInt(m[1], 10) * 1000;
        }

        return null;
    }

    const _HTTP_STATUS_LABELS = {
        '400': 'HTTP 400 Bad Request',
        '401': 'HTTP 401 Unauthorized',
        '403': 'HTTP 403 Forbidden',
        '404': 'HTTP 404 Not Found',
        '405': 'HTTP 405 Method Not Allowed',
        '429': 'HTTP 429 Too Many Requests',
        '444': 'HTTP 444 No Response (Drop)',
        '499': 'HTTP 499 Client Closed Request',
        '500': 'HTTP 500 Internal Server Error',
        '502': 'HTTP 502 Bad Gateway',
        '503': 'HTTP 503 Service Unavailable',
        '504': 'HTTP 504 Gateway Timeout'
    };

    function _classifyLogLineError(line) {
        // Strip IPv4 addresses and timestamps so ports/octets are never misread as HTTP status codes
        const scrubbed = line
            .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, ' ')
            .replace(/\b\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, ' ')
            .replace(/\b\d{2}\/[A-Za-z]{3}\/\d{4}:\d{2}:\d{2}:\d{2}(?:\s*[+-]\d{4})?\b/g, ' ');

        const statusMatch =
            scrubbed.match(/(?:HTTP\/[123](?:\.\d)?"?\s+|"(?:status|statusCode|status_code|code|resp_status|http_status)"\s*:\s*|\b(?:status|status_code|code|http|resp|response)[=:\s]+|\bHTTP\s+)([45]\d{2})\b/i) ||
            scrubbed.match(/\]\s+(?:-\s+)?([45]\d{2})(?:\s+[45]\d{2})?\s+(?:-|"[A-Z]+|[A-Z]+\s)/) ||
            scrubbed.match(/"[A-Z]{3,8}\s+[^"]*"\s+([45]\d{2})\b/);

        if (statusMatch) {
            const code = statusMatch[1];
            if (_HTTP_STATUS_LABELS[code]) return _HTTP_STATUS_LABELS[code];
            if (code.startsWith('4')) return `HTTP ${code} Client Error`;
            if (code.startsWith('5')) return `HTTP ${code} Server Error`;
        }

        const okStatusMatch =
            scrubbed.match(/(?:HTTP\/[123](?:\.\d)?"?\s+|"(?:status|statusCode|status_code|resp_status|http_status)"\s*:\s*)\b([23]\d{2})\b/i) ||
            scrubbed.match(/\]\s+(?:-\s+)?([23]\d{2})\s+[23]\d{2}\b/);
        if (okStatusMatch) return null;

        const lower = line.toLowerCase();
        if (lower.includes('access forbidden') || lower.includes('forbidden by rule')) return 'HTTP 403 Forbidden (Rule)';
        if (lower.includes('limiting requests') || lower.includes('rate limit') || lower.includes('too many requests')) return 'HTTP 429 Rate Limited';
        if (lower.includes('no such file or directory') || lower.includes('not found')) return 'HTTP 404 Not Found';
        if (lower.includes('no live upstreams') || lower.includes('bad gateway')) return 'HTTP 502 Bad Gateway';
        if (lower.includes('upstream timed out') || lower.includes('gateway time')) return 'HTTP 504 Gateway Timeout';
        if (lower.includes('invalid user')) return 'SSH Invalid User';
        if (lower.includes('failed password')) return 'SSH Failed Password';
        if (lower.includes('unsuccessful 1fa') || lower.includes('unsuccessful 2fa') || lower.includes('authentication attempt') || lower.includes('authentication failure') || lower.includes('auth failure')) return 'Authentication Failure';
        if (lower.includes('maximum authentication') || lower.includes('too many authentication')) return 'Max Auth Attempts';
        if (lower.includes('banner exchange') || lower.includes('bad protocol version')) return 'SSH Protocol / Banner Probe';
        if (lower.includes('disconnected from authenticating') || lower.includes('connection closed by authenticating')) return 'Pre-Auth Disconnect';
        if (lower.includes('modsecurity') || lower.includes('waf')) return 'WAF / ModSecurity Block';
        if (lower.includes('] found ') || (lower.includes('fail2ban') && lower.includes('found'))) return 'Fail2ban Detection (Found)';
        if (lower.includes('crowdsec') || lower.includes('fail2ban') || /\bban\b/.test(lower)) return 'IDS / Ban Trigger';
        if (lower.includes('ufw block') || /\bdrop\b/.test(lower)) return 'Firewall Packet Drop';
        if (lower.includes('permission denied') || lower.includes('access denied') || /\bdenied\b/.test(lower)) return 'Access / Permission Denied';
        if (lower.includes('unauthorized')) return 'HTTP 401 Unauthorized';
        if (lower.includes('connection refused') || /\brefused\b/.test(lower)) return 'Connection Refused';
        if (lower.includes('connection reset') || lower.includes('reset by peer')) return 'Connection Reset';
        if (/\brejected\b/.test(lower)) return 'Connection Rejected';
        if (/\berror\b/.test(lower)) return 'Service Error';
        if (/\bfailed\b/.test(lower)) return 'General Failure';
        return 'Other Matched Event';
    }

    socket.on('inspect-threat-ip', ({ type, path: logPath, ip }) => {
        if (!sshClient || !net.isIPv4(ip)) {
            return socket.emit('threat-ip-breakdown-result', { ip, error: 'Invalid IPv4 address or SSH not connected.' });
        }
        if (typeof logPath !== 'string' || !/^[\/a-zA-Z0-9_.-]+$/.test(logPath)) {
            return socket.emit('threat-ip-breakdown-result', { ip, error: 'Invalid log source path.' });
        }

        const safePath = type === 'systemd' ? logPath : path.posix.normalize(logPath);
        const logSourceCmd = type === 'systemd'
            ? (safePath === 'syslog'
                ? 'journalctl -n 10000 --no-pager 2>/dev/null || cat /var/log/syslog 2>/dev/null || cat /var/log/messages 2>/dev/null'
                : `journalctl -u ${_shQuote(safePath)} -n 10000 --no-pager 2>/dev/null || journalctl -n 10000 --no-pager 2>/dev/null`)
            : `cat ${_shQuote(safePath)} 2>/dev/null || tail -n 10000 ${_shQuote(safePath)} 2>/dev/null`;

        const escapedIp = ip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const cmd = `
            { ${logSourceCmd} ; } \
              | grep -aEi "(^|[^0-9.])(400|401|403|404|405|429|444|499|500|502|503|504)([^0-9.]|$)|failed password|invalid user|authentication failure|auth failure|unsuccessful [12]fa|authentication attempt|unauthorized|access forbidden|forbidden by rule|permission denied|access denied|limiting requests|rate limit|too many requests|\\] found |disconnected from authenticating|connection closed by authenticating|banner exchange|bad protocol version|modsecurity|ufw block|refused|rejected" \
              | grep -avE '("status"[[:space:]]*:[[:space:]]*[23][0-9]{2}[^0-9]|HTTP/[123](\\.[0-9])?"[[:space:]]+[23][0-9]{2}[^0-9]|\\][[:space:]]+(-[[:space:]]+)?[23][0-9]{2}[[:space:]]+[23][0-9]{2}[^0-9])' \
              | grep -aE "(^|[^0-9./])${escapedIp}([^0-9.]|$)" \
              | tail -n 5000
        `;

        sshClient.exec(cmd, (err, stream) => {
            if (err) {
                return socket.emit('threat-ip-breakdown-result', { ip, error: err.message });
            }
            let out = '';
            stream.on('data', d => { out += d.toString('utf8'); });
            stream.stderr.on('data', () => {});
            stream.on('close', () => {
                const lines = out.split('\n').map(l => l.trim()).filter(Boolean);
                const groups = new Map();
                const allDays = new Set();
                let globalFirstMs = null;
                let globalLastMs = null;
                let totalHits = 0;

                for (const line of lines) {
                    const errorType = _classifyLogLineError(line);
                    if (!errorType) continue;
                    totalHits++;
                    const ts = _parseLogLineTimestamp(line);
                    let entry = groups.get(errorType);
                    if (!entry) {
                        entry = {
                            type: errorType,
                            count: 0,
                            firstMs: null,
                            lastMs: null,
                            days: new Set(),
                            sample: line.slice(0, 260)
                        };
                        groups.set(errorType, entry);
                    }
                    entry.count++;

                    if (ts !== null) {
                        const dayKey = new Date(ts).toISOString().slice(0, 10);
                        entry.days.add(dayKey);
                        allDays.add(dayKey);

                        if (entry.firstMs === null || ts < entry.firstMs) entry.firstMs = ts;
                        if (entry.lastMs === null || ts > entry.lastMs) entry.lastMs = ts;
                        if (globalFirstMs === null || ts < globalFirstMs) globalFirstMs = ts;
                        if (globalLastMs === null || ts > globalLastMs) globalLastMs = ts;
                    }
                }

                const calcSpanDays = (firstMs, lastMs, activeDays) => {
                    if (firstMs === null || lastMs === null) return activeDays || 0;
                    const startDay = Date.UTC(new Date(firstMs).getUTCFullYear(), new Date(firstMs).getUTCMonth(), new Date(firstMs).getUTCDate());
                    const endDay = Date.UTC(new Date(lastMs).getUTCFullYear(), new Date(lastMs).getUTCMonth(), new Date(lastMs).getUTCDate());
                    return Math.max(1, Math.round((endDay - startDay) / 86400000) + 1);
                };

                const breakdown = Array.from(groups.values())
                    .map(g => ({
                        type: g.type,
                        count: g.count,
                        share: totalHits > 0 ? Math.round((g.count / totalHits) * 100) : 0,
                        firstMs: g.firstMs,
                        lastMs: g.lastMs,
                        activeDays: g.days.size,
                        spanDays: calcSpanDays(g.firstMs, g.lastMs, g.days.size),
                        sample: g.sample
                    }))
                    .sort((a, b) => b.count - a.count);

                socket.emit('threat-ip-breakdown-result', {
                    ip,
                    totalHits,
                    firstMs: globalFirstMs,
                    lastMs: globalLastMs,
                    activeDays: allDays.size,
                    spanDays: calcSpanDays(globalFirstMs, globalLastMs, allDays.size),
                    breakdown
                });
            });
        });
    });

    // --- MULTI-TIER DEFENSE CASCADE WITH UNIVERSAL FIREWALL ADAPTER ---
    socket.on('block-threat', ({ ip, mode, rowIndex, countryCode, countryName, score, severity }) => {
        if (!sshClient) return socket.emit('block-threat-result', { success: false, ip, rowIndex, message: 'SSH not connected' });
        if (!net.isIPv4(ip)) return socket.emit('block-threat-result', { success: false, ip, rowIndex, message: 'Invalid IPv4 Address' });
        if (!['ip', 'subnet'].includes(mode)) return socket.emit('block-threat-result', { success: false, ip, rowIndex, message: 'Invalid block mode' });
        
        let targetBlock = ip;
        if (mode === 'subnet') {
            const octets = ip.split('.');
            targetBlock = `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
        }

        const cascadeCmd = `
            TARGET="${targetBlock}"
            MODE="${mode}"

            # 1. Try CrowdSec
            if command -v cscli >/dev/null 2>&1 && sudo -n cscli decisions list >/dev/null 2>&1; then
                if [ "$MODE" = "subnet" ]; then
                    if sudo -n cscli decisions add --range "$TARGET" --reason "BastionCC Threat Block" --duration 720h >/dev/null 2>&1; then
                        echo "SUCCESS:CrowdSec:Banned subnet $TARGET via CrowdSec (720h duration)"
                        exit 0
                    fi
                else
                    if sudo -n cscli decisions add --ip "$TARGET" --reason "BastionCC Threat Block" --duration 720h >/dev/null 2>&1; then
                        echo "SUCCESS:CrowdSec:Banned IP $TARGET via CrowdSec (720h duration)"
                        exit 0
                    fi
                fi
            fi

            # 2. Try Fail2ban
            if command -v fail2ban-client >/dev/null 2>&1 && sudo -n fail2ban-client ping >/dev/null 2>&1; then
                JAILS=$(sudo -n fail2ban-client status 2>/dev/null | grep -i "Jail list:" | sed 's/.*Jail list://g' | tr ',' ' ')
                CHOSEN_JAIL=""
                for j in $JAILS; do
                    if [ "$j" = "recidive" ]; then CHOSEN_JAIL="recidive"; break; fi
                    if [ -z "$CHOSEN_JAIL" ]; then CHOSEN_JAIL="$j"; fi
                done
                if [ -n "$CHOSEN_JAIL" ]; then
                    if sudo -n fail2ban-client set "$CHOSEN_JAIL" banip "$TARGET" >/dev/null 2>&1; then
                        echo "SUCCESS:Fail2ban:Banned $TARGET in jail [$CHOSEN_JAIL] via Fail2ban"
                        exit 0
                    fi
                fi
            fi

            # 3. Universal Multi-Engine Native Firewall Adapter
            if command -v ufw >/dev/null 2>&1 && sudo -n ufw status >/dev/null 2>&1; then
                if sudo -n ufw insert 1 deny from "$TARGET" to any comment "BastionCC Threat Block" >/dev/null 2>&1; then
                    echo "SUCCESS:UFW:Inserted Rule 1 Deny for $TARGET via UFW"
                    exit 0
                fi
            fi

            if command -v firewall-cmd >/dev/null 2>&1 && sudo -n firewall-cmd --state >/dev/null 2>&1; then
                if sudo -n firewall-cmd --add-rich-rule="rule family=ipv4 source address=\"$TARGET\" drop" --permanent >/dev/null 2>&1 && sudo -n firewall-cmd --reload >/dev/null 2>&1; then
                    echo "SUCCESS:Firewalld:Added permanent rich rule drop for $TARGET via Firewalld"
                    exit 0
                fi
            fi

            if command -v nft >/dev/null 2>&1 && sudo -n nft list ruleset >/dev/null 2>&1; then
                sudo -n nft add table inet bastioncc 2>/dev/null
                sudo -n nft 'add chain inet bastioncc input { type filter hook input priority -10; policy accept; }' 2>/dev/null
                if sudo -n nft add rule inet bastioncc input ip saddr "$TARGET" drop >/dev/null 2>&1; then
                    echo "SUCCESS:Nftables:Injected rule to drop $TARGET via Nftables"
                    exit 0
                fi
            fi

            if command -v iptables >/dev/null 2>&1; then
                if sudo -n iptables -I INPUT 1 -s "$TARGET" -j DROP >/dev/null 2>&1; then
                    echo "SUCCESS:Iptables:Inserted INPUT Rule 1 DROP for $TARGET via Iptables"
                    exit 0
                fi
            fi

            echo "FAILED:No supported defense engine succeeded or sudo NOPASSWD required"
            exit 1
        `;

        sshClient.exec(cascadeCmd, (err, stream) => {
            if (err) return socket.emit('block-threat-result', { success: false, ip, targetBlock, rowIndex, message: err.message });
            let out = '';
            stream.on('data', d => out += d.toString('utf-8'));
            stream.stderr.on('data', d => out += d.toString('utf-8'));
            stream.on('close', (code) => {
                const trimmed = out.trim();
                if (trimmed.startsWith('SUCCESS:')) {
                    const parts = trimmed.split(':');
                    const engine = parts[1];
                    const detail = parts.slice(2).join(':');
                    
                    recordBanEntry({
                        ip: targetBlock,
                        mode,
                        countryCode: countryCode || 'XX',
                        countryName: countryName || 'Unknown',
                        score: score || 3,
                        severity: severity || 'Manual Threat Ban',
                        engine
                    });

                    socket.emit('block-threat-result', { 
                        success: true, 
                        ip,
                        targetBlock, 
                        rowIndex,
                        engine, 
                        message: detail 
                    });
                } else {
                    const errorDetail = trimmed.replace(/^FAILED:/, '') || `Command exited with code ${code}`;
                    socket.emit('block-threat-result', { 
                        success: false, 
                        ip,
                        targetBlock, 
                        rowIndex,
                        message: errorDetail 
                    });
                }
            });
        });
    });
// --- TWO-STAGE ROTATED LOG SCANNER & CLEANUP ---
    function _resolveAllowedLogDirs(serverId) {
        const dirs = new Set(['/var/log']);
        const srv = getServers().find(s => s.id === serverId);
        if (srv && Array.isArray(srv.customLogs)) {
            srv.customLogs.forEach(entry => {
                if (!entry || entry.type === 'systemd' || !entry.path) return;
                let raw = String(entry.path).trim();
                if (entry.type === 'file' || raw.includes('*')) {
                    raw = path.posix.dirname(raw);
                }
                if (!raw.startsWith('/')) return;
                const norm = path.posix.normalize(raw);
                const segments = norm.split('/').filter(Boolean);
                if (segments.length >= 2 && /^\/[a-zA-Z0-9_./-]+$/.test(norm)) {
                    dirs.add(norm);
                }
            });
        }
        // Deduplicate child paths if a parent directory is already included
        const sorted = Array.from(dirs).sort((a, b) => a.length - b.length);
        const deduped = [];
        for (const d of sorted) {
            if (!deduped.some(parent => d === parent || d.startsWith(parent + '/'))) {
                deduped.push(d);
            }
        }
        return deduped;
    }

    const _ROTATED_LOG_REGEX = /(\.[0-9]{1,2}|\.gz|\.xz|\.bz2|\.zst|\.old|\.log-[0-9]{8}.*)$/;

    function _isSafeRotatedLogFile(filePath, allowedDirs) {
        if (typeof filePath !== 'string' || !filePath.startsWith('/')) return false;
        if (!/^\/[a-zA-Z0-9_./-]+$/.test(filePath)) return false;
        const norm = path.posix.normalize(filePath);
        if (norm !== filePath) return false;
        if (!_ROTATED_LOG_REGEX.test(norm)) return false;
        return allowedDirs.some(dir => norm.startsWith(dir + '/'));
    }

    socket.on('scan-old-logs', ({ serverId }) => {
        if (!sshClient) {
            return socket.emit('scan-old-logs-result', { error: 'No active SSH connection.' });
        }

        const scanDirs = _resolveAllowedLogDirs(serverId);
        const quotedDirs = scanDirs.map(_shQuote).join(' ');

        const scanCmd = `
            SUDO=""
            if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
                SUDO="sudo -n"
            fi
            for d in ${quotedDirs}; do
                if [ -d "$d" ]; then
                    $SUDO find "$d" -type f \\( -name "*.[0-9]" -o -name "*.[0-9][0-9]" -o -name "*.gz" -o -name "*.xz" -o -name "*.bz2" -o -name "*.zst" -o -name "*.old" -o -name "*.log-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]*" \\) -exec stat -c '%s|%n' {} + 2>/dev/null || true
                fi
            done
        `;

        sshClient.exec(scanCmd, (err, stream) => {
            if (err) return socket.emit('scan-old-logs-result', { error: err.message });
            let out = '';
            stream.on('data', d => out += d.toString('utf-8'));
            stream.stderr.on('data', () => {});
            stream.on('close', () => {
                const seen = new Set();
                const files = [];
                let totalBytes = 0;

                out.split('\n').forEach(line => {
                    const trimmed = line.trim();
                    if (!trimmed) return;
                    const sep = trimmed.indexOf('|');
                    if (sep === -1) return;
                    const size = parseInt(trimmed.slice(0, sep), 10) || 0;
                    const filePath = trimmed.slice(sep + 1).trim();
                    if (!seen.has(filePath) && _isSafeRotatedLogFile(filePath, scanDirs)) {
                        seen.add(filePath);
                        files.push({ path: filePath, size });
                        totalBytes += size;
                    }
                });

                files.sort((a, b) => a.path.localeCompare(b.path));
                socket.emit('scan-old-logs-result', {
                    success: true,
                    dirs: scanDirs,
                    files,
                    totalBytes
                });
            });
        });
    });

    socket.on('delete-old-logs', ({ serverId, files }) => {
        if (!sshClient) {
            return socket.emit('delete-old-logs-result', { error: 'No active SSH connection.' });
        }
        if (!Array.isArray(files) || files.length === 0) {
            return socket.emit('delete-old-logs-result', { error: 'No files provided for deletion.' });
        }

        const allowedDirs = _resolveAllowedLogDirs(serverId);
        const safeFiles = Array.from(new Set(files)).filter(f => _isSafeRotatedLogFile(f, allowedDirs));

        if (safeFiles.length === 0) {
            return socket.emit('delete-old-logs-result', { error: 'No valid rotated log paths passed safety verification.' });
        }

        const chunks = [];
        for (let i = 0; i < safeFiles.length; i += 100) {
            chunks.push(safeFiles.slice(i, i + 100).map(_shQuote).join(' '));
        }

        const rmStatements = chunks.map(argList => `$SUDO rm -f -- ${argList} < /dev/null`).join('\n');
        const deleteCmd = `
            SUDO=""
            if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
                SUDO="sudo -n"
            fi
            ${rmStatements}
            echo "___BCC_DEL_DONE___:$?"
        `;

        let settled = false;
        const finish = (payload) => {
            if (settled) return;
            settled = true;
            clearTimeout(safetyTimer);
            socket.emit('delete-old-logs-result', payload);
        };

        const safetyTimer = setTimeout(() => {
            finish({ error: 'Delete operation timed out waiting for SSH stream close.' });
        }, 15000);

        sshClient.exec(deleteCmd, (err, stream) => {
            if (err) return finish({ error: err.message });
            let out = '';
            let errOut = '';
            stream.on('data', d => { out += d.toString('utf-8'); });
            stream.stderr.on('data', d => { errOut += d.toString('utf-8'); });
            stream.on('close', (code) => {
                const statusMatch = out.match(/___BCC_DEL_DONE___:(\d+)/);
                const exitCode = statusMatch ? parseInt(statusMatch[1], 10) : (typeof code === 'number' ? code : 0);
                if (exitCode !== 0) {
                    return finish({
                        error: errOut.trim() || `Delete command exited with status ${exitCode}`
                    });
                }
                finish({
                    success: true,
                    deletedCount: safeFiles.length
                });
            });
        });
    });

    socket.on('security-scan', ({ type, flags, origin, targetServerId, targetUrl }) => {
        socket.emit('security-data', `\r\n\x1b[36m>>> Initiating ${type.toUpperCase()} Audit...\x1b[0m\r\n`);
        
        if (type === 'nmap') {
            const cleanFlags = (flags || '').replace(/[^a-zA-Z0-9\s\-\.,]/g, '');
            const servers = getServers();
            const targetSrv = servers.find(s => s.id === targetServerId);
            if (!targetSrv) { socket.emit('security-data', '\x1b[31mError: Target server not found for scanning.\x1b[0m\r\n'); socket.emit('security-complete'); return; }
            const targetHost = targetSrv.host;

            socket.emit('security-status', `Nmap Network Audit (${targetHost})`);
            const nmapAttribution = `\x1b[90mNmap Security Scanner is (C) 1996–2026 Nmap Software LLC ("The Nmap Project") | https://nmap.org\x1b[0m\r\n\r\n`;
            socket.emit('security-data', nmapAttribution);

            if (origin === 'local') {
                exec(`nmap ${cleanFlags} ${targetHost}`, (error, stdout, stderr) => {
                    if (stdout) socket.emit('security-data', stdout); if (stderr) socket.emit('security-data', stderr);
                    socket.emit('security-complete');
                });
            } else {
                const pivotSrv = servers.find(s => s.id === origin);
                if (!pivotSrv) { socket.emit('security-data', '\x1b[31mError: Pivot origin server not found.\x1b[0m\r\n'); socket.emit('security-complete'); return; }
                
                socket.emit('security-data', `\x1b[36m[Hub-Spoke Pivot] Connecting to ${pivotSrv.name} to scan ${targetSrv.name} (${targetHost})...\x1b[0m\r\n`);
                const tempClient = new Client();
                const pin = activePins.get(socket.id);
                const decryptedPassphrase = pivotSrv.encryptedPassphrase ? decryptPassphrase(pivotSrv.encryptedPassphrase, pin) : '';
                
                let connectOpts = { host: pivotSrv.host, port: parseInt(pivotSrv.port) || 22, username: pivotSrv.username, tryKeyboard: true };
                if (pivotSrv.authMethod === 'password') connectOpts.password = decryptedPassphrase;
                else {
                    const privateKeyStr = resolvePrivateKey(pivotSrv, pin);
                    if (!privateKeyStr) { socket.emit('security-data', '\x1b[31mError: Pivot SSH private key not found or decryption failed.\x1b[0m\r\n'); socket.emit('security-complete'); return; }
                    connectOpts.privateKey = privateKeyStr;
                    if (decryptedPassphrase) connectOpts.passphrase = decryptedPassphrase;
                }

                tempClient.on('ready', () => {
                    socket.emit('security-data', `\x1b[32m[Pivot] Connected. Executing remote Nmap...\x1b[0m\r\n`);
                    const prefix = pivotSrv.username !== 'root' ? 'sudo -n ' : '';
                    const safeCmd = `command -v nmap >/dev/null 2>&1 || { echo -e "\\x1b[31m[Error] Nmap is not installed on ${pivotSrv.name}.\\x1b[0m"; exit 1; } ; ${prefix}nmap ${cleanFlags} ${targetHost}`;
                    tempClient.exec(safeCmd, (err, stream) => {
                        if (err) { socket.emit('security-data', `Error: ${err.message}`); tempClient.end(); socket.emit('security-complete'); return; }
                        stream.on('data', d => socket.emit('security-data', d.toString('utf-8')));
                        stream.stderr.on('data', d => socket.emit('security-data', d.toString('utf-8')));
                        stream.on('close', () => { tempClient.end(); socket.emit('security-complete'); });
                    });
                }).on('keyboard-interactive', (name, instructions, instructionsLang, prompts, finish) => {
                    socket.emit('ssh-keyboard-interactive', { id: pivotSrv.id, name, instructions, prompts });
                    socket.once(`ssh-keyboard-interactive-response-${pivotSrv.id}`, answers => finish(answers));
                }).on('error', err => {
                    socket.emit('security-data', `\x1b[31m[Pivot Connection Error]: ${err.message}\x1b[0m\r\n`); socket.emit('security-complete');
                }).connect(connectOpts);
            }
        } 
        else if (type === 'curl') {
            const cleanUrl = (targetUrl || '').replace(/[^a-zA-Z0-9\.\:\/\-]/g, '');
            socket.emit('security-status', `HTTP Header Matrix (${cleanUrl})`);
            exec(`curl -s -I -L -k https://${cleanUrl}`, (error, stdout, stderr) => {
                let cleanOut = (stdout || '').replace(/\r/g, '');
                let out = `\x1b[36m--- Raw cURL Output ---\x1b[0m\r\n${cleanOut}\r\n`;
                out += `\x1b[36m=== Intelligent Header Matrix ===\x1b[0m\r\nTARGET: https://${cleanUrl}\r\n\r\n`;
                if (cleanOut) {
                    const lines = cleanOut.toLowerCase().split('\n');
                    const foundHeaders = new Set();
                    out += `| \x1b[33mDETECTED HEADER\x1b[0m            | \x1b[33mWHAT IT DOES\x1b[0m                        | \x1b[33mRECOMMENDATION\x1b[0m\r\n`;
                    out += `|----------------------------|-------------------------------------|----------------------------------------------------------\r\n`;
                    lines.forEach(line => {
                        const match = line.match(/^([^:]+):\s*(.*)$/);
                        if (match) {
                            const headerName = match[1].trim();
                            if (HEADER_DICT[headerName]) {
                                foundHeaders.add(headerName);
                                out += `| \x1b[32m${headerName.padEnd(26)}\x1b[0m | ${HEADER_DICT[headerName].desc.padEnd(35)} | ${HEADER_DICT[headerName].rec}\r\n`;
                            }
                        }
                    });
                    out += `\r\n\x1b[31m=== Missing Critical Security Policies ===\x1b[0m\r\n`;
                    let missingCount = 0;
                    Object.keys(HEADER_DICT).forEach(h => {
                        if (!foundHeaders.has(h)) { missingCount++; out += `- \x1b[31m${h}\x1b[0m: ${HEADER_DICT[h].rec}\r\n`; }
                    });
                    if(missingCount === 0) out += `\x1b[32mAll critical security headers are present!\x1b[0m\r\n`;
                }
                if (stderr) out += `\r\n\x1b[31mError:\x1b[0m ${stderr}`;
                socket.emit('security-data', out); socket.emit('security-complete');
            });
        }
        else if (type === 'ssl') {
            const cleanUrl = (targetUrl || '').replace(/[^a-zA-Z0-9\.\:\/\-]/g, '');
            socket.emit('security-status', `SSL/TLS Certificate Expiry (${cleanUrl})`);
            exec(`echo | openssl s_client -servername ${cleanUrl} -connect ${cleanUrl}:443 2>/dev/null | openssl x509 -noout -issuer -subject -dates`, (error, stdout, stderr) => {
                socket.emit('security-data', `\x1b[36m=== SSL/TLS Certificate Data ===\x1b[0m\r\n\r\n${stdout ? stdout : (stderr || "Failed to fetch SSL data.")}`);
                socket.emit('security-complete');
            });
        }
        else if (type === 'firewall-check' && sshClient) {
            socket.emit('security-status', 'Universal Firewall & Docker Inspection');
            const fwProbeCmd = `
                if command -v ufw >/dev/null 2>&1 && sudo -n ufw status >/dev/null 2>&1; then
                    echo "=== DETECTED FIREWALL: UFW ==="
                    cat /etc/ufw/after.rules 2>/dev/null | grep -q "BEGIN UFW AND DOCKER" && echo -e "\x1b[32m[Secure] Found existing UFW-Docker integration blocks in /etc/ufw/after.rules.\x1b[0m\n" || echo -e "\x1b[31m[Warning] No UFW-Docker override rules detected in /etc/ufw/after.rules!\x1b[0m\nDisclaimer: This exposure affects publicly accessible VPS Docker ports.\n🔗 Guide: https://github.com/chaifeng/ufw-docker\n"
                    sudo -n ufw status verbose < /dev/null
                elif command -v firewall-cmd >/dev/null 2>&1 && sudo -n firewall-cmd --state >/dev/null 2>&1; then
                    echo "=== DETECTED FIREWALL: Firewalld ==="
                    sudo -n firewall-cmd --list-all < /dev/null
                elif command -v nft >/dev/null 2>&1 && sudo -n nft list ruleset >/dev/null 2>&1; then
                    echo "=== DETECTED FIREWALL: Nftables ==="
                    sudo -n nft list ruleset < /dev/null
                elif command -v iptables >/dev/null 2>&1; then
                    echo "=== DETECTED FIREWALL: Native Iptables ==="
                    sudo -n iptables -L -n -v --line-numbers < /dev/null
                else
                    echo -e "\x1b[31mNo active firewall subsystem found or sudo NOPASSWD required.\x1b[0m"
                fi
            `;
            sshClient.exec(fwProbeCmd, handleSecurityStream);
        }
        else if (type === 'fail2ban' && sshClient) {
            socket.emit('security-status', 'Fail2ban Jails & Active Bans');
            sshClient.exec(`sudo -n fail2ban-client status || fail2ban-client status ; echo -e "\\n\x1b[36m--- Active Banned IPs ---\x1b[0m" ; sudo -n fail2ban-client banned || fail2ban-client banned || echo -e "\x1b[31mFail2ban not found or requires password sudo.\x1b[0m"`, handleSecurityStream);
        }
        else if (type === 'crowdsec' && sshClient) {
            socket.emit('security-status', 'CrowdSec Metrics & Decision Drops');
            sshClient.exec(`sudo -n cscli metrics || cscli metrics ; echo -e "\\n\x1b[36m--- Active Decision List ---\x1b[0m" ; sudo -n cscli decision list || cscli decision list || echo -e "\x1b[31mCrowdSec (cscli) not found or requires password sudo.\x1b[0m"`, handleSecurityStream);
        }
        
        function handleSecurityStream(err, stream) {
            if (err) return socket.emit('security-data', `\x1b[31mError: ${err.message}\x1b[0m\r\n`);
            stream.on('data', d => socket.emit('security-data', d.toString('utf-8')));
            stream.stderr.on('data', d => socket.emit('security-data', d.toString('utf-8')));
            stream.on('close', () => socket.emit('security-complete'));
        }
    });

    // --- HARDENED DEEP BATCH SCAN WITH TIMEOUT PROTECTIONS & BANNED IPS TELEMETRY ---
    socket.on('run-deep-scan', async ({ domains, nmapOrigin, targetServerId }) => {
        socket.emit('security-data', `\x1b[36m>>> Initiating Full Deep Security Batch Scan...\x1b[0m\r\n`);
        
        let logoBase64 = '';
        try { const logoPath = path.join(__dirname, '../public/bastioncc.png'); if (fs.existsSync(logoPath)) logoBase64 = `data:image/png;base64,` + fs.readFileSync(logoPath, 'base64'); } catch(e) {}

        const targetSrv = getServers().find(s => s.id === targetServerId);
        const targetServerName = targetSrv ? targetSrv.name : 'Unknown Server';
        const targetHost = targetSrv ? targetSrv.host : '127.0.0.1';

        let htmlReport = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>BastionCC Security Deep Audit</title>
        <style>body { background: #0f172a; color: #f8fafc; font-family: monospace; padding: 30px; line-height: 1.5; } .header-container { text-align: center; border-bottom: 2px solid #334155; padding-bottom: 20px; margin-bottom: 30px; } .logo { max-width: 220px; height: auto; margin-bottom: 15px; } h1 { color: #f97316; margin: 0 0 5px 0; } .server-subtitle { color: #94a3b8; font-size: 15px; margin-bottom: 10px; } .timestamp { color: #64748b; font-size: 12px; } .attribution { color: #64748b; font-size: 11px; margin-top: 6px; font-style: italic; } h2 { color: #38bdf8; margin-top: 30px; border-bottom: 1px solid #334155; padding-bottom: 5px;} h3 { color: #f8fafc; } .section { background: #1e293b; padding: 20px; border-radius: 8px; border: 1px solid #334155; margin-bottom: 20px; overflow-x: auto; } pre { white-space: pre-wrap; word-wrap: break-word; font-size: 13px; } .success { color: #22c55e; } .warning { color: #eab308; } .danger { color: #ef4444; } table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; } th, td { text-align: left; padding: 8px; border-bottom: 1px solid #334155; } th { color: #f97316; }</style>            

    

    
</head><body>
        <div class="header-container">${logoBase64 ? `<img src="${logoBase64}" class="logo" alt="BastionCC Logo">` : ''}<h1>BastionCC Deep Audit Report</h1><div class="server-subtitle">Target Server: ${escapeHtmlForReport(targetServerName)} (${escapeHtmlForReport(targetHost)})</div><div class="timestamp">Generated: ${new Date().toLocaleString()}</div></div>`;

        const execPromise = (command) => new Promise(res => exec(command, (err, out, serr) => res(out || serr || (err ? err.message : ''))));
        const sshPromiseWithTimeout = (command, timeoutMs = 4000) => new Promise(res => {
            if (!sshClient) return res('No active remote connection.');
            let hasCompleted = false;
            const timer = setTimeout(() => {
                if (!hasCompleted) {
                    hasCompleted = true;
                    res('Probe timed out or requires interactive terminal input.');
                }
            }, timeoutMs);

            sshClient.exec(command, (err, stream) => {
                if (err) {
                    if (!hasCompleted) { hasCompleted = true; clearTimeout(timer); res(`SSH Error: ${err.message}`); }
                    return;
                }
                let out = '';
                stream.on('data', d => out += d.toString());
                stream.stderr.on('data', d => out += d.toString());
                stream.on('close', () => {
                    if (!hasCompleted) { hasCompleted = true; clearTimeout(timer); res(out); }
                });
            });
        });

        socket.emit('security-status', `1/4 Full Deep Nmap (-A) Scan on ${targetHost}`);
        socket.emit('security-data', `[1/4] Running Full Deep Nmap (-A) Scan on ${targetHost}...\r\n`);
        let nmapOut = '';
        if (nmapOrigin === 'local') {
            nmapOut = await execPromise(`nmap -A ${targetHost}`);
        } else {
            const pivotSrv = getServers().find(s => s.id === nmapOrigin);
            if (!pivotSrv) nmapOut = "Error: Pivot origin server not found.";
            else {
                nmapOut = await new Promise(res => {
                    const tempClient = new Client();
                    const pin = activePins.get(socket.id);
                    const decryptedPassphrase = pivotSrv.encryptedPassphrase ? decryptPassphrase(pivotSrv.encryptedPassphrase, pin) : '';
                    let connectOpts = { host: pivotSrv.host, port: parseInt(pivotSrv.port) || 22, username: pivotSrv.username, tryKeyboard: true };
                    if (pivotSrv.authMethod === 'password') connectOpts.password = decryptedPassphrase;
                    else {
                        const privateKeyStr = resolvePrivateKey(pivotSrv, pin);
                        if (!privateKeyStr) return res("Pivot Error: SSH private key not found or decryption failed.");
                        connectOpts.privateKey = privateKeyStr;
                        if (decryptedPassphrase) connectOpts.passphrase = decryptedPassphrase;
                    }

                    tempClient.on('ready', () => {
                        const prefix = pivotSrv.username !== 'root' ? 'sudo -n ' : '';
                        const safeCmd = `command -v nmap >/dev/null 2>&1 || { echo "Nmap not installed on ${pivotSrv.name}."; exit 1; } ; ${prefix}nmap -A ${targetHost}`;
                        tempClient.exec(safeCmd, (err, stream) => {
                            if (err) return res(`Error: ${err.message}`);
                            let out = ''; stream.on('data', d => out += d.toString()); stream.stderr.on('data', d => out += d.toString());
                            stream.on('close', () => { tempClient.end(); res(out); });
                        });
                    }).on('keyboard-interactive', (name, instructions, instructionsLang, prompts, finish) => {
                        socket.emit('ssh-keyboard-interactive', { id: pivotSrv.id, name, instructions, prompts });
                        socket.once(`ssh-keyboard-interactive-response-${pivotSrv.id}`, answers => finish(answers));
                    }).on('error', err => res(`Pivot Error: ${err.message}`)).connect(connectOpts);
                });
            }
        }
        htmlReport += `<h2>1. Network Profile (Full Deep Nmap -A via ${nmapOrigin === 'local' ? 'Local' : 'Pivot Node'})</h2><div class="section"><pre>${escapeHtmlForReport(nmapOut)}</pre><div class="attribution">Nmap Security Scanner is (C) 1996–2026 Nmap Software LLC ("The Nmap Project") | https://nmap.org</div></div>`;

        if (sshClient) {
            socket.emit('security-status', '2/4 Universal Firewall Rules');
            socket.emit('security-data', `[2/4] Inspecting Host Firewall Subsystem...\r\n`);
            const fwScanCmd = `
                if command -v ufw >/dev/null 2>&1 && sudo -n ufw status >/dev/null 2>&1; then
                    echo "[Engine: UFW]"; sudo -n ufw status verbose < /dev/null
                elif command -v firewall-cmd >/dev/null 2>&1 && sudo -n firewall-cmd --state >/dev/null 2>&1; then
                    echo "[Engine: Firewalld]"; sudo -n firewall-cmd --list-all < /dev/null
                elif command -v nft >/dev/null 2>&1 && sudo -n nft list ruleset >/dev/null 2>&1; then
                    echo "[Engine: Nftables]"; sudo -n nft list ruleset < /dev/null
                elif command -v iptables >/dev/null 2>&1; then
                    echo "[Engine: Iptables]"; sudo -n iptables -L -n -v < /dev/null
                else
                    echo "No active firewall found or sudo NOPASSWD required."
                fi
            `;
            const fwResult = await sshPromiseWithTimeout(fwScanCmd, 4000);
            htmlReport += `<h2>2. Active Firewall Profile & Rules</h2><div class="section"><pre>${escapeHtmlForReport(fwResult)}</pre></div>`;
            
            socket.emit('security-status', '3/4 Intrusion Prevention & Ban Lists');
            socket.emit('security-data', `[3/4] Running Intrusion Detection & Ban Lists...\r\n`);
            const f2bOut = await sshPromiseWithTimeout(`sudo -n fail2ban-client status < /dev/null || fail2ban-client status < /dev/null ; echo "\n--- Active Banned IPs ---" ; sudo -n fail2ban-client banned < /dev/null || fail2ban-client banned < /dev/null || echo "Fail2ban not found."`, 4000);
            const crowdsecOut = await sshPromiseWithTimeout(`sudo -n cscli metrics < /dev/null || cscli metrics < /dev/null ; echo "\n--- Active Decision List ---" ; sudo -n cscli decision list < /dev/null || cscli decision list < /dev/null || echo "CrowdSec not found."`, 4000);
            htmlReport += `<h2>3. Intrusion Prevention Status</h2><div class="section"><h3>Fail2ban & Active Bans</h3>
            <pre>${escapeHtmlForReport(f2bOut)}</pre><h3>CrowdSec & Decision List</h3><pre>${escapeHtmlForReport(crowdsecOut)}</pre></div>`;
        }

        // SECTION 4: HISTORICAL BANNED IPS & ORIGIN TELEMETRY
        const bansHistory = getBanHistory();
        let bansHtml = `<table><tr><th>Target / Subnet</th><th>Origin Registry</th><th>Defense Engine</th><th>Severity / Threat Level</th><th>Timestamp</th></tr>`;
        if (bansHistory.length === 0) {
            bansHtml += `<tr><td colspan="5" class="warning" style="text-align:center; padding:12px;">No historical manual bans recorded in ledger.</td></tr>`;
        } else {
            bansHistory.forEach(b => {
                const dateStr = b.timestamp ? new Date(b.timestamp).toLocaleString() : 'N/A';
                bansHtml += `<tr>
                    <td class="danger font-bold">${escapeHtmlForReport(b.ip)}</td>
                    <td>${escapeHtmlForReport(b.countryName || 'Unknown')} (${escapeHtmlForReport(b.countryCode || 'XX')})</td>
                    <td>${escapeHtmlForReport(b.engine || 'Firewall')}</td>
                    <td>Score ${b.score || 3}/5 - ${escapeHtmlForReport(b.severity || 'Threat Block')}</td>
                    <td style="color:#94a3b8;">${escapeHtmlForReport(dateStr)}</td>
                </tr>`;
            });
        }
        bansHtml += `</table>`;
        htmlReport += `<h2>4. Historical Banned IPs & Origin Telemetry</h2><div class="section">${bansHtml}</div>`;

        if (domains && domains.length > 0) {
            socket.emit('security-status', 'Web & SSL Domain Audits');
            socket.emit('security-data', `Auditing Target Domains...\r\n`);
            htmlReport += `<h2>5. Web & SSL Domain Audits</h2>`;
            for (const d of domains) {
                if (!d.trim()) continue;
                const cleanUrl = d.replace(/[^a-zA-Z0-9\.\:\/\-]/g, '');
                const curlOutRaw = (await execPromise(`curl -s -I -L -k https://${cleanUrl}`)).replace(/\r/g, '');
                const sslOut = await execPromise(`echo | openssl s_client -servername ${cleanUrl} -connect ${cleanUrl}:443 2>/dev/null | openssl x509 -noout -issuer -subject -dates`);
                
                const lines = curlOutRaw.toLowerCase().split('\n');
                const foundHeaders = new Set();
                let matrixHtml = `<table><tr><th>Detected Header</th><th>What It Does</th><th>Recommendation</th></tr>`;
                lines.forEach(line => {
                    const match = line.match(/^([^:]+):\s*(.*)$/);
                    if (match && HEADER_DICT[match[1].trim()]) {
                        const h = match[1].trim(); foundHeaders.add(h);
                        matrixHtml += `<tr><td class="success">${h}</td><td>${HEADER_DICT[h].desc}</td><td>${HEADER_DICT[h].rec}</td></tr>`;
                    }
                }); matrixHtml += `</table>`;
                
                let missingHtml = `<ul>`;
                Object.keys(HEADER_DICT).forEach(h => { if (!foundHeaders.has(h)) missingHtml += `<li class="danger"><strong>${h}</strong>: ${HEADER_DICT[h].rec}</li>`; });
                missingHtml += `</ul>`;

                htmlReport += `<div class="section"><h3>Target: https://${escapeHtmlForReport(cleanUrl)}</h3><h4>SSL Certificate Data</h4><pre>${escapeHtmlForReport(sslOut)}</pre><h4>Raw cURL Headers</h4><pre>${escapeHtmlForReport(curlOutRaw)}</pre><h4>Security Policy Matrix</h4>${matrixHtml}<h4>Missing Critical Policies</h4>${missingHtml}</div>`;
            }
        }
        htmlReport += `
    


</body></html>`;
        socket.emit('security-data', `\x1b[32m✔ Deep Scan Complete! Preparing HTML Report...\x1b[0m\r\n`);
        socket.emit('deep-scan-complete', htmlReport);
    });

    socket.on('docker-action', ({ action, container }) => {
        if (!sshClient || !/^[a-zA-Z0-9_.-]+$/.test(container)) return;
        let cmd = action === 'start' ? `docker start ${container}` : action === 'stop' ? `docker stop ${container}` : action === 'restart' ? `docker restart ${container}` : action === 'remove' ? `docker rm -f ${container} && (crontab -l 2>/dev/null | grep -vF "# BASTIONCC_RESTART:${container}" | crontab - 2>/dev/null || true)` : '';
        if (cmd) sshClient.exec(cmd, (err, stream) => { if (stream) stream.on('data', d => socket.emit('terminal-data', `\r\n[Docker] ${d.toString()}`)); });
    });

    socket.on('docker-logs', ({ container }) => {
        if (!sshClient || !/^[a-zA-Z0-9_.-]+$/.test(container)) return;
        sshClient.exec(`docker logs --tail 200 ${container}`, (err, stream) => {
            if (err) return; stream.on('data', d => socket.emit('modal-data', d.toString('utf-8'))); stream.stderr.on('data', d => socket.emit('modal-data', d.toString('utf-8')));
        });
    });

    socket.on('docker-scan', ({ image }) => {
        if (!sshClient || !/^[a-zA-Z0-9_:./-]+$/.test(image)) return;
        socket.emit('docker-scan-status', { status: 'scanning', image });
        socket.emit('modal-data', `\x1b[36mInitiating Grype scan for ${image}...\x1b[0m\n`);
        sshClient.exec(`grype -v ${_shQuote(image)}`, (err, stream) => {
            if (err) {
                socket.emit('modal-data', '\x1b[31mError running grype. Is it installed in /usr/local/bin?\x1b[0m\n');
                socket.emit('docker-scan-status', { status: 'error', image });
                return;
            }
            stream.on('data', d => socket.emit('modal-data', d.toString('utf-8')));
            stream.stderr.on('data', d => socket.emit('modal-data', d.toString('utf-8')));
            stream.on('close', (code) => {
                if (code === 0) {
                    socket.emit('modal-data', `\n\x1b[1;32m✔ Grype vulnerability scan complete for ${image}.\x1b[0m\n`);
                    socket.emit('docker-scan-status', { status: 'completed', image, exitCode: 0 });
                } else {
                    socket.emit('modal-data', `\n\x1b[1;31m✖ Grype scan exited with status ${code ?? 'unknown'}.\x1b[0m\n`);
                    socket.emit('docker-scan-status', { status: 'error', image, exitCode: code });
                }
            });
        });
    });

    // --- INSERT NEW CODE BELOW ---
    function _closeContainerShellStream() {
        if (containerShellStream) {
            try { containerShellStream.write('\x04'); } catch (_) {}
            try { containerShellStream.end(); } catch (_) {}
            try { containerShellStream.close(); } catch (_) {}
            containerShellStream = null;
        }
    }

    socket.on('container-shell-start', ({ container, shell, cols, rows }) => {
        _closeContainerShellStream();
        if (!sshClient) {
            return socket.emit('container-shell-data', '\r\n\x1b[31mError: No active host SSH connection.\x1b[0m\r\n');
        }
        const cleanContainer = String(container || '').replace(/^\//, '').trim();
        if (!/^[a-zA-Z0-9_.-]+$/.test(cleanContainer)) {
            return socket.emit('container-shell-data', '\r\n\x1b[31mError: Invalid container identifier.\x1b[0m\r\n');
        }
        const safeShells = ['/bin/bash', '/usr/bin/bash', '/bin/ash', '/usr/bin/ash', '/bin/sh'];
        const targetShell = safeShells.includes(shell) ? shell : '/bin/sh';
        const ptyCols = Math.max(20, Math.min(500, parseInt(cols, 10) || 100));
        const ptyRows = Math.max(5, Math.min(200, parseInt(rows, 10) || 30));

        const cmd = `docker exec -it ${_shQuote(cleanContainer)} ${_shQuote(targetShell)}`;
        sshClient.exec(cmd, { pty: { term: 'xterm-256color', cols: ptyCols, rows: ptyRows } }, (err, stream) => {
            if (err) {
                socket.emit('container-shell-data', `\r\n\x1b[31mFailed to attach container PTY: ${err.message}\x1b[0m\r\n`);
                socket.emit('container-shell-closed');
                return;
            }
            containerShellStream = stream;
            socket.emit('container-shell-ready', { container: cleanContainer, shell: targetShell });

            stream.on('data', d => socket.emit('container-shell-data', d.toString('utf-8')));
            stream.stderr.on('data', d => socket.emit('container-shell-data', d.toString('utf-8')));
            stream.on('close', () => {
                if (containerShellStream === stream) containerShellStream = null;
                socket.emit('container-shell-closed');
            });
        });
    });

    socket.on('container-shell-input', (data) => {
        if (containerShellStream) {
            try { containerShellStream.write(data); } catch (_) {}
        }
    });

    socket.on('container-shell-resize', ({ cols, rows }) => {
        if (containerShellStream && cols && rows) {
            try { containerShellStream.setWindow(rows, cols, 0, 0); } catch (_) {}
        }
    });

    socket.on('container-shell-close', () => {
        _closeContainerShellStream();
    });

    socket.on('connect-ssh', (config) => {
        const epoch = ++sessionEpoch;
        _closeContainerShellStream();
        if (statsInterval) { clearInterval(statsInterval); statsInterval = null; }
        if (dockerInterval) { clearInterval(dockerInterval); dockerInterval = null; }
        activeUploads.clear();
        activeShellStream = null;
        sftpSession = null;
        activeSftpSessions.delete(socket.id);

        const prevClient = sshClient;
        const client = new Client();
        sshClient = client;
        prevCpuTicks = null;
        if (prevClient) {
            try { prevClient.end(); } catch (_) {}
        }
        
        try {
            const pin = activePins.get(socket.id);
            const decryptedPassphrase = config.encryptedPassphrase ? decryptPassphrase(config.encryptedPassphrase, pin) : '';
            
            let connectOpts = { host: config.host, port: parseInt(config.port) || 22, username: config.username, tryKeyboard: true };
            if (config.authMethod === 'password') connectOpts.password = decryptedPassphrase;
            else {
                const privateKeyStr = resolvePrivateKey(config, pin);
                if (!privateKeyStr) return socket.emit('terminal-data', '\r\n\x1b[31mConfig Error: SSH private key not found or decryption failed.\x1b[0m\r\n');
                connectOpts.privateKey = privateKeyStr;
                if (decryptedPassphrase) connectOpts.passphrase = decryptedPassphrase;
            }

            let localStatsInterval = null;
            let localDockerInterval = null;

            client.on('ready', () => {
                if (epoch !== sessionEpoch || sshClient !== client) {
                    try { client.end(); } catch (_) {}
                    return;
                }
                socket.emit('ssh-status', { id: config.id, status: 'Connected', epoch: config.epoch || epoch });
                client._host = config.host;

                client.shell({ term: 'xterm-256color', cols: config.cols || 80, rows: config.rows || 24 }, (err, stream) => {
                    if (epoch !== sessionEpoch || sshClient !== client) {
                        if (stream) { try { stream.end(); } catch (_) {} }
                        return;
                    }
                    if (err) return socket.emit('terminal-data', '\r\nShell error.\r\n');
                    activeShellStream = stream;
                    stream.on('data', d => {
                        if (epoch === sessionEpoch) socket.emit('terminal-data', d.toString('utf-8'));
                    });
                    stream.on('close', () => {
                        if (activeShellStream === stream) activeShellStream = null;
                    });
                });

                // Server-side instantaneous poll - raw /proc/stat read & free -m
                const statsCmd = `head -n 1 /proc/stat 2>/dev/null; echo "---MEM---"; free -m 2>/dev/null`;

                localStatsInterval = setInterval(() => {
                    if (epoch !== sessionEpoch || sshClient !== client) {
                        clearInterval(localStatsInterval);
                        return;
                    }
                    client.exec(statsCmd, (err, stream) => {
                        if (err || epoch !== sessionEpoch) return;
                        let raw = '';
                        stream.on('data', chunk => raw += chunk.toString());
                        stream.on('close', () => {
                            if (epoch !== sessionEpoch) return;
                            try {
                                const parts = raw.trim().split('---MEM---');
                                const cpuLine = (parts[0] || '').trim();
                                const memOutput = (parts[1] || '').trim();
                                let cpuLoadStr = '--%';

                                if (cpuLine.startsWith('cpu')) {
                                    const tokens = cpuLine.replace(/^cpu\s+/, '').trim().split(/\s+/).map(Number);
                                    if (tokens.length >= 4) {
                                        const idle = (tokens[3] || 0) + (tokens[4] || 0);
                                        const total = tokens.reduce((acc, v) => acc + (isNaN(v) ? 0 : v), 0);

                                        if (prevCpuTicks) {
                                            const deltaIdle = idle - prevCpuTicks.idle;
                                            const deltaTotal = total - prevCpuTicks.total;
                                            if (deltaTotal > 0) {
                                                const pct = Math.max(0, Math.min(100, ((deltaTotal - deltaIdle) / deltaTotal) * 100));
                                                cpuLoadStr = pct.toFixed(1) + '%';
                                            }
                                        }
                                        prevCpuTicks = { idle, total };
                                    }
                                }

                                let ramStatsStr = '';
                                const memMatch = memOutput.match(/Mem:\s+(\d+)\s+(\d+)\s+(\d+)(?:\s+\d+\s+\d+\s+(\d+))?/);
                                if (memMatch) {
                                    const totalMB = parseInt(memMatch[1]) || 0;
                                    const usedMB = parseInt(memMatch[2]) || 0;
                                    const freeMB = parseInt(memMatch[3]) || 0;
                                    const cacheMB = parseInt(memMatch[4]) || 0;
                                    ramStatsStr = `used=${usedMB}&total=${totalMB}&free=${freeMB}&cache=${cacheMB}`;
                                }

                                socket.emit('server-stats', { cpu: cpuLoadStr, ram: ramStatsStr });
                            } catch(e) {}
                        });
                    });
                }, 5000);
                statsInterval = localStatsInterval;

                if (config.dockerEnabled !== false) {
                    localDockerInterval = setInterval(() => {
                        if (epoch !== sessionEpoch || sshClient !== client) {
                            clearInterval(localDockerInterval);
                            return;
                        }
                        client.exec(`echo "{\\"ps\\": [$(docker ps -a --format '{{json .}}' | paste -sd, - || echo "")], \\"stats\\": [$(docker stats --no-stream --format '{{json .}}' | paste -sd, - || echo "")]}"`, (err, stream) => {
                            if (err || epoch !== sessionEpoch) return;
                            let dData = '';
                            stream.on('data', chunk => dData += chunk.toString());
                            stream.on('close', () => {
                                if (epoch !== sessionEpoch) return;
                                try { socket.emit('docker-data', JSON.parse(dData)); } catch(e){}
                            });
                        });
                    }, 5000);
                    dockerInterval = localDockerInterval;
                }

                function _sftpModeToOctal(mode) {
                    const m = (Number(mode) || 0) & 0o7777;
                    return '0' + (m & 0o777).toString(8).padStart(3, '0');
                }

                function _sftpModeToRwx(mode) {
                    const m = Number(mode) || 0;
                    const chars = [
                        (m & 0o400) ? 'r' : '-',
                        (m & 0o200) ? 'w' : '-',
                        (m & 0o100) ? ((m & 0o4000) ? 's' : 'x') : ((m & 0o4000) ? 'S' : '-'),
                        (m & 0o040) ? 'r' : '-',
                        (m & 0o020) ? 'w' : '-',
                        (m & 0o010) ? ((m & 0o2000) ? 's' : 'x') : ((m & 0o2000) ? 'S' : '-'),
                        (m & 0o004) ? 'r' : '-',
                        (m & 0o002) ? 'w' : '-',
                        (m & 0o001) ? ((m & 0o1000) ? 't' : 'x') : ((m & 0o1000) ? 'T' : '-')
                    ];
                    return chars.join('');
                }

                function _normalizeSftpPath(rawPath) {
                    if (typeof rawPath !== 'string' || rawPath.includes('\0')) return null;
                    const trimmed = rawPath.trim();
                    if (!trimmed.startsWith('/')) return null;
                    return path.posix.normalize(trimmed);
                }

                const _PROTECTED_SFTP_ROOTS = new Set([
                    '/', '/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/lib64',
                    '/media', '/mnt', '/opt', '/proc', '/root', '/run', '/sbin',
                    '/srv', '/sys', '/tmp', '/usr', '/var'
                ]);

                function _isProtectedSftpTarget(normPath) {
                    if (!normPath || _PROTECTED_SFTP_ROOTS.has(normPath)) return true;
                    return normPath.split('/').filter(Boolean).length < 2;
                }

                client.sftp((err, sftp) => {
                    if (err || epoch !== sessionEpoch || sshClient !== client) return;
                    sftpSession = sftp;
                    activeSftpSessions.set(socket.id, { sftp, sshClient: client, epoch });
                    const sftpEvents = [
                        'sftp-list', 'sftp-download', 'sftp-upload-start', 'sftp-upload-chunk', 'sftp-upload-end',
                        'sftp-read-file', 'sftp-write-file', 'sftp-chmod', 'sftp-preflight-delete', 'sftp-delete'
                    ];
                    sftpEvents.forEach(evt => socket.removeAllListeners(evt));

                    socket.on('sftp-list', (payload) => {
                        if (epoch !== sessionEpoch) return;
                        const rawPath = (typeof payload === 'object' && payload !== null) ? payload.path : payload;
                        const pane = (typeof payload === 'object' && payload !== null && payload.pane) ? payload.pane : 'left';
                        const serverId = (typeof payload === 'object' && payload !== null && payload.serverId) ? payload.serverId : config.id;
                        const targetPath = _normalizeSftpPath(rawPath) || '/root';

                        sftp.readdir(targetPath, (err, list) => {
                            if (epoch !== sessionEpoch) return;
                            if (err) {
                                return socket.emit('sftp-list-data', { path: targetPath, pane, serverId, items: [], error: err.message });
                            }
                            const cleanList = list
                                .filter(i => i.filename !== '.' && i.filename !== '..')
                                .map(i => {
                                    const mode = (i.attrs && typeof i.attrs.mode === 'number') ? i.attrs.mode : 0;
                                    return {
                                        name: i.filename,
                                        isDir: !!(i.attrs && i.attrs.isDirectory()),
                                        size: (i.attrs && i.attrs.size) || 0,
                                        mode,
                                        octal: _sftpModeToOctal(mode),
                                        rwx: _sftpModeToRwx(mode),
                                        uid: (i.attrs && typeof i.attrs.uid === 'number') ? i.attrs.uid : 0,
                                        gid: (i.attrs && typeof i.attrs.gid === 'number') ? i.attrs.gid : 0,
                                        mtime: (i.attrs && typeof i.attrs.mtime === 'number') ? i.attrs.mtime : 0
                                    };
                                })
                                .sort((a, b) => a.isDir === b.isDir ? a.name.localeCompare(b.name) : (a.isDir ? -1 : 1));
                            socket.emit('sftp-list-data', { path: targetPath, pane, serverId, items: cleanList });
                        });
                    });

                    socket.on('sftp-read-file', ({ filePath, pane = 'left' }) => {
                        if (epoch !== sessionEpoch) return;
                        const normPath = _normalizeSftpPath(filePath);
                        if (!normPath) return socket.emit('sftp-read-file-result', { error: 'Invalid file path.' });

                        sftp.stat(normPath, (statErr, stats) => {
                            if (epoch !== sessionEpoch) return;
                            if (statErr) return socket.emit('sftp-read-file-result', { error: statErr.message });
                            if (stats.isDirectory()) return socket.emit('sftp-read-file-result', { error: 'Cannot open a directory in the text editor.' });
                            if (stats.size > 2 * 1024 * 1024) {
                                return socket.emit('sftp-read-file-result', { error: 'File exceeds 2 MB in-browser editor limit. Use Download instead.' });
                            }

                            const chunks = [];
                            const rs = sftp.createReadStream(normPath);
                            rs.on('data', chunk => chunks.push(Buffer.from(chunk)));
                            rs.on('error', readErr => {
                                if (epoch === sessionEpoch) socket.emit('sftp-read-file-result', { error: readErr.message });
                            });
                            rs.on('end', () => {
                                if (epoch !== sessionEpoch) return;
                                const buf = Buffer.concat(chunks);
                                if (buf.includes(0)) {
                                    return socket.emit('sftp-read-file-result', { error: 'Binary file detected. Use Download instead.' });
                                }
                                socket.emit('sftp-read-file-result', {
                                    success: true,
                                    pane,
                                    filePath: normPath,
                                    content: buf.toString('utf8'),
                                    mode: stats.mode,
                                    octal: _sftpModeToOctal(stats.mode),
                                    size: stats.size
                                });
                            });
                        });
                    });

                    socket.on('sftp-write-file', ({ filePath, content, originalMode, pane = 'left' }) => {
                        if (epoch !== sessionEpoch) return;
                        const normPath = _normalizeSftpPath(filePath);
                        if (!normPath || typeof content !== 'string') {
                            return socket.emit('sftp-write-file-result', { error: 'Invalid file path or content payload.' });
                        }

                        const ws = sftp.createWriteStream(normPath, { flags: 'w' });
                        ws.on('error', writeErr => {
                            if (epoch === sessionEpoch) socket.emit('sftp-write-file-result', { error: writeErr.message });
                        });
                        ws.on('close', () => {
                            if (epoch !== sessionEpoch) return;
                            const permBits = (typeof originalMode === 'number') ? (originalMode & 0o7777) : 0;
                            if (permBits > 0) {
                                sftp.chmod(normPath, permBits, () => {
                                    if (epoch === sessionEpoch) socket.emit('sftp-write-file-result', { success: true, pane, filePath: normPath });
                                });
                            } else {
                                socket.emit('sftp-write-file-result', { success: true, pane, filePath: normPath });
                            }
                        });
                        ws.end(Buffer.from(content, 'utf8'));
                    });

                    socket.on('sftp-chmod', ({ paths, modeOctal, recursive = false, pane = 'left' }) => {
                        if (epoch !== sessionEpoch) return;
                        if (!Array.isArray(paths) || paths.length === 0) {
                            return socket.emit('sftp-chmod-result', { error: 'No target paths selected.' });
                        }
                        const cleanOctal = String(modeOctal || '').trim();
                        if (!/^0?[0-7]{3,4}$/.test(cleanOctal)) {
                            return socket.emit('sftp-chmod-result', { error: 'Invalid octal permission mask.' });
                        }
                        const modeInt = parseInt(cleanOctal, 8);
                        const safePaths = paths.map(_normalizeSftpPath).filter(p => p && p !== '/');
                        if (safePaths.length === 0) {
                            return socket.emit('sftp-chmod-result', { error: 'Invalid or protected target path.' });
                        }

                        if (recursive) {
                            const octalArg = '0' + (modeInt & 0o7777).toString(8).padStart(3, '0');
                            const quotedArgs = safePaths.map(_shQuote).join(' ');
                            const cmd = `chmod -R ${octalArg} -- ${quotedArgs} < /dev/null && echo "___BCC_CHMOD_OK___"`;
                            client.exec(cmd, (execErr, stream) => {
                                if (epoch !== sessionEpoch) return;
                                if (execErr) return socket.emit('sftp-chmod-result', { error: execErr.message });
                                let out = '';
                                let errOut = '';
                                stream.on('data', d => { out += d.toString('utf8'); });
                                stream.stderr.on('data', d => { errOut += d.toString('utf8'); });
                                stream.on('close', (code) => {
                                    if (epoch !== sessionEpoch) return;
                                    if (code !== 0 || !out.includes('___BCC_CHMOD_OK___')) {
                                        return socket.emit('sftp-chmod-result', { error: errOut.trim() || `chmod exited with code ${code}` });
                                    }
                                    socket.emit('sftp-chmod-result', { success: true, pane, count: safePaths.length });
                                });
                            });
                        } else {
                            let idx = 0;
                            const next = () => {
                                if (epoch !== sessionEpoch) return;
                                if (idx >= safePaths.length) {
                                    return socket.emit('sftp-chmod-result', { success: true, pane, count: safePaths.length });
                                }
                                const target = safePaths[idx++];
                                sftp.chmod(target, modeInt, (chErr) => {
                                    if (epoch !== sessionEpoch) return;
                                    if (chErr) return socket.emit('sftp-chmod-result', { error: `${target}: ${chErr.message}` });
                                    next();
                                });
                            };
                            next();
                        }
                    });

                    socket.on('sftp-preflight-delete', ({ paths, pane = 'left' }) => {
                        if (epoch !== sessionEpoch) return;
                        if (!Array.isArray(paths) || paths.length === 0) {
                            return socket.emit('sftp-preflight-delete-result', { nestedCount: 0, pane });
                        }
                        const safePaths = paths.map(_normalizeSftpPath).filter(p => p && !_isProtectedSftpTarget(p));
                        if (safePaths.length === 0) {
                            return socket.emit('sftp-preflight-delete-result', { nestedCount: 0, pane });
                        }
                        const quotedArgs = safePaths.map(_shQuote).join(' ');
                        const cmd = `find ${quotedArgs} -mindepth 1 2>/dev/null | wc -l`;
                        client.exec(cmd, (execErr, stream) => {
                            if (epoch !== sessionEpoch) return;
                            if (execErr) return socket.emit('sftp-preflight-delete-result', { nestedCount: 0, pane });
                            let out = '';
                            stream.on('data', d => { out += d.toString('utf8'); });
                            stream.stderr.on('data', () => {});
                            stream.on('close', () => {
                                if (epoch !== sessionEpoch) return;
                                const nestedCount = parseInt(out.trim(), 10) || 0;
                                socket.emit('sftp-preflight-delete-result', { nestedCount, pane });
                            });
                        });
                    });

                    socket.on('sftp-delete', ({ paths, pane = 'left' }) => {
                        if (epoch !== sessionEpoch) return;
                        if (!Array.isArray(paths) || paths.length === 0) {
                            return socket.emit('sftp-delete-result', { error: 'No files or folders selected for deletion.' });
                        }

                        const normalized = paths.map(_normalizeSftpPath);
                        if (normalized.some(p => !p || _isProtectedSftpTarget(p))) {
                            return socket.emit('sftp-delete-result', { error: 'Blocked: Protected system root directory cannot be deleted.' });
                        }

                        const uniquePaths = Array.from(new Set(normalized));
                        const quotedArgs = uniquePaths.map(_shQuote).join(' ');
                        const cmd = `rm -rf -- ${quotedArgs} < /dev/null && echo "___BCC_SFTP_DEL_OK___"`;

                        client.exec(cmd, (execErr, stream) => {
                            if (epoch !== sessionEpoch) return;
                            if (execErr) return socket.emit('sftp-delete-result', { error: execErr.message });
                            let out = '';
                            let errOut = '';
                            stream.on('data', d => { out += d.toString('utf8'); });
                            stream.stderr.on('data', d => { errOut += d.toString('utf8'); });
                            stream.on('close', (code) => {
                                if (epoch !== sessionEpoch) return;
                                if (code !== 0 || !out.includes('___BCC_SFTP_DEL_OK___')) {
                                    return socket.emit('sftp-delete-result', { error: errOut.trim() || `Delete failed (exit code ${code})` });
                                }
                                socket.emit('sftp-delete-result', { success: true, deletedCount: uniquePaths.length, pane });
                            });
                        });
                    });

                    socket.on('sftp-download', (filePath) => {
                        if (epoch !== sessionEpoch) return;
                        const normPath = _normalizeSftpPath(filePath);
                        if (!normPath) return;
                        const readStream = sftp.createReadStream(normPath);
                        readStream.on('data', chunk => {
                            if (epoch === sessionEpoch) socket.emit('sftp-download-chunk', { filePath: normPath, chunk });
                        });
                        readStream.on('end', () => {
                            if (epoch === sessionEpoch) socket.emit('sftp-download-complete', normPath);
                        });
                    });
                    socket.on('sftp-upload-start', ({ remotePath }) => {
                        if (epoch !== sessionEpoch) return;
                        const normPath = _normalizeSftpPath(remotePath);
                        if (!normPath) return;
                        const writeStream = sftp.createWriteStream(normPath); activeUploads.set(normPath, writeStream);
                        writeStream.on('close', () => {
                            activeUploads.delete(normPath);
                            if (epoch === sessionEpoch) socket.emit('sftp-upload-complete', normPath);
                        });
                    });
                    socket.on('sftp-upload-chunk', ({ remotePath, chunk }) => {
                        if (epoch !== sessionEpoch) return;
                        const normPath = _normalizeSftpPath(remotePath);
                        if (normPath && activeUploads.has(normPath)) activeUploads.get(normPath).write(Buffer.from(chunk));
                    });
                    socket.on('sftp-upload-end', ({ remotePath }) => {
                        if (epoch !== sessionEpoch) return;
                        const normPath = _normalizeSftpPath(remotePath);
                        if (normPath && activeUploads.has(normPath)) activeUploads.get(normPath).end();
                    });
                });
            }).on('keyboard-interactive', (name, instructions, instructionsLang, prompts, finish) => {
                if (epoch !== sessionEpoch) return;
                socket.emit('ssh-keyboard-interactive', { id: config.id, name, instructions, prompts });
                socket.once(`ssh-keyboard-interactive-response-${config.id}`, answers => finish(answers));
            }).on('error', (err) => {
                if (epoch === sessionEpoch) {
                    socket.emit('terminal-data', '\r\n\x1b[31mConnection Error: ' + err.message + '\x1b[0m\r\n');
                }
            }).on('end', () => {
                if (localStatsInterval) clearInterval(localStatsInterval);
                if (localDockerInterval) clearInterval(localDockerInterval);
                if (epoch === sessionEpoch) {
                    statsInterval = null;
                    dockerInterval = null;
                    socket.emit('ssh-disconnected', { id: config.id });
                }
            }).on('close', () => {
                if (localStatsInterval) clearInterval(localStatsInterval);
                if (localDockerInterval) clearInterval(localDockerInterval);
                if (epoch === sessionEpoch) {
                    statsInterval = null;
                    dockerInterval = null;
                }
            }).connect(connectOpts);
        } catch (e) {
            if (epoch === sessionEpoch) {
                socket.emit('terminal-data', '\r\n\x1b[31mConfig Error: ' + e.message + '\x1b[0m\r\n');
            }
        }
    });

    socket.on('disconnect', () => {
        sessionEpoch++;
        _closeContainerShellStream();
        if (statsInterval) { clearInterval(statsInterval); statsInterval = null; }
        if (dockerInterval) { clearInterval(dockerInterval); dockerInterval = null; }
        if (sshClient) { try { sshClient.end(); } catch (_) {} sshClient = null; }
        activeUploads.clear();
        activeSftpSessions.delete(socket.id);
        activePins.delete(socket.id);
    });
});

const sftpDownloadLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false
});

function _sftpStatAsync(sftp, targetPath) {
    return new Promise((resolve, reject) => {
        sftp.stat(targetPath, (err, stats) => (err ? reject(err) : resolve(stats)));
    });
}

function _sftpReaddirAsync(sftp, dirPath) {
    return new Promise((resolve, reject) => {
        sftp.readdir(dirPath, (err, list) => (err ? reject(err) : resolve(list || [])));
    });
}

function _encodeContentDisposition(filename) {
    const fallback = String(filename || 'download').replace(/["\\\r\n]/g, '_');
    const encoded = encodeURIComponent(String(filename || 'download')).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function _toDosDateTime(mtimeSec) {
    const d = mtimeSec ? new Date(mtimeSec * 1000) : new Date();
    const year = Math.max(1980, d.getUTCFullYear());
    const dosTime = ((d.getUTCHours() & 0x1f) << 11) | ((d.getUTCMinutes() & 0x3f) << 5) | ((Math.floor(d.getUTCSeconds() / 2)) & 0x1f);
    const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getUTCMonth() + 1) & 0x0f) << 5) | (d.getUTCDate() & 0x1f);
    return { dosTime, dosDate };
}

async function _writeStreamChunk(res, buf) {
    if (res.destroyed || res.writableEnded) return false;
    if (!res.write(buf)) {
        await new Promise((resolve) => {
            const onDone = () => {
                res.off('drain', onDone);
                res.off('close', onDone);
                res.off('error', onDone);
                resolve();
            };
            res.on('drain', onDone);
            res.on('close', onDone);
            res.on('error', onDone);
        });
    }
    return !res.destroyed && !res.writableEnded;
}

async function _collectZipEntries(sftp, rootItems, maxFiles = 2500, maxDepth = 12) {
    const entries = [];
    const walk = async (remotePath, zipRelPath, depth) => {
        if (entries.length >= maxFiles || depth > maxDepth) return;
        const stats = await _sftpStatAsync(sftp, remotePath);
        if (stats.isDirectory()) {
            const children = await _sftpReaddirAsync(sftp, remotePath);
            const validChildren = children.filter(c => c.filename !== '.' && c.filename !== '..');
            if (validChildren.length === 0) {
                entries.push({ isDir: true, remotePath, zipName: zipRelPath.replace(/\/?$/, '/'), mtime: stats.mtime || 0 });
                return;
            }
            for (const child of validChildren) {
                if (entries.length >= maxFiles) break;
                const childRemote = remotePath === '/' ? `/${child.filename}` : `${remotePath}/${child.filename}`;
                const childZip = `${zipRelPath}/${child.filename}`;
                await walk(childRemote, childZip, depth + 1);
            }
        } else if (stats.isFile()) {
            entries.push({ isDir: false, remotePath, zipName: zipRelPath, mtime: stats.mtime || 0 });
        }
    };

    for (const item of rootItems) {
        const baseName = path.posix.basename(item.path) || 'root';
        await walk(item.path, baseName, 0);
    }
    return entries;
}

async function _streamZipToResponse(sftp, entries, res, abortSignal) {
    const centralRecords = [];
    let offset = 0;

    for (const entry of entries) {
        if (abortSignal.aborted || res.destroyed) return;
        const nameBuf = Buffer.from(entry.zipName, 'utf8');
        const { dosTime, dosDate } = _toDosDateTime(entry.mtime);

        if (entry.isDir) {
            const localHeader = Buffer.alloc(30);
            localHeader.writeUInt32LE(0x04034b50, 0);
            localHeader.writeUInt16LE(20, 4);
            localHeader.writeUInt16LE(0x0800, 6);
            localHeader.writeUInt16LE(0, 8);
            localHeader.writeUInt16LE(dosTime, 10);
            localHeader.writeUInt16LE(dosDate, 12);
            localHeader.writeUInt32LE(0, 14);
            localHeader.writeUInt32LE(0, 18);
            localHeader.writeUInt32LE(0, 22);
            localHeader.writeUInt16LE(nameBuf.length, 26);
            localHeader.writeUInt16LE(0, 28);

            const localHeaderOffset = offset;
            if (!(await _writeStreamChunk(res, Buffer.concat([localHeader, nameBuf])))) return;
            offset += 30 + nameBuf.length;

            centralRecords.push({
                nameBuf, dosTime, dosDate, flags: 0x0800, method: 0,
                crc: 0, compressedSize: 0, uncompressedSize: 0, localHeaderOffset, externalAttr: 0x10
            });
            continue;
        }

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0x0808, 6); // UTF-8 + Data Descriptor
        localHeader.writeUInt16LE(8, 8);      // Deflate
        localHeader.writeUInt16LE(dosTime, 10);
        localHeader.writeUInt16LE(dosDate, 12);
        localHeader.writeUInt32LE(0, 14);
        localHeader.writeUInt32LE(0, 18);
        localHeader.writeUInt32LE(0, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);

        const localHeaderOffset = offset;
        if (!(await _writeStreamChunk(res, Buffer.concat([localHeader, nameBuf])))) return;
        offset += 30 + nameBuf.length;

        let crc = 0;
        let uncompressedSize = 0;
        let compressedSize = 0;

        await new Promise((resolve, reject) => {
            const rs = sftp.createReadStream(entry.remotePath);
            const deflate = zlib.createDeflateRaw({ level: 6 });
            abortSignal.activeStreams.add(rs);
            abortSignal.activeStreams.add(deflate);

            const cleanup = () => {
                abortSignal.activeStreams.delete(rs);
                abortSignal.activeStreams.delete(deflate);
            };

            rs.on('data', (chunk) => {
                crc = zlib.crc32(chunk, crc);
                uncompressedSize += chunk.length;
            });

            deflate.on('data', (compChunk) => {
                compressedSize += compChunk.length;
                offset += compChunk.length;
                if (!res.destroyed && !res.writableEnded) {
                    if (!res.write(compChunk)) {
                        deflate.pause();
                        res.once('drain', () => {
                            if (!deflate.destroyed) deflate.resume();
                        });
                    }
                }
            });

            rs.on('error', (err) => { cleanup(); deflate.destroy(); reject(err); });
            deflate.on('error', (err) => { cleanup(); rs.destroy(); reject(err); });
            deflate.on('end', () => { cleanup(); resolve(); });

            rs.pipe(deflate);
        });

        if (abortSignal.aborted || res.destroyed) return;

        const descriptor = Buffer.alloc(16);
        descriptor.writeUInt32LE(0x08074b50, 0);
        descriptor.writeUInt32LE(crc >>> 0, 4);
        descriptor.writeUInt32LE(compressedSize >>> 0, 8);
        descriptor.writeUInt32LE(uncompressedSize >>> 0, 12);

        if (!(await _writeStreamChunk(res, descriptor))) return;
        offset += 16;

        centralRecords.push({
            nameBuf, dosTime, dosDate, flags: 0x0808, method: 8,
            crc: crc >>> 0, compressedSize: compressedSize >>> 0, uncompressedSize: uncompressedSize >>> 0,
            localHeaderOffset, externalAttr: 0
        });
    }

    const centralDirOffset = offset;
    let centralDirSize = 0;

    for (const rec of centralRecords) {
        const cdHeader = Buffer.alloc(46);
        cdHeader.writeUInt32LE(0x02014b50, 0);
        cdHeader.writeUInt16LE(20, 4);
        cdHeader.writeUInt16LE(20, 6);
        cdHeader.writeUInt16LE(rec.flags, 8);
        cdHeader.writeUInt16LE(rec.method, 10);
        cdHeader.writeUInt16LE(rec.dosTime, 12);
        cdHeader.writeUInt16LE(rec.dosDate, 14);
        cdHeader.writeUInt32LE(rec.crc, 16);
        cdHeader.writeUInt32LE(rec.compressedSize, 20);
        cdHeader.writeUInt32LE(rec.uncompressedSize, 24);
        cdHeader.writeUInt16LE(rec.nameBuf.length, 28);
        cdHeader.writeUInt16LE(0, 30);
        cdHeader.writeUInt16LE(0, 32);
        cdHeader.writeUInt16LE(0, 34);
        cdHeader.writeUInt16LE(0, 36);
        cdHeader.writeUInt32LE(rec.externalAttr, 38);
        cdHeader.writeUInt32LE(rec.localHeaderOffset, 42);

        if (!(await _writeStreamChunk(res, Buffer.concat([cdHeader, rec.nameBuf])))) return;
        centralDirSize += 46 + rec.nameBuf.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(centralRecords.length, 8);
    eocd.writeUInt16LE(centralRecords.length, 10);
    eocd.writeUInt32LE(centralDirSize >>> 0, 12);
    eocd.writeUInt32LE(centralDirOffset >>> 0, 16);
    eocd.writeUInt16LE(0, 20);

    await _writeStreamChunk(res, eocd);
    if (!res.destroyed && !res.writableEnded) res.end();
}

app.post('/api/sftp/prepare-download', sftpDownloadLimiter, requireAuth, async (req, res) => {
    try {
        const socketId = String((req.body && req.body.socketId) || '').trim();
        const rawPaths = Array.isArray(req.body && req.body.paths) ? req.body.paths : [];
        if (!socketId || !activeSftpSessions.has(socketId)) {
            return res.status(400).json({ error: 'No active SFTP session found. Reconnect and try again.' });
        }
        if (rawPaths.length === 0 || rawPaths.length > 200) {
            return res.status(400).json({ error: 'Select between 1 and 200 items to download.' });
        }

        const session = activeSftpSessions.get(socketId);
        const normalized = [];
        for (const p of rawPaths) {
            if (typeof p !== 'string' || p.includes('\0') || !p.trim().startsWith('/')) {
                return res.status(400).json({ error: 'Invalid remote file path.' });
            }
            const norm = path.posix.normalize(p.trim());
            if (norm === '/') return res.status(400).json({ error: 'Cannot download root filesystem (/).' });
            normalized.push(norm);
        }

        const uniquePaths = Array.from(new Set(normalized));
        const items = [];
        for (const targetPath of uniquePaths) {
            const stats = await _sftpStatAsync(session.sftp, targetPath);
            items.push({
                path: targetPath,
                isDir: stats.isDirectory(),
                size: Number(stats.size) || 0
            });
        }

        const now = Date.now();
        for (const [k, v] of pendingSftpDownloads.entries()) {
            if (v.expiresAt <= now) pendingSftpDownloads.delete(k);
        }

        const ticket = crypto.randomBytes(32).toString('hex');
        const isSingleFile = items.length === 1 && !items[0].isDir;

        if (isSingleFile) {
            const fileName = path.posix.basename(items[0].path);
            pendingSftpDownloads.set(ticket, {
                mode: 'single',
                socketId,
                filePath: items[0].path,
                fileName,
                size: items[0].size,
                expiresAt: now + 60000
            });
            return res.json({ success: true, ticket, fileName, mode: 'single' });
        }

        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
        const zipName = items.length === 1
            ? `${path.posix.basename(items[0].path)}.zip`
            : `bastioncc-files-${stamp}.zip`;

        pendingSftpDownloads.set(ticket, {
            mode: 'zip',
            socketId,
            items,
            fileName: zipName,
            expiresAt: now + 60000
        });
        res.json({ success: true, ticket, fileName: zipName, mode: 'zip' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/sftp/download/:ticket', sftpDownloadLimiter, async (req, res) => {
    const ticket = String(req.params.ticket || '').trim();
    if (!/^[a-f0-9]{64}$/.test(ticket)) {
        return res.status(400).send('Invalid download ticket.');
    }

    const job = pendingSftpDownloads.get(ticket);
    pendingSftpDownloads.delete(ticket);
    if (!job || job.expiresAt <= Date.now()) {
        return res.status(404).send('Download link expired or already used.');
    }

    const session = activeSftpSessions.get(job.socketId);
    if (!session || !session.sftp) {
        return res.status(410).send('SFTP session disconnected.');
    }

    if (job.mode === 'single') {
        const rs = session.sftp.createReadStream(job.filePath);
        let headersSent = false;

        res.on('close', () => {
            if (!rs.destroyed) rs.destroy();
        });

        rs.on('error', (err) => {
            if (!headersSent) {
                res.status(500).send(`SFTP read error: ${err.message}`);
            } else if (!res.destroyed) {
                res.destroy();
            }
        });

        rs.once('readable', () => {
            if (!headersSent) {
                headersSent = true;
                res.setHeader('Content-Type', 'application/octet-stream');
                res.setHeader('Content-Disposition', _encodeContentDisposition(job.fileName));
                if (job.size > 0) res.setHeader('Content-Length', String(job.size));
                res.setHeader('Cache-Control', 'no-store');
            }
            rs.pipe(res);
        });

        if (job.size === 0) {
            headersSent = true;
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('Content-Disposition', _encodeContentDisposition(job.fileName));
            res.setHeader('Content-Length', '0');
            res.setHeader('Cache-Control', 'no-store');
            rs.destroy();
            res.end();
        }
        return;
    }

    const abortSignal = { aborted: false, activeStreams: new Set() };
    res.on('close', () => {
        abortSignal.aborted = true;
        abortSignal.activeStreams.forEach(s => { try { s.destroy(); } catch (_) {} });
        abortSignal.activeStreams.clear();
    });

    try {
        const entries = await _collectZipEntries(session.sftp, job.items);
        if (abortSignal.aborted) return;

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', _encodeContentDisposition(job.fileName));
        res.setHeader('Cache-Control', 'no-store');

        await _streamZipToResponse(session.sftp, entries, res, abortSignal);
    } catch (err) {
        if (!res.headersSent) {
            res.status(500).send(`Archive stream error: ${err.message}`);
        } else if (!res.destroyed) {
            res.destroy();
        }
    }
});

const PORT = process.env.PORT || 3000;
/* BASTIONCC_V198_BACKEND_START */
const _activeDeployments = new Map();

// Strict Allowlist Sanitizers for CodeQL Taint-Tracking Neutralization
const _SAFE_ID_REGEX = /^[a-zA-Z0-9_.-]+$/;
const _SAFE_IMG_REGEX = /^[a-zA-Z0-9_.:/@-]+$/;
const _SAFE_ENV_KEY_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const _SAFE_IPV4_REGEX = /^(\d{1,3}\.){3}\d{1,3}$/;
const _SAFE_DOCKER_USER_REGEX = /^(?:[0-9]{1,10}|[a-z_][a-z0-9_.-]{0,31})(?::(?:[0-9]{1,10}|[a-z_][a-z0-9_.-]{0,31}))?$/i;

function _isValidContainerId(id) {
  return typeof id === 'string' && _SAFE_ID_REGEX.test(id.trim());
}

function _isValidImageTag(img) {
  return typeof img === 'string' && _SAFE_IMG_REGEX.test(img.trim());
}

// POSIX Single-Quote Encapsulation (Completely disables Bash $, `, and \ evaluation)
function _shQuote(val) {
  return "'" + String(val).replace(/'/g, "'\\''") + "'";
}

function _resolveSsh() {
  if (typeof global.getActiveSSH === 'function') {
    const active = global.getActiveSSH();
    if (active) return active;
  }
  if (typeof sshClient !== 'undefined' && sshClient) return sshClient;
  return null;
}

function _runSshCmd(ssh, cmd) {
  return new Promise((resolve, reject) => {
    // codeql[js/command-line-injection] Audited: inputs validated via allowlists and encapsulated using POSIX single-quoting (_shQuote)
    ssh.exec(cmd, (err, stream) => {
      if (err) return reject(err);
      let stdout = '';
      let stderr = '';
      stream.on('data', d => { stdout += d.toString(); });
      stream.stderr.on('data', d => { stderr += d.toString(); });
      stream.on('close', code => {
        if (code !== 0) {
          const e = new Error(`Command failed (exit ${code}): ${stderr || stdout}`);
          e.code = code;
          e.stderr = stderr;
          e.stdout = stdout;
          return reject(e);
        }
        resolve(stdout.trim());
      });
    });
  });
}

async function _getContainerConfig(ssh, containerId) {
  const cleanId = String(containerId).replace(/^\//, '').trim();
  if (!_isValidContainerId(cleanId)) {
    throw new Error('Invalid container identifier format.');
  }

  const raw = await _runSshCmd(ssh, `docker inspect ${_shQuote(cleanId)}`);
  const [inspect] = JSON.parse(raw);
  if (!inspect) throw new Error('Container not found on host.');

  const ports = [];
  if (inspect.HostConfig && inspect.HostConfig.PortBindings) {
    for (const [cPortProto, bindings] of Object.entries(inspect.HostConfig.PortBindings)) {
      const [cPort, proto] = cPortProto.split('/');
      (bindings || []).forEach(b => {
        const hP = parseInt(b.HostPort, 10);
        const cP = parseInt(cPort, 10);
        if (hP > 0 && cP > 0) {
          ports.push({
            hostIp: _SAFE_IPV4_REGEX.test(b.HostIp || '') ? b.HostIp : '0.0.0.0',
            hostPort: String(hP),
            containerPort: String(cP),
            protocol: proto === 'udp' ? 'udp' : 'tcp'
          });
        }
      });
    }
  }

  const env = (inspect.Config && inspect.Config.Env ? inspect.Config.Env : []).map(e => {
    const idx = e.indexOf('=');
    return {
      key: idx !== -1 ? e.substring(0, idx) : e,
      value: idx !== -1 ? e.substring(idx + 1) : ''
    };
  });

  const binds = (inspect.HostConfig && inspect.HostConfig.Binds ? inspect.HostConfig.Binds : []).map(b => {
    const parts = b.split(':');
    return {
      source: parts[0],
      destination: parts[1],
      mode: parts[2] === 'ro' ? 'ro' : 'rw'
    };
  });

  const networks = [];
  if (inspect.NetworkSettings && inspect.NetworkSettings.Networks) {
    for (const [netName, netConf] of Object.entries(inspect.NetworkSettings.Networks)) {
      if (_SAFE_ID_REGEX.test(netName)) {
        const explicitIp = (netConf.IPAMConfig && _SAFE_IPV4_REGEX.test(netConf.IPAMConfig.IPv4Address)) ? netConf.IPAMConfig.IPv4Address : null;
        const assignedIp = (netName !== 'bridge' && _SAFE_IPV4_REGEX.test(netConf.IPAddress)) ? netConf.IPAddress : null;
        networks.push({
          name: netName,
          ipv4: explicitIp || assignedIp
        });
      }
    }
  }

  const labels = (inspect.Config && inspect.Config.Labels) || {};

  return {
    id: inspect.Id,
    name: inspect.Name.replace(/^\//, ''),
    currentImage: (inspect.Config && inspect.Config.Image) || '',
    user: (inspect.Config && inspect.Config.User) ? String(inspect.Config.User).trim() : '',
    env,
    ports,
    binds,
    restartPolicy: (inspect.HostConfig && inspect.HostConfig.RestartPolicy && inspect.HostConfig.RestartPolicy.Name) || 'no',
    privileged: !!(inspect.HostConfig && inspect.HostConfig.Privileged),
    capAdd: (inspect.HostConfig && inspect.HostConfig.CapAdd) || [],
    networks,
    primaryNetwork: networks[0] || { name: 'bridge', ipv4: null },
    secondaryNetworks: networks.slice(1),
    labels,
    isCompose: !!labels['com.docker.compose.project'],
    composeProject: labels['com.docker.compose.project'] || '',
    composeService: labels['com.docker.compose.service'] || ''
  };
}

async function _scanImageWithGrype(ssh, imageTag) {
  if (!_isValidImageTag(imageTag)) {
    throw new Error('Invalid image tag provided for Grype scan.');
  }

  try {
    const raw = await _runSshCmd(ssh, `grype ${_shQuote(imageTag)} -o json`);
    const parsed = JSON.parse(raw);
    const matches = parsed.matches || [];
    const counts = { critical: 0, high: 0, medium: 0, low: 0 };
    const flagged = [];

    for (const m of matches) {
      const sev = ((m.vulnerability && m.vulnerability.severity) || 'unknown').toLowerCase();
      if (counts[sev] !== undefined) counts[sev]++;
      if (['critical', 'high', 'medium'].includes(sev)) {
        flagged.push({
          id: m.vulnerability.id,
          severity: m.vulnerability.severity,
          package: (m.artifact && m.artifact.name) || 'unknown',
          version: (m.artifact && m.artifact.version) || 'unknown',
          fix: (m.vulnerability && m.vulnerability.fix && m.vulnerability.fix.versions && m.vulnerability.fix.versions[0]) || 'None'
        });
      }
    }

    return {
      passed: flagged.length === 0,
      counts,
      flaggedCves: flagged.slice(0, 30)
    };
  } catch (err) {
    if (err.message && err.message.includes('command not found')) {
      throw new Error('Grype binary is not installed on remote server path.');
    }
    throw err;
  }
}

function _buildCreateCmd(cfg, newImage) {
  if (!_isValidContainerId(cfg.name)) throw new Error('Invalid container name format.');
  if (!_isValidImageTag(newImage)) throw new Error('Invalid target image format.');

  const args = [`--name ${_shQuote(cfg.name)}`];

  const validRestarts = ['always', 'unless-stopped', 'on-failure'];
  if (validRestarts.includes(cfg.restartPolicy)) {
    args.push(`--restart ${cfg.restartPolicy}`);
  }
  if (cfg.privileged) args.push('--privileged');

  if (cfg.user && typeof cfg.user === 'string' && cfg.user.trim()) {
    const cleanUser = cfg.user.trim();
    if (!_SAFE_DOCKER_USER_REGEX.test(cleanUser)) {
      throw new Error('Invalid container user format. Use UID, UID:GID, or user:group (e.g. 1000:1000).');
    }
    args.push(`--user ${_shQuote(cleanUser)}`);
  }

  (cfg.capAdd || []).forEach(c => {
    if (/^[a-zA-Z0-9_]+$/.test(c)) args.push(`--cap-add ${c}`);
  });

  if (cfg.labels) {
    for (const [k, v] of Object.entries(cfg.labels)) {
      if (_SAFE_ID_REGEX.test(k)) {
        args.push(`--label ${_shQuote(k + '=' + (v || ''))}`);
      }
    }
  }

  (cfg.env || []).forEach(e => {
    if (e.key && _SAFE_ENV_KEY_REGEX.test(e.key.trim())) {
      args.push(`-e ${_shQuote(e.key.trim() + '=' + (e.value || ''))}`);
    }
  });

  (cfg.ports || []).forEach(p => {
    const hP = parseInt(p.hostPort, 10);
    const cP = parseInt(p.containerPort, 10);
    const proto = p.protocol === 'udp' ? 'udp' : 'tcp';
    const hIp = (p.hostIp && _SAFE_IPV4_REGEX.test(p.hostIp)) ? `${p.hostIp}:` : '';
    if (hP > 0 && hP <= 65535 && cP > 0 && cP <= 65535) {
      args.push(`-p ${hIp}${hP}:${cP}/${proto}`);
    }
  });

  (cfg.binds || []).forEach(b => {
    if (b.source && b.destination) {
      const mode = b.mode === 'ro' ? 'ro' : 'rw';
      args.push(`-v ${_shQuote(b.source + ':' + b.destination + ':' + mode)}`);
    }
  });

  if (cfg.primaryNetwork && _SAFE_ID_REGEX.test(cfg.primaryNetwork.name)) {
    args.push(`--network ${_shQuote(cfg.primaryNetwork.name)}`);
    if (cfg.primaryNetwork.ipv4 && cfg.primaryNetwork.name !== 'bridge' && _SAFE_IPV4_REGEX.test(cfg.primaryNetwork.ipv4)) {
      args.push(`--ip ${cfg.primaryNetwork.ipv4}`);
    }
  }

  args.push(_shQuote(newImage));
  return `docker create ${args.join(' ')}`;
}

// API Routes with Strict Input Sanitization

// ============================================================================
// DOCKER IMAGE PRUNING & UNUSED MANAGEMENT ENDPOINTS
// ============================================================================

// ============================================================================
// DOCKER COMPOSE & STACK MANAGEMENT ENDPOINTS
// ============================================================================
// ============================================================================
// DOCKER COMPOSE & STACK MANAGEMENT ENDPOINTS
// ============================================================================
async function _bccDockerExec(ssh, cmd) {
  if (ssh && typeof _runSshCmd === 'function') {
    return await _runSshCmd(ssh, cmd).catch(() => '');
  }
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const shell = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    const child = spawn(shell, ['-s'], {
      env: {
        ...process.env,
        PATH: (process.env.PATH || '') + ':/usr/local/bin:/usr/bin:/bin:/snap/bin:~/.docker/cli-plugins'
      }
    });
    let stdout = '';
    child.stdout.on('data', (d) => {
      if (stdout.length < 1024 * 1024 * 10) stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (stdout.length < 1024 * 1024 * 10) stdout += d.toString();
    });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(stdout || ''));
    try {
      child.stdin.write(cmd);
      child.stdin.end();
    } catch (_) {
      resolve(stdout || '');
    }
  });
}

/**
 * Ensures the standard stack root directory exists on the target node
 * with root:docker ownership, mode 2775, and SGID bit set.
 *
 * @param {object} ssh - Active SSH connection instance
 * @param {string} [customRoot] - Target root path (default: /opt/bastion/stacks)
 * @returns {Promise<string>} Resolved directory path
 */
async function _ensureStacksRoot(ssh, customRoot = '/opt/bastion/stacks') {
  const rootDir = (customRoot && typeof customRoot === 'string') ? customRoot.trim() : '/opt/bastion/stacks';
  
  // Use POSIX single-quote encapsulation to prevent command injection
  const qDir = _shQuote(rootDir);
  const initCmd = [
    `sudo -n mkdir -p ${qDir}`,
    `sudo -n chown root:docker ${qDir} 2>/dev/null || sudo -n chown :docker ${qDir} 2>/dev/null || true`,
    `sudo -n chmod 2775 ${qDir} 2>/dev/null || true`
  ].join(' && ');

  await _bccDockerExec(ssh, initCmd);
  return rootDir;
}

// Rate limiter to mitigate DoS & resource exhaustion on Docker APIs
const dockerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many Docker API requests, please try again later.' }
});

// Enforce rate limiting and strict Master PIN JWT authentication across all Docker/Compose APIs
app.use('/api/docker', dockerLimiter, requireAuth);

app.get('/api/docker/compose/discover', async (req, res) => {
  try {
    const ssh = typeof _resolveSsh === 'function' ? _resolveSsh() : null;
    const NL = String.fromCharCode(10);
    const stackMap = new Map();
    const envPrefix = 'export PATH=$PATH:/usr/local/bin:/usr/bin:/bin:/snap/bin:~/.docker/cli-plugins; ';

    // 0. Dynamic Container Mount Discovery (Restricted strictly to Docker Managers with docker.sock)
    const mountCmd = envPrefix + 'CID=$(docker ps -q 2>/dev/null); [ -n "$CID" ] && docker inspect $CID --format \'{{$img := .Config.Image}}{{$name := .Name}}{{$hasSock := false}}{{range .Mounts}}{{if or (eq .Destination "/var/run/docker.sock") (eq .Destination "/run/docker.sock")}}{{$hasSock = true}}{{end}}{{end}}{{if $hasSock}}{{range .Mounts}}{{if and .Destination (ne .Destination "/var/run/docker.sock") (ne .Destination "/run/docker.sock")}}{{.Destination}}===BCC==={{.Source}}===BCC==={{$name}}{{"\\n"}}{{end}}{{end}}{{end}}\' 2>/dev/null || true';
    const mountRaw = await _bccDockerExec(ssh, mountCmd);
    const mountMappings = [];
    mountRaw.split(NL).forEach(line => {
      const parts = line.trim().split('===BCC===');
      if (parts.length >= 2 && parts[0] && parts[1] && parts[0] !== parts[1]) {
        mountMappings.push({ dest: parts[0].trim(), src: parts[1].trim() });
      }
    });
    // Sort descending by destination length so deeper nested mounts match first
    mountMappings.sort((a, b) => b.dest.length - a.dest.length);

    const resolveHostPath = (p) => {
      if (!p || typeof p !== 'string') return p;
      const norm = p.trim();
      for (const m of mountMappings) {
        if (norm === m.dest) return m.src;
        if (norm.startsWith(m.dest + '/')) {
          return m.src + norm.substring(m.dest.length);
        }
      }
      return norm;
    };

    // 1. Docker Compose v2 Native LS
    const composeLsRaw = await _bccDockerExec(ssh, envPrefix + 'docker compose ls --all --format "{{.Name}}---BCC---{{.ConfigFiles}}---BCC---{{.Status}}" 2>/dev/null || true');
    composeLsRaw.split(NL).forEach(line => {
      const parts = line.trim().split('---BCC---');
      const project = (parts[0] || '').trim();
      const configFiles = (parts[1] || '').trim();
      const status = (parts[2] || '').trim();
      if (!project) return;

      const rawCfg = configFiles.split(',')[0].trim();
      let workingDir = rawCfg.includes('/') ? rawCfg.substring(0, rawCfg.lastIndexOf('/')) : '';
      let configFile = rawCfg.includes('/') ? rawCfg.substring(rawCfg.lastIndexOf('/') + 1) : (rawCfg || 'docker-compose.yml');

      stackMap.set(project, {
        name: project,
        workingDir: resolveHostPath(workingDir) || `~/stacks/${project}`,
        configFile: configFile || 'docker-compose.yml',
        running: status.toLowerCase().includes('running') || status.toLowerCase().includes('up'),
        source: 'compose-ls'
      });
    });

    // 2. Comprehensive Container Label Scan (Dockhand, Dockge, Portainer, CLI Compose)
    const labelCmd = envPrefix + 'docker ps -a --format \'{{.Names}}---BCC---{{.Status}}---BCC---{{.Labels}}\' 2>/dev/null || true';
    const labelRaw = await _bccDockerExec(ssh, labelCmd);
    labelRaw.split(NL).forEach(line => {
      const parts = line.trim().split('---BCC---');
      const cName = (parts[0] || '').trim();
      const status = (parts[1] || '').trim();
      const labels = (parts[2] || '').trim();
      if (!labels) return;

      let project = '';
      let workingDir = '';
      let configFile = '';

      labels.split(',').forEach(lbl => {
        const [k, ...vParts] = lbl.split('=');
        const v = vParts.join('=');
        if (k === 'com.docker.compose.project' || k === 'io.dockhand.stack.name') project = v;
        if (k === 'com.docker.compose.project.working_dir' || k === 'io.dockhand.stack.dir') workingDir = v;
        if (k === 'com.docker.compose.project.config_files') configFile = v;
      });

      if (configFile) {
        const rawFirst = configFile.split(',')[0].trim();
        if (rawFirst.includes('/')) {
          if (!workingDir) workingDir = rawFirst.substring(0, rawFirst.lastIndexOf('/'));
          configFile = rawFirst.substring(rawFirst.lastIndexOf('/') + 1);
        } else {
          configFile = rawFirst;
        }
      }

      if (project && !stackMap.has(project)) {
        stackMap.set(project, {
          name: project,
          workingDir: resolveHostPath(workingDir) || `~/stacks/${project}`,
          configFile: configFile || 'docker-compose.yml',
          running: status.toLowerCase().includes('up'),
          source: 'container-label'
        });
      }
    });

// 3. Deep Filesystem Crawl (/opt/bastion/stacks, /var/lib/docker/stacks, /opt/stacks, /var/lib/dockhand, /opt/dockhand, /var/lib/docker/volumes/portainer_data/_data/compose, /opt, /srv, /data, $HOME)
    const findCmd = envPrefix + 'find /opt/bastion/stacks /var/lib/docker/stacks /opt/stacks /var/lib/dockhand /opt/dockhand /var/lib/docker/volumes/portainer_data/_data/compose /opt /srv /data "$HOME" -maxdepth 5 -type f \\( -name "docker-compose.yml" -o -name "docker-compose.yaml" -o -name "compose.yaml" -o -name "compose.yml" \\) 2>/dev/null | head -n 80 || true';
    const findRaw = await _bccDockerExec(ssh, findCmd);
    findRaw.split(NL).forEach(filePath => {
      const fPath = filePath.trim();
      if (!fPath) return;
      const dir = fPath.substring(0, fPath.lastIndexOf('/'));
      const filename = fPath.substring(fPath.lastIndexOf('/') + 1);
      const inferredName = dir.substring(dir.lastIndexOf('/') + 1) || 'stack';

      const isBastionRoot = dir.startsWith('/opt/bastion/stacks');
      
      // If it's in /opt/bastion/stacks, ALWAYS prioritize it over external/stale container labels
      if (isBastionRoot && stackMap.has(inferredName)) {
        const existing = stackMap.get(inferredName);
        stackMap.set(inferredName, {
          ...existing,
          workingDir: dir,
          configFile: filename,
          source: 'bastion-native'
        });
      } else if (!stackMap.has(inferredName)) {
        stackMap.set(inferredName, {
          name: inferredName,
          workingDir: dir,
          configFile: filename,
          running: false,
          source: 'filesystem'
        });
      }
    });

    res.json({ stacks: Array.from(stackMap.values()) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/docker/compose/helpers', async (req, res) => {
  try {
    const ssh = typeof _resolveSsh === 'function' ? _resolveSsh() : null;
    const envPrefix = 'export PATH=$PATH:/usr/local/bin:/usr/bin:/bin:/snap/bin; ';
    const rawNets = await _bccDockerExec(ssh, envPrefix + 'docker network ls --format "{{.Name}}---BCC---{{.Driver}}" 2>/dev/null || true');
    const rawVols = await _bccDockerExec(ssh, envPrefix + 'docker volume ls --format "{{.Name}}" 2>/dev/null || true');

    const NL = String.fromCharCode(10);
    const networks = [];
    rawNets.split(NL).forEach(line => {
      const parts = line.trim().split('---BCC---');
      const name = (parts[0] || '').trim();
      const driver = (parts[1] || 'bridge').trim();
      if (name && !['bridge', 'host', 'none'].includes(name)) {
        networks.push({ name, driver });
      }
    });

    const volumes = [];
    rawVols.split(NL).forEach(name => {
      const clean = name.trim();
      if (clean) volumes.push(clean);
    });

    res.json({ networks, volumes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});



app.get('/api/docker/compose/stack-content', async (req, res) => {
  try {
    const ssh = typeof _resolveSsh === 'function' ? _resolveSsh() : null;
    const dir = String(req.query.dir || '').trim();
    const file = String(req.query.file || 'docker-compose.yml').trim();

    if (!dir && !file) {
      return res.status(400).json({ error: 'Missing dir or file parameter.' });
    }

    if (dir && !/^[a-zA-Z0-9_\-\.\/~]+$/.test(dir)) {
      return res.status(400).json({ error: 'Invalid directory path format.' });
    }
    if (file && !/^[a-zA-Z0-9_\-\.]+$/.test(file)) {
      return res.status(400).json({ error: 'Invalid file name format.' });
    }

    const readScript = `
      WORKDIR=${_shQuote(dir)}
      CFGFILE=${_shQuote(file)}
      TARGET=""
      if [ -n "$WORKDIR" ] && [ -f "$WORKDIR/$CFGFILE" ]; then
        TARGET="$WORKDIR/$CFGFILE"
      elif [ -n "$CFGFILE" ] && [ -f "$CFGFILE" ]; then
        TARGET="$CFGFILE"
      elif [ -n "$WORKDIR" ] && [ -f "$WORKDIR/docker-compose.yml" ]; then
        TARGET="$WORKDIR/docker-compose.yml"
      elif [ -n "$WORKDIR" ] && [ -f "$WORKDIR/compose.yaml" ]; then
        TARGET="$WORKDIR/compose.yaml"
      elif [ -n "$WORKDIR" ] && [ -f "$WORKDIR/docker-compose.yaml" ]; then
        TARGET="$WORKDIR/docker-compose.yaml"
      fi

      if [ -n "$TARGET" ] && [ -f "$TARGET" ]; then
        (base64 -w0 "$TARGET" 2>/dev/null || base64 "$TARGET")
      fi
      echo "___BCC_ENV_SEP___"
      if [ -n "$WORKDIR" ] && [ -f "$WORKDIR/.env" ]; then
        (base64 -w0 "$WORKDIR/.env" 2>/dev/null || base64 "$WORKDIR/.env")
      fi
    `;

    const rawOut = await _bccDockerExec(ssh, readScript);
    const parts = rawOut.split('___BCC_ENV_SEP___');
    const b64Yaml = (parts[0] || '').trim();
    const b64Env = (parts[1] || '').trim();

    const yaml = b64Yaml ? Buffer.from(b64Yaml, 'base64').toString('utf8') : '';
    const env = b64Env ? Buffer.from(b64Env, 'base64').toString('utf8') : '';

    res.json({ success: true, yaml, env });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/docker/compose/destroy', async (req, res) => {
  try {
    const ssh = typeof _resolveSsh === 'function' ? _resolveSsh() : null;
    const projectName = String(req.body.projectName || '').trim();
    const workingDir = String(req.body.workingDir || '').trim();
    const deleteVolumes = Boolean(req.body.deleteVolumes);

    if (!projectName || !/^[a-zA-Z0-9_\-]+$/.test(projectName)) {
      return res.status(400).json({ error: 'Invalid project name' });
    }
    if (workingDir && !/^[a-zA-Z0-9_\-\.\/~]+$/.test(workingDir)) {
      return res.status(400).json({ error: 'Invalid working directory path format.' });
    }

    const downFlags = deleteVolumes ? 'down -v --remove-orphans' : 'down --remove-orphans';

    const destroyScript = `
      export PATH="$PATH:/usr/local/bin:/usr/bin:/bin:/snap/bin:~/.docker/cli-plugins"
      WORKDIR=${_shQuote(workingDir)}
      PROJ=${_shQuote(projectName)}
      EXIT_CODE=0
      
      if [ -n "$WORKDIR" ] && [ -d "$WORKDIR" ]; then
        cd "$WORKDIR"
        if docker compose version >/dev/null 2>&1; then
          docker compose -p "$PROJ" ${downFlags} 2>&1
          EXIT_CODE=$?
        elif docker-compose version >/dev/null 2>&1; then
          docker-compose -p "$PROJ" ${downFlags} 2>&1
          EXIT_CODE=$?
        fi
        if [ $EXIT_CODE -eq 0 ]; then
          cd ~
          rm -rf "$WORKDIR"
        fi
      else
        if docker compose version >/dev/null 2>&1; then
          docker compose -p "$PROJ" ${downFlags} 2>&1
          EXIT_CODE=$?
        elif docker-compose version >/dev/null 2>&1; then
          docker-compose -p "$PROJ" ${downFlags} 2>&1
          EXIT_CODE=$?
        fi
      fi
      echo "___DESTROY_STATUS___:$EXIT_CODE"
    `;

    const rawDestroy = await _bccDockerExec(ssh, destroyScript);
    const destMatch = rawDestroy.match(/___DESTROY_STATUS___:(\d+)/);
    const destCode = destMatch ? parseInt(destMatch[1], 10) : 1;
    const output = rawDestroy.replace(/___DESTROY_STATUS___:\d+/, '').trim();

    if (destCode !== 0) {
      return res.status(422).json({ success: false, error: output || `Compose teardown failed (exit code ${destCode})` });
    }

    res.json({ success: true, output });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Pre-flight validator for Compose external volumes.
 * Ensures referenced external volumes actually exist on the target Docker host
 * and detects accidental raw host file paths.
 *
 * @param {object} ssh - Active SSH client instance
 * @param {string} yamlContent - Raw compose YAML string
 * @returns {Promise<{valid: boolean, error?: string}>}
 */
async function _validateExternalVolumes(ssh, yamlContent) {
  if (!yamlContent || typeof yamlContent !== 'string') return { valid: true };

  // 1. Detect if an absolute path was declared under top-level volumes
  const rawPathVolMatch = yamlContent.match(/^volumes:\s*\n(?:[ \t]+[^\n]+\n)*?[ \t]+(["']?\/[a-zA-Z0-9_\-./]+["']?)\s*:/m);
  if (rawPathVolMatch) {
    return {
      valid: false,
      error: `Invalid volume definition: "${rawPathVolMatch[1]}". Top-level volumes cannot be host paths. Use service bind mounts under "volumes:" (e.g. - "/host/path:/container/path") instead.`
    };
  }

  // 2. Extract external volume declarations
  // Matches volume blocks under top-level 'volumes:' with 'external: true' or 'external: ...'
  const extVolumeNames = [];
  const volSectionMatch = yamlContent.match(/^volumes:\s*\n((?:[ \t]+[^\n]*\n?)*)/m);
  if (volSectionMatch && volSectionMatch[1]) {
    const volLines = volSectionMatch[1].split('\n');
    let currentVol = null;
    let isExternal = false;
    let explicitName = null;

    for (const rawLine of volLines) {
      const line = rawLine.replace(/\r$/, '');
      const topIndentMatch = line.match(/^  ([a-zA-Z0-9_\-]+)\s*:/);
      if (topIndentMatch) {
        if (currentVol && isExternal) {
          extVolumeNames.push(explicitName || currentVol);
        }
        currentVol = topIndentMatch[1];
        isExternal = false;
        explicitName = null;
        continue;
      }

      if (currentVol) {
        if (/^[ \t]+external\s*:\s*true/i.test(line)) {
          isExternal = true;
        }
        const nameMatch = line.match(/^[ \t]+name\s*:\s*["']?([a-zA-Z0-9_\-]+)["']?/i);
        if (nameMatch) {
          explicitName = nameMatch[1];
        }
      }
    }

    if (currentVol && isExternal) {
      extVolumeNames.push(explicitName || currentVol);
    }
  }

  // 3. Inspect each external volume on the host Docker daemon
  for (const volName of extVolumeNames) {
    if (!_isValidContainerId(volName)) {
      return { valid: false, error: `Invalid volume identifier format: "${volName}".` };
    }

    const checkCmd = `docker volume inspect ${_shQuote(volName)} >/dev/null 2>&1`;
    const checkResult = await _bccDockerExec(ssh, `${checkCmd}; echo "___VOLCHK___:$?"`);
    const statusMatch = checkResult.match(/___VOLCHK___:(\d+)/);
    const exitCode = statusMatch ? parseInt(statusMatch[1], 10) : 1;

    if (exitCode !== 0) {
      return {
        valid: false,
        error: `External volume "${volName}" not found on target host. Please create it first (docker volume create ${volName}) or remove external: true.`
      };
    }
  }

  return { valid: true };
}

app.post('/api/docker/compose/deploy', async (req, res) => {
  try {
    const ssh = typeof _resolveSsh === 'function' ? _resolveSsh() : null;
    const projectName = String(req.body.projectName || '').trim();
    let workingDir = String(req.body.workingDir || '').trim();
    const yamlContent = String(req.body.composeYaml || '');
    const envContent = String(req.body.envContent || '');

    if (!projectName || !/^[a-zA-Z0-9_\-]+$/.test(projectName)) {
      return res.status(400).json({ error: 'Invalid project name. Use alphanumeric characters, dashes, or underscores.' });
    }

    if (!workingDir) {
      await _ensureStacksRoot(ssh, '/opt/bastion/stacks');
      workingDir = `/opt/bastion/stacks/${projectName}`;
    }
    if (!/^[a-zA-Z0-9_\-\.\/~]+$/.test(workingDir)) {
      return res.status(400).json({ error: 'Invalid working directory path.' });
    }

    const b64Yaml = Buffer.from(yamlContent, 'utf8').toString('base64');
    const b64Env = Buffer.from(envContent, 'utf8').toString('base64');

    if (!/^[A-Za-z0-9+/=]*$/.test(b64Yaml) || !/^[A-Za-z0-9+/=]*$/.test(b64Env)) {
      return res.status(400).json({ error: 'Invalid compose payload encoding.' });
    }

    const testToken = 'bcc_chk_' + Math.random().toString(36).substring(2, 10);
    const tmpDir = `/tmp/${testToken}`;

    // 1. Stage files in temporary directory on the host
    const stageCmd = `mkdir -p ${_shQuote(tmpDir)} && echo "${b64Yaml}" | base64 -d > ${_shQuote(tmpDir + '/docker-compose.yml')} && echo "${b64Env}" | base64 -d > ${_shQuote(tmpDir + '/.env')}`;
    await _bccDockerExec(ssh, stageCmd);

    // 2. Validate YAML schema with docker compose config
    const validateCmd = `export PATH="$PATH:/usr/local/bin:/usr/bin:/bin:/snap/bin:~/.docker/cli-plugins"
cd ${_shQuote(tmpDir)}
if docker compose version >/dev/null 2>&1; then
  docker compose -p ${_shQuote(projectName)} config 2>&1
  echo "___STATUS___:$?"
elif docker-compose version >/dev/null 2>&1; then
  docker-compose -p ${_shQuote(projectName)} config 2>&1
  echo "___STATUS___:$?"
else
  echo "Docker Compose CLI is not installed or not in PATH"
  echo "___STATUS___:127"
fi
`;

    const validateResult = await _bccDockerExec(ssh, validateCmd);

    // 3. Remove temporary testing files
    await _bccDockerExec(ssh, `rm -rf ${_shQuote(tmpDir)}`);

    // 4. Inspect validation result
    const statusMatch = validateResult.match(/___STATUS___:(\d+)/);
    const exitCode = statusMatch ? parseInt(statusMatch[1], 10) : 1;
    const cleanOutput = validateResult.replace(/___STATUS___:\d+/, '').trim();

    if (exitCode !== 0) {
      return res.status(422).json({
        success: false,
        validationError: true,
        output: cleanOutput || 'Docker rejected configuration (exit code ' + exitCode + ')'
      });
    }

    // 5. Pre-flight passed: Ensure target working directory & deploy stack with strict exit-code trapping
    const deployCmd = `export PATH="$PATH:/usr/local/bin:/usr/bin:/bin:/snap/bin:~/.docker/cli-plugins"
mkdir -p ${_shQuote(workingDir)}
echo "${b64Yaml}" | base64 -d > ${_shQuote(workingDir + '/docker-compose.yml')}
echo "${b64Env}" | base64 -d > ${_shQuote(workingDir + '/.env')}
cd ${_shQuote(workingDir)}
if docker compose version >/dev/null 2>&1; then
  docker compose -p ${_shQuote(projectName)} --project-directory ${_shQuote(workingDir)} up -d 2>&1
  echo "___DEPLOY_STATUS___:$?"
elif docker-compose version >/dev/null 2>&1; then
  docker-compose -p ${_shQuote(projectName)} --project-directory ${_shQuote(workingDir)} up -d 2>&1
  echo "___DEPLOY_STATUS___:$?"
else
  echo "Docker Compose CLI is not installed or not in PATH"
  echo "___DEPLOY_STATUS___:127"
fi
`;

    const deployRaw = await _bccDockerExec(ssh, deployCmd);
    const depMatch = deployRaw.match(/___DEPLOY_STATUS___:(\d+)/);
    const depExitCode = depMatch ? parseInt(depMatch[1], 10) : 1;
    const deployOutput = deployRaw.replace(/___DEPLOY_STATUS___:\d+/, '').trim();

    if (depExitCode !== 0) {
      return res.status(422).json({
        success: false,
        output: deployOutput || `Docker Compose exited with code ${depExitCode} (empty output — check SSH permissions or daemon status).`
      });
    }

    res.json({ success: true, output: deployOutput, workingDir });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/docker/compose/import', async (req, res) => {
  try {
    const ssh = typeof _resolveSsh === 'function' ? _resolveSsh() : null;
    let sourcePath = String(req.body.sourcePath || '').trim();
    let targetName = String(req.body.targetName || '').trim();

    if (!sourcePath) {
      return res.status(400).json({ error: 'Source directory path is required.' });
    }

    // 1. Hard Block: Prohibit shell metacharacters entirely
    if (/[;&|`$><!\n\r]/.test(sourcePath)) {
      return res.status(400).json({ error: 'Invalid characters detected in source path.' });
    }

    // 2. Safe Tail Slicing: Strip trailing slashes without regex backtracking (avoids ReDoS)
    while (sourcePath.length > 1 && sourcePath.endsWith('/')) {
      sourcePath = sourcePath.slice(0, -1);
    }

    // 3. Normalize path structure (collapses '.', '..', and duplicate slashes)
    sourcePath = path.posix.normalize(sourcePath);

    // 4. Boundary Guard: Disallow importing root or raw relative traversal
    if (sourcePath === '/' || sourcePath === '.' || sourcePath.startsWith('../')) {
      return res.status(400).json({ error: 'Source path cannot be root or an unanchored relative path.' });
    }

    // 5. Allowlist validation for safe filesystem characters
    if (!/^[a-zA-Z0-9_\-\.\/~]+$/.test(sourcePath)) {
      return res.status(400).json({ error: 'Invalid source path format.' });
    }

    // Default target name to source leaf folder if omitted
    if (!targetName) {
      targetName = sourcePath.split('/').filter(Boolean).pop() || 'imported-stack';
    }
    if (!/^[a-zA-Z0-9_\-]+$/.test(targetName)) {
      return res.status(400).json({ error: 'Invalid stack name. Use alphanumeric characters, dashes, or underscores.' });
    }

    // 6. Loopback Guard: Prevent copying a stack into its own directory
    const targetDir = `/opt/bastion/stacks/${targetName}`;
    if (sourcePath === targetDir) {
      return res.status(400).json({ error: 'Source path is already the target stack destination.' });
    }

    // 7. Verify source directory exists on host
    const checkSourceCmd = `[ -d ${_shQuote(sourcePath)} ] && echo "OK" || echo "NOT_FOUND"`;
    const sourceCheck = (await _bccDockerExec(ssh, checkSourceCmd)).trim();
    if (!sourceCheck.includes('OK')) {
      return res.status(404).json({ error: `Source directory does not exist on host: ${sourcePath}` });
    }

    // 8. Ensure target /opt/bastion/stacks/<targetName> directory exists
    await _ensureStacksRoot(ssh, '/opt/bastion/stacks');
    const initTargetCmd = [
      `sudo -n mkdir -p ${_shQuote(targetDir)}`,
      `sudo -n chown root:docker ${_shQuote(targetDir)} 2>/dev/null || sudo -n chown :docker ${_shQuote(targetDir)} 2>/dev/null || true`,
      `sudo -n chmod 2775 ${_shQuote(targetDir)} 2>/dev/null || true`
    ].join(' && ');
    await _bccDockerExec(ssh, initTargetCmd);

    // 9. Copy contents recursively (-n: no-clobber prevents accidental overwrites)
    const copyCmd = `sudo -n cp -rn ${_shQuote(sourcePath)}/. ${_shQuote(targetDir)}/ 2>&1; echo "___CP_STATUS___:$?"`;
    const copyRaw = await _bccDockerExec(ssh, copyCmd);
    const cpMatch = copyRaw.match(/___CP_STATUS___:(\d+)/);
    const cpCode = cpMatch ? parseInt(cpMatch[1], 10) : 1;

    if (cpCode !== 0) {
      const errOut = copyRaw.replace(/___CP_STATUS___:\d+/, '').trim();
      return res.status(500).json({ error: `Failed to copy stack files: ${errOut}` });
    }

    // 10. Ensure copied files inherit docker group readability
    await _bccDockerExec(ssh, `sudo -n chown -R :docker ${_shQuote(targetDir)} 2>/dev/null; sudo -n chmod -R g+rX ${_shQuote(targetDir)} 2>/dev/null || true`);

    // 11. Inspect target to locate compose file
    const detectCmd = `ls -1 ${_shQuote(targetDir)} 2>/dev/null | grep -E '^(docker-compose\\.ya?ml|compose\\.ya?ml)$' | head -n 1`;
    const foundFile = (await _bccDockerExec(ssh, detectCmd)).trim() || 'docker-compose.yml';

    res.json({
      success: true,
      stackName: targetName,
      workingDir: targetDir,
      configFile: foundFile,
      message: `Stack successfully imported into ${targetDir}`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/docker/containers/create-single', async (req, res) => {
  try {
    const ssh = typeof _resolveSsh === 'function' ? _resolveSsh() : null;
    const cName = String(req.body.name || '').trim();
    const cImg = String(req.body.image || '').trim();
    if (!_isValidContainerId(cName)) return res.status(400).json({ error: 'Invalid container name format.' });
    if (!_isValidImageTag(cImg)) return res.status(400).json({ error: 'Invalid image tag format.' });

    const rawUser = req.body && req.body.user ? String(req.body.user).trim() : '';
    if (rawUser && !_SAFE_DOCKER_USER_REGEX.test(rawUser)) {
      return res.status(400).json({ error: 'Invalid container user format. Use UID, UID:GID, or user:group (e.g. 1000:1000).' });
    }

    const cfg = {
      name: cName,
      user: rawUser,
      restartPolicy: req.body.restartPolicy || 'unless-stopped',
      privileged: !!req.body.privileged,
      capAdd: [],
      labels: {},
      env: Array.isArray(req.body.env) ? req.body.env : [],
      ports: Array.isArray(req.body.ports) ? req.body.ports : [],
      binds: Array.isArray(req.body.binds) ? req.body.binds : [],
      primaryNetwork: { name: req.body.network || 'bridge', ipv4: null }
    };

    const createCmd = _buildCreateCmd(cfg, cImg);
    await _bccDockerExec(ssh, createCmd);
    await _bccDockerExec(ssh, `docker start ${_shQuote(cName)}`);

    res.json({ success: true, message: `Container ${cName} created and started.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// DOCKER REGISTRY TAG INSPECTION ENGINE (Zero-Pull Manifest Checks)
// ============================================================================

// ============================================================================
// DOCKER REGISTRY AUTH & CREDENTIAL DISCOVERY (In-Memory Host Probe)
// ============================================================================

/**
 * Safely discovers Docker registry credentials from the connected host's
 * ~/.docker/config.json or /root/.docker/config.json over the active SSH session.
 * Credentials remain in memory and are never returned to client responses.
 *
 * @param {object} ssh - Active SSH client instance
 * @param {string} registryHost - Target registry (e.g., 'docker.io' or 'ghcr.io')
 * @returns {Promise<string|null>} Base64 auth string or null if unauthenticated
 */
async function _resolveHostDockerAuth(ssh, registryHost = 'docker.io') {
  if (!ssh) return null;

  try {
    // Probe user home and root config files without parameter concatenation
    const probeCmd = 'cat ~/.docker/config.json 2>/dev/null || sudo -n cat /root/.docker/config.json 2>/dev/null || true';
    const rawConfig = await _runSshCmd(ssh, probeCmd);
    if (!rawConfig || !rawConfig.trim()) return null;

    const parsed = JSON.parse(rawConfig.trim());
    const auths = parsed.auths || {};

    // Standardize registry lookup keys
    if (registryHost === 'docker.io') {
      const dockerAuth = auths['https://index.docker.io/v1/'] || auths['docker.io'] || auths['index.docker.io'];
      return (dockerAuth && dockerAuth.auth) ? dockerAuth.auth : null;
    }

    const regAuth = auths[registryHost] || auths[`https://${registryHost}`] || auths[`https://${registryHost}/v1/`];
    return (regAuth && regAuth.auth) ? regAuth.auth : null;
  } catch (_) {
    // If config does not exist, requires interactive sudo, or is malformed JSON, proceed with anonymous token fallback
    return null;
  }
}

// ============================================================================
// DOCKER REGISTRY TAG INSPECTION ENGINE (Authenticated & Chronological)
// ============================================================================

/**
 * Fetches and filters remote release tags directly from Docker Hub or GHCR.
 *
 * @param {object} ssh - Active SSH client instance
 * @param {string} rawImage - Full image string (e.g. "nginx", "metabase/metabase", "ghcr.io/org/app")
 * @param {string} [currentTag] - Currently running tag
 * @param {object} [options] - Filtering options { includeBeta: false, includeDev: false }
 * @returns {Promise<string[]>} Array of candidate upgrade tags
 */
async function fetchRegistryTags(ssh, rawImage, currentTag = '', options = {}) {
  let repo = rawImage.trim();
  let registry = 'docker.io';

  if (repo.includes('/')) {
    const segments = repo.split('/');
    if (segments[0].includes('.') || segments[0].includes(':')) {
      registry = segments[0].toLowerCase();
      repo = segments.slice(1).join('/');
    }
  }

  if (registry === 'docker.io' && !repo.includes('/')) {
    repo = `library/${repo}`;
  }

  if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/i.test(repo)) {
    throw new Error('Invalid repository namespace or format.');
  }

  const hostAuthBase64 = await _resolveHostDockerAuth(ssh, registry);
  let tags = [];

  if (registry === 'docker.io') {
    const hubHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'application/json'
    };
    if (hostAuthBase64) hubHeaders['Authorization'] = `Basic ${hostAuthBase64}`;

    // Target the current major version (e.g., '4.' from '4.39.28') to prevent 3.x truncation
    const majorMatch = currentTag.match(/^(?:v)?([0-9]+)\./i);
    const filterParam = majorMatch ? `&name=${encodeURIComponent(majorMatch[1] + '.')}` : '';
    const hubApiUrl = `https://hub.docker.com/v2/repositories/${repo}/tags?page_size=100${filterParam}`;

    try {
      const hubData = await fetchHttpsJson(hubApiUrl, hubHeaders);
      if (hubData && Array.isArray(hubData.results)) {
        console.log(`[BastionCC] Docker Hub API returned ${hubData.results.length} tags for ${repo}`);
        tags = hubData.results
          .sort((a, b) => {
            const dateA = a.tag_last_pushed ? new Date(a.tag_last_pushed).getTime() : 0;
            const dateB = b.tag_last_pushed ? new Date(b.tag_last_pushed).getTime() : 0;
            if (dateA !== dateB) return dateB - dateA;

            const cleanA = (a.name || '').replace(/^v/i, '');
            const cleanB = (b.name || '').replace(/^v/i, '');
            return cleanB.localeCompare(cleanA, undefined, { numeric: true, sensitivity: 'base' });
          })
          .map(r => r.name);
      }
    } catch (err) {
      console.warn(`[BastionCC] Docker Hub API query failed (${err.message}), falling back to OCI registry...`);
    }

    // Fallback: OCI Registry V2
    if (tags.length === 0) {
      const authHeaders = hostAuthBase64 ? { Authorization: `Basic ${hostAuthBase64}` } : {};
      const authUrl = `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${encodeURIComponent(repo)}:pull`;
      const tokenPayload = await fetchHttpsJson(authUrl, authHeaders);
      const token = tokenPayload && tokenPayload.token;

      if (token) {
        const listUrl = `https://registry-1.docker.io/v2/${repo}/tags/list`;
        const fallbackData = await fetchHttpsJson(listUrl, { Authorization: `Bearer ${token}` });
        const rawTags = (fallbackData && Array.isArray(fallbackData.tags)) ? fallbackData.tags : [];

        tags = rawTags.sort((a, b) => {
          const cleanA = a.replace(/^v/i, '');
          const cleanB = b.replace(/^v/i, '');
          return cleanB.localeCompare(cleanA, undefined, { numeric: true, sensitivity: 'base' });
        });
      }
    }
  } else if (registry === 'ghcr.io') {
    const authHeaders = hostAuthBase64 ? { Authorization: `Basic ${hostAuthBase64}` } : {};
    const authUrl = `https://ghcr.io/token?service=ghcr.io&scope=repository:${encodeURIComponent(repo)}:pull`;
    const tokenPayload = await fetchHttpsJson(authUrl, authHeaders);
    const token = tokenPayload && tokenPayload.token;
    if (!token) throw new Error('Failed to acquire authentication token from GHCR.');

    const listUrl = `https://ghcr.io/v2/${repo}/tags/list`;
    const tagPayload = await fetchHttpsJson(listUrl, { Authorization: `Bearer ${token}` });
    const rawTags = (tagPayload && Array.isArray(tagPayload.tags)) ? tagPayload.tags : [];
    tags = rawTags.sort((a, b) => {
      const cleanA = a.replace(/^v/i, '');
      const cleanB = b.replace(/^v/i, '');
      return cleanB.localeCompare(cleanA, undefined, { numeric: true, sensitivity: 'base' });
    });
  } else {
    throw new Error(`Unsupported registry '${registry}'. Only Docker Hub and GHCR are currently supported.`);
  }

  if (tags.length === 0) return [];

  // Exclude unwanted release channels
  const excludedPatterns = [];
  if (!options.includeDev) {
    excludedPatterns.push('dev', 'develop', 'nightly', 'canary', 'edge', 'unstable', 'test', 'master', 'main');
  }
  if (!options.includeBeta) {
    excludedPatterns.push('beta', 'alpha', 'rc');
  }

  const PRERELEASE_REGEX = excludedPatterns.length > 0
    ? new RegExp(`(${excludedPatterns.join('|')})`, 'i')
    : null;

// Flavor suffix matching (e.g. -alpine, -slim) without regex backtracking
  const KNOWN_FLAVORS = ['alpine', 'slim', 'bullseye', 'bookworm', 'debian', 'ubuntu'];
  const lastHyphenIndex = currentTag.lastIndexOf('-');
  let targetFlavor = null;

  if (lastHyphenIndex !== -1) {
    const candidateSuffix = currentTag.slice(lastHyphenIndex + 1).toLowerCase();
    if (KNOWN_FLAVORS.some(flavor => candidateSuffix.startsWith(flavor))) {
      targetFlavor = candidateSuffix;
    }
  }

  const validCandidates = tags.filter(tag => {
    if (tag === currentTag) return false;
    if (PRERELEASE_REGEX && PRERELEASE_REGEX.test(tag)) return false;

    if (targetFlavor) {
      return tag.toLowerCase().endsWith(`-${targetFlavor}`);
    } else {
      const tagLower = tag.toLowerCase();
      return !KNOWN_FLAVORS.some(flavor => tagLower.includes(`-${flavor}`));
    }
  });

  return validCandidates.slice(0, 12);
}

app.get('/api/docker/registry/tags', async (req, res) => {
  try {
    const rawImage = String(req.query.image || '').trim();
    const currentTag = String(req.query.currentTag || '').trim();
    const includeBeta = req.query.includeBeta === 'true';
    const includeDev = req.query.includeDev === 'true';

    if (!rawImage || !_isValidImageTag(rawImage)) {
      return res.status(400).json({ error: 'Valid Docker image repository is required.' });
    }

    if (currentTag && !_isValidImageTag(currentTag)) {
      return res.status(400).json({ error: 'Invalid current tag format.' });
    }

    const ssh = _resolveSsh();
    const tags = await fetchRegistryTags(ssh, rawImage, currentTag, { includeBeta, includeDev });
    res.json({ success: true, tags });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/docker/images/unused', async (req, res) => {
  try {
    const ssh = _resolveSsh();
    if (!ssh) return res.status(400).json({ error: 'No active SSH session detected.' });

    // 1. Fetch images using explicit custom delimiter to prevent column splitting bugs
    const rawImages = await _runSshCmd(ssh, 'docker images --no-trunc --format "{{.ID}}---BCC---{{.Repository}}---BCC---{{.Tag}}---BCC---{{.Size}}---BCC---{{.CreatedAt}}"').catch(() => '');

    // 2. Fetch every image SHA referenced by running and stopped containers
    const inspectRaw = await _runSshCmd(ssh, 'docker inspect --format "{{.Image}}" $(docker ps -aq) 2>/dev/null || true').catch(() => '');
    const psRaw = await _runSshCmd(ssh, 'docker ps -a --format "{{.Image}}" 2>/dev/null || true').catch(() => '');

    const usedSet = new Set();
    const NL = String.fromCharCode(10);

    inspectRaw.split(NL).forEach(line => {
      const val = line.trim();
      if (!val) return;
      usedSet.add(val);
      const clean = val.replace(/^sha256:/, '');
      usedSet.add(clean);
      usedSet.add(clean.substring(0, 12));
    });

    psRaw.split(NL).forEach(line => {
      const val = line.trim();
      if (!val) return;
      usedSet.add(val);
      const clean = val.replace(/^sha256:/, '');
      usedSet.add(clean);
      usedSet.add(clean.substring(0, 12));
    });

    const unused = [];
    rawImages.split(NL).forEach(line => {
      const cleanLine = line.trim();
      if (!cleanLine) return;

      const parts = cleanLine.split('---BCC---');
      const rawId = (parts[0] || '').trim();
      const repo = (parts[1] || '').trim();
      const tag = (parts[2] || '').trim();
      const size = (parts[3] || '').trim();
      const created = (parts[4] || '').trim();

      const fullHex = rawId.replace(/^sha256:/, '');
      const shortId = fullHex.substring(0, 12);
      const isDangling = repo === '<none>' || tag === '<none>';
      const tagRef = (!isDangling && repo && tag) ? (repo + ':' + tag) : '';

      // Check if this image ID or tag is actively bound to any container
      const inUse = usedSet.has(rawId) ||
                    usedSet.has(fullHex) ||
                    usedSet.has(shortId) ||
                    (tagRef && usedSet.has(tagRef));

      if (!inUse) {
        unused.push({
          id: shortId,
          fullId: fullHex,
          repository: repo || '<none>',
          tag: tag || '<none>',
          targetRef: tagRef || shortId,
          size: size || '0B',
          created: created || '',
          dangling: isDangling
        });
      }
    });

    res.json({ images: unused, total: unused.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/docker/images/prune', async (req, res) => {
  try {
    const ssh = _resolveSsh();
    if (!ssh) return res.status(400).json({ error: 'No active SSH session detected.' });

    const selected = Array.isArray(req.body && req.body.imageIds) ? req.body.imageIds : [];

    // Selective removal of chosen image IDs/tags
    if (selected.length > 0) {
      const safeTargets = selected.filter(id => _isValidContainerId(id) || _isValidImageTag(id));
      if (safeTargets.length === 0) return res.status(400).json({ error: 'No valid image identifiers provided.' });
      const cmd = `docker rmi ${safeTargets.map(_shQuote).join(' ')}`;
      const output = await _runSshCmd(ssh, cmd);
      return res.json({ success: true, output });
    }

    // Full prune fallback
    const pruneAll = req.body && req.body.all === true;
    const pruneCmd = pruneAll ? 'docker image prune -a -f' : 'docker image prune -f';
    const output = await _runSshCmd(ssh, pruneCmd);

    res.json({ success: true, output });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Silent Pre-Flight Probe to detect container shell without OCI terminal stderr errors
app.get('/api/docker/containers/:id/probe-shell', async (req, res) => {
  try {
    const containerId = String(req.params.id || '').replace(/^\//, '').trim();
    if (!_isValidContainerId(containerId)) {
      return res.status(400).json({ error: 'Invalid container identifier format.' });
    }
    const ssh = typeof _resolveSsh === 'function' ? _resolveSsh() : null;
    const safeShells = ['/bin/bash', '/usr/bin/bash', '/bin/ash', '/usr/bin/ash', '/bin/sh'];
    const cleanId = typeof _shQuote === 'function' ? _shQuote(containerId) : ("'" + containerId.replace(/'/g, "'\\''") + "'");
    const probeCmd = 'docker exec ' + cleanId + ' sh -c ' + (typeof _shQuote === 'function' ? _shQuote('command -v bash || command -v ash || echo /bin/sh') : "'command -v bash || command -v ash || echo /bin/sh'") + ' 2>/dev/null';
    const rawOutput = await _bccDockerExec(ssh, probeCmd);
    const detected = String(rawOutput || '').trim().split('\n')[0].trim();
    const shell = safeShells.includes(detected) ? detected : '/bin/sh';
    res.json({ shell });
  } catch (err) {
    res.json({ shell: '/bin/sh' });
  }
});

app.get('/api/docker/containers/:id/edit-config', async (req, res) => {
  try {
    const containerId = String(req.params.id).replace(/^\//, '').trim();
    if (!_isValidContainerId(containerId)) {
      return res.status(400).json({ error: 'Invalid container identifier format.' });
    }

    const ssh = _resolveSsh();
    if (!ssh) return res.status(400).json({ error: 'No active SSH session detected.' });
    const cfg = await _getContainerConfig(ssh, containerId);
    res.json(cfg);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/docker/containers/:id/deploy', async (req, res) => {
  try {
    const containerId = String(req.params.id).replace(/^\//, '').trim();
    if (!_isValidContainerId(containerId)) {
      return res.status(400).json({ error: 'Invalid container identifier format.' });
    }

    const newImage = String((req.body && req.body.newImage) || '').trim();
    if (!_isValidImageTag(newImage)) {
      return res.status(400).json({ error: 'Invalid Docker image tag format.' });
    }

    const ssh = _resolveSsh();
    if (!ssh) return res.status(400).json({ error: 'No active SSH session detected.' });

    const depId = 'dep_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const origConfig = await _getContainerConfig(ssh, containerId);

    const safeEnv = Array.isArray(req.body && req.body.env)
      ? req.body.env.filter(e => e && e.key && _SAFE_ENV_KEY_REGEX.test(String(e.key).trim()))
      : origConfig.env;

    const safePorts = Array.isArray(req.body && req.body.ports)
      ? req.body.ports.map(p => ({
          hostPort: parseInt(p.hostPort, 10),
          containerPort: parseInt(p.containerPort, 10),
          protocol: p.protocol === 'udp' ? 'udp' : 'tcp',
          hostIp: (p.hostIp && _SAFE_IPV4_REGEX.test(p.hostIp)) ? p.hostIp : '0.0.0.0'
        })).filter(p => p.hostPort > 0 && p.hostPort <= 65535 && p.containerPort > 0 && p.containerPort <= 65535)
      : origConfig.ports;

    const safeBinds = Array.isArray(req.body && req.body.binds)
      ? req.body.binds.filter(b => b && b.source && b.destination)
      : origConfig.binds;

    // --- INSIDE POST /api/docker/containers/:id/deploy ---
    const rawUser = (req.body && req.body.user !== undefined)
      ? String(req.body.user || '').trim()
      : (origConfig.user || '');
    if (rawUser && !_SAFE_DOCKER_USER_REGEX.test(rawUser)) {
      return res.status(400).json({ error: 'Invalid container user format. Use UID, UID:GID, or user:group (e.g. 1000:1000).' });
    }

    const merged = {
      ...origConfig,
      user: rawUser,
      env: safeEnv,
      ports: safePorts,
      binds: safeBinds,
      restartPolicy: ['always', 'unless-stopped', 'on-failure'].includes(req.body && req.body.restartPolicy) ? req.body.restartPolicy : origConfig.restartPolicy,
      privileged: (req.body && req.body.privileged !== undefined) ? !!req.body.privileged : origConfig.privileged
    };

    _activeDeployments.set(depId, {
      id: depId,
      containerId,
      ssh,
      config: merged,
      newImage,
      scanWithGrype: !!(req.body && req.body.scanWithGrype),
      overrideResolve: null
    });

    res.json({ deploymentId: depId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/docker/recreate/stream/:depId', (req, res) => {
  const cleanDepId = String(req.params.depId || '').trim();
  if (!_SAFE_ID_REGEX.test(cleanDepId)) {
    return res.status(400).send('Invalid deployment identifier.');
  }

  const dep = _activeDeployments.get(cleanDepId);
  if (!dep) return res.status(404).send('Deployment expired or not found.');

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const emit = (step, status, message, extra = {}) => {
    res.write(`data: ${JSON.stringify({ step, status, message, ...extra })}\n\n`);
  };

  (async () => {
    const ssh = dep.ssh;
    const cfg = dep.config;
    const img = dep.newImage;
    const backupName = `${cfg.name}_rollback_tmp`;

    try {
      emit('pull', 'in_progress', `Pulling ${img} on host...`);
      await _runSshCmd(ssh, `docker pull ${_shQuote(img)}`);
      emit('pull', 'completed', `Image ${img} pulled successfully.`);

      if (dep.scanWithGrype) {
        emit('scan', 'in_progress', 'Running Grype vulnerability check...');
        const scan = await _scanImageWithGrype(ssh, img);
        if (!scan.passed) {
          emit('scan', 'soft_blocked', 'Vulnerabilities detected. Awaiting decision.', {
            cveCounts: scan.counts,
            flaggedCves: scan.flaggedCves
          });

          const approved = await new Promise(resolve => { dep.overrideResolve = resolve; });
          if (!approved) {
            emit('scan', 'aborted', 'Deployment aborted. Purging pulled image...');
            await _runSshCmd(ssh, `docker rmi ${_shQuote(img)}`).catch(() => {});
            emit('pipeline', 'aborted', 'Cancelled safely. Original container remains untouched.');
            return;
          }
          emit('scan', 'completed', 'Vulnerabilities overridden by user. Proceeding.');
        } else {
          emit('scan', 'completed', 'Security gate passed cleanly (No Med/High/Crit CVEs).');
        }
      } else {
        emit('scan', 'skipped', 'Vulnerability scan bypassed (Direct update).');
      }

      emit('swap', 'in_progress', `Renaming ${cfg.name} -> ${backupName}...`);
      await _runSshCmd(ssh, `docker rename ${_shQuote(cfg.name)} ${_shQuote(backupName)}`);

      emit('swap', 'in_progress', 'Stopping original instance...');
      await _runSshCmd(ssh, `docker stop ${_shQuote(backupName)}`);

      emit('swap', 'in_progress', 'Releasing static IP leases from backup instance...');
      for (const net of cfg.networks) {
        if (net.name !== 'bridge' && _SAFE_ID_REGEX.test(net.name)) {
          await _runSshCmd(ssh, `docker network disconnect ${_shQuote(net.name)} ${_shQuote(backupName)}`).catch(() => {});
        }
      }

      emit('swap', 'in_progress', 'Creating new container instance with preserved network configuration...');
      await _runSshCmd(ssh, _buildCreateCmd(cfg, img));

      if (cfg.secondaryNetworks && cfg.secondaryNetworks.length > 0) {
        for (const net of cfg.secondaryNetworks) {
          if (_SAFE_ID_REGEX.test(net.name)) {
            emit('swap', 'in_progress', `Connecting network ${net.name}...`);
            const ipArg = (net.ipv4 && net.name !== 'bridge' && _SAFE_IPV4_REGEX.test(net.ipv4)) ? `--ip ${net.ipv4}` : '';
            await _runSshCmd(ssh, `docker network connect ${ipArg} ${_shQuote(net.name)} ${_shQuote(cfg.name)}`);
          }
        }
      }

      emit('swap', 'in_progress', 'Starting new container...');
      await _runSshCmd(ssh, `docker start ${_shQuote(cfg.name)}`);
      emit('swap', 'completed', 'Container started. Running 10s health watchdog.');

      for (let sec = 1; sec <= 10; sec++) {
        await new Promise(r => setTimeout(r, 1000));
        emit('watchdog', 'in_progress', `Monitoring container health (${11 - sec}s remaining)...`, { remaining: 10 - sec });

        const rawSt = await _runSshCmd(ssh, `docker inspect ${_shQuote(cfg.name)}`);
        const [st] = JSON.parse(rawSt);
        const running = st && st.State && st.State.Running;
        const restarting = st && st.State && st.State.Restarting;
        const code = st && st.State ? st.State.ExitCode : -1;

        if (!running || restarting || code !== 0) {
          emit('watchdog', 'failed', `Container crashed at second ${sec} (Exit Code: ${code}). Rolling back...`);
          let logs = '';
          try { logs = await _runSshCmd(ssh, `docker logs --tail 40 ${_shQuote(cfg.name)} 2>&1 || true`); } catch (_) {}

          await _runSshCmd(ssh, `docker rm -f ${_shQuote(cfg.name)}`).catch(() => {});

          for (const net of cfg.networks) {
            if (net.name !== 'bridge' && _SAFE_ID_REGEX.test(net.name)) {
              const ipArg = (net.ipv4 && _SAFE_IPV4_REGEX.test(net.ipv4)) ? `--ip ${net.ipv4}` : '';
              await _runSshCmd(ssh, `docker network connect ${ipArg} ${_shQuote(net.name)} ${_shQuote(backupName)}`).catch(() => {});
            }
          }

          await _runSshCmd(ssh, `docker start ${_shQuote(backupName)}`);
          await _runSshCmd(ssh, `docker rename ${_shQuote(backupName)} ${_shQuote(cfg.name)}`);

          throw new Error(`Container failed 10s health check (Exit code ${code}). Original container and network configuration restored.\n\nCrash Logs:\n${logs}`);
        }
      }

      emit('watchdog', 'completed', '10-second stability check verified.');
      await _runSshCmd(ssh, `docker rm ${_shQuote(backupName)}`).catch(() => {});
      emit('pipeline', 'completed', 'Update completed successfully!');
    } catch (err) {
      emit('pipeline', 'failed', err.message);
    } finally {
      _activeDeployments.delete(cleanDepId);
      res.end();
    }
  })();
});

app.post('/api/docker/recreate/:depId/decision', (req, res) => {
  const cleanDepId = String(req.params.depId || '').trim();
  const dep = _activeDeployments.get(cleanDepId);
  if (!dep || !dep.overrideResolve) {
    return res.status(404).json({ error: 'No deployment awaiting decision.' });
  }
  dep.overrideResolve(req.body && req.body.decision === 'proceed');
  res.json({ ok: true });
});

// ============================================================================
// SCHEDULED CONTAINER RESTARTS (HOST CRONTAB MANAGER)
// ============================================================================
function _validateCronExpression(expr) {
  const clean = String(expr || '').trim().replace(/\s+/g, ' ');
  const parts = clean.split(' ');
  if (parts.length !== 5) return { valid: false, error: 'Cron expression must have exactly 5 fields (min hour day month weekday).' };

  const bounds = [
    { name: 'Minute', min: 0, max: 59 },
    { name: 'Hour', min: 0, max: 23 },
    { name: 'Day of Month', min: 1, max: 31 },
    { name: 'Month', min: 1, max: 12 },
    { name: 'Day of Week', min: 0, max: 7 }
  ];

  const fieldRegex = /^(\*|[0-9]{1,2}(-[0-9]{1,2})?(\/[0-9]{1,2})?|\*\/[0-9]{1,2})(,(\*|[0-9]{1,2}(-[0-9]{1,2})?(\/[0-9]{1,2})?|\*\/[0-9]{1,2}))*$/;

  for (let i = 0; i < 5; i++) {
    const field = parts[i];
    const b = bounds[i];
    if (!fieldRegex.test(field)) {
      return { valid: false, error: `Invalid syntax in ${b.name} field ("${field}").` };
    }
    const nums = field.match(/[0-9]+/g) || [];
    for (const nStr of nums) {
      const n = parseInt(nStr, 10);
      if (field.includes('/' + nStr) && n === 0) {
        return { valid: false, error: `Step interval cannot be 0 in ${b.name} field.` };
      }
      if (!field.includes('/' + nStr) && (n < b.min || n > b.max)) {
        return { valid: false, error: `${b.name} value ${n} is out of range (${b.min}-${b.max}).` };
      }
    }
  }

  return { valid: true, cron: clean };
}

app.get('/api/docker/schedules', async (req, res) => {
  try {
    const ssh = _resolveSsh();
    if (!ssh) return res.status(400).json({ error: 'No active SSH session detected.' });

    const probeCmd = 'date +"%Z (%z) — %H:%M" 2>/dev/null; echo "___BCC_CRON_SEP___"; crontab -l 2>/dev/null || true';
    const raw = await _bccDockerExec(ssh, probeCmd);
    const [hostTimePart, cronPart] = raw.split('___BCC_CRON_SEP___');
    const hostTime = (hostTimePart || '').trim() || 'Unknown';
    const schedules = {};

    (cronPart || '').split('\n').forEach(line => {
      const trimmed = line.trim();
      const markerIdx = trimmed.indexOf('# BASTIONCC_RESTART:');
      if (markerIdx !== -1 && !trimmed.startsWith('#')) {
        const containerName = trimmed.slice(markerIdx + '# BASTIONCC_RESTART:'.length).trim();
        const tokens = trimmed.split(/\s+/);
        if (tokens.length >= 6 && _isValidContainerId(containerName)) {
          schedules[containerName] = {
            cron: tokens.slice(0, 5).join(' ')
          };
        }
      }
    });

    res.json({ success: true, schedules, hostTime });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/docker/schedules/:id', async (req, res) => {
  try {
    const containerId = String(req.params.id || '').replace(/^\//, '').trim();
    if (!_isValidContainerId(containerId)) {
      return res.status(400).json({ error: 'Invalid container identifier format.' });
    }

    const check = _validateCronExpression(req.body && req.body.cron);
    if (!check.valid) {
      return res.status(400).json({ error: check.error });
    }

    const ssh = _resolveSsh();
    if (!ssh) return res.status(400).json({ error: 'No active SSH session detected.' });

    const marker = `# BASTIONCC_RESTART:${containerId}`;
    const qMarker = _shQuote(marker);
    const qContainer = _shQuote(containerId);
    const qCron = _shQuote(check.cron);

    const updateCmd = `
      if ! command -v crontab >/dev/null 2>&1; then
        echo "crontab utility is not installed on this host." >&2
        exit 1
      fi
      DOCKER_BIN=$(command -v docker 2>/dev/null || echo "/usr/bin/docker")
      NEW_ENTRY=${qCron}" $DOCKER_BIN restart "${qContainer}" >/dev/null 2>&1 "${qMarker}
      { crontab -l 2>/dev/null | grep -vF ${qMarker} || true; echo "$NEW_ENTRY"; } | crontab -
    `;

    await _runSshCmd(ssh, updateCmd);
    res.json({ success: true, container: containerId, cron: check.cron });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/docker/schedules/:id', async (req, res) => {
  try {
    const containerId = String(req.params.id || '').replace(/^\//, '').trim();
    if (!_isValidContainerId(containerId)) {
      return res.status(400).json({ error: 'Invalid container identifier format.' });
    }

    const ssh = _resolveSsh();
    if (!ssh) return res.status(400).json({ error: 'No active SSH session detected.' });

    const marker = `# BASTIONCC_RESTART:${containerId}`;
    const qMarker = _shQuote(marker);
    const removeCmd = `
      EXISTING=$(crontab -l 2>/dev/null || true)
      if [ -n "$EXISTING" ]; then
        FILTERED=$(printf '%s\n' "$EXISTING" | grep -vF ${qMarker} || true)
        if [ -z "$FILTERED" ]; then
          crontab -r 2>/dev/null || printf '' | crontab -
        else
          printf '%s\n' "$FILTERED" | crontab -
        fi
      fi
    `;

    await _runSshCmd(ssh, removeCmd);
    res.json({ success: true, container: containerId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// DOCKER VOLUME INSPECTOR (ANONYMOUS, SUBFOLDER & ORPHANED VOLUME MANAGER)
// ============================================================================
const _VOLUMES_BASE_DIR = '/var/lib/docker/volumes';
const _ANONYMOUS_VOL_REGEX = /^[a-f0-9]{64}$/i;

function _normalizeVolumeDir(rawDir) {
  if (typeof rawDir !== 'string' || rawDir.includes('\0')) return null;
  const trimmed = rawDir.trim();
  if (!trimmed.startsWith(_VOLUMES_BASE_DIR + '/')) return null;
  if (!/^\/[a-zA-Z0-9_./-]+$/.test(trimmed)) return null;
  const norm = path.posix.normalize(trimmed);
  if (!norm.startsWith(_VOLUMES_BASE_DIR + '/')) return null;
  const rel = norm.slice(_VOLUMES_BASE_DIR.length + 1);
  if (!rel || rel === 'metadata.db' || rel === 'backingFsBlockDev') return null;
  return norm;
}

async function _collectContainerVolumeAttachments(ssh) {
  const inspectCmd = [
    'export PATH="$PATH:/usr/local/bin:/usr/bin:/bin:/snap/bin";',
    'CID=$(docker ps -aq 2>/dev/null);',
    '[ -n "$CID" ] && docker inspect $CID --format',
    '\'{{$cName := .Name}}{{$cStatus := .State.Status}}{{$cRun := .State.Running}}{{range .Mounts}}{{$cName}}===BCC==={{$cStatus}}===BCC==={{$cRun}}===BCC==={{.Type}}===BCC==={{.Name}}===BCC==={{.Source}}===BCC==={{.Destination}}{{"\\n"}}{{end}}\'',
    '2>/dev/null || true'
  ].join(' ');

  const raw = await _bccDockerExec(ssh, inspectCmd);
  const attachments = [];

  raw.split('\n').forEach(line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const parts = trimmed.split('===BCC===');
    if (parts.length < 7) return;

    const containerName = (parts[0] || '').replace(/^\//, '').trim();
    const status = (parts[1] || 'unknown').trim();
    const running = (parts[2] || '').trim() === 'true';
    const mountType = (parts[3] || '').trim();
    const volName = (parts[4] || '').trim();
    const source = (parts[5] || '').trim();
    const destination = (parts[6] || '').trim();

    if (!containerName) return;
    if (mountType === 'volume' || source.startsWith(_VOLUMES_BASE_DIR + '/')) {
      attachments.push({
        container: containerName,
        status,
        running,
        volName,
        source: source ? path.posix.normalize(source) : '',
        destination
      });
    }
  });

  return attachments;
}

function _matchVolumeAttachments(volDir, dataDir, leafName, folder, attachments) {
  const seen = new Set();
  const matched = [];

  for (const att of attachments) {
    const bySource =
      att.source === dataDir ||
      att.source === volDir ||
      (att.source && att.source.startsWith(volDir + '/'));
    const byName = !folder && att.volName && att.volName === leafName;

    if (bySource || byName) {
      const key = `${att.container}:${att.destination}`;
      if (!seen.has(key)) {
        seen.add(key);
        matched.push({
          container: att.container,
          status: att.status,
          running: att.running,
          destination: att.destination
        });
      }
    }
  }

  return matched;
}

app.get('/api/docker/volumes/inspect', async (req, res) => {
  try {
    const ssh = _resolveSsh();
    if (!ssh) return res.status(400).json({ error: 'No active SSH session detected.' });

    const attachments = await _collectContainerVolumeAttachments(ssh);

    const scanScript = `
      export PATH="$PATH:/usr/local/bin:/usr/bin:/bin:/snap/bin"
      SUDO=""
      if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
        SUDO="sudo -n"
      fi

      if [ -d "/var/lib/docker/volumes" ]; then
        $SUDO find /var/lib/docker/volumes -mindepth 2 -maxdepth 4 -type d -name "_data" 2>/dev/null | while IFS= read -r DATA_DIR; do
          VOL_DIR=$(dirname "$DATA_DIR")
          MTIME=$($SUDO find "$DATA_DIR" -printf '%T@\n' 2>/dev/null | sort -nr | head -n 1 | cut -d. -f1)
          [ -z "$MTIME" ] && MTIME=$($SUDO stat -c '%Y' "$DATA_DIR" 2>/dev/null || $SUDO stat -c '%Y' "$VOL_DIR" 2>/dev/null || echo 0)
          SIZE_BYTES=$($SUDO du -sb "$DATA_DIR" 2>/dev/null | cut -f1 || echo 0)
          printf '%s===BCC===%s===BCC===%s===BCC===%s\n' "$VOL_DIR" "$DATA_DIR" "$MTIME" "$SIZE_BYTES"
        done
      fi
      echo "___BCC_VOL_LS___"
      docker volume ls --format '{{.Name}}===BCC==={{.Driver}}' 2>/dev/null || true
    `;

    const rawOut = await _bccDockerExec(ssh, scanScript);
    const [diskPart, lsPart] = rawOut.split('___BCC_VOL_LS___');

    const registeredSet = new Set();
    (lsPart || '').split('\n').forEach(line => {
      const [name] = line.trim().split('===BCC===');
      if (name && name.trim()) registeredSet.add(name.trim());
    });

    const volumes = [];
    const seenDirs = new Set();

    (diskPart || '').split('\n').forEach(line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const parts = trimmed.split('===BCC===');
      if (parts.length < 4) return;

      const volDir = _normalizeVolumeDir(parts[0]);
      if (!volDir || seenDirs.has(volDir)) return;
      seenDirs.add(volDir);

      const dataDir = path.posix.normalize(parts[1] || `${volDir}/_data`);
      const mtimeSec = parseInt(parts[2], 10) || 0;
      const sizeBytes = parseInt(parts[3], 10) || 0;

      const relPath = volDir.slice(_VOLUMES_BASE_DIR.length + 1);
      const slashIdx = relPath.lastIndexOf('/');
      const folder = slashIdx !== -1 ? relPath.slice(0, slashIdx) : '';
      const leafName = slashIdx !== -1 ? relPath.slice(slashIdx + 1) : relPath;
      const isAnonymous = _ANONYMOUS_VOL_REGEX.test(leafName);
      const isDockerManaged = !folder && registeredSet.has(leafName);
      const attachedTo = _matchVolumeAttachments(volDir, dataDir, leafName, folder, attachments);

      volumes.push({
        volDir,
        dataDir,
        relPath,
        name: leafName,
        folder,
        isAnonymous,
        isDockerManaged,
        isAttached: attachedTo.length > 0,
        attachedTo,
        lastModifiedMs: mtimeSec > 0 ? mtimeSec * 1000 : null,
        sizeBytes
      });
    });

    // Sort unreferenced volumes first, then newest modified first
    volumes.sort((a, b) => {
      if (a.isAttached !== b.isAttached) return a.isAttached ? 1 : -1;
      return (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0);
    });

    res.json({ success: true, volumes });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/docker/volumes/delete', async (req, res) => {
  try {
    const ssh = _resolveSsh();
    if (!ssh) return res.status(400).json({ error: 'No active SSH session detected.' });

    const targets = Array.isArray(req.body && req.body.volumes) ? req.body.volumes : [];
    if (targets.length === 0) {
      return res.status(400).json({ error: 'No volumes selected for deletion.' });
    }

    // Re-verify live container mounts immediately before deleting anything
    const liveAttachments = await _collectContainerVolumeAttachments(ssh);
    const blocked = [];
    const safeToDelete = [];

    for (const rawTarget of targets) {
      const volDir = _normalizeVolumeDir(rawTarget);
      if (!volDir) continue;

      const dataDir = `${volDir}/_data`;
      const relPath = volDir.slice(_VOLUMES_BASE_DIR.length + 1);
      const slashIdx = relPath.lastIndexOf('/');
      const folder = slashIdx !== -1 ? relPath.slice(0, slashIdx) : '';
      const leafName = slashIdx !== -1 ? relPath.slice(slashIdx + 1) : relPath;

      const attached = _matchVolumeAttachments(volDir, dataDir, leafName, folder, liveAttachments);
      if (attached.length > 0) {
        blocked.push({
          relPath,
          containers: attached.map(a => a.container)
        });
      } else {
        safeToDelete.push({ volDir, leafName, folder, relPath });
      }
    }

    if (blocked.length > 0 && safeToDelete.length === 0) {
      const detail = blocked.map(b => `${b.relPath} (attached to ${b.containers.join(', ')})`).join('; ');
      return res.status(409).json({
        error: `Deletion blocked — volume is currently attached to a container: ${detail}`
      });
    }

    let deletedCount = 0;
    for (const item of safeToDelete) {
      const qVolDir = _shQuote(item.volDir);
      const qLeaf = _shQuote(item.leafName);
      const rmCmd = !item.folder && _isValidContainerId(item.leafName)
        ? `
          export PATH="$PATH:/usr/local/bin:/usr/bin:/bin:/snap/bin"
          SUDO=""
          if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then SUDO="sudo -n"; fi
          docker volume rm ${qLeaf} >/dev/null 2>&1 || $SUDO rm -rf -- ${qVolDir}
        `
        : `
          SUDO=""
          if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then SUDO="sudo -n"; fi
          $SUDO rm -rf -- ${qVolDir}
        `;
      await _runSshCmd(ssh, rmCmd);
      deletedCount++;
    }

    res.json({
      success: true,
      deletedCount,
      skippedAttached: blocked.length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* BASTIONCC_V198_BACKEND_END */

const { version } = require('../package.json');
server.listen(PORT, '0.0.0.0', () => console.log(`BastionCC v${version} Ready on port ${PORT}`));
