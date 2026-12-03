// Read-only calls to grok.com, made from the content script so the user's login applies (spec §2.1–2.2).
import { GrokFormatError } from './parse.js';

const BASE = 'https://grok.com';
const POST_PATH = /^\/imagine\/post\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;

export class NotLoggedInError extends Error {
  constructor(message = 'Log in to Grok first') {
    super(message);
    this.name = 'NotLoggedInError';
  }
}

export class GrokHttpError extends Error {
  constructor(status) {
    super(`Grok returned HTTP ${status}`);
    this.name = 'GrokHttpError';
    this.status = status;
  }
}

export function parsePostUrl(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.hostname !== 'grok.com') return null;
  const m = url.pathname.match(POST_PATH);
  if (!m) return null;
  return { assetId: m[1].toLowerCase(), conversationId: url.searchParams.get('conversation') || null };
}

async function getJson(fetchImpl, path) {
  const res = await fetchImpl(BASE + path, { credentials: 'include', headers: { Accept: 'application/json' } });
  if (res.status === 401 || res.status === 403) throw new NotLoggedInError();
  if (!res.ok) throw new GrokHttpError(res.status);
  const text = await res.text();
  try {
    return { json: JSON.parse(text), text };
  } catch {
    // Grok serves an HTML login or challenge page with status 200 when the session is not valid.
    throw new NotLoggedInError();
  }
}

export async function resolveConversationId(post, fetchImpl = fetch) {
  if (post.conversationId) return post.conversationId;
  const { json } = await getJson(fetchImpl, '/rest/assets/' + post.assetId);
  if (!json || !json.sourceConversationId) throw new GrokFormatError('Asset has no sourceConversationId');
  return json.sourceConversationId;
}

export async function fetchSession(conversationId, fetchImpl = fetch) {
  const { json, text } = await getJson(
    fetchImpl,
    `/rest/app-chat/conversations/${conversationId}/responses?conversationKind=CONVERSATION_KIND_IMAGINE`,
  );
  return { payload: json, rawText: text };
}

const CONVERSATIONS_PATH = '/rest/app-chat/conversations';
const SESSION_PATH = /^\/rest\/app-chat\/conversations\/[0-9a-f-]{36}\/responses$/i;

// The only addresses the page will read on behalf of the side panel (see content/button.js).
export function isGalleryApiUrl(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  return url.origin === BASE && (url.pathname === CONVERSATIONS_PATH || SESSION_PATH.test(url.pathname));
}

// One page of the account's Imagine sessions, most recently changed first. pageToken null = first page.
export async function fetchConversationPage(pageToken, fetchImpl = fetch, pageSize = 40) {
  const query = new URLSearchParams({ pageSize: String(pageSize) });
  if (pageToken) query.set('pageToken', pageToken);
  query.set('kind', 'CONVERSATION_KIND_IMAGINE');
  const { json } = await getJson(fetchImpl, `${CONVERSATIONS_PATH}?${query}`);
  if (!json || !Array.isArray(json.conversations)) throw new GrokFormatError('Session list has no conversations');
  return {
    conversations: json.conversations
      .filter((c) => c && typeof c.conversationId === 'string')
      .map((c) => ({
        conversationId: c.conversationId,
        modifyTime: c.modifyTime || c.createTime || '',
        createTime: c.createTime || '',
        title: typeof c.title === 'string' ? c.title : '',
        starred: c.starred === true,
      })),
    nextPageToken: typeof json.nextPageToken === 'string' && json.nextPageToken ? json.nextPageToken : null,
  };
}
