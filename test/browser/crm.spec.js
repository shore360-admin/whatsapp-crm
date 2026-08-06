const { test, expect } = require('@playwright/test');

const customers = [
  { id: 1, phone_number: '15550000001', name: '<img src=x onerror=window.__xss=1>', last_message: '<script>window.__xss=1</script>', last_message_time: '2026-08-05T00:00:00Z' },
  { id: 2, phone_number: '15550000002', name: 'Second customer', last_message: 'Second preview', last_message_time: '2026-08-05T00:00:01Z' },
];

async function authenticatedPage(page) {
  await page.addInitScript(() => localStorage.setItem('token', 'browser-test-token'));
  await page.route('https://cdn.tailwindcss.com/**', route => route.abort());
  await page.route('https://cdnjs.cloudflare.com/**', route => route.abort());
  await page.route('**/api/messages/customers', route => route.fulfill({ json: customers }));
}

test('stored XSS payloads render as text and rapid chat switching cannot show a stale history', async ({ page }) => {
  await authenticatedPage(page);
  await page.route('**/api/messages/history/1', async route => {
    await new Promise(resolve => setTimeout(resolve, 200));
    await route.fulfill({ json: [{ id: 11, direction: 'inbound', content: '</p><svg/onload=window.__xss=2>', message_type: 'text', created_at: '2026-08-05T00:00:00Z' }] });
  });
  await page.route('**/api/messages/history/2', route => route.fulfill({ json: [{ id: 22, direction: 'inbound', content: '&lt;b&gt;second&lt;/b&gt;', message_type: 'text', created_at: '2026-08-05T00:00:01Z' }] }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /<img src=x/ })).toBeVisible();
  await page.getByRole('button', { name: /<img src=x/ }).click();
  await page.getByRole('button', { name: /Second customer/ }).click();
  await expect(page.locator('#active-customer-phone')).toHaveText('+15550000002');
  await expect(page.locator('#chat-messages')).toContainText('&lt;b&gt;second&lt;/b&gt;');
  await expect(page.locator('#chat-messages')).not.toContainText('svg/onload');
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();
});

test('send captures its original recipient, presents unknown state, and preserves the switched chat', async ({ page }) => {
  await authenticatedPage(page);
  let sentBody;
  let sentKey;
  await page.route('**/api/messages/history/*', route => route.fulfill({ json: [] }));
  await page.route('**/api/messages/send', async route => {
    sentBody = route.request().postDataJSON();
    sentKey = route.request().headers()['idempotency-key'];
    await new Promise(resolve => setTimeout(resolve, 150));
    await route.fulfill({ status: 202, json: { data: { send_status: 'unknown' }, outcome_unknown: true } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /<img src=x/ }).click();
  await page.locator('#message-input').fill('one carefully captured message');
  await page.locator('#send-btn').click();
  await page.getByRole('button', { name: /Second customer/ }).click();
  await expect(page.locator('#send-feedback')).toContainText('Outcome unknown');
  expect(sentBody.to).toBe('15550000001');
  expect(sentKey).toMatch(/^[0-9a-f-]{36}$/);
  await expect(page.locator('#active-customer-phone')).toHaveText('+15550000002');
});

test('persisted unknown sends require explicit duplicate-risk confirmation after reload', async ({ page }) => {
  await authenticatedPage(page);
  const uncertainMessage = {
    id: 31,
    direction: 'outbound',
    content: 'possibly delivered already',
    send_status: 'unknown',
    message_type: 'text',
    created_at: '2026-08-05T01:00:00Z',
  };
  await page.route('**/api/messages/history/1', route => route.fulfill({ json: [uncertainMessage] }));
  await page.route('**/api/messages/history/2', route => route.fulfill({ json: [] }));
  let sendCalls = 0;
  let newKey;
  await page.route('**/api/messages/send', route => {
    sendCalls += 1;
    newKey = route.request().headers()['idempotency-key'];
    route.fulfill({ status: 200, json: { data: { send_status: 'sent' } } });
  });

  await page.goto('/');
  await page.getByRole('button', { name: /<img src=x/ }).click();
  await expect(page.locator('#chat-messages')).toContainText('possibly delivered already');
  await page.reload();
  await page.getByRole('button', { name: /<img src=x/ }).click();
  await page.locator('#message-input').fill('possibly delivered already');
  let promptText = '';
  page.once('dialog', async dialog => {
    promptText = dialog.message();
    await dialog.accept();
  });
  await page.locator('#send-btn').click();
  await expect.poll(() => sendCalls).toBe(1);
  expect(promptText).toContain('accept duplicate risk');
  expect(newKey).toMatch(/^[0-9a-f-]{36}$/);
});

test('poll reconciliation preserves scroll position and media uses the authenticated proxy', async ({ page }) => {
  await authenticatedPage(page);
  const initial = Array.from({ length: 60 }, (_, index) => ({
    id: index + 1, direction: 'inbound', content: `message ${index + 1}`, message_type: 'text',
    has_media: index === 20, media_filename: index === 20 ? '../../proof.txt' : null,
    created_at: new Date(Date.UTC(2026, 7, 5, 0, index)).toISOString(),
  }));
  let historyCalls = 0;
  await page.route('**/api/messages/history/1', route => {
    historyCalls += 1;
    route.fulfill({ json: historyCalls === 1 ? initial : [...initial, { id: 61, direction: 'inbound', content: 'new message', message_type: 'text', created_at: '2026-08-05T02:00:00Z' }] });
  });
  await page.route('**/api/messages/history/2', route => route.fulfill({ json: [] }));
  await page.route('**/api/messages/21/media', route => route.fulfill({
    status: 200,
    headers: { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="proof.txt"' },
    body: 'media bytes',
  }));
  await page.goto('/');
  await page.getByRole('button', { name: /<img src=x/ }).click();
  await expect(page.getByText('message 60')).toBeVisible();
  await page.locator('#chat-messages').evaluate(node => { node.scrollTop = 300; });
  const before = await page.locator('#chat-messages').evaluate(node => node.scrollTop);
  await expect.poll(() => historyCalls, { timeout: 6000 }).toBeGreaterThan(1);
  const after = await page.locator('#chat-messages').evaluate(node => node.scrollTop);
  expect(after).toBeGreaterThanOrEqual(before);
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: /proof.txt/ }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('proof.txt');
});

test('logout is repeatable and an expired session stops polling and restores login', async ({ page }) => {
  await authenticatedPage(page);
  await page.route('**/api/messages/history/*', route => route.fulfill({ json: [] }));
  await page.goto('/');
  await page.locator('#logout-btn').click();
  await expect(page.locator('#login-container')).toBeVisible();

  await page.route('**/api/auth/login', route => route.fulfill({ json: { token: 'new-token', user: { id: 1 } } }));
  await page.locator('#login-email').fill('admin@example.com');
  await page.locator('#login-password').fill('Password12345');
  await page.locator('#login-form button[type=submit]').click();
  await expect(page.locator('#crm-container')).toBeVisible();

  await page.unroute('**/api/messages/customers');
  await page.route('**/api/messages/customers', route => route.fulfill({ status: 401, json: { error: 'expired' } }));
  await expect(page.locator('#login-error')).toContainText('session expired', { timeout: 6000 });
  await expect(page.locator('#login-container')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('token'))).toBeNull();
});
