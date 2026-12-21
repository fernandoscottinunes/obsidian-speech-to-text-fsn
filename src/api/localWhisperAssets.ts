import { execFile } from 'child_process';
import * as fs from 'fs';
import * as https from 'https';
import * as path from 'path';

export interface WhisperModelInfo {
    id: string;
    fileName: string;
    label: string;
    sizeLabel: string;
    url: string;
}

export interface DownloadProgress {
    downloadedBytes: number;
    totalBytes: number;
    percent: number | null;
}

export const WHISPER_SERVER_RELEASE_API =
    'https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=10';

export const WHISPER_MODELS: WhisperModelInfo[] = [
    {
        id: 'base-q5_1',
        fileName: 'ggml-base-q5_1.bin',
        label: 'Base (q5_1) — Rápido em CPU',
        sizeLabel: '~60 MB',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin',
    },
    {
        id: 'small-q5_1',
        fileName: 'ggml-small-q5_1.bin',
        label: 'Small (q5_1) — Equilibrado (PT-BR recomendado)',
        sizeLabel: '~190 MB',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin',
    },
    {
        id: 'medium-q5_0',
        fileName: 'ggml-medium-q5_0.bin',
        label: 'Medium (q5_0) — Alta precisão (mais pesado)',
        sizeLabel: '~540 MB',
        url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium-q5_0.bin',
    },
];

export function getPluginDataDir(vaultBasePath: string, pluginId = 'speech-to-text-fsn'): string {
    return path.join(vaultBasePath, '.obsidian', 'plugins', pluginId);
}

export function getManagedBinDir(pluginDir: string): string {
    return path.join(pluginDir, 'bin', 'whisper');
}

export function getManagedModelsDir(pluginDir: string): string {
    return path.join(pluginDir, 'models');
}

export function getModelFilePath(pluginDir: string, model: WhisperModelInfo): string {
    return path.join(getManagedModelsDir(pluginDir), model.fileName);
}

export function findWhisperServerExecutable(binDir: string): string | null {
    if (!fs.existsSync(binDir)) {
        return null;
    }

    const candidates = ['whisper-server.exe', 'whisper-server', 'server.exe'];
    const queue = [binDir];

    while (queue.length > 0) {
        const current = queue.shift()!;
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const entry of entries) {
            const fullPath = path.join(current, entry.name);
            if (entry.isDirectory()) {
                queue.push(fullPath);
            } else if (candidates.includes(entry.name.toLowerCase())) {
                return fullPath;
            }
        }
    }

    return null;
}

export function listInstalledModels(pluginDir: string): WhisperModelInfo[] {
    const modelsDir = getManagedModelsDir(pluginDir);
    if (!fs.existsSync(modelsDir)) {
        return [];
    }
    return WHISPER_MODELS.filter((m) => fs.existsSync(getModelFilePath(pluginDir, m)));
}

export function deleteInstalledModel(pluginDir: string, model: WhisperModelInfo): boolean {
    const filePath = getModelFilePath(pluginDir, model);
    if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        return true;
    }
    return false;
}

function fetchJson(url: string): Promise<any> {
    return new Promise((resolve, reject) => {
        const req = https.get(
            url,
            {
                headers: {
                    'User-Agent': 'obsidian-speech-to-text-fsn',
                    Accept: 'application/vnd.github+json',
                },
            },
            (res) => {
                if (
                    res.statusCode &&
                    res.statusCode >= 300 &&
                    res.statusCode < 400 &&
                    res.headers.location
                ) {
                    res.resume();
                    fetchJson(res.headers.location).then(resolve, reject);
                    return;
                }
                if (res.statusCode && res.statusCode >= 400) {
                    res.resume();
                    reject(new Error(`HTTP ${res.statusCode} fetching ${url}`));
                    return;
                }
                let data = '';
                res.on('data', (chunk) => {
                    data += chunk.toString();
                });
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(data));
                    } catch (err) {
                        reject(err);
                    }
                });
            },
        );
        req.on('error', reject);
    });
}

