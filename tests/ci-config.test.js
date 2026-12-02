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
  const versions = [];
  let usesNodeVersionFile = false;
  for (const line of text.split(/\r?\n/)) {
    const uncommented = stripYamlComment(line);
    if (/^\s*node-version-file\s*:/.test(uncommented)) usesNodeVersionFile = true;
    const match = /^\s*node-version\s*:\s*(.*?)\s*$/.exec(uncommented);
    if (!match || !match[1] || match[1].includes('${{')) continue;
    versions.push(...parseNodeVersionValue(match[1]));
  }
  if (usesNodeVersionFile) {
    throw new Error('CI workflow must use explicit node-version matrix entries; node-version-file hides the tested versions from this check');
  }
  return versions;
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
  const versions = extractWorkflowNodeVersions(workflowText);
  assert.ok(
    versions.includes(minimum),
    `expected CI node-version matrix to include minimum Node.js ${minimum} from engines; found ${versions.join(', ') || 'no literal versions'}`
  );
});

test('CI also tests the README-recommended Node.js major', () => {
  const major = recommendedNodeMajor(readmeText);
  const versions = extractWorkflowNodeVersions(workflowText);
  assert.ok(
    versions.some(version => version.split('.')[0] === major),
    `expected CI node-version matrix to include recommended Node.js major ${major}; found ${versions.join(', ') || 'no literal versions'}`
  );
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
    "node-version: ['22.13.0', 24] # tested versions",
    'steps:',
    '  - with:',
    '      node-version: ${{ matrix.node-version }} # evaluated from the matrix',
    '      # node-version: 18'
  ].join('\n');
  assert.deepEqual(extractWorkflowNodeVersions(workflow), ['22.13.0', '24']);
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
