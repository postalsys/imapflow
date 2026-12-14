import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { rfc822, startImapKit } from '../fixtures/imapkit.js';

// UIDONLY sessions (RFC 9586, the `uidOnly` option) on a server with a message limit (RFC 9738):
// no message sequence numbers, and no command may address more messages than the limit, so the
// client splits what it sends. Every scenario runs against a server that follows the RFCs and
// against the Yahoo quirk presets, which refuse and page in their own way. ImapKit answers a
// command over the limit, or one with a sequence number, with NO or BAD, and the fixture fails
// a test on any BAD.

const LIMIT = 5;
const COUNT = 12;
const messages = () => Array.from({ length: COUNT }, (_, i) => ({ raw: rfc822(`message ${i + 1}`, `body ${i + 1}`), flags: i % 3 === 0 ? ['\\Seen'] : [] }));
const storage = () => ({ INBOX: { messages: messages() }, '': { separator: '/', folders: { Archive: { 'special-use': '\\Archive' } } } });
const ALL_UIDS = Array.from({ length: COUNT }, (_, i) => i + 1);

const FLAVORS: Record<string, Record<string, any>> = {
    'RFC 9586': { plugins: ['ENABLE', 'UIDONLY', 'MESSAGELIMIT', 'PARTIAL', 'ESEARCH', 'UIDPLUS', 'MOVE', 'IDLE', 'LITERALPLUS'] },
    // no PARTIAL: the server stops at its limit and says where, the client goes on below that UID
    'RFC 9738 without PARTIAL': { plugins: ['ENABLE', 'UIDONLY', 'MESSAGELIMIT', 'UIDPLUS', 'MOVE', 'IDLE', 'LITERALPLUS'] },
    Yahoo: { plugins: [], quirks: ['yahoo'] }
};
const hasPartial = (flavor: string) => !/without PARTIAL/.test(flavor);

const start = (t: any, flavor: string, extra: Record<string, any> = {}, allowBad = false) =>
    startImapKit(t, { allowBad, server: { ...FLAVORS[flavor], storage: storage(), messageLimit: LIMIT, ...extra } });

const uidsOf = async (client: any, path = 'INBOX') => {
    const status = await client.status(path, { messages: true });
    return status.messages;
};

