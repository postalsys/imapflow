import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ImapFlow } from '../src/imap-flow.js';
import libbase64 from 'libbase64';
import libqp from 'libqp';
import libmime from 'libmime';
import { finished, Transform } from 'node:stream';
import { once } from 'node:events';
import { chunkedFetchOne, installRejectionDetector, slowConsumer } from './fixtures/test-client.js';

// Tests for the fetch generator and the download / downloadMany streaming
// orchestration in ImapFlow. These exercise the real method bodies while
// stubbing the lower-level run()/fetchOne() so message data is fully controlled.

const makeClient = (overrides = {}) => {
    let client: any = new ImapFlow({
        host: 'imap.example.com',
        port: 993,
        auth: { user: 'test', pass: 'test' },
        logger: false,
        ...overrides
    });
    client.socket = { destroyed: false, destroy: () => {} };
    client.usable = true;
    client.mailbox = { path: 'INBOX', exists: 10 };
    client.state = client.states.SELECTED;
    return client;
};

const collect: any = (stream: any) =>
    new Promise((resolve, reject) => {
        let chunks: any = [];
        stream.on('data', (c: any) => chunks.push(c));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
    });

// Answers fetchOne() the way Apache James does: of the sections asked for one MIME part path
// (N.MIME and N) only the first is served, the other comes back as an empty literal
const jamesFetchOne = (sections: Record<string, Buffer>, calls: any[]) => async (range: any, query: any, options: any) => {
    calls.push({ range, query, options });
    let served = new Set<string>();
    let bodyParts = new Map<string, Buffer>();
    for (let request of query.bodyParts || []) {
        let key = typeof request === 'string' ? request : request.key;
        let path = key.replace(/\.mime$/, '');
        let value = sections[key] || Buffer.alloc(0);
        if (typeof request !== 'string') {
            value = value.subarray(request.start, request.start + request.maxLength);
        }
        bodyParts.set(key, served.has(path) ? Buffer.alloc(0) : value);
        served.add(path);
    }
    return { uid: 7, size: 1000, bodyParts };
};

