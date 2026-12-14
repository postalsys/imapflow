// Server sessions that pin how ImapFlow copes with the quirks of specific servers. Each one is
// written in the transcript format of transcript-server.ts, reconstructed from the server
// behavior the linked code comments and issues describe, and replayed against a real client
// through the public API. The C: lines pin the commands the client sends, so a change that
// makes the client send something these servers reject shows up here.
//
// A new quirk gets a transcript here, with the server it was seen on and where the handling
// lives.

import assert from 'node:assert/strict';
import type { ImapFlow } from '../../src/imap-flow.js';

export interface QuirkTranscript {
    name: string;
    /** Where the quirk was reported or where the client handles it */
    origin: string;
    /** ImapFlow options on top of the defaults the replay test uses */
    options?: Record<string, unknown> | undefined;
    transcript: string;
    /** Drives the client after connect() and checks what it returned */
    run(client: ImapFlow): Promise<void>;
}

export const transcripts: QuirkTranscript[] = [
    {
        name: 'Microsoft 365 advertises LOGINDISABLED before authentication and takes XOAUTH2',
        origin: 'issue #392, imapflow 1.0.184',
        options: { auth: { user: 'user@example.com', accessToken: 'token' } },
        transcript: `
            S: * OK The Microsoft Exchange IMAP4 service is ready. [TQBOADIAUABSADAAMQBDAEEAMAAwADAANwA=]
            C: CAPABILITY
            S: * CAPABILITY IMAP4 IMAP4rev1 AUTH=XOAUTH2 LOGINDISABLED SASL-IR UIDPLUS ID UNSELECT CHILDREN IDLE NAMESPACE LITERAL+
            S: TAG OK CAPABILITY completed.
            C: ID (
            S: * ID ("name" "Microsoft.Exchange.Imap4.Imap4Server" "version" "15.20")
            S: TAG OK ID completed.
            C: AUTHENTICATE XOAUTH2 dXNlcj11c2VyQGV4YW1wbGUuY29tAWF1dGg9QmVhcmVyIHRva2VuAQE=
            S: TAG OK AUTHENTICATE completed.
            C: CAPABILITY
            S: * CAPABILITY IMAP4 IMAP4rev1 AUTH=XOAUTH2 SASL-IR UIDPLUS MOVE ID UNSELECT CLIENTACCESSRULES CLIENTNETWORKPRESENCELOCATION BACKENDAUTHENTICATE CHILDREN IDLE NAMESPACE LITERAL+
            S: TAG OK CAPABILITY completed.
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: TAG OK NAMESPACE completed.
        `,
        async run(client) {
            assert.ok(client.authenticated);
            assert.equal(client.capabilities.has('LOGINDISABLED'), false, 'the post-auth capability list replaced the pre-auth one');
        }
    },
    {
        name: 'NIL personal namespaces (RFC 2342 example 5.2, e.g. an anonymous login) do not stall the session',
        origin: 'src/commands/namespace.ts, response released before the parsed data is applied',
        transcript: `
            S: * OK [CAPABILITY IMAP4rev1 ID IDLE NAMESPACE AUTH=PLAIN] ready
            C: ID (
            S: * ID ("name" "example" "vendor" "example")
            S: TAG OK ID completed
            C: AUTHENTICATE PLAIN
            S: TAG OK [CAPABILITY IMAP4rev1 ID IDLE NAMESPACE] Logged in
            C: NAMESPACE
            S: * NAMESPACE NIL NIL (("Public/" "/"))
            S: TAG OK Namespace completed
            C: NOOP
            S: TAG OK NOOP completed
        `,
        async run(client) {
            assert.deepEqual(client.namespace, { prefix: '', delimiter: '.' });
            // used to throw after NAMESPACE completed without releasing its response, which
            // parked the reader loop: this NOOP then waited for the socket timeout
            assert.equal(await client.noop(), undefined);
        }
    },
    {
        name: 'home.pl writes two LIST flags without the space between them',
        origin: 'src/handler/token-parser.ts, flag split in STATE_ATOM',
        transcript: `
            S: * OK [CAPABILITY IMAP4rev1 LITERAL+ SASL-IR LOGIN-REFERRALS ID ENABLE IDLE AUTH=PLAIN] home.pl IMAP ready
            C: ID (
            S: * ID ("name" "home.pl" "vendor" "home.pl S.A.")
            S: TAG OK ID completed
            C: AUTHENTICATE PLAIN
            S: TAG OK [CAPABILITY IMAP4rev1 LITERAL+ SASL-IR LOGIN-REFERRALS ID ENABLE IDLE SORT THREAD=REFERENCES MULTIAPPEND UNSELECT CHILDREN NAMESPACE UIDPLUS LIST-EXTENDED SPECIAL-USE MOVE] Logged in
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: TAG OK Namespace completed
            C: LIST "" "*"
            S: * LIST (\\HasNoChildren) "/" INBOX
            S: * LIST (\\Sent\\HasNoChildren) "/" Sent
            S: * LIST (\\HasNoChildren\\Trash) "/" Trash
            S: TAG OK List completed
            C: LSUB "" "*"
            S: * LSUB () "/" INBOX
            S: * LSUB () "/" Sent
            S: TAG OK Lsub completed
        `,
        async run(client) {
            const listing = await client.list();
            const byPath = new Map(listing.map(entry => [entry.path, entry]));
            assert.equal(byPath.get('Sent')?.specialUse, '\\Sent');
            assert.equal(byPath.get('Trash')?.specialUse, '\\Trash');
            assert.ok(byPath.get('Sent')?.flags.has('\\HasNoChildren'));
            assert.equal(listing.length, 3);
        }
    },
    {
        name: 'Yahoo answers a small body section with a quoted string instead of a literal',
        origin: 'src/tools.ts, getBuffer() in parseFetchResponse()',
        transcript: `
            S: * OK [CAPABILITY IMAP4rev1 ID MOVE NAMESPACE XYMHIGHESTMODSEQ UIDPLUS LITERAL+ CHILDREN X-MSG-EXT UNSELECT OBJECTID] IMAP4rev1 Hello
            # an ID answer with fewer than two fields before login is asked again after it
            C: ID (
            S: * ID NIL
            S: TAG OK ID completed
            C: LOGIN
            S: TAG OK LOGIN completed
            C: CAPABILITY
            S: * CAPABILITY IMAP4rev1 ID MOVE NAMESPACE XYMHIGHESTMODSEQ UIDPLUS LITERAL+ CHILDREN X-MSG-EXT UNSELECT OBJECTID
            S: TAG OK CAPABILITY completed
            C: ID (
            S: * ID ("name" "Yahoo" "vendor" "Yahoo Inc")
            S: TAG OK ID completed
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: TAG OK NAMESPACE completed
            C: LIST "" "INBOX"
            S: * LIST (\\HasNoChildren) "/" INBOX
            S: TAG OK LIST completed
            C: LSUB "" "INBOX"
            S: * LSUB () "/" INBOX
            S: TAG OK LSUB completed
            C: SELECT INBOX
            S: * 1 EXISTS
            S: * 0 RECENT
            S: * OK [UIDVALIDITY 1600000000] UIDs valid
            S: * OK [UIDNEXT 8] Predicted next UID
            S: * FLAGS (\\Answered \\Deleted \\Draft \\Flagged \\Seen $Forwarded $Junk $NotJunk)
            S: * OK [PERMANENTFLAGS (\\Answered \\Deleted \\Draft \\Flagged \\Seen $Forwarded $Junk $NotJunk)] Permanent flags
            S: TAG OK [READ-WRITE] SELECT completed; now in selected state
            C: UID FETCH 7 (EMAILID UID BODY.PEEK[1] BODY.PEEK[2])
            S: * 1 FETCH (EMAILID (M6d99ac3275bb4e) UID 7 BODY[1] "Hello \\"world\\" \\\\o/" BODY[2] {8}
            S: <b>x</b>)
            S: TAG OK UID FETCH completed
        `,
        async run(client) {
            await client.mailboxOpen('INBOX');
            const message = await client.fetchOne('7', { bodyParts: ['1', '2'] }, { uid: true });
            assert.ok(message);
            assert.equal(message.bodyParts?.get('1')?.toString(), 'Hello "world" \\o/');
            assert.equal(message.bodyParts?.get('2')?.toString(), '<b>x</b>');
            assert.equal(message.emailId, 'M6d99ac3275bb4e');
        }
    },
    {
        name: 'a failed SELECT of a name with LIST wildcards is not confirmed by the other mailboxes the pattern matches',
        origin: 'src/imap-flow.ts, mailboxOpen() mailboxMissing check',
        transcript: `
            S: * OK [CAPABILITY IMAP4rev1 NAMESPACE] ready
            C: LOGIN
            S: TAG OK LOGIN completed
            C: CAPABILITY
            S: * CAPABILITY IMAP4rev1 NAMESPACE
            S: TAG OK CAPABILITY completed
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: TAG OK NAMESPACE completed
            C: LIST "" "Work%"
            S: * LIST (\\HasNoChildren) "/" Work
            S: * LIST (\\HasNoChildren) "/" Workshop
            S: TAG OK LIST completed
            C: LSUB "" "Work%"
            S: TAG OK LSUB completed
            C: SELECT "Work%"
            S: TAG NO Mailbox does not exist
            # the pattern matches Work% and everything else that starts with Work, but not Work% itself
            C: LIST "" "Work%"
            S: * LIST (\\HasNoChildren) "/" Work
            S: * LIST (\\HasNoChildren) "/" Workshop
            S: TAG OK LIST completed
            C: LIST "" "Projects/*"
            S: * LIST (\\HasNoChildren) "/" Projects/Alpha
            S: * LIST (\\HasNoChildren) "/" Projects/Beta/Old
            S: TAG OK LIST completed
            C: LSUB "" "Projects/*"
            S: TAG OK LSUB completed
            C: SELECT "Projects/*"
            S: TAG NO Mailbox does not exist
            C: LIST "" "Projects/*"
            S: * LIST (\\HasNoChildren) "/" Projects/Alpha
            S: * LIST (\\HasNoChildren) "/" Projects/Beta/Old
            S: TAG OK LIST completed
            C: LIST "" "Done%"
            S: * LIST (\\HasNoChildren) "/" Done2024
            S: * LIST (\\HasNoChildren) "/" "Done%"
            S: TAG OK LIST completed
            C: LSUB "" "Done%"
            S: TAG OK LSUB completed
            C: SELECT "Done%"
            S: TAG NO [NOPERM] Access denied
            # a literal match among the wildcard matches does exist
            C: LIST "" "Done%"
            S: * LIST (\\HasNoChildren) "/" Done2024
            S: * LIST (\\HasNoChildren) "/" "Done%"
            S: TAG OK LIST completed
        `,
        async run(client) {
            await assert.rejects(client.mailboxOpen('Work%'), (err: any) => err.responseStatus === 'NO' && err.mailboxMissing === true);
            await assert.rejects(client.mailboxOpen('Projects/*'), (err: any) => err.responseStatus === 'NO' && err.mailboxMissing === true);
            await assert.rejects(client.mailboxOpen('Done%'), (err: any) => err.responseStatus === 'NO' && !err.mailboxMissing);
        }
    },
    {
        name: 'a mailbox LIST reports as \\NonExistent (RFC 5258) counts as missing after a failed SELECT',
        origin: 'src/imap-flow.ts, mailboxOpen() mailboxMissing check',
        transcript: `
            S: * OK [CAPABILITY IMAP4rev1 NAMESPACE] ready
            C: LOGIN
            S: TAG OK LOGIN completed
            C: CAPABILITY
            S: * CAPABILITY IMAP4rev1 NAMESPACE
            S: TAG OK CAPABILITY completed
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: TAG OK NAMESPACE completed
            C: LIST "" "Ghost"
            S: * LIST (\\NonExistent \\HasChildren) "/" Ghost
            S: TAG OK LIST completed
            C: LSUB "" "Ghost"
            S: TAG OK LSUB completed
            C: SELECT Ghost
            S: TAG NO Mailbox does not exist
            # a phantom folder, e.g. a subscribed or a parent-only name the server still lists
            C: LIST "" "Ghost"
            S: * LIST (\\NonExistent \\HasChildren) "/" Ghost
            S: TAG OK LIST completed
            C: LIST "" "INBOX"
            S: * LIST (\\HasNoChildren) "/" inbox
            S: TAG OK LIST completed
            C: LSUB "" "INBOX"
            S: TAG OK LSUB completed
            C: SELECT INBOX
            S: TAG NO [UNAVAILABLE] Try again later
            # INBOX is matched case-insensitively
            C: LIST "" "INBOX"
            S: * LIST (\\HasNoChildren) "/" inbox
            S: TAG OK LIST completed
        `,
        async run(client) {
            await assert.rejects(client.mailboxOpen('Ghost'), (err: any) => err.responseStatus === 'NO' && err.mailboxMissing === true);
            await assert.rejects(client.mailboxOpen('inbox'), (err: any) => err.responseStatus === 'NO' && !err.mailboxMissing);
        }
    },
    {
        name: 'COPYUID arrives in an untagged OK before the tagged MOVE completion',
        origin: 'src/commands/move.ts',
        transcript: `
            S: * OK [CAPABILITY IMAP4rev1 UIDPLUS MOVE NAMESPACE] ready
            C: LOGIN
            S: TAG OK LOGIN completed
            C: CAPABILITY
            S: * CAPABILITY IMAP4rev1 UIDPLUS MOVE NAMESPACE
            S: TAG OK CAPABILITY completed
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: TAG OK NAMESPACE completed
            C: LIST "" "INBOX"
            S: * LIST (\\HasNoChildren) "/" INBOX
            S: TAG OK LIST completed
            C: LSUB "" "INBOX"
            S: * LSUB () "/" INBOX
            S: TAG OK LSUB completed
            C: SELECT INBOX
            S: * 3 EXISTS
            S: * OK [UIDVALIDITY 5] UIDs valid
            S: * OK [UIDNEXT 40] Predicted next UID
            S: TAG OK [READ-WRITE] SELECT completed
            C: UID MOVE 31:32 Archive
            S: * OK [COPYUID 77 31:32 900:901] Moved
            S: * 2 EXPUNGE
            S: * 2 EXPUNGE
            S: TAG OK MOVE completed
        `,
        async run(client) {
            await client.mailboxOpen('INBOX');
            const result = await client.messageMove('31:32', 'Archive', { uid: true });
            assert.ok(result);
            assert.equal(result.destination, 'Archive');
            assert.equal(result.uidValidity, 77n);
            assert.deepEqual(
                [...result.uidMap!],
                [
                    [31, 900],
                    [32, 901]
                ]
            );
            assert.equal(client.mailbox && client.mailbox.exists, 1);
        }
    },
    {
        name: 'mailbox paths prefixed with the hierarchy delimiter',
        origin: 'src/commands/list.ts, leading delimiter strip',
        transcript: `
            S: * OK [CAPABILITY IMAP4rev1 NAMESPACE] ready
            C: LOGIN
            S: TAG OK LOGIN completed
            C: CAPABILITY
            S: * CAPABILITY IMAP4rev1 NAMESPACE
            S: TAG OK CAPABILITY completed
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: TAG OK NAMESPACE completed
            C: LIST "" "*"
            S: * LIST (\\HasChildren) "/" "/Projects"
            S: * LIST (\\HasNoChildren) "/" "/Projects/2026"
            S: * LIST (\\HasNoChildren) "/" INBOX
            S: TAG OK LIST completed
            C: LSUB "" "*"
            S: * LSUB () "/" "/Projects/2026"
            S: TAG OK LSUB completed
        `,
        async run(client) {
            const listing = await client.list();
            const paths = listing.map(entry => entry.path).sort();
            assert.deepEqual(paths, ['INBOX', 'Projects', 'Projects/2026']);
            const child = listing.find(entry => entry.path === 'Projects/2026');
            assert.equal(child?.parentPath, 'Projects');
            assert.equal(child?.subscribed, true);
        }
    },
    {
        name: 'responses padded with leading NUL bytes',
        origin: 'src/handler/imap-parser.ts, NUL padding workaround',
        transcript: `
            S: * OK [CAPABILITY IMAP4rev1 NAMESPACE] ready
            C: LOGIN
            S: \0\0TAG OK LOGIN completed
            C: CAPABILITY
            S: \0* CAPABILITY IMAP4rev1 NAMESPACE
            S: TAG OK CAPABILITY completed
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: \0\0\0TAG OK NAMESPACE completed
            C: STATUS INBOX (MESSAGES UIDNEXT)
            S: \0* STATUS INBOX (MESSAGES 12 UIDNEXT 99)
            S: TAG OK STATUS completed
        `,
        async run(client) {
            const status = await client.status('INBOX', { messages: true, uidNext: true });
            assert.ok(status);
            assert.equal(status.messages, 12);
            assert.equal(status.uidNext, 99);
        }
    },
    {
        name: 'Dovecot sends digit-led mailbox names and keywords unquoted',
        origin: 'Dovecot 2.4.4, src/handler/token-parser.ts digit-led atom fallback',
        transcript: `
            S: * OK [CAPABILITY IMAP4rev1 LITERAL+ SASL-IR LOGIN-REFERRALS ID ENABLE IDLE AUTH=PLAIN] Dovecot ready.
            C: ID (
            S: * ID ("name" "Dovecot" "version" "2.4.4")
            S: TAG OK ID completed.
            C: AUTHENTICATE PLAIN
            S: TAG OK [CAPABILITY IMAP4rev1 SASL-IR LOGIN-REFERRALS ID ENABLE IDLE NAMESPACE UIDPLUS CHILDREN UNSELECT MOVE] Logged in
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: TAG OK Namespace completed.
            C: LIST "" "*"
            S: * LIST (\\HasNoChildren) "/" 1,a
            S: * LIST (\\HasNoChildren) "/" 2024:Q1
            S: * LIST (\\HasNoChildren) "/" 10:
            S: * LIST (\\HasNoChildren) "/" 12:30:00
            S: * LIST (\\HasNoChildren) "/" INBOX
            S: TAG OK List completed.
            C: LSUB "" "*"
            S: * LSUB () "/" 2024:Q1
            S: * LSUB () "/" INBOX
            S: TAG OK Lsub completed.
            C: STATUS 2024:Q1 (MESSAGES UNSEEN)
            S: * STATUS 2024:Q1 (MESSAGES 4 UNSEEN 1)
            S: TAG OK Status completed.
            C: SELECT INBOX
            S: * FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft 1:x 2024:taxes)
            S: * OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft 1:x 2024:taxes \\*)] Flags permitted.
            S: * 2 EXISTS
            S: * OK [UIDVALIDITY 1791276000] UIDs valid
            S: * OK [UIDNEXT 3] Predicted next UID
            S: TAG OK [READ-WRITE] Select completed.
            C: FETCH 1:* (FLAGS UID)
            S: * 1 FETCH (UID 1 FLAGS (\\Seen 1:x))
            S: * 2 FETCH (UID 2 FLAGS (2024:taxes))
            S: TAG OK Fetch completed.
        `,
        async run(client) {
            const paths = (await client.list()).map(entry => entry.path).sort();
            assert.deepEqual(paths, ['1,a', '10:', '12:30:00', '2024:Q1', 'INBOX']);

            const status = await client.status('2024:Q1', { messages: true, unseen: true });
            assert.ok(status);
            assert.equal(status.messages, 4);
            assert.equal(status.unseen, 1);

            await client.mailboxOpen('INBOX');
            assert.ok(client.mailbox && client.mailbox.flags.has('2024:taxes'));
            assert.ok(client.mailbox && client.mailbox.permanentFlags?.has('1:x'));

            const messages = await client.fetchAll('1:*', { flags: true });
            assert.deepEqual(
                messages.map(message => [message.uid, [...(message.flags || [])]]),
                [
                    [1, ['\\Seen', '1:x']],
                    [2, ['2024:taxes']]
                ]
            );
        }
    },
    {
        name: 'Apache James answers only the first of the MIME header and content sections of one part',
        origin: 'Twake Mail (Apache James 3.9) report, refetchDroppedSections() in src/download.ts',
        transcript: `
            S: * OK [CAPABILITY SPECIAL-USE QRESYNC PARTIAL UNSELECT ACL ENABLE CHILDREN UIDPLUS IDLE LITERAL+ MOVE LIST-EXTENDED IMAP4REV1 ESEARCH LIST-MYRIGHTS METADATA NAMESPACE LIST-STATUS SEARCHRES SAVEDATE QUOTA WITHIN SASL-IR AUTH=PLAIN OBJECTID STATUS=SIZE I18NLEVEL=1 QUOTA=RES-STORAGE APPENDLIMIT ID QUOTA=RES-MESSAGE] JAMES IMAP4rev1 Server is ready.
            C: ID (
            S: * ID NIL
            S: TAG OK ID completed.
            C: AUTHENTICATE PLAIN
            S: TAG OK AUTHENTICATE completed.
            C: CAPABILITY
            S: * CAPABILITY SPECIAL-USE QRESYNC PARTIAL UNSELECT ACL ENABLE CHILDREN UIDPLUS IDLE LITERAL+ MOVE LIST-EXTENDED IMAP4REV1 ESEARCH LIST-MYRIGHTS METADATA NAMESPACE LIST-STATUS SEARCHRES SAVEDATE QUOTA WITHIN SASL-IR AUTH=PLAIN OBJECTID STATUS=SIZE I18NLEVEL=1 QUOTA=RES-STORAGE APPENDLIMIT ID QUOTA=RES-MESSAGE
            S: TAG OK CAPABILITY completed.
            C: ID (
            S: * ID NIL
            S: TAG OK ID completed.
            C: NAMESPACE
            S: * NAMESPACE (("" ".")) (("#user." ".")) NIL
            S: TAG OK NAMESPACE completed.
            C: LIST "" "INBOX"
            S: * LIST (\\HasNoChildren \\Subscribed) "." "INBOX"
            S: TAG OK LIST completed.
            C: SELECT INBOX
            S: * OK [MAILBOXID (1)] Ok
            S: * FLAGS (\\Answered \\Deleted \\Draft \\Flagged \\Seen)
            S: * 1 EXISTS
            S: * 0 RECENT
            S: * OK [UIDVALIDITY 3384120651] UIDs valid
            S: * OK [PERMANENTFLAGS (\\Answered \\Deleted \\Draft \\Flagged \\Seen \\*)] Limited
            S: * OK [UIDNEXT 8] Predicted next UID
            S: TAG OK [READ-WRITE] SELECT completed.
            # the content section asked next to its MIME headers comes back as an empty literal
            C: UID FETCH 7 (UID RFC822.SIZE EMAILID BODY.PEEK[2.MIME] BODY.PEEK[2]<0.65536>)
            S: * 1 FETCH (RFC822.SIZE 4421 UID 7 BODY[2.MIME] {77}
            S: Content-Type: application/octet-stream
            S: Content-Transfer-Encoding: base64
            S:
            S:  BODY[2]<0> {0}
            S:  EMAILID (1))
            S: TAG OK FETCH completed.
            C: UID FETCH 7 (UID EMAILID BODY.PEEK[2]<0.65536>)
            S: * 1 FETCH (UID 7 BODY[2]<0> {8}
            S: aGVsbG8= EMAILID (1))
            S: TAG OK FETCH completed.
            # downloadMany() asks every MIME header and content in one command, James keeps the headers
            C: UID FETCH 7 (EMAILID UID BODY.PEEK[1.MIME] BODY.PEEK[1] BODY.PEEK[2.MIME] BODY.PEEK[2])
            S: * 1 FETCH (UID 7 BODY[1.MIME] {28}
            S: Content-Type: text/plain
            S:
            S:  BODY[1] {0}
            S:  BODY[2.MIME] {77}
            S: Content-Type: application/octet-stream
            S: Content-Transfer-Encoding: base64
            S:
            S:  BODY[2] {0}
            S:  EMAILID (1))
            S: TAG OK FETCH completed.
            C: UID FETCH 7 (UID EMAILID BODY.PEEK[1] BODY.PEEK[2])
            S: * 1 FETCH (UID 7 BODY[1] {4}
            S: text BODY[2] {8}
            S: aGVsbG8= EMAILID (1))
            S: TAG OK FETCH completed.
        `,
        async run(client) {
            await client.mailboxOpen('INBOX');

            const download = await client.download('7', '2', { uid: true });
            assert.ok(download.content);
            assert.equal(download.meta.encoding, 'base64');
            const chunks: Buffer[] = [];
            for await (const chunk of download.content) {
                chunks.push(chunk);
            }
            assert.equal(Buffer.concat(chunks).toString(), 'hello');

            const parts = await client.downloadMany('7', ['1', '2'], { uid: true });
            assert.equal(parts['1']?.content?.toString(), 'text');
            assert.equal(parts['2']?.content?.toString(), 'hello');
            assert.equal(parts['2']?.meta?.contentType, 'application/octet-stream');
        }
    },
    {
        name: 'Apache James delivers the data of one FETCH within the answer to the next one',
        origin: 'Apache James 3.9 live tests, fetchExpected() in src/download.ts',
        transcript: `
            S: * OK [CAPABILITY SPECIAL-USE QRESYNC PARTIAL UNSELECT ACL ENABLE CHILDREN UIDPLUS IDLE LITERAL+ MOVE LIST-EXTENDED IMAP4REV1 ESEARCH LIST-MYRIGHTS METADATA NAMESPACE LIST-STATUS SEARCHRES SAVEDATE QUOTA WITHIN SASL-IR AUTH=PLAIN OBJECTID STATUS=SIZE I18NLEVEL=1 QUOTA=RES-STORAGE APPENDLIMIT ID QUOTA=RES-MESSAGE] JAMES IMAP4rev1 Server is ready.
            C: ID (
            S: * ID NIL
            S: TAG OK ID completed.
            C: AUTHENTICATE PLAIN
            S: TAG OK AUTHENTICATE completed.
            C: CAPABILITY
            S: * CAPABILITY SPECIAL-USE QRESYNC PARTIAL UNSELECT ACL ENABLE CHILDREN UIDPLUS IDLE LITERAL+ MOVE LIST-EXTENDED IMAP4REV1 ESEARCH LIST-MYRIGHTS METADATA NAMESPACE LIST-STATUS SEARCHRES SAVEDATE QUOTA WITHIN SASL-IR AUTH=PLAIN OBJECTID STATUS=SIZE I18NLEVEL=1 QUOTA=RES-STORAGE APPENDLIMIT ID QUOTA=RES-MESSAGE
            S: TAG OK CAPABILITY completed.
            C: ID (
            S: * ID NIL
            S: TAG OK ID completed.
            C: NAMESPACE
            S: * NAMESPACE (("" ".")) (("#user." ".")) NIL
            S: TAG OK NAMESPACE completed.
            C: LIST "" "INBOX"
            S: * LIST (\\HasNoChildren \\Subscribed) "." "INBOX"
            S: TAG OK LIST completed.
            C: SELECT INBOX
            S: * OK [MAILBOXID (1)] Ok
            S: * FLAGS (\\Answered \\Deleted \\Draft \\Flagged \\Seen)
            S: * 1 EXISTS
            S: * 0 RECENT
            S: * OK [UIDVALIDITY 3384120651] UIDs valid
            S: * OK [PERMANENTFLAGS (\\Answered \\Deleted \\Draft \\Flagged \\Seen \\*)] Limited
            S: * OK [UIDNEXT 8] Predicted next UID
            S: TAG OK [READ-WRITE] SELECT completed.
            C: UID FETCH 7 (UID RFC822.SIZE BODY.PEEK[]<0.4> EMAILID)
            S: * 1 FETCH (RFC822.SIZE 10 UID 7 BODY[]<0> {4}
            S: ABCD EMAILID (1))
            S: TAG OK FETCH completed.
            C: UID FETCH 7 (BODY.PEEK[]<4.4> EMAILID UID)
            S: * 1 FETCH (UID 7 BODY[]<4> {4}
            S: EFGH EMAILID (1))
            S: TAG OK FETCH completed.
            # a late copy of the previous answer, its offset gives it away
            C: UID FETCH 7 (BODY.PEEK[]<8.4> EMAILID UID)
            S: * 1 FETCH (UID 7 BODY[]<4> {4}
            S: EFGH EMAILID (1))
            S: TAG OK FETCH completed.
            C: UID FETCH 7 (BODY.PEEK[]<8.4> EMAILID UID)
            S: * 1 FETCH (UID 7 BODY[]<8> {2}
            S: IJ EMAILID (1))
            S: TAG OK FETCH completed.
        `,
        async run(client) {
            await client.mailboxOpen('INBOX');
            const download = await client.download('7', undefined, { uid: true, chunkSize: 4 });
            assert.ok(download.content);
            const chunks: Buffer[] = [];
            for await (const chunk of download.content) {
                chunks.push(chunk);
            }
            assert.equal(Buffer.concat(chunks).toString(), 'ABCDEFGHIJ');
        }
    },
    {
        name: 'iCloud answers ENABLE CONDSTORE QRESYNC with a tagged OK and no ENABLED line',
        origin: 'issue #457, src/commands/enable.ts',
        options: { qresync: true },
        transcript: `
            S: * OK [CAPABILITY XAPPLEPUSHSERVICE IMAP4 IMAP4rev1 CONDSTORE ENABLE QRESYNC UIDPLUS ESEARCH IDLE AUTH=PLAIN] iCloud IMAP4 service ready
            C: AUTHENTICATE PLAIN
            S: TAG OK [CAPABILITY XAPPLEPUSHSERVICE IMAP4 IMAP4rev1 CONDSTORE ENABLE QRESYNC UIDPLUS ESEARCH IDLE] Logged in
            C: LIST "" ""
            S: * LIST (\\Noselect) "/" ""
            S: TAG OK LIST completed
            # no untagged ENABLED line, although both extensions are enabled
            C: ENABLE CONDSTORE QRESYNC
            S: TAG OK ENABLE completed
            C: LIST "" "INBOX"
            S: * LIST (\\HasNoChildren) "/" "INBOX"
            S: TAG OK LIST completed
            C: LSUB "" "INBOX"
            S: * LSUB () "/" "INBOX"
            S: TAG OK LSUB completed
            C: SELECT INBOX
            S: * FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)
            S: * 2 EXISTS
            S: * OK [UIDVALIDITY 1] UIDs valid
            S: * OK [UIDNEXT 3] Predicted next UID
            S: * OK [HIGHESTMODSEQ 100] Highest
            S: TAG OK [READ-WRITE] SELECT completed
            C: UID FETCH 1:* (UID MODSEQ) (CHANGEDSINCE 90 VANISHED)
            S: * 2 FETCH (UID 2 MODSEQ (95))
            S: TAG OK FETCH completed
        `,
        async run(client) {
            assert.ok(client.enabled.has('CONDSTORE'));
            assert.ok(client.enabled.has('QRESYNC'));
            await client.mailboxOpen('INBOX');
            const uids: number[] = [];
            for await (const message of client.fetch('1:*', { uid: true }, { uid: true, changedSince: 90n })) {
                uids.push(message.uid);
            }
            assert.deepEqual(uids, [2]);
        }
    },
    {
        name: 'Yahoo in UIDONLY mode: UIDFETCH rows, pages under the message limit, VANISHED',
        origin: 'imap.mail.yahoo.com, December 2026 (MESSAGELIMIT is 1000 there), fetchPages() and uidPages() in src/imap-flow.ts',
        options: { uidOnly: true },
        transcript: `
            S: * OK Welcome! IMAP Server up and ready to accept your request
            C: CAPABILITY
            S: * CAPABILITY IMAP4rev1 ID MOVE NAMESPACE XYMHIGHESTMODSEQ UIDPLUS LITERAL+ CHILDREN UNSELECT X-MSG-EXT OBJECTID IDLE ENABLE UIDONLY X-UIDONLY LIST-EXTENDED LIST-STATUS SPECIAL-USE PARTIAL APPENDLIMIT=41697280
            S: TAG OK CAPABILITY completed
            C: ID (
            S: * ID ("version" "1.1.27214" "name" "Y!IMAP" "vendor" "Yahoo! Inc." "support-url" "http://help.yahoo.com/")
            S: TAG OK ID completed
            C: LOGIN
            # the limit is only advertised once logged in
            S: TAG OK [CAPABILITY IMAP4rev1 ID MOVE NAMESPACE XYMHIGHESTMODSEQ UIDPLUS LITERAL+ CHILDREN UNSELECT X-MSG-EXT OBJECTID IDLE ENABLE UIDONLY X-UIDONLY LIST-EXTENDED LIST-STATUS SPECIAL-USE MESSAGELIMIT=3 PARTIAL APPENDLIMIT=41697280] LOGIN completed
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: TAG OK NAMESPACE completed
            C: ENABLE UIDONLY
            S: * ENABLED UIDONLY
            S: TAG OK ENABLE completed
            C: LIST "" "Sent" RETURN (
            S: * LIST (\\Sent \\HasNoChildren \\Subscribed) "/" "Sent"
            S: TAG OK LIST completed
            C: SELECT Sent
            S: * 5 EXISTS
            S: * 0 RECENT
            S: * OK [UIDVALIDITY 1343662074] UIDs valid
            S: * OK [UIDNEXT 113589] Predicted next UID
            S: * FLAGS (\\Answered \\Deleted \\Draft \\Flagged \\Seen $Forwarded $Junk $NotJunk)
            S: * OK [PERMANENTFLAGS (\\Answered \\Deleted \\Draft \\Flagged \\Seen $Forwarded $Junk $NotJunk)] Permanent flags
            S: * OK [HIGHESTMODSEQ 4054]
            S: * OK [MAILBOXID (2)] Ok
            S: TAG OK [READ-WRITE] SELECT completed; now in selected state
            # a page holds the lowest UIDs of the range, the response is numbered with the UID
            C: UID FETCH 1:* (FLAGS EMAILID UID) (PARTIAL 1:3)
            S: * 878 UIDFETCH (FLAGS (\\Answered \\Seen $NotJunk) UID 878 EMAILID (AGTsw0MABeUUV4Xl_AHJCCgzr6I))
            S: * 882 UIDFETCH (FLAGS (\\Seen $NotJunk) UID 882 EMAILID (AGTsw0MABS94V4XmhwFIIOQSxDE))
            S: * 40883 UIDFETCH (FLAGS (\\Seen) UID 40883 EMAILID (AGTsw0MABS94V4XmhwFIIOQSxDF))
            S: TAG OK UID FETCH completed
            C: UID FETCH 40884:* (FLAGS EMAILID UID) (PARTIAL 1:3)
            S: * 40884 UIDFETCH (FLAGS () UID 40884 EMAILID (AGTsw0MABS94V4XmhwFIIOQSxDG))
            S: * 110885 UIDFETCH (FLAGS (\\Seen) UID 110885 EMAILID (AGTsw0MABS94V4XmhwFIIOQSxDH))
            S: TAG OK UID FETCH completed
            # the page is cut from the range before other search keys apply, and a paged search with
            # ALL or a second UID key matches nothing, so the page is listed first and searched after
            C: UID SEARCH RETURN (PARTIAL 1:3) UID 1:*
            S: * SEARCH 878 882 40883
            S: TAG OK UID SEARCH completed
            C: UID SEARCH UNSEEN UID 878:40883
            S: * SEARCH
            S: TAG OK UID SEARCH completed
            C: UID SEARCH RETURN (PARTIAL 1:3) UID 40884:*
            S: * SEARCH 40884 110885
            S: TAG OK UID SEARCH completed
            C: UID SEARCH UNSEEN UID 40884:110885
            S: * SEARCH 40884
            S: TAG OK UID SEARCH completed
            # \\Deleted expunges at once, reported as VANISHED
            C: UID STORE 40884 +FLAGS (\\Deleted)
            S: * 40884 UIDFETCH (FLAGS (\\Deleted) UID 40884)
            S: * VANISHED 40884
            S: * 4 EXISTS
            S: TAG OK UID STORE completed
            C: UID EXPUNGE 40884
            S: TAG OK UID EXPUNGE completed
        `,
        async run(client) {
            assert.equal(client.uidOnly, true);
            assert.equal(client.messageLimit, 3);
            await client.mailboxOpen('Sent');
            const list = await client.fetchAll('1:*', { flags: true }, { uid: true });
            assert.deepEqual(
                list.map(message => [message.seq, message.uid]),
                [878, 882, 40883, 40884, 110885].map(uid => [uid, uid])
            );
            assert.deepEqual(await client.search({ seen: false }, { uid: true }), [40884]);
            const expunged: unknown[] = [];
            client.on('expunge', event => expunged.push(event));
            assert.equal(await client.messageDelete('40884', { uid: true }), true);
            assert.deepEqual(expunged, [{ path: 'Sent', uid: 40884, vanished: true, earlier: false }]);
            assert.equal(client.mailbox && client.mailbox.exists, 4);
        }
    },
    {
        name: 'Yahoo answers a PARTIAL search page with a plain SEARCH line, it has no ESEARCH',
        origin: 'imap.mail.yahoo.com, December 2026, src/commands/search.ts',
        transcript: `
            S: * OK [CAPABILITY IMAP4rev1 ID MOVE NAMESPACE UIDPLUS LITERAL+ UNSELECT OBJECTID ENABLE UIDONLY PARTIAL] Welcome! IMAP Server up and ready to accept your request
            C: ID (
            S: * ID ("version" "1.1.27214" "name" "Y!IMAP" "vendor" "Yahoo! Inc.")
            S: TAG OK ID completed
            C: LOGIN
            S: TAG OK [CAPABILITY IMAP4rev1 ID MOVE NAMESPACE UIDPLUS LITERAL+ UNSELECT OBJECTID ENABLE UIDONLY MESSAGELIMIT=1000 PARTIAL] LOGIN completed
            C: NAMESPACE
            S: * NAMESPACE (("" "/")) NIL NIL
            S: TAG OK NAMESPACE completed
            C: LIST "" "Sent"
            S: * LIST (\\Sent \\HasNoChildren) "/" "Sent"
            S: TAG OK LIST completed
            C: LSUB "" "Sent"
            S: * LSUB () "/" "Sent"
            S: TAG OK LSUB completed
            C: SELECT Sent
            S: * 1366 EXISTS
            S: * 0 RECENT
            S: * OK [UIDVALIDITY 1343662074] UIDs valid
            S: * OK [UIDNEXT 113591] Predicted next UID
            S: * FLAGS (\\Answered \\Deleted \\Draft \\Flagged \\Seen $Forwarded $Junk $NotJunk)
            S: * OK [PERMANENTFLAGS (\\Answered \\Deleted \\Draft \\Flagged \\Seen $Forwarded $Junk $NotJunk)] Permanent flags
            S: TAG OK [READ-WRITE] SELECT completed; now in selected state
            C: UID SEARCH RETURN (PARTIAL -1:-3) ALL
            S: * SEARCH 113586 113588 113590
            S: TAG OK UID SEARCH completed
        `,
        async run(client) {
            // the limit is advertised, and without the uidOnly option nothing is split
            assert.equal(client.uidOnly, false);
            assert.equal(client.messageLimit, 1000);
            await client.mailboxOpen('Sent');
            assert.deepEqual(await client.search({ all: true }, { uid: true, returnOptions: [{ partial: '-1:-3' }] }), {
                partial: { range: '-1:-3', messages: '113586,113588,113590' }
            });
        }
    }
];
