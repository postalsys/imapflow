/* eslint-disable new-cap */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import searchCommand from '../../src/commands/search.js';
import { parser } from '../../src/handler/imap-handler.js';
import { createMockConnection } from '../fixtures/mock-connection.js';

describe('commands/search', () => {
    it('Commands: search with ALL', async () => {
        let execArgs: any = null;
        const connection = createMockConnection({
            state: 3,
            exec: async (cmd: any, attrs: any, opts: any) => {
                execArgs = { cmd, attrs };
                // Simulate SEARCH response
                if (opts && opts.untagged && opts.untagged.SEARCH) {
                    await opts.untagged.SEARCH({
                        attributes: [{ value: '1' }, { value: '2' }, { value: '3' }]
                    });
                }
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, true, {});
        assert.deepEqual(result, [1, 2, 3]);
        assert.equal(execArgs.cmd, 'SEARCH');
    });
    it('Commands: search collects results from an ESEARCH reply to plain SEARCH', async () => {
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['IMAP4rev2', true]]),
            exec: async (cmd: any, attrs: any, opts: any) => {
                // IMAP4rev2 servers answer a plain SEARCH with an untagged ESEARCH
                // response instead of the deprecated SEARCH response
                if (opts && opts.untagged && opts.untagged.ESEARCH) {
                    await opts.untagged.ESEARCH({
                        attributes: [
                            [
                                { type: 'ATOM', value: 'TAG' },
                                { type: 'STRING', value: 'A282' }
                            ],
                            { type: 'ATOM', value: 'ALL' },
                            { type: 'ATOM', value: '1:3,5' }
                        ]
                    });
                }
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, true, {});
        assert.deepEqual(result, [1, 2, 3, 5]);
    });
    it('Commands: search returns empty array for an ESEARCH reply without ALL', async () => {
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['IMAP4rev2', true]]),
            exec: async (cmd: any, attrs: any, opts: any) => {
                // RFC 9051: an ESEARCH response with no matches omits the ALL item
                if (opts && opts.untagged && opts.untagged.ESEARCH) {
                    await opts.untagged.ESEARCH({
                        attributes: [
                            [
                                { type: 'ATOM', value: 'TAG' },
                                { type: 'STRING', value: 'A282' }
                            ],
                            { type: 'ATOM', value: 'COUNT' },
                            { type: 'ATOM', value: '0' }
                        ]
                    });
                }
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, true, {});
        assert.deepEqual(result, []);
    });
    it('Commands: search caps a hostile ESEARCH ALL range at the mailbox size', async () => {
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['IMAP4rev2', true]]),
            mailbox: { path: 'INBOX', exists: 100 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                // A few bytes of hostile response must not expand into billions of ids
                await opts.untagged.ESEARCH({
                    attributes: [
                        { type: 'ATOM', value: 'ALL' },
                        { type: 'ATOM', value: '1:4294967295' }
                    ]
                });
                return { next: () => {} };
            }
        });

        const result: any = await searchCommand(connection, true, {});
        // A conforming server cannot match more messages than the mailbox holds
        assert.equal(result.length, 100);
        assert.equal(result[0] as any, 1);
        assert.equal(result[99] as any, 100);
    });
    it('Commands: search resolves * in an ESEARCH ALL sequence-set', async () => {
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['IMAP4rev2', true]]),
            mailbox: { path: 'INBOX', exists: 5 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                await opts.untagged.ESEARCH({
                    attributes: [
                        { type: 'ATOM', value: 'ALL' },
                        { type: 'ATOM', value: '3:*' }
                    ]
                });
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, true, {});
        // '*' means the largest sequence number in use, which is the EXISTS count
        assert.deepEqual(result, [3, 4, 5]);
    });
    it('Commands: search drops * from ESEARCH UID results', async () => {
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['IMAP4rev2', true]]),
            mailbox: { path: 'INBOX', exists: 5, uidNext: 1000 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                await opts.untagged.ESEARCH({
                    attributes: [
                        [
                            { type: 'ATOM', value: 'TAG' },
                            { type: 'STRING', value: 'A1' }
                        ],
                        { type: 'ATOM', value: 'UID' },
                        { type: 'ATOM', value: 'ALL' },
                        { type: 'ATOM', value: '7,3:*' }
                    ]
                });
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, true, { uid: true });
        // Server-sent UID sets may not contain '*' (RFC 9051 4.1.1) - the offending
        // part is dropped, valid parts are kept
        assert.deepEqual(result, [7]);
    });
    it('Commands: search discards invalid single values in an ESEARCH ALL set', async () => {
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['IMAP4rev2', true]]),
            mailbox: { path: 'INBOX', exists: 5 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                // '0' is not a valid nz-number and 'foo' is garbage - both single
                // values must be dropped while the valid one survives
                await opts.untagged.ESEARCH({
                    attributes: [
                        { type: 'ATOM', value: 'ALL' },
                        { type: 'ATOM', value: '0,foo,4' }
                    ]
                });
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, true, {});
        assert.deepEqual(result, [4]);
    });
    it('Commands: search truncates single-value ESEARCH ALL entries at the mailbox size', async () => {
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['IMAP4rev2', true]]),
            mailbox: { path: 'INBOX', exists: 2 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                // More single values than the mailbox holds - the walk must stop at
                // the EXISTS budget instead of collecting the excess
                await opts.untagged.ESEARCH({
                    attributes: [
                        { type: 'ATOM', value: 'ALL' },
                        { type: 'ATOM', value: '1,2,3,4' }
                    ]
                });
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, true, {});
        assert.deepEqual(result, [1, 2]);
    });
    it('Commands: search ignores an ESEARCH reply without attributes on the plain path', async () => {
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['IMAP4rev2', true]]),
            exec: async (cmd: any, attrs: any, opts: any) => {
                // A degenerate untagged ESEARCH with no attributes must not crash
                // the collector or contribute results
                await opts.untagged.ESEARCH({ attributes: null });
                await opts.untagged.ESEARCH({
                    attributes: [
                        { type: 'ATOM', value: 'ALL' },
                        { type: 'ATOM', value: '2' }
                    ]
                });
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, true, {});
        assert.deepEqual(result, [2]);
    });
    it('Commands: search treats an ESEARCH ALL set without a mailbox size as empty', async () => {
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['IMAP4rev2', true]]),
            // No exists value at all - the budget is zero, nothing may be collected
            mailbox: { path: 'INBOX' },
            exec: async (cmd: any, attrs: any, opts: any) => {
                await opts.untagged.ESEARCH({
                    attributes: [
                        { type: 'ATOM', value: 'ALL' },
                        { type: 'ATOM', value: '1:3' }
                    ]
                });
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, true, {});
        assert.deepEqual(result, []);
    });
    it('Commands: search with UID option', async () => {
        let execCmd = null;
        const connection = createMockConnection({
            state: 3,
            exec: async (cmd: any, attrs: any, opts: any) => {
                execCmd = cmd;
                if (opts && opts.untagged && opts.untagged.SEARCH) {
                    await opts.untagged.SEARCH({ attributes: [{ value: '100' }] });
                }
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, { all: true }, { uid: true });
        assert.deepEqual(result, [100]);
        assert.equal(execCmd, 'UID SEARCH');
    });
    it('Commands: search with query object', async () => {
        const connection = createMockConnection({
            state: 3,
            exec: async (cmd: any, attrs: any, opts: any) => {
                // Check that search compiler was used
                assert.ok(attrs.some((a: any) => a.value === 'FROM'));
                if (opts && opts.untagged && opts.untagged.SEARCH) {
                    await opts.untagged.SEARCH({ attributes: [] });
                }
                return { next: () => {} };
            }
        });

        const result = await searchCommand(connection, { from: 'test@example.com' }, {});
        assert.ok(Array.isArray(result));
    });
    it('Commands: search skips when not selected', async () => {
        const connection = createMockConnection({
            state: 2 // AUTHENTICATED
        });

        const result = await searchCommand(connection, { all: true }, {});
        assert.equal(result, false);
    });
    it('Commands: search handles error', async () => {
        const connection = createMockConnection({
            state: 3,
            exec: async () => {
                const err: any = new Error('Search failed');
                err.response = { attributes: [] };
                err.responseStatus = 'NO';
                throw err;
            }
        });

        const result = await searchCommand(connection, { all: true }, {});
        assert.equal(result, false);
    });
    it('Commands: search resolves false on a BAD answer', async () => {
        const connection = createMockConnection({
            state: 3,
            exec: async () => {
                const err: any = new Error('Search failed');
                err.responseStatus = 'BAD';
                throw err;
            }
        });

        assert.equal(await searchCommand(connection, { all: true }, {}), false);
    });
    // A failure without a tagged answer used to resolve false too, which a caller reads as "nothing
    // matched" and so skips the range (#444)
    for (const returnOptions of [undefined, ['COUNT']]) {
        it(`Commands: search rejects when the command did not complete${returnOptions ? ' (ESEARCH)' : ''}`, async () => {
            const failure: any = new Error('Connection not available');
            failure.code = 'NoConnection';
            const connection = createMockConnection({
                state: 3,
                capabilities: new Map([['ESEARCH', true]]),
                exec: async () => {
                    throw failure;
                }
            });

            await assert.rejects(searchCommand(connection, { all: true }, { returnOptions: returnOptions as any }), failure);
        });
    }
    it('Commands: search asks a PARTIAL page from a server without ESEARCH and reads the plain SEARCH answer', async () => {
        const calls: any[] = [];
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['PARTIAL', true]]),
            exec: async (cmd: any, attrs: any, opts: any) => {
                calls.push({ cmd, attrs });
                await opts.untagged.SEARCH({ numbers: [882, 878, 40883] });
                return { next: () => {}, response: { tag: 'A1' } };
            }
        });

        const result = await searchCommand(connection, { seen: true }, { uid: true, returnOptions: [{ partial: '1:3' }] });
        assert.deepEqual(result, { partial: { range: '1:3', messages: '878,882,40883' } });
        assert.equal(calls[0].cmd, 'UID SEARCH');
        assert.deepEqual(calls[0].attrs.slice(0, 2), [
            { type: 'ATOM', value: 'RETURN' },
            [
                { type: 'ATOM', value: 'PARTIAL' },
                { type: 'ATOM', value: '1:3' }
            ]
        ]);
    });
    it('Commands: search reads an ESEARCH PARTIAL answer from a server that does not advertise ESEARCH', async () => {
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['PARTIAL', true]]),
            exec: async (cmd: any, attrs: any, opts: any) => {
                await opts.untagged.ESEARCH(await parser('* ESEARCH (TAG "A1") UID PARTIAL (1:3 878,882:883)'));
                return { next: () => {}, response: { tag: 'A1' } };
            }
        });

        const result = await searchCommand(connection, {}, { uid: true, returnOptions: [{ partial: '1:3' }] });
        assert.deepEqual(result, { partial: { range: '1:3', messages: '878,882:883' } });
    });
    it('Commands: search keeps the full result for other RETURN options without ESEARCH', async () => {
        const calls: any[] = [];
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['PARTIAL', true]]),
            exec: async (cmd: any, attrs: any, opts: any) => {
                calls.push(attrs);
                await opts.untagged.SEARCH({ numbers: [1, 2, 3] });
                return { next: () => {}, response: { tag: 'A1' } };
            }
        });

        // COUNT can be derived from the list, so nothing but the plain SEARCH is sent
        assert.deepEqual(await searchCommand(connection, {}, { uid: true, returnOptions: ['COUNT', { partial: '1:3' }] }), [1, 2, 3]);
        assert.ok(!JSON.stringify(calls[0]).includes('RETURN'));
    });
    it('Commands: search sends a plain SEARCH when no return option is usable', async () => {
        const calls: any[] = [];
        const connection = createMockConnection({
            state: 3,
            capabilities: new Map([['ESEARCH', true]]),
            exec: async (cmd: any, attrs: any, opts: any) => {
                calls.push(attrs);
                await opts.untagged.SEARCH({ numbers: [4, 2] });
                return { next: () => {}, response: { tag: 'A1' } };
            }
        });

        assert.deepEqual(await searchCommand(connection, {}, { uid: true, returnOptions: [{} as any] }), [2, 4]);
        assert.ok(!JSON.stringify(calls[0]).includes('RETURN'));
    });
    it('Commands: search rejects when the server throttled it', async () => {
        // Microsoft 365 answers a throttled command with BAD, which asks to try again later
        const failure: any = new Error('Request is throttled');
        failure.responseStatus = 'BAD';
        failure.code = 'ETHROTTLE';
        const connection = createMockConnection({
            state: 3,
            exec: async () => {
                throw failure;
            }
        });

        await assert.rejects(searchCommand(connection, { all: true }, {}), failure);
    });
    it('Commands: search reads a SEARCH line of plain numbers and drops duplicates across responses', async () => {
        const connection = createMockConnection({
            state: 3,
            exec: async (cmd: any, attrs: any, opts: any) => {
                await opts.untagged.SEARCH({ numbers: [9, 2, 0, 4294967296, 5] });
                await opts.untagged.SEARCH({ attributes: [{ type: 'ATOM', value: '5' }, null, { type: 'ATOM', value: '2' }] });
                await opts.untagged.SEARCH({ numbers: [9, 1] });
                return { next: () => {} };
            }
        });

        // 0 and 2^32 are not nz-numbers and are discarded
        assert.deepEqual(await searchCommand(connection, true, {}), [1, 2, 5, 9]);
    });
    it('Commands: search warns when the parser cut a SEARCH line short', async () => {
        const warnings: any[] = [];
        const connection = createMockConnection({
            state: 3,
            log: { warn: (entry: any) => warnings.push(entry), debug: () => {}, info: () => {}, error: () => {}, trace: () => {} },
            exec: async (cmd: any, attrs: any, opts: any) => {
                await opts.untagged.SEARCH({ numbers: [3, 1], numbersTruncated: true });
                return { next: () => {} };
            }
        });

        assert.deepEqual(await searchCommand(connection, true, {}), [1, 3]);
        assert.equal(warnings.length, 1);
        assert.equal(warnings[0].truncated, true);
    });
    it('Commands: search keeps an ESEARCH ALL range that overlaps a SEARCH answer whole', async () => {
        // The ESEARCH budget counts what the expansions added, so numbers already in the result
        // from a SEARCH response do not cut the range short
        const connection = createMockConnection({
            state: 3,
            mailbox: { path: 'INBOX', exists: 3 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                await opts.untagged.SEARCH({ numbers: [1, 2] });
                await opts.untagged.ESEARCH({
                    attributes: [
                        { type: 'ATOM', value: 'ALL' },
                        { type: 'SEQUENCE', value: '1:3' }
                    ]
                });
                return { next: () => {} };
            }
        });

        assert.deepEqual(await searchCommand(connection, true, {}), [1, 2, 3]);
    });
    it('Commands: search returns false for invalid query', async () => {
        const connection = createMockConnection({ state: 3 });

        const result = await searchCommand(connection, 'invalid-query' as any, {});
        assert.equal(result, false);
    });
    it('Commands: search error with serverResponseCode', async () => {
        let capturedErr: any = null;
        const connection = createMockConnection({
            state: 3,
            exec: async () => {
                const err: any = new Error('Search failed');
                err.responseStatus = 'NO';
                err.response = {
                    tag: 'A1',
                    command: 'NO',
                    attributes: [
                        {
                            type: 'SECTION',
                            section: [{ type: 'ATOM', value: 'CANNOT' }]
                        },
                        { type: 'TEXT', value: 'Search not allowed' }
                    ]
                };
                throw err;
            },
            log: {
                warn: (data: any) => {
                    capturedErr = data.err;
                },
                info: () => {},
                debug: () => {},
                trace: () => {},
                error: () => {}
            }
        });

        const result = await searchCommand(connection, { all: true }, {});
        assert.equal(result, false);
        assert.ok(capturedErr);
        assert.equal(capturedErr.serverResponseCode, 'CANNOT');
    });
});
