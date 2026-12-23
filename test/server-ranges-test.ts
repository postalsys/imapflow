/* eslint-disable new-cap */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseCopyUid } from '../src/commands/copyuid-parser.js';
import move from '../src/commands/move.js';
import fetchCommand from '../src/commands/fetch.js';
import search from '../src/commands/search.js';
import { MAX_PAGE_SIZE, MAX_UID_MAP_ENTRIES } from '../src/handler/limits.js';
import { searchPaged } from '../src/uid-paging.js';
import { countRange, expandRange, packMessageRange } from '../src/tools.js';
import { makeClient as makeBareClient } from './fixtures/test-client.js';
import { createMockConnection } from './fixtures/mock-connection.js';

// A server names millions of messages in a few bytes ("1:16777216"). Whatever the client does
// for each of them must neither hold up the other connections of the process nor exhaust its memory.

const makeClient = () => {
    const client = makeBareClient();
    client.mailbox = { path: 'INBOX', exists: 5 };
    return client;
};

const copyUid = (source: string, destination: string): any => ({
    attributes: [{ section: [{ type: 'ATOM', value: 'COPYUID' }, { value: '1' }, { value: source }, { value: destination }] }]
});

const readCopyUid = (source: string, destination: string) => {
    const map: any = {};
    parseCopyUid(copyUid(source, destination), map);
    return map;
};