export function downloadFileWithProgress(
    url: string,
    destPath: string,
    onProgress?: (progress: DownloadProgress) => void,
    redirectCount = 0,
): Promise<string> {
    if (redirectCount > 8) {
        return Promise.reject(new Error('Too many redirects while downloading file.'));
    }

    const dir = path.dirname(destPath);
    fs.mkdirSync(dir, { recursive: true });
    const partPath = `${destPath}.part`;

    return new Promise((resolve, reject) => {
        const req = https.get(
            url,
            { headers: { 'User-Agent': 'obsidian-speech-to-text-fsn' } },
            (res) => {
                if (
                    res.statusCode &&
                    res.statusCode >= 300 &&
                    res.statusCode < 400 &&
                    res.headers.location
                ) {
                    res.resume();
                    const nextUrl = new URL(res.headers.location, url).toString();
                    downloadFileWithProgress(nextUrl, destPath, onProgress, redirectCount + 1).then(
                        resolve,
                        reject,
                    );
                    return;
                }

                if (res.statusCode && res.statusCode >= 400) {
                    res.resume();
                    reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
                    return;
                }

                const totalBytes = parseInt(res.headers['content-length'] || '0', 10) || 0;
                let downloadedBytes = 0;

                const fileStream = fs.createWriteStream(partPath);

                res.on('data', (chunk: Buffer) => {
                    downloadedBytes += chunk.length;
                    if (onProgress) {
                        const percent =
                            totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : null;
                        onProgress({ downloadedBytes, totalBytes, percent });
                    }
                });

                res.pipe(fileStream);

                fileStream.on('finish', () => {
                    fileStream.close(() => {
                        try {
                            if (fs.existsSync(destPath)) {
                                fs.unlinkSync(destPath);
                            }
                            fs.renameSync(partPath, destPath);
                            resolve(destPath);
                        } catch (err) {
                            reject(err);
                        }
                    });
                });

                fileStream.on('error', (err) => {
                    try {
                        if (fs.existsSync(partPath)) {
                            fs.unlinkSync(partPath);
                        }
                    } catch {
                        // ignore cleanup error
                    }
                    reject(err);
                });
            },
        );

        req.on('error', (err) => {
            try {
                if (fs.existsSync(partPath)) {
                    fs.unlinkSync(partPath);
                }
            } catch {
                // ignore cleanup error
            }
            reject(err);
        });
    });
}

function extractZip(zipPath: string, destDir: string): Promise<void> {
    fs.mkdirSync(destDir, { recursive: true });
    return new Promise((resolve, reject) => {
        if (process.platform === 'win32') {
            execFile(
                'powershell.exe',
                [
                    '-NoProfile',
                    '-NonInteractive',
                    '-Command',
                    `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
                ],
                { windowsHide: true },
                (err) => {
                    if (err) reject(err);
                    else resolve();
                },
            );
        } else {
            execFile('unzip', ['-o', zipPath, '-d', destDir], (err) => {
                if (err) reject(err);
                else resolve();
            });
        }
    });
}

export async function installWhisperServer(
    pluginDir: string,
    onProgress?: (progress: DownloadProgress) => void,
    onStatus?: (message: string) => void,
): Promise<string> {
    onStatus?.('Checking latest whisper.cpp release...');
    const response = await fetchJson(WHISPER_SERVER_RELEASE_API);
    const releases: any[] = Array.isArray(response) ? response : response ? [response] : [];

    let zipAsset: any = null;
    for (const release of releases) {
        const assets: any[] = Array.isArray(release?.assets) ? release.assets : [];
        // Prefer standard CPU x64 Windows build
        zipAsset =
            assets.find((a) => /whisper-bin-x64\.zip$/i.test(a?.name || '')) ||
            assets.find(
                (a) =>
                    /bin-x64\.zip$/i.test(a?.name || '') &&
                    !/blas|cuda|cublas|vulkan/i.test(a?.name || ''),
            );
        if (zipAsset?.browser_download_url) {
            break;
        }
    }

    if (!zipAsset || !zipAsset.browser_download_url) {
        throw new Error(
            'Could not find whisper-bin-x64.zip in the latest whisper.cpp GitHub releases.',
        );
    }

    const binDir = getManagedBinDir(pluginDir);
    fs.mkdirSync(binDir, { recursive: true });
    const zipPath = path.join(binDir, zipAsset.name);

    onStatus?.(`Downloading ${zipAsset.name}...`);
    await downloadFileWithProgress(zipAsset.browser_download_url, zipPath, onProgress);

    onStatus?.('Extracting whisper-server...');
    await extractZip(zipPath, binDir);

    try {
        if (fs.existsSync(zipPath)) {
            fs.unlinkSync(zipPath);
        }
    } catch {
        // ignore zip cleanup error
    }

    const exePath = findWhisperServerExecutable(binDir);
    if (!exePath) {
        throw new Error('whisper-server executable was not found after extracting the archive.');
    }

    return exePath;
}

export async function downloadModel(
    pluginDir: string,
    model: WhisperModelInfo,
    onProgress?: (progress: DownloadProgress) => void,
): Promise<string> {
    const destPath = getModelFilePath(pluginDir, model);
    return downloadFileWithProgress(model.url, destPath, onProgress);
}
