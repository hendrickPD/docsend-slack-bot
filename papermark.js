const { getSharedBrowser } = require('./browser');
const {
  EmailRequired,
  EmailRejected,
  PasscodeRequired,
  fetchBoundedJpeg,
  bufferFromEncoded,
  describeEncoded,
  slideMaxWidth,
  slideJpegQuality
} = require('./docsend');

const noop = async () => {};

const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
// /api/views/pages accepts at most 15 page numbers per request.
const PAGES_PER_REQUEST = 15;

/**
 * Papermark (papermark.com, the open-source DocSend alternative) renders a
 * document's pages to images server-side and hands the viewer their URLs
 * through a JSON API, so a conversion is plain HTTP:
 *
 *   1. GET the view page and read the link's settings out of the Next.js
 *      page data (email gate, passcode, agreement, document version).
 *   2. POST /api/views with the viewer's email (and passcode). The reply
 *      carries a viewId and the page list; the first ten pages come with
 *      signed image URLs, the rest are null.
 *   3. POST /api/views/pages with the viewId to sign the remaining URLs,
 *      fifteen at a time.
 *   4. Fetch every page image and re-encode it as a bounded JPEG, which
 *      createPDFFromScreenshots then lays out one per page.
 *
 * Step 4 goes through the shared Chromium so the decode and downscale are
 * done the same way as for DocSend slides (Papermark stores pages at 2x
 * scale, several MB each, more than the 512MB instance wants to hold).
 */

/**
 * The link requires a one-time code that Papermark emails to the address
 * we entered. The caller comes back with it (opts.verifyCode).
 */
class EmailCodeRequired extends Error {
  constructor(email) {
    super(`Papermark emailed a verification code to ${email}`);
    this.name = 'EmailCodeRequired';
    this.code = 'EMAIL_CODE_REQUIRED';
    this.email = email;
  }
}

/**
 * Something about the link the bot deliberately does not handle: an
 * agreement to accept, a dataroom, a file type with no page images. The
 * userMessage is posted to the thread as is.
 */
class Unsupported extends Error {
  constructor(userMessage) {
    super(userMessage);
    this.name = 'Unsupported';
    this.code = 'UNSUPPORTED';
    this.userMessage = userMessage;
  }
}

function isPapermarkUrl(url) {
  return /^https:\/\/(?:www\.)?papermark\.(?:com|io)\/view\//i.test(url);
}

async function fetchJson(url, { method = 'GET', body, cookie } = {}) {
  const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const resp = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual'
  });
  let data = null;
  const text = await resp.text();
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = { message: text.slice(0, 200) }; }
  return { status: resp.status, ok: resp.ok, data, setCookie: setCookieHeader(resp) };
}

// The link-session cookie from the view response, as a Cookie header value.
// Node 18.17's fetch has getSetCookie(); older runtimes join the values.
function setCookieHeader(resp) {
  const raw = typeof resp.headers.getSetCookie === 'function'
    ? resp.headers.getSetCookie()
    : (resp.headers.get('set-cookie') ? [resp.headers.get('set-cookie')] : []);
  return raw.map(c => c.split(';')[0].trim()).filter(Boolean).join('; ') || null;
}

/**
 * The link's settings and document, from the view page's __NEXT_DATA__.
 */
async function fetchLinkData(url) {
  const resp = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'follow' });
  if (!resp.ok) throw new Error(`Papermark returned HTTP ${resp.status} for the link`);
  const html = await resp.text();
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('Could not find the page data on the Papermark view page (layout changed?)');
  let next;
  try { next = JSON.parse(m[1]); } catch (e) { throw new Error(`Could not parse the Papermark page data: ${e.message}`); }
  const props = next.props?.pageProps || {};
  const linkData = props.linkData;
  if (!linkData) {
    const msg = props.error || props.message;
    throw new Error(msg ? `Papermark: ${msg}` : 'The Papermark page carried no link data (link removed or expired?)');
  }
  return { origin: new URL(resp.url || url).origin, linkData, props };
}