for (const flavor of Object.keys(FLAVORS)) {
    describe(`imapkit UIDONLY (${flavor})`, () => {
        it('enables the mode and reads the message limit', async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            assert.equal(client.uidOnly, true);
            assert.equal(client.messageLimit, LIMIT);
            assert.ok(client.enabled.has('UIDONLY'));
            assert.ok(kit.sent(/ENABLE .*UIDONLY/));
            await client.logout();
        });

        it('fetches a whole mailbox larger than the limit, a page at a time', async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            const list = await client.fetchAll('1:*', { flags: true, envelope: true }, { uid: true });
            assert.deepEqual(
                list.map((message: any) => message.uid).sort((a: number, b: number) => a - b),
                ALL_UIDS
            );
            // the number of a UIDFETCH response is the UID
            assert.ok(list.every((message: any) => message.seq === message.uid));
            assert.equal(list.find((message: any) => message.uid === 5).envelope.subject, 'message 5');
            assert.equal(kit.sent(`(PARTIAL 1:${LIMIT})`), hasPartial(flavor));
            assert.ok(kit.received('UIDFETCH'));
            await client.logout();
        });

        it('fetches ranges and lists that are wider than the limit', async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            const uids = async (range: any) =>
                (await client.fetchAll(range, { uid: true }, { uid: true })).map((message: any) => message.uid).sort((a: number, b: number) => a - b);
            assert.deepEqual(await uids('3:10'), [3, 4, 5, 6, 7, 8, 9, 10]);
            assert.deepEqual(await uids('1,2,3,5,7,9,10,12'), [1, 2, 3, 5, 7, 9, 10, 12]);
            assert.deepEqual(await uids('12,1:8'), [1, 2, 3, 4, 5, 6, 7, 8, 12]);
            assert.deepEqual(await uids({ all: true }), ALL_UIDS);
            assert.deepEqual(await uids({ uid: '11:*' }), [11, 12]);
            // a range that starts past the last message
            assert.deepEqual(await uids('50:*'), []);
            // a search object is resolved to UIDs first
            assert.deepEqual(await uids({ seen: true }), [1, 4, 7, 10]);
            await client.logout();
        });

        it('fetches and downloads single messages by UID and by "*"', async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            const last = await client.fetchOne('*', { envelope: true });
            assert.equal(last.uid, COUNT);
            assert.equal(last.envelope.subject, `message ${COUNT}`);
            const third = await client.fetchOne('3', { source: true }, { uid: true });
            assert.match(third.source.toString(), /body 3/);
            assert.equal(await client.fetchOne('99', { uid: true }, { uid: true }), false);
            const download = await client.download('7', undefined, { uid: true });
            assert.match(Buffer.concat(await download.content.toArray()).toString(), /body 7/);
            await client.logout();
        });

        it('refuses message sequence numbers before anything is sent', async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            const refused = (err: any) => err.code === 'UidRequired';
            await assert.rejects(client.fetchAll('1:3', { uid: true }), refused);
            await assert.rejects(client.fetchOne('3', { uid: true }), refused);
            await assert.rejects(client.search({ seen: true }), refused);
            await assert.rejects(client.search({ seq: '1:3' }, { uid: true }), refused);
            await assert.rejects(client.messageFlagsAdd('1:3', ['\\Flagged']), refused);
            await assert.rejects(client.messageCopy('2', 'Archive'), refused);
            await assert.rejects(client.messageMove('2', 'Archive'), refused);
            await assert.rejects(client.messageDelete('2'), refused);
            // nothing of it reached the server, which would answer BAD
            assert.ok(!kit.received(/ BAD /));
            await client.logout();
        });

        it('searches a mailbox larger than the limit', async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            assert.deepEqual(await client.search({ all: true }, { uid: true }), ALL_UIDS);
            assert.deepEqual(await client.search({}, { uid: true }), ALL_UIDS);
            assert.deepEqual(await client.search({ seen: true }, { uid: true }), [1, 4, 7, 10]);
            assert.deepEqual(await client.search({ seen: false, uid: '2:11' }, { uid: true }), [2, 3, 5, 6, 8, 9, 11]);
            assert.deepEqual(await client.search({ seen: false, uid: '12,1:3' }, { uid: true }), [2, 3, 12]);
            assert.deepEqual(await client.search({ subject: 'no such subject' }, { uid: true }), []);
            // a range that starts past the last message lists nothing
            assert.deepEqual(await client.search({ uid: '50:*' }, { uid: true }), []);
            await client.logout();
        });

        it('returns one page of a search asked with returnOptions', { skip: !hasPartial(flavor) }, async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            // a range within the limit: beyond it the page depends on how the server counts
            const page = await client.search({ uid: '2:5' }, { uid: true, returnOptions: [{ partial: '1:3' }] });
            assert.deepEqual(page.partial, { range: '1:3', messages: '2:4' });
            await client.logout();
        });

        it('changes flags of more messages than the limit', async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            const changed: number[] = [];
            client.on('flags', (event: any) => {
                assert.equal(event.seq, event.uid);
                changed.push(event.uid);
            });
            assert.equal(await client.messageFlagsAdd('1:*', ['\\Flagged'], { uid: true }), true);
            assert.deepEqual(
                changed.sort((a, b) => a - b),
                ALL_UIDS
            );
            assert.deepEqual(await client.search({ flagged: true }, { uid: true }), ALL_UIDS);
            assert.equal(await client.messageFlagsRemove({ flagged: true }, ['\\Flagged'], { uid: true }), true);
            assert.deepEqual(await client.search({ flagged: true }, { uid: true }), []);
            assert.equal(await client.messageFlagsSet('2,4,6,8,10,12', ['\\Seen'], { uid: true }), true);
            assert.deepEqual(await client.search({ seen: true, uid: '2,4,6,8,10,12' }, { uid: true }), [2, 4, 6, 8, 10, 12]);
            await client.logout();
        });

        it('copies and moves more messages than the limit', async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            const copied = await client.messageCopy('1:*', 'Archive', { uid: true });
            assert.equal(copied.destination, 'Archive');
            assert.deepEqual(
                [...copied.uidMap.keys()].sort((a: number, b: number) => a - b),
                ALL_UIDS
            );
            assert.equal(await uidsOf(client, 'Archive'), COUNT);

            const vanished: number[] = [];
            client.on('expunge', (event: any) => {
                assert.equal(event.vanished, true);
                vanished.push(event.uid);
            });
            const moved = await client.messageMove('2:11', 'Archive', { uid: true });
            assert.equal(moved.uidMap.size, 10);
            assert.deepEqual(await client.search({}, { uid: true }), [1, 12]);
            assert.deepEqual(
                vanished.sort((a, b) => a - b),
                [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
            );
            assert.equal(await uidsOf(client, 'Archive'), COUNT + 10);
            await client.logout();
        });

        it('deletes more messages than the limit', async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            const vanished = new Set<number>();
            client.on('expunge', (event: any) => vanished.add(event.uid));
            assert.equal(await client.messageDelete('1:10', { uid: true }), true);
            assert.deepEqual(await client.search({}, { uid: true }), [11, 12]);
            assert.deepEqual(
                [...vanished].sort((a, b) => a - b),
                [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
            );
            assert.equal(client.mailbox.exists, 2);
            await client.logout();
        });

        it('rejects a change that failed after a part of it was applied', async t => {
            const kit = await start(t, flavor, {
                script: [{ on: 'command', command: 'UID STORE', nth: 2, times: 1, send: '$TAG NO [UNAVAILABLE] Try again later\r\n' }]
            });
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            await assert.rejects(client.messageFlagsAdd('1:*', ['\\Flagged'], { uid: true }), (err: any) => {
                assert.equal(err.code, 'PartialOperation');
                assert.equal(err.command, 'STORE');
                // the first page: the lowest UIDs with PARTIAL, the highest from a server that stops at its limit
                assert.equal(err.details.completed.length, 1);
                assert.ok(['1:5', '8:12'].includes(err.details.completed[0]));
                return true;
            });
            assert.equal((await client.search({ flagged: true }, { uid: true })).length, LIMIT);
            await client.logout();
        });

        it('reports a refused first command as a plain failure', async t => {
            const kit = await start(t, flavor, {
                script: [{ on: 'command', command: 'UID STORE', times: 1, send: '$TAG NO [UNAVAILABLE] Try again later\r\n' }]
            });
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            assert.equal(await client.messageFlagsAdd('1:*', ['\\Flagged'], { uid: true }), false);
            assert.deepEqual(await client.search({ flagged: true }, { uid: true }), []);
            // an empty list of return options is a plain search
            assert.deepEqual(await client.search({ flagged: true }, { uid: true, returnOptions: [] }), []);
            await client.logout();
        });

        it('fails a walk the server refuses to list', async t => {
            const kit = await start(t, flavor, { script: [{ on: 'command', command: 'UID SEARCH', send: '$TAG NO [UNAVAILABLE] Try again later\r\n' }] });
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            const refused = (err: any) => err.code === 'MessageLimitExceeded' && err.command === 'SEARCH';
            await assert.rejects(client.search({}, { uid: true }), refused);
            await assert.rejects(client.messageFlagsAdd('1:*', ['\\Flagged'], { uid: true }), refused);
            // a search within the limit is one command, refused like any other search
            assert.equal(await client.search({ seen: true, uid: '1:3' }, { uid: true }), false);
            await client.logout();
        });

        it('reports a search the server refuses inside a page', async t => {
            const kit = await start(t, flavor, {
                script: [{ on: 'command', command: 'UID SEARCH', match: /SEEN/, send: '$TAG NO [UNAVAILABLE] Try again later\r\n' }]
            });
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            assert.equal(await client.search({ seen: true }, { uid: true }), false);
            assert.deepEqual(await client.search({}, { uid: true }), ALL_UIDS);
            await client.logout();
        });

        it('appends without a sequence number', async t => {
            const kit = await start(t, flavor);
            const client = await kit.connect({ uidOnly: true });
            await client.mailboxOpen('INBOX');
            const appended = await client.append('INBOX', rfc822('appended'), ['\\Seen']);
            assert.equal(appended.uid, COUNT + 1);
            assert.equal(appended.seq, undefined);
            const message = await client.fetchOne(String(appended.uid), { envelope: true, flags: true }, { uid: true });
            assert.equal(message.envelope.subject, 'appended');
            await client.logout();
        });
    });
}

