/* eslint-disable new-cap */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import appendCommand from '../../src/commands/append.js';
import { createMockConnection } from '../fixtures/mock-connection.js';

// BigInt() is a standard JS function but triggers new-cap rule

describe('commands/append', () => {
    it('Commands: append basic', async () => {
        let appendCalled = false;
        const connection = createMockConnection({
            state: 2, // AUTHENTICATED
            mailbox: { path: 'OtherFolder' }, // Different folder to avoid EXISTS handling
            exec: async (cmd: any) => {
                if (cmd === 'APPEND') {
                    appendCalled = true;
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        const result = await appendCommand(connection, 'INBOX', 'Test message content');
        assert.equal(appendCalled, true);
        assert.ok(result);
        assert.equal(result.destination, 'INBOX');
    });
    it('Commands: append with Buffer content', async () => {
        let contentAttr: any = null;
        const connection = createMockConnection({
            state: 2,
            mailbox: { path: 'OtherFolder' },
            exec: async (cmd: any, attrs: any) => {
                if (cmd === 'APPEND' && Array.isArray(attrs)) {
                    contentAttr = attrs.find(a => a && a.type === 'LITERAL');
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        const buffer = Buffer.from('Test message');
        await appendCommand(connection, 'INBOX', buffer);
        assert.ok(contentAttr);
        assert.ok(Buffer.isBuffer(contentAttr.value));
        assert.equal((contentAttr as any).value.toString(), 'Test message');
    });
    it('Commands: append sends a Uint8Array as the bytes it covers, without copying them', async () => {
        let contentAttr: any = null;
        const connection = createMockConnection({
            state: 2,
            mailbox: { path: 'OtherFolder' },
            exec: async (cmd: any, attrs: any) => {
                contentAttr = attrs.find((a: any) => a && a.type === 'LITERAL');
                return { next: () => {}, response: { attributes: [] } };
            }
        });

        // a view into a larger buffer, as TextEncoder output or a subarray gives
        const padded = new TextEncoder().encode('xxTest messageyy');
        const view = padded.subarray(2, padded.length - 2);
        await appendCommand(connection, 'INBOX', view);
        assert.ok(Buffer.isBuffer(contentAttr.value));
        assert.equal(contentAttr.value.toString(), 'Test message');
        assert.equal(contentAttr.value.buffer, padded.buffer, 'the same memory, not a copy');
    });
    it('Commands: append refuses content that is not bytes', async () => {
        let execCalled = false;
        const connection = createMockConnection({
            state: 2,
            exec: async () => {
                execCalled = true;
                return { next: () => {}, response: { attributes: [] } };
            }
        });

        // A stream or a plain object used to go out as a literal announced with the size of its
        // stringified form and no data, which left the session waiting for the missing bytes
        for (const content of [{ pipe: () => {} }, 12345, null, [1, 2, 3]]) {
            await assert.rejects(appendCommand(connection, 'INBOX', content as any), (err: any) => err.code === 'InvalidMessageContent');
        }
        assert.equal(execCalled, false);
    });
    it('Commands: append skips when not authenticated', async () => {
        const connection = createMockConnection({ state: 1 }); // NOT_AUTHENTICATED

        const result = await appendCommand(connection, 'INBOX', 'content');
        assert.equal(result, undefined);
    });
    it('Commands: append skips when no destination', async () => {
        const connection = createMockConnection({ state: 2 });

        const result = await appendCommand(connection, '', 'content');
        assert.equal(result, undefined);
    });
    it('Commands: append with flags', async () => {
        let execAttrs: any = null;
        const connection = createMockConnection({
            state: 2,
            mailbox: { path: 'OtherFolder', permanentFlags: new Set(['\\*']) },
            exec: async (cmd: any, attrs: any) => {
                if (cmd === 'APPEND' && Array.isArray(attrs)) {
                    execAttrs = attrs;
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        await appendCommand(connection, 'INBOX', 'content', ['\\Seen', '\\Flagged']);
        assert.ok(execAttrs);
        // Should have flags array between path and content
        const flagsAttr = execAttrs.find((a: any) => Array.isArray(a));
        assert.ok(flagsAttr);
        assert.ok(flagsAttr.some((f: any) => f.value === '\\Seen'));
        assert.ok(flagsAttr.some((f: any) => f.value === '\\Flagged'));
    });
    it('Commands: append with internal date', async () => {
        let execAttrs: any = null;
        const connection = createMockConnection({
            state: 2,
            mailbox: { path: 'OtherFolder' },
            exec: async (cmd: any, attrs: any) => {
                if (cmd === 'APPEND' && Array.isArray(attrs)) {
                    execAttrs = attrs;
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        const date = new Date('2024-01-15T10:30:00Z');
        await appendCommand(connection, 'INBOX', 'content', [], date);
        assert.ok(execAttrs);
        // Should have date string
        const dateAttr = execAttrs.find((a: any) => a && a.type === 'STRING');
        assert.ok(dateAttr);
        assert.ok(dateAttr.value.includes('2024'));
    });
    it('Commands: append checks APPENDLIMIT', async () => {
        const connection = createMockConnection({
            state: 2,
            capabilities: new Map([['APPENDLIMIT', 100]]), // 100 byte limit
            mailbox: { path: 'INBOX' }
        });

        const largeContent = Buffer.alloc(200, 'x'); // 200 bytes, exceeds limit

        try {
            await appendCommand(connection, 'INBOX', largeContent);
            assert.ok(false, 'Should have thrown');
        } catch (err: any) {
            assert.equal(err.serverResponseCode, 'APPENDLIMIT');
            assert.ok(err.message.includes('APPENDLIMIT') as any);
        }
    });
    it('Commands: append allows content within APPENDLIMIT', async () => {
        let execCalled = false;
        const connection = createMockConnection({
            state: 2,
            capabilities: new Map([['APPENDLIMIT', 1000]]),
            mailbox: { path: 'INBOX' },
            exec: async () => {
                execCalled = true;
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        const content = Buffer.alloc(500, 'x'); // Within limit
        await appendCommand(connection, 'INBOX', content);
        assert.equal(execCalled, true);
    });
    it('Commands: append with APPENDUID response', async () => {
        const connection = createMockConnection({
            state: 2,
            mailbox: { path: 'INBOX' },
            exec: async () => ({
                next: () => {},
                response: {
                    attributes: [
                        {
                            section: [
                                { value: 'APPENDUID' },
                                { value: '12345' }, // uidValidity
                                { value: '100' } // uid
                            ]
                        }
                    ]
                }
            })
        });

        const result: any = await appendCommand(connection, 'INBOX', 'content');
        assert.equal(result.uidValidity, BigInt(12345));
        assert.equal(result!.uid, 100);
    });
    it('Commands: append to current mailbox triggers EXISTS', async () => {
        let existsEmitted = false;
        const connection = createMockConnection({
            state: 3, // SELECTED
            mailbox: { path: 'INBOX', exists: 10 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                // Simulate EXISTS untagged response
                if (cmd === 'APPEND' && opts && opts.untagged && opts.untagged.EXISTS) {
                    await opts.untagged.EXISTS({ command: '11' });
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            },
            emit: (event: any) => {
                if (event === 'exists') existsEmitted = true;
            },
            search: async () => [100] // Return UID
        });

        await appendCommand(connection, 'INBOX', 'content');
        assert.equal(existsEmitted, true);
        assert.equal(connection.mailbox.exists, 11);
    });
    it('Commands: append runs NOOP to get sequence if not in EXISTS', async () => {
        let noopCalled = false;
        const connection = createMockConnection({
            state: 3,
            mailbox: { path: 'INBOX', exists: 10 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                if (cmd === 'NOOP') {
                    noopCalled = true;
                    if (opts && opts.untagged && opts.untagged.EXISTS) {
                        await opts.untagged.EXISTS({ command: '11' });
                    }
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            },
            emit: () => {},
            search: async () => [100] // Return UID
        });

        const result: any = await appendCommand(connection, 'INBOX', 'content');
        assert.equal(noopCalled, true);
        assert.equal(result.seq, 11);
    });
    it('Commands: append searches for UID if seq but no uid', async () => {
        let searchCalled = false;
        const connection = createMockConnection({
            state: 3,
            mailbox: { path: 'INBOX', exists: 10 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                if (opts && opts.untagged && opts.untagged.EXISTS) {
                    await opts.untagged.EXISTS({ command: '11' });
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            },
            emit: () => {},
            search: async () => {
                searchCalled = true;
                return [100];
            }
        });

        const result: any = await appendCommand(connection, 'INBOX', 'content');
        assert.equal(searchCalled, true);
        assert.equal(result.uid, 100);
    });
    it('Commands: append resolves without a UID when the UID lookup fails', async () => {
        const connection = createMockConnection({
            state: 3,
            mailbox: { path: 'INBOX', exists: 10 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                if (opts && opts.untagged && opts.untagged.EXISTS) {
                    await opts.untagged.EXISTS({ command: '11' });
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            },
            emit: () => {},
            search: async () => {
                throw new Error('Connection not available');
            }
        });

        // the message is stored, so the append must not reject and invite a duplicating retry
        const result: any = await appendCommand(connection, 'INBOX', 'content');
        assert.equal(result.seq, 11);
        assert.equal(result.uid, undefined);
    });
    it('Commands: append with BINARY and NULL bytes', async () => {
        let literalAttr: any = null;
        const connection = createMockConnection({
            state: 2,
            capabilities: new Map([['BINARY', true]]),
            mailbox: { path: 'INBOX' },
            exec: async (cmd: any, attrs: any) => {
                literalAttr = attrs.find((a: any) => a.type === 'LITERAL');
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        // Content with NULL byte
        const content = Buffer.concat([Buffer.from('test'), Buffer.from([0]), Buffer.from('data')]);
        await appendCommand(connection, 'INBOX', content);
        assert.ok(literalAttr);
        assert.equal(literalAttr.isLiteral8, true);
    });
    it('Commands: append without BINARY uses regular literal', async () => {
        let literalAttr: any = null;
        const connection = createMockConnection({
            state: 2,
            capabilities: new Map(), // No BINARY
            mailbox: { path: 'INBOX' },
            exec: async (cmd: any, attrs: any) => {
                literalAttr = attrs.find((a: any) => a.type === 'LITERAL');
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        const content = Buffer.concat([Buffer.from('test'), Buffer.from([0]), Buffer.from('data')]);
        await appendCommand(connection, 'INBOX', content);
        assert.ok(literalAttr);
        assert.equal(literalAttr.isLiteral8, false);
    });
    it('Commands: append marks the message literal as synchronizing', async () => {
        let literalAttr: any = null;
        const connection = createMockConnection({
            state: 2,
            capabilities: new Map([['LITERAL+', true]]),
            mailbox: { path: 'INBOX' },
            exec: async (cmd: any, attrs: any) => {
                literalAttr = attrs.find((a: any) => a.type === 'LITERAL');
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        await appendCommand(connection, 'Other', 'From: a@example.com\r\n\r\ntest', ['$Custom']);
        assert.equal(literalAttr.synchronizing, true);
    });
    it('Commands: append handles error', async () => {
        const connection = createMockConnection({
            state: 2,
            mailbox: { path: 'OtherFolder' },
            exec: async () => {
                const err: any = new Error('Append failed');
                err.response = { attributes: [] };
                throw err;
            }
        });

        try {
            await appendCommand(connection, 'INBOX', 'content');
            assert.ok(false, 'Should have thrown');
        } catch (err: any) {
            assert.equal(err.message, 'Append failed');
        }
    });
    it('Commands: append names the keywords of an APPEND the server answered with BAD', async () => {
        const refuse =
            (status: string, code = 'CLIENTBUG') =>
            async () => {
                const err: any = new Error('Command failed');
                err.responseStatus = status;
                err.response = {
                    tag: 'A1',
                    command: status,
                    attributes: [
                        { type: 'ATOM', value: '', section: [{ type: 'ATOM', value: code }] },
                        { type: 'TEXT', value: 'APPEND Command arguments invalid' }
                    ]
                };
                throw err;
            };
        const connection = createMockConnection({ state: 2, mailbox: { path: 'OtherFolder' }, exec: refuse('BAD') });

        await assert.rejects(appendCommand(connection, 'INBOX', 'content', ['\\Seen', '$Custom']), (err: any) => {
            assert.equal(err.code, 'AppendFlagsRejected');
            assert.deepEqual(err.details.keywords, ['$Custom']);
            return true;
        });
        // system flags alone do not explain a BAD
        await assert.rejects(appendCommand(connection, 'INBOX', 'content', ['\\Seen']), (err: any) => err.code === undefined);
        // a NO is the server's verdict on the message or the mailbox, not on the syntax
        connection.exec = refuse('NO') as any;
        await assert.rejects(appendCommand(connection, 'INBOX', 'content', ['$Custom']), (err: any) => err.code === undefined);
        // and a BAD with another response code is not how a fixed keyword set is reported
        connection.exec = refuse('BAD', 'TOOBIG') as any;
        await assert.rejects(appendCommand(connection, 'INBOX', 'content', ['$Custom']), (err: any) => err.code === undefined);
    });
    it('Commands: append reports no sequence number on a UIDONLY session', async () => {
        const execs: string[] = [];
        const connection = createMockConnection({
            state: 3,
            uidOnly: true,
            mailbox: { path: 'INBOX', exists: 4, permanentFlags: new Set(['\\*']) },
            exec: async (cmd: any, attrs: any, opts: any) => {
                execs.push(cmd);
                await opts.untagged.EXISTS({ command: '5' });
                return { next: () => {}, response: { attributes: [{ section: [{ value: 'APPENDUID' }, { value: '7' }, { value: '99' }] }] } };
            }
        });

        const result: any = await appendCommand(connection, 'INBOX', 'content');
        assert.equal(result.uid, 99);
        assert.equal(result.seq, undefined);
        assert.equal(connection.mailbox.exists, 5);
        assert.deepEqual(execs, ['APPEND']);
    });
    it('Commands: append filters invalid flags', async () => {
        let execAttrs: any = null;
        const connection = createMockConnection({
            state: 3, // SELECTED
            mailbox: {
                path: 'INBOX', // Destination is the selected mailbox, so its permanentFlags apply
                permanentFlags: new Set(['\\Seen', '\\Flagged']) // Only allow these
            },
            exec: async (cmd: any, attrs: any) => {
                if (cmd === 'APPEND' && Array.isArray(attrs)) {
                    execAttrs = attrs;
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        // Mix of valid and invalid flags
        await appendCommand(connection, 'INBOX', 'content', ['\\Seen', '\\CustomFlag', null, '\\Flagged'] as any);
        assert.ok(execAttrs);
        const flagsAttr = execAttrs.find((a: any) => Array.isArray(a));
        assert.ok(flagsAttr);
        // Should only contain allowed flags
        assert.equal(flagsAttr.length, 2);
    });
    it('Commands: append keeps flags when the destination is not the selected mailbox', async () => {
        let execAttrs: any = null;
        const connection = createMockConnection({
            state: 3, // SELECTED
            mailbox: {
                path: 'INBOX',
                // This allow-list describes INBOX, not the Drafts mailbox being appended to
                permanentFlags: new Set(['\\Seen'])
            },
            exec: async (cmd: any, attrs: any) => {
                if (cmd === 'APPEND' && Array.isArray(attrs)) {
                    execAttrs = attrs;
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        await appendCommand(connection, 'Drafts', 'content', ['\\Draft', '\\Seen']);
        assert.ok(execAttrs);
        const flagsAttr = execAttrs.find((a: any) => Array.isArray(a));
        assert.ok(flagsAttr, 'flags must be sent to the server');
        assert.deepEqual(
            flagsAttr.map((f: any) => f.value),
            ['\\Draft', '\\Seen']
        );
    });
    it('Commands: append keeps flags when the selected destination is read-only', async () => {
        let execAttrs: any = null;
        const connection = createMockConnection({
            state: 3, // SELECTED
            mailbox: {
                path: 'Drafts',
                readOnly: true,
                // Dovecot reports an empty PERMANENTFLAGS list for a mailbox opened with EXAMINE,
                // which says nothing about the flags APPEND accepts
                permanentFlags: new Set<string>()
            },
            exec: async (cmd: any, attrs: any) => {
                if (cmd === 'APPEND' && Array.isArray(attrs)) {
                    execAttrs = attrs;
                }
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        await appendCommand(connection, 'Drafts', 'content', ['\\Draft', '\\Seen']);
        assert.ok(execAttrs);
        const flagsAttr = execAttrs.find((a: any) => Array.isArray(a));
        assert.ok(flagsAttr, 'flags must be sent to the server');
        assert.deepEqual(
            flagsAttr.map((f: any) => f.value),
            ['\\Draft', '\\Seen']
        );
    });
    it('Commands: append logs the flags it drops', async () => {
        let warned: any = null;
        const connection = createMockConnection({
            state: 3, // SELECTED
            mailbox: {
                path: 'INBOX',
                permanentFlags: new Set(['\\Seen'])
            },
            log: {
                warn: (entry: any) => {
                    warned = entry;
                },
                info: () => {},
                error: () => {},
                debug: () => {},
                trace: () => {}
            },
            exec: async () => ({ next: () => {}, response: { attributes: [] } })
        });

        await appendCommand(connection, 'INBOX', 'content', ['\\Seen', 'MyKeyword', '\\Recent']);
        assert.ok(warned, 'a warning must be logged');
        assert.deepEqual(warned.dropped, ['MyKeyword', '\\Recent']);
        assert.equal(warned.path, 'INBOX');
    });
    it('Commands: append works from SELECTED state', async () => {
        let execCalled = false;
        const connection = createMockConnection({
            state: 3, // SELECTED
            mailbox: { path: 'OtherFolder', exists: 10 },
            exec: async () => {
                execCalled = true;
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        // Append to different folder than current
        const result: any = await appendCommand(connection, 'INBOX', 'content');
        assert.equal(execCalled, true);
        assert.equal(result.destination, 'INBOX');
    });
    it('Commands: append error with serverResponseCode', async () => {
        const connection = createMockConnection({
            state: 2,
            mailbox: { path: 'OtherFolder' },
            exec: async () => {
                const err: any = new Error('Append failed');
                err.response = {
                    tag: '*',
                    command: 'NO',
                    attributes: [
                        {
                            type: 'SECTION',
                            section: [{ type: 'ATOM', value: 'TRYCREATE' }]
                        },
                        { type: 'TEXT', value: 'Mailbox does not exist' }
                    ]
                };
                throw err;
            }
        });

        try {
            await appendCommand(connection, 'NonExistent', 'content');
            assert.ok(false, 'Should have thrown');
        } catch (err: any) {
            assert.equal(err.serverResponseCode, 'TRYCREATE');
        }
    });
    it('Commands: append with invalid APPENDUID values', async () => {
        const connection = createMockConnection({
            state: 2,
            mailbox: { path: 'OtherFolder' },
            exec: async () => ({
                next: () => {},
                response: {
                    attributes: [
                        {
                            type: 'ATOM',
                            section: [
                                { type: 'ATOM', value: 'APPENDUID' },
                                { type: 'ATOM', value: 'invalid' }, // Invalid uidValidity
                                { type: 'ATOM', value: 'notanumber' } // Invalid uid
                            ]
                        }
                    ]
                }
            })
        });

        const result = await appendCommand(connection, 'INBOX', 'content');
        assert.ok(result);
        assert.equal(result.uidValidity, undefined);
        assert.equal(result.uid, undefined);
    });
    // Sent-folder dedupe and draft handles treat uid + uidValidity as a server-confirmed identity
    const appendToSelected = (appendUid: string[] | false) => {
        let searchCalled = false;
        const connection = createMockConnection({
            state: 3,
            mailbox: { path: 'Sent', exists: 2 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                if (cmd === 'APPEND' && opts && opts.untagged && opts.untagged.EXISTS) {
                    await opts.untagged.EXISTS({ command: '3' });
                }
                return {
                    next: () => {},
                    response: {
                        attributes: appendUid ? [{ type: 'ATOM', section: ['APPENDUID', ...appendUid].map(value => ({ type: 'ATOM', value })) }] : []
                    }
                };
            },
            emit: () => {},
            search: async () => {
                searchCalled = true;
                return [902];
            }
        });
        return appendCommand(connection, 'Sent', 'content').then(result => ({ result, searchCalled }));
    };
    for (const [label, appendUid] of [
        ['a zero UID', ['1000', '0']],
        ['a non-numeric UID', ['1000', 'abc']],
        ['a UID set', ['1000', '902:903']],
        ['a missing UID', ['1000']]
    ] as const) {
        it(`Commands: append drops the UIDVALIDITY of an APPENDUID with ${label} and leaves the looked up UID unconfirmed`, async () => {
            const { result, searchCalled } = await appendToSelected([...appendUid]);
            assert.equal(searchCalled, true);
            assert.deepEqual(result, { destination: 'Sent', path: 'Sent', seq: 3, uid: 902 });
        });
    }
    it('Commands: append drops a zero UIDVALIDITY from APPENDUID and keeps the reported UID', async () => {
        const { result, searchCalled } = await appendToSelected(['0', '902']);
        assert.equal(searchCalled, false);
        assert.deepEqual(result, { destination: 'Sent', path: 'Sent', seq: 3, uid: 902 });
    });
    it('Commands: append keeps a valid APPENDUID without looking up the UID', async () => {
        const { result, searchCalled } = await appendToSelected(['1000', '902']);
        assert.equal(searchCalled, false);
        assert.deepEqual(result, { destination: 'Sent', path: 'Sent', seq: 3, uidValidity: BigInt(1000), uid: 902 });
    });
    it('Commands: append without UIDPLUS looks up the UID but reports no UIDVALIDITY', async () => {
        const { result, searchCalled } = await appendToSelected(false);
        assert.equal(searchCalled, true);
        assert.deepEqual(result, { destination: 'Sent', path: 'Sent', seq: 3, uid: 902 });
    });
    it('Commands: append NOOP error is caught', async () => {
        let noopCalled = false;
        const connection = createMockConnection({
            state: 3,
            mailbox: { path: 'INBOX', exists: 10 },
            exec: async (cmd: any) => {
                if (cmd === 'APPEND') {
                    return {
                        next: () => {},
                        response: { attributes: [] }
                    };
                }
                if (cmd === 'NOOP') {
                    noopCalled = true;
                    const err: any = new Error('NOOP failed');
                    err.response = { attributes: [] };
                    throw err;
                }
            }
        });

        // Append to current mailbox, expectExists = true
        const result = await appendCommand(connection, 'INBOX', 'content');
        assert.ok(result);
        assert.equal(noopCalled, true);
        // Should not throw, NOOP error is caught
    });
    it('Commands: append EXISTS updates mailbox count', async () => {
        let emittedEvent: any = null;
        const connection = createMockConnection({
            state: 3,
            mailbox: { path: 'INBOX', exists: 10 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                if (cmd === 'APPEND' && opts && opts.untagged && opts.untagged.EXISTS) {
                    await opts.untagged.EXISTS({ command: '11' }); // New count
                }
                return {
                    next: () => {},
                    response: {
                        attributes: [
                            {
                                type: 'ATOM',
                                section: [
                                    { type: 'ATOM', value: 'APPENDUID' },
                                    { type: 'ATOM', value: '12345' },
                                    { type: 'ATOM', value: '100' }
                                ]
                            }
                        ]
                    }
                };
            },
            emit: (event: any, data: any) => {
                if (event === 'exists') {
                    emittedEvent = data;
                }
            }
        });

        const result = await appendCommand(connection, 'INBOX', 'content');
        assert.ok(result);
        assert.equal(result.seq, 11);
        assert.equal(connection.mailbox.exists, 11);
        assert.ok(emittedEvent);
        assert.equal(emittedEvent.count, 11);
        assert.equal((emittedEvent as any).prevCount, 10);
    });
    it('Commands: append does not emit exists when count unchanged', async () => {
        let emittedEvent = null;
        const connection = createMockConnection({
            state: 3,
            mailbox: { path: 'INBOX', exists: 10 },
            exec: async (cmd: any, attrs: any, opts: any) => {
                if (cmd === 'APPEND' && opts && opts.untagged && opts.untagged.EXISTS) {
                    await opts.untagged.EXISTS({ command: '10' }); // Same count
                }
                return {
                    next: () => {},
                    response: {
                        attributes: [
                            {
                                type: 'ATOM',
                                section: [
                                    { type: 'ATOM', value: 'APPENDUID' },
                                    { type: 'ATOM', value: '12345' },
                                    { type: 'ATOM', value: '100' }
                                ]
                            }
                        ]
                    }
                };
            },
            emit: (event: any, data: any) => {
                if (event === 'exists') {
                    emittedEvent = data;
                }
            }
        });

        await appendCommand(connection, 'INBOX', 'content');
        assert.equal(emittedEvent, null); // No event emitted
    });
    it('Commands: append with both flags and date', async () => {
        let execAttrs: any = null;
        const connection = createMockConnection({
            state: 2,
            mailbox: { path: 'OtherFolder' },
            exec: async (cmd: any, attrs: any) => {
                execAttrs = attrs;
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        const testDate = new Date('2024-01-15T10:30:00Z');
        await appendCommand(connection, 'INBOX', 'content', ['\\Seen'], testDate);
        assert.ok(execAttrs);
        // Should have: path, flags array, date string, literal
        assert.equal(execAttrs.length, 4);
        // Flags array
        assert.ok(Array.isArray(execAttrs[1]));
        // Date string
        assert.equal((execAttrs[2] as any).type, 'STRING');
    });
    it('Commands: append with disableBinary does not use literal8', async () => {
        let execAttrs: any = null;
        const connection = createMockConnection({
            state: 2,
            mailbox: { path: 'OtherFolder' },
            capabilities: new Map([['BINARY', true]]),
            disableBinary: true,
            exec: async (cmd: any, attrs: any) => {
                execAttrs = attrs;
                return {
                    next: () => {},
                    response: { attributes: [] }
                };
            }
        });

        // Content with NULL byte
        const content = Buffer.from([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0x57, 0x6f, 0x72, 0x6c, 0x64]);
        await appendCommand(connection, 'INBOX', content);
        assert.ok(execAttrs);
        const literalAttr = execAttrs.find((a: any) => a && a.type === 'LITERAL');
        assert.ok(literalAttr);
        assert.equal(literalAttr.isLiteral8, false); // Not literal8 due to disableBinary
    });
});