describe('server-chosen ranges', () => {
    for (const earlier of [false, true]) {
        it(`VANISHED${earlier ? ' (EARLIER)' : ''} lets the event loop run and keeps the order`, async () => {
            const client = makeClient();
            let turns = 0;
            let count = 0;
            let turnsBeforeLast = 0;
            let timer: NodeJS.Immediate;
            const tick = () => {
                turns++;
                timer = setImmediate(tick);
            };
            timer = setImmediate(tick);
            client.on('expunge', (event: any) => {
                assert.equal(event.uid, ++count);
                turnsBeforeLast = turns;
            });
            await client.untaggedVanished({ attributes: [...(earlier ? [[{ value: 'EARLIER' }]] : []), { value: '1:20000' }] } as any);
            clearImmediate(timer!);
            assert.equal(count, 20000);
            assert.ok(turnsBeforeLast >= 10, `the event loop ran ${turnsBeforeLast} times`);
        });
    }

    it('VANISHED counts the UIDs of many short lines together', async () => {
        const client = makeClient();
        let ran = false;
        setImmediate(() => (ran = true));
        for (let i = 0; i < 5; i++) {
            await client.untaggedVanished({ attributes: [{ value: '1:999' }] } as any);
        }
        assert.ok(ran, 'the event loop did not run');
    });

    it('VANISHED stops once the connection is closed', async () => {
        const client = makeClient();
        let count = 0;
        client.on('expunge', () => {
            if (++count === 1) {
                setImmediate(() => client.close());
            }
        });
        await client.untaggedVanished({ attributes: [{ value: '1:100000' }] } as any);
        assert.ok(count > 0 && count < 100000, `${count} events`);
    });

    it('COPYUID is read into a uidMap up to the entry limit', () => {
        const limit = MAX_UID_MAP_ENTRIES;
        assert.equal(readCopyUid(`1:${limit}`, `1:${limit}`).uidMap.size, limit);
        const over = readCopyUid(`1:${limit + 1}`, `1:${limit + 1}`);
        assert.equal(over.uidMap, undefined);
        assert.equal(over.uidValidity, 1n);
        // counted over all ranges of the set
        assert.equal(readCopyUid(`1:${limit},4000000000`, `1:${limit + 1}`).uidMap, undefined);
        // large UIDs are fine, only their number counts
        assert.deepEqual([...readCopyUid('5,4000000000:4000000001', '1:3').uidMap.keys()], [5, 4000000000, 4000000001]);
    });

    it('MOVE reads only the last of many untagged COPYUID answers', async () => {
        const read: string[] = [];
        const answer = (destination: string) => {
            const response = copyUid('1:2', destination);
            const section = response.attributes[0].section;
            section[3] = {
                get value() {
                    read.push(destination);
                    return destination;
                }
            };
            return response;
        };
        const connection: any = createMockConnection({
            state: 3,
            mailbox: { path: 'INBOX' },
            capabilities: new Map([['MOVE', true]]),
            exec: async (command: string, attributes: any, options: any) => {
                for (const destination of ['10:11', '20:21', '30:31']) {
                    await options.untagged.OK(answer(destination));
                }
                await options.untagged.OK({ attributes: [{ section: [{ type: 'ATOM', value: 'EXPUNGEISSUED' }] }] });
                return { next: () => {}, response: { attributes: [] } };
            }
        });
        const result: any = await move(connection, '1:2', 'Archive', { uid: true });
        assert.deepEqual(
            [...result.uidMap],
            [
                [1, 30],
                [2, 31]
            ]
        );
        assert.deepEqual([...new Set(read)], ['30:31']);
    });

    it('ESEARCH ALL lets the event loop run and stops on a closed connection', async () => {
        const run = async (close: boolean) => {
            let ran = false;
            const connection: any = createMockConnection({
                state: 3,
                mailbox: { path: 'INBOX', exists: 0x1000000 },
                exec: async (command: string, attributes: any, options: any) => {
                    setImmediate(() => {
                        ran = true;
                        connection.isClosed = close;
                    });
                    await options.untagged.ESEARCH({
                        attributes: [
                            { type: 'ATOM', value: 'ALL' },
                            { type: 'ATOM', value: '1:300000' }
                        ]
                    });
                    assert.ok(ran, 'the event loop did not run');
                    return { next: () => {}, response: { attributes: [] } };
                }
            });
            return ((await search(connection, { all: true }, { uid: true })) as number[]).length;
        };
        assert.equal(await run(false), 300000);
        assert.ok((await run(true)) < 300000);
    });

    it('ESEARCH ALL lets the event loop run for a list of single UIDs as well', async () => {
        const uids = Array.from({ length: 70000 }, (_, i) => i * 2 + 1);
        let ran = false;
        const connection: any = createMockConnection({
            state: 3,
            mailbox: { path: 'INBOX', exists: 100000 },
            exec: async (command: string, attributes: any, options: any) => {
                setImmediate(() => (ran = true));
                await options.untagged.ESEARCH({
                    attributes: [
                        { type: 'ATOM', value: 'ALL' },
                        { type: 'ATOM', value: uids.join(',') }
                    ]
                });
                return { next: () => {}, response: { attributes: [] } };
            }
        });
        assert.deepEqual(await search(connection, { all: true }, { uid: true }), uids);
        assert.ok(ran, 'the event loop did not run');
    });

    it('a paged search fails once the pages add up to too many UIDs', async () => {
        const huge = { length: 0x1000000 };
        let page = 0;
        const client: any = {
            capabilities: new Map([['PARTIAL', true]]),
            pagingLimit: () => 2,
            run: async (command: string, query: any, options: any) => {
                if (options.returnOptions) {
                    page++;
                    return { partial: { range: '1:2', messages: `${page * 2}:${page * 2 + 1}` } };
                }
                return page === 1 ? [2] : huge;
            }
        };
        await assert.rejects(searchPaged(client, { seen: false }, { uid: true }), { code: 'TooManyResponses' });
        assert.equal(page, 2);
    });

    it('a UIDONLY session does not take any page size the server names', () => {
        const client = makeClient();
        client.uidOnly = true;
        client.capabilities = new Map([['MESSAGELIMIT', 1000]]);
        assert.equal(client.pagingLimit(), 1000);
        client.capabilities = new Map([['MESSAGELIMIT', 4294967295]]);
        assert.equal(client.pagingLimit(), MAX_PAGE_SIZE);
        client.uidOnly = false;
        assert.equal(client.pagingLimit(), false);
    });

    it('a split COPY does not merge a uidMap of more messages than one command addressed', async () => {
        const client = makeClient();
        client.uidOnly = true;
        client.capabilities = new Map([['MESSAGELIMIT', 2]]);
        const maps = [[1], [3, 30, 300], [5]];
        client.run = async () => ({ path: 'INBOX', destination: 'Archive', uidMap: new Map(maps.shift()!.map(uid => [uid, uid + 1])) });
        const result = await client.copyChunked('COPY', '1,2,3,4,5', 'Archive', { uid: true });
        assert.deepEqual([...result.uidMap.keys()], [1, 5]);
    });

    it('a single-message FETCH keeps only the rows of that message', async () => {
        const row = (seq: number, uid?: number) => ({
            command: String(seq),
            attributes: [
                { type: 'ATOM', value: 'FETCH' },
                [
                    ...(uid
                        ? [
                              { type: 'ATOM', value: 'UID' },
                              { type: 'ATOM', value: String(uid) }
                          ]
                        : []),
                    { type: 'ATOM', value: 'FLAGS' },
                    []
                ]
            ]
        });
        const run = async (range: string, uid: boolean) => {
            const connection: any = createMockConnection({
                state: 3,
                exec: async (command: string, attributes: any, options: any) => {
                    for (const entry of [row(1, 10), row(2, 20), row(2), row(3, 30)]) {
                        await options.untagged.FETCH(entry);
                    }
                    return { next: () => {}, response: { attributes: [] } };
                }
            });
            const result: any = await fetchCommand(connection, range, { flags: true }, { uid });
            assert.equal(result.count, 4);
            return result.list.map((message: any) => [message.seq, message.uid]);
        };
        assert.deepEqual(await run('2', false), [
            [2, 20],
            [2, undefined]
        ]);
        // a row without a UID may belong to the message, fetchOne() goes by its sequence number
        assert.deepEqual(await run('20', true), [
            [2, 20],
            [2, undefined]
        ]);
        assert.equal((await run('1:3', false)).length, 4);
    });

    it('packMessageRange packs ordered, unordered and repeated input alike and leaves it untouched', () => {
        const unordered = [7, 3, 1, 2, 2, 4000000000, 7];
        assert.equal(packMessageRange([1, 2, 3, 7, 4000000000]), '1:3,7,4000000000');
        assert.equal(packMessageRange([1, 1, 2, 2, 3, 7, 7]), '1:3,7');
        assert.equal(packMessageRange(unordered), '1:3,7,4000000000');
        assert.deepEqual(unordered, [7, 3, 1, 2, 2, 4000000000, 7]);
    });

    it('sets with empty and invalid entries keep their valid ones', () => {
        assert.deepEqual(expandRange(',1:2,, x,5:4 ,0,9,'), [1, 2, 5, 4, 9]);
        assert.equal(countRange(',1:2,, x,5:4 ,0,9,'), 5);
        assert.equal(countRange(''), 0);
    });
});
