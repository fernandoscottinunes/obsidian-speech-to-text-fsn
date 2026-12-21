import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { LocalWhisperManager } from '../src/api/localWhisperManager';

function createMockChild() {
    const child = new EventEmitter() as any;
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    return child;
}

describe('LocalWhisperManager', () => {
    it('builds expected whisper-server CLI arguments', () => {
        const manager = new LocalWhisperManager();
        const args = manager.buildArgs({
            serverPath: 'C:\\whisper\\whisper-server.exe',
            modelPath: 'C:\\whisper\\ggml-base-q5_1.bin',
            port: 8085,
            threads: 6,
            language: 'pt',
        });

        expect(args).toEqual([
            '--host',
            '127.0.0.1',
            '--port',
            '8085',
            '-m',
            'C:\\whisper\\ggml-base-q5_1.bin',
            '-t',
            '6',
            '-l',
            'pt',
        ]);
    });

    it('fails with clear error when server executable does not exist', async () => {
        const manager = new LocalWhisperManager({
            existsSyncFn: () => false,
        });

        await expect(
            manager.start({
                serverPath: 'C:\\missing\\whisper-server.exe',
                modelPath: 'C:\\whisper\\model.bin',
                port: 8080,
                threads: 4,
            }),
        ).rejects.toThrow('not found');
        expect(manager.getStatus()).toBe('error');
    });

    it('starts server, waits for health check, reuses running instance, and stops cleanly', async () => {
        const mockChild = createMockChild();
        const spawnFn = vi.fn().mockReturnValue(mockChild);
        const fetchFn = vi.fn().mockResolvedValue({ ok: true } as Response);

        const manager = new LocalWhisperManager({
            existsSyncFn: () => true,
            spawnFn: spawnFn as any,
            fetchFn: fetchFn as any,
            pollIntervalMs: 10,
            startupTimeoutMs: 500,
        });

        const config = {
            serverPath: 'C:\\whisper\\whisper-server.exe',
            modelPath: 'C:\\whisper\\ggml-base-q5_1.bin',
            port: 8080,
            threads: 4,
            language: 'pt',
        };

        await manager.start(config);
        expect(manager.isRunning()).toBe(true);
        expect(spawnFn).toHaveBeenCalledTimes(1);

        // Calling start again with the same config should reuse the process
        await manager.start(config);
        expect(spawnFn).toHaveBeenCalledTimes(1);

        manager.stop();
        expect(mockChild.kill).toHaveBeenCalledTimes(1);
        expect(manager.isRunning()).toBe(false);
        expect(manager.getStatus()).toBe('stopped');
    });

    it('fails immediately if whisper-server exits before becoming ready', async () => {
        const mockChild = createMockChild();
        const spawnFn = vi.fn().mockImplementation(() => {
            setTimeout(() => {
                mockChild.stderr.emit('data', 'failed to load model');
                mockChild.emit('exit', 1);
            }, 5);
            return mockChild;
        });
        const fetchFn = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));

        const manager = new LocalWhisperManager({
            existsSyncFn: () => true,
            spawnFn: spawnFn as any,
            fetchFn: fetchFn as any,
            pollIntervalMs: 10,
            startupTimeoutMs: 500,
        });

        await expect(
            manager.start({
                serverPath: 'C:\\whisper\\whisper-server.exe',
                modelPath: 'C:\\whisper\\bad-model.bin',
                port: 8080,
                threads: 4,
            }),
        ).rejects.toThrow('failed to load model');
        expect(manager.getStatus()).toBe('error');
    });
});
