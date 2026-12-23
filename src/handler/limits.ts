// Shared response-size limits for the IMAP parser. Kept in one place so the streaming parser
// (ImapStream) and the standalone token parser cannot drift apart, and so the documented
// defaults in the ImapFlowOptions type describe both paths.

import { createImapError, type ImapFlowError } from '../errors.js';

// Maximum allowed literal size: 1GB (1073741824 bytes)
export const MAX_LITERAL_SIZE = 1024 * 1024 * 1024;

// Default maximum length of a single line (a response without a literal). Matches the literal cap:
// large literal-free responses (e.g. big SEARCH/LIST results) are legitimate, so this bound exists
// only to stop a server that never sends a line terminator, not to constrain normal traffic.
export const MAX_LINE_SIZE = MAX_LITERAL_SIZE;

// Default maximum total size of a single assembled response: every line segment and literal of
// one response combined. The per-line and per-literal caps alone cannot stop a server that
// spreads attacker-controlled bytes across an unbounded number of tokens of a single response
// (e.g. one FETCH answer carrying many maximum-size literals).
//
// Deliberately above the literal cap: the response total also carries the literal's marker line
// and the rest of the response framing, so a cap equal to MAX_LITERAL_SIZE would make a literal
// of exactly the maximum permitted size impossible to receive. Configuring both limits calls for
// the same headroom - set maxResponseSize above maxLiteralSize, not equal to it.
export const MAX_RESPONSE_SIZE = 2 * MAX_LITERAL_SIZE;

// Default maximum number of tokens (atoms, strings, literals, lists and the other parse tree
// nodes) in a single response. The byte limits bound what a server sends, not what parsing it
// costs: every token becomes a tree node and an attribute object, around a hundred bytes of heap
// for a two-byte "1 ", so a line of many small tokens costs fifty times its size. A legitimate
// response stays far below this (the long one, a SEARCH answer of plain numbers, is read without
// the tokenizer, see parser()), so the bound only stops a server that floods one response.
export const MAX_RESPONSE_TOKENS = 1000000;

// Upper bound for expanding server-supplied sequence sets and for the numbers of a SEARCH
// answer. 2^24 entries in total is far beyond any legitimate mailbox while keeping the worst-case
// result of a hostile answer bounded. Re-exported from tools.ts, where the commands use it.
export const EXPANDED_RANGE_LIMIT = 0x1000000;

// Most messages a COPYUID answer may name to be turned into a uidMap. A Map entry costs several
// times the array entry EXPANDED_RANGE_LIMIT was chosen for, and the two sets are a few bytes on
// the wire. The mailbox size is no usable bound, the server chooses that too.
export const MAX_UID_MAP_ENTRIES = 0x100000;

// Most messages a UIDONLY session pages through at a time, whatever message limit the server
// advertises: a page is expanded and sorted in one go. Real limits are a few thousand at most.
export const MAX_PAGE_SIZE = 0x10000;

// How much of the offending input a parse error carries along. The error travels whole into log
// entries (pino copies every property of a logged error) and into the rejection of the command
// the line belonged to, and the line can be as long as the configured line cap.
export const ERROR_CONTEXT_LENGTH = 1024;

/**
 * The input a parse error carries: a bounded prefix with the full length.
 *
 * @param input - The input that failed to parse
 * @returns The bounded prefix and the full length
 */
export const boundedInput = (input: string): { input: string; inputLength: number } => ({
    input: input.slice(0, ERROR_CONTEXT_LENGTH),
    inputLength: input.length
});

/**
 * Normalizes a configured size limit. A non-negative integer is honored as-is (including 0, which
 * means "reject anything non-empty"), and `Infinity` disables the limit; anything else falls back
 * to the default, so an explicit 0 is not silently swallowed the way `value || DEFAULT` would
 * swallow it.
 *
 * @param value - The configured value.
 * @param defaultValue - Fallback when the value is not a usable limit.
 * @returns The normalized limit.
 */
export const normalizeLimit = (value: unknown, defaultValue: number): number =>
    (Number.isInteger(value) || value === Infinity) && (value as number) >= 0 ? (value as number) : defaultValue;

/**
 * Builds the `LiteralTooLarge` error. One shape for every place a literal is refused, so callers
 * can rely on `code`, `literalSize` and `maxSize` regardless of which parser rejected it.
 *
 * @param literalSize - The declared literal size.
 * @param maxSize - The bound that was exceeded.
 * @param reason - What the bound was, when it is not the configured maximum.
 * @returns The error to emit or throw.
 */
export const createLiteralTooLargeError = (literalSize: number, maxSize: number, reason?: string | null | undefined): ImapFlowError =>
    createImapError(`Literal size ${literalSize} exceeds ${reason || `maximum allowed size of ${maxSize} bytes`}`, 'LiteralTooLarge', {
        literalSize,
        maxSize
    });
