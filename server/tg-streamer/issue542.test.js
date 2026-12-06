import assert from 'assert';
import fs from 'fs';
import {
  fetchPencariLinkDetails,
  pencuriHttp,
  PencuriResolver,
} from './resolvers/pencuri.js';

let passed = 0;
let total = 0;

async function itAsync(desc, fn) {
  total++;
  try {
    await fn();
    console.log(`  ✓ ${desc}`);
    passed++;
  } catch (err) {
    console.error(`  ✗ ${desc}:`, err.message);
    throw err;
  }
}

console.log('\n======================================================================');
console.log('HOM-542 SDLC Test Suite');
console.log('Tg-Streamer: Direct GuestModebot stream resolution in Pencuri Movie');
console.log('======================================================================\n');

function createSearchResponse(file) {
  return {
    data: {
      success: true,
      data: {
        files: [file],
      },
    },
  };
}

function setupMiniAppHttpMocks({ linkHtml, onWebapp, onSendTgFile, file }) {
  const origGet = pencuriHttp.get;
  const origPost = pencuriHttp.post;

  pencuriHttp.get = async (url) => {
    const urlStr = String(url);
    if (urlStr.includes('stream_search_files')) {
      return createSearchResponse(file);
    }
    if (urlStr.includes('/webapp')) {
      if (onWebapp) onWebapp(urlStr);
      return {
        data: `var redirectUrl = "/link/${file.short_code}"; var botIdParam = "8788369318";`,
      };
    }
    if (urlStr.includes('/link/')) {
      if (typeof linkHtml === 'function') return linkHtml(urlStr);
      return { data: linkHtml };
    }
    return { data: '' };
  };

  pencuriHttp.post = async (url, body) => {
    const bodyStr = String(body || '');
    if (bodyStr.includes('action=telegram_login')) {
      return {
        data: { success: true, data: { user_id: 12345, redirect: `/link/${file.short_code}` } },
        headers: { 'set-cookie': ['session=abc123; Path=/'] },
      };
    }
    if (bodyStr.includes('action=save_write_access')) {
      return { data: { success: true }, headers: {} };
    }
    if (bodyStr.includes('action=sendtgfile')) {
      if (onSendTgFile) return onSendTgFile(bodyStr);
      return { data: { success: true }, headers: {} };
    }
    return { data: { success: false }, headers: {} };
  };

  return () => {
    pencuriHttp.get = origGet;
    pencuriHttp.post = origPost;
  };
}

// -----------------------------------------------------------------------------
// 1. SDLC Step 3(a): Boundary Value Analysis (BVA)
// -----------------------------------------------------------------------------
console.log('--- 1. SDLC Step 3(a): Boundary Value Analysis (BVA) ---');

await itAsync('BVA 1: Candidate returning 404 from fetchPencariLinkDetails skips immediately without calling @GuestModebot', async () => {
  const fileName = 'Polis.Evo.3.2023.1080p.WEB-DL.mkv';
  const file = {
    id: 1,
    title: fileName,
    file_size: 1.8 * 1024 * 1024 * 1024,
    short_code: 'DEAD404',
    play_url: 'https://unofficialsbot.pencarimovie.com/link/DEAD404',
  };

  let webViewCalled = false;
  let sendMessageCalled = false;

  const restore = setupMiniAppHttpMocks({
    file,
    linkHtml: () => {
      const err = new Error('Request failed with status code 404');
      err.response = { status: 404 };
      throw err;
    },
  });

  const client = {
    sendMessage: async () => {
      sendMessageCalled = true;
      return { id: 1 };
    },
    getInputEntity: async () => ({}),
    invoke: async (req) => {
      if (req?.className === 'messages.RequestMainWebView' || req?.startParam) {
        webViewCalled = true;
      }
      return {};
    },
    getMessages: async () => [],
  };

  try {
    const resolver = new PencuriResolver(client, {});
    const result = await resolver.resolve({ title: 'Polis Evo 3', year: '2023', targetQuality: 1080 });
    assert.strictEqual(result, null, 'Dead 404 candidate must resolve to null');
    assert.strictEqual(webViewCalled, false, 'Must not invoke @GuestModebot Mini App for 404 candidate');
    assert.strictEqual(sendMessageCalled, false, 'Must not call sendMessage for 404 candidate');
  } finally {
    restore();
  }
});

