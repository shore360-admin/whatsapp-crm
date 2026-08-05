require('dotenv').config();
const { loadConfig } = require('../config');
const { graphUrl } = require('../lib/meta');

async function main() {
  const config = loadConfig();
  const url = new URL(graphUrl(config, config.phoneNumberId));
  url.searchParams.set('fields', 'id,display_phone_number,verified_name');
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${config.whatsappToken}` },
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || String(data?.id) !== String(config.phoneNumberId)) {
    throw new Error(`Meta Graph ${config.metaGraphApiVersion} rejected the configured token or phone-number ID (HTTP ${response.status})`);
  }
  console.log(`Meta Graph ${config.metaGraphApiVersion} accepted phone-number ID ${data.id}`);
}

main().catch((error) => {
  console.error(`[meta-smoke] ${error.message}`);
  process.exitCode = 1;
});
