import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const packageText = readFileSync(path.join(root, 'package.json'), 'utf8');
const workflowText = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
const readmeText = readFileSync(path.join(root, 'README.md'), 'utf8');
const packageJson = JSON.parse(packageText);

function stripYamlComment(line) {
  let quote = '';
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote) {
      if (quote === '"' && character === '\\') index += 1;
      else if (character === quote) {
        if (quote === "'" && line[index + 1] === "'") index += 1;
        else quote = '';
      }
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '#' && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index);
  }
  return line;
}

function uncommentedYaml(text) {
  return text.split(/\r?\n/).map(stripYamlComment).join('\n');
}

function unquoteYamlScalar(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed[0] === trimmed[trimmed.length - 1] && (trimmed[0] === '"' || trimmed[0] === "'")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseNodeVersionValue(value) {
  const trimmed = value.trim();
  if (!trimmed.startsWith('[')) return [unquoteYamlScalar(trimmed)].filter(Boolean);
  if (!trimmed.endsWith(']')) throw new Error(`unsupported inline node-version list: ${value}`);
  return trimmed.slice(1, -1).split(',').map(unquoteYamlScalar).filter(Boolean);
}

function extractWorkflowNodeVersions(text) {
  const entries = [];
  let usesNodeVersionFile = false;
  let matrixIndent = null;
  let matrixListIndent = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripYamlComment(rawLine);
    if (!line.trim()) continue;
    const indent = /^ */.exec(line)[0].length;
    const trimmed = line.trim();
    if (matrixIndent !== null && indent <= matrixIndent) {
      matrixIndent = null;
      matrixListIndent = null;
    }
    if (/^matrix\s*:\s*$/.test(trimmed)) {
      matrixIndent = indent;
      matrixListIndent = null;
      continue;
    }
    const flowMatrix = /(?:^|[{,]\s*)matrix\s*:\s*\{[^{}]*?\bnode-version\s*:\s*(\[[^\]]*\]|[^,}]+?)\s*[,}]/.exec(trimmed);
    if (flowMatrix) {
      for (const version of parseNodeVersionValue(flowMatrix[1])) entries.push({ version, inMatrix: true });
      continue;
    }
    if (/^node-version-file\s*:/.test(trimmed)) usesNodeVersionFile = true;
    if (matrixIndent !== null && matrixListIndent !== null) {
      if (indent < matrixListIndent || (indent === matrixListIndent && !trimmed.startsWith('- '))) matrixListIndent = null;
      else if (trimmed.startsWith('- ')) {
        for (const version of parseNodeVersionValue(trimmed.slice(2))) entries.push({ version, inMatrix: true });
        continue;
      }
    }
    const match = /^node-version\s*:\s*(.*?)\s*$/.exec(trimmed);
    if (!match) continue;
    const inMatrix = matrixIndent !== null && indent > matrixIndent;
    if (!match[1]) {
      if (inMatrix) matrixListIndent = indent;
      continue;
    }
    if (match[1].includes('${{')) continue;
    for (const version of parseNodeVersionValue(match[1])) entries.push({ version, inMatrix });
  }
  if (usesNodeVersionFile) {
    throw new Error('CI workflow must use explicit node-version matrix entries; node-version-file hides the tested versions from this check');
  }
  return entries;
}

function versionList(entries) {
  return entries.map(entry => entry.version);
}

function matrixVersionList(entries) {
  return entries.filter(entry => entry.inMatrix).map(entry => entry.version);
}

function minimumEngineVersion(range) {
  const match = /^\s*(?:>=|\^)?\s*(\d+\.\d+\.\d+)\b/.exec(range);
  if (!match) throw new Error(`cannot determine the minimum Node.js version from engines.node=${JSON.stringify(range)}`);
  return match[1];
}

function recommendedNodeMajor(text) {
  const match = /Node\.js\s+(\d+)\s+LTS\s+recommended/.exec(text);
  if (!match) throw new Error('cannot determine the recommended Node.js major from README.md');
  return match[1];
}

function topLevelYamlBlock(text, key) {
  const lines = uncommentedYaml(text).split(/\r?\n/);
  const start = lines.findIndex(line => new RegExp(`^${key}:\\s*$`).test(line));
  assert.notEqual(start, -1, `${key}: block is missing`);
  const block = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) break;
    block.push(line.trim());
  }
  return block;
}

test('CI tests the exact minimum Node.js version promised by package.json engines', () => {
  const minimum = minimumEngineVersion(packageJson.engines.node);
  const entries = extractWorkflowNodeVersions(workflowText);
  const matrixVersions = matrixVersionList(entries);
  assert.ok(
    matrixVersions.includes(minimum),
    `expected CI node-version matrix to include minimum Node.js ${minimum} from engines; matrix contains ${matrixVersions.join(', ') || 'no literal versions'}; all literal node-version entries: ${versionList(entries).join(', ') || 'none'}`
  );
});