function passcodeFromMessage(messageText) {
  const m = (messageText || '').match(/pw:([^\s]+)/i);
  return m ? m[1] : null;
}

/**
 * Convert a Papermark document link to page images. Returns an array of
 * JPEG buffers in page order, like convertDocSendToPDF does for a single
 * document. Throws EmailRequired / PasscodeRequired / EmailRejected /
 * EmailCodeRequired / Unsupported for the caller to turn into a prompt.
 */
async function convertPapermarkToPDF(url, messageText, opts = {}) {
  const {
    email = null,
    verifyCode = null,
    onCheckpoint = noop,
    launchOptions = {}
  } = opts;

  console.log('Starting Papermark conversion for:', url);
  const { origin, linkData, props } = await fetchLinkData(url);
  const link = linkData.link || {};
  await onCheckpoint('papermark-link-data', {
    extra: { linkType: linkData.linkType, link: { ...link, document: link.document } }
  });

  if (linkData.linkType && linkData.linkType !== 'DOCUMENT_LINK') {
    throw new Unsupported(`This Papermark link is a ${linkData.linkType === 'DATAROOM_LINK' ? 'dataroom' : linkData.linkType.toLowerCase()}, which I can't convert yet. Open it directly: ${url}`);
  }
  if (link.isArchived) throw new Unsupported('This Papermark link has been archived by its owner.');
  if (link.expiresAt && new Date(link.expiresAt).getTime() < Date.now()) {
    throw new Unsupported('This Papermark link has expired.');
  }
  if (link.enableAgreement) {
    throw new Unsupported(`This Papermark link asks the viewer to accept an agreement before showing the document, which I won't do on your behalf. Open it directly: ${url}`);
  }
  const requiredFields = (link.customFields || []).filter(f => f.required);
  if (requiredFields.length) {
    throw new Unsupported(`This Papermark link asks for extra details before showing the document (${requiredFields.map(f => f.label || f.identifier).join(', ')}). Open it directly: ${url}`);
  }
  if (props.notionData?.rootNotionPageId) {
    throw new Unsupported(`This Papermark link shows a Notion page, not a document. Open it directly: ${url}`);
  }

  const document = link.document;
  const version = document?.versions?.[0];
  if (!document || !version) throw new Error('The Papermark link carries no document version');
  if (!version.hasPages) {
    throw new Unsupported(`This Papermark link is a *${document.name}* file without page previews (a video, archive or similar), so there is nothing to lay out as a PDF. Open it directly: ${url}`);
  }

  if (link.emailProtected && !email) throw new EmailRequired([]);
  const passcode = passcodeFromMessage(messageText);
  if (link.password && !passcode) throw new PasscodeRequired([]);

  // Step 2: record the view. The body mirrors what the viewer sends.
  const viewBody = {
    linkId: link.id,
    documentId: document.id,
    documentName: document.name,
    ownerId: document.ownerId ?? undefined,
    userId: null,
    documentVersionId: version.id,
    hasPages: version.hasPages,
    useAdvancedExcelViewer: !!props.useAdvancedExcelViewer,
    email: email || null,
    password: passcode || undefined,
    code: verifyCode || undefined
  };
  console.log(`Recording Papermark view (email: ${email ? 'yes' : 'no'}, passcode: ${passcode ? 'yes' : 'no'}, code: ${verifyCode ? 'yes' : 'no'})`);
  const view = await fetchJson(`${origin}/api/views`, { method: 'POST', body: viewBody });
  await onCheckpoint('papermark-view-response', {
    extra: { status: view.status, data: { ...view.data, pages: Array.isArray(view.data?.pages) ? `${view.data.pages.length} pages` : view.data?.pages } }
  });

  if (!view.ok) {
    const message = view.data?.message || `HTTP ${view.status}`;
    console.log(`Papermark refused the view: ${message}`);
    if (/invalid password/i.test(message)) throw new Error('Papermark rejected the passcode');
    if (/password is required/i.test(message)) throw new PasscodeRequired([]);
    if (/email is required/i.test(message)) throw new EmailRequired([]);
    if (/invalid code|request new access|access expired/i.test(message)) {
      // A wrong or stale verification code: ask for a fresh one.
      throw new EmailCodeRequired(email);
    }
    if (/invalid email|unauthorized access|access denied|not allowed|blocked/i.test(message)) {
      throw new EmailRejected(email, message.replace(/\.$/, ''), []);
    }
    if (view.status === 429) throw new Error('Papermark is rate limiting this link; try again in a minute');
    throw new Error(`Papermark refused the view: ${message}`);
  }

  if (view.data?.type === 'email-verification') throw new EmailCodeRequired(email);

  const { viewId, pages, fileType, file } = view.data || {};
  if (!Array.isArray(pages) || pages.length === 0) {
    throw new Unsupported(`This Papermark link is a ${fileType || 'file'} without page previews${file ? `; the file itself is at ${file}` : ''}. Open it directly: ${url}`);
  }
  console.log(`Papermark view ${viewId}: ${pages.length} pages (${fileType || 'pdf'})`);

  // Step 3: sign the page URLs outside the initial window.
  const byNumber = new Map();
  for (const p of pages) byNumber.set(p.pageNumber, p.file || null);
  const missing = [...byNumber.entries()].filter(([, f]) => !f).map(([n]) => n).sort((a, b) => a - b);
  for (let i = 0; i < missing.length; i += PAGES_PER_REQUEST) {
    const batch = missing.slice(i, i + PAGES_PER_REQUEST);
    const signed = await fetchJson(`${origin}/api/views/pages`, {
      method: 'POST',
      cookie: view.setCookie,
      body: { viewId, documentVersionId: version.id, pageNumbers: batch }
    });
    if (!signed.ok) throw new Error(`Papermark would not sign pages ${batch[0]}-${batch[batch.length - 1]}: ${signed.data?.message || `HTTP ${signed.status}`}`);
    for (const p of signed.data.pages || []) if (p.file) byNumber.set(p.pageNumber, p.file);
    console.log(`Signed page URLs ${batch[0]}-${batch[batch.length - 1]}`);
  }
  const ordered = [...byNumber.keys()].sort((a, b) => a - b);
  const unsigned = ordered.filter(n => !byNumber.get(n));
  if (unsigned.length) throw new Error(`Papermark gave no image URL for page${unsigned.length > 1 ? 's' : ''} ${unsigned.join(', ')}`);

  // Step 4: fetch and re-encode every page through a blank tab.
  const dedicated = Object.keys(launchOptions).length > 0;
  let browser;
  let page;
  const screenshots = [];
  try {
    if (dedicated) {
      const puppeteer = require('puppeteer');
      const { DEFAULT_LAUNCH_ARGS } = require('./browser');
      browser = await puppeteer.launch({ headless: 'new', args: DEFAULT_LAUNCH_ARGS, ...launchOptions });
    } else {
      browser = await getSharedBrowser();
    }
    page = await browser.newPage();
    await page.goto('about:blank');
    const maxWidth = slideMaxWidth();
    const quality = slideJpegQuality() / 100;
    for (const n of ordered) {
      const encoded = await page.evaluate(fetchBoundedJpeg, byNumber.get(n), maxWidth, quality);
      screenshots.push(bufferFromEncoded(encoded));
      console.log(`Fetched Papermark page ${n}/${ordered.length}: ${describeEncoded(encoded)}`);
    }
    await onCheckpoint('papermark-pages-fetched', { page, extra: { pages: screenshots.length } });
  } finally {
    if (dedicated && browser) await browser.close().catch(() => {});
    else if (page) await page.close().catch(() => {});
  }

  console.log(`Captured ${screenshots.length} Papermark pages`);
  return screenshots;
}

module.exports = { convertPapermarkToPDF, isPapermarkUrl, EmailCodeRequired, Unsupported };
