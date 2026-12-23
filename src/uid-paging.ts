// Message limits (RFC 9738 MESSAGELIMIT) on a UIDONLY session (RFC 9586): a command that addresses
// more messages than the limit is refused or answered in part, so the client never sends one.
// A UID set that can not hold more UIDs than the limit goes out as it is, a wider range is walked
// a page at a time, in whichever direction the server pages. Built on the client's command
// runner, the way download.ts is built on fetchOne().

import { createImapError } from './errors.js';
import { EXPANDED_RANGE_LIMIT, iterateRange, packMessageRange, type MessageLimitNotice } from './tools.js';
import type { ImapFlow } from './imap-flow.js';
import type { ESearchResult, FetchMessageObject, FetchOptions, FetchQueryObject, SearchObject, SearchOptions } from './types.js';

/** One command's worth of a UID set */
export interface UidPiece {
    /** The UID set to send */
    set: string;
    /** Set when the piece is a single range that may hold more messages than the limit */
    paged?: UidWindow | undefined;
}

/** A range of UIDs that is still to be walked */
export interface UidWindow {
    from: number;
    to: number | '*';
}

/** What the server returned for one page of a window */
export interface PageOutcome {
    /** How many rows or UIDs came back */
    count: number;
    /** The highest UID of the window among them, 0 for none */
    last: number;
    /** Set when the server stopped at its limit and said so (RFC 9738) */
    stopped?: MessageLimitNotice | undefined;
}

/** Options of one FETCH command of a walk */
export interface FetchPageOptions extends FetchOptions {
    /** Only this page of the messages the UID set matches (RFC 9394 PARTIAL) */
    partial?: string | undefined;
    /** Called when the server fetched a part of the messages only */
    onMessageLimit?: ((notice: MessageLimitNotice) => void) | undefined;
}

const PART = /^(\d+|\*)(?::(\d+|\*))?$/;

/** A set entry as its lowest and highest UID, false when it is not a number or a range */
const parsePart = (part: string): { from: number | '*'; to: number | '*' } | false => {
    const match = part.match(PART);
    if (!match) {
        return false;
    }
    const first = match[1] === '*' ? '*' : Number(match[1]);
    const second = match[2] === undefined ? first : match[2] === '*' ? '*' : Number(match[2]);
    if (first === '*' || second === '*') {
        // "*" is the highest UID in use, so it is the upper end whichever side it was written on
        const other = first === '*' ? second : first;
        return { from: other, to: '*' };
    }
    return { from: Math.min(first, second), to: Math.max(first, second) };
};

/**
 * Splits a UID set into pieces that each address at most `limit` messages, or are a single range
 * to page through.
 *
 * @param set - UID set, e.g. "1:5,7,100:*"
 * @param limit - The most messages one command may address
 * @returns The pieces in the order of the set. A set that can not be read is returned as one
 *   piece, for the server to judge
 */
export function splitUidSet(set: string, limit: number): UidPiece[] {
    const pieces: UidPiece[] = [];
    let current: string[] = [];
    let currentSpan = 0;
    const flush = () => {
        if (current.length) {
            pieces.push({ set: current.join(',') });
            current = [];
            currentSpan = 0;
        }
    };

    for (const part of set.split(',')) {
        const parsed = parsePart(part.trim());
        if (!parsed) {
            return [{ set }];
        }
        const { from, to } = parsed;
        if (from === '*') {
            // a lone "*": the one message with the highest UID
            current.push('*');
            currentSpan++;
            continue;
        }
        const span = to === '*' ? Infinity : to - from + 1;
        if (span > limit) {
            flush();
            pieces.push({ set: `${from}:${to}`, paged: { from, to } });
            continue;
        }
        if (currentSpan + span > limit) {
            flush();
        }
        current.push(part.trim());
        currentSpan += span;
    }
    flush();
    return pieces;
}

/** Whether a UID lies in a window */
export const inWindow = (uid: number, window: UidWindow): boolean => uid >= window.from && (window.to === '*' || uid <= window.to);

/**
 * The part of a window that is left after one page of it, whichever way the server pages. A
 * server that stopped at its limit (RFC 9738: the highest UIDs first) says where, the rest lies
 * below that UID. A full page asked for with PARTIAL (RFC 9394) holds the lowest UIDs, the rest
 * lies above its last one. Anything else was the last page.
 *
 * @param window - The window the page was asked from
 * @param page - What came back
 * @param limit - The page size
 * @returns The window to ask next, false when nothing is left
 * @throws MessageLimitExceeded when the server stopped without saying where
 */