describe('imapkit UIDONLY: servers without it', () => {
    it('rejects connect() when the server does not offer UIDONLY', async t => {
        const kit = await startImapKit(t, { server: { plugins: ['ENABLE', 'UIDPLUS'] } });
        await assert.rejects(kit.connect({ uidOnly: true }), (err: any) => err.code === 'UidOnlyNotSupported');
    });

    it('rejects connect() when ENABLE UIDONLY is refused', async t => {
        const kit = await startImapKit(t, {
            server: { plugins: ['ENABLE', 'UIDONLY'], script: [{ on: 'command', command: 'ENABLE', send: '$TAG NO Not today\r\n' }] }
        });
        await assert.rejects(kit.connect({ uidOnly: true }), (err: any) => err.code === 'UidOnlyNotSupported');
    });

    it("takes the mode where the server offers it with uidOnly: 'auto'", async t => {
        const kit = await start(t, 'Yahoo');
        const client = await kit.connect({ uidOnly: 'auto' });
        assert.equal(client.uidOnly, true);
        assert.ok(client.enabled.has('UIDONLY'));
        await client.mailboxOpen('INBOX');
        // a UIDONLY session like any other: paged, and sequence numbers are refused
        assert.deepEqual(await client.search({}, { uid: true }), ALL_UIDS);
        await assert.rejects(client.search({ seen: true }), (err: any) => err.code === 'UidRequired');
        await client.logout();
    });

    it("stays a regular session with uidOnly: 'auto' when the server does not offer the mode", async t => {
        const kit = await startImapKit(t, { server: { plugins: ['ENABLE', 'UIDPLUS'], storage: storage() } });
        const client = await kit.connect({ uidOnly: 'auto' });
        assert.equal(client.uidOnly, false);
        assert.ok(!kit.sent(/ENABLE .*UIDONLY/));
        await client.mailboxOpen('INBOX');
        // sequence numbers work as ever
        assert.equal((await client.fetchAll('1:3', { uid: true })).length, 3);
        assert.equal((await client.search({ seen: true })).length, 4);
        await client.logout();
    });

    it("stays a regular session with uidOnly: 'auto' when ENABLE UIDONLY is refused", async t => {
        const kit = await startImapKit(t, {
            server: { plugins: ['ENABLE', 'UIDONLY'], storage: storage(), script: [{ on: 'command', command: 'ENABLE', send: '$TAG NO Not today\r\n' }] }
        });
        const client = await kit.connect({ uidOnly: 'auto' });
        assert.equal(client.uidOnly, false);
        await client.mailboxOpen('INBOX');
        assert.equal((await client.fetchAll('1:3', { uid: true })).length, 3);
        await client.logout();
    });

    it('sends whole commands on a UIDONLY session without a message limit', async t => {
        const kit = await startImapKit(t, { server: { plugins: ['ENABLE', 'UIDONLY', 'UIDPLUS', 'MOVE'], storage: storage() } });
        const client = await kit.connect({ uidOnly: true });
        assert.equal(client.messageLimit, false);
        await client.mailboxOpen('INBOX');
        assert.equal((await client.fetchAll('1:*', { flags: true }, { uid: true })).length, COUNT);
        assert.ok(!kit.sent('PARTIAL'));
        assert.equal(await client.messageFlagsAdd('1:*', ['\\Flagged'], { uid: true }), true);
        assert.deepEqual(await client.search({ flagged: true }, { uid: true }), ALL_UIDS);
        // a refused search and a refused delete are plain failures
        kit.script.add({ on: 'command', command: 'UID SEARCH', times: 1, send: '$TAG NO [UNAVAILABLE] Try again later\r\n' });
        assert.equal(await client.search({ flagged: true }, { uid: true }), false);
        kit.script.add({ on: 'command', command: 'UID STORE', times: 1, send: '$TAG NO [UNAVAILABLE] Try again later\r\n' });
        assert.equal(await client.messageDelete('1:3', { uid: true }), false);
        await client.logout();
    });
});

