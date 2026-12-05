import assert from 'node:assert/strict';
import http from 'node:http';
import {
  buildAdminFcmPayload,
  hasPersonalizationTokens,
  renderPersonalizedText,
  resolveTemplateVariables,
  sanitizePushActions,
  validatePushMediaUpload,
} from '../scripts/admin-push-helpers.mjs';
import { createAdminServer, ADMIN_PANEL_PASSCODE } from '../scripts/admin-server.mjs';

console.log('--- RUNNING ADMIN PUSH STUDIO TESTS ---');

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// 1. Personalization token detection + resolution + fallbacks
{
  assert.equal(hasPersonalizationTokens('Hello {{owner_name}}'), true);
  assert.equal(hasPersonalizationTokens('Ready at {{ shop_name }} in {{CITY}}'), true);
  assert.equal(hasPersonalizationTokens('Static title only'), false);

  const fullVars = resolveTemplateVariables({
    owner_first_name: 'Dishu',
    owner_name: 'Dishu Sharma',
    store_name: 'Apna Kirana',
    city: 'Jaipur',
  });
  assert.deepEqual(fullVars, {
    owner_name: 'Dishu',
    shop_name: 'Apna Kirana',
    city: 'Jaipur',
  });
  assert.equal(
    renderPersonalizedText('{{owner_name}} at {{shop_name}} ({{city}})', fullVars),
    'Dishu at Apna Kirana (Jaipur)'
  );

  const fallbackVars = resolveTemplateVariables({
    owner_name: 'Store Owner',
    store_name: 'Unconfigured Store',
    latest_session: { ip_derived_city: '' },
  });
  assert.deepEqual(fallbackVars, {
    owner_name: 'Partner',
    shop_name: 'your store',
    city: 'your area',
  });
  assert.equal(
    renderPersonalizedText('{{owner_name}}, {{shop_name}} in {{city}}', fallbackVars),
    'Partner, your store in your area'
  );
  console.log('✓ 1: Per-user personalization & clean fallbacks verified');
}

// 2. Rich Interactive vs Max Wake FCM payload construction
{
  const actions = sanitizePushActions([
    { label: 'Check Orders', action: 'open', tab: 'orders' },
    { label: 'Later', action: 'dismiss', tab: 'settings' },
    { label: 'Third Ignored', action: 'open', tab: 'catalog' },
  ]);
  assert.equal(actions.length, 2);
  assert.deepEqual(actions[1], { label: 'Later', action: 'dismiss', tab: 'dismiss' });

  const richPayload = buildAdminFcmPayload({
    token: 'tok-rich-1',
    title: 'VIP Unlock',
    body: 'Tap to inspect orders',
    deliveryMode: 'rich',
    soundStyle: 'vip',
    color: '#f59e0b',
    subText: 'VIP Update',
    imageUrl: 'https://cdn.example.com/banner.gif',
    targetTab: 'insights',
    actions,
  });

  assert.equal(richPayload.notification, undefined, 'Rich Interactive mode must be data-only');
  assert.equal(richPayload.android.priority, 'high');
  assert.equal(richPayload.android.notification, undefined);
  assert.equal(richPayload.data.channelId, 'dukaan_vip_v3');
  assert.equal(richPayload.data.soundStyle, 'vip');
  assert.equal(richPayload.data.color, '#F59E0B');
  assert.equal(richPayload.data.subText, 'VIP Update');
  assert.equal(richPayload.data.tab, 'insights');
  assert.equal(richPayload.data.isGif, 'true');
  assert.equal(JSON.parse(richPayload.data.actions).length, 2);

  const maxWakePayload = buildAdminFcmPayload({
    tokens: ['tok-a', 'tok-b'],
    title: 'Evening Rush',
    body: 'Get ready!',
    deliveryMode: 'max_wake',
    soundStyle: 'deal',
    color: '#10b981',
    imageUrl: 'https://cdn.example.com/poster.png',
    targetTab: 'orders',
  });

  assert.deepEqual(maxWakePayload.tokens, ['tok-a', 'tok-b']);
  assert.equal(maxWakePayload.notification.title, 'Evening Rush');
  assert.equal(maxWakePayload.notification.imageUrl, 'https://cdn.example.com/poster.png');
  assert.equal(maxWakePayload.android.priority, 'high');
  assert.equal(maxWakePayload.android.notification.channelId, 'dukaan_deals_v3');
  assert.equal(maxWakePayload.android.notification.icon, 'ic_stat_dukaan');
  assert.equal(maxWakePayload.android.notification.color, '#10B981');
  assert.equal(maxWakePayload.android.notification.sound, 'dukaan_deal_alert');
  assert.equal(maxWakePayload.android.notification.visibility, 'public');
  assert.equal(maxWakePayload.android.notification.notificationPriority, 'PRIORITY_MAX');
  assert.equal(maxWakePayload.data.deliveryMode, 'max_wake');
  console.log('✓ 2: Rich Interactive (data-only) & Max Wake (notification + android) payloads verified');
}