export function nextWindow(window: UidWindow, page: PageOutcome, limit: number): UidWindow | false {
    let next: UidWindow;
    if (page.stopped) {
        // The UID has to lie in the window, so that the window can only shrink: a walk must never
        // reach messages the caller did not address, least of all one that deletes them
        if (!page.stopped.uid || !inWindow(page.stopped.uid, window)) {
            throw createImapError('The server handled a part of the messages and did not say where it stopped', 'MessageLimitExceeded');
        }
        next = { from: window.from, to: page.stopped.uid - 1 };
    } else if (page.count >= limit && page.last) {
        next = { from: page.last + 1, to: window.to };
    } else {
        return false;
    }
    return next.to === '*' || next.from <= next.to ? next : false;
}

/**
 * The UIDs of one page of an ESEARCH PARTIAL answer. The set is the server's to choose, so no
 * more of it is read than a page may hold.
 *
 * @param result - The search result
 * @param limit - The page size
 * @returns The UIDs in ascending order
 */
function pageUids(result: ESearchResult, limit: number): number[] {
    const uids: number[] = [];
    for (const uid of iterateRange(result.partial ? result.partial.messages : '')) {
        if (uids.push(uid) >= limit) {
            break;
        }
    }
    return uids.sort((a, b) => a - b);
}

/**
 * Walks the UIDs in use in a window, a page of at most `limit` at a time. "n:*" matches the last
 * message even when n lies past it (RFC 9051 section 6.4.8), such a UID is not part of the page.
 * The pages are asked for with the UID range as the only search key: with more keys Yahoo cuts
 * the page out of the range first and applies the other keys to it afterwards, so a short page
 * would not mean the end, and it answers nothing at all when ALL or a second UID key is among
 * them.
 *
 * @param client - The client, on a UIDONLY session
 * @param window - The UIDs to walk
 * @param limit - The message limit of the server
 * @yields The UIDs of a page, in ascending order
 * @throws MessageLimitExceeded when the server refuses to list the range
 */
export async function* uidPages(client: ImapFlow, window: UidWindow, limit: number): AsyncGenerator<number[], void, undefined> {
    const returnOptions = client.capabilities.has('PARTIAL') ? [{ partial: `1:${limit}` }] : [];
    let current: UidWindow | false = window;
    while (current) {
        const page: PageOutcome = { count: 0, last: 0 };
        const result: number[] | ESearchResult | false = await client.run(
            'SEARCH',
            { uid: `${current.from}:${current.to}` },
            { uid: true, returnOptions, onMessageLimit: (notice: MessageLimitNotice) => (page.stopped = notice) }
        );
        if (!result) {
            throw createImapError('Could not list the messages of a UID range', 'MessageLimitExceeded', { command: 'SEARCH' });
        }
        const listed = Array.isArray(result) ? result : pageUids(result, limit);
        const inside: UidWindow = current;
        const uids = listed.filter(uid => inWindow(uid, inside));
        if (uids.length) {
            yield uids;
        }
        page.count = listed.length;
        page.last = uids.at(-1) || 0;
        current = nextWindow(current, page, limit);
    }
}

/**
 * UID SEARCH on a UIDONLY session: every match, from commands that each address at most the
 * message limit. A part of the UID set that can not hold more is searched as it is, a wider range
 * one page of the mailbox at a time.
 *
 * @param client - The client
 * @param query - Search query
 * @param options - Search options
 * @returns The matching UIDs in ascending order, false when the server refused the search
 * @throws TooManyResponses when the pages add up to more than EXPANDED_RANGE_LIMIT UIDs
 */
export async function searchPaged(client: ImapFlow, query: SearchObject, options: SearchOptions): Promise<number[] | false> {
    const limit = client.pagingLimit();
    if (!limit || !query || typeof query !== 'object') {
        return (await client.run('SEARCH', query, options)) || false;
    }
    // ALL adds nothing to other keys and the UID key is replaced by the set of each command
    const keys = Object.fromEntries(Object.entries(query).filter(([key]) => key !== 'all' && key !== 'uid')) as SearchObject;
    const hasKeys = Object.keys(keys).length > 0;
    const results: number[] = [];
    const add = (uids: number[]) => {
        // Each answer is bounded on its own, the server chooses how many pages there are. Not cut
        // short: the result may be the messages to change
        if (results.length + uids.length > EXPANDED_RANGE_LIMIT) {
            throw createImapError(`SEARCH returned more than ${EXPANDED_RANGE_LIMIT} messages`, 'TooManyResponses', { command: 'SEARCH' });
        }
        for (const uid of uids) {
            results.push(uid);
        }
    };
    const searchIn = async (set: string): Promise<boolean> => {
        const uids: number[] | false = await client.run('SEARCH', { ...keys, uid: set }, { uid: true });
        add(uids || []);
        return !!uids;
    };

    for (const piece of splitUidSet(query.uid ? String(query.uid) : '1:*', limit)) {
        if (!piece.paged) {
            if (!(await searchIn(piece.set))) {
                return false;
            }
            continue;
        }
        for await (const page of uidPages(client, piece.paged, limit)) {
            if (!hasKeys) {
                add(page);
            } else if (!(await searchIn(`${page[0]}:${page.at(-1)}`))) {
                return false;
            }
        }
    }
    // the pieces follow the order of the caller's UID set and the pages the server's direction
    return results.sort((a, b) => a - b);
}

