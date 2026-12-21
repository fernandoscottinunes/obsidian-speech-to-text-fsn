import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    deleteInstalledModel,
    findWhisperServerExecutable,
    getManagedBinDir,
    getManagedModelsDir,
    getModelFilePath,
    getPluginDataDir,
    listInstalledModels,
    WHISPER_MODELS,
} from '../src/api/localWhisperAssets';

describe('localWhisperAssets', () => {
    const tempDirs: string[] = [];

    function makeTempDir(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-whisper-test-'));
        tempDirs.push(dir);
        return dir;
    }

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('resolves managed plugin directories cleanly', () => {
        const pluginDir = getPluginDataDir('C:\\vault', 'speech-to-text-fsn');
        expect(pluginDir).toBe(path.join('C:\\vault', '.obsidian', 'plugins', 'speech-to-text-fsn'));
        expect(getManagedBinDir(pluginDir)).toBe(path.join(pluginDir, 'bin', 'whisper'));
        expect(getManagedModelsDir(pluginDir)).toBe(path.join(pluginDir, 'models'));
    });

    it('finds nested whisper-server executable inside bin directory', () => {
        const pluginDir = makeTempDir();
        const nestedDir = path.join(getManagedBinDir(pluginDir), 'Release');
        fs.mkdirSync(nestedDir, { recursive: true });
        const exePath = path.join(nestedDir, 'whisper-server.exe');
        fs.writeFileSync(exePath, 'dummy');

        expect(findWhisperServerExecutable(getManagedBinDir(pluginDir))).toBe(exePath);
    });

    it('lists and deletes installed models', () => {
        const pluginDir = makeTempDir();
        const model = WHISPER_MODELS[0];
        const modelPath = getModelFilePath(pluginDir, model);
        fs.mkdirSync(path.dirname(modelPath), { recursive: true });
        fs.writeFileSync(modelPath, 'model-bytes');

        const installed = listInstalledModels(pluginDir);
        expect(installed.map((m) => m.id)).toEqual([model.id]);

        expect(deleteInstalledModel(pluginDir, model)).toBe(true);
        expect(listInstalledModels(pluginDir)).toEqual([]);
        expect(deleteInstalledModel(pluginDir, model)).toBe(false);
    });
});
