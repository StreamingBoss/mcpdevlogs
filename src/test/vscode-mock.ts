/**
 * Minimal vscode API stub for plain Mocha tests (no Extension Host).
 * Only the symbols actually used by the modules under test are stubbed.
 * Loaded via --require before any test file.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Module = require('module');
const originalLoad = Module._load.bind(Module);

Module._load = function (request: string, ...args: unknown[]) {
    if (request === 'vscode') {
        return {
            window: {
                createOutputChannel: () => ({
                    append: () => {},
                    appendLine: () => {},
                    show: () => {},
                    dispose: () => {},
                }),
            },
            workspace: {
                getConfiguration: () => ({ get: (_: string, def: unknown) => def }),
            },
            EventEmitter: class {
                event = () => ({ dispose: () => {} });
                fire() {}
                dispose() {}
            },
        };
    }
    return originalLoad(request, ...args);
};
