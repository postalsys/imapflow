import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Heap budgets: a session runs in a child process whose V8 heap is capped with
// --max-old-space-size, so a response that costs many times its own size while it is parsed
// aborts the child with "heap out of memory" instead of passing unnoticed. The byte limits
// (maxLineLength, maxResponseSize) bound what a server sends, these tests bound what the client
// makes of it. The child loads the CommonJS build, so `npm test` (which builds first) covers it.
//
// A scenario is the body of an async function that gets `ImapFlow`, a `serve(handlers)` that
// starts an in-process server answering the commands in `handlers` (and a minimal session
// around them), and returns a JSON-serializable result for the test to check. A handler gets the
// command line as `line`, and `globalThis.clientOptions` adds client options.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(root, 'dist', 'cjs', 'imap-flow.js');

const harness = `
const net = require('node:net');
const { ImapFlow } = require(${JSON.stringify(entry)});

const serve = handlers =>
    new Promise(resolve => {
        const server = net.createServer(socket => {
            socket.on('error', () => {});
            socket.write('* OK ready\\r\\n');
            let buf = '';
            socket.on('data', chunk => {
                buf += chunk.toString('latin1');
                let idx;
                while ((idx = buf.indexOf('\\r\\n')) >= 0) {
                    const line = buf.slice(0, idx);
                    buf = buf.slice(idx + 2);
                    const [tag, command = '', sub = ''] = line.split(' ');
                    const name = command.toUpperCase() === 'UID' ? sub.toUpperCase() : command.toUpperCase();
                    const ok = text => socket.write(tag + ' OK ' + (text || 'done') + '\\r\\n');
                    if (handlers[name]) {
                        handlers[name]({ socket, ok, line });
                    } else if (name === 'CAPABILITY') {
                        socket.write('* CAPABILITY IMAP4rev1\\r\\n');
                        ok();
                    } else if (name === 'SELECT' || name === 'EXAMINE') {
                        socket.write('* 1 EXISTS\\r\\n* OK [UIDVALIDITY 1] ok\\r\\n');
                        ok('[READ-WRITE] done');
                    } else {
                        ok();
                    }
                }
            });
        });
        server.listen(0, '127.0.0.1', () => resolve(server));
    });

const run = async () => {
    const server = await serve(globalThis.handlers);
    const client = new ImapFlow({
        host: '127.0.0.1',
        port: server.address().port,
        secure: false,
        logger: false,
        disableAutoIdle: true,
        auth: { user: 'u', pass: 'p' },
        ...(globalThis.clientOptions || {})
    });
    client.on('error', () => {});
    try {
        await client.connect();
        return await globalThis.scenario(client);
    } finally {
        client.close();
        server.close();
    }
};
`;

/**
 * Runs a scenario in a child process with a capped heap.
 *
 * @param heapMiB - The --max-old-space-size value
 * @param setup - Code that defines `globalThis.handlers` and `globalThis.scenario`
 * @returns The scenario's result, parsed from the child's output
 */
