// Build the same working-tree sources in two independent absolute directories.
// Keep logs and artifacts for inspection on both success and failure.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'widget-repro-'));
console.log(`Reproducibility evidence: ${evidence}`);
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const locations = ['first-checkout', 'different depth/second checkout'];
function run(command, args, cwd, logfile) {
  const fd = fs.openSync(logfile, 'w');
  try {
    execFileSync(command, args, { cwd, stdio: ['ignore', fd, fd], timeout: 15 * 60 * 1000 });
  } finally {
    fs.closeSync(fd);
  }
}
function inventory(dir, prefix = '') {
  return fs.readdirSync(path.join(dir, prefix)).sort().flatMap(name => {
    const relative = path.join(prefix, name);
    if (fs.statSync(path.join(dir, relative)).isDirectory()) return inventory(dir, relative);
    const bytes = fs.readFileSync(path.join(dir, relative));
    for (const absolute of [root.replace(/\/$/, ''), evidence]) {
      assert.ok(!bytes.includes(Buffer.from(absolute)), `Build path leaked into ${relative}`);
    }
    return [[relative, createHash('sha256').update(bytes).digest('hex')]];
  });
}
const outputs = [];
for (const [index, location] of locations.entries()) {
  const checkout = path.join(evidence, location);
  fs.mkdirSync(checkout, { recursive: true });
  for (const file of tracked) {
    const target = path.join(checkout, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, file), target);
  }
  run('npm', ['ci'], checkout, path.join(evidence, `${index}-install.log`));
  run('npm', ['run', 'build'], checkout, path.join(evidence, `${index}-build.log`));
  outputs.push(inventory(path.join(checkout, 'dist')));
}
assert.ok(outputs[0].length > 0, 'No build artifacts');
assert.deepEqual(outputs[1], outputs[0], 'Artifact names or bytes differ between build paths');
const result = { node: process.version, source: root, locations, files: Object.fromEntries(outputs[0]) };
fs.writeFileSync(path.join(evidence, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
console.log('PASS: all artifact filenames and SHA-256 hashes match across independent build paths.');
