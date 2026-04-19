/**
 * @file index.ts
 * @description Mocha test runner entry point for the plain-Node test suites
 * (logStore, logCollector, mcpServer).  VS Code extension tests use a
 * separate runner invoked by `npm run test:extension`.
 */

import * as path  from 'path';
import * as Mocha from 'mocha';
import * as glob  from 'glob';

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: 'bdd', color: true, timeout: 10_000 });

  const testsRoot = path.resolve(__dirname);

  return new Promise((resolve, reject) => {
    // Collect all *.test.js files EXCEPT extension.test.js
    // (that one requires the VS Code API and runs under vscode-test)
    glob('**/!(extension).test.js', { cwd: testsRoot }, (err, files) => {
      if (err) return reject(err);

      files.forEach((f) => mocha.addFile(path.resolve(testsRoot, f)));

      try {
        mocha.run((failures) => {
          if (failures > 0) {
            reject(new Error(`${failures} test(s) failed.`));
          } else {
            resolve();
          }
        });
      } catch (err) {
        reject(err);
      }
    });
  });
}