test('CI also tests the README-recommended Node.js major', () => {
  const major = recommendedNodeMajor(readmeText);
  const versions = versionList(extractWorkflowNodeVersions(workflowText));
  assert.ok(
    versions.some(version => version.split('.')[0] === major),
    `expected CI node-version matrix to include recommended Node.js major ${major}; found ${versions.join(', ') || 'no literal versions'}`
  );
});

function usesTestJobNodeMatrix(text) {
  const lines = uncommentedYaml(text).split(/\r?\n/);
  const jobs = lines.findIndex(line => /^jobs:\s*$/.test(line));
  if (jobs < 0) return false;
  const jobsEnd = lines.findIndex((line, index) => index > jobs && /^\S/.test(line));
  const jobLines = lines.slice(jobs + 1, jobsEnd < 0 ? undefined : jobsEnd);
  const testJob = jobLines.findIndex(line => /^ {2}test:\s*$/.test(line));
  if (testJob < 0) return false;
  const nextJob = jobLines.findIndex((line, index) => index > testJob && /^ {2}\S/.test(line));
  const body = jobLines.slice(testJob + 1, nextJob < 0 ? undefined : nextJob);
  const setup = body.findIndex(line => /^\s*-\s+uses:\s*actions\/setup-node@\S+\s*$/.test(line));
  if (setup < 0) return false;
  const indent = /^ */.exec(body[setup])[0].length;
  for (const line of body.slice(setup + 1)) {
    if (!line.trim()) continue;
    if (/^ */.exec(line)[0].length <= indent) break;
    const version = /^\s*node-version:\s*(.*)$/.exec(line);
    if (version) return /^\$\{\{\s*matrix\.node-version\s*\}\}$/.test(unquoteYamlScalar(version[1]));
  }
  return false;
}

test('the test job actually binds setup-node to its version matrix', () => {
  assert.ok(usesTestJobNodeMatrix(workflowText), 'test job setup-node must use the node-version matrix');
  const unusedMatrix = workflowText.replace(
    /\$\{\{\s*matrix\.node-version\s*\}\}/g,
    '24',
  );
  assert.equal(usesTestJobNodeMatrix(unusedMatrix), false);
});

test('CI keeps read-only contents permissions and no pull_request_target trigger', () => {
  assert.deepEqual(topLevelYamlBlock(workflowText, 'permissions'), ['contents: read']);
  assert.doesNotMatch(uncommentedYaml(workflowText), /^\s*pull_request_target\s*:/m);
});

test('engines parser accepts minimum versions written with >= or caret ranges', () => {
  assert.equal(minimumEngineVersion('>=22.13.0'), '22.13.0');
  assert.equal(minimumEngineVersion('^22.13.0'), '22.13.0');
});

test('workflow node-version extraction ignores YAML comments', () => {
  const workflow = [
    '# node-version: 99',
    'matrix:',
    "  node-version: ['22.13.0', 24] # tested versions",
    'steps:',
    '  - with:',
    '      node-version: ${{ matrix.node-version }} # evaluated from the matrix',
    '      # node-version: 18'
  ].join('\n');
  assert.deepEqual(extractWorkflowNodeVersions(workflow), [
    { version: '22.13.0', inMatrix: true },
    { version: '24', inMatrix: true }
  ]);
});

test('workflow node-version extraction reads block matrix entries', () => {
  const workflow = [
    'matrix:',
    '  node-version:',
    "    - '22.13.0'",
    '    - 24'
  ].join('\n');
  assert.deepEqual(matrixVersionList(extractWorkflowNodeVersions(workflow)), ['22.13.0', '24']);
});

test('workflow node-version extraction reads flow-style matrix entries', () => {
  const workflow = "strategy: { fail-fast: false, matrix: { node-version: ['22.13.0', 24] } }";
  assert.deepEqual(matrixVersionList(extractWorkflowNodeVersions(workflow)), ['22.13.0', '24']);
});

test('node-version entries outside the matrix do not count as matrix coverage', () => {
  const workflow = [
    'steps:',
    '  - uses: actions/setup-node@v7',
    '    with:',
    '      node-version: 22.13.0'
  ].join('\n');
  assert.deepEqual(extractWorkflowNodeVersions(workflow), [{ version: '22.13.0', inMatrix: false }]);
  assert.deepEqual(matrixVersionList(extractWorkflowNodeVersions(workflow)), []);
});

test('node-version-file fails with a clear message', () => {
  const workflow = [
    'steps:',
    '  - uses: actions/setup-node@v7',
    '    with:',
    '      node-version-file: .nvmrc'
  ].join('\n');
  assert.throws(
    () => extractWorkflowNodeVersions(workflow),
    /explicit node-version matrix entries; node-version-file hides the tested versions/
  );
});