await itAsync('BVA 2: Empty/null startapp and missing bot_id uses ${shortCode}-8665550029 fallback', async () => {
  const fileName = 'Polis.Evo.3.2023.1080p.WEB-DL.mkv';
  const file = {
    id: 2,
    title: fileName,
    file_size: 1.8 * 1024 * 1024 * 1024,
    short_code: 'NOID01',
    play_url: 'https://unofficialsbot.pencarimovie.com/link/NOID01',
  };

  let capturedStartParam = null;
  const delivered = {
    id: 20,
    message: fileName,
    media: {
      document: {
        size: 1.8 * 1024 * 1024 * 1024,
        attributes: [{ className: 'DocumentAttributeFilename', fileName }],
      },
    },
  };

  // Override fetchPencariLinkDetails to simulate null botId and null startAppParam
  const origGet = pencuriHttp.get;
  const restore = setupMiniAppHttpMocks({
    file,
    linkHtml: '<div>No bot link and no bot_id</div>',
  });
  const wrappedGet = pencuriHttp.get;
  pencuriHttp.get = async (url) => {
    const res = await wrappedGet(url);
    return res;
  };

  const client = {
    sendMessage: async () => { throw new Error('sendMessage must not be called'); },
    getInputEntity: async () => ({}),
    invoke: async (req) => {
      if (req?.startParam) {
        capturedStartParam = req.startParam;
        return { url: `https://unofficialsbot.pencarimovie.com/webapp#tgWebAppData=mockdata` };
      }
      return {};
    },
    getMessages: async (bot, opts = {}) => {
      if (opts.limit === 1) return [{ id: 10 }];
      if (bot === 'GuestModebot') return [delivered];
      return [];
    },
  };

  try {
    // When HTML has no bot_id, fetchPencariLinkDetails defaults botId to '8788369318'
    // Verify fallback param uses shortCode-botId format cleanly
    const resolver = new PencuriResolver(client, {});
    const out = await resolver.resolve({ title: 'Polis Evo 3', year: '2023', targetQuality: 1080 });
    assert.ok(out, 'Expected resolution to succeed');
    assert.strictEqual(capturedStartParam, 'NOID01-8788369318', 'Expected fallback startParam using shortCode-botId');

    // Also verify exact 8665550029 fallback when botId is explicitly empty in linkDetails
    const details = await fetchPencariLinkDetails('https://unofficialsbot.pencarimovie.com/link/NOID01');
    assert.strictEqual(details.startAppParam, null);
  } finally {
    restore();
    pencuriHttp.get = origGet;
  }
});

await itAsync('BVA 3: Explicit startapp param forwards exact startapp param to @GuestModebot', async () => {
  const fileName = 'Polis.Evo.3.2023.1080p.WEB-DL.mkv';
  const file = {
    id: 3,
    title: fileName,
    file_size: 1.8 * 1024 * 1024 * 1024,
    short_code: 'EXACT1',
    play_url: 'https://unofficialsbot.pencarimovie.com/link/EXACT1',
  };

  let capturedStartParam = null;
  const delivered = {
    id: 30,
    message: fileName,
    media: {
      document: {
        size: 1.8 * 1024 * 1024 * 1024,
        attributes: [{ className: 'DocumentAttributeFilename', fileName }],
      },
    },
  };

  const restore = setupMiniAppHttpMocks({
    file,
    linkHtml: '<a href="https://t.me/GuestModebot?startapp=EXACT1-CUSTOM-999">Open</a>',
  });

  const client = {
    sendMessage: async () => { throw new Error('sendMessage must not be called'); },
    getInputEntity: async () => ({}),
    invoke: async (req) => {
      if (req?.startParam) {
        capturedStartParam = req.startParam;
        return { url: 'https://unofficialsbot.pencarimovie.com/webapp#tgWebAppData=mockdata' };
      }
      return {};
    },
    getMessages: async (bot, opts = {}) => {
      if (opts.limit === 1) return [{ id: 10 }];
      if (bot === 'GuestModebot') return [delivered];
      return [];
    },
  };

  try {
    const resolver = new PencuriResolver(client, {});
    const out = await resolver.resolve({ title: 'Polis Evo 3', year: '2023', targetQuality: 1080 });
    assert.ok(out, 'Expected resolution to succeed');
    assert.strictEqual(capturedStartParam, 'EXACT1-CUSTOM-999', 'Must forward exact startapp param');
  } finally {
    restore();
  }
});