describe('imapkit UIDONLY: answers a walk has to cope with', () => {
    const rfc = (t: any, script: any[]) => start(t, 'RFC 9586', { script });

    it('gives a command the server refuses over its limit the code MessageLimitExceeded', async t => {
        const kit = await rfc(t, [{ on: 'command', command: 'UID FETCH', send: '$TAG NO [LIMIT] UID FETCH has partial results.\r\n' }]);
        const client = await kit.connect({ uidOnly: true });
        await client.mailboxOpen('INBOX');
        await assert.rejects(client.fetchAll('1:3', { flags: true }, { uid: true }), (err: any) => {
            assert.equal(err.code, 'MessageLimitExceeded');
            assert.equal(err.serverResponseCode, 'LIMIT');
            return true;
        });
        await client.logout();
    });

    it('reads a page answer without a PARTIAL item as an empty page', async t => {
        const kit = await rfc(t, [{ on: 'command', command: 'UID SEARCH', times: 1, send: '* ESEARCH (TAG "$TAG") UID\r\n$TAG OK done\r\n' }]);
        const client = await kit.connect({ uidOnly: true });
        await client.mailboxOpen('INBOX');
        assert.deepEqual(await client.search({}, { uid: true }), []);
        await client.logout();
    });

    it('sends a search that is not a query object as one command', async t => {
        const kit = await rfc(t, []);
        const client = await kit.connect({ uidOnly: true });
        await client.mailboxOpen('INBOX');
        // every message, and the server stops at its limit: the highest UIDs
        assert.deepEqual(await client.search(null, { uid: true }), [8, 9, 10, 11, 12]);
        assert.deepEqual(await client.search(true, { uid: true }), [8, 9, 10, 11, 12]);
        await client.logout();
    });
});

