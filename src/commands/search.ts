import {
    hasCapability,
    isValidSequenceValue,
    isServerRefusal,
    EXPANDED_RANGE_LIMIT,
    reportCommandError,
    getSelectedMailbox,
    packMessageRange,
    getMessageLimit,
    isAscending,
    setElements,
    yieldToEventLoop,
    type MessageLimitNotice
} from '../tools.js';
import { searchCompiler } from '../search-compiler.js';
import { parseEsearchResponse, checkEsearchAnswer } from './esearch-parser.js';
import { createImapError } from '../errors.js';
import type { ImapFlow } from '../imap-flow.js';
import type { ImapFlowError } from '../errors.js';
import type { ImapAttributeList, ImapAttributeNode, ImapCompileNode, ImapResponse } from '../handler/types.js';
import type { ESearchResult, SearchObject, SearchOptions, SearchReturnOption } from '../types.js';

// How many entries of an ESEARCH ALL set are expanded between two yields to the event loop
const EXPAND_YIELD_INTERVAL = 0x10000;

/**
 * Options for the SEARCH command
 */
export interface SearchCommandOptions extends SearchOptions {
    /** Called when the server searched a part of the messages only (RFC 9738 MESSAGELIMIT) */
    onMessageLimit?: ((notice: MessageLimitNotice) => void) | undefined;
}

/**
 * Tells the caller that walks a mailbox where the server stopped, if it did.
 *
 * @param options - Search options
 * @param response - Tagged response of the search
 */
function reportLimit(options: SearchCommandOptions, response: ImapResponse): void {
    const notice = getMessageLimit(response);
    if (notice && options.onMessageLimit) {
        options.onMessageLimit(notice);
    }
}

/**
 * Builds the RETURN clause of an extended search.
 *
 * @param returnOptions - The RETURN options of the search
 * @returns "RETURN (...)" as compile nodes, an empty list when no option is usable
 */
function buildReturnClause(returnOptions: SearchReturnOption[]): ImapCompileNode[] {
    const items: ImapAttributeNode[] = [];
    for (const opt of returnOptions) {
        if (typeof opt === 'string') {
            items.push({ type: 'ATOM', value: opt.toUpperCase() });
        } else if (opt && typeof opt.partial === 'string') {
            // RFC 9394: PARTIAL is an atom followed by the range atom, both inside RETURN (...)
            items.push({ type: 'ATOM', value: 'PARTIAL' }, { type: 'ATOM', value: opt.partial });
        }
    }
    return items.length ? [{ type: 'ATOM', value: 'RETURN' }, items] : [];
}

/**
 * The page of a search that asks for nothing but one PARTIAL page.
 *
 * @param returnOptions - The RETURN options of the search
 * @returns The PARTIAL range, false for any other set of options
 */
function onlyPartial(returnOptions: SearchReturnOption[] | undefined): string | false {
    const option = returnOptions && returnOptions.length === 1 ? returnOptions[0] : undefined;
    return option && typeof option === 'object' && typeof option.partial === 'string' ? option.partial : false;
}

/**
 * Strips the leading (TAG "X") correlator list and the optional UID atom from an
 * ESEARCH untagged response, leaving only the result keyword/value pairs.
 * The IMAP parser represents parenthesized groups as plain Arrays, not objects
 * with type: 'LIST'.
 *
 * @param attrs - Raw attribute array from the IMAP parser
 * @returns Attribute array starting at the first result keyword
 */
const stripEsearchPrefix = (attrs: ImapAttributeList): ImapAttributeList => {
    let start = 0;
    if (attrs[start] && Array.isArray(attrs[start])) start++;
    if (attrs[start] && typeof attrs[start]!.value === 'string' && (attrs[start]!.value as string).toUpperCase() === 'UID') start++;
    return attrs.slice(start);
};

/**
 * The failure path of both SEARCH forms. A NO or BAD answer is the server refusing the search,
 * which resolves false. Any other failure means the command never completed (the connection
 * closed or failed, the answer could not be read, the server throttled it), and is rethrown:
 * resolving false would read as "nothing matched" to a caller that treats a non-array result as
 * an empty one.
 *
 * @param connection - IMAP connection instance
 * @param err - The command error
 */