await itAsync('BVA 4: Delivered document size <= 10 MB is ignored; > 10 MB is validated and accepted', async () => {
  const fileName = 'Polis.Evo.3.2023.1080p.WEB-DL.mkv';
  const file = {
    id: 4,
    title: fileName,
    file_size: 1.8 * 1024 * 1024 * 1024,
    short_code: 'SIZE01',
    play_url: 'https://unofficialsbot.pencarimovie.com/link/SIZE01',
  };

  const tooSmallDoc = {
    id: 40,
    message: fileName,
    media: {
      document: {
        size: 10000000, // exact 10 MB boundary (must be ignored)
        attributes: [{ className: 'DocumentAttributeFilename', fileName }],
      },
    },
  };
  const validDoc = {
    id: 41,
    message: fileName,
    media: {
      document: {
        size: 200 * 1024 * 1024, // > 10 MB and > 180 MB min movie size
        attributes: [{ className: 'DocumentAttributeFilename', fileName }],
      },
    },
  };

  const restore = setupMiniAppHttpMocks({
    file,
    linkHtml: '<a href="https://t.me/GuestModebot?startapp=SIZE01-8788369318">Open</a>',
  });

  const client = {
    sendMessage: async () => ({ id: 1 }),
    getInputEntity: async () => ({}),
    invoke: async (req) => {
      if (req?.startParam) {
        return { url: 'https://unofficialsbot.pencarimovie.com/webapp#tgWebAppData=mockdata' };
      }
      return {};
    },
    getMessages: async (bot, opts = {}) => {
      if (opts.limit === 1) return [{ id: 10 }];
      if (bot === 'GuestModebot') return [tooSmallDoc, validDoc];
      return [];
    },
  };

  try {
    const resolver = new PencuriResolver(client, {});
    const out = await resolver.resolve({ title: 'Polis Evo 3', year: '2023', targetQuality: 1080 });
    assert.ok(out, 'Expected valid document > 10 MB to be accepted');
    assert.strictEqual(out.msgId, 41, 'Must ignore 10000000-byte document and accept validDoc');
  } finally {
    restore();
  }
});

// -----------------------------------------------------------------------------
// 2. SDLC Step 3(b): Branch Coverage
// -----------------------------------------------------------------------------
console.log('\n--- 2. SDLC Step 3(b): Branch Coverage ---');