// 3. Push media upload validation (types, magic headers, size limits)
{
  const validPngHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ]);
  const okPng = validatePushMediaUpload({
    dataUrl: `data:image/png;base64,${validPngHeader.toString('base64')}`,
  });
  assert.equal(okPng.ok, true);
  assert.equal(okPng.ext, 'png');
  assert.equal(okPng.isGif, false);

  const fakePng = validatePushMediaUpload({
    dataUrl: `data:image/png;base64,${Buffer.from('NOT_A_PNG_FILE_1234').toString('base64')}`,
  });
  assert.equal(fakePng.ok, false);
  assert.equal(fakePng.status, 400);

  const badMime = validatePushMediaUpload({
    dataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg></svg>').toString('base64')}`,
  });
  assert.equal(badMime.ok, false);
  assert.equal(badMime.status, 400);

  const oversizedGif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(500 * 1024 + 10)]);
  const rejectedGif = validatePushMediaUpload({
    dataUrl: `data:image/gif;base64,${oversizedGif.toString('base64')}`,
  });
  assert.equal(rejectedGif.ok, false);
  assert.equal(rejectedGif.status, 400);
  assert.match(rejectedGif.error, /500 KB/);

  const oversizedPng = Buffer.concat([validPngHeader, Buffer.alloc(1024 * 1024 + 10)]);
  const rejectedPng = validatePushMediaUpload({
    dataUrl: `data:image/png;base64,${oversizedPng.toString('base64')}`,
  });
  assert.equal(rejectedPng.ok, false);
  assert.equal(rejectedPng.status, 400);
  assert.match(rejectedPng.error, /1 MB/);
  console.log('✓ 3: Push media type, magic header & size limit checks verified');
}

// 4. Upload-media HTTP security guards (Host + Cookie/CSRF + input validation)
{
  const server = createAdminServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const login = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/admin/login',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: ADMIN_PANEL_PASSCODE }),
    });
    assert.equal(login.status, 200);
    const cookie = String(login.headers['set-cookie']?.[0] || '').split(';')[0];
    const { csrfToken } = JSON.parse(login.text);

    const spoofedHost = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/admin/push/upload-media',
      headers: {
        Host: 'attacker.example:5055',
        Cookie: cookie,
        'X-Admin-Token': csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(spoofedHost.status, 403, 'Spoofed Host must be rejected with 403');

    const missingToken = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/admin/push/upload-media',
      headers: {
        Host: `127.0.0.1:${port}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(missingToken.status, 401, 'Missing session/CSRF must return 401');

    const badUpload = await rawHttpRequest({
      port,
      method: 'POST',
      path: '/api/admin/push/upload-media',
      headers: {
        Host: `127.0.0.1:${port}`,
        Cookie: cookie,
        'X-Admin-Token': csrfToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ dataUrl: 'data:text/plain;base64,SGVsbG8=' }),
    });
    assert.equal(badUpload.status, 400, 'Invalid MIME type must return 400');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  console.log('✓ 4: Upload-media HTTP Host, session/CSRF & validation guards verified');
}

console.log('\n🎉 ALL ADMIN PUSH STUDIO TESTS PASSED 🎉');