describe('imapkit message limit without UIDONLY', () => {
    it('reports a command the server applied to a part of the messages', async t => {
        const kit = await startImapKit(t, { server: { plugins: ['ENABLE', 'MESSAGELIMIT', 'UIDPLUS'], storage: storage(), messageLimit: LIMIT } });
        const client = await kit.connect();
        assert.equal(client.uidOnly, false);
        assert.equal(client.messageLimit, LIMIT);
        await client.mailboxOpen('INBOX');
        const events: any[] = [];
        client.on('messageLimit', (event: any) => events.push(event));
        // RFC 9738: the messages with the highest UIDs, and where the server stopped
        const list = await client.fetchAll('1:*', { uid: true }, { uid: true });
        assert.deepEqual(
            list.map((message: any) => message.uid).sort((a: number, b: number) => a - b),
            [8, 9, 10, 11, 12]
        );
        assert.deepEqual(events, [{ command: 'UID FETCH', limit: LIMIT, path: 'INBOX', uid: 8 }]);
        // the rest is the caller's to ask for
        const rest = await client.fetchAll('1:7', { uid: true }, { uid: true });
        assert.equal(rest.length, LIMIT);
        assert.equal(events[1].uid, 3);
        await client.logout();
    });
});

describe('imapkit Yahoo', () => {
    const yahoo = (t: any, extra: Record<string, any> = {}, allowBad = false) => start(t, 'Yahoo', extra, allowBad);

    it('a refused APPEND does not put the message on the wire', async t => {
        const kit = await yahoo(t, {}, true);
        const leaked: any[] = [];
        kit.onServer('quirk', (event: any) => leaked.push(event));
        const client = await kit.connect();
        // the lines of the message would run as commands if the server got to read them
        const message = 'From: a@example.com\r\nSubject: test\r\n\r\nzz1 NOOP\r\nzz2 DELETE Archive\r\n';
        await assert.rejects(client.append('Archive', message, ['$Custom']), (err: any) => {
            assert.equal(err.code, 'AppendFlagsRejected');
            assert.equal(err.serverResponseCode, 'CLIENTBUG');
            assert.deepEqual(err.details.keywords, ['$Custom']);
            return true;
        });
        await client.noop();
        assert.deepEqual(leaked, []);
        assert.ok(!kit.received(/^zz\d /));
        assert.ok((await client.list()).some((entry: any) => entry.path === 'Archive'));
        // without the keyword the same message is stored
        const appended = await client.append('Archive', message, ['$Forwarded', '\\Seen']);
        assert.equal(appended.uid, 1);
        await client.logout();
    });

    it('works as before without the uidOnly option: the limit is not applied', async t => {
        const kit = await yahoo(t);
        const client = await kit.connect();
        assert.equal(client.uidOnly, false);
        await client.mailboxOpen('INBOX');
        const list = await client.fetchAll('1:*', { flags: true }, { uid: true });
        assert.equal(list.length, COUNT);
        assert.ok(list.every((message: any) => message.seq >= 1 && message.seq <= COUNT));
        assert.deepEqual(await client.search({ all: true }, { uid: true }), ALL_UIDS);
        assert.equal((await client.search({ seen: true })).length, 4);
        await client.logout();
    });

    it('returns a search page from a server with PARTIAL and no ESEARCH', async t => {
        const kit = await yahoo(t);
        const client = await kit.connect();
        assert.ok(!client.capabilities.has('ESEARCH'));
        await client.mailboxOpen('INBOX');
        assert.deepEqual(await client.search({ uid: '1:*' }, { uid: true, returnOptions: [{ partial: '-1:-3' }] }), {
            partial: { range: '-1:-3', messages: '10:12' }
        });
        assert.ok(kit.received(/^\* SEARCH 10 11 12/));
        await client.logout();
    });

    it('hears of a deleted message on a UIDONLY session as an expunge with its UID', async t => {
        const kit = await yahoo(t);
        const client = await kit.connect({ uidOnly: true });
        await client.mailboxOpen('INBOX');
        const vanished: any[] = [];
        client.on('expunge', (event: any) => vanished.push(event));
        // \Deleted expunges at once on Yahoo
        assert.equal(await client.messageFlagsAdd('3', ['\\Deleted'], { uid: true }), true);
        assert.deepEqual(vanished, [{ path: 'INBOX', uid: 3, vanished: true, earlier: false }]);
        assert.deepEqual(await client.search({ uid: '1:5' }, { uid: true }), [1, 2, 4, 5]);
        await client.logout();
    });
});
