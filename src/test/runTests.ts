/**
 * @file runTests.ts
 * @description Bootstrap script for the VS Code extension integration tests.
 *
 * This file is compiled to `out/test/runTests.js` and invoked by
 * `npm run test:extension`.  It uses `@vscode/test-electron` to download
 * (and cache) a VS Code instance, launch it with the extension under test,
 * and run the Mocha suite defined in `src/test/index.ts`.
 *
 * You normally do not need to edit this file.
 */

import * as path from 'path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  try {
    // The folder containing the extension's package.json
    const extensionDevelopmentPath = path.resolve(__dirname, '../../');

    // The path to the compiled test runner (out/test/index.js)
    const extensionTestsPath = path.resolve(__dirname, './index');

    // Optional: open a specific workspace during tests
    // const workspacePath = path.resolve(__dirname, '../../test-fixtures/workspace');

    await runTests({
      extensionDevelopmentPath,
      extensionTestsPath,
      // launchArgs: [workspacePath],

      // Pin to a specific VS Code version for reproducible CI runs.
      // Use 'stable' to always test against the latest release.
      version: 'stable',
    });
  } catch (err) {
    console.error('Extension test run failed:', err);
    process.exit(1);
  }
}

main();
