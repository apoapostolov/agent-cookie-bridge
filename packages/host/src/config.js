const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('@agent-cookie-bridge/core');

function homeDir() {
  return path.resolve(process.env.ACB_HOME || path.join(os.homedir(), '.agent-cookie-bridge'));
}

function configPath() {
  return path.join(homeDir(), 'config.json');
}

function mailboxDir() {
  return path.join(homeDir(), 'mailbox');
}

function auditPath() {
  return path.join(homeDir(), 'audit.jsonl');
}

function ensureDirs() {
  fs.mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  fs.mkdirSync(mailboxDir(), { recursive: true, mode: 0o700 });
}

function loadConfig() {
  const file = configPath();
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Object.assign(core.buildDefaultConfig(), parsed);
}

function requireConfig() {
  const config = loadConfig();
  if (!config || !config.token) {
    throw new Error('No host configuration. Run: agent-cookie-bridge init');
  }
  return config;
}

function initConfig(options) {
  const input = options || {};
  const file = configPath();
  if (fs.existsSync(file) && input.force !== true) {
    throw new Error('Configuration already exists. Use --force to replace it.');
  }
  const config = core.buildDefaultConfig();
  config.token = crypto.randomBytes(24).toString('hex');
  if (Number.isInteger(input.port)) config.port = input.port;
  if (Array.isArray(input.allowlist)) config.allowlist = input.allowlist.slice();
  if (Array.isArray(input.fetchAllowlist)) config.fetchAllowlist = input.fetchAllowlist.slice();
  ensureDirs();
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  return config;
}

function saveConfig(config) {
  ensureDirs();
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}

module.exports = {
  homeDir,
  configPath,
  mailboxDir,
  auditPath,
  ensureDirs,
  loadConfig,
  requireConfig,
  initConfig,
  saveConfig
};