describe('imap-flow-fetch-download', () => {
    // ============================================================================
    // fetch() generator
    // ============================================================================
    it('Fetch: generator throws NoMailboxSelected without mailbox', async () => {
        // yielding nothing looked like an empty mailbox, for example right after mailboxClose()
        let client = makeClient();
        client.mailbox = false;
        let results = [];
        await assert.rejects(
            async () => {
                for await (let msg of client.fetch('1:*', { uid: true })) {
                    results.push(msg);
                }
            },
            (err: any) => err.code === 'NoMailboxSelected' && err.command === 'FETCH'
        );
        assert.equal(results.length, 0);
    });
    it('Fetch: fetchAll throws NoMailboxSelected without mailbox', async () => {
        let client = makeClient();
        client.mailbox = false;
        await assert.rejects(client.fetchAll('1:*', { uid: true }), (err: any) => err.code === 'NoMailboxSelected');
    });
    it('Fetch: without a mailbox on a closed connection the error is NoConnection', async () => {
        let client = makeClient();
        client.mailbox = false;
        client.usable = false;
        await assert.rejects(client.fetchOne('1', {}), (err: any) => err.code === 'NoConnection');
        await assert.rejects(client.fetchAll('1:*', {}), (err: any) => err.code === 'NoConnection');
    });
    it('Fetch: generator returns when range resolves empty', async () => {
        let client = makeClient();
        let results = [];
        for await (let msg of client.fetch([], { uid: true })) {
            results.push(msg);
        }
        assert.equal(results.length, 0);
    });
    it('Fetch: generator yields untagged fetch responses', async () => {
        let client = makeClient();
        client.run = async (command: any, range: any, query: any, options: any) => {
            assert.equal(command, 'FETCH');
            // Simulate the FETCH handler pushing two rows
            options.onUntaggedFetch({ seq: 1, uid: 11 }, () => {});
            options.onUntaggedFetch({ seq: 2, uid: 12 }, () => {});
            return true;
        };
        let results = [];
        for await (let msg of client.fetch('1:2', { uid: true })) {
            results.push(msg);
        }
        assert.equal(results.length, 2);
        assert.equal(results[0].uid, 11);
        assert.equal(results[1].uid, 12);
    });
    it('Fetch: generator breaks early and drains backpressure', async () => {
        let client = makeClient();
        let nextCalls = 0;
        client.run = async (command: any, range: any, query: any, options: any) => {
            options.onUntaggedFetch({ seq: 1, uid: 11 }, () => nextCalls++);
            options.onUntaggedFetch({ seq: 2, uid: 12 }, () => nextCalls++);
            options.onUntaggedFetch({ seq: 3, uid: 13 }, () => nextCalls++);
            return true;
        };
        let results = [];
        for await (let msg of client.fetch('1:3', {})) {
            results.push(msg);
            break; // exit early -> finally{} must drain remaining next() callbacks
        }
        assert.equal(results.length, 1);
        // The yielded item's next plus the queued items get drained
        assert.ok(nextCalls >= 1);
    });
    it('Fetch: generator throws when run rejects', async () => {
        let client = makeClient();
        client.run = async () => {
            throw new Error('FETCH failed');
        };
        let threw: any = null;
        try {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            for await (let msg of client.fetch('1:2', {})) {
                // no-op
            }
        } catch (err) {
            threw = err;
        }
        assert.ok(threw);
        assert.equal(threw.message, 'FETCH failed');
    });
    it('Fetch: generator throws if connection closes mid-iteration', async () => {
        let client = makeClient();
        client.run = async (command: any, range: any, query: any, options: any) => {
            // queue two rows so a second loop iteration runs after we close the socket
            options.onUntaggedFetch({ seq: 1, uid: 11 }, () => {});
            options.onUntaggedFetch({ seq: 2, uid: 12 }, () => {});
            return true;
        };
        let threw: any = null;
        try {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            for await (let msg of client.fetch('1:2', {})) {
                // close the connection before the next iteration's guard runs
                (client.socket as any).destroyed = true;
            }
        } catch (err) {
            threw = err;
        }
        assert.ok(threw);
        assert.equal(threw.code, 'EConnectionClosed');
    });

    // ============================================================================
    // fetchOne() / fetchAll()
    // ============================================================================
    it('Fetch: fetchOne throws NoMailboxSelected without mailbox', async () => {
        let client = makeClient();
        client.mailbox = false;
        await assert.rejects(client.fetchOne('1', {}), (err: any) => err.code === 'NoMailboxSelected');
    });
    it('Fetch: fetchOne star returns false on empty mailbox', async () => {
        let client = makeClient();
        client.mailbox.exists = 0;
        let res = await client.fetchOne('*', {});
        assert.equal(res, false);
    });
    it('Fetch: fetchOne star uses last message seq', async () => {
        let client = makeClient();
        client.mailbox.exists = 7;
        let captured: any = null;
        client.run = async (command: any, seq: any, query: any, options: any) => {
            captured = { seq, options };
            return { list: [{ seq: 7, uid: 70 }] };
        };
        let res: any = await client.fetchOne('*', {});
        assert.equal(captured.seq, '7');
        assert.equal(captured!.options.uid, false);
        assert.equal((res as any).uid, 70);
    });
    it('Fetch: fetchOne returns false when list empty', async () => {
        let client = makeClient();
        client.run = async () => ({ list: [] });
        let res = await client.fetchOne('1', {});
        assert.equal(res, false);
    });
    it('Fetch: fetchOne returns first message', async () => {
        let client = makeClient();
        client.run = async () => ({ list: [{ seq: 1, uid: 11 }] });
        let res: any = await client.fetchOne('1', { uid: true });
        assert.equal((res as any).uid, 11);
    });
    it('Fetch: fetchAll collects all generator results', async () => {
        let client = makeClient();
        client.run = async (command: any, range: any, query: any, options: any) => {
            options.onUntaggedFetch({ seq: 1, uid: 11 }, () => {});
            options.onUntaggedFetch({ seq: 2, uid: 12 }, () => {});
            return true;
        };
        let all = await client.fetchAll('1:2', {});
        assert.equal(all.length, 2);
    });

    // ============================================================================
    // download()
    // ============================================================================
    it('Download: returns empty object without mailbox', async () => {
        let client = makeClient();
        client.mailbox = false;
        let res = await client.download('1');
        assert.deepEqual(res, {});
    });
    it('Download: full message in multiple chunks', async () => {
        let client = makeClient();
        let body = Buffer.from('A'.repeat(10));
        client.fetchOne = chunkedFetchOne(body);
        let { meta, content }: any = await client.download('1', false as any, { chunkSize: 4 });
        assert.equal(meta.contentType, 'message/rfc822');
        assert.equal(meta!.expectedSize, 10);
        let data: any = await collect(content);
        assert.equal(data.toString(), 'A'.repeat(10));
    });
    it('Download: falls back to default chunkSize/maxBytes when zero', async () => {
        let client = makeClient();
        let body = Buffer.from('tiny');
        client.fetchOne = chunkedFetchOne(body);
        // zero values are falsy -> the (|| default) fallbacks kick in
        let { content } = await client.download('1', false as any, { chunkSize: 0, maxBytes: 0 });
        let data: any = await collect(content);
        assert.equal(data.toString(), 'tiny');
    });
    it('Download: flowed pipeline forwards a mid-stream fetch error', async () => {
        let client = makeClient();
        let mime = Buffer.from('Content-Type: text/plain; format=flowed\r\nContent-Disposition: inline\r\n\r\n');
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls === 1) {
                let bodyParts = new Map();
                bodyParts.set('2.mime', mime);
                bodyParts.set('2', Buffer.alloc(64, 0x61));
                return { uid: 1, size: 1000, bodyParts };
            }
            throw new Error('mid-stream flowed fetch fail');
        };
        let { content }: any = await client.download('1', '2', { chunkSize: 64 });
        let streamErr;
        content.on('data', () => {});
        // stream.finished() fires once with the error (if any) when the stream is
        // truly done — no end-vs-error resolve race.
        await new Promise<void>(resolve =>
            finished(content as any, err => {
                streamErr = err;
                resolve();
            })
        );
        assert.ok(streamErr, 'error forwarded through the flowed decoder pipeline');
    });
    it('Download: returns {} when fetchOne yields no chunk', async () => {
        let client = makeClient();
        client.fetchOne = async () => false;
        let res = await client.download('1', false as any, { chunkSize: 4 });
        assert.deepEqual(res, {});
    });
    it('Download: base64 body part is decoded', async () => {
        let client = makeClient();
        let mime = Buffer.from('Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n');
        let encoded = Buffer.from((libbase64 as any).encode(Buffer.from('Hello World')));
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', encoded);
            return { uid: 1, size: encoded.length, bodyParts };
        };
        let { meta, content }: any = await client.download('1', '2', { chunkSize: 1024 });
        assert.equal(meta.contentType, 'text/plain');
        assert.equal(meta!.encoding, 'base64');
        let data: any = await collect(content);
        assert.equal(data.toString(), 'Hello World');
    });
    it('Download: a comment in Content-Transfer-Encoding is dropped', async () => {
        let client = makeClient();
        let mime = Buffer.from('Content-Type: text/plain\r\nContent-Transfer-Encoding: BASE64 (encoded (twice)) \r\n\r\n');
        let encoded = Buffer.from((libbase64 as any).encode(Buffer.from('Hello World')));
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', encoded);
            return { uid: 1, size: encoded.length, bodyParts };
        };
        let { meta, content }: any = await client.download('1', '2', { chunkSize: 1024 });
        assert.equal(meta.encoding, 'base64');
        assert.equal((await collect(content)).toString(), 'Hello World');
        let res: any = await client.downloadMany('1', ['2']);
        assert.equal(res['2'].meta.encoding, 'base64');
        assert.equal(res['2'].content.toString(), 'Hello World');
    });
    it('Download: a long run of ( in Content-Transfer-Encoding is handled in linear time', async () => {
        let client = makeClient();
        // a quadratic pattern such as /\(.*\)/g needs many seconds for this header
        let value = '7bit ' + '('.repeat(500_000) + ' x';
        let mime = Buffer.from(`Content-Type: text/plain\r\nContent-Transfer-Encoding: ${value}\r\n\r\n`);
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', Buffer.from('hello'));
            return { uid: 1, size: 5, bodyParts };
        };
        let started = Date.now();
        let { meta, content }: any = await client.download('1', '2', { chunkSize: 1024 });
        assert.ok(Date.now() - started < 500, `took ${Date.now() - started}ms`);
        // with no closing parenthesis there is no comment to drop
        assert.equal(meta.encoding, value.toLowerCase());
        await collect(content);
    });
    it('Download: binary-fetched part skips the client-side transfer decoding', async () => {
        let client = makeClient();
        // BINARY fetch (RFC 3516, FETCH side folded into IMAP4rev2): the server
        // decodes the content-transfer-encoding itself, so the client gets raw bytes
        // even though the MIME headers still declare base64 - decoding again would
        // corrupt the data. formatMessageResponse records the parts that arrived via
        // BINARY[...] in the binaryParts set, which the mock mirrors here.
        let mime = Buffer.from('Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n');
        let decoded = Buffer.from('Hello World');
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', decoded);
            return { uid: 1, size: decoded.length, bodyParts, binaryParts: new Set(['2']) };
        };
        let { meta, content }: any = await client.download('1', '2', { chunkSize: 1024, binary: true });
        assert.equal(meta.encoding, 'base64');
        let data: any = await collect(content);
        assert.equal(data.toString(), 'Hello World');
    });
    it('DownloadMany: binary-fetched parts skip the client-side transfer decoding', async () => {
        let client = makeClient();
        let mime = Buffer.from('Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n');
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', Buffer.from('part two'));
            return { uid: 1, bodyParts, binaryParts: new Set(['2']) };
        };
        let res: any = await client.downloadMany('1', ['2'], { binary: true });
        assert.equal(res['2'].content.toString(), 'part two');
        assert.equal(res['2'].meta.encoding, 'base64');
    });
    it('DownloadMany: a base64 part that pads every line is decoded', async () => {
        let client = makeClient();
        // every line encoded and padded on its own, as some mailers do
        let lines = 100000;
        let mime = Buffer.from('Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n');
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', Buffer.from('YQ==\r\n'.repeat(lines)));
            return { uid: 1, bodyParts };
        };
        let res: any = await client.downloadMany('1', ['2']);
        assert.equal(res['2'].content.length, lines);
        assert.ok(res['2'].content.every((byte: number) => byte === 0x61));
    });
    it('Download: BODY-answered part is still decoded even when binary was requested', async () => {
        let client = makeClient();
        // RFC 3516 lets a server answer a BINARY request with a NO or a BODY response
        // (e.g. [UNKNOWN-CTE]) - decoding must follow what actually arrived, so a part
        // absent from binaryParts gets the client-side decoder despite options.binary
        let mime = Buffer.from('Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n');
        let encoded = Buffer.from((libbase64 as any).encode(Buffer.from('Hello World')));
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', encoded);
            return { uid: 1, size: encoded.length, bodyParts };
        };
        let { content } = await client.download('1', '2', { chunkSize: 1024, binary: true });
        let data: any = await collect(content);
        assert.equal(data.toString(), 'Hello World');
    });
    it('Download: quoted-printable inline text with charset + filename', async () => {
        let client = makeClient();
        let mime = Buffer.from(
            'Content-Type: text/plain; charset=iso-8859-1; name="f.txt"\r\n' +
                'Content-Transfer-Encoding: quoted-printable\r\n' +
                'Content-Disposition: inline; filename="f.txt"\r\n\r\n'
        );
        let encoded = Buffer.from((libqp as any).encode(Buffer.from('café', 'latin1')));
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('3.mime', mime);
            bodyParts.set('3', encoded);
            return { uid: 1, size: encoded.length, bodyParts };
        };
        let { meta, content }: any = await client.download('1', '3', { chunkSize: 1024 });
        assert.equal(meta.encoding, 'quoted-printable');
        assert.equal(meta!.filename, 'f.txt');
        // charset is converted to utf-8 for text parts
        assert.equal(meta!.charset, 'utf-8');
        let data: any = await collect(content);
        assert.equal(data.toString(), 'café');
    });
    it('Download: part 1 single-node message becomes TEXT', async () => {
        let client = makeClient();
        let calls = [];
        let textBody = Buffer.from('plain text body');
        client.fetchOne = async (range: any, query: any) => {
            calls.push(query);
            if (query.bodyStructure) {
                // single node, no childNodes
                return { uid: 1, size: textBody.length, bodyStructure: { type: 'text/plain' } };
            }
            // part has been rewritten to 'text'
            let bodyParts = new Map();
            bodyParts.set('header', Buffer.from('Content-Type: text/plain\r\n\r\n'));
            bodyParts.set('text', textBody);
            return { uid: 1, size: textBody.length, bodyParts };
        };
        let { meta, content } = await client.download('1', '1', { chunkSize: 1024 });
        assert.ok(meta);
        let data: any = await collect(content);
        assert.equal(data.toString(), 'plain text body');
    });
    it('Download: part 1 resolves empty when bodyStructure fetch fails', async () => {
        let client = makeClient();
        client.fetchOne = async () => false;
        let res = await client.download('1', '1', { chunkSize: 1024 });
        assert.deepEqual(res, {});
    });
    it('Download: maxBytes limits output', async () => {
        let client = makeClient();
        let body = Buffer.from('B'.repeat(20));
        client.fetchOne = async (range: any, query: any) => {
            let start = (query.source as any)!.start;
            let maxLength = (query.source as any)!.maxLength;
            return { uid: 1, size: body.length, source: body.slice(start, start + maxLength) };
        };
        let { content } = await client.download('1', false as any, { chunkSize: 4, maxBytes: 6 });
        let data: any = await collect(content);
        assert.ok(data.length <= 6);
    });
    it('Download: part 1 with no detectable content-type treated as text', async () => {
        let client = makeClient();
        let textBody = Buffer.from('untyped body text');
        client.fetchOne = async (range: any, query: any) => {
            if (query.bodyStructure) {
                return { uid: 1, size: textBody.length, bodyStructure: { type: 'text/plain' } }; // no childNodes
            }
            let bodyParts = new Map();
            // empty mime header -> no contentType detected -> isTextNode via (part==='1' && !contentType)
            bodyParts.set('header', Buffer.from('\r\n'));
            bodyParts.set('text', textBody);
            return { uid: 1, size: textBody.length, bodyParts };
        };
        let { content } = await client.download('1', '1', { chunkSize: 1024 });
        let data: any = await collect(content);
        assert.equal(data.toString(), 'untyped body text');
    });
    it('Download: part 1 of a message whose BODYSTRUCTURE is NIL is read as the text body', async () => {
        let client = makeClient();
        let textBody = Buffer.from('untyped body text');
        client.fetchOne = async (range: any, query: any) => {
            if (query.bodyStructure) {
                return { uid: 1, size: textBody.length }; // BODYSTRUCTURE NIL leaves bodyStructure unset
            }
            let bodyParts = new Map();
            bodyParts.set('header', Buffer.from('\r\n'));
            bodyParts.set('text', textBody);
            return { uid: 1, size: textBody.length, bodyParts };
        };
        let { content } = await client.download('1', '1', { chunkSize: 1024 });
        let data: any = await collect(content);
        assert.equal(data.toString(), 'untyped body text');
    });
    it('Download: returns {} when requested part missing from response', async () => {
        let client = makeClient();
        client.fetchOne = async () => {
            // response has a mime header but not the actual part content
            let bodyParts = new Map();
            bodyParts.set('5.mime', Buffer.from('Content-Type: text/plain\r\n\r\n'));
            return { uid: 1, size: 0, bodyParts };
        };
        let res = await client.download('1', '5', { chunkSize: 1024 });
        assert.deepEqual(res, {});
    });
    it('Download: format=flowed inline text is decoded', async () => {
        let client = makeClient();
        let mime = Buffer.from('Content-Type: text/plain; format=flowed; delsp=yes\r\nContent-Disposition: inline\r\n\r\n');
        let body = Buffer.from('soft \r\nbroken\r\n');
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', body);
            return { uid: 1, size: body.length, bodyParts };
        };
        let { meta, content }: any = await client.download('1', '2', { chunkSize: 1024 });
        assert.ok(meta.flowed, 'flowed flag detected');
        let data: any = await collect(content);
        assert.ok(data.length >= 0);
    });
    it('Download: unknown charset is left undecoded', async () => {
        let client = makeClient();
        let mime = Buffer.from('Content-Type: text/plain; charset=totally-bogus-xyz\r\nContent-Disposition: inline\r\n\r\n');
        let body = Buffer.from('hello bogus charset');
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', body);
            return { uid: 1, size: body.length, bodyParts };
        };
        let { meta, content }: any = await client.download('1', '2', { chunkSize: 1024 });
        // getDecoder throws for the bogus charset; charset stays as the original
        assert.equal(meta.charset, 'totally-bogus-xyz');
        let data: any = await collect(content);
        assert.equal(data.toString(), 'hello bogus charset');
    });
    it('Download: stops when a later chunk has no data', async () => {
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls <= 3) {
                // full-size chunks keep hasMore true
                return { uid: 1, size: 100, source: Buffer.from('ABCD') };
            }
            // subsequent fetch returns no source -> getNextPart returns {} -> loop breaks
            return { uid: 1, size: 100, source: null };
        };
        let { content } = await client.download('1', false as any, { chunkSize: 4 });
        let data: any = await collect(content);
        assert.equal(data.toString(), 'ABCDABCDABCD');
    });
    it('Download: stops after one fetch when the server ignores the partial spec', async () => {
        // Some servers answer every partial request with the complete part, so
        // the returned chunk is larger than chunkSize. Before the fix the loop
        // kept advancing the offset by the full part size and never terminated
        // because a short chunk never arrived.
        let client = makeClient();
        let calls = 0;
        let whole = Buffer.from('ABCDEFG'); // 7 bytes, more than the 4 byte window
        client.fetchOne = async () => {
            // Capped so a regression fails here instead of looping until the CI job times out
            if (++calls > 3) {
                throw new Error('download did not terminate');
            }
            return { uid: 1, size: whole.length, source: whole };
        };
        let { content } = await client.download('1', false as any, { chunkSize: 4 });
        let data: any = await collect(content);
        assert.equal(data.toString(), 'ABCDEFG');
        assert.equal(calls, 1);
    });
    it('Download: oversized body part stops after one fetch', async () => {
        let client = makeClient();
        let calls = 0;
        let whole = Buffer.from('<html>oversized part</html>');
        client.fetchOne = async () => {
            if (++calls > 3) {
                throw new Error('download did not terminate');
            }
            return {
                uid: 1,
                size: whole.length,
                headers: Buffer.from('Content-Type: text/html\r\n\r\n'),
                bodyParts: new Map([['text', whole]])
            };
        };
        let { content } = await client.download('1', 'TEXT', { chunkSize: 8 });
        let data: any = await collect(content);
        assert.equal(data.toString(), whole.toString());
        assert.equal(calls, 1);
    });
    it('Download: a message expunged mid-download ends with an error, not a clean EOF', async () => {
        // The head chunk arrives, then the message is gone: fetchOne() resolves false. Ending the
        // stream normally would hand the consumer a truncated body as if it were complete.
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls === 1) {
                return { uid: 1, size: 100, source: Buffer.from('ABCD') };
            }
            return false;
        };
        let { content } = await client.download('1', false as any, { chunkSize: 4 });
        await assert.rejects(collect(content), (err: any) => err.code === 'DownloadIncomplete');
        // the empty answer is asked twice more, a late answer (Apache James) would arrive with those
        assert.equal(calls, 4);
    });
    it('Download: a consumer that destroys the stream mid-chunk gets no error', async () => {
        let client = makeClient();
        let calls = 0;
        let content: any;
        client.fetchOne = async () => {
            calls++;
            if (calls === 1) {
                return { uid: 1, size: 100, source: Buffer.from('ABCD') };
            }
            // the consumer gives up while this chunk is in flight, then the message vanishes too
            content.destroy();
            return false;
        };
        ({ content } = await client.download('1', false as any, { chunkSize: 4 }));
        let errors: any[] = [];
        content.on('error', (err: any) => errors.push(err));
        content.resume();
        await once(content, 'close');
        // let the chunk loop settle, a late error would be emitted here
        await new Promise(r => setImmediate(r));
        assert.equal(calls, 2);
        assert.deepEqual(errors, [], 'an aborted download is not reported as incomplete');
    });
    it('Download: a connection lost between chunks is reported as a lost connection, not a vanished message', async () => {
        // The consumer was paused while the connection closed, so the next chunk finds no
        // mailbox. That is not an expunge: a caller that skips DownloadIncomplete messages would
        // skip one that is still there instead of reconnecting.
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls === 1) {
                return { uid: 1, size: 100, source: Buffer.from('ABCD') };
            }
            // what close() leaves behind, answered empty
            client.usable = false;
            client.mailbox = false;
            return undefined;
        };
        let { content } = await client.download('1', false as any, { chunkSize: 4 });
        await assert.rejects(collect(content), (err: any) => err.code === 'NoConnection');
        assert.equal(calls, 2, 'a missing connection is not asked again');
    });
    it('Download: a failed download destroys the content stream, so a pipe() destination learns of it', { timeout: 5000 }, async () => {
        // Emitting the error left the stream open: it never closed, and a plain .pipe() into a
        // file stream waited forever without any signal
        let client = makeClient();
        let mime = Buffer.from('Content-Type: text/plain; charset=iso-8859-1; format=flowed\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n');
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls === 1) {
                let bodyParts = new Map();
                bodyParts.set('2.mime', mime);
                bodyParts.set('2', Buffer.from('abcd'));
                return { uid: 1, size: 1000, bodyParts };
            }
            throw client.createNoConnectionError();
        };
        let { content }: any = await client.download('1', '2', { chunkSize: 4 });
        let errors: any[] = [];
        content.on('error', (err: any) => errors.push(err));
        content.pipe(slowConsumer());
        // once() would reject on the 'error' that comes first
        await new Promise(resolve => content.once('close', resolve));
        assert.deepEqual(
            errors.map(err => err.code),
            ['NoConnection'],
            'the error is reported once'
        );
        assert.ok(content.destroyed);
    });
    it('Download: a consumer that gives up releases every stage of the decoder pipeline', async t => {
        let destroyed = new Set<any>();
        let destroy = Transform.prototype.destroy;
        t.mock.method(Transform.prototype, 'destroy', function (this: any, ...args: any[]) {
            destroyed.add(this);
            return destroy.apply(this, args as any);
        });

        let client = makeClient();
        let mime = Buffer.from('Content-Type: text/plain; charset=iso-8859-1; format=flowed\r\nContent-Transfer-Encoding: base64\r\n\r\n');
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', Buffer.from('YWJj'));
            return { uid: 1, size: 1000, bodyParts };
        };
        let { content }: any = await client.download('1', '2', { chunkSize: 4 });
        content.destroy();
        await once(content, 'close');
        let stages = [...destroyed].filter(entry => entry !== content);
        // the head (base64 decoder), the flowed limiter, the flowed decoder and the charset
        // decoder; before, only the head was
        assert.equal(stages.length, 4);
        assert.ok(stages.every(entry => entry.destroyed));
    });
    it('Download: a missing chunk body still ends the stream cleanly', async () => {
        // The message exists but the window past the end comes back without the section, which
        // some servers do for an exact multiple of chunkSize
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => (++calls === 1 ? { uid: 1, size: 4, source: Buffer.from('ABCD') } : { uid: 1 });
        let { content } = await client.download('1', false as any, { chunkSize: 4 });
        let data: any = await collect(content);
        assert.equal(data.toString(), 'ABCD');
    });
    it('Download: repeated part the size of the window ends with an error', async () => {
        // The narrow case the oversized-chunk test above does not cover: a server that ignores
        // the partial spec and whose part happens to be exactly chunkSize bytes answers every
        // window with a full-looking chunk, so neither the short-chunk nor the oversized-chunk
        // exit ever fires. The size ceiling is the only thing left to end the loop, and it does
        // so loudly rather than handing the caller a silently duplicated body.
        let client = makeClient();
        let calls = 0;
        let whole = Buffer.from('ABCD'); // exactly the 4 byte window
        client.fetchOne = async () => {
            if (++calls > 20) {
                throw new Error('download did not terminate');
            }
            return { uid: 1, size: 10, source: whole };
        };
        let { content } = await client.download('1', false as any, { chunkSize: 4 });
        await assert.rejects(collect(content), (err: any) => err.code === 'DownloadOverflow');
        // Pins the ceiling formula: 10 * 2 + 4 = 24 bytes of headroom, taken four at a time by
        // the head fetch and five loop fetches
        assert.equal(calls, 6);
    });
    it('Download: under-reported message size does not cut the download short', async () => {
        // Servers that compute RFC822.SIZE on a different line ending form than they deliver
        // report less than they send, which is why the ceiling carries slack. A download that
        // legitimately runs past the reported size still has to complete.
        let client = makeClient();
        let body = Buffer.alloc(40, 0x61);
        let fetchChunk = chunkedFetchOne(body);
        client.fetchOne = async (range: any, query: any) => {
            let response = await fetchChunk(range, query);
            response.size = 20; // half of what the server actually delivers
            return response;
        };
        let { content } = await client.download('1', false as any, { chunkSize: 8 });
        let data: any = await collect(content);
        assert.equal(data.length, body.length);
    });
    it('Download: a server that reports no size leaves the ceiling inert', async () => {
        // The ceiling is derived from RFC822.SIZE. A server that reports none leaves nothing to
        // bound the loop with, so the download runs on the short-chunk exit alone and still has
        // to deliver the whole part.
        let client = makeClient();
        let body = Buffer.alloc(20, 0x62);
        let fetchChunk = chunkedFetchOne(body);
        client.fetchOne = async (range: any, query: any) => {
            let response = await fetchChunk(range, query);
            delete response.size;
            return response;
        };
        let { meta, content }: any = await client.download('1', false as any, { chunkSize: 8 });
        assert.equal(meta.expectedSize, undefined);
        let data: any = await collect(content);
        assert.equal(data.length, body.length);
    });
    it('Download: initial chunk waits for drain when buffer full', async () => {
        let client = makeClient();
        let big = Buffer.alloc(64 * 1024, 0x61); // 64KB > default 16KB highWaterMark
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls <= 2) {
                return { uid: 1, size: 200 * 1024, source: big };
            }
            return { uid: 1, size: 200 * 1024, source: big.slice(0, 10) };
        };
        let { content }: any = await client.download('1', false as any, { chunkSize: 64 * 1024 });

        // Do NOT consume yet: with no consumer the first 64KB write returns false,
        // so download registers a 'drain' listener and waits before fetching more.
        await new Promise(resolve => setTimeout(resolve, 25));

        // Now drain it.
        let received = 0;
        content.on('data', (c: any) => {
            received += c.length;
        });
        await new Promise(resolve => content!.on('end', resolve));
        assert.ok(received > 64 * 1024);
    });
    it('Download: in-loop backpressure waits for drain', async () => {
        let client = makeClient();
        let big = Buffer.alloc(64 * 1024, 0x61);
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls <= 4) {
                return { uid: 1, size: 400 * 1024, source: big };
            }
            return { uid: 1, size: 400 * 1024, source: big.slice(0, 10) };
        };
        let { content }: any = await client.download('1', false as any, { chunkSize: 64 * 1024 });

        // A slow consumer attached immediately. The first write succeeds (data moves
        // one buffer down) but subsequent loop writes return false while the consumer
        // is still draining the previous chunk, exercising the in-loop drain wait.
        let received = 0;
        let slow = slowConsumer({ delay: 40, onChunk: chunk => (received += chunk.length) });
        content.pipe(slow);
        await new Promise(resolve => slow.on('finish', resolve));

        assert.ok(received > 64 * 1024);
    });
    it('Download: error during streaming surfaces on content stream', async () => {
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls === 1) {
                // metadata chunk (full size keeps hasMore true)
                return { uid: 1, size: 100, source: Buffer.alloc(4, 0x61) };
            }
            // subsequent loop fetch fails -> fetchAllParts rejects -> error on stream
            throw new Error('mid-stream fetch failure');
        };
        let { content }: any = await client.download('1', false as any, { chunkSize: 4 });
        let streamErr: any;
        content.on('data', () => {});
        await new Promise<void>(resolve =>
            finished(content as any, err => {
                streamErr = err;
                resolve();
            })
        );
        assert.ok(streamErr, 'error surfaced on content stream');
        assert.equal(streamErr.message, 'mid-stream fetch failure');
    });
    it('Download: a chunk failure after a backpressure wait reaches the stream', async () => {
        // Regression: the drain wait cleared the head stream's listeners with
        // removeAllListeners('error'), which also removed the error forwarder the decoder pipeline
        // attached to it. From the first backpressure wait onwards a later chunk failure was emitted
        // onto a listener-less stream, so emit() threw inside the .catch() handler and the rejection
        // escaped as an unhandledRejection instead of reaching the consumer.
        let client = makeClient();
        let big = Buffer.alloc(64 * 1024, 0x61);
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls <= 3) {
                return { uid: 1, size: 400 * 1024, source: big };
            }
            let err: any = new Error('Connection not available');
            err.code = 'NoConnection';
            throw err;
        };

        const detector = installRejectionDetector();

        let received = 0;
        let streamErr: any;
        try {
            let { content }: any = await client.download('1', false as any, { uid: true, chunkSize: 64 * 1024 });

            // Backpressure comes from the deferred callback, not from wall-clock delay
            content.pipe(slowConsumer({ onChunk: chunk => (received += chunk.length) }));
            await new Promise<void>(resolve =>
                finished(content as any, err => {
                    streamErr = err;
                    resolve();
                })
            );
        } finally {
            detector.check();
        }

        // Without a completed drain wait the regression is not exercised at all, so assert the
        // pipeline actually drained a chunk before the failing fetch rather than inferring it
        assert.ok(received >= 64 * 1024, 'a chunk drained through the consumer before the failure');
        assert.equal(calls, 4, 'the failing chunk was reached');
        assert.ok(streamErr, 'error surfaced on content stream');
        assert.equal(streamErr && streamErr.code, 'NoConnection');
    });
    it('Download: write error on initial chunk surfaces on stream', async () => {
        let client = makeClient();
        // a non-Buffer source makes stream.write throw inside the setImmediate try/catch
        client.fetchOne = async () => ({ uid: 1, size: 100, source: 999999 });
        let { content }: any = await client.download('1', false as any, { chunkSize: 4 });
        let streamErr;
        content.on('data', () => {});
        await new Promise<void>(resolve =>
            finished(content as any, err => {
                streamErr = err;
                resolve();
            })
        );
        assert.ok(streamErr, 'write error surfaced');
    });
    it('Download: destroying content before streaming aborts cleanly', async () => {
        let client = makeClient();
        let big = Buffer.alloc(64 * 1024, 0x61);
        client.fetchOne = async (range: any, query: any) => {
            let start = (query.source as any)!.start;
            return { uid: 1, size: 500 * 1024, source: big.slice(start, start + 64 * 1024) };
        };
        let { content }: any = await client.download('1', false as any, { chunkSize: 64 * 1024 });
        // Destroy immediately: the deferred writeChunk sees a destroyed stream and bails.
        content.destroy();
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.ok(true, 'no crash when content destroyed before streaming starts');
    });
    it('Download: a base64 download goes on fetching once the head write has drained', async () => {
        // The head write of a base64 part returns false (the decoder defers its callback), so
        // the rest of the part is fetched from the drain wait rather than straight away
        let client = makeClient();
        let chunkSize = 64 * 1024;
        let big = Buffer.alloc(chunkSize, 0x41);
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            let bodyParts = new Map<string, Buffer>();
            bodyParts.set('2.mime', Buffer.from('Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n'));
            bodyParts.set('2', calls <= 2 ? big : big.subarray(0, 8));
            return { uid: 1, size: 400 * 1024, bodyParts };
        };

        let { content }: any = await client.download('1', '2', { chunkSize });
        let data = await collect(content);
        assert.equal(calls, 3, 'the remaining chunks were fetched');
        assert.equal(data.length, Buffer.from(big.toString() + big.toString() + 'AAAAAAAA', 'base64').length);
        assert.equal(client._openDownloads, 0);
    });
    it('Download: destroying a base64 download right after the head write releases the open-download count', async () => {
        // A base64 decoder defers its callback, so a head chunk the size of its buffer never
        // drains synchronously and the download waits for 'drain'. A consumer destroying the
        // stream in that window closes it without a drain, which left the download counted as
        // open for the life of the connection: auto-IDLE never armed again, and the watchdog
        // kept treating the connection as expectedly quiet.
        let client = makeClient();
        let chunkSize = 64 * 1024;
        let big = Buffer.alloc(chunkSize, 0x41);
        client.fetchOne = async () => {
            let bodyParts = new Map<string, Buffer>();
            bodyParts.set('2.mime', Buffer.from('Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n'));
            bodyParts.set('2', big);
            return { uid: 1, size: 400 * 1024, bodyParts };
        };

        let { content }: any = await client.download('1', '2', { chunkSize });
        assert.equal(client._openDownloads, 1);
        // Queued behind the deferred head write, ahead of the decoder's deferred callback
        await new Promise(resolve => setImmediate(resolve));
        content.destroy();
        await new Promise(resolve => setTimeout(resolve, 50));

        assert.equal(client._openDownloads, 0, 'the download is no longer counted as open');
        assert.equal(client.connectionBusy(), false);
    });
    it('Download: aborting mid-backpressure stops the fetch loop', async () => {
        let client = makeClient();
        let big = Buffer.alloc(64 * 1024, 0x61);
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls <= 6) {
                return { uid: 1, size: 1000 * 1024, source: big };
            }
            return { uid: 1, size: 1000 * 1024, source: big.slice(0, 10) };
        };
        let { content }: any = await client.download('1', false as any, { chunkSize: 64 * 1024 });

        // Slow consumer to force backpressure, then destroy mid-stream so the loop
        // aborts during a drain wait.
        let slow = slowConsumer({ delay: 50 });
        content.pipe(slow);
        setTimeout(() => content!.destroy(), 70);
        await new Promise(resolve => {
            slow.on('finish', resolve);
            content!.on('close', resolve);
            content!.on('error', resolve);
        });
        assert.ok(true, 'aborted mid-backpressure without hanging');
    });

    // ============================================================================
    // downloadMany()
    // ============================================================================
    it('DownloadMany: returns empty object without mailbox', async () => {
        let client = makeClient();
        client.mailbox = false;
        let res = await client.downloadMany('1', ['2']);
        assert.deepEqual(res, {});
    });
    it('DownloadMany: resolves empty when no bodyParts', async () => {
        let client = makeClient();
        client.fetchOne = async () => ({ uid: 1 });
        let res = await client.downloadMany('1', ['2']);
        assert.deepEqual(res, {});
    });
    it('DownloadMany: parses charset, flowed and name params', async () => {
        let client = makeClient();
        let mime = Buffer.from('Content-Type: text/plain; charset=iso-8859-1; format=flowed; delsp=yes; name="x.txt"\r\nContent-Disposition: inline\r\n\r\n');
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime);
            bodyParts.set('2', Buffer.from('plain'));
            return { uid: 1, bodyParts };
        };
        let res = await client.downloadMany('1', ['2']);
        assert.equal(res['2'].meta.charset, 'iso-8859-1');
        assert.equal(res['2'].meta.flowed, true);
        assert.equal(res['2'].meta.delSp, true);
        assert.equal(res['2'].meta.filename, 'x.txt');
    });
    it('DownloadMany: maxBytes is asked as a partial fetch and enforced on the answer', async () => {
        let client = makeClient();
        let queries: any[] = [];
        client.fetchOne = async (range: any, query: any) => {
            queries.push(query);
            let bodyParts = new Map();
            bodyParts.set('2.mime', Buffer.from('Content-Type: text/plain\r\n\r\n'));
            bodyParts.set('3.mime', Buffer.from('Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n'));
            // A server that ignores the partial specifier answers with the whole part
            bodyParts.set('2', Buffer.from('0123456789'));
            bodyParts.set('3', Buffer.from(Buffer.from('0123456789').toString('base64')));
            return { uid: 1, bodyParts };
        };

        let res = await client.downloadMany('1', ['2', '3'], { maxBytes: 4 });
        assert.deepEqual(queries[0].bodyParts, ['2.mime', { key: '2', start: 0, maxLength: 4 }, '3.mime', { key: '3', start: 0, maxLength: 4 }]);
        assert.equal(res['2'].content.toString(), '0123');
        // The cap bounds what is buffered, so it applies before decoding
        assert.equal(res['3'].content.toString(), '012');

        // Without the option the parts are requested whole and kept whole
        res = await client.downloadMany('1', ['2', '3']);
        assert.deepEqual(queries[1].bodyParts, ['2.mime', '2', '3.mime', '3']);
        assert.equal(res['2'].content.toString(), '0123456789');
        assert.equal(res['3'].content.toString(), '0123456789');

        // A cap beyond the 32-bit partial length is not asked from the server, only applied
        res = await client.downloadMany('1', ['2'], { maxBytes: 2 ** 32 });
        assert.deepEqual(queries[2].bodyParts, ['2.mime', '2']);
        assert.equal(res['2'].content.toString(), '0123456789');
    });
    it('DownloadMany: tolerates decodeWords failures for disposition/filename', async () => {
        let originalDecodeWords = libmime.decodeWords;
        libmime.decodeWords = () => {
            throw new Error('decodeWords boom');
        };
        try {
            let client = makeClient();
            let mime = Buffer.from('Content-Type: text/plain\r\nContent-Disposition: attachment; filename="f.txt"\r\n\r\n');
            client.fetchOne = async () => {
                let bodyParts = new Map();
                bodyParts.set('2.mime', mime);
                bodyParts.set('2', Buffer.from('x'));
                return { uid: 1, bodyParts };
            };
            let res = await client.downloadMany('1', ['2']);
            // disposition/filename are kept as-is when decodeWords throws
            assert.equal(res['2'].meta.disposition, 'attachment');
            assert.equal(res['2'].meta.filename, 'f.txt');
        } finally {
            libmime.decodeWords = originalDecodeWords;
        }
    });
    it('Download: tolerates decodeWords failures for disposition/filename', async () => {
        let originalDecodeWords = libmime.decodeWords;
        libmime.decodeWords = () => {
            throw new Error('decodeWords boom');
        };
        try {
            let client = makeClient();
            let mime = Buffer.from('Content-Type: text/plain\r\nContent-Disposition: attachment; filename="f.txt"\r\n\r\n');
            client.fetchOne = async () => {
                let bodyParts = new Map();
                bodyParts.set('2.mime', mime);
                bodyParts.set('2', Buffer.from('hello'));
                return { uid: 1, size: 5, bodyParts };
            };
            let { meta, content }: any = await client.download('1', '2', { chunkSize: 1024 });
            assert.equal(meta.disposition, 'attachment');
            assert.equal(meta!.filename, 'f.txt');
            await collect(content);
        } finally {
            libmime.decodeWords = originalDecodeWords;
        }
    });
    it('DownloadMany: encoded parts with no content decode to null', async () => {
        let client = makeClient();
        let mime2 = Buffer.from('Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n');
        let mime3 = Buffer.from('Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n');
        client.fetchOne = async () => {
            let bodyParts = new Map();
            // only the mime headers, no actual content parts -> content stays undefined
            bodyParts.set('2.mime', mime2);
            bodyParts.set('3.mime', mime3);
            return { uid: 1, bodyParts };
        };
        let res = await client.downloadMany('1', ['2', '3']);
        assert.equal(res['2'].content, null); // base64 decode of missing content -> null
        assert.equal(res['3'].content, null); // quoted-printable decode of missing content -> null
    });
    it('DownloadMany: handles content part arriving before its mime header', async () => {
        let client = makeClient();
        client.fetchOne = async () => {
            let bodyParts = new Map();
            bodyParts.set('2', Buffer.from('hello')); // content first
            bodyParts.set('2.mime', Buffer.from('Content-Type: text/plain\r\n\r\n'));
            return { uid: 1, bodyParts };
        };
        let res: any = await client.downloadMany('1', ['2']);
        assert.equal(res['2'].content.toString(), 'hello');
        assert.equal(res['2'].meta.contentType, 'text/plain');
    });
    it('Download: content dropped next to its MIME headers (Apache James) is fetched again on its own', async () => {
        let client = makeClient();
        let calls: any[] = [];
        let payload = Buffer.from('attachment bytes');
        client.fetchOne = jamesFetchOne(
            {
                '2.mime': Buffer.from('Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n'),
                '2': Buffer.from(payload.toString('base64'))
            },
            calls
        );
        let { meta, content }: any = await client.download('3', '2', { chunkSize: 1024 });
        assert.equal(meta.encoding, 'base64');
        assert.deepEqual(await collect(content), payload);
        assert.equal(calls.length, 2);
        // the retry asks the content alone, by the UID the first answer carried
        assert.equal(calls[1].range, 7);
        assert.equal(calls[1].options.uid, true);
        assert.deepEqual(calls[1].query.bodyParts, [{ key: '2', start: 0, maxLength: 1024 }]);
    });
    it('Download: MIME headers dropped next to the content are fetched again on its own', async () => {
        let client = makeClient();
        let calls: any[] = [];
        let payload = Buffer.from('attachment bytes');
        let mime = Buffer.from('Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n');
        let encoded = Buffer.from(payload.toString('base64'));
        client.fetchOne = async (range: any, query: any, options: any) => {
            calls.push({ range, query, options });
            let bodyParts = new Map();
            if (calls.length === 1) {
                // content first, the headers lost
                bodyParts.set('2', encoded);
                bodyParts.set('2.mime', Buffer.alloc(0));
            } else {
                bodyParts.set('2.mime', mime);
            }
            return { uid: 7, size: 1000, bodyParts };
        };
        let { meta, content }: any = await client.download('7', '2', { uid: true, chunkSize: 1024 });
        assert.equal(meta.encoding, 'base64', 'the transfer encoding comes from the refetched headers');
        assert.deepEqual(await collect(content), payload);
        assert.deepEqual(calls[1].query.bodyParts, ['2.mime']);
    });
    it('Download: a part that really is empty costs one extra fetch and ends empty', async () => {
        let client = makeClient();
        let calls: any[] = [];
        client.fetchOne = jamesFetchOne({ '2.mime': Buffer.from('Content-Type: text/plain\r\n\r\n') }, calls);
        let { content }: any = await client.download('7', '2', { uid: true, chunkSize: 1024 });
        assert.equal((await collect(content)).length, 0);
        assert.equal(calls.length, 2);
    });
    it('Download: a compliant answer is not fetched again', async () => {
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            let bodyParts = new Map();
            bodyParts.set('2.mime', Buffer.from('Content-Type: text/plain\r\n\r\n'));
            bodyParts.set('2', Buffer.from('hello'));
            return { uid: 7, size: 1000, bodyParts };
        };
        let { content }: any = await client.download('7', '2', { uid: true, chunkSize: 1024 });
        assert.equal((await collect(content)).toString(), 'hello');
        assert.equal(calls, 1);
    });
    it('Download: a dropped section of a binary fetch keeps the binary marker', async () => {
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            let bodyParts = new Map();
            if (calls === 1) {
                bodyParts.set('2.mime', Buffer.from('Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n'));
                bodyParts.set('2', Buffer.alloc(0));
                return { uid: 7, size: 1000, bodyParts };
            }
            // the retry is answered with an already decoded BINARY section
            bodyParts.set('2', Buffer.from('raw'));
            return { uid: 7, bodyParts, binaryParts: new Set(['2']) };
        };
        let { content }: any = await client.download('7', '2', { uid: true, binary: true, chunkSize: 1024 });
        assert.equal((await collect(content)).toString(), 'raw', 'not base64 decoded a second time');
    });
    it('DownloadMany: sections dropped next to their companions (Apache James) are fetched again in one command', async () => {
        let client = makeClient();
        let calls: any[] = [];
        client.fetchOne = jamesFetchOne(
            {
                '1.mime': Buffer.from('Content-Type: text/plain\r\n\r\n'),
                '1': Buffer.from('body text'),
                '2.mime': Buffer.from('Content-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\n\r\n'),
                '2': Buffer.from(Buffer.from('attachment').toString('base64'))
            },
            calls
        );
        let res: any = await client.downloadMany('3', ['1', '2']);
        assert.equal(res['1'].content.toString(), 'body text');
        assert.equal(res['2'].content.toString(), 'attachment');
        assert.equal(res['2'].meta.contentType, 'application/octet-stream');
        assert.equal(calls.length, 2);
        assert.equal(calls[1].range, 7);
        assert.deepEqual(calls[1].query.bodyParts, ['1', '2']);
    });
    it('DownloadMany: a dropped MIME header and a dropped content are asked together', async () => {
        let client = makeClient();
        let calls: any[] = [];
        client.fetchOne = async (range: any, query: any) => {
            calls.push(query);
            let bodyParts = new Map();
            if (calls.length === 1) {
                bodyParts.set('1.mime', Buffer.from('Content-Type: text/plain\r\n\r\n'));
                bodyParts.set('1', Buffer.alloc(0));
                bodyParts.set('2.mime', Buffer.alloc(0));
                bodyParts.set('2', Buffer.from('aGk='));
            } else {
                bodyParts.set('1', Buffer.from('text'));
                bodyParts.set('2.mime', Buffer.from('Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n'));
            }
            return { uid: 7, bodyParts };
        };
        let res: any = await client.downloadMany('7', ['1', '2'], { uid: true, maxBytes: 100 });
        assert.deepEqual(calls[1].bodyParts, [{ key: '1', start: 0, maxLength: 100 }, '2.mime']);
        assert.equal(res['1'].content.toString(), 'text');
        assert.equal(res['2'].content.toString(), 'hi');
    });
    it('Download: an answer for another offset (Apache James, late answer) is dropped and asked again', async () => {
        // James sometimes writes a FETCH answer after its tagged OK, so the data of one chunk
        // arrives within the next chunk's command
        let client = makeClient();
        let body = Buffer.from('ABCDEFGHIJ');
        let requests: number[] = [];
        client.fetchOne = async (range: any, query: any) => {
            let start = query.source.start;
            requests.push(start);
            // the third request is answered with the data of the second one
            let from = requests.length === 3 ? start - 4 : start;
            return { uid: 7, size: body.length, source: body.subarray(from, from + 4), partialOrigins: new Map([['', from]]) };
        };
        let { content } = await client.download('7', false as any, { uid: true, chunkSize: 4 });
        assert.equal((await collect(content)).toString(), 'ABCDEFGHIJ');
        assert.deepEqual(requests, [0, 4, 8, 8]);
    });
    it('Download: an answer for another message is dropped and asked again', async () => {
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            let bodyParts = new Map([
                ['2.mime', Buffer.from('Content-Type: text/plain\r\n\r\n')],
                ['2', Buffer.from(calls === 1 ? 'other message' : 'right one')]
            ]);
            return { uid: calls === 1 ? 6 : 7, size: 100, bodyParts };
        };
        let { content }: any = await client.download('7', '2', { uid: true, chunkSize: 1024 });
        assert.equal((await collect(content)).toString(), 'right one');
        assert.equal(calls, 2);
    });
    it('Download: an answer without an origin is taken as is', async () => {
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            return { uid: 7, size: 5, source: Buffer.from('whole') };
        };
        let { content }: any = await client.download('7', false as any, { uid: true, chunkSize: 1024 });
        assert.equal((await collect(content)).toString(), 'whole');
        assert.equal(calls, 1);
    });
    it('Download: a server that keeps answering for another offset fails the download', async () => {
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            return { uid: 7, size: 100, source: Buffer.from('xxxx'), partialOrigins: new Map([['', 40]]) };
        };
        await assert.rejects(client.download('7', false as any, { uid: true, chunkSize: 4 }), (err: any) => err.code === 'DownloadIncomplete');
        assert.equal(calls, 3);
    });
    it('DownloadMany: an answer for another message or offset is dropped and asked again', async () => {
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            let bodyParts = new Map([
                ['2.mime', Buffer.from('Content-Type: text/plain\r\n\r\n')],
                ['2', Buffer.from(calls === 3 ? 'right' : 'wrong')]
            ]);
            // first a stale answer for another message, then one for another offset
            return { uid: calls === 1 ? 3 : 7, bodyParts, partialOrigins: new Map([['2', calls === 2 ? 100 : 0]]) };
        };
        let res: any = await client.downloadMany('7', ['2'], { uid: true, maxBytes: 100 });
        assert.equal(res['2'].content.toString(), 'right');
        assert.equal(calls, 3);
    });
    it('DownloadMany: an empty answer for a message asked by UID is asked again', async () => {
        let client = makeClient();
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            // the data of a late answer (Apache James) lands in the next request
            if (calls === 1) {
                return false;
            }
            let bodyParts = new Map([
                ['2.mime', Buffer.from('Content-Type: text/plain\r\n\r\n')],
                ['2', Buffer.from('late')]
            ]);
            return { uid: 7, bodyParts };
        };
        let res: any = await client.downloadMany('7', ['2'], { uid: true });
        assert.equal(res['2'].content.toString(), 'late');
        assert.equal(calls, 2);
    });
    it('DownloadMany: a session that missed a new message hears of it with NOOP before asking again', async () => {
        // WildDuck (Ethereal) tells a selected session of a new message only at a command boundary,
        // which FETCH is not: without the NOOP every repeated UID FETCH answers empty
        let client = makeClient();
        let known = false;
        let commands: string[] = [];
        client.noop = async () => {
            commands.push('NOOP');
            known = true;
        };
        client.fetchOne = async () => {
            commands.push('FETCH');
            if (!known) {
                return false;
            }
            let bodyParts = new Map([
                ['2.mime', Buffer.from('Content-Type: text/plain\r\n\r\n')],
                ['2', Buffer.from('new')]
            ]);
            return { uid: 9, bodyParts };
        };
        let res: any = await client.downloadMany('9', ['2'], { uid: true });
        assert.equal(res['2'].content.toString(), 'new');
        assert.deepEqual(commands, ['FETCH', 'NOOP', 'FETCH']);
    });
    it('DownloadMany: a request by sequence number does not NOOP, as an EXPUNGE would move it', async () => {
        let client = makeClient();
        let noops = 0;
        client.noop = async () => {
            noops++;
        };
        client.fetchOne = async () => false;
        await client.downloadMany('3', ['2'], {});
        assert.equal(noops, 0);
    });
    it('Download: a failing NOOP before asking again is not an error of its own', async () => {
        let client = makeClient();
        let calls = 0;
        client.noop = async () => {
            throw new Error('connection reset');
        };
        client.fetchOne = async () => {
            calls++;
            if (calls < 3) {
                return false;
            }
            let bodyParts = new Map([
                ['2.mime', Buffer.from('Content-Type: text/plain\r\n\r\n')],
                ['2', Buffer.from('late')]
            ]);
            return { uid: 4, bodyParts };
        };
        // the NOOP failure is logged and the request is asked again; the third answer arrives
        let res: any = await client.downloadMany('4', ['2'], { uid: true });
        assert.equal(res['2'].content.toString(), 'late');
        assert.equal(calls, 3);
    });
    it('Download: charset pipeline forwards a mid-stream fetch error', async () => {
        let client = makeClient();
        let mime = Buffer.from('Content-Type: text/plain; charset=iso-8859-1\r\nContent-Disposition: inline\r\n\r\n');
        let calls = 0;
        client.fetchOne = async () => {
            calls++;
            if (calls === 1) {
                let bodyParts = new Map();
                bodyParts.set('2.mime', mime);
                bodyParts.set('2', Buffer.alloc(64, 0x61)); // full chunk -> hasMore
                return { uid: 1, size: 1000, bodyParts };
            }
            throw new Error('mid-stream charset fetch fail');
        };
        let { content }: any = await client.download('1', '2', { chunkSize: 64 });
        let streamErr;
        content.on('data', () => {});
        await new Promise<void>(resolve =>
            finished(content as any, err => {
                streamErr = err;
                resolve();
            })
        );
        assert.ok(streamErr, 'error forwarded through the charset decoder pipeline');
    });

    // Covers the `(part === '1' && !meta.contentType)` text-node branch: for a
    // MULTIPART message, part '1' is NOT rewritten to TEXT, so requesting part '1'
    // whose MIME headers carry no Content-Type reaches that sub-condition.
    it('Download: multipart part 1 without content-type streams as a text node', async () => {
        let client = makeClient();
        client.fetchOne = async (range: any, query: any) => {
            if (query.bodyStructure) {
                // childNodes present -> multipart -> part '1' stays '1'
                return {
                    uid: 1,
                    size: 11,
                    bodyStructure: { type: 'multipart/mixed', childNodes: [{ type: 'text/plain' }, { type: 'application/octet-stream' }] }
                };
            }
            let bodyParts = new Map();
            // MIME headers with no Content-Type -> meta.contentType stays unset
            bodyParts.set('1.mime', Buffer.from('\r\n'));
            bodyParts.set('1', Buffer.from('hello world'));
            return { uid: 1, size: 11, bodyParts };
        };
        let { content } = await client.download('1', '1', { chunkSize: 64 });
        let data: any = await collect(content);
        assert.equal(data.toString(), 'hello world');
    });
    it('DownloadMany: decodes base64 and quoted-printable parts', async () => {
        let client = makeClient();
        let mime2 = Buffer.from('Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n');
        let mime3 = Buffer.from(
            'Content-Type: application/octet-stream; name="a.bin"\r\n' +
                'Content-Transfer-Encoding: quoted-printable\r\n' +
                'Content-Disposition: attachment; filename="a.bin"\r\n\r\n'
        );
        client.fetchOne = async (range: any, query: any) => {
            assert.ok(query.bodyParts!.includes('2.mime'));
            let bodyParts = new Map();
            bodyParts.set('2.mime', mime2);
            bodyParts.set('2', Buffer.from((libbase64 as any).encode(Buffer.from('part two'))));
            bodyParts.set('3.mime', mime3);
            bodyParts.set('3', Buffer.from((libqp as any).encode(Buffer.from('part three'))));
            return { uid: 1, bodyParts };
        };
        let res: any = await client.downloadMany('1', ['2', '3']);
        assert.equal(res['2'].content.toString(), 'part two');
        assert.equal(res['2'].meta.contentType, 'text/plain');
        assert.equal(res['3'].content.toString(), 'part three');
        assert.equal(res['3'].meta.filename, 'a.bin');
        assert.equal(res['3'].meta.disposition, 'attachment');
    });
    describe('Download: decodeText false', () => {
        // ISO-2022-JP bytes with soft line breaks: both the flowed and the Japanese decoder
        // would change them and buffer the whole part before emitting anything
        const raw = Buffer.concat([Buffer.from('\x1b$B$3$s$K$A$O\x1b(B \r\n'.repeat(400), 'latin1'), Buffer.from('end\r\n')]);
        const mime = Buffer.from(
            'Content-Type: text/plain; charset=iso-2022-jp; format=flowed; delsp=yes\r\n' +
                'Content-Transfer-Encoding: base64\r\n' +
                'Content-Disposition: inline; filename="notes.txt"\r\n\r\n'
        );
        const encoded = Buffer.from(libbase64.encode(raw));

        // Answers a chunked download of part 2: MIME headers with the first window, then `body` in
        // `start`/`maxLength` windows, recording the start of every window asked
        const partFetchOne =
            (body: Buffer, extra: any = {}, windows: number[] = []) =>
            async (range: any, query: any) => {
                let bodyParts = new Map();
                let request = query.bodyParts.find((entry: any) => typeof entry !== 'string');
                windows.push(request.start);
                if (query.bodyParts.includes('2.mime')) {
                    bodyParts.set('2.mime', mime);
                }
                bodyParts.set('2', body.subarray(request.start, request.start + request.maxLength));
                return { uid: 1, size: body.length, bodyParts, ...extra };
            };

        it('streams the transfer-decoded bytes of a named inline text part', async () => {
            let client = makeClient();
            client.fetchOne = partFetchOne(encoded);
            let { meta, content }: any = await client.download('1', '2', { chunkSize: 1024, decodeText: false });
            assert.equal(meta.charset, 'iso-2022-jp');
            assert.equal(meta.filename, 'notes.txt');
            assert.equal(meta.flowed, true);
            assert.deepEqual(await collect(content), raw);
        });

        it('emits output before the last chunk is fetched and stops fetching when destroyed', async () => {
            let client = makeClient();
            let windows: number[] = [];
            client.fetchOne = partFetchOne(encoded, {}, windows);
            let { content }: any = await client.download('1', '2', { chunkSize: 1024, decodeText: false });
            let [first] = await once(content, 'data');
            assert.deepEqual(first, raw.subarray(0, first.length), 'first chunk is a prefix of the file');
            content.destroy();
            await once(content, 'close');
            await new Promise(resolve => setImmediate(resolve));
            assert.ok(windows.length < Math.ceil(encoded.length / 1024), `fetched ${windows.length} windows, the fetch loop must stop on destroy`);
        });

        it('does not decode a FETCH BINARY answer twice', async () => {
            let client = makeClient();
            client.capabilities.set('BINARY', true);
            client.fetchOne = partFetchOne(raw, { binaryParts: new Set(['2']) });
            let { meta, content }: any = await client.download('1', '2', { chunkSize: 1024, binary: true, decodeText: false });
            assert.equal(meta.charset, 'iso-2022-jp');
            assert.deepEqual(await collect(content), raw);
        });

        it('keeps decoding text when the option is not set', async () => {
            let client = makeClient();
            client.fetchOne = partFetchOne(encoded);
            let { meta, content }: any = await client.download('1', '2', { chunkSize: 1024 });
            assert.equal(meta.charset, 'utf-8');
            let data: any = await collect(content);
            assert.equal(data.toString(), 'こんにちは'.repeat(400) + 'end', 'unwrapped and converted to UTF-8');
        });
    });

    it('Download: a buffering transform cannot defeat maxBytes', async () => {
        // format=flowed unwrapping and the Japanese charset decoder both hold their whole input
        // before emitting anything, so the limiter at the tail of the pipeline reports
        // `limited === false` however much the server sends. Without a bound of their own the fetch
        // loop would keep pulling the entire part.
        for (let contentType of ['text/plain; format=flowed', 'text/plain; charset=iso-2022-jp']) {
            let client = makeClient();
            let mime = Buffer.from(`Content-Type: ${contentType}\r\nContent-Disposition: inline\r\n\r\n`);
            let calls = 0;
            client.fetchOne = async () => {
                calls++;
                let bodyParts = new Map();
                bodyParts.set('2.mime', mime);
                // full-size chunks keep hasMore true; the loop must stop on its own, not run dry
                bodyParts.set('2', calls <= 40 ? Buffer.alloc(1024, 0x61) : Buffer.alloc(1));
                return { uid: 1, size: 1024 * 1024, bodyParts };
            };

            let { content } = await client.download('1', '2', { chunkSize: 1024, maxBytes: 512 });
            let data: any = await collect(content);
            assert.ok(data.length <= 512, `${contentType}: delivered ${data.length} bytes, expected no more than 512` as any);
            assert.ok(calls <= 3, `${contentType}: the fetch loop must stop at the bound, made ${calls} calls`);
        }
    });
});