/**
 * The UID sets to send for a change (STORE, COPY, MOVE, EXPUNGE): the set itself, or on a UIDONLY
 * session with a message limit, sets of at most that many UIDs. A range that may hold more is
 * listed first, the server would stop at the limit otherwise.
 *
 * @param client - The client
 * @param resolved - The set the change applies to
 * @param options - Range options of the call
 * @yields The sets, one for each command
 */
export async function* uidChunks(client: ImapFlow, resolved: string, options: { uid?: boolean | undefined }): AsyncGenerator<string, void, undefined> {
    const limit = client.pagingLimit();
    if (!limit || !options.uid) {
        yield resolved;
        return;
    }
    for (const piece of splitUidSet(resolved, limit)) {
        if (!piece.paged) {
            yield piece.set;
            continue;
        }
        for await (const page of uidPages(client, piece.paged, limit)) {
            yield packMessageRange(page);
        }
    }
}

/**
 * Runs a change once for every set. A failure of the first command is returned as it is, nothing
 * was changed then. A later one rejects: a part of the messages is changed already, which a
 * plain `false` would not tell.
 *
 * @param sets - The UID sets, see uidChunks()
 * @param command - Command name for the error
 * @param exec - Runs the change for one set, a falsy result is a failure
 * @param merge - Adds a later result to the first one
 * @returns The result of the first command, undefined when there was no set
 * @throws PartialOperation when a command after the first one failed, `details.completed` lists the sets that were done
 */
export async function runChunked<T>(
    sets: AsyncIterable<string> | Iterable<string>,
    command: string,
    exec: (set: string) => Promise<T>,
    merge?: ((first: T, next: T) => void) | undefined
): Promise<T | undefined> {
    let first: T | undefined;
    const completed: string[] = [];
    for await (const set of sets) {
        const result = await exec(set);
        if (!result && !completed.length) {
            return result;
        }
        if (!result) {
            throw createImapError(`${command} failed after ${completed.length} of the commands it was split into completed`, 'PartialOperation', {
                command,
                details: { completed }
            });
        }
        if (!completed.length) {
            first = result;
        } else if (merge) {
            merge(first as T, result);
        }
        completed.push(set);
    }
    return first;
}

/**
 * Fetches a window of UIDs, at most `limit` messages per command.
 *
 * @param client - The client
 * @param window - The UIDs to fetch
 * @param limit - The message limit of the server
 * @param query - Fetch query
 * @param options - Fetch options
 * @yields Message data objects
 */
async function* fetchPages(
    client: ImapFlow,
    window: UidWindow,
    limit: number,
    query: FetchQueryObject,
    options: FetchOptions
): AsyncGenerator<FetchMessageObject, void, undefined> {
    const partial = client.capabilities.has('PARTIAL') ? `1:${limit}` : undefined;
    let current: UidWindow | false = window;
    while (current) {
        const page: PageOutcome = { count: 0, last: 0 };
        const pageOptions: FetchPageOptions = Object.assign({}, options, { partial, onMessageLimit: (notice: MessageLimitNotice) => (page.stopped = notice) });
        for await (const message of client.fetchResolved(`${current.from}:${current.to}`, query, pageOptions)) {
            page.count++;
            if (inWindow(message.uid, current)) {
                page.last = Math.max(page.last, message.uid);
                yield message;
            }
        }
        current = nextWindow(current, page, limit);
    }
}

/**
 * FETCH on a UIDONLY session with a message limit: the messages of a UID set, from commands that
 * each address at most `limit` of them.
 *
 * @param client - The client
 * @param resolved - The UID set
 * @param query - Fetch query
 * @param options - Fetch options
 * @param limit - The message limit of the server
 * @yields Message data objects
 */
export async function* fetchPaged(
    client: ImapFlow,
    resolved: string,
    query: FetchQueryObject,
    options: FetchOptions,
    limit: number
): AsyncGenerator<FetchMessageObject, void, undefined> {
    for (const piece of splitUidSet(resolved, limit)) {
        if (piece.paged) {
            yield* fetchPages(client, piece.paged, limit, query, options);
        } else {
            yield* client.fetchResolved(piece.set, query, options);
        }
    }
}
