import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

export type LocalWhisperStatus = 'stopped' | 'starting' | 'running' | 'error';

export interface LocalWhisperConfig {
    serverPath: string;
    modelPath: string;
    port: number;
    threads: number;
    language?: string;
}

export interface LocalWhisperDeps {
    spawnFn?: typeof spawn;
    existsSyncFn?: typeof fs.existsSync;
    fetchFn?: typeof fetch;
    startupTimeoutMs?: number;
    pollIntervalMs?: number;
}

function defaultHttpHealthCheck(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { timeout: 1000 }, (res) => {
            res.resume();
            resolve();
        });
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy(new Error('health check timeout'));
        });
    });
}

export class LocalWhisperManager {
    private process: ChildProcess | null = null;
    private status: LocalWhisperStatus = 'stopped';
    private activeConfigKey = '';
    private lastError = '';
    private deps: {
        spawnFn: typeof spawn;
        existsSyncFn: typeof fs.existsSync;
        fetchFn?: typeof fetch;
        startupTimeoutMs: number;
        pollIntervalMs: number;
    };

    constructor(deps: LocalWhisperDeps = {}) {
        this.deps = {
            spawnFn: deps.spawnFn ?? spawn,
            existsSyncFn: deps.existsSyncFn ?? fs.existsSync,
            fetchFn: deps.fetchFn,
            startupTimeoutMs: deps.startupTimeoutMs ?? 45000,
            pollIntervalMs: deps.pollIntervalMs ?? 250,
        };
    }

    getStatus(): LocalWhisperStatus {
        return this.status;
    }

    getLastError(): string {
        return this.lastError;
    }

    isRunning(): boolean {
        return this.process !== null && this.status === 'running';
    }

    buildArgs(config: LocalWhisperConfig): string[] {
        const port = Number.isFinite(config.port) && config.port > 0 ? Math.floor(config.port) : 8080;
        const threads =
            Number.isFinite(config.threads) && config.threads > 0 ? Math.floor(config.threads) : 4;

        const args = [
            '--host',
            '127.0.0.1',
            '--port',
            String(port),
            '-m',
            config.modelPath,
            '-t',
            String(threads),
        ];

        const lang = (config.language || '').trim() || 'auto';
        args.push('-l', lang);

        return args;
    }

    private getConfigKey(config: LocalWhisperConfig): string {
        return [
            config.serverPath.trim(),
            config.modelPath.trim(),
            String(config.port || 8080),
            String(config.threads || 4),
            (config.language || '').trim(),
        ].join('|');
    }

    async start(config: LocalWhisperConfig): Promise<void> {
        const serverPath = config.serverPath.trim();
        const modelPath = config.modelPath.trim();
        const port = Number.isFinite(config.port) && config.port > 0 ? Math.floor(config.port) : 8080;

        if (!serverPath) {
            this.status = 'error';
            this.lastError = 'Whisper.cpp server executable path is not configured.';
            throw new Error(this.lastError);
        }
        if (!this.deps.existsSyncFn(serverPath)) {
            this.status = 'error';
            this.lastError = `Whisper.cpp server executable not found: ${serverPath}`;
            throw new Error(this.lastError);
        }
        if (!modelPath) {
            this.status = 'error';
            this.lastError = 'Whisper.cpp model (.bin) path is not configured.';
            throw new Error(this.lastError);
        }
        if (!this.deps.existsSyncFn(modelPath)) {
            this.status = 'error';
            this.lastError = `Whisper.cpp model file not found: ${modelPath}`;
            throw new Error(this.lastError);
        }

        const configKey = this.getConfigKey({ ...config, serverPath, modelPath, port });
        if (this.isRunning() && this.activeConfigKey === configKey) {
            return;
        }

        // Reinicia se a configuração mudou ou se havia processo antigo
        this.stop();

        this.status = 'starting';
        this.lastError = '';
        this.activeConfigKey = configKey;

        const args = this.buildArgs({ ...config, serverPath, modelPath, port });
        let stderrBuffer = '';
        let stdoutBuffer = '';
        let exitedEarly = false;
        let exitCode: number | null = null;

        const child = this.deps.spawnFn(serverPath, args, {
            cwd: path.dirname(serverPath),
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        this.process = child;

        child.stdout?.on('data', (chunk: Buffer | string) => {
            stdoutBuffer += chunk.toString();
            if (stdoutBuffer.length > 1000) {
                stdoutBuffer = stdoutBuffer.slice(-1000);
            }
        });

        child.stderr?.on('data', (chunk: Buffer | string) => {
            stderrBuffer += chunk.toString();
            if (stderrBuffer.length > 1000) {
                stderrBuffer = stderrBuffer.slice(-1000);
            }
        });

        child.on('error', (err: Error) => {
            if (this.process === child) {
                this.process = null;
                this.status = 'error';
                this.lastError = err.message;
                exitedEarly = true;
            }
        });

        child.on('exit', (code: number | null) => {
            exitCode = code;
            if (this.process === child) {
                this.process = null;
                if (this.status === 'starting') {
                    exitedEarly = true;
                }
                if (this.status !== 'error') {
                    this.status = 'stopped';
                }
            }
        });

        const healthUrl = `http://127.0.0.1:${port}/`;
        const deadline = Date.now() + this.deps.startupTimeoutMs;

        while (Date.now() < deadline) {
            if (exitedEarly) {
                this.status = 'error';
                const detail = stderrBuffer.trim() || `exit code ${exitCode ?? 'unknown'}`;
                this.lastError = `whisper-server exited before becoming ready: ${detail}`;
                throw new Error(this.lastError);
            }

            try {
                if (this.deps.fetchFn) {
                    await this.deps.fetchFn(healthUrl, { method: 'GET' });
                } else {
                    await defaultHttpHealthCheck(healthUrl);
                }
                // Qualquer resposta HTTP indica que o servidor já está aceitando conexões
                this.status = 'running';
                return;
            } catch {
                await new Promise((resolve) => setTimeout(resolve, this.deps.pollIntervalMs));
            }
        }

        this.stop();
        this.status = 'error';
        const outputDetail = (stderrBuffer.trim() || stdoutBuffer.trim()).slice(-300);
        this.lastError = outputDetail
            ? `Timed out waiting for whisper-server on ${healthUrl} (${outputDetail})`
            : `Timed out waiting for whisper-server on ${healthUrl}`;
        throw new Error(this.lastError);
    }

    stop(): void {
        const proc = this.process;
        this.process = null;
        this.activeConfigKey = '';
        if (proc) {
            try {
                proc.kill();
            } catch {
                // Ignora erro caso o processo já tenha sido encerrado
            }
        }
        if (this.status !== 'error') {
            this.status = 'stopped';
        }
    }
}