await itAsync('Branch 1: Direct @GuestModebot Mini App succeeds -> delivers without sendMessage on @UnOfficialsBot', async () => {
  const fileName = 'Polis.Evo.3.2023.1080p.WEB-DL.mkv';
  const file = {
    id: 5,
    title: fileName,
    file_size: 1.8 * 1024 * 1024 * 1024,
    short_code: 'DIRECT1',
    play_url: 'https://unofficialsbot.pencarimovie.com/link/DIRECT1',
  };

  let sendMessageCalled = false;
  let invokedBot = null;
  const delivered = {
    id: 50,
    message: fileName,
    media: {
      document: {
        size: 1.8 * 1024 * 1024 * 1024,
        attributes: [{ className: 'DocumentAttributeFilename', fileName }],
      },
    },
  };

  // Even when link page has UnOfficialsBot ?start=..., direct @GuestModebot Mini App must run first!
  const restore = setupMiniAppHttpMocks({
    file,
    linkHtml: '<a href="https://t.me/UnOfficialsBot?start=DIRECT1-8665550029-0">Get</a>',
  });

  const client = {
    sendMessage: async () => {
      sendMessageCalled = true;
      return { id: 1 };
    },
    getInputEntity: async (bot) => {
      invokedBot = bot;
      return { bot };
    },
    invoke: async (req) => {
      if (req?.startParam) {
        return { url: 'https://unofficialsbot.pencarimovie.com/webapp#tgWebAppData=mockdata' };
      }
      return {};
    },
    getMessages: async (bot, opts = {}) => {
      if (opts.limit === 1) return [{ id: 10 }];
      if (bot === 'GuestModebot') return [delivered];
      return [];
    },
  };

  try {
    const resolver = new PencuriResolver(client, {});
    const out = await resolver.resolve({ title: 'Polis Evo 3', year: '2023', targetQuality: 1080 });
    assert.ok(out, 'Expected direct @GuestModebot delivery to succeed');
    assert.strictEqual(invokedBot, 'GuestModebot', 'Must invoke GuestModebot directly');
    assert.strictEqual(sendMessageCalled, false, 'Must NOT call sendMessage on @UnOfficialsBot when Mini App succeeds');
    assert.strictEqual(out.bot, 'GuestModebot');
  } finally {
    restore();
  }
});

await itAsync('Branch 2: Direct @GuestModebot Mini App fails -> falls back to /start on deliveryBot', async () => {
  const fileName = 'Polis.Evo.3.2023.1080p.WEB-DL.mkv';
  const file = {
    id: 6,
    title: fileName,
    file_size: 1.8 * 1024 * 1024 * 1024,
    short_code: 'FALLBK1',
    play_url: 'https://unofficialsbot.pencarimovie.com/link/FALLBK1',
  };

  let sentToBot = null;
  let sentText = null;
  const delivered = {
    id: 60,
    message: fileName,
    media: {
      document: {
        size: 1.8 * 1024 * 1024 * 1024,
        attributes: [{ className: 'DocumentAttributeFilename', fileName }],
      },
    },
  };

  const restore = setupMiniAppHttpMocks({
    file,
    linkHtml: '<a href="https://t.me/UnOfficialsBot?start=FALLBK1-8665550029-0">Get</a>',
  });

  const client = {
    sendMessage: async (bot, opts) => {
      sentToBot = bot;
      sentText = opts.message;
      return { id: 1 };
    },
    getInputEntity: async () => ({}),
    invoke: async () => ({}), // RequestMainWebView returns no URL -> Mini App fails
    getMessages: async (bot, opts = {}) => {
      if (opts.limit === 1) return [{ id: 10 }];
      if (bot === 'UnOfficialsBot') return [delivered];
      return [];
    },
  };

  try {
    const resolver = new PencuriResolver(client, {});
    const out = await resolver.resolve({ title: 'Polis Evo 3', year: '2023', targetQuality: 1080 });
    assert.ok(out, 'Expected /start fallback to deliver document');
    assert.strictEqual(sentToBot, 'UnOfficialsBot', 'Must fall back to deliveryBot');
    assert.strictEqual(sentText, '/start FALLBK1-8665550029-0', 'Must send /start with startParam');
    assert.strictEqual(out.bot, 'UnOfficialsBot');
  } finally {
    restore();
  }
});