const runCapped = (heapMiB: number, setup: string): unknown => {
    const script = `${harness}\n${setup}\nrun().then(result => process.stdout.write(JSON.stringify(result)), err => { console.error(err); process.exit(2); });`;
    const result = spawnSync(process.execPath, [`--max-old-space-size=${heapMiB}`, '-e', script], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    assert.equal(result.status, 0, `child failed (status ${result.status}, signal ${result.signal}): ${result.stderr.slice(-2000)}`);
    return JSON.parse(result.stdout);
};

describe('heap budgets', { skip: process.versions.bun ? '--max-old-space-size is a V8 flag' : false }, () => {
    // A SEARCH answer is one number per matching message. Read as one token object each it took
    // some 30 times the line size in heap, so 1M UIDs (an 8 MB line) needed over 200 MB (#443)
    it('a SEARCH answer of 1M UIDs fits in a 64 MB heap', () => {
        assert.ok(fs.existsSync(entry), `${entry} is missing, run "npm run build" before this test`);
        const result = runCapped(
            64,
            `
            const COUNT = 1000000;
            globalThis.handlers = {
                SEARCH({ socket, ok }) {
                    // written in chunks, so the server side does not hold the whole line as one string
                    let uid = 1000000;
                    for (let sent = 0; sent < COUNT; ) {
                        const parts = [];
                        for (let i = 0; i < 50000 && sent < COUNT; i++, sent++) {
                            parts.push(uid);
                            uid += 2;
                        }
                        socket.write((sent === parts.length ? '* SEARCH ' : ' ') + parts.join(' '));
                    }
                    socket.write('\\r\\n');
                    ok();
                }
            };
            globalThis.scenario = async client => {
                await client.mailboxOpen('INBOX');
                const uids = await client.search({ all: true }, { uid: true });
                return { length: uids.length, first: uids[0], last: uids[uids.length - 1] };
            };
            `
        );
        assert.deepEqual(result, { length: 1000000, first: 1000000, last: 1000000 + 2 * 999999 });
    });
    // The answer to a MODSEQ query ends with a CONDSTORE list, which used to send the whole line
    // through the tokenizer
    it('a SEARCH answer of 1M UIDs with a MODSEQ list fits in a 64 MB heap', () => {
        const result = runCapped(
            64,
            `
            const COUNT = 1000000;
            globalThis.handlers = {
                SEARCH({ socket, ok }) {
                    let uid = 1;
                    for (let sent = 0; sent < COUNT; ) {
                        const parts = [];
                        for (let i = 0; i < 50000 && sent < COUNT; i++, sent++) {
                            parts.push(uid++);
                        }
                        socket.write((sent === parts.length ? '* SEARCH ' : ' ') + parts.join(' '));
                    }
                    socket.write(' (MODSEQ 917162500)\\r\\n');
                    ok();
                }
            };
            globalThis.scenario = async client => {
                await client.mailboxOpen('INBOX');
                const uids = await client.search({ all: true }, { uid: true });
                return { length: uids.length, last: uids[uids.length - 1] };
            };
            `
        );
        assert.deepEqual(result, { length: 1000000, last: 1000000 });
    });
    // The numbers array costs 8 bytes per number, four times a line of "1 1 1 ...", and it is
    // built before the search command applies its limit, so a 160 MB line of 80M numbers needed
    // over 512 MB of heap. Reading now stops one number past EXPANDED_RANGE_LIMIT (2^24); the line
    // itself is still a string on the heap, so the bounded reader needs 320-400 MB on Node 20 on
    // Linux x64. 40M numbers in 256 MB left too little room on either side
    it('a SEARCH answer of 80M numbers fits in a 480 MB heap', () => {
        const result = runCapped(
            480,
            `
            globalThis.handlers = {
                SEARCH({ socket, ok }) {
                    const chunk = ' 1'.repeat(1000000);
                    socket.write('* SEARCH');
                    for (let i = 0; i < 80; i++) {
                        socket.write(chunk);
                    }
                    socket.write('\\r\\n');
                    ok();
                }
            };
            globalThis.scenario = async client => {
                await client.mailboxOpen('INBOX');
                const uids = await client.search({ all: true }, { uid: true });
                // the duplicates collapse once the answer is read
                return uids;
            };
            `
        );
        assert.deepEqual(result, [1]);
    });
    // A UIDONLY session under a message limit walks the mailbox a page at a time (uid-paging.ts):
    // 300k messages are 300 commands for the search and 300 for the fetch. The search result is
    // the only thing that grows with the mailbox, the pages themselves must not pile up
    // (peaks near 45 MB on Node 27 on Linux x64, under 32 MB on Node 24 on macOS)
    it('a paged search and fetch of 300k messages on a UIDONLY session fit in a 64 MB heap', () => {
        const result = runCapped(
            64,
            `
            const TOTAL = 300000;
            const LIMIT = 1000;
            const page = line => {
                const from = Number(/(?:FETCH|SEARCH .* UID) (\\d+):/.exec(line)[1]);
                const uids = [];
                for (let uid = from; uid <= TOTAL && uids.length < LIMIT; uid++) {
                    uids.push(uid);
                }
                return uids;
            };
            globalThis.clientOptions = { uidOnly: true };
            globalThis.handlers = {
                CAPABILITY({ socket, ok }) {
                    socket.write('* CAPABILITY IMAP4rev1 ENABLE UIDONLY PARTIAL MESSAGELIMIT=' + LIMIT + '\\r\\n');
                    ok();
                },
                ENABLE({ socket, ok }) {
                    socket.write('* ENABLED UIDONLY\\r\\n');
                    ok();
                },
                SEARCH({ socket, ok, line }) {
                    socket.write('* SEARCH ' + page(line).join(' ') + '\\r\\n');
                    ok();
                },
                FETCH({ socket, ok, line }) {
                    socket.write(
                        page(line)
                            .map(uid => '* ' + uid + ' UIDFETCH (UID ' + uid + ' FLAGS (\\\\Seen))\\r\\n')
                            .join('')
                    );
                    ok();
                }
            };
            globalThis.scenario = async client => {
                await client.mailboxOpen('INBOX');
                const uids = await client.search({}, { uid: true });
                let fetched = 0;
                let last = 0;
                for await (const message of client.fetch('1:*', { flags: true }, { uid: true })) {
                    fetched++;
                    last = message.uid;
                }
                return { uidOnly: client.uidOnly, found: uids.length, lastFound: uids[uids.length - 1], fetched, last };
            };
            `
        );
        assert.deepEqual(result, { uidOnly: true, found: 300000, lastFound: 300000, fetched: 300000, last: 300000 });
    });
    // Every part number repeats the numbers of its ancestors, so a 1.8 MB BODYSTRUCTURE of 900k
    // empty parts nested 95 deep took gigabytes. The structure is dropped from the row instead
    it('a BODYSTRUCTURE of 900k parts nested 95 deep fits in a 256 MB heap', () => {
        const result = runCapped(
            256,
            `
            globalThis.handlers = {
                FETCH({ socket, ok }) {
                    socket.write('* 1 FETCH (UID 1 BODYSTRUCTURE ' + '('.repeat(96) + '()'.repeat(900000) + ' "mixed")'.repeat(96) + ')\\r\\n');
                    ok();
                }
            };
            globalThis.scenario = async client => {
                await client.mailboxOpen('INBOX');
                const message = await client.fetchOne('1', { uid: true, bodyStructure: true });
                return { uid: message.uid, bodyStructure: message.bodyStructure || null };
            };
            `
        );
        assert.deepEqual(result, { uid: 1, bodyStructure: null });
    });
    // A long token used to be grown one character at a time, each step a cons string of some
    // twenty bytes, so an 8 MB quoted string or atom took over 100 MB while it was parsed
    it('8 MB quoted strings and atoms fit in a 96 MB heap', () => {
        const result = runCapped(
            96,
            `
            const SIZE = 8 * 1024 * 1024;
            globalThis.handlers = {
                NOOP({ socket, ok }) {
                    const chunk = 'a'.repeat(1024 * 1024);
                    socket.write('* OK [X "');
                    for (let i = 0; i < SIZE / chunk.length; i++) {
                        socket.write(chunk);
                    }
                    socket.write('\\\\"b"] ok\\r\\n* OK [X ');
                    for (let i = 0; i < SIZE / chunk.length; i++) {
                        socket.write(chunk);
                    }
                    socket.write('] ok\\r\\n');
                    ok();
                }
            };
            globalThis.scenario = async client => {
                await client.noop();
                return { usable: client.usable };
            };
            `
        );
        assert.deepEqual(result, { usable: true });
    });
    // A line of "1 1 1 ..." is two bytes per token on the wire and around a hundred in heap, so a
    // 4 MB response took 2M tokens, several hundred MB. The default token limit fails the
    // connection before that
    it('a response of 2M small tokens fails the connection within a 192 MB heap', () => {
        const result = runCapped(
            192,
            `
            globalThis.handlers = {
                NOOP({ socket, ok }) {
                    socket.write('* OK [X');
                    const chunk = ' 1'.repeat(100000);
                    for (let i = 0; i < 20; i++) {
                        socket.write(chunk);
                    }
                    socket.write('] ok\\r\\n');
                    ok();
                }
            };
            globalThis.scenario = async client => {
                let error = null;
                client.on('error', err => (error = error || err.code));
                const closed = new Promise(resolve => client.once('close', resolve));
                // noop() does not reject on a failure, the error event carries the code
                await client.noop();
                await closed;
                return { error };
            };
            `
        );
        assert.deepEqual(result, { error: 'TooManyTokens' });
    });
    // Every "{0}" leaves two buffers behind, some 70 times its size on the wire. The token limit
    // has to stop them while the response is still being received, here one that never ends
    it('a response of 2M empty literals fails the connection within a 64 MB heap', () => {
        const result = runCapped(
            64,
            `
            globalThis.handlers = {
                NOOP({ socket }) {
                    socket.write('* OK ');
                    const chunk = '{0}\\r\\n'.repeat(100000);
                    for (let i = 0; i < 20; i++) {
                        socket.write(chunk);
                    }
                }
            };
            globalThis.clientOptions = { maxResponseTokens: 1000 };
            globalThis.scenario = async client => {
                let error = null;
                client.on('error', err => (error = error || err.code));
                const closed = new Promise(resolve => client.once('close', resolve));
                await client.noop();
                await closed;
                return { error };
            };
            `
        );
        assert.deepEqual(result, { error: 'TooManyTokens' });
    });
    // 45 bytes that name 2^24 messages on both sides, a Map of them takes over a gigabyte
    it('a COPYUID answer of 16M messages fits in a 64 MB heap', () => {
        const result = runCapped(
            64,
            `
            globalThis.handlers = {
                COPY({ ok }) {
                    ok('[COPYUID 1 1:16777215 1:16777215] done');
                }
            };
            globalThis.scenario = async client => {
                await client.mailboxOpen('INBOX');
                const copied = await client.messageCopy('1:3', 'Archive', { uid: true });
                return { uidValidity: String(copied.uidValidity), uidMap: !!copied.uidMap };
            };
            `
        );
        assert.deepEqual(result, { uidValidity: '1', uidMap: false });
    });
});
