import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ImapFlow } from '../src/imap-flow.js';
import { parser } from '../src/handler/imap-handler.js';

// ---------------------------------------------------------------------------
// Helpers for testing prototype methods on a mock context
// ---------------------------------------------------------------------------
const createFetchContext = (runOverride: any) => ({
    id: 'test-cid',
    mailbox: { path: 'INBOX', exists: 10 },
    isClosed: false,
    socket: { destroyed: false },
    resolveRange: async (range: any) => range,
    createConnectionError: ImapFlow.prototype.createConnectionError,
    pagingLimit: ImapFlow.prototype.pagingLimit,
    fetchResolved: ImapFlow.prototype.fetchResolved,
    run: runOverride
});

// The internal helpers a change (STORE, COPY, ...) goes through on its way to run()
const chunking = {
    pagingLimit: ImapFlow.prototype.pagingLimit,
    storeChunked: ImapFlow.prototype.storeChunked
};

function callFetch(ctx: any, range: any, query: any, options: any) {
    return ImapFlow.prototype.fetch.call(ctx, range, query, options);
}

describe('imapflow', () => {
    it('gives a refusal over the message limit or a sequence number its error code', () => {
        const code = (session: any, responseCode: string | false) => ImapFlow.prototype.limitErrorCode.call(session, responseCode);
        assert.equal(code({ uidOnly: false }, 'MESSAGELIMIT'), 'MessageLimitExceeded');
        assert.equal(code({ uidOnly: false }, 'UIDREQUIRED'), 'UidRequired');
        // LIMIT is any implementation limit (RFC 5530), the message limit only on a UIDONLY session
        assert.equal(code({ uidOnly: false }, 'LIMIT'), false);
        assert.equal(code({ uidOnly: true }, 'LIMIT'), 'MessageLimitExceeded');
        assert.equal(code({ uidOnly: true }, 'TRYCREATE'), false);
        assert.equal(code({ uidOnly: true }, false), false);
    });

    it('reports a message limit notice with or without a selected mailbox', () => {
        const events: any[] = [];
        const session = (mailbox: any, uidOnly = false) => ({
            uidOnly,
            mailbox,
            id: 'test-cid',
            log: { warn: () => {} },
            listenerCount: () => 1,
            emit: (name: string, event: any) => events.push([name, event])
        });
        const note = (ctx: any, line: string) =>
            parser(line).then(parsed => ImapFlow.prototype.noteMessageLimit.call(ctx, { command: 'UID STORE' } as any, parsed));
        return (async () => {
            await note(session({ path: 'INBOX' }), 'A1 OK [MESSAGELIMIT 5 8] done');
            await note(session(false), 'A1 OK [MESSAGELIMIT 5] done');
            // nothing to report: no code, and a UIDONLY session walks the mailbox itself
            await note(session({ path: 'INBOX' }), 'A1 OK done');
            await note(session({ path: 'INBOX' }, true), 'A1 OK [MESSAGELIMIT 5 8] done');
            assert.deepEqual(events, [
                ['messageLimit', { command: 'UID STORE', limit: 5, uid: 8, path: 'INBOX' }],
                ['messageLimit', { command: 'UID STORE', limit: 5 }]
            ]);
        })();
    });

    it('merges the UID maps of a COPY that was split under a message limit', async () => {
        const session = (results: any[]) => ({
            pagingLimit: () => 2,
            run: async () => results.shift()
        });
        const copy = (results: any[]) => ImapFlow.prototype.copyChunked.call(session(results) as any, 'COPY', '1,2,3,4', 'Archive', { uid: true });
        const map = (...pairs: [number, number][]) => new Map(pairs);

        let merged: any = await copy([
            { destination: 'Archive', uidMap: map([1, 11], [2, 12]) },
            { destination: 'Archive', uidMap: map([3, 13], [4, 14]) }
        ]);
        assert.deepEqual(
            [...merged.uidMap],
            [
                [1, 11],
                [2, 12],
                [3, 13],
                [4, 14]
            ]
        );
        // a server without UIDPLUS reports no map, for some commands or for all of them
        merged = await copy([{ destination: 'Archive' }, { destination: 'Archive', uidMap: map([3, 13]) }]);
        assert.deepEqual([...merged.uidMap], [[3, 13]]);
        merged = await copy([{ destination: 'Archive' }, { destination: 'Archive' }]);
        assert.deepEqual(merged, { destination: 'Archive' });
        assert.equal(await copy([false]), false);
    });

    it('ID names the platform unless the caller sets or clears it', () => {
        const base = { host: 'localhost', port: 143, logger: false as const, auth: { user: 'a', pass: 'b' } };
        assert.equal(new ImapFlow(base).clientInfo.os, process.platform);
        const custom = new ImapFlow({ ...base, clientInfo: { os: 'TestOS', 'os-version': '1.2' } });
        assert.equal(custom.clientInfo.os, 'TestOS');
        assert.equal(custom.clientInfo['os-version'], '1.2');
        assert.equal(new ImapFlow({ ...base, clientInfo: { os: false } }).clientInfo.os, false);
    });

    it('Create imapflow instance', () => {
        let imapFlow = new ImapFlow();
        assert.ok(imapFlow);
    });
    it('Create imapflow instance with custom logger', async () => {
        class CustomLogger {
            constructor() {}

            debug(obj: any) {
                console.log(JSON.stringify(obj));
            }

            info(obj: any) {
                console.log(JSON.stringify(obj));
            }

            warn(obj: any) {
                console.log(JSON.stringify(obj));
            }

            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            error(obj: any) {
                // we don't actually want to log anything here.
            }
        }

        let imapFlow = new ImapFlow({
            logger: new CustomLogger()
        });
        assert.ok(imapFlow);
        try {
            await imapFlow.connect();
        } catch (ex: any) {
            // it is PERFECTLY okay to have an exception here. We expect an ECONNREFUSED if an exception occurs.
            assert.equal(ex.code, 'ECONNREFUSED');
        }
    });

    // ---------------------------------------------------------------------------
    // setFlagColor tests
    // ---------------------------------------------------------------------------
    it('setFlagColor with valid color calls STORE for add and remove', async () => {
        let storeCalls: any = [];
        const ctx = {
            resolveRange: async (range: any) => range,
            ...chunking,
            run: async (command: any, range: any, flags: any, opts: any) => {
                storeCalls.push({ command, range, flags, operation: opts.operation });
                return true;
            }
        };

        let result = await ImapFlow.prototype.setFlagColor.call(ctx, '1:*', 'orange');

        assert.equal(storeCalls.length, 2, 'run should be called twice');

        assert.equal(storeCalls[0].command, 'STORE');
        assert.equal(storeCalls[0].operation, 'add');
        assert.ok(storeCalls[0].flags.indexOf('\\Flagged') >= 0, 'add flags should include \\Flagged');
        assert.ok(storeCalls[0].flags.indexOf('$MailFlagBit0') >= 0, 'add flags should include $MailFlagBit0');

        assert.equal(storeCalls[1].command, 'STORE');
        assert.equal(storeCalls[1].operation, 'remove');
        assert.ok(storeCalls[1].flags.indexOf('$MailFlagBit1') >= 0, 'remove flags should include $MailFlagBit1');
        assert.ok(storeCalls[1].flags.indexOf('$MailFlagBit2') >= 0, 'remove flags should include $MailFlagBit2');

        assert.ok(result, 'should return truthy result');
    });
    it('setFlagColor with invalid color returns false', async () => {
        let runCalled = false;
        const ctx = {
            resolveRange: async (range: any) => range,
            ...chunking,
            run: async () => {
                runCalled = true;
            }
        };

        let result = await ImapFlow.prototype.setFlagColor.call(ctx, '1:*', 'invalid');

        assert.strictEqual(result, false, 'should return false for invalid color');
        assert.ok(!runCalled, 'run should not be called');
    });
    it('setFlagColor with empty range returns false', async () => {
        let runCalled = false;
        const ctx = {
            resolveRange: async () => null,
            run: async () => {
                runCalled = true;
            }
        };

        let result = await ImapFlow.prototype.setFlagColor.call(ctx, '1:*', 'orange');

        assert.strictEqual(result, false, 'should return false for empty range');
        assert.ok(!runCalled, 'run should not be called');
    });
    it('setFlagColor with red calls STORE with Flagged in add', async () => {
        let storeCalls: any = [];
        const ctx = {
            resolveRange: async (range: any) => range,
            ...chunking,
            run: async (command: any, range: any, flags: any, opts: any) => {
                storeCalls.push({ command, range, flags, operation: opts.operation });
                return true;
            }
        };

        let result = await ImapFlow.prototype.setFlagColor.call(ctx, '1:*', 'red');

        // red is index 0 (all bits zero), so add should contain only \Flagged,
        // and remove should contain all three MailFlagBit flags
        assert.ok(storeCalls.length >= 1, 'run should be called at least once');

        let addCall: any = storeCalls.find((c: any) => c.operation === 'add');
        assert.ok(addCall, 'should have an add operation');
        assert.ok(addCall.flags.indexOf('\\Flagged') >= 0, 'add flags should include \\Flagged for red');

        let removeCall: any = storeCalls.find((c: any) => c.operation === 'remove');
        assert.ok(removeCall, 'should have a remove operation');
        assert.ok(removeCall.flags.indexOf('$MailFlagBit0') >= 0, 'remove flags should include $MailFlagBit0');
        assert.ok(removeCall.flags.indexOf('$MailFlagBit1') >= 0, 'remove flags should include $MailFlagBit1');
        assert.ok(removeCall.flags.indexOf('$MailFlagBit2') >= 0, 'remove flags should include $MailFlagBit2');

        assert.ok(result, 'should return truthy result');
    });

    // ---------------------------------------------------------------------------
    // status test
    // ---------------------------------------------------------------------------
    it('status delegates to run with STATUS command', async () => {
        let runArgs = null;
        const ctx = {
            run: async (...args: any[]) => {
                runArgs = args;
                return { messages: 10, unseen: 3 };
            }
        };

        let result = await ImapFlow.prototype.status.call(ctx, 'INBOX', { unseen: true });

        assert.deepEqual(runArgs, ['STATUS', 'INBOX', { unseen: true }], 'run should be called with correct arguments');
        assert.deepEqual(result, { messages: 10, unseen: 3 }, 'should return the result from run');
    });

    // ---------------------------------------------------------------------------
    // getQuota tests
    // ---------------------------------------------------------------------------
    it('getQuota delegates to run with QUOTA command', async () => {
        let runArgs = null;
        const ctx = {
            run: async (...args: any[]) => {
                runArgs = args;
                return { storage: { usage: 1024, limit: 10240 } };
            }
        };

        let result: any = await ImapFlow.prototype.getQuota.call(ctx, 'Sent');

        assert.deepEqual(runArgs, ['QUOTA', 'Sent'], 'run should be called with correct arguments');
        assert.ok(result.storage, 'should return quota result');
    });
    it('getQuota defaults path to INBOX', async () => {
        let runArgs = null;
        const ctx = {
            run: async (...args: any[]) => {
                runArgs = args;
                return { storage: { usage: 512, limit: 10240 } };
            }
        };

        let result: any = await ImapFlow.prototype.getQuota.call(ctx);

        assert.deepEqual(runArgs, ['QUOTA', 'INBOX'], 'run should be called with INBOX as default path');
        assert.ok(result.storage, 'should return quota result');
    });

    // ---------------------------------------------------------------------------
    // fetch generator: error propagation tests
    // ---------------------------------------------------------------------------
    it('fetch generator: run error propagates to consumer', async () => {
        const run = async () => {
            throw new Error('FETCH failed');
        };
        const ctx = createFetchContext(run);
        let caught = false;
        try {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            for await (let msg of (callFetch as any)(ctx, '1:5', { uid: true })) {
                // should not reach here
            }
        } catch (err: any) {
            caught = true;
            assert.equal(err.message, 'FETCH failed');
        }
        assert.ok(caught, 'error was caught');
    });
    it('fetch generator: socket destroyed mid-iteration throws EConnectionClosed', async () => {
        const run = async (cmd: any, range: any, query: any, opts: any) => {
            for (let i = 0; i < 3; i++) {
                await new Promise<void>(resolve => {
                    opts.onUntaggedFetch({ seq: i + 1, uid: 400 + i }, () => resolve());
                });
            }
        };
        const ctx = createFetchContext(run);
        let caught = false;
        try {
            for await (let msg of (callFetch as any)(ctx, '1:3', { uid: true })) {
                if (msg.seq === 1) {
                    ctx.socket.destroyed = true;
                }
            }
        } catch (err: any) {
            caught = true;
            assert.equal(err.code, 'EConnectionClosed');
        }
        assert.ok(caught, 'error was caught');
    });
});