async function searchFailed(connection: ImapFlow, err: ImapFlowError): Promise<false> {
    await reportCommandError(connection, err);
    if (isServerRefusal(err)) {
        return false;
    }
    throw err;
}

/**
 * Searches for messages matching the specified criteria.
 *
 * @param connection - IMAP connection instance
 * @param query - Search query object, or true/empty object to match all messages
 * @param options - Search options
 * @param options.uid - If true, use UID SEARCH instead of SEARCH
 * @param options.returnOptions - ESEARCH RETURN options. When present AND the
 *   server advertises ESEARCH capability, triggers ESEARCH and returns an ESearchResult.
 *   Items are strings ('MIN','MAX','COUNT','ALL') or objects ({ partial: '1:100' }).
 *   When server lacks ESEARCH, falls back to plain SEARCH and returns number[].
 */
export default async function search(
    connection: ImapFlow,
    query: SearchObject | boolean | null | undefined,
    options?: SearchCommandOptions | undefined
): Promise<number[] | ESearchResult | false> {
    const mailbox = getSelectedMailbox(connection);
    if (!mailbox) {
        // nothing to do here
        return false;
    }

    options = options || {};

    let attributes: ImapCompileNode[];

    // Three query branches:
    // 1. Empty/truthy/all-only query -> use IMAP "SEARCH ALL" to match every message
    // 2. Non-empty object -> compile into IMAP SEARCH criteria via searchCompiler
    // 3. Anything else (unexpected type) -> bail out with false
    if (!query || query === true || (typeof query === 'object' && (!Object.keys(query).length || (Object.keys(query).length === 1 && query.all)))) {
        // search for all messages
        attributes = [{ type: 'ATOM', value: 'ALL' }];
    } else if (query && typeof query === 'object') {
        // normal query
        attributes = searchCompiler(connection, query);
    } else {
        return false;
    }

    // ESEARCH is part of base IMAP4rev2
    const hasEsearch = hasCapability(connection, 'ESEARCH');
    const useEsearch = options.returnOptions && options.returnOptions.length > 0 && hasEsearch;

    // PARTIAL without ESEARCH (Yahoo): the page is asked for with RETURN (PARTIAL ...) all the
    // same and comes back as a plain SEARCH line, which the legacy path below reads
    const plainPartial = !hasEsearch && connection.capabilities.has('PARTIAL') ? onlyPartial(options.returnOptions) : false;
    const plainPartialClause = plainPartial ? buildReturnClause(options.returnOptions!) : [];

    if (useEsearch) {
        // If all returnOptions entries were invalid (e.g. objects lacking a string
        // `partial` field), the clause is empty. Emitting "RETURN ()" is technically
        // valid per RFC 4731 but returns nothing useful. Fall through to the legacy
        // SEARCH path instead so the caller gets a usable result.
        const returnClause = buildReturnClause(options.returnOptions!);
        if (returnClause.length > 0) {
            let esearchResult: ESearchResult = {};
            let response;
            try {
                response = await connection.exec(options.uid ? 'UID SEARCH' : 'SEARCH', [...returnClause, ...attributes], {
                    untagged: {
                        ESEARCH: async (untagged: ImapResponse) => {
                            if (!untagged || !untagged.attributes) return;
                            esearchResult = parseEsearchResponse(stripEsearchPrefix(untagged.attributes));
                        }
                    }
                });
                reportLimit(options, response.response);
                response.next();
                return esearchResult;
            } catch (err) {
                return await searchFailed(connection, err as ImapFlowError);
            }
        }
        // returnItems was empty - fall through to legacy SEARCH path below
    }

    // Legacy SEARCH path (no returnOptions, or server lacks ESEARCH)
    // A plain array, deduplicated once all responses are in: on a large mailbox the result
    // holds millions of numbers, and a Set costs several times the memory of an array
    let results: number[] = [];
    // How many numbers ESEARCH ALL expansions have added, see the budget below
    let esearchAdded = 0;
    // Why the answer could not be read in full, for the `strict` option: short fixed reasons, the
    // log entries keep the server text
    let problems = new Set<string>();
    let answered = false;
    let correlators: string[] = [];
    let response;
    try {
        response = await connection.exec(options.uid ? 'UID SEARCH' : 'SEARCH', [...plainPartialClause, ...attributes], {
            onUnparsedResponse: options.strict ? () => problems.add('unparseable response') : undefined,
            untagged: {
                SEARCH: async (untagged: ImapResponse) => {
                    answered = true;
                    if (!untagged) {
                        return;
                    }
                    // A line of plain numbers arrives already read into an array (see parser()),
                    // anything else as attribute tokens
                    let numbers = untagged.numbers;
                    let attributes = untagged.attributes || [];
                    let count = numbers ? numbers.length : attributes.length;
                    if (count) {
                        // The first array of numbers becomes the result itself, checked in place,
                        // so a large answer is not held twice
                        let target = numbers && !results.length ? numbers : results;
                        let size = target === results ? results.length : 0;
                        let truncated = false;
                        let discarded = false;
                        for (let i = 0; i < count; i++) {
                            // The result set is server-controlled and accumulated across
                            // responses, so stop at the same absolute ceiling expandRange()
                            // uses - a server streaming SEARCH responses could otherwise
                            // grow the set until the process runs out of memory
                            /* c8 ignore next 4 */ // reaching the ceiling needs 2^24 accumulated results, which no unit test can produce in reasonable time
                            if (size >= EXPANDED_RANGE_LIMIT) {
                                truncated = true;
                                break;
                            }
                            let attribute = attributes[i];
                            let value = numbers ? numbers[i] : attribute && typeof attribute.value === 'string' ? Number(attribute.value) : NaN;
                            // Same nz-number check the ESEARCH branch below applies. isNaN()
                            // is not enough: it passes '1e400' (Infinity), '-3' and '2.5', and
                            // a single one of those makes the sequence set compiled from this
                            // result set invalid, failing the caller's whole follow-up command
                            if (!isValidSequenceValue(value)) {
                                discarded = true;
                                continue;
                            }
                            target[size++] = value;
                        }
                        target.length = size;
                        results = target;
                        truncated = truncated || !!untagged.numbersTruncated;
                        if (truncated || discarded) {
                            noteDropped(problems, truncated, discarded);
                            connection.log.warn({
                                msg: 'Invalid entries in the SEARCH result',
                                truncated,
                                discarded,
                                cid: connection.id
                            });
                        }
                    }
                },

                // IMAP4rev2 servers answer even a plain SEARCH with an untagged
                // ESEARCH response (RFC 9051 deprecated the SEARCH response), so
                // both forms are collected into the same result set
                ESEARCH: async (untagged: ImapResponse) => {
                    answered = true;
                    if (!untagged || !untagged.attributes) {
                        return;
                    }
                    if (options.strict) {
                        let correlator = checkEsearchAnswer(untagged.attributes, !!options.uid, problems);
                        if (correlator !== undefined) {
                            correlators.push(correlator);
                        }
                    }
                    let parsed = parseEsearchResponse(stripEsearchPrefix(untagged.attributes));
                    if (plainPartial && !parsed.all && parsed.partial) {
                        // a server without the ESEARCH capability that answers the page the RFC 9394 way
                        parsed.all = parsed.partial.messages;
                    }
                    if (parsed.all) {
                        // Walk the compact sequence-set directly into the results - the ALL
                        // result may cover the entire mailbox, so expanding it into an
                        // intermediate array first would double the peak memory use.
                        // The set comes from an untrusted server: endpoints must be
                        // valid nz-numbers ('Infinity' would otherwise loop forever)
                        // and the expansion stops at the mailbox EXISTS count - a
                        // conforming server cannot match more messages than exist, so
                        // a hostile range like 1:4294967295 cannot exhaust memory.
                        // A '*' means "largest number in use": that is exactly EXISTS
                        // for message sequence numbers, while server-sent UID sets may
                        // not contain '*' at all (RFC 9051 section 4.1.1), so UID
                        // parts with '*' are dropped
                        let existsCount = () => mailbox.exists || 0;
                        // The budget counts what the expansions added, across responses, so
                        // a server repeating the same range cannot multiply it. The mailbox
                        // EXISTS count is itself server-supplied and can be absurdly large, so
                        // the budget is additionally capped at the same absolute ceiling
                        // expandRange() uses - a hostile server cannot bypass it by inflating
                        // EXISTS first
                        let overBudget = () => esearchAdded >= existsCount() || results.length >= EXPANDED_RANGE_LIMIT;
                        // Resolves false when the connection was closed while it waited
                        let add = (value: number): Promise<boolean> | true => {
                            results.push(value);
                            return ++esearchAdded % EXPAND_YIELD_INTERVAL ? true : yieldToEventLoop().then(() => !connection.isClosed);
                        };
                        let resolveId = (part: string) => (part === '*' ? (options.uid ? 0 : existsCount()) : Number(part));
                        let truncated = false;
                        let discarded = false;
                        sequenceSetLoop: for (let part of setElements(parsed.all)) {
                            part = part.trim();
                            let colon = part.indexOf(':');
                            if (colon < 0) {
                                let value = resolveId(part);
                                if (!isValidSequenceValue(value)) {
                                    discarded = true;
                                    continue;
                                }
                                if (overBudget()) {
                                    truncated = true;
                                    break;
                                }
                                let added = add(value);
                                if (added !== true && !(await added)) {
                                    return;
                                }
                                continue;
                            }
                            let first = resolveId(part.substring(0, colon));
                            let second = resolveId(part.slice(colon + 1));
                            if (!isValidSequenceValue(first) || !isValidSequenceValue(second)) {
                                discarded = true;
                                continue;
                            }
                            for (let id = Math.min(first, second); id <= Math.max(first, second); id++) {
                                if (overBudget()) {
                                    truncated = true;
                                    break sequenceSetLoop;
                                }
                                let added = add(id);
                                if (added !== true && !(await added)) {
                                    return;
                                }
                            }
                        }
                        if (truncated || discarded) {
                            noteDropped(problems, truncated, discarded);
                            connection.log.warn({
                                msg: 'Invalid entries in the ESEARCH ALL result',
                                truncated,
                                discarded,
                                cid: connection.id
                            });
                        }
                    }
                }
            }
        });
        reportLimit(options, response.response);
        response.next();
        // Sort numerically for consistent, predictable output order, then drop the duplicates
        // in place: servers may repeat numbers across multiple untagged responses
        // Skipped for an ordered answer, the usual case: it can hold millions of numbers
        if (!isAscending(results)) {
            results.sort((a, b) => a - b);
        }
        let unique = 0;
        for (let i = 0; i < results.length; i++) {
            if (!unique || results[i] !== results[unique - 1]) {
                results[unique++] = results[i]!;
            }
        }
        results.length = unique;
    } catch (err) {
        return await searchFailed(connection, err as ImapFlowError);
    }
    if (options.strict) {
        let tag = response.response.tag;
        if (!answered) {
            problems.add('no answer');
        }
        if (correlators.some(correlator => correlator !== tag)) {
            problems.add('correlator names another command');
        }
        if (problems.size) {
            throw createImapError('The SEARCH answer could not be read in full', 'InvalidSearchResponse', {
                command: options.uid ? 'UID SEARCH' : 'SEARCH',
                details: { problems: [...problems] }
            });
        }
    }
    if (plainPartial) {
        return { partial: { range: plainPartial, messages: packMessageRange(results) } };
    }
    return results;
}

/**
 * Records entries a SEARCH or ESEARCH ALL answer lost, for the `strict` option.
 *
 * @param problems - The problems of the search
 * @param truncated - Whether the result was cut short
 * @param discarded - Whether invalid entries were left out
 */
function noteDropped(problems: Set<string>, truncated: boolean, discarded: boolean): void {
    if (truncated) {
        problems.add('result truncated');
    }
    if (discarded) {
        problems.add('entries discarded');
    }
}