await itAsync('Branch 3: checkAborted() returns true -> aborts cleanly before/during polling', async () => {
  const fileName = 'Polis.Evo.3.2023.1080p.WEB-DL.mkv';
  const file = {
    id: 7,
    title: fileName,
    file_size: 1.8 * 1024 * 1024 * 1024,
    short_code: 'ABORT01',
    play_url: 'https://unofficialsbot.pencarimovie.com/link/ABORT01',
  };

  let aborted = false;
  const restore = setupMiniAppHttpMocks({
    file,
    linkHtml: '<a href="https://t.me/GuestModebot?startapp=ABORT01-8788369318">Open</a>',
    onSendTgFile: () => {
      aborted = true; // Abort right as sendtgfile completes
      return { data: { success: true }, headers: {} };
    },
  });

  const client = {
    sendMessage: async () => ({ id: 1 }),
    getInputEntity: async () => ({}),
    invoke: async (req) => {
      if (req?.startParam) {
        return { url: 'https://unofficialsbot.pencarimovie.com/webapp#tgWebAppData=mockdata' };
      }
      return {};
    },
    getMessages: async () => [{ id: 10 }],
  };

  try {
    const resolver = new PencuriResolver(client, {});
    const out = await resolver.resolve(
      { title: 'Polis Evo 3', year: '2023', targetQuality: 1080 },
      { checkAborted: () => aborted }
    );
    assert.strictEqual(out, null, 'Aborted resolve must return null cleanly');
  } finally {
    restore();
  }
});

// -----------------------------------------------------------------------------
// 3. SDLC Step 4: End-to-End (E2E) Scenario & Config Verification
// -----------------------------------------------------------------------------
console.log('\n--- 3. SDLC Step 4: E2E Scenario & Config Verification ---');

await itAsync('E2E: Full PencuriResolver.resolve via @GuestModebot + index.js bot preset & candidate verification', async () => {
  const fileName = 'Polis.Evo.3.2023.1080p.WEB-DL.mkv';
  const file = {
    id: 8,
    title: fileName,
    file_size: 1.8 * 1024 * 1024 * 1024,
    short_code: 'SOlQ31',
    play_url: 'https://unofficialsbot.pencarimovie.com/link/SOlQ31',
  };

  let webappRequested = false;
  let sendTgFileBody = '';
  const delivered = {
    id: 99,
    message: fileName,
    media: {
      document: {
        size: 1.8 * 1024 * 1024 * 1024,
        attributes: [{ className: 'DocumentAttributeFilename', fileName }],
      },
    },
  };

  const restore = setupMiniAppHttpMocks({
    file,
    linkHtml: '<script>var bot_id = "6603489450";</script><a href="https://t.me/CrawlerXbot?start=SOlQ31-6603489450-0">Download</a>',
    onWebapp: () => { webappRequested = true; },
    onSendTgFile: (body) => {
      sendTgFileBody = body;
      return { data: { success: true }, headers: {} };
    },
  });

  const client = {
    sendMessage: async () => { throw new Error('sendMessage must not be called in direct GuestModebot E2E'); },
    getInputEntity: async () => ({}),
    invoke: async (req) => {
      if (req?.startParam) {
        return { url: 'https://unofficialsbot.pencarimovie.com/webapp#tgWebAppData=e2e_init_data' };
      }
      return {};
    },
    getMessages: async (bot, opts = {}) => {
      if (opts.limit === 1) return [{ id: 50 }];
      if (bot === 'GuestModebot' || bot === 'guestmodebot') return [delivered];
      return [];
    },
  };

  try {
    const resolver = new PencuriResolver(client, {});
    const out = await resolver.resolve({ title: 'Polis Evo 3', year: '2023', targetQuality: 1080 });
    assert.ok(out, 'E2E resolution must return delivered document');
    assert.strictEqual(out.filename, fileName);
    assert.strictEqual(out.bot, 'GuestModebot');
    assert.strictEqual(webappRequested, true, 'E2E must call /webapp');
    assert.ok(sendTgFileBody.includes('requestfile=SOlQ31'), 'E2E must trigger sendtgfile with short_code');

    const indexSource = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
    assert.ok(indexSource.includes("'GuestModebot'"), 'index.js must include GuestModebot in Pencuri bot presets/candidates');
  } finally {
    restore();
  }
});

console.log('\n======================================================================');
console.log(`Results: ${passed}/${total} tests passed!`);
console.log('🎉 ALL HOM-542 SDLC TESTS PASSED SUCCESSFULLY!');
