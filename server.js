const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const pidusage = require('pidusage');
const multer = require('multer');
const extract = require('extract-zip');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const botsDir = path.join(__dirname, 'bots');
const sitesDir = path.join(__dirname, 'sites');
const apisDir = path.join(__dirname, 'apis');
const bots = {};

if (!fs.existsSync(botsDir)) fs.mkdirSync(botsDir);
if (!fs.existsSync('temp_uploads')) fs.mkdirSync('temp_uploads');
if (!fs.existsSync(sitesDir)) fs.mkdirSync(sitesDir);
if (!fs.existsSync(apisDir)) fs.mkdirSync(apisDir);

const upload = multer({ dest: 'temp_uploads/' });

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/bot/:botName', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'bot.html'));
});

fs.readdirSync(sitesDir).forEach(site => {
    const sitePath = path.join(sitesDir, site);
    if (fs.statSync(sitePath).isDirectory()) {
        app.use(`/site/${site}`, express.static(sitePath));
    }
});

fs.readdirSync(apisDir).forEach(api => {
    const apiPath = path.join(apisDir, api);
    const routerPath = path.join(apiPath, 'index.js');
    if (fs.existsSync(routerPath)) {
        const router = require(routerPath);
        app.use(`/api/${api}`, router);
    }
});

app.post('/upload', upload.single('botFile'), async (req, res) => {
    if (!req.file) return res.status(400).send('Nenhum arquivo enviado');

    const originalName = req.file.originalname;
    const ext = path.extname(originalName).toLowerCase();
    const botName = path.basename(originalName, ext);
    const destPath = path.join(botsDir, botName);

    try {
        if (ext === '.zip') {
            await extract(req.file.path, { dir: destPath });
        } else if (ext === '.js') {
            fs.mkdirSync(destPath);
            fs.copyFileSync(req.file.path, path.join(destPath, 'index.js'));
        } else {
            return res.status(400).send('Formato não suportado.');
        }

        fs.unlinkSync(req.file.path);
        startBot(botName);
        return res.redirect('/?enviado=1');
    } catch (err) {
        console.error('Erro ao processar o bot:', err);
        return res.status(500).send('Erro interno.');
    }
});

function startBot(botName) {
    const botPath = path.join(botsDir, botName);
    const packageJsonPath = path.join(botPath, 'package.json');

    if (fs.existsSync(packageJsonPath)) {
        console.log(`📦 Instalando dependências de ${botName}...`);
        const install = spawn('npm', ['install'], { cwd: botPath, shell: true });

        install.stdout.on('data', data => {
            console.log(`[${botName}] npm: ${data.toString()}`);
        });

        install.stderr.on('data', data => {
            console.error(`[${botName}] npm error: ${data.toString()}`);
        });

        install.on('close', (code) => {
            if (code !== 0) {
                console.error(`❌ Falha ao instalar dependências de ${botName}`);
                return;
            }

            console.log(`✅ Dependências instaladas para ${botName}, iniciando...`);

            const botProcess = spawn('node', ['index.js'], { cwd: botPath, shell: true });

            bots[botName] = {
                process: botProcess,
                startTime: Date.now(),
                logs: []
            };

            botProcess.stdout.on('data', (data) => {
                const log = data.toString();
                bots[botName].logs.push(log);
                io.emit('log', { bot: botName, log });
            });

            botProcess.stderr.on('data', (data) => {
                const log = `ERROR: ${data.toString()}`;
                bots[botName].logs.push(log);
                io.emit('log', { bot: botName, log });
            });

            botProcess.on('close', () => {
                io.emit('status', { bot: botName, status: 'offline' });
                console.log(`🔴 Bot ${botName} finalizado.`);
            });
        });
    } else {
        console.warn(`⚠️ Nenhum package.json encontrado para ${botName}, não foi possível iniciar.`);
    }
}

fs.readdir(botsDir, (err, files) => {
    if (err) {
        console.error("Erro ao ler pasta bots.", err);
        process.exit(1);
    }

    files.forEach(file => {
        const botPath = path.join(botsDir, file);
        if (fs.statSync(botPath).isDirectory()) {
            startBot(file);
        }
    });
});

setInterval(() => {
    Object.keys(bots).forEach(botName => {
        if (bots[botName].process && !bots[botName].process.killed) {
            pidusage(bots[botName].process.pid, (err, stats) => {
                if (err) return console.error(err);
                io.emit('stats', {
                    bot: botName,
                    cpu: stats.cpu.toFixed(2),
                    memory: (stats.memory / 1024 / 1024).toFixed(2),
                    uptime: ((Date.now() - bots[botName].startTime) / 1000).toFixed(0)
                });
            });
        }
    });
}, 5000);

io.on('connection', (socket) => {
    console.log('🟢 Novo usuário conectado');

    socket.emit('initial_bots', Object.keys(bots).map(botName => ({
        name: botName
    })));

    
    const availableSites = fs.readdirSync(sitesDir).filter(site => {
        return fs.statSync(path.join(sitesDir, site)).isDirectory();
    });
    socket.emit('initial_sites', availableSites);

    
    const availableApis = fs.readdirSync(apisDir).filter(api => {
        return fs.statSync(path.join(apisDir, api)).isDirectory();
    });
    socket.emit('initial_apis', availableApis);

    socket.on('get_bot_details', (botName) => {
        if (bots[botName]) {
            socket.emit('bot_details', {
                name: botName,
                logs: bots[botName].logs
            });
        }
    });

    socket.on('restart_bot', (botName) => {
        if (bots[botName] && bots[botName].process) {
            bots[botName].process.kill();
        }
        startBot(botName);
    });

    socket.on('stop_bot', (botName) => {
        if (bots[botName] && bots[botName].process) {
            bots[botName].process.kill();
        }
    });
});

server.listen(3000, () => {
    console.log('🚀 Servidor online em http://localhost:3000');
});
